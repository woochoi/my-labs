import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const PEEK_BYTES = 64 * 1024;
const TITLE_CHARS = 60;

export function claudeRoot(env = process.env) {
  const base = env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(base, 'projects');
}

function projectLabel(name) {
  const parts = name.split('-').filter(Boolean);
  return parts.length >= 2 ? parts.slice(-2).join('-') : name;
}

async function readDir(dir) {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

export async function listSessions(root) {
  const out = [];
  for (const d of await readDir(root)) {
    if (!d.isDirectory()) continue;
    const dir = path.join(root, d.name);
    for (const f of await readDir(dir)) {
      if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
      const file = path.join(dir, f.name);
      try {
        const st = await fs.stat(file);
        out.push({
          id: f.name.slice(0, -'.jsonl'.length),
          project: d.name,
          projectLabel: projectLabel(d.name),
          file,
          size: st.size,
          mtimeMs: st.mtimeMs,
          birthtimeMs: st.birthtimeMs,
        });
      } catch { /* 사라진 파일은 건너뜀 */ }
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

async function readLines(file) {
  const text = await fs.readFile(file, 'utf8');
  // 빈 줄도 유지한다: 줄 번호가 파일의 실제 줄 번호와 같아야 rawRef 가 맞는다. 파싱하는 쪽이 빈 줄을 건너뛴다.
  const lines = text.split('\n').map(l => l.replace(/\r$/, ''));
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

export async function readSessionFiles(root, project, id) {
  const mainFile = path.join(root, project, id + '.jsonl');
  const main = { file: mainFile, lines: await readLines(mainFile) };
  const subDir = path.join(root, project, id, 'subagents');
  const subagents = [];
  const names = (await readDir(subDir))
    .filter(e => e.isFile() && /^agent-.+\.jsonl$/.test(e.name))
    .map(e => e.name).sort();
  for (const name of names) {
    const file = path.join(subDir, name);
    try {
      subagents.push({ file, agentId: name.slice('agent-'.length, -'.jsonl'.length), lines: await readLines(file) });
    } catch { /* 건너뜀 */ }
  }
  return { main, subagents };
}

/** 파일 생성 시각. birthtime 을 못 얻으면(0/NaN) mtime 으로 대신한다. */
export function createdMs(s) {
  return Number.isFinite(s.birthtimeMs) && s.birthtimeMs > 0 ? s.birthtimeMs : s.mtimeMs;
}

const priorCache = new Map(); // `${root}\0${project}\0${id}` -> { sig, ids }

/**
 * 같은 프로젝트에서 이 세션보다 "먼저 만들어진" 파일들의 assistant message.id 모음.
 * (복사된 기록은 sessionId 가 바뀌므로 sessionId 로는 알 수 없다. 수정 시각이 아니라 생성 시각을 쓴다.)
 * @param {{createdKey?:(s:object)=>number}} [opts] 테스트용: 생성 시각 대신 쓸 키 (캐시 안 함)
 */
export async function priorMessageIds(root, project, id, opts = {}) {
  const key = opts.createdKey || createdMs;
  const all = (await listSessions(root)).filter(s => s.project === project);
  const target = all.find(s => s.id === id);
  if (!target) return new Set();
  const sig = all.map(s => `${s.id}:${s.size}:${key(s)}`).sort().join('|');
  const ck = `${root}\0${project}\0${id}`;
  if (!opts.createdKey) {
    const hit = priorCache.get(ck);
    if (hit && hit.sig === sig) return hit.ids;
  }
  const ids = new Set();
  for (const s of all) {
    if (s.id === id || !(key(s) < key(target))) continue;
    let lines;
    try { lines = await readLines(s.file); } catch { continue; }
    for (const line of lines) {
      if (!line) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      if (rec?.type === 'assistant' && typeof rec.message?.id === 'string') ids.add(rec.message.id);
    }
  }
  if (!opts.createdKey) priorCache.set(ck, { sig, ids });
  return ids;
}

function userText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n');
  }
  return '';
}

export async function peekTitle(file) {
  let buf;
  let fh;
  try {
    fh = await fs.open(file, 'r');
    const b = Buffer.alloc(PEEK_BYTES);
    const { bytesRead } = await fh.read(b, 0, PEEK_BYTES, 0);
    buf = b.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    await fh?.close();
  }
  const lines = buf.toString('utf8').split('\n');
  // 64KB 경계에서 잘린 마지막 줄(개행으로 끝나지 않음)은 버린다.
  if (buf.length === PEEK_BYTES && buf[buf.length - 1] !== 0x0a) lines.pop();
  let custom = null, ai = null, first = null;
  for (const line of lines) {
    if (!line) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec.type === 'custom-title') {
      const t = rec.customTitle ?? rec.title;
      if (typeof t === 'string' && t) custom = t;
    } else if (rec.type === 'ai-title') {
      const t = rec.aiTitle ?? rec.title;
      if (typeof t === 'string' && t) ai = t;
    } else if (rec.type === 'user' && first === null && rec.isMeta !== true) {
      const t = userText(rec.message?.content);
      if (t) first = t;
    }
  }
  return custom ?? ai ?? (first !== null ? first.slice(0, TITLE_CHARS) : null);
}
