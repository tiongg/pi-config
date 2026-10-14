/**
 * Shared clock formatting and schedule-time parsing.
 *
 * Pure helpers with no pi imports so extensions (/continue, /schedule) and
 * tests share one interpretation of wall-clock times and countdowns:
 * - formatClock renders a local "HH:MM" time.
 * - formatRemaining renders a ceil-based countdown ("45m", "2h05m").
 * - parseWhen turns scheduling arguments into a fire time plus prompt.
 */

export function formatClock(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function formatRemaining(fireAt: number, zeroLabel = "now"): string {
  const minutes = Math.ceil((fireAt - Date.now()) / 60_000);
  if (minutes <= 0) return zeroLabel;
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

export type ParsedWhen = { fireAt: number; prompt: string }

const UNIT_MS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};
/** Longest "in" duration accepted; also under setTimeout's 32-bit cap. */
const MAX_DURATION_MS = 24 * UNIT_MS.d;

const TIME_GRAMMAR =
  "time must be HH:MM, 24-hour with two digits (e.g. at 14:30)";
const USAGE_GRAMMAR =
  "expected: in <duration> <prompt> (e.g. in 45m, in 2h30m) or at HH:MM [tomorrow] <prompt>";

/** Parse one contiguous duration token ("45m", "2h30m", "1d12h") to ms. */
function parseDuration(token: string): number | { error: string } {
  if (!/^(?:\d+[smhd])+$/.test(token)) {
    if (token === "") return { error: `missing duration - ${USAGE_GRAMMAR}` };
    if (/^\d+$/.test(token))
      return { error: `"${token}" is missing a time unit (s, m, h, or d)` };
    if (/\d$/.test(token))
      return { error: `"${token}" ends in digits without a unit` };
    return { error: `"${token}" is not a duration (units: s, m, h, d)` };
  }
  let total = 0;
  for (const [, digits, unit] of token.matchAll(/(\d+)([smhd])/g)) {
    total += Number(digits) * UNIT_MS[unit];
  }
  return total;
}

function parseIn(rest: string, now: number): ParsedWhen | { error: string } {
  const token = rest.match(/^\S+/)?.[0] ?? "";
  const duration = parseDuration(token);
  if (typeof duration !== "number") return duration;
  if (duration === 0) return { error: "duration is zero" };
  if (duration > MAX_DURATION_MS)
    return { error: "duration must be at most 24 days" };
  const prompt = rest.slice(token.length).trim();
  if (!prompt) return { error: "prompt required" };
  return { fireAt: now + duration, prompt };
}

function parseAt(rest: string, now: number): ParsedWhen | { error: string } {
  const match = rest.match(/^(\d{2}):(\d{2})(?:\s+([\s\S]*))?$/);
  if (!match) return { error: TIME_GRAMMAR };
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return { error: TIME_GRAMMAR };
  let tail = match[3] ?? "";
  const tomorrow = tail.match(/^tomorrow(?:\s+|$)/);
  if (tomorrow) tail = tail.slice(tomorrow[0].length);
  const prompt = tail.trim();
  if (!prompt) return { error: "prompt required" };
  const today = new Date(now);
  const atTime = (daysAhead: number) =>
    new Date(
      today.getFullYear(),
      today.getMonth(),
      today.getDate() + daysAhead,
      hours,
      minutes,
    ).getTime();
  const daysAhead = tomorrow ? 1 : 0;
  let fireAt = atTime(daysAhead);
  if (daysAhead === 0 && fireAt <= now) fireAt = atTime(1);
  return { fireAt, prompt };
}

/**
 * Parse scheduling arguments against the strict grammar:
 *   in <duration> <prompt>          (45m, 2h30m, 1d12h; at most 24 days)
 *   at HH:MM <prompt>               (today, or tomorrow once already passed)
 *   at HH:MM tomorrow <prompt>      ("tomorrow" is only legal right there)
 * Leading/trailing whitespace is tolerated; an empty prompt is an error.
 */
export function parseWhen(
  args: string,
  now: number,
): ParsedWhen | { error: string } {
  const text = args.trim();
  const head = text.match(/^\S+/)?.[0] ?? "";
  if (head === "in") return parseIn(text.slice(head.length).trim(), now);
  if (head === "at") return parseAt(text.slice(head.length).trim(), now);
  if (head === "tomorrow")
    return {
      error: "tomorrow is only valid right after a time - at HH:MM tomorrow <prompt>",
    };
  return { error: USAGE_GRAMMAR };
}
