// MultiWA Gateway - an organization's day, in its time zone
// packages/engine-runtime/src/time-zone.ts
//
// Organization.timezone is an IANA name. Its local midnight, hour and weekday come from Intl, so a DST change or an
// offset such as +05:45 needs nothing more: no table of offsets, no dependency.

/** The zone of an organization that chose none, and of a profile outside any organization. */
export const DEFAULT_TIME_ZONE = 'Asia/Jakarta';

const DAY_MS = 24 * 60 * 60 * 1000;
const formatters = new Map<string, Intl.DateTimeFormat>();

/** The wall clock of `timeZone` at `at`, to the second, as the epoch ms of that date and time in UTC. */
function wallClock(at: number, timeZone: string): number {
  let f = formatters.get(timeZone);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
      });
    } catch {
      // The zone was checked when it was saved: one this Node no longer knows reads as the default, rather than stop a
      // send or a reset.
      return wallClock(at, DEFAULT_TIME_ZONE);
    }
    formatters.set(timeZone, f);
  }
  if (!Number.isFinite(at)) return NaN; // an invalid date: Intl would throw
  const p: Record<string, number> = {};
  for (const { type, value } of f.formatToParts(at)) p[type] = Number(value);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
}

/** At `at` in `timeZone`: the hour (0-23), the weekday (0 is Sunday), and the date as a day number (days since 1970-01-01). */
export function zonedTime(at: Date, timeZone: string): { hour: number; weekday: number; day: number } {
  const wall = new Date(wallClock(at.getTime(), timeZone));
  return { hour: wall.getUTCHours(), weekday: wall.getUTCDay(), day: Math.floor(wall.getTime() / DAY_MS) };
}

/** When the next day begins in `timeZone` after `from`: its next local midnight. */
export function nextLocalMidnight(from: Date, timeZone: string): Date {
  return dayStart(from, timeZone, 1);
}

/** When the day that `at` falls on began in `timeZone`. */
export function startOfLocalDay(at: Date, timeZone: string): Date {
  return dayStart(at, timeZone, 0);
}

/** The first instant of the local day `days` after the one `at` falls on. */
function dayStart(at: Date, timeZone: string, days: number): Date {
  const midnight = (Math.floor(wallClock(at.getTime(), timeZone) / DAY_MS) + days) * DAY_MS; // on the wall clock, read as UTC
  const offset = (t: number) => wallClock(t, timeZone) - Math.floor(t / 1000) * 1000;
  // The zone's offsets a day before and a day after: they differ only when a DST change falls near that midnight. The
  // first offset under which the wall clock reads midnight wins, so a midnight that comes twice counts once.
  const before = offset(midnight - DAY_MS);
  const after = offset(midnight + DAY_MS);
  for (const o of [before, after]) if (offset(midnight - o) === o) return new Date(midnight - o);
  // A DST change skipped the midnight (the clock went from 23:59 to 01:00): the day begins at the change. Every zone that
  // skips midnight changes at it, at the instant midnight would have been under the old offset.
  return new Date(midnight - before);
}

/** The select that reads, with a profile, its organization's time zone, for `timeZoneOf`. */
export const ORG_TIME_ZONE = { workspace: { select: { organization: { select: { timezone: true } } } } } as const;

/** The time zone of a profile read with ORG_TIME_ZONE: its organization's, or the default outside any. */
export function timeZoneOf(profile: { workspace?: { organization?: { timezone?: string | null } | null } | null } | null | undefined): string {
  return profile?.workspace?.organization?.timezone || DEFAULT_TIME_ZONE;
}
