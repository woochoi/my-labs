import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, saveConfig } from './config.mjs';
import { PREVIEW_CHARS } from './tokens.mjs';
import { listSessions, readSessionFiles, priorMessageIds, peekTitle } from './claude/catalog.mjs';
import { buildSession } from './claude/session.mjs';
import { FileTail } from './claude/tail.mjs';
import { metricsUrl, parseMetrics } from './vllm/metrics.mjs';
import { VllmStore } from './vllm/store.mjs';
import { proxyVllm } from './vllm/proxy.mjs';
import { SseHub } from './sse.mjs';

const INDEX = fileURLToPath(new URL('../public/index.html', import.meta.url));
const TITLE_LIMIT = 50;
const MEM_RECORDS = 1000;
const NULL_METRICS = { promptTokens: null, generationTokens: null, running: null, waiting: null, kvCachePct: null };

const sendJson = (res, status, obj) => {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff', 'content-length': Buffer.byteLength(body) });
  res.end(body);
};

const BODY_LIMIT = 16 * 1024;
const HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

const readBody = (req, limit = BODY_LIMIT) => new Promise((resolve, reject) => {
  const chunks = [];
  let n = 0;
  req.on('data', c => {
    n += c.length;
    if (n > limit) { chunks.length = 0; req.pause(); req.removeAllListeners('data'); reject(Object.assign(new Error('too large'), { code: 'TOO_LARGE' })); return; }
    chunks.push(c);
  });
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  req.on('error', reject);
});

const hostOk = (req) => {
  try { return HOSTS.has(new URL('http://' + (req.headers.host || '')).hostname); } catch { return false; }
};

const preview = (events) => events.map(e => (typeof e.text === 'string' && e.text.length > PREVIEW_CHARS
  ? { ...e, text: e.text.slice(0, PREVIEW_CHARS) } : e));

function summary(rec) {
  return { id: rec.id, ts: rec.ts, target: rec.target, model: rec.model, status: rec.status, error: rec.error, events: preview(rec.events || []), turn: rec.turn };
}

// 같은 message.id 의 줄이 나중에 더 붙으면(도구 호출, 토큰 수 갱신) 턴이 바뀐다 -> 서명으로 감지해 다시 보낸다.
const turnSig = (t) => JSON.stringify([t.tools, t.input, t.cacheRead, t.cacheWrite, t.output, t.thinking]);

const sig = (s) => `${s.size}:${s.mtimeMs}`;

export function createApp({ claudeRoot, home, pollMs = 1000, metricsMs = 5000, proxyTimeouts } = {}) {
  const hub = new SseHub();
  const store = new VllmStore(path.join(home, 'vllm'));
  let config = loadConfig(home);
  let vllmRecords = [];
  let metrics = { ...NULL_METRICS };
  let closed = false;
  let baseline = null; // Map key -> signature (첫 폴링에서 채움)

  store.readAll().then(all => { vllmRecords = [...all.slice(-MEM_RECORDS), ...vllmRecords]; }).catch(() => {});

  // ---------- Claude 구독 ----------
  async function subSig(project, id) {
    const dir = path.join(claudeRoot, project, id, 'subagents');
    let total = '';
    try {
      for (const n of (await fsp.readdir(dir)).sort()) {
        try { const st = await fsp.stat(path.join(dir, n)); total += `${n}:${st.size};`; } catch {}
      }
    } catch {}
    return total;
  }

  async function assemble(project, id, priorIds) {
    const { main, subagents } = await readSessionFiles(claudeRoot, project, id);
    return buildSession({ id, main, subagents, priorIds });
  }

  async function subscribe(project, id) {
    const file = path.join(claudeRoot, project, id + '.jsonl');
    const tail = new FileTail(file);
    await tail.read(); // 현재 끝까지 읽어 둠 (이후 새 줄만 감지)
    const subs = await subSig(project, id);
    const priorIds = await priorMessageIds(claudeRoot, project, id);
    const s = await assemble(project, id, priorIds);
    return { project, id, tail, subs, priorIds, busy: false,
      sentEvents: new Set(s.events.map(e => e.id)), sentTurns: new Map(s.turns.map(t => [t.id, turnSig(t)])) };
  }

  async function pushUpdate(c) {
    const sub = c.sub;
    if (!sub || sub.busy) return;
    sub.busy = true;
    try {
      const lines = await sub.tail.read();
      const subs = await subSig(sub.project, sub.id);
      if (!lines.length && subs === sub.subs) return;
      sub.subs = subs;
      const s = await assemble(sub.project, sub.id, sub.priorIds);
      const events = s.events.filter(e => !sub.sentEvents.has(e.id));
      const turns = s.turns.filter(t => sub.sentTurns.get(t.id) !== turnSig(t));
      events.forEach(e => sub.sentEvents.add(e.id));
      turns.forEach(t => sub.sentTurns.set(t.id, turnSig(t)));
      if (closed || !hub.conns.has(c)) return;
      if (events.length || turns.length) {
        hub.send(c, 'session-update', { project: sub.project, id: sub.id, events: preview(events), turns, totals: s.totals });
      }
    } catch { /* 파일이 사라지는 등: 다음 폴링에서 재시도 */ } finally { sub.busy = false; }
  }

  // ---------- 폴링 ----------
  let polling = false;
  async function pollTick() {
    if (polling || closed) return;
    polling = true;
    try {
      const list = await listSessions(claudeRoot);
      const next = new Map(list.map(s => [`${s.project}/${s.id}`, sig(s)]));
      if (baseline) {
        let changed = next.size !== baseline.size;
        if (!changed) for (const [k, v] of next) if (baseline.get(k) !== v) { changed = true; break; }
        if (changed && !closed) hub.broadcast('sessions-changed', {});
      }
      baseline = next;
      await Promise.all([...hub.conns].map(pushUpdate));
    } catch { /* 다음 폴링에서 재시도 */ } finally { polling = false; }
  }

  let metricsBusy = false;
  async function metricsTick() {
    if (metricsBusy || closed || !config.vllmUrl) return;
    metricsBusy = true;
    const url = config.vllmUrl;
    let m = { ...NULL_METRICS };
    try {
      const r = await fetch(metricsUrl(url), {
        headers: { 'ngrok-skip-browser-warning': 'true' }, signal: AbortSignal.timeout(5000),
      });
      if (r.ok) m = parseMetrics(await r.text());
      else await r.body?.cancel();
    } catch { /* 지표 없음 */ } finally { metricsBusy = false; }
    if (closed) return;
    // 가져오는 동안 주소가 바뀌었으면 예전 주소의 값은 버리고, 새 주소로 다시 가져온다.
    if (config.vllmUrl !== url) { metricsTick(); return; }
    metrics = m;
    hub.broadcast('vllm-metrics', m);
  }

  const pollTimer = setInterval(pollTick, pollMs);
  const metricsTimer = setInterval(metricsTick, metricsMs);
  pollTimer.unref?.(); metricsTimer.unref?.();
  pollTick();

  // ---------- 라우트 ----------
  async function rawLookup(ref, res) {
    if (!ref) return sendJson(res, 400, { error: 'ref 가 필요해요' });
    if (ref.startsWith('vllm:')) {
      const rec = vllmRecords.find(r => r.id === ref.slice(5));
      return rec ? sendJson(res, 200, rec) : sendJson(res, 404, { error: '기록을 찾을 수 없어요' });
    }
    const h = ref.lastIndexOf('#');
    const filePart = h >= 0 ? ref.slice(0, h) : ref;
    const lineNo = h >= 0 ? Number(ref.slice(h + 1)) : NaN;
    if (!filePart || !Number.isInteger(lineNo) || lineNo < 1) return sendJson(res, 400, { error: 'ref 형식이 올바르지 않아요' });
    const resolved = path.resolve(claudeRoot, filePart);
    const rel = path.relative(path.resolve(claudeRoot), resolved);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return sendJson(res, 400, { error: 'Claude 기록 폴더 밖의 파일은 읽을 수 없어요' });
    let text;
    try { text = await fsp.readFile(resolved, 'utf8'); } catch { return sendJson(res, 404, { error: '파일을 찾을 수 없어요' }); }
    const line = text.split('\n')[lineNo - 1]?.replace(/\r$/, '');
    if (line === undefined || line === '') return sendJson(res, 404, { error: '해당 줄을 찾을 수 없어요' });
    try { return sendJson(res, 200, JSON.parse(line)); } catch { return sendJson(res, 200, { line }); }
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;
    const m = req.method;

    if (!hostOk(req)) return sendJson(res, 403, { error: '허용되지 않은 요청이에요' });

    // 상태를 바꾸는 POST: JSON 만 받고, 브라우저의 다른 사이트에서 온 요청은 거부한다.
    const guardPost = () => {
      if (!/^application\/json/i.test(req.headers['content-type'] || '')) {
        sendJson(res, 415, { error: 'JSON으로 보내 주세요' }); return false;
      }
      const origin = req.headers.origin;
      if (origin !== undefined) {
        const port = server.address()?.port;
        if (origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) {
          sendJson(res, 403, { error: '허용되지 않은 요청이에요' }); return false;
        }
      }
      return true;
    };

    if (p.startsWith('/vllm/v1/') || p === '/vllm/v1') {
      return proxyVllm(req, res, {
        target: config.vllmUrl, subPath: req.url.slice('/vllm/v1'.length), timeouts: proxyTimeouts,
        onRecord: (rec) => {
          vllmRecords.push(rec);
          if (vllmRecords.length > MEM_RECORDS) vllmRecords = vllmRecords.slice(-MEM_RECORDS);
          store.append(rec).catch(e => console.error('vLLM 기록 저장 실패:', e?.message));
          hub.broadcast('vllm-record', summary(rec));
        },
      });
    }
    if (m === 'GET' && (p === '/' || p === '/index.html')) {
      const html = await fsp.readFile(INDEX);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(html);
    }
    if (m === 'GET' && p === '/api/sessions') {
      const list = await listSessions(claudeRoot);
      const exists = fs.existsSync(claudeRoot);
      const sessions = [];
      for (let i = 0; i < list.length; i++) {
        const { file, ...rest } = list[i];
        sessions.push({ ...rest, title: i < TITLE_LIMIT ? await peekTitle(file) : null });
      }
      return sendJson(res, 200, { root: claudeRoot, exists, sessions });
    }
    let mm = m === 'GET' && /^\/api\/sessions\/([^/]+)\/([^/]+)$/.exec(p);
    if (mm) {
      const project = decodeURIComponent(mm[1]), id = decodeURIComponent(mm[2]);
      if ([project, id].some(x => x.includes('/') || x.includes('\\') || x === '..' || x === '.')) {
        return sendJson(res, 404, { error: '세션을 찾을 수 없어요' });
      }
      try {
        const s = await assemble(project, id, await priorMessageIds(claudeRoot, project, id));
        return sendJson(res, 200, { ...s, events: preview(s.events) });
      } catch { return sendJson(res, 404, { error: '세션을 찾을 수 없어요' }); }
    }
    if (m === 'GET' && p === '/api/raw') return rawLookup(url.searchParams.get('ref'), res);
    if (m === 'GET' && p === '/api/vllm') {
      return sendJson(res, 200, { config, records: vllmRecords.map(summary), metrics });
    }
    if (m === 'POST' && p === '/api/vllm/config') {
      if (!guardPost()) return;
      let body;
      try { body = JSON.parse(await readBody(req)); } catch (e) {
        if (e.code === 'TOO_LARGE') {
          res.setHeader('connection', 'close');
          sendJson(res, 413, { error: '요청이 너무 커요' });
          res.on('finish', () => req.destroy());
          return;
        }
        body = null;
      }
      if (!body || typeof body !== 'object' || (body.vllmUrl != null && typeof body.vllmUrl !== 'string')
        || (body.vllmModel != null && typeof body.vllmModel !== 'string')) {
        return sendJson(res, 400, { error: '설정 형식이 올바르지 않아요' });
      }
      config = saveConfig(home, { vllmUrl: body.vllmUrl ?? config.vllmUrl, vllmModel: body.vllmModel ?? config.vllmModel });
      // 다른 창도 바뀐 주소를 알게 한다. 그러지 않으면 예전 주소가 남은 창에서 저장할 때 되돌아간다.
      hub.broadcast('vllm-config', { vllmUrl: config.vllmUrl, vllmModel: config.vllmModel });
      if (!config.vllmUrl) {
        metrics = { ...NULL_METRICS };
        hub.broadcast('vllm-metrics', metrics);
      } else metricsTick();
      return sendJson(res, 200, { ok: true });
    }
    if (m === 'POST' && p === '/api/vllm/clear') {
      if (!guardPost()) return;
      await store.clear();
      vllmRecords = [];
      hub.broadcast('vllm-cleared', {});
      return sendJson(res, 200, { ok: true });
    }
    if (m === 'GET' && p === '/api/stream') {
      const project = url.searchParams.get('project'), id = url.searchParams.get('id');
      let sub = null;
      if (project && id && ![project, id].some(x => x.includes('/') || x.includes('\\') || x === '..')) {
        try { sub = await subscribe(project, id); } catch { sub = null; }
      }
      if (closed || res.destroyed) return;
      const c = hub.add(res);
      c.sub = sub;
      return;
    }
    return sendJson(res, 404, { error: '찾을 수 없는 주소예요' });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(e => {
      console.error('요청 처리 오류:', e);
      try { if (!res.headersSent) sendJson(res, 500, { error: '서버 오류가 났어요' }); else res.end(); } catch {}
    });
  });

  async function close() {
    closed = true;
    clearInterval(pollTimer); clearInterval(metricsTimer);
    hub.close();
    await new Promise(r => { server.close(() => r()); server.closeAllConnections?.(); if (!server.listening) r(); });
  }

  return { server, close };
}
