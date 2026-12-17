import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deviceBrokerFetch } from './device-broker.js';
import { __resetDeviceKeysForTests, getDeviceKeys, maskKey, setDeviceKey } from './device-keys.js';
import { friendlyError, resolveStartOrder, transcriptText, statusLabel } from './MobileApp.js';
import type { CaptionSegment, CaptionTranslation } from '../store/caption-store.js';

const OPENAI_KEY = 'sk-test-openai-device-key';
const GEMINI_KEY = 'test-gemini-device-key';

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, String(value)),
    removeItem: (key) => void data.delete(key),
    clear: () => data.clear(),
    key: (index) => [...data.keys()][index] ?? null,
    get length() {
      return data.size;
    },
  };
}

let upstream: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubGlobal('localStorage', memoryStorage());
  __resetDeviceKeysForTests();
  upstream = vi.fn();
  vi.stubGlobal('fetch', upstream);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function upstreamJson(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers });
}

/** A streamed provider answer: one server-sent event per payload, CRLF-framed like Gemini's. */
function upstreamStream(...payloads: unknown[]) {
  return new Response(payloads.map((p) => `data: ${JSON.stringify(p)}\r\n\r\n`).join(''), {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}
const geminiDone = { candidates: [{ content: { parts: [{ text: '' }] }, finishReason: 'STOP' }] };

describe('device keys', () => {
  it('persists, trims, removes, and never displays more than the tail', () => {
    expect(getDeviceKeys()).toEqual({});
    expect(setDeviceKey('gemini', `  ${GEMINI_KEY}  `)).toBe(true);
    __resetDeviceKeysForTests(); // a later visit reads storage again
    expect(getDeviceKeys()).toEqual({ gemini: GEMINI_KEY });
    expect(maskKey(GEMINI_KEY)).toBe('••••-key');
    expect(maskKey(GEMINI_KEY)).not.toContain('test-gemini');
    setDeviceKey('gemini', '');
    __resetDeviceKeysForTests();
    expect(getDeviceKeys()).toEqual({});
  });

  it('stays usable for the visit when storage refuses to write', () => {
    vi.stubGlobal('localStorage', {
      ...memoryStorage(),
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    });
    expect(setDeviceKey('openai', OPENAI_KEY)).toBe(false);
    expect(getDeviceKeys().openai).toBe(OPENAI_KEY);
  });
});

describe('device broker', () => {
  it('reports which providers have a key without contacting anyone', async () => {
    setDeviceKey('gemini', GEMINI_KEY);
    const info = await (await deviceBrokerFetch('/session/info')).json();
    expect(info).toMatchObject({
      hasApiKey: false,
      hasGeminiKey: true,
      availableProviders: ['gemini'],
    });
    expect(JSON.stringify(info)).not.toContain(GEMINI_KEY);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('refuses to mint without a saved key and makes no upstream call', async () => {
    expect((await deviceBrokerFetch('/session', { method: 'POST', body: '{}' })).status).toBe(503);
    expect((await deviceBrokerFetch('/session/gemini', { method: 'POST' })).status).toBe(503);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('mints an OpenAI translation secret with the server-identical session shape', async () => {
    setDeviceKey('openai', OPENAI_KEY);
    upstream.mockResolvedValue(upstreamJson(200, { value: 'ek_abc', expires_at: 1234 }));
    const res = await deviceBrokerFetch('/session', {
      method: 'POST',
      body: JSON.stringify({
        langPair: 'en→zh-TW',
        includeSourceTranscript: true,
        micDistance: 'meeting',
      }),
    });
    const body = await res.json();
    expect(body).toEqual({
      client_secret: { value: 'ek_abc', expires_at: 1234 },
      session_renewal_recommended_ms: 25 * 60 * 1000,
    });
    const [url, init] = upstream.mock.calls[0]!;
    expect(url).toBe('https://api.openai.com/v1/realtime/translations/client_secrets');
    expect(init.headers.Authorization).toBe(`Bearer ${OPENAI_KEY}`);
    expect(JSON.parse(init.body)).toEqual({
      session: {
        model: 'gpt-realtime-translate',
        audio: {
          input: {
            noise_reduction: { type: 'far_field' },
            transcription: { model: 'gpt-realtime-whisper' },
          },
          output: { language: 'zh' },
        },
      },
    });
    expect(JSON.stringify(body)).not.toContain(OPENAI_KEY);
  });

  it('omits source transcription and noise reduction when asked', async () => {
    setDeviceKey('openai', OPENAI_KEY);
    upstream.mockResolvedValue(upstreamJson(200, { value: 'ek_abc', expires_at: 1 }));
    await deviceBrokerFetch('/session', {
      method: 'POST',
      body: JSON.stringify({
        langPair: 'zh-TW→en',
        includeSourceTranscript: false,
        micDistance: 'off',
      }),
    });
    expect(JSON.parse(upstream.mock.calls[0]![1].body).session.audio).toEqual({
      input: {},
      output: { language: 'en' },
    });
  });

  it('rejects a malformed OpenAI request before spending a call', async () => {
    setDeviceKey('openai', OPENAI_KEY);
    const res = await deviceBrokerFetch('/session', {
      method: 'POST',
      body: JSON.stringify({ langPair: 'fr→de' }),
    });
    expect(res.status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('passes status and Retry-After through but never the upstream body', async () => {
    setDeviceKey('openai', OPENAI_KEY);
    upstream.mockResolvedValue(
      upstreamJson(
        429,
        { error: { message: `org-secret-detail ${OPENAI_KEY}` } },
        {
          'Retry-After': '7',
        },
      ),
    );
    const res = await deviceBrokerFetch('/session', { method: 'POST', body: '{}' });
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('7');
    const text = await res.text();
    expect(text).not.toContain('org-secret-detail');
    expect(text).not.toContain(OPENAI_KEY);
  });

  it('mints a single-use Gemini token with the key in a header, not the URL', async () => {
    setDeviceKey('gemini', GEMINI_KEY);
    upstream.mockResolvedValue(upstreamJson(200, { name: 'auth_tokens/xyz' }));
    const res = await deviceBrokerFetch('/session/gemini', { method: 'POST', body: '{}' });
    expect(await res.json()).toEqual({
      token: 'auth_tokens/xyz',
      model: 'models/gemini-4-live-translate',
    });
    const [url, init] = upstream.mock.calls[0]!;
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/auth_tokens');
    expect(url).not.toContain(GEMINI_KEY);
    expect(init.headers['x-goog-api-key']).toBe(GEMINI_KEY);
    const sent = JSON.parse(init.body);
    expect(sent.uses).toBe(1);
    expect(Date.parse(sent.newSessionExpireTime)).toBeLessThan(Date.parse(sent.expireTime));
  });

  it('maps a rejected Gemini key to 403 and an upstream 5xx to 502', async () => {
    setDeviceKey('gemini', GEMINI_KEY);
    upstream.mockResolvedValueOnce(upstreamJson(403, { error: 'denied' }));
    expect((await deviceBrokerFetch('/session/gemini', { method: 'POST' })).status).toBe(403);
    upstream.mockResolvedValueOnce(upstreamJson(503, {}));
    expect((await deviceBrokerFetch('/session/gemini', { method: 'POST' })).status).toBe(502);
  });

  it('turns a stalled upstream into 504 and aborts the request', async () => {
    vi.useFakeTimers();
    setDeviceKey('gemini', GEMINI_KEY);
    let aborted = false;
    upstream.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal!.addEventListener('abort', () => {
            aborted = true;
            reject(new DOMException('aborted', 'AbortError'));
          });
        }),
    );
    const pending = deviceBrokerFetch('/session/gemini', { method: 'POST' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await pending).status).toBe(504);
    expect(aborted).toBe(true);
  });

  it('propagates a caller abort like a real fetch', async () => {
    setDeviceKey('gemini', GEMINI_KEY);
    upstream.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal!.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        }),
    );
    const controller = new AbortController();
    const pending = deviceBrokerFetch('/session/gemini', {
      method: 'POST',
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toThrow();
  });

  it('answers unsupported service paths locally instead of hitting the network', async () => {
    setDeviceKey('openai', OPENAI_KEY);
    for (const path of ['/session/transcription', '/session/gemini/transcription', '/meetings']) {
      expect((await deviceBrokerFetch(path, { method: 'POST', body: '{}' })).status).toBe(404);
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it('summarizes via gemini-3.8-flash and automatically falls back from restricted OpenAI key to Gemini', async () => {
    setDeviceKey('openai', OPENAI_KEY);
    setDeviceKey('gemini', GEMINI_KEY);
    upstream
      .mockResolvedValueOnce(upstreamJson(401, { error: 'ip_not_authorized' }))
      .mockResolvedValueOnce(
        upstreamStream(
          { candidates: [{ content: { parts: [{ text: '【一、核心結論與重點】\n' }] } }] },
          { candidates: [{ content: { parts: [{ text: '- [00:10] 理賠自動化上線。' }] } }] },
          geminiDone,
        ),
      );

    const res = await deviceBrokerFetch('/summarize', {
      method: 'POST',
      body: JSON.stringify({
        transcript: '[00:10] Claim automation goes live.',
        preferredProvider: 'openai',
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      summary: '【一、核心結論與重點】\n- [00:10] 理賠自動化上線。',
      provider: 'gemini',
      model: 'gemini-3.8-flash',
      fallbackUsed: true,
    });
    expect(upstream).toHaveBeenCalledTimes(2);
    const [openaiUrl, openaiInit] = upstream.mock.calls[0]!;
    expect(openaiUrl).toBe('https://api.openai.com/v1/chat/completions');
    expect(JSON.parse(openaiInit.body)).toMatchObject({ model: 'gpt-5.4-mini', stream: true });
    const [geminiUrl, geminiInit] = upstream.mock.calls[1]!;
    expect(geminiUrl).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse',
    );
    expect(geminiUrl).not.toContain(GEMINI_KEY);
    expect(geminiInit.headers['x-goog-api-key']).toBe(GEMINI_KEY);
    expect(JSON.parse(geminiInit.body).generationConfig).toEqual({
      thinkingConfig: { thinkingLevel: 'low' },
    });
  });

  it('lets a summary run well past the credential deadline, then gives up at its own', async () => {
    vi.useFakeTimers();
    setDeviceKey('gemini', GEMINI_KEY);
    upstream.mockImplementationOnce(
      () =>
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve(
                upstreamStream(
                  { candidates: [{ content: { parts: [{ text: '結論' }] } }] },
                  geminiDone,
                ),
              ),
            60_000,
          ),
        ),
    );
    const slow = deviceBrokerFetch('/summarize', {
      method: 'POST',
      body: JSON.stringify({ transcript: '[00:10] Hello.' }),
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await slow).status).toBe(200);

    let aborted = false;
    upstream.mockImplementationOnce(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal!.addEventListener('abort', () => {
            aborted = true;
            reject(new DOMException('aborted', 'AbortError'));
          });
        }),
    );
    const stalled = deviceBrokerFetch('/summarize', {
      method: 'POST',
      body: JSON.stringify({ transcript: '[00:10] Hello.' }),
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(170_000);
    expect((await stalled).status).toBe(504);
    expect(aborted).toBe(true);
  });

  it('reports the last attempt, not a stale earlier one, when a 200 carries no summary', async () => {
    setDeviceKey('openai', OPENAI_KEY);
    setDeviceKey('gemini', GEMINI_KEY);
    upstream
      .mockResolvedValueOnce(upstreamJson(401, { error: 'ip_not_authorized' }))
      .mockResolvedValueOnce(upstreamStream({ promptFeedback: { blockReason: 'SAFETY' } }));
    const res = await deviceBrokerFetch('/summarize', {
      method: 'POST',
      body: JSON.stringify({ transcript: '[00:10] Hello.', preferredProvider: 'openai' }),
    });
    expect(res.status).toBe(502);
    expect((await res.json()).error).toContain('blocked_SAFETY');
  });

  it('tries the other provider when the first is unreachable, and still honours a caller abort', async () => {
    setDeviceKey('openai', OPENAI_KEY);
    setDeviceKey('gemini', GEMINI_KEY);
    upstream
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(
        upstreamStream(
          { choices: [{ delta: { role: 'assistant', content: '結' } }] },
          { choices: [{ delta: { content: '論' } }] },
          { choices: [{ delta: {}, finish_reason: 'stop' }] },
        ),
      );
    const res = await deviceBrokerFetch('/summarize', {
      method: 'POST',
      body: JSON.stringify({ transcript: '[00:10] Hello.' }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).provider).toBe('openai');

    upstream.mockReset();
    upstream.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal!.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        }),
    );
    const controller = new AbortController();
    const pending = deviceBrokerFetch('/summarize', {
      method: 'POST',
      body: JSON.stringify({ transcript: '[00:10] Hello.' }),
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it('keeps the deadline and the caller abort in force while the answer is still arriving', async () => {
    vi.useFakeTimers();
    setDeviceKey('gemini', GEMINI_KEY);
    // Headers arrive at once; the body then stalls until the request is aborted.
    const stalledBody = (_url: string, init: RequestInit) =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('data: {"candidates":[]}\r\n\r\n'));
              init.signal!.addEventListener('abort', () =>
                controller.error(new DOMException('aborted', 'AbortError')),
              );
            },
          }),
          { status: 200 },
        ),
      );
    upstream.mockImplementationOnce(stalledBody);
    const stalled = deviceBrokerFetch('/summarize', {
      method: 'POST',
      body: JSON.stringify({ transcript: '[00:10] Hello.' }),
    });
    await vi.advanceTimersByTimeAsync(180_000);
    expect((await stalled).status).toBe(504);

    upstream.mockImplementationOnce(stalledBody);
    const controller = new AbortController();
    const cancelled = deviceBrokerFetch('/summarize', {
      method: 'POST',
      body: JSON.stringify({ transcript: '[00:10] Hello.' }),
      signal: controller.signal,
    });
    const rejected = expect(cancelled).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort();
    await rejected;
  });

  it('shows a cut-off answer only when no provider can give a complete one', async () => {
    const cutOff = () =>
      upstreamStream({ candidates: [{ content: { parts: [{ text: '【一、核心結論' }] } }] });
    const body = JSON.stringify({ transcript: '[00:10] Hello.' });
    setDeviceKey('gemini', GEMINI_KEY);
    upstream.mockResolvedValueOnce(cutOff());
    const only = await deviceBrokerFetch('/summarize', { method: 'POST', body });
    expect(only.status).toBe(200);
    expect(await only.json()).toMatchObject({ summary: '【一、核心結論', truncated: true });

    setDeviceKey('openai', OPENAI_KEY);
    upstream
      .mockResolvedValueOnce(cutOff())
      .mockResolvedValueOnce(
        upstreamStream(
          { choices: [{ delta: { content: '完整結論' } }] },
          { choices: [{ delta: {}, finish_reason: 'stop' }] },
        ),
      );
    const better = await deviceBrokerFetch('/summarize', { method: 'POST', body });
    expect(await better.json()).toEqual({
      summary: '完整結論',
      provider: 'openai',
      model: 'gpt-5.4-mini',
      fallbackUsed: true,
    });

    upstream
      .mockResolvedValueOnce(cutOff())
      .mockResolvedValueOnce(upstreamJson(401, { error: 'ip_not_authorized' }));
    const lastResort = await deviceBrokerFetch('/summarize', { method: 'POST', body });
    expect(await lastResort.json()).toMatchObject({
      summary: '【一、核心結論',
      provider: 'gemini',
      fallbackUsed: false,
      truncated: true,
    });
  });

  it('resends an OpenAI summary single-shot when the account may not stream', async () => {
    setDeviceKey('openai', OPENAI_KEY);
    upstream
      .mockResolvedValueOnce(upstreamJson(400, { error: { param: 'stream' } }))
      .mockResolvedValueOnce(
        upstreamJson(200, { choices: [{ finish_reason: 'stop', message: { content: '結論' } }] }),
      );
    const res = await deviceBrokerFetch('/summarize', {
      method: 'POST',
      body: JSON.stringify({ transcript: '[00:10] Hello.', preferredProvider: 'openai' }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).summary).toBe('結論');
    expect(JSON.parse(upstream.mock.calls[0]![1].body).stream).toBe(true);
    expect(JSON.parse(upstream.mock.calls[1]![1].body).stream).toBeUndefined();

    // A request that is refused both ways is reported, not retried forever.
    upstream.mockReset();
    upstream.mockImplementation(async () => upstreamJson(400, {}));
    const refused = await deviceBrokerFetch('/summarize', {
      method: 'POST',
      body: JSON.stringify({ transcript: '[00:10] Hello.', preferredProvider: 'openai' }),
    });
    expect(refused.status).toBe(400);
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it('spends one time budget across both providers', async () => {
    vi.useFakeTimers();
    setDeviceKey('gemini', GEMINI_KEY);
    setDeviceKey('openai', OPENAI_KEY);
    upstream.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal!.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        }),
    );
    let settled = false;
    const pending = deviceBrokerFetch('/summarize', {
      method: 'POST',
      body: JSON.stringify({ transcript: '[00:10] Hello.' }),
    }).then((res) => {
      settled = true;
      return res;
    });
    await vi.advanceTimersByTimeAsync(239_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await pending).status).toBe(504);
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it('writes a brief with its own instructions and passes it into the report', async () => {
    setDeviceKey('gemini', GEMINI_KEY);
    upstream
      .mockResolvedValueOnce(
        upstreamStream(
          { candidates: [{ content: { parts: [{ text: '這是一場對外研討會。' }] } }] },
          geminiDone,
        ),
      )
      .mockResolvedValueOnce(
        upstreamStream(
          { candidates: [{ content: { parts: [{ text: '【會議概要】…' }] } }] },
          geminiDone,
        ),
      )
      .mockResolvedValueOnce(
        upstreamStream({ candidates: [{ content: { parts: [{ text: '這是' }] } }] }),
      );
    const brief = await deviceBrokerFetch('/summarize/brief', {
      method: 'POST',
      body: JSON.stringify({ transcript: '[00:10] Hello.' }),
    });
    expect(await brief.json()).toEqual({ brief: '這是一場對外研討會。', provider: 'gemini' });
    expect(JSON.parse(upstream.mock.calls[0]![1].body).systemInstruction.parts[0].text).toContain(
      '會議速寫',
    );

    await deviceBrokerFetch('/summarize', {
      method: 'POST',
      body: JSON.stringify({ transcript: '[00:10] Hello.', brief: '這是一場對外研討會。' }),
    });
    expect(JSON.parse(upstream.mock.calls[1]![1].body).contents[0].parts[0].text).toContain(
      '這是一場對外研討會。',
    );

    // A brief that was cut off would steer the report wrongly: none is better.
    const cutOff = await deviceBrokerFetch('/summarize/brief', {
      method: 'POST',
      body: JSON.stringify({ transcript: '[00:10] Hello.' }),
    });
    expect(cutOff.status).toBe(502);
  });

  it('turns an unreadable 200 body into 502 instead of throwing', async () => {
    setDeviceKey('gemini', GEMINI_KEY);
    upstream.mockResolvedValueOnce(new Response('<html>proxy error</html>', { status: 200 }));
    const res = await deviceBrokerFetch('/summarize', {
      method: 'POST',
      body: JSON.stringify({ transcript: '[00:10] Hello.' }),
    });
    expect(res.status).toBe(502);
  });
});

describe('transcriptText', () => {
  const segment = (segmentId: string, text: string) => ({ segmentId, text }) as CaptionSegment;
  const translations = {
    a: { targetText: '你好' } as CaptionTranslation,
  };
  it('puts the translation first and keeps untranslated speech', () => {
    const segments = [segment('a', 'Hello'), segment('b', 'No translation yet')];
    expect(transcriptText(segments, translations, true)).toBe('你好\nHello\n\nNo translation yet');
    expect(transcriptText(segments, translations, false)).toBe('你好\n\nNo translation yet');
  });
});

describe('friendlyError', () => {
  it('turns log-style failures into what to do next', () => {
    expect(friendlyError('OpenAI SDP exchange failed (401 ip_not_authorized)')).toContain('白名單');
    expect(friendlyError('gemini: unsupported; automatic retry unavailable')).toContain('金鑰');
    expect(friendlyError('openai translation: auth (HTTP 401)')).toContain('金鑰');
    expect(friendlyError('gemini: rate-limit (HTTP 429); automatic retry unavailable')).toContain(
      '限流',
    );
    expect(friendlyError('NotAllowedError: Permission denied')).toContain('麥克風權限');
    expect(friendlyError('gemini translation: network (HTTP 502)')).toContain('網路');
    expect(friendlyError('something new')).toBe('無法開始：something new');
  });
});

describe('resolveStartOrder', () => {
  it('tries preferred provider first and falls back to the other saved key', () => {
    expect(resolveStartOrder('openai', { openai: OPENAI_KEY, gemini: GEMINI_KEY })).toEqual([
      'openai',
      'gemini',
    ]);
    expect(resolveStartOrder('gemini', { openai: OPENAI_KEY, gemini: GEMINI_KEY })).toEqual([
      'gemini',
      'openai',
    ]);
    expect(resolveStartOrder('openai', { gemini: GEMINI_KEY })).toEqual(['gemini']);
    expect(resolveStartOrder('gemini', {})).toEqual([]);
  });
});

describe('statusLabel', () => {
  it('says reconnecting only while the link is down', () => {
    expect(statusLabel(true, 'reconnecting', 'connected', false, false)).toEqual([
      'wait',
      '重新連線中',
    ]);
  });

  it('says connected once the link is back, even before new captions', () => {
    expect(statusLabel(true, 'reconnecting', 'connected', false, true)).toEqual([
      'ok',
      '已連線，等待字幕',
    ]);
  });

  it('keeps a real fault above the waiting-for-captions note', () => {
    expect(statusLabel(true, 'reconnecting', 'connected', true, true)[1]).toBe('無網路連線');
    expect(statusLabel(true, 'reconnecting', 'failed', false, true)[1]).toBe('收不到麥克風');
    expect(statusLabel(true, 'failed', 'connected', false, true)[1]).toBe('連線中斷，重試中');
    expect(statusLabel(false, 'reconnecting', 'connected', false, true)[1]).toBe('未開始');
  });
});
