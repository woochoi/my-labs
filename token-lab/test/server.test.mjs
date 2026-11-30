import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/server.mjs';
import { PREVIEW_CHARS } from '../src/tokens.mjs';

const fixtures = fileURLToPath(new URL('./fixtures/claude/', import.meta.url));
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const closeSrv = (srv) => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });

async function setup({ withClaude = true } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-'));
  const root = path.join(tmp, 'projects');
  const home = path.join(tmp, 'home');
  if (withClaude) fs.cpSync(fixtures, root, { recursive: true });
  const app = createApp({ claudeRoot: root, home, pollMs: 50, metricsMs: 100000 });
  const port = await listen(app.server);
  const base = `http://127.0.0.1:${port}`;
  return { tmp, root, home, app, base, done: async () => { await app.close(); fs.rmSync(tmp, { recursive: true, force: true }); } };
}

// SSE reader: collects {event,data}; waitFor(pred)
async function sse(url) {
  const ac = new AbortController();
  const res = await fetch(url, { signal: ac.signal });
  const events = [];
  const waiters = [];
  const dec = new TextDecoder();
  let buf = '';
  (async () => {
    try {
      for await (const c of res.body) {
        buf += dec.decode(c, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          let ev = 'message', data = '';
          for (const l of block.split('\n')) {
            if (l.startsWith('event:')) ev = l.slice(6).trim();
            else if (l.startsWith('data:')) data += l.slice(5).trim();
          }
          if (!data && ev === 'message') continue;
          events.push({ event: ev, data: data ? JSON.parse(data) : null });
          for (const w of waiters.slice()) w();
        }
      }
    } catch { /* aborted */ }
  })();
  const waitFor = (pred, ms = 3000) => new Promise((resolve, reject) => {
    const check = () => { const f = events.find(pred); if (f) { cleanup(); resolve(f); } };
    const t = setTimeout(() => { cleanup(); reject(new Error('timeout; got ' + JSON.stringify(events.map(e => e.event)))); }, ms);
    const cleanup = () => { clearTimeout(t); const k = waiters.indexOf(check); if (k >= 0) waiters.splice(k, 1); };
    waiters.push(check); check();
  });
  return { events, waitFor, close: () => ac.abort(), res };
}

test('GET /api/sessions exists:false and [] when root missing', async () => {
  const t = await setup({ withClaude: false });
  const j = await (await fetch(t.base + '/api/sessions')).json();
  assert.equal(j.exists, false);
  assert.deepEqual(j.sessions, []);
  await t.done();
});

test('GET /api/sessions lists fixtures with titles', async () => {
  const t = await setup();
  const j = await (await fetch(t.base + '/api/sessions')).json();
  assert.equal(j.exists, true);
  assert.deepEqual(j.sessions.map(s => s.id).sort(), ['s1', 's2']);
  assert.ok(j.sessions.every(s => s.project === 'proj-a' && 'title' in s));
  await t.done();
});

test('GET /api/sessions/:project/:id returns turns and totals matching Task 2', async () => {
  const t = await setup();
  const j = await (await fetch(t.base + '/api/sessions/proj-a/s1')).json();
  assert.deepEqual(j.turns.map(x => x.id), ['msg_1', 'msg_2', 'msg_s1', 'msg_3']); // msg_s1 = subagent turn
  assert.equal(j.turns.find(x => x.id === 'msg_1').total, 30162);
  assert.ok(j.totals.total > 0 && j.totals.turns === 3 && j.totals.subagentTotal > 0);
  assert.ok(j.events.every(e => e.text.length <= 600));
  await t.done();
});

test('unknown session -> 404 Korean JSON', async () => {
  const t = await setup();
  const r = await fetch(t.base + '/api/sessions/proj-a/nope');
  assert.equal(r.status, 404);
  assert.deepEqual(await r.json(), { error: '세션을 찾을 수 없어요' });
  await t.done();
});

test('appending a line to the subscribed session emits session-update with only the new turn', async () => {
  const t = await setup();
  const s = await sse(`${t.base}/api/stream?project=proj-a&id=s1`);
  const file = path.join(t.root, 'proj-a', 's1.jsonl');
  const rec = { type: 'assistant', uuid: 'u-new', sessionId: 's1', timestamp: '2099-01-01T00:00:00.000Z',
    message: { id: 'msg_new', model: 'claude-x', role: 'assistant', content: [{ type: 'text', text: 'hello new' }],
      usage: { input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } };
  fs.appendFileSync(file, JSON.stringify(rec) + '\n');
  const ev = await s.waitFor(e => e.event === 'session-update');
  assert.deepEqual(ev.data.turns.map(x => x.id), ['msg_new']);
  assert.equal(ev.data.project, 'proj-a');
  assert.equal(ev.data.id, 's1');
  assert.ok(ev.data.events.some(e => e.text === 'hello new'));
  assert.ok(ev.data.events.length <= 2);
  assert.equal(ev.data.totals.turns, 4);
  await s.waitFor(e => e.event === 'sessions-changed');
  s.close();
  await t.done();
});

test('/api/raw rejects path outside claudeRoot with 400, reads inside', async () => {
  const t = await setup();
  const outside = path.join(t.tmp, 'secret.txt');
  fs.writeFileSync(outside, 'x\n');
  for (const ref of [`${outside}#1`, `${path.join(t.root, '..', 'secret.txt')}#1`, `${t.root}/proj-a/../../secret.txt#1`, '']) {
    const r = await fetch(t.base + '/api/raw?ref=' + encodeURIComponent(ref));
    assert.equal(r.status, 400, ref);
  }
  const ok = await fetch(t.base + '/api/raw?ref=' + encodeURIComponent(path.join(t.root, 'proj-a', 's1.jsonl') + '#1'));
  assert.equal(ok.status, 200);
  const j = await ok.json();
  assert.equal(typeof j, 'object');
  const miss = await fetch(t.base + '/api/raw?ref=' + encodeURIComponent(path.join(t.root, 'proj-a', 's1.jsonl') + '#999'));
  assert.equal(miss.status, 404);
  assert.equal((await fetch(t.base + '/api/raw?ref=vllm:nope')).status, 404);
  await t.done();
});

test('/api/raw returns {line} for non-JSON line', async () => {
  const t = await setup();
  fs.writeFileSync(path.join(t.root, 'proj-a', 'bad.jsonl'), 'not json\n');
  const j = await (await fetch(t.base + '/api/raw?ref=' + encodeURIComponent(path.join(t.root, 'proj-a', 'bad.jsonl') + '#1'))).json();
  assert.deepEqual(j, { line: 'not json' });
  await t.done();
});

test('POST /api/vllm/config persists to config.json', async () => {
  const t = await setup();
  const r = await fetch(t.base + '/api/vllm/config', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ vllmUrl: 'http://example.test/v1', vllmModel: 'm' }) });
  assert.deepEqual(await r.json(), { ok: true });
  const saved = JSON.parse(fs.readFileSync(path.join(t.home, 'config.json'), 'utf8'));
  assert.equal(saved.vllmUrl, 'http://example.test/v1');
  const g = await (await fetch(t.base + '/api/vllm')).json();
  assert.equal(g.config.vllmModel, 'm');
  assert.deepEqual(g.records, []);
  await t.done();
});

// 다른 창에서 주소를 바꾸거나 기록을 지우면, 이미 열린 창도 알 수 있어야 한다.
// 실패해도 SSE 연결과 서버를 닫아서 테스트가 멈추지 않게 한다.
async function withTabs(fn) {
  const t = await setup();
  const s = await sse(`${t.base}/api/stream`);
  try { await fn(t, s); } finally { s.close(); await t.done(); }
}
const postJson = (t, p, body) => fetch(t.base + p, { method: 'POST', headers: { 'content-type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body) });

test('saving vLLM config broadcasts vllm-config to every open tab', () => withTabs(async (t, s) => {
  await postJson(t, '/api/vllm/config', { vllmUrl: 'http://example.test/v1', vllmModel: 'm' });
  const ev = await s.waitFor(e => e.event === 'vllm-config');
  assert.deepEqual(ev.data, { vllmUrl: 'http://example.test/v1', vllmModel: 'm' });
}));

test('clearing the vLLM address broadcasts empty metrics', () => withTabs(async (t, s) => {
  const up = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('vllm:prompt_tokens_total 7\n'); });
  const upPort = await listen(up);
  try {
    await postJson(t, '/api/vllm/config', { vllmUrl: `http://127.0.0.1:${upPort}/v1`, vllmModel: 'm' });
    await s.waitFor(e => e.event === 'vllm-metrics' && e.data.promptTokens === 7);
    const before = s.events.length;
    await postJson(t, '/api/vllm/config', { vllmUrl: '', vllmModel: 'm' });
    const ev = await s.waitFor(e => s.events.indexOf(e) >= before && e.event === 'vllm-metrics');
    assert.ok(Object.values(ev.data).every(v => v == null), 'metrics must be empty after clearing the address');
  } finally { await closeSrv(up); }
}));

test('metrics fetched for an old address are dropped after the address changes', () => withTabs(async (t, s) => {
  let release;
  const slowGate = new Promise((r) => { release = r; });
  const slow = http.createServer(async (req, res) => { await slowGate; res.writeHead(200); res.end('vllm:prompt_tokens_total 111\n'); });
  const fast = http.createServer((req, res) => { res.writeHead(200); res.end('vllm:prompt_tokens_total 222\n'); });
  const [slowPort, fastPort] = [await listen(slow), await listen(fast)];
  try {
    await postJson(t, '/api/vllm/config', { vllmUrl: `http://127.0.0.1:${slowPort}/v1`, vllmModel: 'm' });
    await postJson(t, '/api/vllm/config', { vllmUrl: `http://127.0.0.1:${fastPort}/v1`, vllmModel: 'm' });
    release();
    await s.waitFor(e => e.event === 'vllm-metrics' && e.data.promptTokens === 222);
    assert.ok(!s.events.some(e => e.event === 'vllm-metrics' && e.data.promptTokens === 111), 'old address value must not be broadcast');
    const g = await (await fetch(t.base + '/api/vllm')).json();
    assert.equal(g.metrics.promptTokens, 222);
  } finally { release(); await closeSrv(slow); await closeSrv(fast); }
}));

test('clearing vLLM records broadcasts vllm-cleared', () => withTabs(async (t, s) => {
  const r = await postJson(t, '/api/vllm/clear');
  assert.equal(r.status, 200);
  await s.waitFor(e => e.event === 'vllm-cleared');
}));

test('/vllm/v1/chat/completions through fake upstream stores a record and emits vllm-record; clear wipes', async () => {
  const t = await setup();
  const up = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: 'm1', choices: [{ message: { content: 'hi' } }], usage: { prompt_tokens: 4, completion_tokens: 2 } }));
    });
  });
  const upPort = await listen(up);
  await fetch(t.base + '/api/vllm/config', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ vllmUrl: `http://127.0.0.1:${upPort}/v1`, vllmModel: 'm1' }) });
  const s = await sse(`${t.base}/api/stream`);
  const r = await fetch(t.base + '/vllm/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm1', messages: [{ role: 'user', content: 'yo' }] }) });
  assert.equal(r.status, 200);
  const ev = await s.waitFor(e => e.event === 'vllm-record');
  assert.equal(ev.data.turn.total, 6);
  assert.equal('request' in ev.data, false);
  assert.equal('responseText' in ev.data, false);
  const g = await (await fetch(t.base + '/api/vllm')).json();
  assert.equal(g.records.length, 1);
  assert.equal(g.records[0].id, ev.data.id);
  const raw = await (await fetch(t.base + '/api/raw?ref=' + encodeURIComponent('vllm:' + ev.data.id))).json();
  assert.equal(raw.responseText, 'hi');
  assert.equal(raw.request.messages[0].content, 'yo');
  assert.ok(fs.readdirSync(path.join(t.home, 'vllm')).length >= 1);
  await fetch(t.base + '/api/vllm/clear', { method: 'POST', headers: { 'content-type': 'application/json' } });
  assert.deepEqual((await (await fetch(t.base + '/api/vllm')).json()).records, []);
  s.close();
  await closeSrv(up);
  await t.done();
});

test('GET / serves html containing <title>token-lab', async () => {
  const t = await setup();
  const r = await fetch(t.base + '/');
  assert.match(await r.text(), /<title>token-lab/);
  await t.done();
});

test('close() ends SSE connections', async () => {
  const t = await setup();
  const s = await sse(`${t.base}/api/stream`);
  await t.app.close();
  fs.rmSync(t.tmp, { recursive: true, force: true });
  s.close();
});

test('new session file emits sessions-changed', async () => {
  const t = await setup();
  const s = await sse(`${t.base}/api/stream`);
  await new Promise(r => setTimeout(r, 120)); // baseline
  fs.writeFileSync(path.join(t.root, 'proj-a', 's9.jsonl'), '');
  await s.waitFor(e => e.event === 'sessions-changed');
  s.close();
  await t.done();
});

test('metrics: parsed values broadcast; unreachable -> all-null', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-'));
  const up = http.createServer((req, res) => { res.end('vllm:num_requests_running 2\nvllm:prompt_tokens_total 10\n'); });
  const upPort = await listen(up);
  const app = createApp({ claudeRoot: path.join(tmp, 'p'), home: path.join(tmp, 'h'), pollMs: 50, metricsMs: 60 });
  const port = await listen(app.server);
  const base = `http://127.0.0.1:${port}`;
  const s = await sse(base + '/api/stream');
  const post = (u) => fetch(base + '/api/vllm/config', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ vllmUrl: u, vllmModel: '' }) });
  await post(`http://127.0.0.1:${upPort}/v1`);
  const ok = await s.waitFor(e => e.event === 'vllm-metrics' && e.data.running === 2);
  assert.equal(ok.data.promptTokens, 10);
  await closeSrv(up);
  const bad = await s.waitFor(e => e.event === 'vllm-metrics' && e.data.running === null);
  assert.equal(bad.data.kvCachePct, null);
  s.close();
  await app.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('POST guards: 413 oversize, 415 non-JSON, 403 foreign Origin/Host, same-origin ok', async () => {
  const t = await setup();
  const json = { 'content-type': 'application/json' };
  const cfg = () => JSON.parse(fs.readFileSync(path.join(t.home, 'config.json'), 'utf8'));
  const big = await fetch(t.base + '/api/vllm/config', { method: 'POST', headers: json,
    body: JSON.stringify({ vllmUrl: 'x'.repeat(40000) }) });
  assert.equal(big.status, 413);
  assert.deepEqual(await big.json(), { error: '요청이 너무 커요' });
  const txt = await fetch(t.base + '/api/vllm/config', { method: 'POST', headers: { 'content-type': 'text/plain' },
    body: JSON.stringify({ vllmUrl: 'http://evil.test/v1' }) });
  assert.equal(txt.status, 415);
  assert.deepEqual(await txt.json(), { error: 'JSON으로 보내 주세요' });
  assert.equal((await fetch(t.base + '/api/vllm/clear', { method: 'POST', headers: { 'content-type': 'text/plain' } })).status, 415);
  const ok = await fetch(t.base + '/api/vllm/config', { method: 'POST', headers: { ...json, origin: t.base },
    body: JSON.stringify({ vllmUrl: 'http://good.test/v1', vllmModel: 'm' }) });
  assert.equal(ok.status, 200);
  // fetch 는 Origin 을 못 바꾸므로 http.request 로 보낸다
  const raw = (pathname, headers, body) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: new URL(t.base).port, path: pathname, method: body ? 'POST' : 'GET', headers }, (res) => {
      let d = ''; res.on('data', c => d += c); res.on('end', () => resolve({ status: res.statusCode, body: d }));
    });
    r.on('error', reject); r.end(body);
  });
  const evil = await raw('/api/vllm/config', { ...json, origin: 'http://evil.test' }, JSON.stringify({ vllmUrl: 'http://evil.test/v1' }));
  assert.equal(evil.status, 403);
  assert.equal(cfg().vllmUrl, 'http://good.test/v1');
  const host = await raw('/api/sessions', { host: 'evil.test' });
  assert.equal(host.status, 403);
  assert.deepEqual(JSON.parse(host.body), { error: '허용되지 않은 요청이에요' });
  assert.equal((await raw('/api/sessions', { host: 'localhost:1234' })).status, 200);
  await t.done();
});

test('vLLM summaries are trimmed to preview length; /api/raw returns the full text', async () => {
  const t = await setup();
  const up = http.createServer((req, res) => { req.resume(); req.on('end', () => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ model: 'm1', choices: [{ message: { content: 'hi' } }], usage: { prompt_tokens: 4, completion_tokens: 2 } })); }); });
  const upPort = await listen(up);
  await fetch(t.base + '/api/vllm/config', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ vllmUrl: `http://127.0.0.1:${upPort}/v1`, vllmModel: 'm1' }) });
  const s = await sse(`${t.base}/api/stream`);
  const big = 'x'.repeat(5000);
  await fetch(t.base + '/vllm/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm1', messages: [{ role: 'user', content: big }] }) });
  const ev = await s.waitFor(e => e.event === 'vllm-record');
  assert.ok(ev.data.events.every(e => e.text.length <= PREVIEW_CHARS));
  const list = await (await fetch(t.base + '/api/vllm')).json();
  assert.ok(list.records[0].events.every(e => e.text.length <= PREVIEW_CHARS));
  const raw = await (await fetch(t.base + '/api/raw?ref=' + encodeURIComponent('vllm:' + ev.data.id))).json();
  assert.equal(raw.request.messages[0].content.length, 5000);
  assert.equal(raw.events[0].text.length, 5000);
  s.close(); await closeSrv(up); await t.done();
});

test('/api/raw line numbers match the file when it has a blank line', async () => {
  const t = await setup();
  const f = path.join(t.root, 'proj-a', 'blank.jsonl');
  const mk = (id, text) => JSON.stringify({ type: 'assistant', timestamp: '2099-01-01T00:00:00.000Z',
    message: { id, model: 'm', role: 'assistant', content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 } } });
  fs.writeFileSync(f, mk('mb1', 'before') + '\n\n' + mk('mb2', 'after') + '\n');
  const s = await (await fetch(t.base + '/api/sessions/proj-a/blank')).json();
  const ev = s.events.find(e => e.text === 'after');
  assert.ok(ev, 'event found');
  const raw = await (await fetch(t.base + '/api/raw?ref=' + encodeURIComponent(ev.rawRef))).json();
  assert.equal(raw.message.id, 'mb2');
  await t.done();
});

test('live turn is re-sent when a tool_use line for the same message.id arrives later', async () => {
  const t = await setup();
  const f = path.join(t.root, 'proj-a', 's1.jsonl');
  const s = await sse(`${t.base}/api/stream?project=proj-a&id=s1`);
  const usage = { input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const rec = (content) => JSON.stringify({ type: 'assistant', timestamp: '2099-01-01T00:00:00.000Z',
    message: { id: 'msg_live', model: 'claude-x', role: 'assistant', content, usage } }) + '\n';
  fs.appendFileSync(f, rec([{ type: 'text', text: 'working' }]));
  const first = await s.waitFor(e => e.event === 'session-update');
  assert.deepEqual(first.data.turns.find(x => x.id === 'msg_live').tools, []);
  fs.appendFileSync(f, rec([{ type: 'tool_use', id: 'toolu_live', name: 'Grep', input: {} }]));
  const second = await s.waitFor(e => e.event === 'session-update' && e !== first);
  assert.deepEqual(second.data.turns.find(x => x.id === 'msg_live').tools, ['Grep']);
  s.close(); await t.done();
});

test('JSON responses carry X-Content-Type-Options: nosniff', async () => {
  const t = await setup();
  const r = await fetch(t.base + '/api/sessions');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  await t.done();
});
