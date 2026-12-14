import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  buildSummaryBriefUserPrompt,
  buildSummaryUserPrompt,
  GEMINI_SUMMARY_MODEL,
  GEMINI_SUMMARY_URL,
  geminiSummaryRequestBody,
  nextSummaryAttemptTimeoutMs,
  OPENAI_SUMMARY_MODEL,
  OPENAI_SUMMARY_URL,
  openaiSummaryRequestBody,
  readGeminiSummary,
  readOpenAISummary,
  SUMMARY_BRIEF_MAX_CHARS,
  SUMMARY_BRIEF_SYSTEM_PROMPT,
  SUMMARY_BRIEF_TIMEOUT_MS,
  SUMMARY_MAX_TRANSCRIPT_CHARS,
  SUMMARY_SYSTEM_PROMPT,
  type SummaryProvider,
  type SummaryReadResult,
} from '@meeting-audio/contracts';
import { z } from 'zod';
import { config } from '../config.js';
import { fetchWithOpenAIKeyFailover, hasAnyOpenAIKey } from '../openai-keys.js';
import { upstreamErrorCode } from '../upstream-error.js';

export { SUMMARY_SYSTEM_PROMPT } from '@meeting-audio/contracts';

const SummarizeBodySchema = z
  .object({
    transcript: z.string().trim().min(1).max(SUMMARY_MAX_TRANSCRIPT_CHARS),
    preferredProvider: z.enum(['gemini', 'openai']).optional(),
    gaps: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
    // The occasion in a few sentences, from POST /summarize/brief.
    brief: z.string().trim().max(SUMMARY_BRIEF_MAX_CHARS).optional(),
  })
  .strict();

const BriefBodySchema = z
  .object({
    transcript: z.string().trim().min(1).max(SUMMARY_MAX_TRANSCRIPT_CHARS),
    preferredProvider: z.enum(['gemini', 'openai']).optional(),
  })
  .strict();

/** One model call: what to ask. The summary and its brief differ only here. */
interface SummaryPrompt {
  system: string;
  user: string;
}

const summarizeRateState = new Map<string, number[]>();

/**
 * One budget per route and caller. A shared one would let the brief pass spend
 * the report's allowance, so a summary could be refused after its brief showed.
 */
function isRateLimited(route: string, ip: string, nowMs = Date.now()): boolean {
  const limit = 20;
  const key = `${route} ${ip}`;
  const windowStart = nowMs - 60_000;
  const hits = (summarizeRateState.get(key) ?? []).filter((t) => t > windowStart);
  if (hits.length >= limit) {
    summarizeRateState.set(key, hits);
    return true;
  }
  hits.push(nowMs);
  summarizeRateState.set(key, hits);
  return false;
}

setInterval(() => {
  if (summarizeRateState.size > 10_000) {
    const cutoff = Date.now() - 60_000;
    for (const [ip, hits] of summarizeRateState) {
      const live = hits.filter((t) => t > cutoff);
      if (live.length === 0) summarizeRateState.delete(ip);
      else summarizeRateState.set(ip, live);
    }
  }
}, 60_000).unref?.();

export function _resetSummarizeRateLimitForTests(): void {
  summarizeRateState.clear();
}

interface ProviderAttemptResult {
  ok: true;
  summary: string;
  provider: SummaryProvider;
  model: string;
  truncated: boolean;
  /** The provider cut the answer off part-way; see SummaryReadResult. */
  stopped?: string;
}

interface ProviderAttemptFailure {
  ok: false;
  status: number;
  retryAfter?: string | undefined;
  error: string;
}

/**
 * A 2xx with an unreadable or empty body is still a failed attempt: report it
 * as one so the other provider gets its turn, instead of throwing a bare 500.
 */
async function readSummaryResponse(
  res: Response,
  read: (data: unknown) => SummaryReadResult,
  provider: SummaryProvider,
  model: string,
  req: FastifyRequest,
): Promise<ProviderAttemptResult | ProviderAttemptFailure> {
  let parsed: SummaryReadResult;
  try {
    parsed = read(await res.json());
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'TimeoutError';
    req.log.warn({ provider, code: upstreamErrorCode(err) }, '/summarize response body failed');
    return {
      ok: false,
      status: isAbort ? 504 : 502,
      error: isAbort ? `${provider} summary request timed out` : `${provider} summary unreadable`,
    };
  }
  if (!parsed.ok) {
    req.log.warn({ provider, reason: parsed.reason }, '/summarize produced no summary');
    return { ok: false, status: 502, error: `${provider} returned no summary (${parsed.reason})` };
  }
  if (parsed.stopped) {
    req.log.warn({ provider, reason: parsed.stopped }, '/summarize answer stopped part-way');
  }
  return {
    ok: true,
    summary: parsed.summary,
    provider,
    model,
    truncated: parsed.truncated,
    ...(parsed.stopped ? { stopped: parsed.stopped } : {}),
  };
}

async function callGeminiSummary(
  prompt: SummaryPrompt,
  req: FastifyRequest,
  signal: AbortSignal,
): Promise<ProviderAttemptResult | ProviderAttemptFailure> {
  const apiKey = config.GEMINI_API_KEY;
  if (!apiKey) {
    return { ok: false, status: 503, error: 'GEMINI_API_KEY not configured on server' };
  }
  let res: Response;
  try {
    res = await fetch(GEMINI_SUMMARY_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(geminiSummaryRequestBody(prompt.user, prompt.system)),
      signal,
    });
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'TimeoutError';
    if (isAbort || !signal.aborted) {
      req.log.warn({ code: upstreamErrorCode(err) }, '/summarize Gemini fetch failed');
    }
    return {
      ok: false,
      status: isAbort ? 504 : 502,
      error: isAbort ? 'Gemini summary request timed out' : 'Gemini summary upstream failed',
    };
  }

  if (!res.ok) {
    const retryAfter = res.headers?.get?.('Retry-After') ?? undefined;
    await res.body?.cancel?.().catch(() => {});
    req.log.warn({ status: res.status }, '/summarize Gemini non-2xx');
    return {
      ok: false,
      status: res.status < 500 ? res.status : 502,
      retryAfter,
      error: 'Gemini summary upstream error',
    };
  }

  return readSummaryResponse(res, readGeminiSummary, 'gemini', GEMINI_SUMMARY_MODEL, req);
}

async function callOpenAISummary(
  prompt: SummaryPrompt,
  req: FastifyRequest,
  signal: AbortSignal,
): Promise<ProviderAttemptResult | ProviderAttemptFailure> {
  if (!hasAnyOpenAIKey()) {
    return { ok: false, status: 503, error: 'OPENAI_API_KEY not configured on server' };
  }
  let res: Response;
  try {
    const outcome = await fetchWithOpenAIKeyFailover(
      (apiKey) =>
        fetch(OPENAI_SUMMARY_URL, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(
            openaiSummaryRequestBody(prompt.user, { systemPrompt: prompt.system }),
          ),
          signal,
        }),
      req.log,
    );
    res = outcome.res;
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'TimeoutError';
    if (isAbort || !signal.aborted) {
      req.log.warn({ code: upstreamErrorCode(err) }, '/summarize OpenAI fetch failed');
    }
    return {
      ok: false,
      status: isAbort ? 504 : 502,
      error: isAbort ? 'OpenAI summary request timed out' : 'OpenAI summary upstream failed',
    };
  }

  if (!res.ok) {
    const retryAfter = res.headers?.get?.('Retry-After') ?? undefined;
    await res.body?.cancel?.().catch(() => {});
    req.log.warn({ status: res.status }, '/summarize OpenAI non-2xx');
    return {
      ok: false,
      status: res.status < 500 ? res.status : 502,
      retryAfter,
      error: 'OpenAI summary upstream error',
    };
  }

  return readSummaryResponse(res, readOpenAISummary, 'openai', OPENAI_SUMMARY_MODEL, req);
}

function summaryReply(outcome: ProviderAttemptResult, fallbackUsed: boolean) {
  return {
    summary: outcome.summary,
    provider: outcome.provider,
    model: outcome.model,
    fallbackUsed,
    ...(outcome.truncated ? { truncated: true } : {}),
  };
}

type AttemptsOutcome =
  | { ok: true; outcome: ProviderAttemptResult; fallbackUsed: boolean }
  | { ok: false; failure: ProviderAttemptFailure };

/**
 * Ask each configured provider in turn, preferred one first, inside one time
 * budget. A complete answer wins at once; a cut-off one is returned only when
 * no provider gives a complete one.
 */
async function runProviderAttempts(
  req: FastifyRequest,
  reply: FastifyReply,
  preferredProvider: SummaryProvider,
  prompt: SummaryPrompt,
  perAttemptMs: number,
): Promise<AttemptsOutcome> {
  const configured: Record<SummaryProvider, boolean> = {
    gemini: Boolean(config.GEMINI_API_KEY),
    openai: hasAnyOpenAIKey(),
  };
  const second: SummaryProvider = preferredProvider === 'openai' ? 'gemini' : 'openai';
  const order = [preferredProvider, second].filter((provider) => configured[provider]);

  // A caller that cancelled or went away must not keep a paid generation
  // running: its disconnect aborts the upstream call.
  const callerGone = new AbortController();
  reply.raw.on('close', () => {
    if (!reply.raw.writableFinished) callerGone.abort();
  });
  const startedAt = Date.now();
  let partial: { outcome: ProviderAttemptResult; fallbackUsed: boolean } | undefined;
  let failure: ProviderAttemptFailure = {
    ok: false,
    status: 503,
    error: 'No summary AI provider configured on server',
  };

  for (let idx = 0; idx < order.length; idx++) {
    const candidate = order[idx]!;
    const timeoutMs = nextSummaryAttemptTimeoutMs(Date.now() - startedAt, perAttemptMs);
    if (timeoutMs === null || callerGone.signal.aborted) break;
    // One signal per provider attempt, so retries inside it (OpenAI key
    // failover) share its deadline instead of each getting a fresh one.
    const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), callerGone.signal]);
    const outcome =
      candidate === 'gemini'
        ? await callGeminiSummary(prompt, req, signal)
        : await callOpenAISummary(prompt, req, signal);
    if (callerGone.signal.aborted) {
      req.log.info(`${req.url} cancelled by caller`);
      break;
    }
    if (outcome.ok && !outcome.stopped) return { ok: true, outcome, fallbackUsed: idx > 0 };
    if (outcome.ok) partial ??= { outcome, fallbackUsed: idx > 0 };
    else failure = outcome;
  }
  return partial ? { ok: true, ...partial } : { ok: false, failure };
}

/** Shared front door of both routes: no-store, provider configured, rate limit. */
function refuseEarly(
  route: 'summary' | 'brief',
  req: FastifyRequest,
  reply: FastifyReply,
): FastifyReply | null {
  reply.header('Cache-Control', 'no-store');
  if (!config.GEMINI_API_KEY && !hasAnyOpenAIKey()) {
    return reply.status(503).send({ error: 'No summary AI provider configured on server' });
  }
  if (isRateLimited(route, req.ip)) {
    return reply
      .header('Retry-After', '60')
      .status(429)
      .send({ error: 'Too many summarize requests; retry in a minute' });
  }
  return null;
}

function sendFailure(reply: FastifyReply, failure: ProviderAttemptFailure): FastifyReply {
  if (failure.retryAfter) reply.header('Retry-After', failure.retryAfter);
  return reply.status(failure.status).send({ error: failure.error });
}

export async function registerSummarize(app: FastifyInstance): Promise<void> {
  app.post('/summarize', async (req: FastifyRequest, reply: FastifyReply) => {
    const refused = refuseEarly('summary', req, reply);
    if (refused) return refused;
    const parsed = SummarizeBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid request body' });
    }
    const { transcript, preferredProvider = 'gemini', gaps, brief } = parsed.data;
    const result = await runProviderAttempts(
      req,
      reply,
      preferredProvider,
      { system: SUMMARY_SYSTEM_PROMPT, user: buildSummaryUserPrompt(transcript, gaps, brief) },
      config.SUMMARY_TIMEOUT_MS,
    );
    if (!result.ok) return sendFailure(reply, result.failure);
    return summaryReply(result.outcome, result.fallbackUsed);
  });

  // The occasion in a few sentences. Quick to produce, so the caller can show
  // it at once and hand it back to /summarize to shape the full report.
  app.post('/summarize/brief', async (req: FastifyRequest, reply: FastifyReply) => {
    const refused = refuseEarly('brief', req, reply);
    if (refused) return refused;
    const parsed = BriefBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid request body' });
    }
    const { transcript, preferredProvider = 'gemini' } = parsed.data;
    const result = await runProviderAttempts(
      req,
      reply,
      preferredProvider,
      { system: SUMMARY_BRIEF_SYSTEM_PROMPT, user: buildSummaryBriefUserPrompt(transcript) },
      SUMMARY_BRIEF_TIMEOUT_MS,
    );
    if (!result.ok) return sendFailure(reply, result.failure);
    // A cut-off or runaway brief would steer the report wrongly; better none.
    if (result.outcome.truncated || result.outcome.summary.length > SUMMARY_BRIEF_MAX_CHARS) {
      return reply.status(502).send({ error: 'Summary brief unusable' });
    }
    return { brief: result.outcome.summary, provider: result.outcome.provider };
  });
}
