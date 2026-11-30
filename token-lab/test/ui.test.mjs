// 화면(public/index.html) 정적 검사: 필수 문구, SSE 연결, 외부 자원 금지.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const html = fs.readFileSync(fileURLToPath(new URL('../public/index.html', import.meta.url)), 'utf8');

test('title and SSE stream connection', () => {
  assert.ok(html.includes('<title>token-lab</title>'));
  assert.ok(html.includes("EventSource('/api/stream"));
});

test('all 8 kind labels are present', () => {
  for (const label of ['USER', 'SYSTEM', 'THINKING', 'TOOL CALL', 'TOOL RESULT', 'ASSISTANT', 'REASONING', '기타']) {
    assert.ok(html.includes(label), label);
  }
});

test('required Korean strings are present', () => {
  for (const s of ['이어받은 기록', '그중 서브에이전트', '구독 청구액 아님', '지표 없음',
    '아직 Claude Code 기록이 없어요', '생각 (내용 비공개)', '이전 항목 더 보기', '기타 보기']) {
    assert.ok(html.includes(s), s);
  }
});

test('kind and legend colors from the brief', () => {
  for (const c of ['#3b82f6', '#6b7280', '#a855f7', '#f59e0b', '#10b981', '#ef4444', '#9ca3af', '#94a3b8', '#64748b']) {
    assert.ok(html.toLowerCase().includes(c), c);
  }
});

test('glossary tooltips', () => {
  for (const s of ['이전 요청에서 저장해 둔 앞부분을 다시 쓴 토큰. 새로 계산하지 않아 싸고 빠르다',
    '다음 요청에서 다시 쓰려고 이번에 저장한 토큰. 첫 요청의 큰 값은 시스템 프롬프트와 도구 정의다',
    '답하기 전에 모델이 추론에 쓴 토큰. 출력 토큰에 포함된다']) {
    assert.ok(html.includes(s), s);
  }
});

test('no external scripts or stylesheets', () => {
  assert.doesNotMatch(html, /<script[^>]*\ssrc\s*=\s*["']?https?:\/\//i);
  assert.doesNotMatch(html, /<link[^>]*\shref\s*=\s*["']?https?:\/\//i);
  assert.doesNotMatch(html, /@import/i);
});

test('every POST sends content-type application/json', () => {
  const posts = html.match(/method:\s*'POST'[^}]*/g) || [];
  assert.ok(posts.length >= 2, 'expected config and clear POSTs');
  for (const p of posts) assert.match(p, /content-type['"]?\s*:\s*'application\/json'/, p);
});

test('log data is never written with innerHTML', () => {
  assert.doesNotMatch(html, /\.innerHTML\s*=/);
  assert.doesNotMatch(html, /insertAdjacentHTML/);
});

// ---- review fix round 1 ----
const fnBody = (name) => {
  const i = html.indexOf(`function ${name}(`);
  assert.ok(i >= 0, name);
  return html.slice(i, html.indexOf('\n}\n', i));
};

test('"둘 다" range skips inherited events', () => {
  assert.match(fnBody('range'), /e\.inherited/);
});

test('reload failure replays the queue, shows a notice and retries', () => {
  const body = fnBody('reloadSession');
  const c = body.slice(body.indexOf('catch'));
  assert.match(c, /S\.queue\s*=\s*\[\]/);
  assert.match(c, /applyUpdate\(/);
  assert.match(c, /setTimeout\(/);
  assert.ok(html.includes('세션을 다시 불러오지 못했어요. 잠시 후 다시 시도해요.'));
});

test('session list failure shows a Korean message and retries', () => {
  const c = fnBody('loadSessions');
  assert.ok(html.includes('세션 목록을 불러오지 못했어요. token-lab이 실행 중인지 확인해 주세요.'));
  assert.match(c.slice(c.indexOf('catch')), /setTimeout\(/);
});

test('turn list keeps a usable height and one-line labels', () => {
  assert.match(html, /#turns\s*\{[^}]*min-height:\s*240px/);
  assert.match(html, /\.tlab\s*\{[^}]*white-space:\s*nowrap[^}]*text-overflow:\s*ellipsis/);
});

// ---- final fix wave ----
test('final fixes: strings and behaviors present in the page', () => {
  for (const s of ['생각 토큰 수 미제공', '출력(생각 포함)', '일부 vLLM 응답은 생각 토큰 수를 따로 알려 주지 않아요',
    '턴 \' + fmt(tot.turns) + \'개 (서브에이전트 포함)',
    '모델명은 기록용이에요. 실제 모델은 요청을 보내는 쪽(다른 실습 도구나 내 코드)이 정해요.',
    "on('vllm-config', onVllmConfig)", "on('vllm-cleared', onVllmCleared)",
    '다른 창에서 설정이 바뀌었어요. 지금 고치던 값은 저장을 눌러야 반영돼요.']) {
    assert.ok(html.includes(s), s);
  }
  assert.ok(!html.includes('메인 세션 턴'));
  assert.match(fnBody('renderSessionSelect'), /document\.activeElement === sel/);
  assert.match(html, /\$\('sess'\)\.addEventListener\('blur'/);
  assert.match(fnBody('applyUpdate'), /findIndex/);
  assert.match(fnBody('appendToView'), /replaceWith/);
});
