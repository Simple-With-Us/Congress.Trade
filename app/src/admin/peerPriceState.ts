/**
 * Operator read and reset for the peer-price negative cache (GB-PUBLISHER,
 * 2026-12-10 terminal-label incident).
 *
 * - GET  /api/admin/securities/price-state lists securities_ref rows by stage
 *   (default 5, "no longer trading"), optionally one `since` date or explicit
 *   tickers, so an operator can check labels against a public quote.
 * - POST /api/admin/securities/reset-terminal puts named tickers that are
 *   currently terminal back to stage 0 so the next refresh asks Socratic.Trade
 *   again.  It never touches a ticker that is not terminal and never calls ST
 *   itself.
 */
import { all, run } from '../shared/db.ts';
import { PRICE_UNAVAILABLE_NOT_COVERED, PRICE_UNAVAILABLE_TERMINAL, parseTerminalReason } from '../prices/service.ts';
import { z } from 'zod';
import type { Env } from '../shared/types.ts';

export const PRICE_STATE_MAX_ROWS = 1000;
export const RESET_TERMINAL_MAX_TICKERS = 500;

export interface PeerPriceStateRow {
  ticker: string;
  stage: number;
  reason: string | null;
  terminalSince: string | null;
  lastTrade: string | null;
  latestPriceDate: string | null;
  priceCheckedAt: string | null;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TICKER_RE = /^[A-Z0-9._^-]{1,16}$/;

export const PriceStateQuerySchema = z.object({
  stage: z.coerce.number().int().min(0).max(5).default(PRICE_UNAVAILABLE_TERMINAL),
  since: z.string().regex(DATE_RE).optional(),
  tickers: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(PRICE_STATE_MAX_ROWS).default(PRICE_STATE_MAX_ROWS),
});

export async function listPeerPriceState(
  env: Pick<Env, 'DB'>,
  q: z.infer<typeof PriceStateQuerySchema>,
): Promise<PeerPriceStateRow[]> {
  const where: string[] = ['COALESCE(sr.price_unavailable, 0) = ?'];
  const params: Array<string | number> = [q.stage];
  if (q.since) {
    where.push('sr.price_unavailable_reason LIKE ?');
    params.push(`terminal since ${q.since}:%`);
  }
  const tickers = (q.tickers ?? '')
    .split(',')
    .map((t) => t.trim().toUpperCase())
    .filter((t) => TICKER_RE.test(t))
    .slice(0, PRICE_STATE_MAX_ROWS);
  if (tickers.length) {
    where.push(`sr.ticker IN (${tickers.map(() => '?').join(',')})`);
    params.push(...tickers);
  }
  const rows = await all<{
    ticker: string;
    price_unavailable: number | null;
    price_unavailable_reason: string | null;
    latest_price_date: string | null;
    price_checked_at: string | null;
  }>(
    env.DB,
    `SELECT sr.ticker, sr.price_unavailable, sr.price_unavailable_reason, sr.latest_price_date, sr.price_checked_at
       FROM securities_ref sr
      WHERE ${where.join(' AND ')}
      ORDER BY sr.ticker ASC
      LIMIT ${q.limit}`,
    params,
  );
  return rows.map((r) => {
    const terminal = parseTerminalReason(r.price_unavailable_reason);
    return {
      ticker: r.ticker,
      stage: Number(r.price_unavailable ?? 0),
      reason: r.price_unavailable_reason,
      terminalSince: terminal?.since ?? null,
      lastTrade: terminal?.lastTrade ?? null,
      latestPriceDate: r.latest_price_date,
      priceCheckedAt: r.price_checked_at,
    };
  });
}

export const ResetTerminalBodySchema = z
  .object({
    tickers: z.array(z.string().trim().toUpperCase().regex(TICKER_RE)).min(1).max(RESET_TERMINAL_MAX_TICKERS),
  })
  .strict();

/**
 * Terminal -> stage 0 for the named tickers.  price_checked_at is cleared and
 * latest_price_date kept, so the pending SQL (latest_price_date behind the
 * session) selects them for the next refresh.  Returns how many rows changed.
 */
export async function resetTerminalPeerPrices(
  env: Pick<Env, 'DB'>,
  tickers: string[],
): Promise<{ requested: number; reset: number }> {
  const unique = [...new Set(tickers)];
  let reset = 0;
  for (let i = 0; i < unique.length; i += 100) {
    const slice = unique.slice(i, i + 100);
    const res = await run(
      env.DB,
      `UPDATE securities_ref
          SET price_unavailable = 0,
              price_unavailable_reason = NULL,
              price_checked_at = NULL
        WHERE price_unavailable = ${PRICE_UNAVAILABLE_TERMINAL}
          AND ticker IN (${slice.map(() => '?').join(',')})`,
      slice,
    );
    reset += Number(res?.meta?.changes ?? 0);
  }
  return { requested: unique.length, reset };
}

/**
 * Stage-4 (not covered) -> stage 0 for the named tickers, so wrongly swept
 * tickers re-enter the pending set on the next refresh.
 */
export async function resetNotCoveredPeerPrices(
  env: Pick<Env, 'DB'>,
  tickers: string[],
): Promise<{ requested: number; reset: number }> {
  const unique = [...new Set(tickers)];
  let reset = 0;
  for (let i = 0; i < unique.length; i += 100) {
    const slice = unique.slice(i, i + 100);
    const res = await run(
      env.DB,
      `UPDATE securities_ref
          SET price_unavailable = 0,
              price_unavailable_reason = NULL,
              price_checked_at = NULL
        WHERE price_unavailable = ${PRICE_UNAVAILABLE_NOT_COVERED}
          AND ticker IN (${slice.map(() => '?').join(',')})`,
      slice,
    );
    reset += Number(res?.meta?.changes ?? 0);
  }
  return { requested: unique.length, reset };
}
