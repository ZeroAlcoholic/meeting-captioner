import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildReportText, reportFileName, saveReportFile } from './report-file.js';

vi.mock('../export/download.js', () => ({ triggerDownload: vi.fn() }));
const { triggerDownload } = await import('../export/download.js');

const base = 1_000_000;
const segments = [
  { segmentId: 'a', text: 'We agreed to extend the pilot.', startMs: base + 5_000 },
  { segmentId: 'b', text: 'Thank you.', startMs: base + 65_000 },
  { segmentId: 'c', text: '   ', startMs: base + 70_000 },
  { segmentId: 'd', text: 'Late item.', startMs: base + 3_725_000 },
];
const translations = {
  a: { targetText: '我們同意延長試行。' },
  d: { targetText: '後面的項目。' },
};

describe('buildReportText', () => {
  it('stamps every block with the time the summary cites, translation first', () => {
    const text = buildReportText({ segments, translations, sessionStartMs: base, bilingual: true });
    expect(text).toBe(
      [
        '[00:05] 我們同意延長試行。\nWe agreed to extend the pilot.',
        '[01:05] Thank you.',
        '[1:02:05] 後面的項目。\nLate item.',
      ].join('\n\n'),
    );
  });

  it('keeps the source when a translation is missing, and drops empty rows', () => {
    const text = buildReportText({
      segments,
      translations,
      sessionStartMs: base,
      bilingual: false,
    });
    expect(text).toContain('[00:05] 我們同意延長試行。');
    expect(text).not.toContain('We agreed');
    expect(text).toContain('[01:05] Thank you.');
    expect(text).not.toContain('[01:10]');
  });

  it('puts the summary above the whole transcript', () => {
    const text = buildReportText({
      segments,
      translations,
      sessionStartMs: base,
      bilingual: false,
      summary: '  【會議概要】延長試行 [00:05]  ',
    });
    expect(
      text.startsWith('=== 會議摘要 ===\n【會議概要】延長試行 [00:05]\n\n=== 完整逐字稿 ===\n'),
    ).toBe(true);
    expect(text).toContain('[1:02:05] 後面的項目。');
    expect(text).not.toContain('摘要不完整');
  });

  it('says so in the file when the summary was cut short', () => {
    const text = buildReportText({
      segments,
      translations,
      sessionStartMs: base,
      bilingual: false,
      summary: '【會議概要】延長',
      summaryIncomplete: true,
    });
    expect(text).toContain('（摘要不完整：模型在結尾前停止）');
  });

  it('is the bare transcript without a summary, and empty without text', () => {
    expect(
      buildReportText({ segments, translations, sessionStartMs: base, bilingual: false }),
    ).not.toContain('===');
    expect(
      buildReportText({ segments: [], translations: {}, sessionStartMs: null, bilingual: true }),
    ).toBe('');
  });

  it('counts from the first segment when the session start is unknown', () => {
    const text = buildReportText({
      segments,
      translations,
      sessionStartMs: null,
      bilingual: false,
    });
    expect(text.startsWith('[00:00] ')).toBe(true);
  });
});

describe('reportFileName', () => {
  it('uses the local clock and names what the file holds', () => {
    const at = new Date(2026, 11, 17, 20, 5);
    expect(reportFileName(at, true)).toBe('meeting-report-20261217-2005.txt');
    expect(reportFileName(at, false)).toBe('meeting-transcript-20261217-2005.txt');
  });
});

describe('saveReportFile', () => {
  const iPhone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15';
  const android = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/140';
  function device(userAgent: string, extra: Record<string, unknown> = {}) {
    vi.stubGlobal('navigator', { userAgent, platform: '', maxTouchPoints: 5, ...extra });
  }
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.mocked(triggerDownload).mockClear();
  });

  it('hands an iPhone the file through the share sheet, byte order mark first', async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    device(iPhone, { canShare: () => true, share });
    await expect(saveReportFile('摘要', 'r.txt')).resolves.toBe('shared');
    const file = (share.mock.calls[0]![0] as { files: File[] }).files[0]!;
    expect(file.name).toBe('r.txt');
    expect([...new Uint8Array(await file.arrayBuffer()).slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(triggerDownload).not.toHaveBeenCalled();
  });

  it('treats a closed share sheet as the user changing their mind, not as a failure', async () => {
    const share = vi.fn().mockRejectedValue(new DOMException('closed', 'AbortError'));
    device(iPhone, { canShare: () => true, share });
    await expect(saveReportFile('摘要', 'r.txt')).resolves.toBe('cancelled');
    expect(triggerDownload).not.toHaveBeenCalled();
  });

  it('falls back to a download when the share sheet refuses or cannot take files', async () => {
    device(iPhone, {
      canShare: () => true,
      share: vi.fn().mockRejectedValue(new DOMException('no', 'NotAllowedError')),
    });
    await expect(saveReportFile('摘要', 'r.txt')).resolves.toBe('download-started');
    device(iPhone, { canShare: () => false, share: vi.fn() });
    await expect(saveReportFile('摘要', 'r.txt')).resolves.toBe('download-started');
    expect(triggerDownload).toHaveBeenCalledTimes(2);
    expect(triggerDownload).toHaveBeenLastCalledWith(
      '\uFEFF摘要',
      'r.txt',
      'text/plain;charset=utf-8',
    );
  });

  it('downloads on Android even where a share sheet exists: its downloads work', async () => {
    const share = vi.fn();
    device(android, { canShare: () => true, share });
    await expect(saveReportFile('摘要', 'r.txt')).resolves.toBe('download-started');
    expect(share).not.toHaveBeenCalled();
    expect(triggerDownload).toHaveBeenCalledTimes(1);
  });

  it('knows an iPad that calls itself a Mac', async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    device('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', {
      platform: 'MacIntel',
      canShare: () => true,
      share,
    });
    await expect(saveReportFile('摘要', 'r.txt')).resolves.toBe('shared');
  });
});
