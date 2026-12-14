// MultiWA Admin - centralized date/time formatting
// apps/admin/src/lib/datetime.ts
//
// Single source of truth for ALL time display in the admin. Dates follow the
// browser: its language and its time zone, so an Indonesian browser in Jakarta
// reads "Kemarin 17.31" and an English one "Yesterday 17:31". The clock is
// always 24-hour. Provides WhatsApp/Slack-style smart-relative labels for lists +
// plain absolute formats for tables, plus a full tooltip string so any
// abbreviated time can be hovered for the exact timestamp. Always render through
// these helpers — never call toLocale* inline.
//
// The formatters pass `undefined` as the locale (the browser's language) and no
// `timeZone` (the browser's time zone), except where a caller names the
// organization's zone: the clock its daily limits and automation hours follow.

type DateInput = Date | string | number | null | undefined;

const DAY_MS = 86_400_000;
const CLOCK = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } as const;

function toDate(input: DateInput): Date | null {
  if (input === null || input === undefined || input === '') return null;
  const d = input instanceof Date ? input : new Date(input);
  return Number.isNaN(d.getTime()) ? null : d;
}

// Calendar-day key (YYYY-MM-DD) in the browser's time zone, or in `timeZone` — for same-day / grouping comparisons.
function dayKey(d: Date, timeZone?: string): string {
  return new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone }).format(d);
}

/** Whether this browser knows `timeZone`, an IANA name such as "Asia/Jakarta". */
export function knowsTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat(undefined, { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** Days since 1970 on the calendar of `timeZone`, one this browser knows: the days an organization's profiles count. */
export function dayNumber(input: Date | number, timeZone: string): number {
  const [y, m, d] = dayKey(new Date(input), timeZone).split('-').map(Number);
  return Date.UTC(y, m - 1, d) / DAY_MS;
}

function yearKey(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', { year: 'numeric' }).format(d);
}

// "5 min. ago", "yesterday", "today" in the browser's language.
function relative(value: number, unit: Intl.RelativeTimeFormatUnit): string {
  return new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'short' }).format(value, unit);
}

function capitalize(s: string): string {
  return s.charAt(0).toLocaleUpperCase() + s.slice(1);
}

/** "17:31" ("17.31" in Indonesian) — time only, 24h. Chat bubbles. */
export function formatTime(input: DateInput): string {
  const d = toDate(input);
  if (!d) return '';
  return new Intl.DateTimeFormat(undefined, CLOCK).format(d);
}

/** "Jun 18, 2026" ("18 Jun 2026" in Indonesian) — date only. */
export function formatDate(input: DateInput): string {
  const d = toDate(input);
  if (!d) return '';
  return new Intl.DateTimeFormat(undefined, { day: '2-digit', month: 'short', year: 'numeric' }).format(d);
}

/** "Jun 18, 2026, 17:31" — absolute date+time, 24h. Tables, cards, scheduled. In `timeZone`, one this browser knows, when given. */
export function formatDateTime(input: DateInput, timeZone?: string): string {
  const d = toDate(input);
  if (!d) return '';
  return new Intl.DateTimeFormat(undefined, { day: '2-digit', month: 'short', year: 'numeric', ...CLOCK, timeZone }).format(d);
}

/** "Thursday, June 18, 2026 at 17:31 GMT+7" ("Kamis, 18 Juni 2026 pukul 17.31 WIB") — full, unambiguous. Tooltip (title attr). */
export function formatFull(input: DateInput): string {
  const d = toDate(input);
  if (!d) return '';
  return new Intl.DateTimeFormat(undefined, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    ...CLOCK,
    timeZoneName: 'short',
  }).format(d);
}

/**
 * Smart relative label for lists / Recent Sent / conversation previews:
 *  - <60s     → "Now"
 *  - <60m     → "5 min. ago"
 *  - today    → "17:31"
 *  - yesterday→ "Yesterday 17:31"
 *  - <7 days  → "Mon 14:20"
 *  - this year→ "Jun 12"
 *  - older    → "Jun 12, 2025"
 * (English shown; an Indonesian browser reads "Sekarang", "5 mnt lalu", "Kemarin 17.31", ...)
 * Pair with title={formatFull(input)} so the exact timestamp is one hover away.
 */
export function formatRelative(input: DateInput): string {
  const d = toDate(input);
  if (!d) return '';
  const now = new Date();
  const diffSec = Math.floor((now.getTime() - d.getTime()) / 1000);

  if (diffSec < 0) return formatTime(d); // clock skew / future → just the time
  if (diffSec < 60) return capitalize(relative(0, 'second'));
  if (diffSec < 3600) return relative(-Math.floor(diffSec / 60), 'minute');

  const todayKey = dayKey(now);
  const thatKey = dayKey(d);
  if (thatKey === todayKey) return formatTime(d);
  if (thatKey === dayKey(new Date(now.getTime() - DAY_MS))) return `${capitalize(relative(-1, 'day'))} ${formatTime(d)}`;

  if (diffSec < 7 * 86_400) return `${formatWeekdayShort(d)} ${formatTime(d)}`;

  return new Intl.DateTimeFormat(undefined, {
    day: 'numeric',
    month: 'short',
    ...(yearKey(d) === yearKey(now) ? {} : { year: 'numeric' }),
  }).format(d);
}

/** "Mon" ("Sen" in Indonesian) — short weekday. Chart axes / compact day labels. */
export function formatWeekdayShort(input: DateInput): string {
  const d = toDate(input);
  if (!d) return '';
  return new Intl.DateTimeFormat(undefined, { weekday: 'short' }).format(d);
}

/** Day-separator label for chat ("Today" / "Yesterday" / "Thursday, June 18, 2026"). */
export function formatDaySeparator(input: DateInput): string {
  const d = toDate(input);
  if (!d) return '';
  const now = new Date();
  const thatKey = dayKey(d);
  if (thatKey === dayKey(now)) return capitalize(relative(0, 'day'));
  if (thatKey === dayKey(new Date(now.getTime() - DAY_MS))) return capitalize(relative(-1, 'day'));
  return new Intl.DateTimeFormat(undefined, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(d);
}

/** Calendar-day key (YYYY-MM-DD) in the browser's time zone, for grouping a message list into day buckets. */
export function dayBucket(input: DateInput): string {
  const d = toDate(input);
  return d ? dayKey(d) : '';
}
