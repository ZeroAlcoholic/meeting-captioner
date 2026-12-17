/**
 * Phone build only: the text file the user takes away after a meeting, and how
 * it leaves the page.
 *
 * The file starts with a UTF-8 byte order mark. Without it, the iOS Files
 * preview and older Windows editors guess a Western encoding for a `.txt` and
 * show the Chinese text as garbage.
 *
 * Each transcript block carries the same `[MM:SS]` stamp the summary cites, so
 * a point in the summary can be found in the transcript under it.
 */
import { triggerDownload } from '../export/download.js';
import type { CaptionSegment, CaptionTranslation } from '../store/caption-store.js';

const BYTE_ORDER_MARK = '\uFEFF';
const MIME = 'text/plain;charset=utf-8';

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function stampOf(startMs: number, baseMs: number): string {
  const totalSec = Math.floor(Math.max(0, startMs - baseMs) / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** Local time, not UTC: the name must match the clock the user was looking at. */
export function reportFileName(now: Date, withSummary: boolean): string {
  const day = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}`;
  return `${withSummary ? 'meeting-report' : 'meeting-transcript'}-${day}-${time}.txt`;
}

export function buildReportText(input: {
  segments: ReadonlyArray<Pick<CaptionSegment, 'segmentId' | 'text' | 'startMs'>>;
  translations: Readonly<Record<string, Pick<CaptionTranslation, 'targetText'>>>;
  sessionStartMs: number | null;
  bilingual: boolean;
  summary?: string | undefined;
  /** Shown above the summary when the model stopped before its end. */
  summaryIncomplete?: boolean;
}): string {
  const baseMs = input.sessionStartMs ?? input.segments[0]?.startMs ?? 0;
  const blocks: string[] = [];
  for (const segment of input.segments) {
    const source = segment.text.trim();
    const target = input.translations[segment.segmentId]?.targetText?.trim() ?? '';
    const primary = target || source;
    if (!primary) continue;
    const stamp = `[${stampOf(segment.startMs, baseMs)}]`;
    blocks.push(
      input.bilingual && target && source && source !== target
        ? `${stamp} ${target}\n${source}`
        : `${stamp} ${primary}`,
    );
  }
  const transcript = blocks.join('\n\n');
  const summary = input.summary?.trim();
  if (!summary) return transcript;
  const note = input.summaryIncomplete ? '（摘要不完整：模型在結尾前停止）\n' : '';
  return `=== 會議摘要 ===\n${note}${summary}\n\n=== 完整逐字稿 ===\n${transcript}`;
}

/**
 * iPhone and iPad only. An iPad reports itself as a Mac, so touch support is
 * what tells it apart from one.
 */
function isAppleTouchDevice(): boolean {
  return (
    /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}

export type SaveOutcome = 'download-started' | 'shared' | 'cancelled';

/**
 * Save `text` as a file. On an iPhone or iPad the file goes to the system
 * share sheet (「儲存到檔案」): a blob download there depends on where the page
 * was opened. Safari asks first, a home-screen page only previews the file,
 * and the browser inside a chat app drops it without a word. Everywhere else,
 * an installed Android page included, the browser's own download works.
 *
 * A download can only be started, never confirmed, so the outcome says
 * "started" and the screen must not claim more.
 */
export async function saveReportFile(text: string, filename: string): Promise<SaveOutcome> {
  const body = BYTE_ORDER_MARK + text;
  if (isAppleTouchDevice() && typeof navigator.canShare === 'function') {
    const file = new File([body], filename, { type: MIME });
    if (navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file] });
        return 'shared';
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') return 'cancelled';
        // The share sheet refused the file: fall through to a plain download.
      }
    }
  }
  triggerDownload(body, filename, MIME);
  return 'download-started';
}
