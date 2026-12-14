import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockConfig = vi.hoisted(() => ({
  OPENAI_API_KEY: undefined as string | undefined,
  OPENAI_API_KEY_AUDIO: undefined as string | undefined,
  GEMINI_API_KEY: undefined as string | undefined,
  OPENAI_TIMEOUT_MS: 10_000,
  SUMMARY_TIMEOUT_MS: 180_000,
}));

vi.mock('../config.js', () => ({
  config: new Proxy(mockConfig, {
    get: (target, prop) => target[prop as keyof typeof target],
  }),
}));

import Fastify from 'fastify';
import { _resetOpenAIKeysForTests } from '../openai-keys.js';
import { _resetSummarizeRateLimitForTests, registerSummarize } from './summarize.js';

function makeApp() {
  const app = Fastify({ logger: false });
  return registerSummarize(app).then(() => app);
}

beforeEach(() => {
  mockConfig.OPENAI_API_KEY = undefined;
  mockConfig.OPENAI_API_KEY_AUDIO = undefined;
  mockConfig.GEMINI_API_KEY = undefined;
  _resetOpenAIKeysForTests();
  _resetSummarizeRateLimitForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('POST /summarize', () => {
  it('returns 503 when neither GEMINI_API_KEY nor OPENAI_API_KEY is configured', async () => {
    const app = await makeApp();
    const res = await app.inject({
      method: 'POST',
      url: '/summarize',
      payload: { transcript: '[00:05] Policyholder premium is $1,200.' },
    });
    expect(res.statusCode).toBe(503);
  });

  it('returns 400 on empty transcript or unknown fields', async () => {
    mockConfig.GEMINI_API_KEY = 'gm-secret-key';
    const app = await makeApp();
    const empty = await app.inject({
      method: 'POST',
      url: '/summarize',
      payload: { transcript: '   ' },
    });
    expect(empty.statusCode).toBe(400);

    const extra = await app.inject({
      method: 'POST',
      url: '/summarize',
      payload: { transcript: '[00:01] Hello', unknownField: true },
    });
    expect(extra.statusCode).toBe(400);
  });

  it('summarizes with gemini-3.8-flash using x-goog-api-key header and thinkingLevel low without temperature', async () => {
    mockConfig.GEMINI_API_KEY = 'gm-secret-key';
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [{ text: '【一、核心結論與重點】\n- [00:05] 保費定為 $1,200。' }],
            },
          },
        ],
      }),
    });
    vi.stubGlobal('fetch', mockFetch);

    const app = await makeApp();
    const res = await app.inject({
      method: 'POST',
      url: '/summarize',
      payload: {
        transcript: '[00:05] Policyholder premium is $1,200.\n要保人保費為 1,200 美元。',
        preferredProvider: 'gemini',
        gaps: ['01:10–01:25 麥克風中斷'],
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json<{
      summary: string;
      provider: string;
      model: string;
      fallbackUsed: boolean;
    }>();
    expect(body).toEqual({
      summary: '【一、核心結論與重點】\n- [00:05] 保費定為 $1,200。',
      provider: 'gemini',
      model: 'gemini-3.8-flash',
      fallbackUsed: false,
    });
    expect(mockFetch).toHaveBeenCalledOnce();
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent',
    );
    expect(url).not.toContain('gm-secret-key');
    expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe('gm-secret-key');
    const sent = JSON.parse(init.body as string);
    expect(sent.generationConfig).toEqual({
      thinkingConfig: { thinkingLevel: 'low' },
    });
    expect(sent.generationConfig.temperature).toBeUndefined();
    expect(sent.contents[0].parts[0].text).toContain('01:10–01:25 麥克風中斷');
  });

  it('automatically fails over to gemini-3.8-flash when OpenAI key is rejected (401/403 IP restriction) or times out', async () => {
    mockConfig.OPENAI_API_KEY = 'sk-corp-restricted';
    mockConfig.GEMINI_API_KEY = 'gm-backup-key';
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        headers: new Headers(),
        text: async () => 'ip_not_authorized',
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [{ text: '【一、核心結論與重點】\n- [00:12] AI 核保模型 p95 延遲 320ms。' }],
              },
            },
          ],
        }),
      });
    vi.stubGlobal('fetch', mockFetch);

    const app = await makeApp();
    const res = await app.inject({
      method: 'POST',
      url: '/summarize',
      payload: {
        transcript: '[00:12] AI underwriting p95 latency is 320ms.',
        preferredProvider: 'openai',
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json<{
      summary: string;
      provider: string;
      model: string;
      fallbackUsed: boolean;
    }>();
    expect(body.provider).toBe('gemini');
    expect(body.model).toBe('gemini-3.8-flash');
    expect(body.fallbackUsed).toBe(true);
    expect(body.summary).toContain('320ms');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('uses gpt-5.4-mini when OpenAI is preferred and reachable', async () => {
    mockConfig.OPENAI_API_KEY = 'sk-working';
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({
        choices: [{ message: { content: '【一、核心結論與重點】\n- [00:01] 決議通過。' } }],
      }),
    });
    vi.stubGlobal('fetch', mockFetch);

    const app = await makeApp();
    const res = await app.inject({
      method: 'POST',
      url: '/summarize',
      payload: {
        transcript: '[00:01] Approved.',
        preferredProvider: 'openai',
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json<{
      summary: string;
      provider: string;
      model: string;
      fallbackUsed: boolean;
    }>();
    expect(body).toEqual({
      summary: '【一、核心結論與重點】\n- [00:01] 決議通過。',
      provider: 'openai',
      model: 'gpt-5.4-mini',
      fallbackUsed: false,
    });
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.openai.com/v1/chat/completions');
    expect(JSON.parse(init.body as string).model).toBe('gpt-5.4-mini');
  });

  it('gives the model the summary deadline, not the credential-mint deadline', async () => {
    mockConfig.GEMINI_API_KEY = 'gm-secret-key';
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({ candidates: [{ content: { parts: [{ text: '結論' }] } }] }),
      }),
    );
    const app = await makeApp();
    const res = await app.inject({
      method: 'POST',
      url: '/summarize',
      payload: { transcript: '[00:01] Hello' },
    });
    expect(res.statusCode).toBe(200);
    expect(timeout).toHaveBeenCalledWith(mockConfig.SUMMARY_TIMEOUT_MS);
    expect(timeout).not.toHaveBeenCalledWith(mockConfig.OPENAI_TIMEOUT_MS);
  });

  it('returns 504 when the only provider runs past the summary deadline', async () => {
    mockConfig.GEMINI_API_KEY = 'gm-secret-key';
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new DOMException('The operation timed out', 'TimeoutError')),
    );
    const app = await makeApp();
    const res = await app.inject({
      method: 'POST',
      url: '/summarize',
      payload: { transcript: '[00:01] Hello' },
    });
    expect(res.statusCode).toBe(504);
  });

  it('falls over to the other provider when a 200 carries no summary', async () => {
    mockConfig.OPENAI_API_KEY = 'sk-working';
    mockConfig.GEMINI_API_KEY = 'gm-secret-key';
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({ promptFeedback: { blockReason: 'SAFETY' } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({ choices: [{ message: { content: '結論' } }] }),
      });
    vi.stubGlobal('fetch', mockFetch);
    const app = await makeApp();
    const res = await app.inject({
      method: 'POST',
      url: '/summarize',
      payload: { transcript: '[00:01] Hello' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      summary: '結論',
      provider: 'openai',
      model: 'gpt-5.4-mini',
      fallbackUsed: true,
    });
  });

  it('answers 502 with the reason, never a bare 500, when the body is unreadable or empty', async () => {
    mockConfig.GEMINI_API_KEY = 'gm-secret-key';
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => {
            throw new SyntaxError('Unexpected token <');
          },
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ candidates: [{ finishReason: 'RECITATION' }] }),
        }),
    );
    const app = await makeApp();
    const unreadable = await app.inject({
      method: 'POST',
      url: '/summarize',
      payload: { transcript: '[00:01] Hello' },
    });
    expect(unreadable.statusCode).toBe(502);
    const empty = await app.inject({
      method: 'POST',
      url: '/summarize',
      payload: { transcript: '[00:01] Hello' },
    });
    expect(empty.statusCode).toBe(502);
    expect(empty.json<{ error: string }>().error).toContain('empty_RECITATION');
  });

  it('shows a cut-off answer only when no provider can give a complete one', async () => {
    mockConfig.OPENAI_API_KEY = 'sk-working';
    mockConfig.GEMINI_API_KEY = 'gm-secret-key';
    const ok = (body: unknown) => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => body,
    });
    const cutOff = ok({
      candidates: [{ finishReason: 'RECITATION', content: { parts: [{ text: '半段' }] } }],
    });
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(cutOff)
      .mockResolvedValueOnce(ok({ choices: [{ message: { content: '完整結論' } }] }))
      .mockResolvedValueOnce(cutOff)
      .mockResolvedValueOnce({ ok: false, status: 500, headers: new Headers() });
    vi.stubGlobal('fetch', mockFetch);
    const app = await makeApp();
    const request = { method: 'POST' as const, url: '/summarize', payload: { transcript: 'Hi' } };
    expect((await app.inject(request)).json()).toEqual({
      summary: '完整結論',
      provider: 'openai',
      model: 'gpt-5.4-mini',
      fallbackUsed: true,
    });
    const lastResort = await app.inject(request);
    expect(lastResort.statusCode).toBe(200);
    expect(lastResort.json()).toEqual({
      summary: '半段',
      provider: 'gemini',
      model: 'gemini-3.8-flash',
      fallbackUsed: false,
      truncated: true,
    });
  });

  it('gives the second provider only what is left of the total budget', async () => {
    mockConfig.OPENAI_API_KEY = 'sk-working';
    mockConfig.GEMINI_API_KEY = 'gm-secret-key';
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const now = vi.spyOn(Date, 'now');
    const t0 = Date.now();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () => {
        now.mockReturnValue(t0 + 180_000);
        throw new DOMException('The operation timed out', 'TimeoutError');
      }),
    );
    now.mockReturnValue(t0);
    const app = await makeApp();
    const res = await app.inject({
      method: 'POST',
      url: '/summarize',
      payload: { transcript: 'Hi' },
    });
    now.mockRestore();
    expect(res.statusCode).toBe(504);
    expect(timeout.mock.calls.map((call) => call[0])).toEqual([180_000, 60_000]);
  });

  it('writes a brief with its own instructions and hands it to the report', async () => {
    mockConfig.GEMINI_API_KEY = 'gm-secret-key';
    const ok = (text: string) => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text }] } }],
      }),
    });
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(ok('這是一場對外研討會。'))
      .mockResolvedValueOnce(ok('【會議概要】…'));
    vi.stubGlobal('fetch', mockFetch);
    const app = await makeApp();
    const brief = await app.inject({
      method: 'POST',
      url: '/summarize/brief',
      payload: { transcript: '[00:01] Hello' },
    });
    expect(brief.statusCode).toBe(200);
    expect(brief.json()).toEqual({ brief: '這是一場對外研討會。', provider: 'gemini' });
    const briefBody = JSON.parse(mockFetch.mock.calls[0]![1].body as string);
    expect(briefBody.systemInstruction.parts[0].text).toContain('會議速寫');

    const summary = await app.inject({
      method: 'POST',
      url: '/summarize',
      payload: { transcript: '[00:01] Hello', brief: '這是一場對外研討會。' },
    });
    expect(summary.statusCode).toBe(200);
    const summaryBody = JSON.parse(mockFetch.mock.calls[1]![1].body as string);
    expect(summaryBody.contents[0].parts[0].text).toContain('這是一場對外研討會。');
    expect(summaryBody.systemInstruction.parts[0].text).toContain('只寫逐字稿中實際出現的內容');
  });

  it('keeps the report available after the brief route used up its own rate limit', async () => {
    mockConfig.GEMINI_API_KEY = 'gm-secret-key';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '內容' }] } }],
        }),
      })),
    );
    const app = await makeApp();
    const post = (url: string) =>
      app.inject({
        method: 'POST',
        url,
        remoteAddress: '10.9.8.7',
        payload: { transcript: '[00:01] Hello' },
      });
    for (let i = 0; i < 20; i++) expect((await post('/summarize/brief')).statusCode).toBe(200);
    expect((await post('/summarize/brief')).statusCode).toBe(429);
    expect((await post('/summarize')).statusCode).toBe(200);
  });

  it('refuses a brief that was cut off, and an over-long brief in a summary request', async () => {
    mockConfig.GEMINI_API_KEY = 'gm-secret-key';
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '這是' }] } }],
        }),
      }),
    );
    const app = await makeApp();
    const cutOff = await app.inject({
      method: 'POST',
      url: '/summarize/brief',
      payload: { transcript: '[00:01] Hello' },
    });
    expect(cutOff.statusCode).toBe(502);
    const tooLong = await app.inject({
      method: 'POST',
      url: '/summarize',
      payload: { transcript: '[00:01] Hello', brief: '長'.repeat(1001) },
    });
    expect(tooLong.statusCode).toBe(400);
  });

  it('marks a summary that stopped at the output limit', async () => {
    mockConfig.GEMINI_API_KEY = 'gm-secret-key';
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '半段' }] } }],
        }),
      }),
    );
    const app = await makeApp();
    const res = await app.inject({
      method: 'POST',
      url: '/summarize',
      payload: { transcript: '[00:01] Hello' },
    });
    expect(res.json<{ truncated?: boolean }>().truncated).toBe(true);
  });
});
