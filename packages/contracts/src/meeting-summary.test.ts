import { describe, expect, it } from 'vitest';
import {
  buildSummaryBriefUserPrompt,
  buildSummaryUserPrompt,
  geminiSummaryRequestBody,
  GEMINI_SUMMARY_URL,
  openaiSummaryRequestBody,
  readGeminiSummary,
  nextSummaryAttemptTimeoutMs,
  readOpenAISummary,
  readSummaryEventStream,
  SUMMARY_BRIEF_MAX_CHARS,
  SUMMARY_BRIEF_SYSTEM_PROMPT,
  SUMMARY_SYSTEM_PROMPT,
  SUMMARY_UPSTREAM_TIMEOUT_MS,
} from './meeting-summary.js';

describe('summary request', () => {
  it('keeps the key out of the Gemini URL and sends the shared prompt to both providers', () => {
    expect(GEMINI_SUMMARY_URL).not.toContain('key=');
    const gemini = geminiSummaryRequestBody('逐字稿：\n[00:01] hi') as {
      systemInstruction: { parts: Array<{ text: string }> };
      generationConfig: unknown;
    };
    expect(gemini.systemInstruction.parts[0]!.text).toBe(SUMMARY_SYSTEM_PROMPT);
    expect(gemini.generationConfig).toEqual({ thinkingConfig: { thinkingLevel: 'low' } });
    const openai = openaiSummaryRequestBody('x') as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(openai.messages[0]).toEqual({ role: 'system', content: SUMMARY_SYSTEM_PROMPT });
  });

  it('lists known gaps only when there are some', () => {
    expect(buildSummaryUserPrompt('T')).toBe('逐字稿：\nT');
    expect(buildSummaryUserPrompt('T', [])).toBe('逐字稿：\nT');
    expect(buildSummaryUserPrompt('T', ['01:10 麥克風中斷'])).toContain('01:10 麥克風中斷');
  });

  it('sends the brief pass its own instructions through the same request shape', () => {
    const gemini = geminiSummaryRequestBody('U', SUMMARY_BRIEF_SYSTEM_PROMPT) as {
      systemInstruction: { parts: Array<{ text: string }> };
    };
    expect(gemini.systemInstruction.parts[0]!.text).toBe(SUMMARY_BRIEF_SYSTEM_PROMPT);
    const openai = openaiSummaryRequestBody('U', {
      systemPrompt: SUMMARY_BRIEF_SYSTEM_PROMPT,
    }) as { messages: Array<{ role: string; content: string }> };
    expect(openai.messages[0]!.content).toBe(SUMMARY_BRIEF_SYSTEM_PROMPT);
    expect(buildSummaryBriefUserPrompt('T')).toBe('逐字稿：\nT');
  });

  it('hands the brief to the report as guidance that the transcript overrides', () => {
    const prompt = buildSummaryUserPrompt('T', ['01:10 麥克風中斷'], '  這是一場對外研討會。 ');
    expect(prompt).toContain('這是一場對外研討會。');
    expect(prompt).toContain('以逐字稿為準');
    expect(prompt).toContain('01:10 麥克風中斷');
    // The transcript comes last, after everything that frames it.
    expect(prompt.endsWith('逐字稿：\nT')).toBe(true);
    expect(prompt.indexOf('這是一場對外研討會。')).toBeLessThan(prompt.indexOf('01:10'));
    // An empty brief adds nothing; a runaway one is cut to size.
    expect(buildSummaryUserPrompt('T', undefined, '   ')).toBe('逐字稿：\nT');
    const long = buildSummaryUserPrompt('T', undefined, '長'.repeat(SUMMARY_BRIEF_MAX_CHARS + 50));
    expect(long.split('長').length - 1).toBe(SUMMARY_BRIEF_MAX_CHARS);
  });

  it('tells the report to stay with the transcript and fit the occasion', () => {
    // The two rules the product depends on: no invented facts, no forced sections.
    expect(SUMMARY_SYSTEM_PROMPT).toContain('只寫逐字稿中實際出現的內容');
    expect(SUMMARY_SYSTEM_PROMPT).toContain('不適用的段落不要硬套');
    expect(SUMMARY_SYSTEM_PROMPT).toContain('不得自行推估');
  });

  it('allows far longer than a credential mint, which is a few seconds', () => {
    expect(SUMMARY_UPSTREAM_TIMEOUT_MS).toBeGreaterThanOrEqual(120_000);
  });
});

describe('nextSummaryAttemptTimeoutMs', () => {
  it('gives the first attempt its full deadline and later ones what is left of the budget', () => {
    expect(nextSummaryAttemptTimeoutMs(0)).toBe(SUMMARY_UPSTREAM_TIMEOUT_MS);
    expect(nextSummaryAttemptTimeoutMs(180_000)).toBe(60_000);
    expect(nextSummaryAttemptTimeoutMs(0, 600_000)).toBe(240_000);
    expect(nextSummaryAttemptTimeoutMs(5_000, 30_000)).toBe(30_000);
  });

  it('stops starting attempts when too little time is left', () => {
    expect(nextSummaryAttemptTimeoutMs(230_000)).toBeNull();
    expect(nextSummaryAttemptTimeoutMs(999_000)).toBeNull();
  });
});

describe('readGeminiSummary', () => {
  it('joins answer parts and drops thought parts', () => {
    expect(
      readGeminiSummary({
        candidates: [
          {
            finishReason: 'STOP',
            content: {
              parts: [{ text: '想法', thought: true }, { text: '結論 A' }, { text: '。' }],
            },
          },
        ],
      }),
    ).toEqual({ ok: true, summary: '結論 A。', truncated: false });
  });

  it('flags a summary cut at the output limit', () => {
    expect(
      readGeminiSummary({
        candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '半段' }] } }],
      }),
    ).toEqual({ ok: true, summary: '半段', truncated: true });
  });

  it('names why there is no summary instead of returning an empty one', () => {
    expect(readGeminiSummary({ promptFeedback: { blockReason: 'SAFETY' } })).toEqual({
      ok: false,
      reason: 'blocked_SAFETY',
    });
    expect(readGeminiSummary({ candidates: [{ finishReason: 'RECITATION' }] })).toEqual({
      ok: false,
      reason: 'empty_RECITATION',
    });
    expect(readGeminiSummary({})).toEqual({ ok: false, reason: 'no_candidates' });
    expect(readGeminiSummary('nope')).toEqual({ ok: false, reason: 'malformed_response' });
  });

  it('never echoes free-form upstream text as a reason', () => {
    expect(
      readGeminiSummary({ promptFeedback: { blockReason: 'secret transcript text 123' } }),
    ).toEqual({ ok: false, reason: 'no_candidates' });
  });
});

describe('readOpenAISummary', () => {
  it('reads the message content and flags length truncation', () => {
    expect(
      readOpenAISummary({ choices: [{ finish_reason: 'stop', message: { content: ' 決議 ' } }] }),
    ).toEqual({ ok: true, summary: '決議', truncated: false });
    expect(
      readOpenAISummary({ choices: [{ finish_reason: 'length', message: { content: '半段' } }] }),
    ).toEqual({ ok: true, summary: '半段', truncated: true });
  });

  it('names a refusal or an empty answer', () => {
    expect(readOpenAISummary({ choices: [{ message: { content: null, refusal: 'no' } }] })).toEqual(
      { ok: false, reason: 'refused' },
    );
    expect(readOpenAISummary({ choices: [{ finish_reason: 'length', message: {} }] })).toEqual({
      ok: false,
      reason: 'empty_length',
    });
    expect(readOpenAISummary({ choices: [] })).toEqual({ ok: false, reason: 'no_choices' });
  });
});

describe('readSummaryEventStream', () => {
  const sse = (payloads: unknown[], eol = '\r\n') =>
    payloads
      .map((p) => `data: ${typeof p === 'string' ? p : JSON.stringify(p)}${eol}${eol}`)
      .join('');
  const geminiText = (text: string, extra: Record<string, unknown> = {}) => ({
    candidates: [{ content: { parts: [{ text }] }, ...extra }],
  });

  it('joins Gemini pieces, drops thoughts, and accepts either line ending', () => {
    for (const eol of ['\r\n', '\n']) {
      expect(
        readSummaryEventStream(
          'gemini',
          sse(
            [
              { candidates: [{ content: { parts: [{ text: '想法', thought: true }] } }] },
              geminiText('【一】'),
              geminiText('結論'),
              geminiText('', { finishReason: 'STOP' }),
            ],
            eol,
          ),
        ),
      ).toEqual({ ok: true, summary: '【一】結論', truncated: false });
    }
  });

  it('joins OpenAI deltas and ignores the usage chunk and the DONE marker', () => {
    expect(
      readSummaryEventStream(
        'openai',
        sse([
          { choices: [{ delta: { role: 'assistant', content: '' } }] },
          { choices: [{ delta: { content: '結' } }] },
          { choices: [{ delta: { content: '論' } }] },
          { choices: [{ delta: {}, finish_reason: 'length' }] },
          { choices: [], usage: { total_tokens: 9 } },
          '[DONE]',
        ]),
      ),
    ).toEqual({ ok: true, summary: '結論', truncated: true });
  });

  it('marks a Gemini answer that hit the output limit', () => {
    expect(
      readSummaryEventStream(
        'gemini',
        sse([geminiText('半段'), geminiText('', { finishReason: 'MAX_TOKENS' })]),
      ),
    ).toEqual({ ok: true, summary: '半段', truncated: true });
  });

  it('never passes off a cut-off answer as complete, streamed or not', () => {
    const partial = (stopped: string) => ({ ok: true, summary: '半段', truncated: true, stopped });
    // Connection lost before the provider reported a finish reason.
    expect(readSummaryEventStream('gemini', sse([geminiText('半段')]))).toEqual(
      partial('stream_incomplete'),
    );
    expect(
      readSummaryEventStream('openai', sse([{ choices: [{ delta: { content: '半段' } }] }])),
    ).toEqual(partial('stream_incomplete'));
    // A non-string finish value does not count as the provider finishing.
    expect(
      readSummaryEventStream(
        'gemini',
        sse([{ candidates: [{ finishReason: null, content: { parts: [{ text: '半段' }] } }] }]),
      ),
    ).toEqual(partial('stream_incomplete'));
    expect(
      readSummaryEventStream('gemini', sse([geminiText('半段'), { error: { code: 503 } }])),
    ).toEqual(partial('stream_error'));
    // The provider itself stopped the answer.
    expect(
      readSummaryEventStream(
        'gemini',
        sse([geminiText('半段'), { candidates: [{ finishReason: 'RECITATION' }] }]),
      ),
    ).toEqual(partial('RECITATION'));
    expect(
      readSummaryEventStream(
        'openai',
        sse([
          { choices: [{ delta: { content: '半段' } }] },
          { choices: [{ delta: {}, finish_reason: 'content_filter' }] },
        ]),
      ),
    ).toEqual(partial('content_filter'));
    expect(
      readGeminiSummary({
        candidates: [{ finishReason: 'SAFETY', content: { parts: [{ text: '半段' }] } }],
      }),
    ).toEqual(partial('SAFETY'));
    expect(
      readOpenAISummary({
        choices: [{ finish_reason: 'content_filter', message: { content: '半段' } }],
      }),
    ).toEqual(partial('content_filter'));
    // Nothing usable arrived: a failure, not an empty partial.
    expect(readSummaryEventStream('gemini', sse([geminiText('')]))).toEqual({
      ok: false,
      reason: 'stream_incomplete',
    });
  });

  it('reports blocks, refusals, errors and non-stream bodies as failures', () => {
    expect(
      readSummaryEventStream('gemini', sse([{ promptFeedback: { blockReason: 'SAFETY' } }])),
    ).toEqual({ ok: false, reason: 'blocked_SAFETY' });
    expect(
      readSummaryEventStream(
        'openai',
        sse([
          { choices: [{ delta: { refusal: '無法' } }] },
          { choices: [{ delta: {}, finish_reason: 'stop' }] },
        ]),
      ),
    ).toEqual({ ok: false, reason: 'refused' });
    expect(readSummaryEventStream('gemini', sse([{ error: { code: 503 } }]))).toEqual({
      ok: false,
      reason: 'stream_error',
    });
    expect(readSummaryEventStream('gemini', '<html>proxy error</html>')).toEqual({
      ok: false,
      reason: 'no_candidates',
    });
    expect(readSummaryEventStream('openai', '')).toEqual({ ok: false, reason: 'no_choices' });
    expect(readSummaryEventStream('openai', 'data: {not json\n\n')).toEqual({
      ok: false,
      reason: 'malformed_response',
    });
  });
});
