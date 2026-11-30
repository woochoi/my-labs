import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRecord } from '../src/claude/parse.mjs';
import { PREVIEW_CHARS } from '../src/tokens.mjs';

const ref = { file: '/p/s.jsonl', line: 3 };
const ts = '2026-11-30T01:00:00.000Z';

test('user string content → one user event with text', () => {
  const { events } = parseRecord({ type:'user', timestamp:ts, message:{ role:'user', content:'로그인 버그 고쳐줘' } }, ref);
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'user');
  assert.equal(events[0].text, '로그인 버그 고쳐줘');
  assert.equal(events[0].source, 'claude');
  assert.equal(events[0].ts, ts);
});
test('user isMeta → system event', () => {
  const { events } = parseRecord({ type:'user', isMeta:true, message:{ role:'user', content:'caveat' } }, ref);
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'system');
});
test('user tool_result block → tool_result event with useId, isError, size, preview', () => {
  const big = 'a'.repeat(2000);
  const { events } = parseRecord({ type:'user', message:{ role:'user', content:[
    { type:'tool_result', tool_use_id:'tu1', is_error:true, content: big } ] } }, ref);
  assert.equal(events.length, 1);
  const e = events[0];
  assert.equal(e.kind, 'tool_result');
  assert.equal(e.tool.useId, 'tu1');
  assert.equal(e.tool.isError, true);
  assert.equal(e.tool.size, 2000);
  assert.ok(e.text.length <= PREVIEW_CHARS + 1);
});
test('tool_result with array content (text + image) → size counts text, mentions [이미지]', () => {
  const { events } = parseRecord({ type:'user', message:{ role:'user', content:[
    { type:'tool_result', tool_use_id:'tu2', content:[
      { type:'text', text:'hello' }, { type:'image', source:{ type:'base64', data:'x'.repeat(100000) } } ] } ] } }, ref);
  const e = events[0];
  assert.equal(e.tool.size, 5);
  assert.ok(e.text.includes('[이미지]'));
  assert.ok(e.text.includes('hello'));
  assert.equal(e.tool.isError, false);
});
test('assistant thinking/text/tool_use blocks → events in order', () => {
  const { events } = parseRecord({ type:'assistant', timestamp:ts, message:{ id:'msg1', model:'m', content:[
    { type:'thinking', thinking:'음...' },
    { type:'text', text:'읽어볼게요' },
    { type:'tool_use', id:'tu9', name:'Read', input:{ file_path:'/a/b.js' } } ],
    usage:{ input_tokens:1, output_tokens:2 } } }, ref);
  assert.deepEqual(events.map(e => e.kind), ['thinking', 'assistant', 'tool_call']);
  assert.equal(events[0].text, '음...');
  assert.equal(events[0].tokens, undefined);
  const tc = events[2];
  assert.equal(tc.tool.name, 'Read');
  assert.equal(tc.tool.useId, 'tu9');
  assert.ok(tc.text.includes('/a/b.js'));
  assert.ok(events.every(e => e.messageId === 'msg1'));
});
test('tool input summary picks command, truncates to 80', () => {
  const { events } = parseRecord({ type:'assistant', message:{ id:'m', content:[
    { type:'tool_use', id:'t', name:'Bash', input:{ command:'x'.repeat(200), description:'d' } } ] } }, ref);
  assert.ok(events[0].text.includes('xxx'));
  assert.ok(events[0].text.length <= 81 + 'Bash'.length + 2);
  const { events: e2 } = parseRecord({ type:'assistant', message:{ id:'m', content:[
    { type:'tool_use', id:'t', name:'Custom', input:{ n:3, foo:'bar' } } ] } }, ref);
  assert.ok(e2[0].text.includes('bar'));
});
test('assistant record returns usage with messageId, model, sidechain=false', () => {
  const usage = { input_tokens:1, output_tokens:2 };
  const r = parseRecord({ type:'assistant', timestamp:ts, message:{ id:'msg1', model:'claude-x', content:[{ type:'text', text:'hi' }], usage } }, ref);
  assert.equal(r.usage.messageId, 'msg1');
  assert.equal(r.usage.model, 'claude-x');
  assert.equal(r.usage.ts, ts);
  assert.equal(r.usage.sidechain, false);
  assert.deepEqual(r.usage.usage, usage);
});
test('isSidechain + agentId propagate to events and usage', () => {
  const r = parseRecord({ type:'assistant', isSidechain:true, agentId:'a1', message:{ id:'m', model:'x', content:[{ type:'text', text:'hi' }], usage:{} } }, ref);
  assert.equal(r.events[0].sidechain, true);
  assert.equal(r.events[0].agentId, 'a1');
  assert.equal(r.usage.sidechain, true);
  assert.equal(r.usage.agentId, 'a1');
});
test('system record with subtype → system event including subtype', () => {
  const { events } = parseRecord({ type:'system', subtype:'turn_duration', durationMs:1234 }, ref);
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'system');
  assert.ok(events[0].text.includes('turn_duration'));
});
test('unknown type → other event; internal types → none', () => {
  const { events } = parseRecord({ type:'attachment', attachment:{} }, ref);
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'other');
  for (const type of ['api-request', 'file-history-snapshot', 'queue-operation', 'cost-state', 'ai-title']) {
    assert.deepEqual(parseRecord({ type }, ref).events, []);
  }
});
test('every event has rawRef file#line and a unique id', () => {
  const { events } = parseRecord({ type:'assistant', message:{ id:'m', content:[
    { type:'text', text:'a' }, { type:'text', text:'b' }, { type:'tool_use', id:'t', name:'X', input:{} } ] } }, ref);
  assert.equal(new Set(events.map(e => e.id)).size, 3);
  assert.ok(events.every(e => e.rawRef === '/p/s.jsonl#3'));
  assert.equal(events[1].id, '/p/s.jsonl#3:1');
});
test('never throws on odd input', () => {
  for (const rec of [{ type:'user' }, { type:'assistant' }, { type:'user', message:{ content:42 } },
    { type:'assistant', message:{ content:'plain' } }, {}, null, { type:'user', message:{ content:[null, 5, { type:'wat' }] } }]) {
    assert.doesNotThrow(() => parseRecord(rec, ref));
  }
});
