/**
 * step-panel: hides per-tool transcript boxes and shows one live panel per
 * agent turn above the editor. When the turn ends, every step's final state
 * is appended to the transcript as a dim history card.
 */

import type { ExtensionAPI, Theme } from '@earendil-works/pi-coding-agent';
import type { Component, TUI } from '@earendil-works/pi-tui';
import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';

const CONTENT_ROWS = 8;
const PANEL_ROWS = CONTENT_ROWS + 2;
const WIDE_MIN_WIDTH = 80;
const MAX_OUTPUT_LINES = 1000;
const MAX_CARD_OUTPUT_LINES = 50;
const MAX_SUMMARY_LEN = 200;
const GENERIC_VALUE_MAX = 40;

interface OutLine {
  text: string;
  image: boolean;
}

interface StepState {
  id: string;
  tool: string;
  summary: string;
  running: boolean;
  error: boolean;
  durationMs: number | undefined;
  lines: OutLine[];
}

interface TurnState {
  steps: StepState[];
  finalized: boolean;
}

interface CardStep {
  tool: string;
  summary: string;
  error: boolean;
  durationMs: number | undefined;
}

interface StepCardData {
  steps: CardStep[];
  lastOutput: string[];
}

interface RowStep {
  tool: string;
  summary: string;
  running?: boolean;
  error: boolean;
  durationMs?: number | undefined;
}

class EmptyComponent implements Component {
  render(): string[] {
    return [];
  }

  invalidate(): void {}
}

class StepCardComponent implements Component {
  constructor(
    private readonly data: StepCardData,
    private readonly theme: Theme,
    private readonly expanded: boolean,
  ) {}

  render(width: number): string[] {
    const w = Math.max(0, width - 1);
    const lines = this.data.steps.map(
      (step) => ` ${stepRow(step, w, this.theme, 'dim')}`,
    );
    if (this.expanded) {
      for (const text of this.data.lastOutput.slice(0, MAX_CARD_OUTPUT_LINES)) {
        lines.push(` ${this.theme.fg('dim', truncateToWidth(text, w, ''))}`);
      }
    }
    return lines;
  }

  invalidate(): void {}
}

class LivePanelWidget implements Component {
  constructor(
    private readonly state: () => TurnState | undefined,
    private readonly theme: () => Theme,
  ) {}

  render(width: number): string[] {
    const turn = this.state();
    if (!turn || turn.finalized) return [];
    return renderPanel(turn, width, this.theme());
  }

  invalidate(): void {}
}

function tildePath(path: string): string {
  const home = process.env.HOME || process.env.USERPROFILE;
  if (home && path.startsWith(home)) return `~${path.slice(home.length)}`;
  return path;
}

function firstStringValue(args: Record<string, unknown>): string {
  for (const value of Object.values(args)) {
    if (typeof value === 'string' && value.length > 0) {
      return value.length > GENERIC_VALUE_MAX
        ? value.slice(0, GENERIC_VALUE_MAX)
        : value;
    }
  }
  return '';
}

function summarize(tool: string, args: unknown): string {
  const a = (args && typeof args === 'object' ? args : {}) as Record<
    string,
    unknown
  >;
  const str = (v: unknown): string => (typeof v === 'string' ? v : '');
  switch (tool) {
    case 'bash':
      return str(a.command) || tool;
    case 'read': {
      const path = tildePath(str(a.path));
      const offset = typeof a.offset === 'number' ? a.offset : undefined;
      const limit = typeof a.limit === 'number' ? a.limit : undefined;
      if (offset === undefined && limit === undefined) return path;
      const start = offset ?? 1;
      return `${path}:${start}-${limit !== undefined ? start + limit - 1 : ''}`;
    }
    case 'write':
    case 'edit':
      return tildePath(str(a.path));
    case 'grep': {
      const pattern = str(a.pattern);
      const path = str(a.path);
      return path ? `${pattern} in ${path}` : pattern;
    }
    case 'find':
      return str(a.pattern);
    case 'ls':
      return tildePath(str(a.path) || '.');
    default:
      return firstStringValue(a);
  }
}

function clampSummary(text: string): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  return cleaned.length > MAX_SUMMARY_LEN
    ? cleaned.slice(0, MAX_SUMMARY_LEN)
    : cleaned;
}

function hasToolCalls(content: unknown): boolean {
  return (
    Array.isArray(content) &&
    content.some((b) => (b as { type?: string })?.type === 'toolCall')
  );
}

function contentLines(content: unknown): OutLine[] {
  const lines: OutLine[] = [];
  if (!Array.isArray(content)) return lines;
  for (const block of content) {
    const b = block as { type?: unknown; text?: unknown };
    if (b && b.type === 'text' && typeof b.text === 'string') {
      for (const line of b.text.split('\n'))
        lines.push({ text: line, image: false });
    } else if (b && b.type === 'image') {
      lines.push({ text: '[image]', image: true });
    }
  }
  return lines.length > MAX_OUTPUT_LINES
    ? lines.slice(-MAX_OUTPUT_LINES)
    : lines;
}

function formatDuration(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 1) return `${seconds.toFixed(1)}s`;
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.floor(seconds - minutes * 60);
  return `${minutes}m${String(rest).padStart(2, '0')}s`;
}

function stepRow(
  step: RowStep,
  width: number,
  theme: Theme,
  summaryColor: 'text' | 'dim' = 'text',
): string {
  const running = step.running === true;
  const marker = running ? '▸' : step.error ? '✗' : '✓';
  const markerStyled = running
    ? theme.fg('accent', marker)
    : step.error
      ? theme.fg('error', marker)
      : theme.fg('dim', marker);
  const duration =
    !running && step.durationMs !== undefined
      ? formatDuration(step.durationMs)
      : undefined;
  const prefixWidth = visibleWidth(`${marker} ${step.tool} `);
  let summaryText = '';
  if (width > prefixWidth) {
    const avail = duration
      ? width - prefixWidth - visibleWidth(duration) - 1
      : width - prefixWidth;
    summaryText = avail > 0 ? truncateToWidth(step.summary, avail, '...') : '';
  }
  const head = `${markerStyled} ${theme.fg('dim', step.tool)} ${theme.fg(summaryColor, summaryText)}`;
  if (!duration) return truncateToWidth(head, width, '');
  const pad = Math.max(
    0,
    width - prefixWidth - visibleWidth(summaryText) - visibleWidth(duration),
  );
  return truncateToWidth(
    `${head}${' '.repeat(pad)}${theme.fg('dim', duration)}`,
    width,
    '',
  );
}

function outputLine(line: OutLine, width: number, theme: Theme): string {
  const styled = line.image
    ? theme.fg('dim', line.text)
    : theme.fg('toolOutput', line.text);
  return truncateToWidth(styled, width, '');
}

function outputSlice(
  lines: OutLine[],
  width: number,
  rows: number,
  theme: Theme,
): string[] {
  if (rows <= 0) return [];
  if (rows === 1)
    return lines.length > 0
      ? [outputLine(lines[lines.length - 1], width, theme)]
      : [];
  if (lines.length > rows) {
    return [
      theme.fg('dim', `↑ ${lines.length - (rows - 1)} more lines`),
      ...lines.slice(-(rows - 1)).map((line) => outputLine(line, width, theme)),
    ];
  }
  return lines.map((line) => outputLine(line, width, theme));
}

function leftColumn(state: TurnState, width: number, theme: Theme): string[] {
  const ordered = [
    ...state.steps.filter((s) => !s.running),
    ...state.steps.filter((s) => s.running),
  ];
  const lines: string[] = [];
  let visible = ordered;
  if (ordered.length > CONTENT_ROWS) {
    lines.push(
      theme.fg('dim', `↑ ${ordered.length - (CONTENT_ROWS - 1)} older`),
    );
    visible = ordered.slice(-(CONTENT_ROWS - 1));
  }
  for (const step of visible) lines.push(stepRow(step, width, theme));
  return lines;
}

function rightPane(state: TurnState, width: number, theme: Theme): string[] {
  const running = state.steps.filter((s) => s.running);
  // oldest running step: stable across concurrent streams
  const target =
    running[0] ?? [...state.steps].reverse().find((s) => !s.running);
  return target ? outputSlice(target.lines, width, CONTENT_ROWS, theme) : [];
}

// one space of padding on each side inside the borders
const PAD = 1;

function wideRows(state: TurnState, width: number, theme: Theme): string[] {
  // 2 borders + 4 padding spaces + 1 divider column
  const interior = width - 7;
  const leftWidth = Math.floor(interior * 0.4);
  const rightWidth = interior - leftWidth;
  const left = leftColumn(state, leftWidth, theme);
  const right = rightPane(state, rightWidth, theme);
  const border = theme.fg('border', '│');
  const rows: string[] = [];
  for (let i = 0; i < CONTENT_ROWS; i++) {
    rows.push(
      border +
        ' ' +
        truncateToWidth(left[i] ?? '', leftWidth, '', true) +
        ` ${border} ` +
        truncateToWidth(right[i] ?? '', rightWidth, '', true) +
        ' ' +
        border,
    );
  }
  return rows;
}

function narrowLines(state: TurnState, width: number, theme: Theme): string[] {
  const completed = state.steps.filter((s) => !s.running);
  const running = state.steps.filter((s) => s.running);
  if (running.length === 0) {
    const lines: string[] = [];
    let visible = completed;
    if (completed.length > CONTENT_ROWS) {
      lines.push(
        theme.fg('dim', `↑ ${completed.length - (CONTENT_ROWS - 1)} older`),
      );
      visible = completed.slice(-(CONTENT_ROWS - 1));
    }
    for (const step of visible) lines.push(stepRow(step, width, theme));
    return lines;
  }
  const k = running.length;
  const maxCompleted = Math.max(0, CONTENT_ROWS - k * 3);
  const shown = Math.min(completed.length, maxCompleted);
  const hidden = completed.length - shown;
  const lines: string[] = [];
  if (hidden > 0) lines.push(theme.fg('dim', `↑ ${hidden} older`));
  for (const step of completed.slice(-shown))
    lines.push(stepRow(step, width, theme));
  const budget = CONTENT_ROWS - shown - (hidden > 0 ? 1 : 0);
  const share = Math.floor(budget / k);
  if (share <= 0) {
    for (const step of running.slice(0, budget))
      lines.push(stepRow(step, width, theme));
    return lines.slice(0, CONTENT_ROWS);
  }
  const extra = budget - share * k;
  running.forEach((step, i) => {
    lines.push(stepRow(step, width, theme));
    const outputRows = share + (i < extra ? 1 : 0) - 1;
    if (outputRows > 0)
      lines.push(...outputSlice(step.lines, width, outputRows, theme));
  });
  return lines.slice(0, CONTENT_ROWS);
}

function narrowRows(state: TurnState, width: number, theme: Theme): string[] {
  const interior = width - 2 * (1 + PAD);
  const border = theme.fg('border', '│');
  const lines = narrowLines(state, interior, theme);
  while (lines.length < CONTENT_ROWS) lines.push('');
  return lines.map(
    (line) =>
      border + ` ${truncateToWidth(line, interior, '', true)} ` + border,
  );
}

function topBorder(width: number, theme: Theme): string {
  const interior = width - 2;
  if (interior < 8) return theme.fg('border', `┌${'─'.repeat(interior)}┐`);
  return (
    theme.fg('border', '┌─') +
    theme.fg('dim', ' steps ') +
    theme.fg('border', `${'─'.repeat(interior - 8)}┐`)
  );
}

function bottomBorder(width: number, theme: Theme): string {
  return theme.fg('border', `└${'─'.repeat(width - 2)}┘`);
}

function renderPanel(state: TurnState, width: number, theme: Theme): string[] {
  if (width < 4 + 2 * PAD) return Array.from({ length: PANEL_ROWS }, () => '');
  const rows =
    width >= WIDE_MIN_WIDTH
      ? wideRows(state, width, theme)
      : narrowRows(state, width, theme);
  return [topBorder(width, theme), ...rows, bottomBorder(width, theme)];
}

export default function stepPanelExtension(pi: ExtensionAPI) {
  const empty = new EmptyComponent();
  let activeTui: TUI | undefined;
  let activeTheme: Theme | undefined;
  let turn: TurnState | undefined;
  let cardAppended = false;

  const resetTurn = () => {
    if (turn) turn.finalized = true;
    turn = undefined;
    cardAppended = false;
  };

  const refresh = () => {
    activeTui?.requestRender();
  };

  const ensureTurn = (): TurnState => {
    turn ??= { steps: [], finalized: false };
    return turn;
  };

  const appendCard = () => {
    if (!turn) return;
    cardAppended = true;
    turn.finalized = true;
    const last = turn.steps[turn.steps.length - 1];
    pi.appendEntry<StepCardData>('step-card', {
      steps: turn.steps.map((s) => ({
        tool: s.tool,
        summary: s.summary,
        error: s.error,
        durationMs: s.durationMs,
      })),
      lastOutput: last
        ? last.lines.slice(-MAX_CARD_OUTPUT_LINES).map((l) => l.text)
        : [],
    });
  };

  // zero-line tool rendering: renderShell "self" plus empty call and result
  // components makes ToolExecutionComponent.render() return [] (image results
  // still render; accepted)
  pi.registerToolRenderer((_toolName, _next) => ({
    renderShell: 'self',
    renderCall: () => empty,
    renderResult: () => empty,
  }));

  pi.registerEntryRenderer<StepCardData>(
    'step-card',
    (entry, { expanded }, theme) => {
      const data = entry.data;
      if (!data || !Array.isArray(data.steps)) return undefined;
      return new StepCardComponent(data, theme, expanded);
    },
  );

  // the live panel is a widget: fixed position above the editor, never
  // scrolled away by transcript growth. The factory runs once per session.
  pi.on('session_start', (_event, ctx) => {
    resetTurn();
    if (ctx.mode !== 'tui') return;
    ctx.ui.setWidget('step-panel', (tui, theme) => {
      activeTui = tui;
      activeTheme = theme;
      return new LivePanelWidget(
        () => turn,
        () => activeTheme!,
      );
    });
  });

  pi.on('agent_start', () => {
    resetTurn();
  });

  pi.on('tool_execution_start', (event) => {
    if (event.parentToolCallId) return; // nested calls roll up into their parent's step
    const state = ensureTurn();
    state.steps.push({
      id: event.toolCallId,
      tool: event.toolName,
      summary: clampSummary(summarize(event.toolName, event.args)),
      running: true,
      error: false,
      durationMs: undefined,
      lines: [],
    });
    refresh();
  });

  pi.on('tool_execution_update', (event) => {
    if (event.parentToolCallId) return;
    const step = turn?.steps.find((s) => s.id === event.toolCallId);
    if (!step) return;
    step.lines = contentLines(event.partialResult?.content);
    refresh();
  });

  pi.on('tool_execution_end', (event) => {
    if (event.parentToolCallId) return;
    const step = turn?.steps.find((s) => s.id === event.toolCallId);
    if (!step) return;
    step.running = false;
    step.error = event.isError;
    step.durationMs = event.durationMs;
    step.lines = contentLines(event.result?.content);
    refresh();
  });

  // extension message_end handlers run before pi persists the assistant
  // message entry, so a card appended here renders before the final response.
  // "error"/"length" endings are skipped: pi may retry and continue the run.
  pi.on('message_end', (event) => {
    if (cardAppended || !turn || turn.steps.length === 0) return;
    const message = event.message as {
      role?: string;
      stopReason?: string;
      content?: unknown;
    };
    if (message.role !== 'assistant') return;
    if (message.stopReason !== 'stop' && message.stopReason !== 'aborted')
      return;
    if (hasToolCalls(message.content)) return;
    appendCard();
  });

  pi.on('agent_settled', () => {
    if (!turn) return;
    for (const step of turn.steps) {
      if (step.running) {
        step.running = false;
        step.error = true; // blocked or aborted before a result arrived
      }
    }
    if (!cardAppended) appendCard();
    refresh();
  });
}
