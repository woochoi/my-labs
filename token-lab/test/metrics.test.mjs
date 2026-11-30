import { test } from 'node:test';
import assert from 'node:assert/strict';
import { metricsUrl, parseMetrics } from '../src/vllm/metrics.mjs';

test('metricsUrl strips /v1, trailing slash, and chat path', () => {
  const want = 'https://x.ngrok-free.app/metrics';
  assert.equal(metricsUrl('https://x.ngrok-free.app/v1/'), want);
  assert.equal(metricsUrl('https://x.ngrok-free.app/v1'), want);
  assert.equal(metricsUrl('https://x.ngrok-free.app/v1/chat/completions'), want);
  assert.equal(metricsUrl('https://x.ngrok-free.app/'), want);
  assert.equal(metricsUrl('   '), '');
  assert.equal(metricsUrl(''), '');
});

test('parseMetrics sums labeled series and ignores comments', () => {
  const text = [
    '# HELP vllm:prompt_tokens_total Number of prefill tokens',
    '# TYPE vllm:prompt_tokens_total counter',
    'vllm:prompt_tokens_total{model_name="q"} 1200',
    'vllm:prompt_tokens_total{model_name="r"} 1200.0',
    'vllm:generation_tokens_total{model_name="q"} 5e2 1700000000',
    'vllm:num_requests_running{model_name="a b}c"} 2',
    'vllm:num_requests_waiting 1',
    'vllm:kv_cache_usage_perc{model_name="q"} 0.5',
  ].join('\n');
  assert.deepEqual(parseMetrics(text), {
    promptTokens: 2400, generationTokens: 500, running: 2, waiting: 1, kvCachePct: 50,
  });
});

test('parseMetrics returns nulls for non-vLLM text', () => {
  const nulls = { promptTokens: null, generationTokens: null, running: null, waiting: null, kvCachePct: null };
  assert.deepEqual(parseMetrics('<html>ngrok warning</html>'), nulls);
  assert.deepEqual(parseMetrics(''), nulls);
  assert.deepEqual(parseMetrics('vllm:num_requests_running NaN'), nulls);
});

test('kv cache falls back to gpu_cache_usage_perc and converts 0.42 -> 42', () => {
  assert.equal(parseMetrics('vllm:gpu_cache_usage_perc 0.42').kvCachePct, 42);
  assert.equal(parseMetrics('vllm:gpu_cache_usage_perc 0.4234').kvCachePct, 42.3);
  assert.equal(parseMetrics('vllm:kv_cache_usage_perc 0.1\nvllm:gpu_cache_usage_perc 0.9').kvCachePct, 10);
});
