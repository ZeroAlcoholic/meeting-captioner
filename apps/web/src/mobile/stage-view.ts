/**
 * What the area above the captions shows, decided in one place. The layout
 * reads the same answer through data attributes on the stage, so the markup
 * and the CSS grid cannot disagree about whether a card is there.
 */
export interface StageInput {
  /** Captions are live. */
  running: boolean;
  /** A summary request is in flight. */
  summarizing: boolean;
  hasBrief: boolean;
  hasText: boolean;
  hasSummary: boolean;
  summaryOpen: boolean;
  hasSummaryError: boolean;
}

export interface StageView {
  /** The progress card: placeholder first, then the brief. */
  progress: boolean;
  /** The finished report. Never together with `progress`. */
  report: boolean;
  /** The lasting summary error. Never while a summary is in flight. */
  error: boolean;
  /** A card takes room next to (or above) the captions. */
  card: boolean;
}

export function stageView(input: StageInput): StageView {
  // While captions are live again, only a finished brief may take room from them.
  const progress = input.summarizing && (input.hasBrief || !input.running);
  const report =
    !input.running && input.hasText && input.hasSummary && input.summaryOpen && !input.summarizing;
  return {
    progress,
    report,
    error: input.hasSummaryError && !input.summarizing,
    card: progress || report,
  };
}
