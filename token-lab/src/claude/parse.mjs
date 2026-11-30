// Claude Code JSONL 레코드 1개 → 화면용 이벤트 0개 이상 (+ assistant 의 usage).
import { PREVIEW_CHARS } from '../tokens.mjs';

// 화면에 쓰지 않는 내부 레코드. (cost-state, ai-title, custom-title 은 Task 2 에서 따로 읽는다.)
const IGNORED = new Set([
  'api-request', 'api-request-blob', 'api-request-shape', 'file-history-snapshot',
  'file-history-delta', 'queue-operation', 'last-prompt', 'mode', 'permission-mode',
  'session-owner', 'atis-latch', 'relocated', 'agent-name', 'tools-used',
  'cost-state', 'ai-title', 'custom-title',
]);

const SUMMARY_KEYS = ['file_path', 'command', 'pattern', 'description', 'url'];

function preview(s) {
  return s.length > PREVIEW_CHARS ? s.slice(0, PREVIEW_CHARS) + '…' : s;
}

function summarizeInput(input) {
  if (!input || typeof input !== 'object') return '';
  let v;
  for (const k of SUMMARY_KEYS) {
    if (typeof input[k] === 'string' && input[k]) { v = input[k]; break; }
  }
  if (v === undefined) v = Object.values(input).find(x => typeof x === 'string');
  if (v === undefined) return '';
  return v.length > 80 ? v.slice(0, 80) + '…' : v;
}

// tool_result content → { text(전체), size(글자 수) }. 이미지는 '[이미지]' 표시만 하고 크기에서 뺀다.
function flattenResult(content) {
  if (typeof content === 'string') return { text: content, size: content.length };
  if (!Array.isArray(content)) return { text: '', size: 0 };
  let text = '', size = 0;
  const parts = [];
  for (const b of content) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && typeof b.text === 'string') { parts.push(b.text); size += b.text.length; }
    else if (b.type === 'image') parts.push('[이미지]');
  }
  text = parts.join('\n');
  return { text, size };
}

/**
 * @param {object} rec
 * @param {{file:string, line:number}} ref
 * @returns {{events: import('../tokens.mjs').Event[], usage?: object}}
 */
export function parseRecord(rec, ref) {
  try {
    return parse(rec, ref);
  } catch {
    return { events: [] };
  }
}

function parse(rec, ref) {
  if (!rec || typeof rec !== 'object') return { events: [] };
  const type = rec.type;
  if (typeof type !== 'string' || IGNORED.has(type)) return { events: [] };

  const rawRef = `${ref.file}#${ref.line}`;
  const sidechain = rec.isSidechain === true;
  const agentId = typeof rec.agentId === 'string' ? rec.agentId : undefined;
  const ts = typeof rec.timestamp === 'string' ? rec.timestamp : '';
  const mk = (idx, kind, text, extra = {}) => {
    const e = { id: `${rawRef}:${idx}`, source: 'claude', kind, ts, text, sidechain, rawRef, ...extra };
    if (agentId !== undefined) e.agentId = agentId;
    return e;
  };

  if (type === 'user') {
    const content = rec.message?.content;
    const textKind = rec.isMeta === true ? 'system' : 'user';
    if (typeof content === 'string') return { events: [mk(0, textKind, preview(content))] };
    if (!Array.isArray(content)) return { events: [] };
    const events = [];
    content.forEach((b, i) => {
      if (!b || typeof b !== 'object') return;
      if (b.type === 'text' && typeof b.text === 'string') events.push(mk(i, textKind, preview(b.text)));
      else if (b.type === 'image') events.push(mk(i, textKind, '[이미지]'));
      else if (b.type === 'tool_result') {
        const { text, size } = flattenResult(b.content);
        events.push(mk(i, 'tool_result', preview(text), {
          tool: { name: '', useId: String(b.tool_use_id ?? ''), isError: b.is_error === true, size },
        }));
      }
    });
    return { events };
  }

  if (type === 'assistant') {
    const msg = rec.message && typeof rec.message === 'object' ? rec.message : {};
    const messageId = typeof msg.id === 'string' ? msg.id : undefined;
    const extra = messageId !== undefined ? { messageId } : {};
    const events = [];
    if (typeof msg.content === 'string') {
      events.push(mk(0, 'assistant', preview(msg.content), extra));
    } else if (Array.isArray(msg.content)) {
      msg.content.forEach((b, i) => {
        if (!b || typeof b !== 'object') return;
        if (b.type === 'thinking') {
          events.push(mk(i, 'thinking', preview(typeof b.thinking === 'string' ? b.thinking : ''), extra));
        } else if (b.type === 'text') {
          events.push(mk(i, 'assistant', preview(typeof b.text === 'string' ? b.text : ''), extra));
        } else if (b.type === 'tool_use') {
          const name = String(b.name ?? '');
          events.push(mk(i, 'tool_call', summarizeInput(b.input), {
            ...extra, tool: { name, useId: String(b.id ?? '') },
          }));
        }
      });
    }
    const out = { events };
    if (messageId !== undefined && msg.usage && typeof msg.usage === 'object') {
      out.usage = { messageId, model: String(msg.model ?? ''), ts, usage: msg.usage, sidechain };
      if (agentId !== undefined) out.usage.agentId = agentId;
    }
    return out;
  }

  if (type === 'system') {
    const sub = typeof rec.subtype === 'string' ? rec.subtype : '';
    const detail = typeof rec.content === 'string' ? ` ${rec.content}` : '';
    return { events: [mk(0, 'system', preview(`${sub}${detail}`.trim()))] };
  }

  return { events: [mk(0, 'other', type)] };
}
