import test from 'node:test';
import assert from 'node:assert/strict';
import { makeTurn, sumTurns, PREVIEW_CHARS } from '../src/tokens.mjs';

test('makeTurn splits thinking out of output', () => {
  const t = makeTurn({ id:'m1', source:'claude', ts:'t', model:'x', input:2, cacheRead:47569, cacheWrite:30102, output:343, thinking:17 });
  assert.equal(t.answerOutput, 326);
  assert.equal(t.total, 2 + 47569 + 30102 + 343);
});
test('sumTurns skips inherited, counts subagent and tools', () => {
  const a = makeTurn({ id:'a', source:'claude', ts:'', model:'', output:10, tools:['Read','Read'] });
  const b = makeTurn({ id:'b', source:'claude', ts:'', model:'', output:5, sidechain:true, tools:['Bash'] });
  const c = makeTurn({ id:'c', source:'claude', ts:'', model:'', output:99, inherited:true });
  const s = sumTurns([a, b, c]);
  assert.equal(s.total, 15); assert.equal(s.subagentTotal, 5); assert.equal(s.turns, 2);
  assert.deepEqual(s.toolCounts, { Read:2, Bash:1 });
});
test('makeTurn defaults and PREVIEW_CHARS', () => {
  const t = makeTurn({ id:'x', source:'vllm', ts:'', model:'' });
  assert.equal(t.total, 0); assert.equal(t.inherited, false); assert.equal(t.sidechain, false);
  assert.deepEqual(t.tools, []);
  assert.equal(PREVIEW_CHARS, 500);
});

test('makeTurn passes thinkingUnknown through, default false', () => {
  assert.equal(makeTurn({ id: 'a', source: 'vllm', ts: '', model: '' }).thinkingUnknown, false);
  assert.equal(makeTurn({ id: 'a', source: 'vllm', ts: '', model: '', thinkingUnknown: true }).thinkingUnknown, true);
});
