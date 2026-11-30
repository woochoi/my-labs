// 토큰 정의를 한곳에 모은다.
//   total = input + cacheRead + cacheWrite + output
//   thinking ⊂ output,  answerOutput = output - thinking
//   턴 하나 = message.id 하나(Claude) 또는 프록시 요청 하나(vLLM)

/** @typedef {'user'|'system'|'thinking'|'tool_call'|'tool_result'|'assistant'|'reasoning'|'other'} Kind */
/** @typedef {{ id:string, source:'claude'|'vllm', kind:Kind, ts:string, text:string,
 *   tool?:{ name:string, useId:string, isError?:boolean, size?:number },
 *   messageId?:string, tokens?:number, sidechain:boolean, agentId?:string,
 *   inherited?:boolean, rawRef:string }} Event */
/** @typedef {{ id:string, source:'claude'|'vllm', ts:string, model:string,
 *   input:number, cacheRead:number, cacheWrite:number, output:number, thinking:number,
 *   answerOutput:number, total:number, tools:string[], sidechain:boolean,
 *   agentId?:string, inherited:boolean,
 *   thinkingUnknown?:boolean }} Turn  thinkingUnknown: 생각 글은 있는데 서버가 생각 토큰 수를 안 알려 줌(thinking=0) */
/** @typedef {{ input:number, cacheRead:number, cacheWrite:number, output:number,
 *   thinking:number, total:number, subagentTotal:number, toolCounts:Record<string,number>,
 *   turns:number }} Totals */

/** 이벤트 text 미리보기 최대 글자 수. 원본은 /api/raw 로 따로 받는다. */
export const PREVIEW_CHARS = 500;

/**
 * @param {{id:string, source:'claude'|'vllm', ts:string, model:string, input?:number,
 *   cacheRead?:number, cacheWrite?:number, output?:number, thinking?:number,
 *   tools?:string[], sidechain?:boolean, agentId?:string, inherited?:boolean,
 *   thinkingUnknown?:boolean}} p
 * @returns {Turn}
 */
export function makeTurn({ id, source, ts, model, input = 0, cacheRead = 0, cacheWrite = 0,
  output = 0, thinking = 0, tools = [], sidechain = false, agentId, inherited = false, thinkingUnknown = false }) {
  const turn = {
    id, source, ts, model, input, cacheRead, cacheWrite, output, thinking,
    answerOutput: output - thinking,
    total: input + cacheRead + cacheWrite + output,
    tools, sidechain, inherited, thinkingUnknown,
  };
  if (agentId !== undefined) turn.agentId = agentId;
  return turn;
}

/**
 * 이어받은(inherited) 턴은 합계에서 제외한다.
 * @param {Turn[]} turns
 * @returns {Totals}
 */
export function sumTurns(turns) {
  const s = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, thinking: 0, total: 0,
    subagentTotal: 0, toolCounts: {}, turns: 0 };
  for (const t of turns) {
    if (t.inherited) continue;
    s.input += t.input; s.cacheRead += t.cacheRead; s.cacheWrite += t.cacheWrite;
    s.output += t.output; s.thinking += t.thinking; s.total += t.total;
    if (t.sidechain) s.subagentTotal += t.total;
    for (const name of t.tools) s.toolCounts[name] = (s.toolCounts[name] || 0) + 1;
    s.turns += 1;
  }
  return s;
}
