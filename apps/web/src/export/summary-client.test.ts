import { SUMMARY_BRIEF_TIMEOUT_MS } from '@meeting-audio/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installServiceFetch } from '../providers/service-fetch.js';
import {
  boundSummaryTranscript,
  buildArchiveSummaryTranscript,
  buildSummaryTranscript,
  requestMeetingBrief,
  requestMeetingSummary,
  summarizeMeetingInTwoPasses,
} from './summary-client.js';

afterEach(() => {
  installServiceFetch(null);
});

describe('buildSummaryTranscript', () => {
  it('formats timestamps and bilingual source | target pairs', () => {
    const out = buildSummaryTranscript(
      [
        { segmentId: '1', text: 'Underwriting p95 latency is 320ms.', startMs: 1_000_005_000 },
        { segmentId: '2', text: '核保規則確認。', startMs: 1_000_065_000 },
      ],
      {
        '1': { targetText: '核保 p95 延遲為 320 毫秒。' },
      },
      1_000_000_000,
    );
    expect(out).toBe(
      '[00:05] Underwriting p95 latency is 320ms. | 核保 p95 延遲為 320 毫秒。\n[01:05] 核保規則確認。',
    );
  });
});

describe('requestMeetingSummary', () => {
  it('calls /summarize through serviceFetch and returns normalized SummaryResult', async () => {
    const fakeFetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          summary: '【一、核心結論與重點】\n- [00:05] 核保延遲 320ms。',
          provider: 'gemini',
          model: 'gemini-3.8-flash',
          fallbackUsed: true,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    installServiceFetch(fakeFetch as unknown as typeof fetch);

    const result = await requestMeetingSummary({
      transcript: '[00:05] Underwriting p95 latency is 320ms.',
      preferredProvider: 'openai',
      gaps: ['00:30–00:40 收音中斷'],
    });

    expect(result).toEqual({
      summary: '【一、核心結論與重點】\n- [00:05] 核保延遲 320ms。',
      provider: 'gemini',
      model: 'gemini-3.8-flash',
      fallbackUsed: true,
      truncated: false,
    });
    expect(fakeFetch).toHaveBeenCalledOnce();
    const [url, init] = fakeFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/summarize');
    expect(JSON.parse(init.body as string)).toEqual({
      transcript: '[00:05] Underwriting p95 latency is 320ms.',
      preferredProvider: 'openai',
      gaps: ['00:30–00:40 收音中斷'],
    });
  });

  it('translates HTTP 401/403 into actionable Traditional Chinese message', async () => {
    installServiceFetch(
      vi.fn().mockResolvedValue(new Response('{}', { status: 401 })) as unknown as typeof fetch,
    );
    await expect(requestMeetingSummary({ transcript: '[00:01] Test' })).rejects.toThrow(
      /白名單|金鑰/,
    );
  });

  it('explains an unreachable service in Traditional Chinese but lets a caller abort through', async () => {
    installServiceFetch(
      vi.fn().mockRejectedValue(new TypeError('Failed to fetch')) as unknown as typeof fetch,
    );
    await expect(requestMeetingSummary({ transcript: '[00:01] Test' })).rejects.toThrow(
      /無法連線到摘要服務/,
    );

    const controller = new AbortController();
    controller.abort();
    const abortError = new DOMException('aborted', 'AbortError');
    installServiceFetch(vi.fn().mockRejectedValue(abortError) as unknown as typeof fetch);
    await expect(
      requestMeetingSummary({ transcript: '[00:01] Test', signal: controller.signal }),
    ).rejects.toBe(abortError);
  });

  it('gives 504 and 502 their own next step', async () => {
    installServiceFetch(
      vi.fn().mockResolvedValue(new Response('{}', { status: 504 })) as unknown as typeof fetch,
    );
    await expect(requestMeetingSummary({ transcript: '[00:01] Test' })).rejects.toThrow(/逾時/);
    installServiceFetch(
      vi.fn().mockResolvedValue(new Response('{}', { status: 502 })) as unknown as typeof fetch,
    );
    await expect(requestMeetingSummary({ transcript: '[00:01] Test' })).rejects.toThrow(
      /沒有回傳內容/,
    );
    installServiceFetch(
      vi.fn().mockResolvedValue(new Response('{}', { status: 400 })) as unknown as typeof fetch,
    );
    await expect(requestMeetingSummary({ transcript: '[00:01] Test' })).rejects.toThrow(/金鑰/);
  });

  it('tells a provider that could not be reached apart from an empty answer', async () => {
    installServiceFetch(
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: 'Gemini summary upstream unreachable' }), {
          status: 502,
        }),
      ) as unknown as typeof fetch,
    );
    await expect(requestMeetingSummary({ transcript: '[00:01] Test' })).rejects.toThrow(/網路/);
    installServiceFetch(
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: 'Gemini returned no summary (empty)' }), {
          status: 502,
        }),
      ) as unknown as typeof fetch,
    );
    await expect(requestMeetingSummary({ transcript: '[00:01] Test' })).rejects.toThrow(
      /沒有回傳內容/,
    );
  });

  it('carries the truncated flag from the service', async () => {
    installServiceFetch(
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ summary: '半段', provider: 'openai', truncated: true }), {
          status: 200,
        }),
      ) as unknown as typeof fetch,
    );
    await expect(requestMeetingSummary({ transcript: '[00:01] Test' })).resolves.toEqual({
      summary: '半段',
      provider: 'openai',
      model: 'gpt-5.4-mini',
      fallbackUsed: false,
      truncated: true,
    });
  });
});

describe('boundSummaryTranscript', () => {
  it('leaves a normal transcript untouched', () => {
    expect(boundSummaryTranscript('[00:01] a\n[00:02] b')).toBe('[00:01] a\n[00:02] b');
  });

  it('drops whole lines from the start, says so, and stays under the route limit', () => {
    const line = (i: number) => `[${String(i).padStart(5, '0')}] ${'字'.repeat(90)}`;
    const lines = Array.from({ length: 3000 }, (_, i) => line(i));
    const out = boundSummaryTranscript(lines.join('\n'));
    const [note, first, ...rest] = out.split('\n');
    expect(note).toContain('已省略');
    expect(lines).toContain(first);
    expect(rest.at(-1)).toBe(lines.at(-1));
    expect(out.length).toBeLessThanOrEqual(200_000);
    // Bounding again (the request does) changes nothing and adds no second note.
    expect(boundSummaryTranscript(out)).toBe(out);
  });

  it('keeps every line when the cut lands exactly on a line start', () => {
    const tailLine = '[2] tail';
    // Everything after the first line break is exactly the kept length.
    const firstLine = `[1] ${'a'.repeat(180_000 - tailLine.length - 1 - 4)}`;
    const out = boundSummaryTranscript(`${'x'.repeat(50)}\n${firstLine}\n${tailLine}`);
    expect(
      out
        .split('\n')
        .slice(1)
        .map((l) => l.slice(0, 3)),
    ).toEqual(['[1]', '[2]']);
  });
});

describe('buildArchiveSummaryTranscript', () => {
  const base = Date.parse('2026-12-01T01:00:00.000Z');
  it('keeps translations and translation-only turns, in time order', () => {
    const out = buildArchiveSummaryTranscript(
      {
        segments: [
          { segmentId: 'a', text: 'Premium rises 3.5%.', startMs: base + 5_000 },
          { segmentId: 'b', text: 'Amy owns rollout.', startMs: base + 65_000 },
        ],
        translations: {
          a: { sourceSegmentId: 'a', targetText: '保費上調 3.5%。' },
          orphan: {
            sourceSegmentId: 'gone',
            sourceText: '',
            targetText: '下週五前完成。',
            updatedAt: '2026-12-01T01:00:30.000Z',
          },
        },
      },
      base,
    );
    expect(out).toBe(
      '[00:05] Premium rises 3.5%. | 保費上調 3.5%。\n[00:30] 下週五前完成。\n[01:05] Amy owns rollout.',
    );
  });

  it('is empty for an empty or shapeless snapshot so the caller can refuse', () => {
    expect(buildArchiveSummaryTranscript({}, base)).toBe('');
  });
});

describe('two-pass summary', () => {
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const summaryBody = { summary: '【會議概要】…', provider: 'gemini', model: 'gemini-3.8-flash' };

  it('shows the brief as soon as it arrives, then asks for the report shaped by it', async () => {
    const seen: string[] = [];
    const fakeFetch = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input);
      seen.push(url.endsWith('/summarize/brief') ? 'brief' : 'summary');
      return url.endsWith('/summarize/brief')
        ? reply(200, { brief: ' 這是一場對外研討會。 ', provider: 'gemini' })
        : reply(200, summaryBody);
    });
    installServiceFetch(fakeFetch as unknown as typeof fetch);
    const onBrief = vi.fn(() => seen.push('shown'));
    const result = await summarizeMeetingInTwoPasses({
      transcript: '[00:01] Hello',
      gaps: ['01:10 麥克風中斷'],
      onBrief,
    });
    expect(seen).toEqual(['brief', 'shown', 'summary']);
    expect(onBrief).toHaveBeenCalledWith('這是一場對外研討會。');
    expect(result.brief).toBe('這是一場對外研討會。');
    const sent = JSON.parse(fakeFetch.mock.calls[1]![1]!.body as string);
    expect(sent).toMatchObject({ brief: '這是一場對外研討會。', gaps: ['01:10 麥克風中斷'] });
    // The brief pass gets the transcript only.
    expect(JSON.parse(fakeFetch.mock.calls[0]![1]!.body as string)).toEqual({
      transcript: '[00:01] Hello',
    });
  });

  it('never lets a failed brief stop the summary', async () => {
    for (const briefReply of [
      () => Promise.resolve(reply(504, { error: 'timed out' })),
      () => Promise.resolve(reply(200, { brief: '   ' })),
      () => Promise.resolve(new Response('<html>', { status: 200 })),
      () => Promise.reject(new TypeError('Failed to fetch')),
    ]) {
      const fakeFetch = vi.fn((input: RequestInfo | URL, _init?: RequestInit) =>
        String(input).endsWith('/summarize/brief')
          ? briefReply()
          : Promise.resolve(reply(200, summaryBody)),
      );
      installServiceFetch(fakeFetch as unknown as typeof fetch);
      const onBrief = vi.fn();
      const result = await summarizeMeetingInTwoPasses({ transcript: '[00:01] Hello', onBrief });
      expect(result.summary).toBe('【會議概要】…');
      expect(result.brief).toBeUndefined();
      expect(onBrief).not.toHaveBeenCalled();
      expect(JSON.parse(fakeFetch.mock.calls[1]![1]!.body as string).brief).toBeUndefined();
    }
  });

  it('drops a brief that is slow to arrive and starts the report', async () => {
    vi.useFakeTimers();
    try {
      const fakeFetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
        String(input).endsWith('/summarize/brief')
          ? new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () =>
                reject(new DOMException('aborted', 'AbortError')),
              );
            })
          : Promise.resolve(reply(200, summaryBody)),
      );
      installServiceFetch(fakeFetch as unknown as typeof fetch);
      const pending = summarizeMeetingInTwoPasses({ transcript: '[00:01] Hello' });
      await vi.advanceTimersByTimeAsync(SUMMARY_BRIEF_TIMEOUT_MS - 1);
      expect(fakeFetch).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      const result = await pending;
      expect(result.summary).toBe('【會議概要】…');
      expect(result.brief).toBeUndefined();
      expect(fakeFetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops at once when the caller cancels during the brief', async () => {
    const controller = new AbortController();
    const fakeFetch = vi.fn(() => {
      controller.abort();
      return Promise.reject(new DOMException('aborted', 'AbortError'));
    });
    installServiceFetch(fakeFetch as unknown as typeof fetch);
    await expect(
      requestMeetingBrief({ transcript: '[00:01] Hello', signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    await expect(
      summarizeMeetingInTwoPasses({ transcript: '[00:01] Hello', signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fakeFetch).toHaveBeenCalledTimes(2);
  });
});
