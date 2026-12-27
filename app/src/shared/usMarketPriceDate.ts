import { get } from "./db.ts";
import type { Env } from "./types.ts";
import {
  isUsMarketTradingDay,
  previousUsMarketDayBefore,
} from "./usMarketCalendar.ts";

/**
 * Resolve the newest stored price date that belongs to a US equity session.
 * Bars on weekends and US market holidays stay stored for their own tickers,
 * but cannot advance corpus freshness. The common case needs no extra query.
 */
export async function resolveUsMarketPriceDate(
  db: Env["DB"],
  latest: string | null | undefined,
): Promise<string | null> {
  if (!latest || latest.length < 10) return null;
  let d = latest.slice(0, 10);
  while (true) {
    const day = new Date(d + "T00:00:00Z");
    if (Number.isNaN(day.getTime()) || isUsMarketTradingDay(day)) return d;
    const previous = previousUsMarketDayBefore(day);
    const upper = new Date(previous.getTime() + 86_400_000).toISOString().slice(
      0,
      10,
    );
    // Include earlier cached bars of tickers whose newest bar is itself on a
    // non-session day. Both lookups use indexes.
    const row = await get<{ d: string | null }>(
      db,
      `SELECT MAX(d) AS d FROM (
         SELECT MAX(latest_price_date) AS d
           FROM securities_ref
          WHERE latest_price_date < ?
         UNION ALL
         SELECT MAX((
           SELECT pe.date FROM price_eod pe
            WHERE pe.ticker = sr.ticker AND pe.date < ?
            ORDER BY pe.date DESC
            LIMIT 1
         )) AS d
           FROM securities_ref sr
          WHERE sr.latest_price_date >= ?
       )`,
      [upper, upper, upper],
    );
    const next = row?.d && row.d.length >= 10 ? row.d.slice(0, 10) : null;
    if (!next || next >= d) return null;
    d = next;
  }
}
