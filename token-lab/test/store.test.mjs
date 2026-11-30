import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { VllmStore } from '../src/vllm/store.mjs';

async function tmp() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'tl-store-'));
}

test('VllmStore append/readAll/clear round-trip', async () => {
  const root = await tmp();
  const dir = path.join(root, 'vllm');
  const s = new VllmStore(dir);
  assert.deepEqual(await s.readAll(), []);
  await s.append({ id: 'a', n: 1 });
  await s.append({ id: 'b', n: 2 });
  assert.deepEqual(await s.readAll(), [{ id: 'a', n: 1 }, { id: 'b', n: 2 }]);
  const files = await fs.readdir(dir);
  assert.equal(files.length, 1);
  assert.match(files[0], /^\d{4}-\d{2}-\d{2}\.jsonl$/);
  await fs.writeFile(path.join(dir, 'keep.txt'), 'x');
  await s.clear();
  assert.deepEqual(await s.readAll(), []);
  assert.deepEqual(await fs.readdir(dir), ['keep.txt']);
  await fs.rm(root, { recursive: true });
});

test('VllmStore readAll orders by file date and skips broken lines', async () => {
  const root = await tmp();
  const s = new VllmStore(root);
  await fs.writeFile(path.join(root, '2026-01-02.jsonl'), '{"id":"late"}\n');
  await fs.writeFile(path.join(root, '2026-01-01.jsonl'), '{"id":"e1"}\n{broken\n\n{"id":"e2"}\n');
  assert.deepEqual((await s.readAll()).map(e => e.id), ['e1', 'e2', 'late']);
  await fs.rm(root, { recursive: true });
});

test('VllmStore clear on missing dir is a no-op', async () => {
  const s = new VllmStore(path.join(os.tmpdir(), 'tl-nonexistent-' + Date.now()));
  await s.clear();
  assert.deepEqual(await s.readAll(), []);
});
