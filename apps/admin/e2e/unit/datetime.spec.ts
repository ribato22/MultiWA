// The organization's days (src/lib/datetime.ts), which the profile page counts a warm-up in, as the API's send gate does.
import { test, expect } from '@playwright/test';
import { dayNumber, knowsTimeZone } from '@/lib/datetime';

test("a day turns over at the midnight of the zone named, not the browser's", () => {
  const day = (iso: string, timeZone: string) => dayNumber(new Date(iso), timeZone);
  const utcDay = (date: string) => Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10))) / 86_400_000;
  expect(day('2026-12-14T04:59:00Z', 'America/New_York')).toBe(utcDay('2026-12-13'));
  expect(day('2026-12-14T05:00:00Z', 'America/New_York')).toBe(utcDay('2026-12-14'));
  expect(day('2026-12-13T16:59:00Z', 'Asia/Jakarta')).toBe(utcDay('2026-12-13'));
  expect(day('2026-12-13T17:00:00Z', 'Asia/Jakarta')).toBe(utcDay('2026-12-14'));
  expect(day('2026-12-13T10:45:00Z', 'Pacific/Chatham')).toBe(utcDay('2026-12-14')); // UTC+13:45 in its summer
});

test('knows the zones its Intl knows, and no other', () => {
  for (const zone of ['Asia/Jakarta', 'Asia/Kathmandu', 'UTC']) expect(knowsTimeZone(zone)).toBe(true);
  for (const zone of ['Mars/Olympus_Mons', 'Etc/Unknown', '']) expect(knowsTimeZone(zone)).toBe(false);
});
