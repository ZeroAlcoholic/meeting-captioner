import {
  GEMINI_SUMMARY_MODEL,
  OPENAI_SUMMARY_MODEL,
  SUMMARY_BRIEF_TIMEOUT_MS,
  SUMMARY_MAX_TRANSCRIPT_CHARS,
} from '@meeting-audio/contracts';
import { ONLINE_SERVICE_URL } from '../config.js';
import { serviceFetch } from '../providers/service-fetch.js';
import type { CaptionSegment, CaptionTranslation } from '../store/caption-store.js';

export interface SummaryResult {
  summary: string;
  provider: 'gemini' | 'openai';
  model: string;
  fallbackUsed: boolean;
  /** The model stopped at its output limit; the summary text ends early. */
  truncated: boolean;
  /** The occasion in a few sentences, when the quick first pass produced one. */
  brief?: string;
}

/**
 * A summary request that failed. `retryable` is true when nobody refused the
 * request: the network dropped it, the provider gave no answer, or it ran out
 * of time. A refused key, a rate limit or a rejected body is not retryable:
 * sending the same request again gets the same answer and costs again.
 */
export class SummaryRequestError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = 'SummaryRequestError';
    this.retryable = retryable;
  }
}

const OMITTED_HEAD_NOTE = '（逐字稿過長，較早的內容已省略；以下從會議中段開始）';
// Headroom under the route limit for the note above.
const MAX_TRANSCRIPT_CHARS = SUMMARY_MAX_TRANSCRIPT_CHARS - 20_000;

/**
 * Keep the most recent part of an over-long transcript. Cuts on a line
 * boundary so the model never sees half a line with no timestamp, and says so
 * in the text so the summary does not present the tail as the whole meeting.
 */
export function boundSummaryTranscript(transcript: string): string {
  if (transcript.length <= MAX_TRANSCRIPT_CHARS) return transcript;
  const cut = transcript.length - MAX_TRANSCRIPT_CHARS;
  const tail = transcript.slice(cut);
  const firstBreak = tail.indexOf('\n');
  // A cut that lands exactly on a line start already holds only whole lines.
  const whole =
    transcript[cut - 1] !== '\n' && firstBreak >= 0 && firstBreak < tail.length - 1
      ? tail.slice(firstBreak + 1)
      : tail;
  return `${OMITTED_HEAD_NOTE}\n${whole}`;
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function formatStamp(startMs: number, baseMs: number | null): string {
  const elapsed = baseMs !== null ? Math.max(0, startMs - baseMs) : 0;
  const totalSec = Math.floor(elapsed / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/**
 * Assemble a timestamped bilingual transcript string from segments and
 * translations, bounded to MAX_TRANSCRIPT_CHARS so long meetings never
 * exceed the summary route limit.
 */
export function buildSummaryTranscript(
  segments: ReadonlyArray<Pick<CaptionSegment, 'segmentId' | 'text' | 'startMs'>>,
  translations: Readonly<Record<string, Pick<CaptionTranslation, 'targetText'>>> = {},
  sessionStartMs: number | null = null,
): string {
  if (segments.length === 0) return '';
  const baseMs = sessionStartMs ?? segments[0]?.startMs ?? null;
  const lines: string[] = [];
  for (const seg of segments) {
    const source = seg.text.trim();
    const target = translations[seg.segmentId]?.targetText?.trim() ?? '';
    if (!source && !target) continue;
    const stamp = formatStamp(seg.startMs, baseMs);
    if (source && target && source !== target) {
      lines.push(`[${stamp}] ${source} | ${target}`);
    } else {
      lines.push(`[${stamp}] ${target || source}`);
    }
  }
  return boundSummaryTranscript(lines.join('\n'));
}

/** The parts of the archive JSON export (`/meetings/:id/export?format=json`) a summary needs. */
export interface ArchiveSummarySnapshot {
  segments?: ReadonlyArray<Pick<CaptionSegment, 'segmentId' | 'text' | 'startMs'>>;
  translations?: Readonly<
    Record<
      string,
      Pick<CaptionTranslation, 'targetText'> & {
        sourceSegmentId?: string;
        sourceText?: string;
        updatedAt?: string;
      }
    >
  >;
}

/**
 * Timestamped transcript from an archived meeting. Covers what the archive's
 * own text export covers: every segment with its translation, plus translated
 * turns that have no source segment (placed by the time they were observed).
 */
export function buildArchiveSummaryTranscript(
  snapshot: ArchiveSummarySnapshot,
  baseMs: number | null,
): string {
  const segments = snapshot.segments ?? [];
  const translations = snapshot.translations ?? {};
  const known = new Set(segments.map((segment) => segment.segmentId));
  const rows: Array<Pick<CaptionSegment, 'segmentId' | 'text' | 'startMs'>> = [...segments];
  const targets: Record<string, Pick<CaptionTranslation, 'targetText'>> = { ...translations };
  for (const [key, translation] of Object.entries(translations)) {
    if (known.has(translation.sourceSegmentId ?? key)) continue;
    const observed = Date.parse(translation.updatedAt ?? '');
    const segmentId = `translation-only:${key}`;
    rows.push({
      segmentId,
      text: translation.sourceText ?? '',
      startMs: Number.isFinite(observed) ? observed : (baseMs ?? 0),
    });
    targets[segmentId] = translation;
  }
  rows.sort((a, b) => a.startMs - b.startMs);
  return buildSummaryTranscript(rows, targets, baseMs);
}

/**
 * Request a post-meeting summary via serviceFetch('/summarize').
 * Works identically on Desktop (services/online) and Mobile (device-broker).
 */
export async function requestMeetingSummary(options: {
  transcript: string;
  preferredProvider?: 'gemini' | 'openai';
  gaps?: string[];
  /** From requestMeetingBrief: lets the report take the shape the occasion needs. */
  brief?: string;
  signal?: AbortSignal;
}): Promise<SummaryResult> {
  const text = options.transcript.trim();
  if (!text) {
    throw new Error('尚無可摘要的逐字稿內容');
  }
  let res: Response;
  try {
    res = await serviceFetch(`${ONLINE_SERVICE_URL}/summarize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        transcript: boundSummaryTranscript(text),
        ...(options.preferredProvider ? { preferredProvider: options.preferredProvider } : {}),
        ...(options.gaps && options.gaps.length > 0 ? { gaps: options.gaps.slice(0, 50) } : {}),
        ...(options.brief ? { brief: options.brief } : {}),
      }),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    // fetch rejects with an English TypeError when the service or network is unreachable.
    throw new SummaryRequestError('無法連線到摘要服務，請確認網路或本機服務仍在執行後再試。', true);
  }
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      throw new SummaryRequestError(
        '摘要服務金鑰被拒絕或受 IP 白名單限制，請檢查 Gemini／OpenAI 金鑰設定。',
        false,
      );
    }
    if (res.status === 429) {
      throw new SummaryRequestError('摘要請求達速率上限，請稍候再試。', false);
    }
    if (res.status === 503) {
      throw new SummaryRequestError(
        '尚未設定可用的摘要金鑰（GEMINI_API_KEY 或 OPENAI_API_KEY）。',
        false,
      );
    }
    if (res.status === 504) {
      throw new SummaryRequestError('摘要生成逾時，請再試一次。', true);
    }
    if (res.status === 502) {
      // The phone build's broker reports a provider it could not reach at all
      // as a 502 too; that is a network problem, not an empty answer.
      const detail = await res
        .json()
        .then((body: { error?: unknown }) => (typeof body.error === 'string' ? body.error : ''))
        .catch(() => '');
      if (/unreachable/.test(detail)) {
        throw new SummaryRequestError(
          '連不上摘要服務：網路中斷或連線被阻擋。請確認網路後再試。',
          true,
        );
      }
      throw new SummaryRequestError('摘要模型沒有回傳內容或暫時無法使用，請再試一次。', true);
    }
    if (res.status === 400 || res.status === 413) {
      // Either our own body check or the provider refused the request (a
      // mistyped Gemini key is a 400), so the message must not blame one cause.
      throw new SummaryRequestError(
        `摘要請求被拒絕（HTTP ${res.status}）。請先確認金鑰正確；逐字稿極長時請改用較短的會議再試。`,
        false,
      );
    }
    throw new SummaryRequestError(`摘要生成失敗（HTTP ${res.status}）`, res.status >= 500);
  }
  let data: Partial<SummaryResult>;
  try {
    data = (await res.json()) as Partial<SummaryResult>;
  } catch {
    throw new SummaryRequestError('摘要服務回傳內容無法讀取，請再試一次。', true);
  }
  if (typeof data.summary !== 'string' || !data.summary.trim()) {
    throw new SummaryRequestError('摘要服務回傳空內容', true);
  }
  const provider = data.provider === 'openai' ? 'openai' : 'gemini';
  return {
    summary: data.summary.trim(),
    provider,
    model:
      typeof data.model === 'string'
        ? data.model
        : provider === 'openai'
          ? OPENAI_SUMMARY_MODEL
          : GEMINI_SUMMARY_MODEL,
    fallbackUsed: Boolean(data.fallbackUsed),
    truncated: data.truncated === true,
    ...(options.brief ? { brief: options.brief } : {}),
  };
}

/**
 * Quick first pass: what kind of occasion this was, in a few sentences. It is
 * an aid, never a gate, so every failure yields null and the summary goes
 * ahead without it. Only the caller's own abort is rethrown.
 */
export async function requestMeetingBrief(options: {
  transcript: string;
  preferredProvider?: 'gemini' | 'openai';
  signal?: AbortSignal;
}): Promise<string | null> {
  const text = options.transcript.trim();
  if (!text) return null;
  // The caller's wait is capped here, whatever the service does behind it: a
  // slow brief must not hold the report back.
  const wait = new AbortController();
  const stopWaiting = (): void => wait.abort();
  const timer = setTimeout(stopWaiting, SUMMARY_BRIEF_TIMEOUT_MS);
  options.signal?.addEventListener('abort', stopWaiting, { once: true });
  if (options.signal?.aborted) stopWaiting();
  try {
    const res = await serviceFetch(`${ONLINE_SERVICE_URL}/summarize/brief`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        transcript: boundSummaryTranscript(text),
        ...(options.preferredProvider ? { preferredProvider: options.preferredProvider } : {}),
      }),
      signal: wait.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { brief?: unknown };
    const brief = typeof data.brief === 'string' ? data.brief.trim() : '';
    return brief || null;
  } catch (error) {
    if (options.signal?.aborted) throw error;
    return null;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', stopWaiting);
  }
}

/**
 * The whole two-pass summary: the brief first (reported through `onBrief` the
 * moment it arrives, so the user is not left waiting on a blank screen), then
 * the full report shaped by it.
 */
export async function summarizeMeetingInTwoPasses(options: {
  transcript: string;
  preferredProvider?: 'gemini' | 'openai';
  gaps?: string[];
  signal?: AbortSignal;
  onBrief?: (brief: string) => void;
}): Promise<SummaryResult> {
  const { onBrief, ...request } = options;
  const brief = await requestMeetingBrief(request);
  if (brief) onBrief?.(brief);
  return requestMeetingSummary({ ...request, ...(brief ? { brief } : {}) });
}
