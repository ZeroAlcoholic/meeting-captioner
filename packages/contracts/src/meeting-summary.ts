/**
 * Post-meeting summary request, shared by the two places that call the model:
 * services/online (`/summarize`) and the phone build's in-browser broker.
 * Keeping the prompt, model ids, request bodies and response readers here means
 * the two paths cannot drift apart.
 */

export const GEMINI_SUMMARY_MODEL = 'gemini-3.8-flash';
export const OPENAI_SUMMARY_MODEL = 'gpt-5.4-mini';
export const GEMINI_SUMMARY_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_SUMMARY_MODEL}:generateContent`;
export const OPENAI_SUMMARY_URL = 'https://api.openai.com/v1/chat/completions';
/**
 * Server-sent-event variant of GEMINI_SUMMARY_URL, for a caller that is a
 * browser. Some browsers drop a request that receives no bytes for about a
 * minute; a streamed answer keeps bytes on the wire, a single-shot one is
 * silent until the model has finished.
 */
export const GEMINI_SUMMARY_STREAM_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_SUMMARY_MODEL}:streamGenerateContent?alt=sse`;

/**
 * Deadline for ONE summary generation call. A summary is a full non-streamed
 * generation over the whole meeting, so it runs for tens of seconds. It must
 * not share the few-second deadline used for minting session credentials: that
 * deadline aborts every real summary before the model finishes.
 */
export const SUMMARY_UPSTREAM_TIMEOUT_MS = 180_000;

/**
 * Deadline for the whole request, both providers together. Kept under the
 * five minutes after which some browsers give up on a silent request, so the
 * caller always gets an answer it can show.
 */
export const SUMMARY_TOTAL_BUDGET_MS = 240_000;
const SUMMARY_MIN_ATTEMPT_MS = 20_000;

/**
 * Deadline for the next provider attempt, or null when too little of the
 * total budget is left for an attempt to be worth starting.
 */
export function nextSummaryAttemptTimeoutMs(
  elapsedMs: number,
  perAttemptMs: number = SUMMARY_UPSTREAM_TIMEOUT_MS,
): number | null {
  const remaining = SUMMARY_TOTAL_BUDGET_MS - elapsedMs;
  if (remaining < SUMMARY_MIN_ATTEMPT_MS) return null;
  return Math.min(perAttemptMs, remaining);
}

export const SUMMARY_MAX_TRANSCRIPT_CHARS = 200_000;

export type SummaryProvider = 'gemini' | 'openai';

/**
 * The summary is written in two passes over the same transcript. Meetings
 * differ too much for one fixed report shape (a decision meeting has action
 * items; an overseas seminar that was only listened to has none), and a fixed
 * list of meeting types chosen by code would mislabel the ones it did not
 * foresee. So the first pass describes the occasion in free text, and the
 * second pass lets the model pick the report structure that fits, with that
 * description in hand. Code only carries the text across; the transcript stays
 * the single source of facts.
 */
export const SUMMARY_BRIEF_SYSTEM_PROMPT =
  '你是會議記錄者。請只根據提供的逐字稿，用台灣繁體中文慣用語寫三到五句的「會議速寫」，連成一段，依序說明：' +
  '這是什麼場合（例如內部決策會議、專案進度同步、對外研討會或演講、教育訓練、訪談、非正式討論）；主題是什麼；' +
  '說話者與聽者的關係或情境；聽的人最需要從這場會議帶走什麼。' +
  '只寫逐字稿看得出來的事，不要猜。看不出來的項目合併成最後一句交代即可（例如「場合與與會者關係逐字稿看不出來」），不要逐項重複。不要條列、不要標題、不要時間戳記。';

/** A brief is a few sentences; one this long has run away from its instructions. */
export const SUMMARY_BRIEF_MAX_CHARS = 1_000;
/**
 * Deadline for the brief: for one provider attempt, and for the caller's whole
 * wait. The brief is an aid, so a slow one is dropped and the report starts.
 */
export const SUMMARY_BRIEF_TIMEOUT_MS = 20_000;

export const SUMMARY_SYSTEM_PROMPT =
  '你是專業會議記錄者。請只根據提供的逐字稿，以台灣繁體中文慣用語寫出忠實、可直接使用的會議摘要報告。\n' +
  '【忠實原則】\n' +
  '- 只寫逐字稿中實際出現的內容。逐字稿沒有的決議、待辦、負責人、時程與數字一律不寫，也不推測。\n' +
  '- 關鍵金額、百分比、指標、人名、專有名詞與英文縮寫照原文完整保留。\n' +
  '- 逐字稿是語音辨識的結果，可能有錯字或同音誤植。語意不明或前後矛盾的地方標示「（逐字稿不清楚）」，不要自行補完。\n' +
  '- 每個重點後面標註時間錨點，格式照逐字稿行首的時間戳記（例如 [MM:SS]）。時間錨點只能取自逐字稿行首的時間戳記；逐字稿沒有時間戳記時一律不標註、不得自行推估。\n' +
  '- 人名與部門、職稱、負責事項的對應只照逐字稿明說的寫，不要自行配對。逐字稿沒有標示說話者時，不要替說話者加上身分（例如主持人、主管、講者）。\n' +
  '- 已知的收音或連線中斷缺口要註明，不得跨缺口臆測。\n' +
  '【報告結構】\n' +
  '- 第一段固定為【會議概要】：兩到四句，說明這是什麼場合、主題，以及結論或主旨。\n' +
  '- 其後的段落由你依這場會議的性質決定，段落標題用【】。決策或專案會議適合寫決議、待辦事項（每項一行，寫成「具體行動｜負責方｜時程」；逐字稿沒有明說負責方或時程時，該處寫「未提及」，不要推測）、未定案議題與風險；研討會、演講或教育訓練適合寫主要論點、關鍵數據與案例、可借鏡之處、問答重點；訪談適合寫受訪者的觀點與待追問事項。\n' +
  '- 輸出純文字，畫面不會轉譯 Markdown：不要用表格、粗體符號或 # 標題；條列一律以「- 」開頭。\n' +
  '- 不適用的段落不要硬套，也不要為了湊段落而寫空話。例如純聽講的場合沒有待辦，就不要列待辦。\n' +
  '- 嚴禁「討論了…」這類沒有內容的描述；每一點都要有具體事實。\n' +
  '- 篇幅與會議內容相稱：重點完整，但不逐句複述逐字稿。';

export function buildSummaryBriefUserPrompt(transcript: string): string {
  return `逐字稿：\n${transcript}`;
}

export function buildSummaryUserPrompt(
  transcript: string,
  gaps?: readonly string[],
  brief?: string,
): string {
  const parts: string[] = [];
  const occasion = brief?.trim().slice(0, SUMMARY_BRIEF_MAX_CHARS);
  if (occasion) {
    parts.push(
      `會議速寫（先前依同一份逐字稿寫成，只用來決定報告的結構與重點；所有事實仍以逐字稿為準，兩者不符時以逐字稿為準）：\n${occasion}`,
    );
  }
  if (gaps && gaps.length > 0) {
    parts.push(
      `已知收音／連線中斷缺口（此區間無紀錄，請在報告中註明並切勿臆測）：${gaps.join('；')}`,
    );
  }
  parts.push(`逐字稿：\n${transcript}`);
  return parts.join('\n\n');
}

export function geminiSummaryRequestBody(
  userPrompt: string,
  systemPrompt: string = SUMMARY_SYSTEM_PROMPT,
): Record<string, unknown> {
  return {
    systemInstruction: { parts: [{ text: systemPrompt }] },
    contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
    generationConfig: { thinkingConfig: { thinkingLevel: 'low' } },
  };
}

export function openaiSummaryRequestBody(
  userPrompt: string,
  options: { stream?: boolean; systemPrompt?: string } = {},
): Record<string, unknown> {
  return {
    model: OPENAI_SUMMARY_MODEL,
    ...(options.stream ? { stream: true } : {}),
    messages: [
      { role: 'system', content: options.systemPrompt ?? SUMMARY_SYSTEM_PROMPT },
      { role: 'user', content: userPrompt },
    ],
  };
}

/**
 * `reason` is a provider-reported code (finish or block reason), safe to log
 * and to show: it never contains transcript or key material.
 */
export type SummaryReadResult =
  | {
      ok: true;
      summary: string;
      /** The text ends early: output limit reached, or `stopped`. */
      truncated: boolean;
      /**
       * Set when the provider (or the connection) cut the answer off part-way.
       * The text is worth showing only if no other provider can do better, so a
       * caller with another provider left should try it first.
       */
      stopped?: string;
    }
  | { ok: false; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function code(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z_]{1,40}$/.test(value) ? value : undefined;
}

export function readGeminiSummary(data: unknown): SummaryReadResult {
  if (!isRecord(data)) return { ok: false, reason: 'malformed_response' };
  const candidates = Array.isArray(data['candidates']) ? data['candidates'] : [];
  const first: unknown = candidates[0];
  if (!isRecord(first)) {
    const feedback = data['promptFeedback'];
    const blocked = isRecord(feedback) ? code(feedback['blockReason']) : undefined;
    return { ok: false, reason: blocked ? `blocked_${blocked}` : 'no_candidates' };
  }
  const finish = code(first['finishReason']);
  const content = first['content'];
  const parts = isRecord(content) && Array.isArray(content['parts']) ? content['parts'] : [];
  const summary = parts
    // Thought parts are the model's reasoning, not the answer.
    .filter((part): part is Record<string, unknown> => isRecord(part) && part['thought'] !== true)
    .map((part) => (typeof part['text'] === 'string' ? part['text'] : ''))
    .join('')
    .trim();
  if (!summary) return { ok: false, reason: finish ? `empty_${finish}` : 'empty' };
  // Any other reason (SAFETY, RECITATION, ...) means the provider stopped the
  // answer part-way.
  if (finish && finish !== 'STOP' && finish !== 'MAX_TOKENS') {
    return { ok: true, summary, truncated: true, stopped: finish };
  }
  return { ok: true, summary, truncated: finish === 'MAX_TOKENS' };
}

export function readOpenAISummary(data: unknown): SummaryReadResult {
  if (!isRecord(data)) return { ok: false, reason: 'malformed_response' };
  const choices = Array.isArray(data['choices']) ? data['choices'] : [];
  const first: unknown = choices[0];
  if (!isRecord(first)) return { ok: false, reason: 'no_choices' };
  const finish = code(first['finish_reason']);
  const message = first['message'];
  const content = isRecord(message) ? message['content'] : undefined;
  const summary = typeof content === 'string' ? content.trim() : '';
  if (!summary) {
    const refused = isRecord(message) && typeof message['refusal'] === 'string';
    return { ok: false, reason: refused ? 'refused' : finish ? `empty_${finish}` : 'empty' };
  }
  if (finish && finish !== 'stop' && finish !== 'length') {
    return { ok: true, summary, truncated: true, stopped: finish };
  }
  return { ok: true, summary, truncated: finish === 'length' };
}

/** JSON payloads of a server-sent-event body; null when one of them is not JSON. */
function eventStreamPayloads(body: string): unknown[] | null {
  const payloads: unknown[] = [];
  for (const event of body.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .join('\n');
    if (!data || data === '[DONE]') continue;
    try {
      payloads.push(JSON.parse(data));
    } catch {
      return null;
    }
  }
  return payloads;
}

/**
 * Read a streamed summary (GEMINI_SUMMARY_STREAM_URL, or OpenAI with
 * `stream: true`) once the whole body has arrived. The pieces are folded into
 * the single-shot response shape and judged by the same reader, so the two
 * transports cannot disagree. A stream that breaks off before the provider
 * reports a finish reason yields its text marked `stopped`, never as a
 * complete summary.
 */
export function readSummaryEventStream(provider: SummaryProvider, body: string): SummaryReadResult {
  const payloads = eventStreamPayloads(body);
  if (!payloads) return { ok: false, reason: 'malformed_response' };
  let text = '';
  let finish: unknown;
  let sawAnswer = false;
  let refusal: string | undefined;
  let promptFeedback: unknown;
  let broken: string | undefined;
  for (const payload of payloads) {
    if (!isRecord(payload)) return { ok: false, reason: 'malformed_response' };
    if (payload['error'] !== undefined) {
      broken = 'stream_error';
      break;
    }
    if (provider === 'gemini') {
      if (payload['promptFeedback'] !== undefined) promptFeedback = payload['promptFeedback'];
      const first: unknown = Array.isArray(payload['candidates']) ? payload['candidates'][0] : null;
      if (!isRecord(first)) continue;
      sawAnswer = true;
      if (typeof first['finishReason'] === 'string') finish = first['finishReason'];
      const content = first['content'];
      const parts = isRecord(content) && Array.isArray(content['parts']) ? content['parts'] : [];
      for (const part of parts) {
        if (isRecord(part) && part['thought'] !== true && typeof part['text'] === 'string') {
          text += part['text'];
        }
      }
    } else {
      const first: unknown = Array.isArray(payload['choices']) ? payload['choices'][0] : null;
      if (!isRecord(first)) continue;
      sawAnswer = true;
      if (typeof first['finish_reason'] === 'string') finish = first['finish_reason'];
      const delta = first['delta'];
      if (!isRecord(delta)) continue;
      if (typeof delta['content'] === 'string') text += delta['content'];
      if (typeof delta['refusal'] === 'string') refusal = (refusal ?? '') + delta['refusal'];
    }
  }
  if (!broken && sawAnswer && finish === undefined) broken = 'stream_incomplete';
  if (broken) {
    const partial = text.trim();
    return partial
      ? { ok: true, summary: partial, truncated: true, stopped: broken }
      : { ok: false, reason: broken };
  }
  if (provider === 'gemini') {
    return readGeminiSummary({
      candidates: sawAnswer ? [{ finishReason: finish, content: { parts: [{ text }] } }] : [],
      promptFeedback,
    });
  }
  if (!sawAnswer) return { ok: false, reason: 'no_choices' };
  return readOpenAISummary({
    choices: [{ finish_reason: finish, message: { content: text, refusal } }],
  });
}
