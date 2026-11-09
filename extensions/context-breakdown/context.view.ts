import type { Theme } from '@earendil-works/pi-coding-agent';
import {
  type Component,
  matchesKey,
  truncateToWidth,
  visibleWidth,
} from '@earendil-works/pi-tui';
import {
  drillDowns,
  formatPercent,
  formatTokens,
  freeTokens,
  headerText,
  topItems,
} from './context.format.ts';
import { usedTokens } from './context.service.ts';
import type { Breakdown, CategoryKey } from './context.types.ts';

type ThemeColor = Parameters<Theme['fg']>[0];

const COLORS: Record<CategoryKey, ThemeColor> = {
  system: 'accent',
  contextFiles: 'warning',
  skills: 'syntaxType',
  memory: 'syntaxString',
  tools: 'syntaxFunction',
  messages: 'success',
};

const NUM_WIDTH = 7;
const PCT_WIDTH = 6;

export class ContextBreakdownView implements Component {
  private readonly b: Breakdown;
  private readonly theme: Theme;
  private readonly done: () => void;

  constructor(b: Breakdown, theme: Theme, done: () => void) {
    this.b = b;
    this.theme = theme;
    this.done = done;
  }

  handleInput(data: string): void {
    if (
      matchesKey(data, 'escape') ||
      matchesKey(data, 'return') ||
      matchesKey(data, 'q')
    ) {
      this.done();
    }
  }

  invalidate(): void {}

  render(width: number): string[] {
    const th = this.theme;
    const inner = Math.max(10, width - 4);
    const border = (s: string) => th.fg('border', s);
    const frame = (content: string) => {
      const fitted = truncateToWidth(content, inner, '');
      return `${border('│')} ${fitted}${' '.repeat(Math.max(0, inner - visibleWidth(fitted)))} ${border('│')}`;
    };

    const body = [
      `${th.fg('accent', th.bold('Context'))}  ${th.fg('muted', this.b.model ?? 'no-model')}  ${headerText(this.b)}`,
      this.bar(inner),
      '',
      ...this.categoryRows(inner),
      ...this.drillDownRows(inner),
      '',
      th.fg('dim', 'estimated (chars/4) · esc to close'),
    ];

    return [
      border(`╭${'─'.repeat(inner + 2)}╮`),
      ...body.map(frame),
      border(`╰${'─'.repeat(inner + 2)}╯`),
    ];
  }

  private bar(width: number): string {
    const { b, theme: th } = this;
    const used = usedTokens(b);
    const usedCells =
      b.contextWindow > 0
        ? Math.min(width, Math.round((used / b.contextWindow) * width))
        : width;
    const estimated = b.estimatedTokens || 1;

    let out = '';
    let cum = 0;
    let drawn = 0;
    for (const category of b.categories) {
      cum += category.tokens;
      const end = Math.round((cum / estimated) * usedCells);
      if (end > drawn)
        out += th.fg(COLORS[category.key], '█'.repeat(end - drawn));
      drawn = Math.max(drawn, end);
    }
    return out + th.fg('dim', '░'.repeat(Math.max(0, width - drawn)));
  }

  private row(width: number, label: string, tokens: string, pct = ''): string {
    const right = ` ${tokens.padStart(NUM_WIDTH)} ${pct.padStart(PCT_WIDTH)}`;
    const left = truncateToWidth(
      label,
      Math.max(0, width - right.length),
      '...',
    );
    return `${left}${' '.repeat(Math.max(0, width - visibleWidth(left) - right.length))}${right}`;
  }

  private categoryRows(width: number): string[] {
    const { b, theme: th } = this;
    const lines: string[] = [];
    for (const category of b.categories) {
      const label = `${th.fg(COLORS[category.key], '■')} ${category.label}`;
      lines.push(
        this.row(
          width,
          label,
          formatTokens(category.tokens),
          formatPercent(category.tokens, b.contextWindow),
        ),
      );
      if (category.key === 'messages') {
        for (const part of b.messageParts) {
          lines.push(
            th.fg(
              'muted',
              this.row(width, `    ${part.label}`, formatTokens(part.tokens)),
            ),
          );
        }
      }
    }
    if (b.contextWindow > 0) {
      const free = freeTokens(b);
      lines.push(
        this.row(
          width,
          `${th.fg('dim', '□')} Free`,
          formatTokens(free),
          formatPercent(free, b.contextWindow),
        ),
      );
    }
    return lines;
  }

  private drillDownRows(width: number): string[] {
    const th = this.theme;
    const lines: string[] = [];
    for (const section of drillDowns(this.b)) {
      const { shown, more } = topItems(section.items);
      lines.push('', th.fg('accent', section.title));
      for (const item of shown) {
        lines.push(
          this.row(width, `  ${item.label}`, formatTokens(item.tokens)),
        );
      }
      if (more) lines.push(th.fg('dim', `  ${more}`));
    }
    return lines;
  }
}
