import { describe, expect, it } from 'vitest';
import { stageView, type StageInput } from './stage-view.js';

const idle: StageInput = {
  running: false,
  summarizing: false,
  hasBrief: false,
  hasText: true,
  hasSummary: false,
  summaryOpen: false,
  hasSummaryError: false,
};

describe('stageView', () => {
  it('shows nothing above the captions before any summary', () => {
    expect(stageView(idle)).toEqual({ progress: false, report: false, error: false, card: false });
  });

  it('shows the progress card from the tap, before the brief exists', () => {
    expect(stageView({ ...idle, summarizing: true })).toMatchObject({ progress: true, card: true });
  });

  it('keeps live captions clear of the placeholder, but lets a finished brief in', () => {
    const live = { ...idle, running: true, summarizing: true };
    expect(stageView(live)).toMatchObject({ progress: false, card: false });
    expect(stageView({ ...live, hasBrief: true })).toMatchObject({ progress: true, card: true });
  });

  it('shows the report only when stopped, open, and not being replaced', () => {
    const done = { ...idle, hasSummary: true, summaryOpen: true };
    expect(stageView(done)).toMatchObject({ report: true, card: true });
    expect(stageView({ ...done, summaryOpen: false })).toMatchObject({
      report: false,
      card: false,
    });
    expect(stageView({ ...done, running: true })).toMatchObject({ report: false, card: false });
    expect(stageView({ ...done, hasText: false })).toMatchObject({ report: false, card: false });
  });

  it('never shows the report and the progress card together', () => {
    const again = { ...idle, hasSummary: true, summaryOpen: true, summarizing: true };
    expect(stageView(again)).toMatchObject({ progress: true, report: false, card: true });
  });

  it('holds the error back while a new attempt is running', () => {
    const failed = { ...idle, hasSummaryError: true };
    expect(stageView(failed)).toMatchObject({ error: true, card: false });
    expect(stageView({ ...failed, summarizing: true })).toMatchObject({ error: false });
    expect(stageView({ ...failed, hasSummary: true, summaryOpen: true })).toMatchObject({
      error: true,
      report: true,
    });
  });

  it('says a card is there exactly when one of the two cards is', () => {
    const flags = [false, true];
    for (const running of flags)
      for (const summarizing of flags)
        for (const hasBrief of flags)
          for (const hasText of flags)
            for (const hasSummary of flags)
              for (const summaryOpen of flags) {
                const view = stageView({
                  running,
                  summarizing,
                  hasBrief,
                  hasText,
                  hasSummary,
                  summaryOpen,
                  hasSummaryError: false,
                });
                expect(view.card).toBe(view.progress || view.report);
                expect(view.progress && view.report).toBe(false);
              }
  });
});
