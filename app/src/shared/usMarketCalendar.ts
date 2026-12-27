/**
 * Full-day closures of the US equity market (NYSE/Nasdaq).
 * Early-close days remain trading days.
 */

const DAY_MS = 86_400_000;

// Announced unscheduled closures that cannot be derived from recurring holidays.
const SPECIAL_CLOSURES = new Set([
  "2001-09-11",
  "2001-09-12",
  "2001-09-13",
  "2001-09-14",
  "2004-06-11",
  "2007-01-02",
  "2012-10-29",
  "2012-10-30",
  "2018-12-05",
  "2025-01-09",
]);

const cache = new Map<number, Set<string>>();

function iso(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function nthWeekday(
  year: number,
  month: number,
  weekday: number,
  n: number,
): Date {
  const first = new Date(Date.UTC(year, month, 1));
  const offset = (weekday - first.getUTCDay() + 7) % 7;
  return new Date(Date.UTC(year, month, 1 + offset + (n - 1) * 7));
}

function goodFriday(year: number): Date {
  // Gregorian computus for Easter Sunday; Good Friday is two days earlier.
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(year, month - 1, day - 2));
}

function holidays(year: number): Set<string> {
  const cached = cache.get(year);
  if (cached) return cached;
  const out = new Set<string>();
  const fixed = (month: number, day: number): void => {
    const d = new Date(Date.UTC(year, month, day));
    const dow = d.getUTCDay();
    if (dow === 6) {
      // NYSE does not close on December 31 when January 1 falls on a Saturday.
      if (month === 0 && day === 1) return;
      d.setUTCDate(d.getUTCDate() - 1);
    } else if (dow === 0) {
      d.setUTCDate(d.getUTCDate() + 1);
    }
    out.add(iso(d));
  };
  fixed(0, 1);
  if (year >= 1998) out.add(iso(nthWeekday(year, 0, 1, 3)));
  out.add(iso(nthWeekday(year, 1, 1, 3)));
  out.add(iso(goodFriday(year)));
  const may31 = new Date(Date.UTC(year, 4, 31));
  may31.setUTCDate(31 - ((may31.getUTCDay() + 6) % 7));
  out.add(iso(may31));
  if (year >= 2022) fixed(5, 19);
  fixed(6, 4);
  out.add(iso(nthWeekday(year, 8, 1, 1)));
  out.add(iso(nthWeekday(year, 10, 4, 4)));
  fixed(11, 25);
  cache.set(year, out);
  return out;
}

/** Whether a calendar date (UTC-midnight Date) is a US equity trading day. */
export function isUsMarketTradingDay(day: Date): boolean {
  const dow = day.getUTCDay();
  if (dow === 0 || dow === 6) return false;
  const date = iso(day);
  return !SPECIAL_CLOSURES.has(date) &&
    !holidays(day.getUTCFullYear()).has(date);
}

export function previousUsMarketDayBefore(day: Date): Date {
  const d = new Date(day.getTime() - DAY_MS);
  while (!isUsMarketTradingDay(d)) d.setUTCDate(d.getUTCDate() - 1);
  return d;
}
