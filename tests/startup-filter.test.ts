import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  filterHeaderLines,
  filterSkillConflictLines,
  findStartupTargets,
  patchComponentRender,
  stripAnsi,
  type Renderable,
} from '../extensions/lib/startup-filter.ts';
import { default as startupFilter } from '../extensions/startup-filter/index.ts';
import { createPiStub } from './helpers.ts';

const DIM = (text: string) => `\x1b[39m\x1b[2m${text}\x1b[22;39m`;
const LOGO_TOP = (text: string) => `\x1b[38;5;174m${text}\x1b[0m`;
const LOGO_BOTTOM = (a: string, b: string) =>
  `\x1b[38;5;67m${a}\x1b[0m \x1b[38;5;179m${b}\x1b[0m`;
const WARNING = (text: string) => `\x1b[33m${text}\x1b[0m`;
const LINK = (text: string, url: string) =>
  `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\`;

// Real header shape: row 1 = logo top + dim version, row 2 = logo bottom +
// the first dim-styled hint fragment, further rows wrap the remaining hints.
const HEADER_LINES = [
  ` ${LOGO_TOP('▀▀▀█')}  ${DIM('v1.1.0')}`,
  ` ${LOGO_BOTTOM('█▀', '█')} ${DIM('escape')}${DIM(' interrupt')}${DIM(' · ')}${DIM('ctrl+c/ctrl+d')}`,
  `  ${DIM('clear/exit')}${DIM(' · ')}${DIM('/')}${DIM(' commands')}${DIM(' · ')}${DIM('!')}${DIM(' bash')}${DIM(' · ')}${DIM('ctrl+o')}${DIM(' more')}`,
  ` ${DIM('Press ctrl+o to show full startup help.')}`,
  '',
  ` ${DIM('Pi can explain its own features and look up its docs. Ask it how to use or extend Pi.')}`,
];

describe('stripAnsi', () => {
  it('removes CSI and OSC sequences', () => {
    assert.equal(stripAnsi(DIM('hello')), 'hello');
    assert.equal(stripAnsi(LINK('docs', 'https://pi.dev')), 'docs');
    assert.equal(
      stripAnsi(` ${WARNING('[Skill conflicts]')} `),
      ' [Skill conflicts] ',
    );
    assert.equal(stripAnsi('plain'), 'plain');
  });
});

describe('filterHeaderLines', () => {
  it('keeps the logo block and drops hints, ctrl+o hint, and onboarding', () => {
    const filtered = filterHeaderLines(HEADER_LINES);
    assert.equal(filtered.length, 2);
    assert.equal(filtered[0], HEADER_LINES[0]);
    assert.equal(filtered[1], ` ${LOGO_BOTTOM('█▀', '█')}`);
    const text = filtered.map((line) => stripAnsi(line).trim()).join(' ');
    assert.ok(!text.includes('interrupt'));
    assert.ok(!text.includes('ctrl+o'));
    assert.ok(!text.includes('Pi can explain'));
  });

  it('handles the expanded header layout the same way', () => {
    const expanded = [
      HEADER_LINES[0],
      ` ${LOGO_BOTTOM('█▀', '█')} ${DIM('escape')}${DIM(' to interrupt')}`,
      `   ${DIM('ctrl+c/ctrl+d twice')}${DIM(' to exit')}`,
      `   ${DIM('/')}${DIM(' for commands')}`,
      '',
      ` ${DIM('Pi can explain its own features and look up its docs. Ask it how to use or extend Pi.')}`,
    ];
    assert.deepEqual(filterHeaderLines(expanded), [
      expanded[0],
      ` ${LOGO_BOTTOM('█▀', '█')}`,
    ]);
  });

  it('collapses a hint-only second line (wordmark fallback without logo art)', () => {
    const lines = [
      ` Pi ${DIM('v1.1.0')}`,
      ` ${DIM('escape')}${DIM(' interrupt')}${DIM(' · ')}${DIM('!')}${DIM(' bash')}`,
    ];
    assert.deepEqual(filterHeaderLines(lines), [lines[0]]);
  });

  it('keeps an unstyled second line when no dim styling marks the hints', () => {
    const lines = [' ▀▀█  v1.1.0', ' █▀ █ escape interrupt'];
    assert.deepEqual(filterHeaderLines(lines), lines);
  });

  it('passes empty input through', () => {
    assert.deepEqual(filterHeaderLines([]), []);
  });

  it('is idempotent', () => {
    const once = filterHeaderLines(HEADER_LINES);
    assert.deepEqual(filterHeaderLines(once), once);
  });
});

describe('filterSkillConflictLines', () => {
  it('removes the block, its details, and the trailing spacer', () => {
    const lines = [
      DIM('[Skills]'),
      WARNING('code-review, grilling'),
      '',
      WARNING('[Skill conflicts]'),
      WARNING('  name "pi-docs" collision'),
      WARNING('    winner: ~/.pi/agent/skills/pi-docs/SKILL.md'),
      WARNING('    loser: ~/project/.pi/skills/pi-docs/SKILL.md'),
      '',
    ];
    assert.deepEqual(filterSkillConflictLines(lines), lines.slice(0, 3));
  });

  it('stops at the next diagnostics heading', () => {
    const lines = [
      WARNING('[Skill conflicts]'),
      WARNING('  name "pi-docs" collision'),
      '',
      WARNING('[Prompt conflicts]'),
      WARNING('  name "review" collision'),
    ];
    assert.deepEqual(filterSkillConflictLines(lines), lines.slice(3));
  });

  it('keeps output untouched when there is no block', () => {
    const lines = [DIM('[Skills]'), DIM('code-review'), ''];
    assert.deepEqual(filterSkillConflictLines(lines), lines);
  });

  it('is idempotent', () => {
    const lines = [
      WARNING('[Skill conflicts]'),
      WARNING('  name "x" collision'),
      '',
    ];
    assert.deepEqual(
      filterSkillConflictLines(filterSkillConflictLines(lines)),
      [],
    );
  });
});

function container(...children: Renderable[]): Renderable {
  return {
    render: (width: number) => children.flatMap((child) => child.render(width)),
    children,
  };
}

function text(lines: string[]): Renderable {
  return { render: () => lines, children: [] };
}

function buildTui(withHeader: boolean): Renderable {
  const header = withHeader ? text(HEADER_LINES) : text(['']);
  const headerContainer = container(text([' ']), header, text([' ']));
  const resources = container(
    text([WARNING('[Skill conflicts]')]),
    text([WARNING('  name "pi-docs" collision')]),
  );
  const chat = container(text(['user message']));
  const document = container(headerContainer, resources, chat);
  return {
    render: (width: number) => document.render(width),
    children: [document],
  };
}

describe('findStartupTargets', () => {
  it('finds the header and the resources container after it', () => {
    const tui = buildTui(true);
    const targets = findStartupTargets(tui);
    assert.equal(targets.header, tui.children![0].children![0].children![1]);
    assert.equal(targets.loadedResources, tui.children![0].children![1]);
  });

  it('falls back to the structural position without a header', () => {
    const tui = buildTui(false);
    const targets = findStartupTargets(tui);
    assert.equal(targets.header, undefined);
    assert.equal(targets.loadedResources, tui.children![0].children![1]);
  });

  it('returns nothing for an unfamiliar tree', () => {
    const targets = findStartupTargets(text(['plain']));
    assert.equal(targets.header, undefined);
    assert.equal(targets.loadedResources, undefined);
  });
});

describe('patchComponentRender', () => {
  it('wraps render and filters output', () => {
    const component = text(HEADER_LINES);
    assert.equal(patchComponentRender(component, 'm', filterHeaderLines), true);
    assert.equal(component.render(80).length, 2);
    assert.equal(component.render(40).length, 2);
  });

  it('skips an already-patched component with the same marker', () => {
    const component = text(['a', 'b']);
    assert.equal(
      patchComponentRender(component, 'm', (lines) => lines.slice(0, 1)),
      true,
    );
    assert.equal(
      patchComponentRender(component, 'm', (lines) => lines.slice(0, 1)),
      false,
    );
    assert.deepEqual(component.render(80), ['a']);
  });
});

describe('startup-filter extension', () => {
  it('patches the header and loaded-resources render on session_start in tui mode', async () => {
    const { pi, dispatch } = createPiStub();
    startupFilter(pi);
    const tui = buildTui(true);
    const ctx = {
      mode: 'tui',
      ui: {
        setWidget: (_key: string, content: unknown) => {
          if (typeof content === 'function')
            (content as (tui: Renderable) => unknown)(tui);
        },
      },
    };
    await dispatch(
      'session_start',
      { type: 'session_start', reason: 'startup' },
      ctx,
    );

    const header = tui.children![0].children![0].children![1];
    const rendered = header.render(120).map((line) => stripAnsi(line).trim());
    assert.deepEqual(rendered, ['▀▀▀█  v1.1.0', '█▀ █']);
    const resources = tui.children![0].children![1];
    assert.deepEqual(resources.render(120).map(stripAnsi), []);
  });

  it('does nothing outside tui mode', async () => {
    const { pi, dispatch } = createPiStub();
    startupFilter(pi);
    const tui = buildTui(true);
    const calls: string[] = [];
    const ctx = {
      mode: 'rpc',
      ui: {
        setWidget: () => {
          calls.push('setWidget');
        },
      },
    };
    await dispatch(
      'session_start',
      { type: 'session_start', reason: 'startup' },
      ctx,
    );
    assert.deepEqual(calls, []);
    const header = tui.children![0].children![0].children![1];
    assert.ok(
      header
        .render(120)
        .some((line) => stripAnsi(line).includes('Pi can explain')),
    );
  });
});
