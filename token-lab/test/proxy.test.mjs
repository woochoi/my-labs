import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { proxyVllm } from '../src/vllm/proxy.mjs';

const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const close = (srv) => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });
const readBody = (req) => new Promise((r) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => r(Buffer.concat(c))); });

// fake upstream: handler(req, res, bodyBuffer)
async function setup(handler, { target } = {}) {
  const seen = [];
  const up = http.createServer(async (req, res) => {
    const body = await readBody(req);
    seen.push({ method: req.method, url: req.url, headers: req.headers, body });
    handler(req, res, body);
  });
  const upPort = await listen(up);
  const records = [];
  const proxy = http.createServer((req, res) => {
    const sub = req.url.replace(/^\/vllm\/v1/, '');
    proxyVllm(req, res, {
      target: target !== undefined ? target : `http://127.0.0.1:${upPort}/v1`,
      subPath: sub,
      onRecord: (rec) => records.push(rec),
    });
  });
  const port = await listen(proxy);
  const call = (path, { method = 'POST', body, headers = {} } = {}) => fetch(`http://127.0.0.1:${port}/vllm/v1${path}`, {
    method, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
    headers: { 'content-type': 'application/json', ...headers },
  });
  return { seen, records, call, done: async () => { await close(proxy); await close(up); } };
}

const reqBody = { model: 'm1', messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: [{ type: 'text', text: 'hel' }, { type: 'text', text: 'lo' }] }] };

test('non-stream: forwards body, returns upstream JSON unchanged, onRecord gets turn', async () => {
  const upJson = JSON.stringify({ model: 'm1', choices: [{ message: { content: 'hi', reasoning_content: 'hmm' } }],
    usage: { prompt_tokens: 20, completion_tokens: 8, completion_tokens_details: { reasoning_tokens: 3 } } });
  const t = await setup((req, res) => { res.setHeader('content-type', 'application/json'); res.end(upJson); });
  try {
    const r = await t.call('/chat/completions', { body: reqBody });
    assert.equal(r.status, 200);
    assert.equal(await r.text(), upJson);
    assert.equal(t.seen[0].url, '/v1/chat/completions');
    assert.deepEqual(JSON.parse(t.seen[0].body), reqBody);
    assert.equal(t.records.length, 1);
    const rec = t.records[0];
    assert.equal(rec.model, 'm1');
    assert.equal(rec.responseText, 'hi');
    assert.equal(rec.reasoningText, 'hmm');
    assert.equal(rec.status, 200);
    assert.equal(rec.turn.input, 20);
    assert.equal(rec.turn.output, 8);
    assert.equal(rec.turn.thinking, 3);
    assert.equal(rec.turn.cacheRead, 0);
    const kinds = rec.events.map((e) => e.kind);
    assert.deepEqual(kinds, ['system', 'user', 'reasoning', 'assistant']);
    assert.equal(rec.events[1].text, 'hello');
    assert.equal(rec.events[0].id, `vllm:${rec.id}:0`);
    assert.ok(rec.events.every((e) => e.source === 'vllm' && e.rawRef === `vllm:${rec.id}` && e.sidechain === false));
  } finally { await t.done(); }
});

test('stream: bytes identical, include_usage injected, text and reasoning collected', async () => {
  const chunks = [
    'data: {"model":"m1","choices":[{"delta":{"reasoning_content":"th"}}]}\n\n',
    'data: {"choices":[{"delta":{"reasoning":"ink"}}]}\n\nda',
    'ta: {"choices":[{"delta":{"content":"Hel"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n',
    'data: not-json\n\n',
    'data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":4,"completion_tokens_details":{"reasoning_tokens":2}}}\n\n',
    'data: [DONE]\n\n',
  ];
  const t = await setup(async (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const c of chunks) { res.write(c); await new Promise((r) => setTimeout(r, 10)); }
    res.end();
  });
  try {
    const r = await t.call('/chat/completions', { body: { ...reqBody, stream: true } });
    assert.match(r.headers.get('content-type'), /text\/event-stream/);
    assert.equal(await r.text(), chunks.join(''));
    assert.equal(JSON.parse(t.seen[0].body).stream_options.include_usage, true);
    const rec = t.records[0];
    assert.equal(t.records.length, 1);
    assert.equal(rec.responseText, 'Hello');
    assert.equal(rec.reasoningText, 'think');
    assert.equal(rec.model, 'm1');
    assert.deepEqual([rec.turn.input, rec.turn.output, rec.turn.thinking], [5, 4, 2]);
  } finally { await t.done(); }
});

test('sends ngrok-skip-browser-warning, authorization; not host/content-length from client', async () => {
  const t = await setup((req, res) => { res.setHeader('content-type', 'application/json'); res.end('{}'); });
  try {
    await (await t.call('/chat/completions', { body: reqBody, headers: { authorization: 'Bearer x', accept: 'application/json' } })).text();
    const h = t.seen[0].headers;
    assert.equal(h['ngrok-skip-browser-warning'], 'true');
    assert.equal(h.authorization, 'Bearer x');
    assert.equal(h.accept, 'application/json');
    assert.match(h.host, /^127\.0\.0\.1:\d+$/);
  } finally { await t.done(); }
});

test('upstream returns text/html -> client 502 Korean, rec.error set', async () => {
  const t = await setup((req, res) => { res.setHeader('content-type', 'text/html'); res.end('<html>ngrok</html>'); });
  try {
    const r = await t.call('/chat/completions', { body: reqBody });
    assert.equal(r.status, 502);
    const j = await r.json();
    assert.match(j.error.message, /예상과 다른 응답/);
    assert.equal(t.records.length, 1);
    assert.equal(t.records[0].status, 502);
    assert.ok(t.records[0].error);
    assert.equal(t.records[0].turn, null);
  } finally { await t.done(); }
});

test('connection refused -> 502, no throw', async () => {
  const dead = http.createServer(); const p = await listen(dead); await close(dead);
  const t = await setup(() => {}, { target: `http://127.0.0.1:${p}/v1` });
  try {
    const r = await t.call('/chat/completions', { body: reqBody });
    assert.equal(r.status, 502);
    assert.match((await r.json()).error.message, /연결할 수 없어요/);
    assert.equal(t.records.length, 1);
    assert.ok(t.records[0].error);
  } finally { await t.done(); }
});

test('empty target -> 502 with 주소 message', async () => {
  const t = await setup(() => {}, { target: '' });
  try {
    const r = await t.call('/chat/completions', { body: reqBody });
    assert.equal(r.status, 502);
    assert.match((await r.json()).error.message, /주소/);
    assert.equal(t.records.length, 1);
  } finally { await t.done(); }
});

test('GET /models is passed through and not recorded', async () => {
  const t = await setup((req, res) => { res.setHeader('content-type', 'application/json'); res.end('{"data":[]}'); });
  try {
    const r = await t.call('/models', { method: 'GET' });
    assert.equal(r.status, 200);
    assert.equal(await r.text(), '{"data":[]}');
    assert.equal(t.seen[0].url, '/v1/models');
    assert.equal(t.records.length, 0);
  } finally { await t.done(); }
});

test('upstream 400 JSON passes through; record has status and error', async () => {
  const body = JSON.stringify({ error: { message: 'bad model' } });
  const t = await setup((req, res) => { res.writeHead(400, { 'content-type': 'application/json' }); res.end(body); });
  try {
    const r = await t.call('/chat/completions', { body: reqBody });
    assert.equal(r.status, 400);
    assert.equal(await r.text(), body);
    assert.equal(t.records[0].status, 400);
    assert.equal(t.records[0].error, body);
    assert.equal(t.records[0].turn, null);
  } finally { await t.done(); }
});

test('non-JSON request body is forwarded unchanged and not recorded', async () => {
  const t = await setup((req, res) => { res.setHeader('content-type', 'application/json'); res.end('{}'); });
  try {
    await (await t.call('/chat/completions', { body: 'not json{' })).text();
    assert.equal(t.seen[0].body.toString(), 'not json{');
    assert.equal(t.records.length, 0);
  } finally { await t.done(); }
});

test('onRecord throwing does not crash the proxy', async () => {
  const up = http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end('{}'); });
  const upPort = await listen(up);
  const proxy = http.createServer((req, res) => proxyVllm(req, res, {
    target: `http://127.0.0.1:${upPort}/v1`, subPath: '/chat/completions', onRecord: () => { throw new Error('boom'); } }));
  const port = await listen(proxy);
  const origErr = console.error; console.error = () => {};
  try {
    const r = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body: JSON.stringify(reqBody), headers: { 'content-type': 'application/json' } });
    assert.equal(r.status, 200);
    await r.text();
  } finally { console.error = origErr; await close(proxy); await close(up); }
});

test('client disconnect mid-stream aborts upstream and records once', async () => {
  let upClosed; const upClosedP = new Promise((r) => { upClosed = r; });
  const t = await setup((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"part"}}]}\n\n');
    res.on('close', upClosed);
  });
  try {
    const r = await t.call('/chat/completions', { body: { ...reqBody, stream: true } }).then((x) => x);
    const reader = r.body.getReader();
    await reader.read();
    await reader.cancel();
    await upClosedP;
    for (let i = 0; i < 50 && !t.records.length; i++) await new Promise((x) => setTimeout(x, 20));
    await new Promise((x) => setTimeout(x, 100));
    assert.equal(t.records.length, 1);
    assert.equal(t.records[0].responseText, 'part');
    assert.equal(t.records[0].error, '클라이언트 연결이 끊겼어요');
  } finally { await t.done(); }
});

// proxy 래퍼 with timeouts
async function setupT(handler, timeouts) {
  const up = http.createServer(handler);
  const upPort = await listen(up);
  const records = [];
  const proxy = http.createServer((req, res) => proxyVllm(req, res, {
    target: `http://127.0.0.1:${upPort}/v1`, subPath: '/chat/completions', onRecord: (r) => records.push(r), timeouts }));
  const port = await listen(proxy);
  const post = (body) => fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  return { records, post, done: async () => { await close(proxy); await close(up); } };
}

test('stream longer than idleMs in total but with steady chunks completes and records turn', async () => {
  const t = await setupT(async (req, res) => {
    await readBody(req);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (let i = 0; i < 8; i++) { res.write(`data: {"choices":[{"delta":{"content":"x"}}]}\n\n`); await new Promise((r) => setTimeout(r, 40)); }
    res.write('data: {"usage":{"prompt_tokens":3,"completion_tokens":8}}\n\ndata: [DONE]\n\n');
    res.end();
  }, { headersMs: 1000, idleMs: 150 });
  try {
    const r = await t.post({ ...reqBody, stream: true });
    await r.text();
    assert.equal(t.records.length, 1);
    assert.equal(t.records[0].error, undefined);
    assert.equal(t.records[0].turn.output, 8);
    assert.equal(t.records[0].responseText, 'xxxxxxxx');
  } finally { await t.done(); }
});

test('stream stalling longer than idleMs destroys client response and records idle error once', async () => {
  const t = await setupT(async (req, res) => {
    await readBody(req);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"a"}}]}\n\n');
  }, { headersMs: 1000, idleMs: 100 });
  try {
    const r = await t.post({ ...reqBody, stream: true });
    await assert.rejects(r.text());
    for (let i = 0; i < 50 && !t.records.length; i++) await new Promise((x) => setTimeout(x, 20));
    await new Promise((x) => setTimeout(x, 100));
    assert.equal(t.records.length, 1);
    assert.equal(t.records[0].error, 'vLLM 응답이 120초 동안 멈춰서 연결을 끊었어요');
    assert.equal(t.records[0].responseText, 'a');
  } finally { await t.done(); }
});

test('upstream never sending headers within headersMs -> 502 timeout message', async () => {
  const t = await setupT(async (req) => { await readBody(req); }, { headersMs: 100, idleMs: 1000 });
  try {
    const r = await t.post(reqBody);
    assert.equal(r.status, 502);
    assert.match((await r.json()).error.message, /600초 안에 응답하지 않았어요/);
    assert.equal(t.records.length, 1);
    assert.equal(t.records[0].status, 502);
  } finally { await t.done(); }
});

test('stream: reasoning text but usage without completion_tokens_details -> thinkingUnknown, thinking 0', async () => {
  const chunks = [
    'data: {"choices":[{"delta":{"reasoning_content":"hmm"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
    'data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":9}}\n\n',
    'data: [DONE]\n\n',
  ];
  const t = await setup((req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(chunks.join('')); });
  try {
    await (await t.call('/chat/completions', { body: { ...reqBody, stream: true } })).text();
    const turn = t.records[0].turn;
    assert.equal(turn.thinkingUnknown, true);
    assert.equal(turn.thinking, 0);
    assert.equal(turn.output, 9);
    assert.equal(turn.answerOutput, 9);
    const reasoning = t.records[0].events.find((e) => e.kind === 'reasoning');
    assert.equal('tokens' in reasoning, false);
  } finally { await t.done(); }
});

test('known reasoning_tokens -> thinkingUnknown false', async () => {
  const t = await setup((req, res) => { res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: 'a', reasoning_content: 'b' } }], usage: { prompt_tokens: 1, completion_tokens: 5, completion_tokens_details: { reasoning_tokens: 2 } } })); });
  try {
    await (await t.call('/chat/completions', { body: reqBody })).text();
    assert.equal(t.records[0].turn.thinkingUnknown, false);
  } finally { await t.done(); }
});

test('stream: rec.request is the client body (no stream_options); upstream still got include_usage', async () => {
  const t = await setup((req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\ndata: [DONE]\n\n'); });
  try {
    const body = { ...reqBody, stream: true };
    await (await t.call('/chat/completions', { body })).text();
    assert.deepEqual(t.records[0].request, body);
    assert.equal('stream_options' in t.records[0].request, false);
    assert.equal(JSON.parse(t.seen[0].body).stream_options.include_usage, true);
  } finally { await t.done(); }
});
