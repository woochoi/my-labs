// 세션 조립: 줄 단위 해석 결과를 모아 message.id 중복 제거, 서브에이전트 연결, 이어받은 기록 표시, 합계를 만든다.
import { parseRecord } from './parse.mjs';
import { makeTurn, sumTurns } from '../tokens.mjs';

const TITLE_CHARS = 60;

function num(v) { return typeof v === 'number' && Number.isFinite(v) ? v : 0; }

// 파일 하나를 읽어 이벤트, usage, 제목/비용 레코드를 모은다. 깨진 줄은 건너뛴다.
function fullResultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(b => (b && b.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('\n');
}

function readFile(file, lines, agentId, acc) {
  const events = [];
  lines.forEach((text, idx) => {
    if (typeof text !== 'string' || text.trim() === '') return;
    let rec;
    try { rec = JSON.parse(text); } catch { return; }
    if (!rec || typeof rec !== 'object') return;
    if (agentId === undefined) { // 제목/비용은 메인 파일에서만 읽는다.
      if (rec.type === 'custom-title') {
        const t = rec.customTitle ?? rec.title;
        if (typeof t === 'string' && t) acc.customTitle = t;
      } else if (rec.type === 'ai-title') {
        const t = rec.aiTitle ?? rec.title;
        if (typeof t === 'string' && t) acc.aiTitle = t;
      } else if (rec.type === 'cost-state' && typeof rec.totalCostUSD === 'number') {
        acc.costUsd = rec.totalCostUSD;
      }
    }
    const r = parseRecord(rec, { file, line: idx + 1 });
    // tool_result 전체 본문(미리보기는 잘려 있다)을 이벤트 id 로 따로 보관한다. agentId 연결용.
    if (rec.type === 'user' && Array.isArray(rec.message?.content)) {
      rec.message.content.forEach((b, bi) => {
        if (b && b.type === 'tool_result') acc.fullText.set(`${file}#${idx + 1}:${bi}`, fullResultText(b.content));
      });
    }
    for (const e of r.events) {
      if (agentId !== undefined) {
        e.sidechain = true;
        if (e.agentId === undefined) e.agentId = agentId;
      }
      events.push(e);
    }
    if (r.usage) {
      if (agentId !== undefined) {
        r.usage.sidechain = true;
        if (r.usage.agentId === undefined) r.usage.agentId = agentId;
      }
      acc.usages.push(r.usage);
    }
  });
  return events;
}

// ts 순 안정 정렬. ts가 빈 이벤트는 바로 앞 이벤트의 ts를 따른다.
function sortByTs(events) {
  let prev = '';
  const keyed = events.map((e, i) => {
    const k = e.ts || prev;
    prev = k;
    return { e, k, i };
  });
  keyed.sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : a.i - b.i));
  return keyed.map(x => x.e);
}

/**
 * @param {{ id:string, main:{file:string, lines:string[]},
 *   subagents:{file:string, agentId:string, lines:string[]}[], priorIds:Set<string> }} p
 */
export function buildSession({ id, main, subagents = [], priorIds = new Set() }) {
  const acc = { usages: [], fullText: new Map(), customTitle: null, aiTitle: null, costUsd: null };
  const mainEvents = sortByTs(readFile(main.file, main.lines, undefined, acc));
  const subBlocks = subagents.map(s => ({
    agentId: s.agentId,
    events: sortByTs(readFile(s.file, s.lines, s.agentId, acc)),
  }));

  // tool_result 의 도구 이름 채우기 (서브에이전트 포함 전체에서 useId로 연결)
  const allEvents = [...mainEvents, ...subBlocks.flatMap(b => b.events)];
  const nameByUse = new Map();
  for (const e of allEvents) if (e.kind === 'tool_call' && e.tool?.useId) nameByUse.set(e.tool.useId, e.tool.name);
  for (const e of allEvents) {
    if (e.kind === 'tool_result' && e.tool && !e.tool.name) e.tool.name = nameByUse.get(e.tool.useId) ?? '';
  }

  // 턴: message.id 별로 처음 usage 한 번. 그 메시지의 모든 tool_call 이름을 tools 에 모은다.
  const toolsByMsg = new Map();
  for (const e of allEvents) {
    if (e.kind === 'tool_call' && e.messageId) {
      if (!toolsByMsg.has(e.messageId)) toolsByMsg.set(e.messageId, []);
      toolsByMsg.get(e.messageId).push(e.tool.name);
    }
  }
  const turnById = new Map();
  for (const u of acc.usages) {
    if (turnById.has(u.messageId)) continue;
    const us = u.usage;
    turnById.set(u.messageId, makeTurn({
      id: u.messageId, source: 'claude', ts: u.ts, model: u.model,
      input: num(us.input_tokens), cacheRead: num(us.cache_read_input_tokens),
      cacheWrite: num(us.cache_creation_input_tokens), output: num(us.output_tokens),
      thinking: num(us.output_tokens_details?.thinking_tokens),
      tools: toolsByMsg.get(u.messageId) ?? [],
      sidechain: u.sidechain === true, agentId: u.agentId,
      inherited: priorIds.has(u.messageId),
    }));
  }
  const turns = sortByTs([...turnById.values()]);

  // 이벤트 표시: 생각 토큰, 이어받은 기록
  for (const e of allEvents) {
    const t = e.messageId ? turnById.get(e.messageId) : undefined;
    if (e.kind === 'thinking' && t) e.tokens = t.thinking;
    if (e.messageId && priorIds.has(e.messageId)) e.inherited = true;
  }
  // 복사된 기록은 앞부분이다: tool_result 는 짝 tool_call 이 이어받은 것이면, user/system 은 마지막으로 이어받은 assistant 쪽 이벤트보다 앞이면 이어받은 것.
  const inheritedUse = new Set(allEvents.filter(e => e.kind === 'tool_call' && e.inherited && e.tool?.useId).map(e => e.tool.useId));
  for (const e of allEvents) if (e.kind === 'tool_result' && inheritedUse.has(e.tool?.useId)) e.inherited = true;
  if (turns.some(t => t.inherited)) {
    const AS = new Set(['thinking', 'assistant', 'tool_call']);
    let last = -1;
    mainEvents.forEach((e, i) => { if (AS.has(e.kind) && e.inherited) last = i; });
    for (let i = 0; i < last; i++) {
      const e = mainEvents[i];
      if ((e.kind === 'user' || e.kind === 'system') && !e.messageId) e.inherited = true;
    }
  }

  // 서브에이전트 묶음을 agentId 가 나오는 tool_result 바로 뒤로 옮긴다. 못 찾으면 시간순 위치.
  const anchored = new Map(); // tool_result 이벤트 -> 블록들
  const floating = [];
  for (const b of subBlocks) {
    if (!b.events.length) continue;
    const re = new RegExp(`agentId:\\s*${b.agentId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`);
    const anchor = mainEvents.find(e => e.kind === 'tool_result' && re.test(acc.fullText.get(e.id) ?? e.text));
    if (anchor) {
      if (!anchored.has(anchor)) anchored.set(anchor, []);
      anchored.get(anchor).push(b.events);
    } else floating.push(...b.events);
  }
  let base = mainEvents;
  if (floating.length) base = sortByTs([...mainEvents, ...floating]); // 안정 정렬: 같으면 메인이 먼저
  const events = [];
  for (const e of base) {
    events.push(e);
    for (const blk of anchored.get(e) ?? []) events.push(...blk);
  }

  const firstUser = mainEvents.find(e => e.kind === 'user' && e.text);
  const title = acc.customTitle ?? acc.aiTitle ?? (firstUser ? firstUser.text.slice(0, TITLE_CHARS) : null);

  return { id, title, events, turns, totals: sumTurns(turns), costUsd: acc.costUsd };
}
