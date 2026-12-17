import { memo } from 'react';

/**
 * Presentation only: the summary is plain text with 【section】 lines, 「- 」
 * items and [MM:SS] anchors (see SUMMARY_SYSTEM_PROMPT). This gives those three
 * a visual level each so a long report can be scanned on a phone. The text
 * itself is never changed: copy, share and download use the original string.
 */
const ANCHOR = /(\[\d{1,2}:\d{2}(?::\d{2})?\])/;
const ANCHOR_ONLY = /^\[\d{1,2}:\d{2}(?::\d{2})?\]$/;

function withAnchors(text: string) {
  return text
    .split(ANCHOR)
    .filter(Boolean)
    .map((part, index) =>
      ANCHOR_ONLY.test(part) ? (
        <span className="m-sum-time" key={index}>
          {part}
        </span>
      ) : (
        part
      ),
    );
}

export const SummaryText = memo(function SummaryText({ text }: { text: string }) {
  return (
    <div className="m-summary-body" data-testid="m-summary-body">
      {text.split('\n').map((raw, index) => {
        const line = raw.trim();
        if (!line) return null;
        if (/^【[^【】]+】$/.test(line)) {
          return (
            <h3 className="m-sum-head" key={index}>
              {line.slice(1, -1)}
            </h3>
          );
        }
        if (line.startsWith('- ')) {
          return (
            <p className="m-sum-item" key={index}>
              {withAnchors(line.slice(2))}
            </p>
          );
        }
        return <p key={index}>{withAnchors(line)}</p>;
      })}
    </div>
  );
});
