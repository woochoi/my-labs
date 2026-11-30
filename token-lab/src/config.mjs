import fs from 'node:fs';
import path from 'node:path';

const DEFAULTS = { vllmUrl: '', vllmModel: '' };

export function loadConfig(home) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
    return {
      vllmUrl: typeof j?.vllmUrl === 'string' ? j.vllmUrl : DEFAULTS.vllmUrl,
      vllmModel: typeof j?.vllmModel === 'string' ? j.vllmModel : DEFAULTS.vllmModel,
    };
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveConfig(home, cfg) {
  fs.mkdirSync(home, { recursive: true });
  const clean = { vllmUrl: String(cfg?.vllmUrl ?? '').trim(), vllmModel: String(cfg?.vllmModel ?? '').trim() };
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(clean, null, 2));
  return clean;
}
