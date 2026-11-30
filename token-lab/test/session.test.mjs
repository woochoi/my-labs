import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildSession } from '../src/claude/session.mjs';

const dir = fileURLToPath(new URL('./fixtures/claude/proj-a/', import.meta.url));
const lines = f => readFileSync(dir + f, 'utf8').split('\n').filter(l => l !== '');
const sub = { file: dir + 's1/subagents/agent-ab12.jsonl', agentId: 'ab12', lines: lines('s1/subagents/agent-ab12.jsonl') };
const s1 = (subagents = [sub], priorIds = new Set()) =>
  buildSession({ id: 's1', main: { file: dir + 's1.jsonl', lines: lines('s1.jsonl') }, subagents, priorIds });

test('split assistant lines produce one turn per message.id', () => {
  const s = s1([]);
  assert.deepEqual(s.turns.map(t => t.id), ['msg_1', 'msg_2', 'msg_3']);
});

test('msg_1 turn: thinking 17, answerOutput 41, total 30162', () => {
  const t = s1().turns.find(t => t.id === 'msg_1');
  assert.equal(t.thinking, 17);
  assert.equal(t.answerOutput, 41);
  assert.equal(t.total, 30162);
  assert.deepEqual(t.tools, ['Read']);
});

test('thinking event carries tokens = 17', () => {
  const e = s1().events.find(e => e.kind === 'thinking');
  assert.equal(e.tokens, 17);
});

test('subagent turns included and flagged', () => {
  const s = s1();
  const t = s.turns.find(t => t.id === 'msg_s1');
  assert.equal(t.sidechain, true);
  assert.equal(t.agentId, 'ab12');
  assert.equal(s.totals.subagentTotal, 23);
  assert.deepEqual(s.totals.toolCounts, { Read: 1, Agent: 1, Grep: 1 });
});

test('subagent events are placed right after the tool_result that names their agentId', () => {
  const ev = buildEvents();
  const i = ev.findIndex(e => e.tool?.useId === 'toolu_2' && e.kind === 'tool_result');
  assert.ok(i >= 0);
  assert.equal(ev[i + 1].agentId, 'ab12');
  assert.equal(ev[i + 1].kind, 'tool_call');
  assert.equal(ev[i + 1].tool.name, 'Grep');
  assert.equal(ev[i - 1].tool?.useId, 'toolu_2'); // the Agent tool_call itself, subagent not before the result's predecessor
});
function buildEvents() { return s1().events; }

test('tool_result names are filled from matching tool_call', () => {
  const ev = s1().events.filter(e => e.kind === 'tool_result');
  assert.deepEqual(ev.map(e => e.tool.name), ['Read', 'Agent']);
});

test('subagent block with no matching tool_result stays in timestamp position', () => {
  const orphan = { ...sub, agentId: 'zz99', lines: sub.lines.map(l => l.replace('"ab12"', '"zz99"')) };
  const ev = s1([orphan]).events;
  const i = ev.findIndex(e => e.agentId === 'zz99');
  assert.equal(ev[i - 1].tool?.useId, 'toolu_2'); // ts 10:00:05 is after msg_2 (10:00:04), before result (10:00:08)
});

test('title from custom-title, costUsd from last cost-state', () => {
  const s = s1();
  assert.equal(s.title, '로그인 버그');
  assert.equal(s.costUsd, 0.12);
});

test('broken JSON line is skipped without throwing', () => {
  assert.doesNotThrow(() => s1());
  assert.equal(s1().events.length > 0, true);
});

test('priorIds marks inherited turns and their events, excluded from totals', () => {
  const s = buildSession({ id: 's2', main: { file: dir + 's2.jsonl', lines: lines('s2.jsonl') },
    subagents: [], priorIds: new Set(['msg_1']) });
  const t1 = s.turns.find(t => t.id === 'msg_1');
  assert.equal(t1.inherited, true);
  assert.equal(s.turns.find(t => t.id === 'msg_4').inherited, false);
  assert.ok(s.events.filter(e => e.messageId === 'msg_1').every(e => e.inherited === true));
  assert.equal(s.events.find(e => e.messageId === 'msg_4').inherited, undefined);
  assert.equal(s.totals.total, 12);
});

test('title falls back to ai-title, then first user text (60 chars)', () => {
  const long = '가'.repeat(100);
  const user = JSON.stringify({ type: 'user', timestamp: '2026-11-30T10:00:00Z', message: { content: long } });
  const mk = extra => buildSession({ id: 'x', main: { file: '/x.jsonl', lines: [user, ...extra] }, subagents: [], priorIds: new Set() });
  assert.equal(mk([]).title, '가'.repeat(60));
  assert.equal(mk([JSON.stringify({ type: 'ai-title', aiTitle: 'AI 제목' })]).title, 'AI 제목');
  assert.equal(buildSession({ id: 'y', main: { file: '/y.jsonl', lines: [] }, subagents: [], priorIds: new Set() }).title, null);
});

test('equal timestamps keep file order; line refs are 1-based', () => {
  const t = '2026-11-30T10:00:00Z';
  const a = JSON.stringify({ type: 'user', timestamp: t, message: { content: 'A' } });
  const b = JSON.stringify({ type: 'user', timestamp: t, message: { content: 'B' } });
  const s = buildSession({ id: 'x', main: { file: '/x.jsonl', lines: [a, b] }, subagents: [], priorIds: new Set() });
  assert.deepEqual(s.events.map(e => e.text), ['A', 'B']);
  assert.equal(s.events[0].rawRef, '/x.jsonl#1');
});

const mkLine = o => JSON.stringify(o);
const subOf = (id, ts) => ({ file: '/sub.jsonl', agentId: id, lines: [mkLine({ type: 'assistant', timestamp: ts, isSidechain: true, agentId: id,
  message: { id: 'msg_x_' + id, model: 'm', content: [{ type: 'tool_use', id: 'tu_s', name: 'Grep', input: {} }], usage: { input_tokens: 1, output_tokens: 1 } } })] });
const withResult = (content, subs) => buildSession({ id: 'x', main: { file: '/m.jsonl', lines: [
  mkLine({ type: 'assistant', timestamp: '2026-11-30T10:00:01Z', message: { id: 'm1', model: 'm', content: [{ type: 'tool_use', id: 'tu_1', name: 'Agent', input: {} }], usage: { output_tokens: 1 } } }),
  mkLine({ type: 'user', timestamp: '2026-11-30T10:00:09Z', message: { content: [{ type: 'tool_result', tool_use_id: 'tu_1', content }] } }),
  mkLine({ type: 'user', timestamp: '2026-11-30T10:00:10Z', message: { content: 'later' } }),
] }, subagents: subs, priorIds: new Set() });

test('long hand-back result: agentId after char 1000 still anchors the subagent block', () => {
  const s = withResult('x'.repeat(1500) + '\nagentId: ab12\n' + 'y'.repeat(600), [subOf('ab12', '2026-11-30T10:00:02Z')]);
  const i = s.events.findIndex(e => e.kind === 'tool_result');
  assert.equal(s.events[i + 1].agentId, 'ab12');
});

test('id not in "agentId:" form is not used as anchor', () => {
  const s = withResult('mentions ab12 in passing, also agentId: ab123', [subOf('ab12', '2026-11-30T10:00:02Z')]);
  const i = s.events.findIndex(e => e.kind === 'tool_result');
  assert.notEqual(s.events[i + 1]?.agentId, 'ab12'); // stays at ts position (before the result)
  assert.equal(s.events[i - 1].agentId, 'ab12');
});

test('inherited prefix: copied user + tool_result inherited, msg_4 events are not', () => {
  const s = buildSession({ id: 's2', main: { file: dir + 's2.jsonl', lines: lines('s2.jsonl') },
    subagents: [], priorIds: new Set(['msg_1']) });
  assert.equal(s.events.find(e => e.kind === 'user').inherited, true);
  assert.equal(s.events.find(e => e.kind === 'tool_result').inherited, true);
  assert.equal(s.events.find(e => e.messageId === 'msg_4').inherited, undefined);
  assert.equal(s.totals.total, 12);
});

test('resumed session: new user prompt after the copied block is not inherited', () => {
  const s = buildSession({ id: 's2', main: { file: dir + 's2.jsonl', lines: lines('s2.jsonl') },
    subagents: [], priorIds: new Set(['msg_1']) });
  const users = s.events.filter(e => e.kind === 'user');
  assert.equal(users.find(e => e.text === '로그인 버그 고쳐줘').inherited, true);
  assert.equal(users.find(e => e.text === '이어서 해줘').inherited, undefined);
  assert.equal(s.totals.total, 12);
});
