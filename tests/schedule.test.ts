import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  formatClock,
  formatRemaining,
  parseWhen,
  type ParsedWhen,
} from '../extensions/lib/time-utils.ts';

// A fixed "now" built in local time so at-time math is timezone-stable:
// June 15 2026, 10:00 local, on the zeroth millisecond.
const NOW = new Date(2026, 5, 15, 10, 0, 0, 0).getTime();

function expectOk(result: ParsedWhen | { error: string }): ParsedWhen {
  if ('error' in result)
    throw new Error(`expected success, got: ${result.error}`);
  return result;
}

function expectError(result: ParsedWhen | { error: string }): string {
  if (!('error' in result)) throw new Error('expected an error');
  return result.error;
}

describe('parseWhen - in <duration>', () => {
  it('parses a single unit', () => {
    const r = expectOk(parseWhen('in 45m check the build', NOW));
    assert.equal(r.fireAt, NOW + 45 * 60_000);
    assert.equal(r.prompt, 'check the build');
  });

  it('parses seconds', () => {
    const r = expectOk(parseWhen('in 30s go', NOW));
    assert.equal(r.fireAt, NOW + 30_000);
    assert.equal(r.prompt, 'go');
  });

  it('combines units contiguously', () => {
    assert.equal(
      expectOk(parseWhen('in 2h30m x', NOW)).fireAt,
      NOW + 2 * 3_600_000 + 30 * 60_000,
    );
    assert.equal(
      expectOk(parseWhen('in 1d12h x', NOW)).fireAt,
      NOW + 36 * 3_600_000,
    );
    assert.equal(expectOk(parseWhen('in 1m30s x', NOW)).fireAt, NOW + 90_000);
  });

  it('accepts exactly 24 days and rejects more', () => {
    assert.equal(
      expectOk(parseWhen('in 24d x', NOW)).fireAt,
      NOW + 24 * 86_400_000,
    );
    assert.match(expectError(parseWhen('in 25d x', NOW)), /24 days/);
  });

  it('rejects a zero duration', () => {
    assert.match(expectError(parseWhen('in 0m x', NOW)), /zero/);
  });

  it('rejects an unknown unit', () => {
    assert.match(expectError(parseWhen('in 45x y', NOW)), /duration|unit/);
  });

  it('rejects digits without a unit', () => {
    assert.match(expectError(parseWhen('in 45 y', NOW)), /unit/);
    assert.match(expectError(parseWhen('in 1h30 y', NOW)), /digits/);
  });

  it('requires a prompt', () => {
    assert.match(expectError(parseWhen('in 45m', NOW)), /prompt required/);
    assert.match(expectError(parseWhen('in 45m   ', NOW)), /prompt required/);
  });
});

describe('parseWhen - at HH:MM', () => {
  it('fires later today', () => {
    const r = expectOk(parseWhen('at 14:30 deploy', NOW));
    assert.equal(r.fireAt, new Date(2026, 5, 15, 14, 30).getTime());
    assert.equal(r.prompt, 'deploy');
  });

  it('rolls an already-passed time to tomorrow', () => {
    const r = expectOk(parseWhen('at 09:05 standup', NOW));
    assert.equal(r.fireAt, new Date(2026, 5, 16, 9, 5).getTime());
    assert.equal(r.prompt, 'standup');
  });

  it('accepts an explicit tomorrow', () => {
    const r = expectOk(parseWhen('at 14:30 tomorrow review', NOW));
    assert.equal(r.fireAt, new Date(2026, 5, 16, 14, 30).getTime());
    assert.equal(r.prompt, 'review');
  });

  it('accepts late-evening times today', () => {
    const r = expectOk(parseWhen('at 23:59 wrap up', NOW));
    assert.equal(r.fireAt, new Date(2026, 5, 15, 23, 59).getTime());
  });

  it('rejects non-two-digit or out-of-range times', () => {
    assert.match(expectError(parseWhen('at 9:30 x', NOW)), /HH:MM/);
    assert.match(expectError(parseWhen('at 25:00 x', NOW)), /HH:MM/);
    assert.match(expectError(parseWhen('at 14:5 x', NOW)), /HH:MM/);
  });

  it('rejects tomorrow without an at-time', () => {
    assert.match(
      expectError(parseWhen('tomorrow check stuff', NOW)),
      /tomorrow/,
    );
  });

  it('requires a prompt', () => {
    assert.match(expectError(parseWhen('at 14:30', NOW)), /prompt required/);
    assert.match(
      expectError(parseWhen('at 14:30 tomorrow', NOW)),
      /prompt required/,
    );
  });
});

describe('parseWhen - prompt fidelity and whitespace', () => {
  it('preserves multi-word and multiline prompts exactly', () => {
    const r = expectOk(parseWhen('in 5m fix the build\nthen run tests', NOW));
    assert.equal(r.prompt, 'fix the build\nthen run tests');
  });

  it('preserves inner spacing and trims only the edges', () => {
    const r = expectOk(parseWhen('  in 5m  hello   wide   world  ', NOW));
    assert.equal(r.prompt, 'hello   wide   world');
  });

  it('keeps multiline prompts after an at-time', () => {
    const r = expectOk(parseWhen('at 22:00 line one\nline two', NOW));
    assert.equal(r.prompt, 'line one\nline two');
  });
});

describe('formatClock', () => {
  it('renders local HH:MM with zero padding', () => {
    assert.equal(formatClock(new Date(2026, 5, 15, 9, 5).getTime()), '09:05');
    assert.equal(formatClock(new Date(2026, 5, 15, 23, 59).getTime()), '23:59');
    assert.equal(formatClock(new Date(2026, 5, 15, 0, 0).getTime()), '00:00');
  });
});

describe('formatRemaining', () => {
  it('returns the zero label for a time already passed', () => {
    assert.equal(formatRemaining(Date.now() - 5_000), 'now');
    assert.equal(formatRemaining(Date.now() - 5_000, 'resetting'), 'resetting');
  });

  it('formats sub-hour remainders ceil-based', () => {
    assert.equal(formatRemaining(Date.now() + 30_000), '1m');
    assert.equal(formatRemaining(Date.now() + 90_000), '2m');
  });

  it('formats hours with zero-padded minutes', () => {
    assert.equal(formatRemaining(Date.now() + 125 * 60_000), '2h05m');
    assert.equal(formatRemaining(Date.now() + 60 * 60_000), '1h00m');
  });
});
