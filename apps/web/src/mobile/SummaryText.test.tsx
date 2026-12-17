import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SummaryText } from './SummaryText.js';

const report = [
  '【會議概要】',
  '每週進度檢視，決議擴大試行 [00:23]。',
  '',
  '【待辦事項】',
  '- 準備上線計畫｜Amy｜週五前 [00:29]',
  '- 長會議的項目 [1:02:05]',
].join('\n');

/** What a reader, a screen reader or a text selection gets: the words, tags aside. */
function visibleText(html: string): string {
  return html.replace(/<[^>]+>/g, '');
}

describe('SummaryText', () => {
  const html = renderToStaticMarkup(<SummaryText text={report} />);

  it('gives sections, items and time anchors a level each', () => {
    expect(html).toContain('<h3 class="m-sum-head">會議概要</h3>');
    expect(html).toContain('<h3 class="m-sum-head">待辦事項</h3>');
    expect(html.match(/class="m-sum-item"/g)).toHaveLength(2);
    expect(html).toContain('<span class="m-sum-time">[00:23]</span>');
    expect(html).toContain('<span class="m-sum-time">[1:02:05]</span>');
  });

  it('shows every word of the summary and adds none', () => {
    const expected = report.replace(/[【】\n]/g, '').replace(/- /g, '');
    expect(visibleText(html)).toBe(expected);
  });

  it('leaves text without the conventions as plain paragraphs', () => {
    const plain = renderToStaticMarkup(
      <SummaryText text={'第一行 [不是時間]\n第二行 - 不是項目\n【甲】與【乙】'} />,
    );
    expect(plain).not.toContain('m-sum-');
    expect(visibleText(plain)).toBe('第一行 [不是時間]第二行 - 不是項目【甲】與【乙】');
  });
});
