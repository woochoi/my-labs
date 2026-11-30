// vLLM Prometheus /metrics helpers.

/** Base URL (…/v1, …/v1/chat/completions) -> <root>/metrics. Empty base -> ''. */
export function metricsUrl(baseUrl) {
  let u = String(baseUrl ?? '').trim();
  if (!u) return '';
  u = u.replace(/\/+$/, '');
  u = u.replace(/\/v1\/chat\/completions$/, '').replace(/\/v1$/, '');
  return u.replace(/\/+$/, '') + '/metrics';
}

// Split one sample line into { name, value }. Handles '}' and spaces inside quoted label values.
function parseLine(line) {
  const m = /^([A-Za-z_:][A-Za-z0-9_:]*)/.exec(line);
  if (!m) return null;
  const name = m[1];
  let i = name.length;
  if (line[i] === '{') {
    let inQuote = false;
    for (i += 1; i < line.length; i++) {
      const c = line[i];
      if (inQuote) {
        if (c === '\\') i++;
        else if (c === '"') inQuote = false;
      } else if (c === '"') inQuote = true;
      else if (c === '}') break;
    }
    if (i >= line.length) return null;
    i++;
  }
  const rest = line.slice(i).trim().split(/\s+/)[0];
  if (!rest) return null;
  const value = Number(rest);
  return Number.isFinite(value) ? { name, value } : null;
}

export function parseMetrics(text) {
  const sums = new Map();
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const p = parseLine(line);
    if (p) sums.set(p.name, (sums.get(p.name) ?? 0) + p.value);
  }
  const get = n => (sums.has(n) ? sums.get(n) : null);
  let kv = get('vllm:kv_cache_usage_perc') ?? get('vllm:gpu_cache_usage_perc');
  if (kv !== null) {
    if (kv <= 1) kv *= 100;
    kv = Math.round(kv * 10) / 10;
  }
  return {
    promptTokens: get('vllm:prompt_tokens_total'),
    generationTokens: get('vllm:generation_tokens_total'),
    running: get('vllm:num_requests_running'),
    waiting: get('vllm:num_requests_waiting'),
    kvCachePct: kv,
  };
}
