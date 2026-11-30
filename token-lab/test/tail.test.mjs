import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FileTail } from '../src/claude/tail.mjs';

async function tmp() { return fs.mkdtemp(path.join(os.tmpdir(), 'tl-tail-')); }

test('FileTail returns only complete lines and completes a partial line on next read', async () => {
  const d = await tmp(); const f = path.join(d, 'a.jsonl');
  await fs.writeFile(f, '{"a":1}\n{"b"');
  const t = new FileTail(f);
  assert.deepEqual(await t.read(), ['{"a":1}']);
  assert.deepEqual(await t.read(), []);
  await fs.appendFile(f, ':2}\n');
  assert.deepEqual(await t.read(), ['{"b":2}']);
});

test('FileTail restarts from 0 when file shrinks', async () => {
  const d = await tmp(); const f = path.join(d, 'a.jsonl');
  await fs.writeFile(f, '{"a":1}\n{"b":2}\n');
  const t = new FileTail(f);
  assert.equal((await t.read()).length, 2);
  await fs.writeFile(f, '{"c":3}\n');
  assert.deepEqual(await t.read(), ['{"c":3}']);
});

test('FileTail returns [] for a missing file', async () => {
  const d = await tmp();
  assert.deepEqual(await new FileTail(path.join(d, 'none.jsonl')).read(), []);
});

test('FileTail keeps multi-byte characters split across reads intact', async () => {
  const d = await tmp(); const f = path.join(d, 'a.jsonl');
  const bytes = Buffer.from('{"t":"한글"}\n');
  await fs.writeFile(f, bytes.subarray(0, 8)); // cuts inside a character
  const t = new FileTail(f);
  assert.deepEqual(await t.read(), []);
  await fs.appendFile(f, bytes.subarray(8));
  assert.deepEqual(await t.read(), ['{"t":"한글"}']);
});
