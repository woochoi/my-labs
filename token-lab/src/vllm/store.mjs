import fs from 'node:fs/promises';
import path from 'node:path';

function localDate(d = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const isDayFile = f => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f);

/** Daily JSONL store for proxied vLLM requests: <dir>/<YYYY-MM-DD>.jsonl (local date). */
export class VllmStore {
  constructor(dir) { this.dir = dir; }

  async append(entry) {
    await fs.mkdir(this.dir, { recursive: true });
    await fs.appendFile(path.join(this.dir, `${localDate()}.jsonl`), JSON.stringify(entry) + '\n');
  }

  async #files() {
    try {
      return (await fs.readdir(this.dir)).filter(isDayFile).sort();
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return [];
      throw e;
    }
  }

  async readAll() {
    const out = [];
    for (const f of await this.#files()) {
      let text;
      try { text = await fs.readFile(path.join(this.dir, f), 'utf8'); } catch { continue; }
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try { out.push(JSON.parse(line)); } catch { /* skip broken line */ }
      }
    }
    return out;
  }

  /** Removes only *.jsonl files in the directory. */
  async clear() {
    let names;
    try { names = await fs.readdir(this.dir); } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return;
      throw e;
    }
    for (const f of names) {
      if (f.endsWith('.jsonl')) await fs.rm(path.join(this.dir, f), { force: true });
    }
  }
}
