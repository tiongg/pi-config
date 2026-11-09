import type { Breakdown, Item } from './context.types.ts';
import { usedTokens } from './context.service.ts';

const TOP_N = 5;

export function formatTokens(count: number): string {
  if (count < 1000) return String(count);
  if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}

export function formatPercent(tokens: number, window: number): string {
  if (window <= 0) return '';
  const pct = (tokens / window) * 100;
  return pct > 0 && pct < 0.1 ? '<0.1%' : `${pct.toFixed(1)}%`;
}

export function headerText(b: Breakdown): string {
  const used = usedTokens(b);
  const total = formatTokens(used);
  const window =
    b.contextWindow > 0
      ? ` / ${formatTokens(b.contextWindow)} (${formatPercent(used, b.contextWindow)})`
      : '';
  return `${total}${window}`;
}

export const freeTokens = (b: Breakdown) =>
  Math.max(0, b.contextWindow - usedTokens(b));

/** Top items plus a "+N more (Xk)" line for the rest, or null when nothing is hidden. */
export function topItems(items: Item[]): {
  shown: Item[];
  more: string | null;
} {
  const rest = items.slice(TOP_N);
  if (rest.length === 0) return { shown: items, more: null };
  const restTokens = rest.reduce((sum, item) => sum + item.tokens, 0);
  return {
    shown: items.slice(0, TOP_N),
    more: `+${rest.length} more (${formatTokens(restTokens)})`,
  };
}

export type Section = { title: string; items: Item[] };

export const drillDowns = (b: Breakdown): Section[] =>
  [
    { title: 'Context files', items: b.contextFiles },
    { title: 'Memory', items: b.memory },
    { title: 'Tools', items: b.tools },
  ].filter((section) => section.items.length > 0);
