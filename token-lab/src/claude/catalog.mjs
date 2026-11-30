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

// 세션 목록용 제목. 긴 기록 전체를 읽지 않도록 앞 64KB와 끝 64KB만 본다.
// 대화 도중 바꾼 이름(custom-title)이나 자동 제목(ai-title)은 파일 끝에 붙으므로 끝부분도 읽어야 한다.
// 우선순위: 직접 붙인 이름 > 자동 제목 > 첫 사용자 질문(60자). 같은 종류가 여러 번 있으면 가장 나중 것을 쓴다.
export async function peekTitle(file) {
  let head, tail = null;
  let fh;
  try {
    fh = await fs.open(file, 'r');
    const { size } = await fh.stat();
    head = await readAt(fh, 0, Math.min(PEEK_BYTES, size));
    if (size > PEEK_BYTES) {
      // 끝 창은 앞 창과 겹쳐도 된다(겹치면 앞 창 경계에 걸친 줄도 끝 창에서 온전히 읽힌다).
      // 줄 경계를 알아보려고 한 바이트 앞부터 읽는다.
      const start = size - PEEK_BYTES;
      tail = await readAt(fh, start - 1, size - start + 1);
    }
  } catch {
    return null;
  } finally {
    await fh?.close();
  }
  // 앞 창: 경계에서 잘린 마지막 줄은 버린다. 끝 창: 잘린 첫 줄은 버린다(덜 써진 마지막 줄은 JSON 해석에서 걸러진다).
  const headLines = completeLines(head, { dropLast: tail !== null || head.length === PEEK_BYTES });
  const tailLines = tail ? completeLines(tail, { dropFirst: true }) : [];
  const h = scanTitles(headLines);
  const t = scanTitles(tailLines);
  const custom = t.custom ?? h.custom;
  const ai = t.ai ?? h.ai;
  return custom ?? ai ?? (h.first !== null ? h.first.slice(0, TITLE_CHARS) : null);
}

async function readAt(fh, position, length) {
  const b = Buffer.alloc(length);
  const { bytesRead } = await fh.read(b, 0, length, position);
  return b.subarray(0, bytesRead);
}

// 바이트 단위로 줄을 나눈 뒤 문자열로 바꾼다(여러 바이트 글자가 창 경계에서 잘려도 온전한 줄만 남는다).
function completeLines(buf, { dropFirst = false, dropLast = false } = {}) {
  let from = 0, to = buf.length;
  if (dropFirst) {
    // 끝 창은 한 바이트 앞부터 읽었다. 그 바이트가 개행이면 첫 줄은 온전하다.
    const nl = buf.indexOf(0x0a);
    if (nl === -1) return [];
    from = nl + 1;
  }
  if (dropLast && buf[buf.length - 1] !== 0x0a) {
    const nl = buf.lastIndexOf(0x0a);
    to = nl === -1 ? from : nl;
  }
  if (to <= from) return [];
  return buf.subarray(from, to).toString('utf8').split('\n');
}

function scanTitles(lines) {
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
  return { custom, ai, first };
}
