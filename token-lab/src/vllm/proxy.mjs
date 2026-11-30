// 녹화하는 vLLM 프록시: 실제 vLLM(ngrok) 주소로 전달하고, chat completion 은 기록한다.
import crypto from 'node:crypto';
import { makeTurn } from '../tokens.mjs';

const HEADERS_MS = 600_000; // 응답 헤더가 올 때까지(비스트리밍 생성 시간 포함)
const IDLE_MS = 120_000; // 본문 청크 사이 무응답 한도
const MSG_HEADERS_TIMEOUT = 'vLLM 서버가 600초 안에 응답하지 않았어요. Colab 실행 상태를 확인해 주세요.';
const MSG_IDLE = 'vLLM 응답이 120초 동안 멈춰서 연결을 끊었어요';
const MSG_EMPTY = 'vLLM 서버 주소가 설정되지 않았어요. token-lab 화면의 vLLM 탭에서 주소를 입력해 주세요.';
const MSG_CONN = (m) => `vLLM 서버에 연결할 수 없어요. 주소와 Colab 실행 상태를 확인해 주세요. (${m})`;
const MSG_BADTYPE = 'vLLM 서버가 예상과 다른 응답을 보냈어요(HTML 등). 주소가 /v1로 끝나는지, ngrok 경고 페이지가 아닌지 확인해 주세요.';
const MSG_DISCONNECT = '클라이언트 연결이 끊겼어요';

const readAll = (req) => new Promise((resolve, reject) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => resolve(Buffer.concat(chunks)));
  req.on('error', reject);
});

function contentText(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((p) => (typeof p === 'string' ? p : p && typeof p.text === 'string' ? p.text : '')).join('');
  return '';
}

function sendJson(res, status, obj) {
  if (res.headersSent) { try { res.end(); } catch {} return; }
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}
const send502 = (res, message) => sendJson(res, 502, { error: { message } });

function buildEvents(rec, ts, usage) {
  let n = 0;
  const base = { source: 'vllm', ts, sidechain: false, rawRef: `vllm:${rec.id}` };
  const push = (kind, text, extra = {}) => rec.events.push({ id: `vllm:${rec.id}:${n++}`, kind, text, ...base, ...extra });
  const msgs = Array.isArray(rec.request?.messages) ? rec.request.messages : [];
  for (const m of msgs) {
    const kind = m?.role === 'system' || m?.role === 'user' || m?.role === 'assistant' ? m.role : 'other';
    push(kind, contentText(m?.content));
  }
  const rt = usage?.completion_tokens_details?.reasoning_tokens;
  // 실제 vLLM 은 reasoning_tokens 를 안 주는 경우가 많다: 생각 토큰 수를 모르면 이벤트에 tokens 를 붙이지 않는다.
  const unknown = !!rec.reasoningText && typeof rt !== 'number';
  const thinking = typeof rt === 'number' ? rt : 0;
  if (rec.reasoningText) push('reasoning', rec.reasoningText, usage && !unknown ? { tokens: thinking } : {});
  if (rec.responseText) push('assistant', rec.responseText, usage ? { tokens: (usage.completion_tokens ?? 0) - thinking } : {});
}

export async function proxyVllm(req, res, { target, subPath, onRecord, timeouts }) {
  try {
    await run(req, res, { target, subPath, onRecord, timeouts });
  } catch (e) {
    console.error('proxyVllm 오류:', e);
    try { send502(res, MSG_CONN(e?.message ?? String(e))); } catch {}
  }
}

async function run(req, res, { target, subPath, onRecord, timeouts }) {
  const headersMs = timeouts?.headersMs ?? HEADERS_MS;
  const idleMs = timeouts?.idleMs ?? IDLE_MS;
  const startedAt = new Date().toISOString();
  const path = String(subPath || '').split('?')[0];
  const wantsRecord = req.method === 'POST' && path === '/chat/completions';

  let body;
  try { body = await readAll(req); } catch { return send502(res, MSG_CONN('요청 본문을 읽지 못했어요')); }

  let parsed = null;
  let outBody = body;
  if (wantsRecord) {
    try { parsed = JSON.parse(body.toString('utf8')); } catch { parsed = null; }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) parsed = null;
  }
  const record = wantsRecord && parsed !== null;
  const original = record ? structuredClone(parsed) : null; // 클라이언트가 보낸 그대로 기록한다
  if (record && parsed.stream === true) {
    const sent = { ...parsed, stream_options: { ...(parsed.stream_options && typeof parsed.stream_options === 'object' ? parsed.stream_options : {}), include_usage: true } };
    outBody = Buffer.from(JSON.stringify(sent));
  }

  const rec = {
    id: crypto.randomUUID(), ts: startedAt, target: target || '', model: '', request: original || {},
    responseText: '', reasoningText: '', status: 0, events: [], turn: null,
  };
  rec.model = typeof parsed?.model === 'string' ? parsed.model : '';

  let recorded = false;
  let usage = null;
  const finish = (status, error) => {
    if (!record || recorded) return;
    recorded = true;
    rec.status = status;
    if (error) rec.error = error;
    if (!rec.model && rec.respModel) rec.model = rec.respModel;
    delete rec.respModel;
    if (!status || (status >= 200 && status < 300)) {
      if (usage && typeof usage.prompt_tokens === 'number') {
        const rt = usage.completion_tokens_details?.reasoning_tokens;
        rec.turn = makeTurn({ id: rec.id, source: 'vllm', ts: startedAt, model: rec.model,
          input: usage.prompt_tokens, output: usage.completion_tokens ?? 0,
          thinking: typeof rt === 'number' ? rt : 0,
          thinkingUnknown: !!rec.reasoningText && typeof rt !== 'number' });
      }
    }
    try { buildEvents(rec, startedAt, usage); } catch (e) { console.error('buildEvents 오류:', e); }
    try { onRecord?.(rec); } catch (e) { console.error('onRecord 오류:', e); }
  };

  const fail502 = (message) => { send502(res, message); finish(502, message); };

  if (!target || !String(target).trim()) return fail502(MSG_EMPTY);

  const ac = new AbortController();
  let timedOut = null; // 'headers' | 'idle'
  let timer = null;
  const arm = (ms, kind) => {
    clearTimeout(timer);
    timer = setTimeout(() => { timedOut = kind; ac.abort(); }, ms);
  };
  const disarm = () => clearTimeout(timer);
  let clientGone = false;
  res.on('close', () => {
    disarm();
    if (!res.writableFinished && !timedOut) { clientGone = true; ac.abort(); }
  });
  // 본문 읽기: 청크마다 idle 타이머를 다시 건다.
  const chunksOf = async function* (body) {
    arm(idleMs, 'idle');
    for await (const chunk of body) { arm(idleMs, 'idle'); yield chunk; }
    disarm();
  };
  const readText = async (body) => {
    const dec = new TextDecoder(); let t = '';
    if (body) for await (const c of chunksOf(body)) t += dec.decode(c, { stream: true });
    return t + dec.decode();
  };

  const headers = { 'ngrok-skip-browser-warning': 'true' };
  for (const h of ['content-type', 'authorization', 'accept']) if (req.headers[h]) headers[h] = req.headers[h];
  const url = String(target).trim().replace(/\/+$/, '') + (subPath || '');

  let up;
  arm(headersMs, 'headers');
  try {
    const init = { method: req.method, headers, signal: ac.signal };
    if (req.method !== 'GET' && req.method !== 'HEAD') init.body = outBody;
    up = await fetch(url, init);
    disarm();
  } catch (e) {
    disarm();
    if (timedOut === 'headers') return fail502(MSG_HEADERS_TIMEOUT);
    if (clientGone) return finish(0, MSG_DISCONNECT);
    const msg = e?.cause?.message || e?.cause?.code || e?.message || String(e);
    return fail502(MSG_CONN(msg));
  }

  const ctype = up.headers.get('content-type') || '';
  const isJson = /json/i.test(ctype);
  const isSse = /text\/event-stream/i.test(ctype);
  const ok = up.status >= 200 && up.status < 300;

  // 기록하지 않는 요청: 그대로 전달
  if (!record) {
    try {
      const h = { 'content-type': ctype || 'application/octet-stream' };
      res.writeHead(up.status, h);
      if (up.body) for await (const chunk of chunksOf(up.body)) res.write(chunk);
      res.end();
    } catch { try { timedOut ? res.destroy() : res.end(); } catch {} }
    return;
  }

  if (!ok) {
    if (!isJson) { try { await up.body?.cancel(); } catch {} return fail502(MSG_BADTYPE); }
    let text = '';
    try { text = await readText(up.body); } catch (e) { return clientGone ? finish(0, MSG_DISCONNECT) : timedOut ? fail502(MSG_IDLE) : fail502(MSG_CONN(e?.message ?? e)); }
    res.writeHead(up.status, { 'content-type': ctype, 'content-length': Buffer.byteLength(text) });
    res.end(text);
    return finish(up.status, text.slice(0, 300));
  }

  if (isSse) {
    res.writeHead(up.status, { 'content-type': ctype, 'cache-control': 'no-cache' });
    const decoder = new TextDecoder();
    let buf = '';
    const handleLine = (line) => {
      line = line.replace(/\r$/, '');
      if (!line.startsWith('data:')) return;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') return;
      let j; try { j = JSON.parse(data); } catch { return; }
      if (j.model && !rec.respModel) rec.respModel = j.model;
      const d = j.choices?.[0]?.delta;
      if (d) {
        if (typeof d.content === 'string') rec.responseText += d.content;
        const r = d.reasoning_content ?? d.reasoning;
        if (typeof r === 'string') rec.reasoningText += r;
      }
      if (j.usage) usage = j.usage;
    };
    try {
      for await (const chunk of chunksOf(up.body)) {
        res.write(chunk);
        buf += decoder.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) { handleLine(buf.slice(0, i)); buf = buf.slice(i + 1); }
      }
      buf += decoder.decode();
      if (buf) handleLine(buf);
      res.end();
      return finish(up.status);
    } catch (e) {
      if (clientGone) { try { res.end(); } catch {} return finish(up.status, MSG_DISCONNECT); }
      try { res.destroy(); } catch {}
      if (timedOut === 'idle') return finish(up.status, MSG_IDLE);
      return finish(up.status, `스트림이 중간에 끊겼어요 (${e?.message ?? e})`);
    }
  }

  if (isJson) {
    let text;
    try { text = await readText(up.body); } catch (e) { return clientGone ? finish(0, MSG_DISCONNECT) : timedOut ? fail502(MSG_IDLE) : fail502(MSG_CONN(e?.message ?? e)); }
    res.writeHead(up.status, { 'content-type': ctype, 'content-length': Buffer.byteLength(text) });
    res.end(text);
    try {
      const j = JSON.parse(text);
      const m = j.choices?.[0]?.message;
      if (m) {
        rec.responseText = contentText(m.content);
        const r = m.reasoning_content ?? m.reasoning;
        if (typeof r === 'string') rec.reasoningText = r;
      }
      if (j.model) rec.respModel = j.model;
      if (j.usage) usage = j.usage;
    } catch { /* 본문은 이미 전달함 */ }
    return finish(up.status);
  }

  try { await up.body?.cancel(); } catch {}
  return fail502(MSG_BADTYPE);
}
