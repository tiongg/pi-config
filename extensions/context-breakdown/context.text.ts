import {
  drillDowns,
  formatPercent,
  formatTokens,
  freeTokens,
  headerText,
  topItems,
} from './context.format.ts';
import type { Breakdown } from './context.types.ts';

const LABEL_WIDTH = 40;

const clip = (text: string, width: number) =>
  text.length > width ? `${text.slice(0, width - 3)}...` : text;

function row(indent: number, label: string, tokens: string, pct = ''): string {
  const name = clip(label, LABEL_WIDTH - indent).padEnd(LABEL_WIDTH - indent);
  return `${' '.repeat(indent)}${name} ${tokens.padStart(7)} ${pct.padStart(6)}`.trimEnd();
}

/** Plain-text breakdown for modes without the TUI overlay. */
export function breakdownText(b: Breakdown): string {
  const lines = [`Context ${b.model ?? 'no-model'}  ${headerText(b)}`, ''];
  for (const category of b.categories) {
    lines.push(
      row(
        0,
        category.label,
        formatTokens(category.tokens),
        formatPercent(category.tokens, b.contextWindow),
      ),
    );
    if (category.key === 'messages') {
      for (const part of b.messageParts) {
        lines.push(row(2, part.label, formatTokens(part.tokens)));
      }
    }
  }
  if (b.contextWindow > 0) {
    const free = freeTokens(b);
    lines.push(
      row(0, 'Free', formatTokens(free), formatPercent(free, b.contextWindow)),
    );
  }
  for (const section of drillDowns(b)) {
    const { shown, more } = topItems(section.items);
    lines.push('', section.title);
    for (const item of shown)
      lines.push(row(2, item.label, formatTokens(item.tokens)));
    if (more) lines.push(`  ${more}`);
  }
  return lines.join('\n');
}
