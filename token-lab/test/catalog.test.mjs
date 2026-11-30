import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { claudeRoot, listSessions, readSessionFiles, priorMessageIds, peekTitle, createdMs } from '../src/claude/catalog.mjs';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'claude');

async function copyRoot() {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'tl-cat-'));
  await fs.cp(FIX, d, { recursive: true });
  return d;
}
const touch = (f, sec) => fs.utimes(f, sec, sec);

test('claudeRoot honors CLAUDE_CONFIG_DIR', () => {
  assert.equal(claudeRoot({ CLAUDE_CONFIG_DIR: '/x/cfg' }), path.join('/x/cfg', 'projects'));
  assert.equal(claudeRoot({}), path.join(os.homedir(), '.claude', 'projects'));
});

test('listSessions returns [] when root missing', async () => {
  assert.deepEqual(await listSessions(path.join(os.tmpdir(), 'tl-nope-' + Date.now())), []);
});

test('listSessions lists fixture sessions newest first and ignores subagent files', async () => {
  const root = await copyRoot();
  await touch(path.join(root, 'proj-a', 's1.jsonl'), 1000);
  await touch(path.join(root, 'proj-a', 's2.jsonl'), 2000);
  await fs.writeFile(path.join(root, 'proj-a', 'notes.txt'), 'x');
  const list = await listSessions(root);
  assert.deepEqual(list.map(s => s.id), ['s2', 's1']);
  assert.equal(list[0].project, 'proj-a');
  assert.equal(list[0].file, path.join(root, 'proj-a', 's2.jsonl'));
  assert.ok(list[0].size > 0);
});

test('listSessions projectLabel uses last two dash segments', async () => {
  const root = await copyRoot();
  const p = path.join(root, '-Users-x-1-AI-my-poc');
  await fs.mkdir(p);
  await fs.writeFile(path.join(p, 'z.jsonl'), '');
  const s = (await listSessions(root)).find(x => x.id === 'z');
  assert.equal(s.projectLabel, 'my-poc');
  assert.equal(s.project, '-Users-x-1-AI-my-poc');
});

test('readSessionFiles returns subagent ab12 lines', async () => {
  const r = await readSessionFiles(FIX, 'proj-a', 's1');
  assert.ok(r.main.lines.length > 0);
  assert.equal(r.subagents.length, 1);
  assert.equal(r.subagents[0].agentId, 'ab12');
  assert.ok(r.subagents[0].lines.length > 0);
  assert.ok(r.subagents[0].lines.every(l => l.length > 0));
});

test('priorMessageIds for s2 contains msg_1, for s1 is empty (creation-time rule)', async () => {
  const root = await copyRoot();
  const born = { s1: 1000, s2: 2000 };
  const createdKey = (s) => born[s.id];
  assert.ok((await priorMessageIds(root, 'proj-a', 's2', { createdKey })).has('msg_1'));
  assert.equal((await priorMessageIds(root, 'proj-a', 's1', { createdKey })).size, 0);
});

test('priorMessageIds uses creation time, not mtime: original modified later still has no inherited ids', async () => {
  const root = await copyRoot();
  // s1 = 원본(먼저 생성, 나중에 수정), s2 = 포크(나중에 생성, 먼저 수정)
  await touch(path.join(root, 'proj-a', 's1.jsonl'), 5000);
  await touch(path.join(root, 'proj-a', 's2.jsonl'), 2000);
  const born = { s1: 1000, s2: 2000 };
  const createdKey = (s) => born[s.id];
  assert.equal((await priorMessageIds(root, 'proj-a', 's1', { createdKey })).size, 0);
  assert.ok((await priorMessageIds(root, 'proj-a', 's2', { createdKey })).has('msg_1'));
});

test('createdMs falls back to mtime when birthtime is 0/NaN', () => {
  assert.equal(createdMs({ birthtimeMs: 0, mtimeMs: 7 }), 7);
  assert.equal(createdMs({ birthtimeMs: NaN, mtimeMs: 7 }), 7);
  assert.equal(createdMs({ birthtimeMs: 3, mtimeMs: 7 }), 3);
});

test('readSessionFiles keeps blank lines so line numbers match the file', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tl-blank-'));
  await fs.mkdir(path.join(root, 'p'));
  await fs.writeFile(path.join(root, 'p', 'x.jsonl'), '{"a":1}\n\n{"a":3}\n');
  const r = await readSessionFiles(root, 'p', 'x');
  assert.deepEqual(r.main.lines, ['{"a":1}', '', '{"a":3}']);
});

test('peekTitle(s1) is the custom title; without title records returns first user text', async () => {
  assert.equal(await peekTitle(path.join(FIX, 'proj-a', 's1.jsonl')), '로그인 버그');
  const t = await peekTitle(path.join(FIX, 'proj-a', 's2.jsonl'));
  assert.equal(t, '로그인 버그 고쳐줘');
});

test('peekTitle ignores a line cut at the 64KB boundary and handles text blocks', async () => {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'tl-pk-'));
  const f = path.join(d, 'a.jsonl');
  const first = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'x'.repeat(100) }] } });
  const late = JSON.stringify({ type: 'ai-title', aiTitle: 'late', pad: 'y'.repeat(70000) });
  await fs.writeFile(f, first + '\n' + late + '\n');
  assert.equal(await peekTitle(f), 'x'.repeat(60));
  assert.equal(await peekTitle(path.join(d, 'missing.jsonl')), null);
});

// 긴 대화에서 나중에 바꾼 이름은 파일 끝에 붙는다. 앞 64KB만 읽으면 놓친다.
const userLine = (text) => JSON.stringify({ type: 'user', message: { role: 'user', content: text } });
const filler = (kb) => Array.from({ length: kb }, (_, i) => userLine(`filler ${i} ` + 'z'.repeat(1000))).join('\n');
async function writeTmp(content) {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'tl-pk-tail-'));
  const f = path.join(d, 's.jsonl');
  await fs.writeFile(f, content);
  return f;
}

test('peekTitle finds a rename written at the end of a long log', async () => {
  const f = await writeTmp([userLine('첫 질문'), filler(200), JSON.stringify({ type: 'custom-title', customTitle: 'token-lab 개발' }), ''].join('\n'));
  assert.equal(await peekTitle(f), 'token-lab 개발');
});

test('peekTitle prefers the latest custom title (tail over head)', async () => {
  const f = await writeTmp([JSON.stringify({ type: 'custom-title', customTitle: '예전 이름' }), userLine('첫 질문'), filler(200),
    JSON.stringify({ type: 'custom-title', customTitle: '새 이름' }), ''].join('\n'));
  assert.equal(await peekTitle(f), '새 이름');
});

test('peekTitle keeps custom over ai title even when the ai title is later', async () => {
  const f = await writeTmp([JSON.stringify({ type: 'custom-title', customTitle: '직접 붙인 이름' }), userLine('첫 질문'), filler(200),
    JSON.stringify({ type: 'ai-title', aiTitle: '자동 제목' }), ''].join('\n'));
  assert.equal(await peekTitle(f), '직접 붙인 이름');
});

test('peekTitle uses a late ai title over the first user text', async () => {
  const f = await writeTmp([userLine('첫 질문'), filler(200), JSON.stringify({ type: 'ai-title', aiTitle: '자동 제목' }), ''].join('\n'));
  assert.equal(await peekTitle(f), '자동 제목');
});

test('peekTitle finds a title line that straddles the 64KB mark in a 64–128KB file', async () => {
  const pad = userLine('첫 질문') + '\n' + filler(60) + '\n';
  const titleLine = JSON.stringify({ type: 'custom-title', customTitle: '경계에 걸친 이름', pad: 'p'.repeat(3000) });
  const f = await writeTmp(pad + titleLine + '\n' + filler(20) + '\n');
  const start = Buffer.byteLength(pad), end = start + Buffer.byteLength(titleLine);
  assert.ok(start < 64 * 1024 && end > 64 * 1024, 'fixture must straddle 64KB');
  assert.equal(await peekTitle(f), '경계에 걸친 이름');
});

test('peekTitle ignores a half-written last line and a cut first line in the tail window', async () => {
  const f = await writeTmp([userLine('첫 질문'), filler(200), JSON.stringify({ type: 'custom-title', customTitle: '완성된 이름' }),
    '{"type":"custom-title","customTitle":"쓰는 중'].join('\n'));
  assert.equal(await peekTitle(f), '완성된 이름');
});
