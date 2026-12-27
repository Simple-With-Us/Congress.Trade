/**
 * Shared predicate for "this ticker still needs a peer EOD price" — used by the
 * st_peer_prices stall detector and kept aligned with selectTickersNeedingPrices.
 */

import type { Env } from '../shared/types.ts';
import { get } from '../shared/db.ts';
import { resolveUsMarketPriceDate } from '../shared/usMarketPriceDate.ts';
import { excludeCompetitorFixtureTransactionSql } from '../shared/competitorFixtures.ts';
import {
  lastTradingDay,
  priceNegativeCacheActiveExclusionSql,
  priceNotCoveredExclusionSql,
  priceUnavailableCutoffIso,
  priceUnavailableFirstRecheckCutoffIso,
} from './service.ts';
import { isCurrentPriceFresh } from './staleness.ts';

/** Do not page on a tiny tail when the indexed corpus bar is already current. */
export const ST_PEER_PRICE_TAIL_STALL_MAX_PENDING = 5;

export interface StPeerPricePendingParams {
  freshThrough: string;
  firstUnavailableCutoff: string;
  unavailableCutoff: string;
}

export function stPeerPricePendingBindParams(now = new Date()): StPeerPricePendingParams {
  return {
    freshThrough: lastTradingDay(now),
    firstUnavailableCutoff: priceUnavailableFirstRecheckCutoffIso(now),
    unavailableCutoff: priceUnavailableCutoffIso(now),
  };
}

/** One subquery's bind order: freshThrough, firstUnavailableCutoff, unavailableCutoff. */
export function stPeerPricePendingBindsOnce(params: StPeerPricePendingParams): [
  string,
  string,
  string,
] {
  return [params.freshThrough, params.firstUnavailableCutoff, params.unavailableCutoff];
}

/** Repeat bind triplets for SQL that interpolates `stPeerPricePendingFromSql()` N times. */
export function stPeerPricePendingBindsForSubqueries(
  params: StPeerPricePendingParams,
  subqueryCount: number,
): string[] {
  const once = stPeerPricePendingBindsOnce(params);
  const out: string[] = [];
  for (let i = 0; i < subqueryCount; i++) out.push(...once);
  return out;
}

/**
 * SQL fragment: `FROM transactions t … WHERE …` with three `?` bind slots in order:
 * freshThrough, firstUnavailableCutoff, unavailableCutoff (third reused in CASE).
 */
export function stPeerPricePendingFromSql(): string {
  return `
  FROM transactions t
  LEFT JOIN securities_ref sr ON sr.ticker = t.ticker
 WHERE t.ticker IS NOT NULL AND TRIM(t.ticker) != ''
   AND t.tx_date IS NOT NULL AND t.tx_date >= '1990-01-01'
   AND t.deprecated_at IS NULL
   AND ${excludeCompetitorFixtureTransactionSql('t')}
   AND (
     sr.latest_price_date IS NULL
     OR sr.latest_price_date < ?
     OR NOT EXISTS (SELECT 1 FROM price_eod pe WHERE pe.ticker = t.ticker)
   )
   AND ${priceNegativeCacheActiveExclusionSql('sr')}
   AND ${priceNotCoveredExclusionSql('sr')}`;
}

/** Pending rows that have never received an EOD bar (CT-2408 tail class only). */
export function stPeerPriceNeverPricedPendingFromSql(): string {
  return `${stPeerPricePendingFromSql()}
   AND sr.latest_price_date IS NULL`;
}

/**
 * Pending rows that may drive the `st_peer_prices` stall ALERT.  The pending
 * predicate above re-admits a ticker once its negative-cache TTL lapses (the
 * re-check cadence in service.ts), but a ticker carrying ANY
 * `price_unavailable` stage has already been classified by the peer-price
 * exclusion mechanism — ST returned no EOD history for it, its listing went
 * stale, or it was swept to not-covered / terminal.  Per Jay's Oct 26–27,
 * 2026 ruling, those persistently pending tickers (OTC and other names ST
 * legitimately cannot price) are excluded from peer pricing and must not be
 * flagged as errors, so they never count toward, or get named in, the stall
 * capture.  Alerting only — pricing selection keeps the TTL re-check cadence.
 */
export function stPeerPriceAlertablePendingFromSql(): string {
  return `${stPeerPricePendingFromSql()}
   AND COALESCE(sr.price_unavailable, 0) = 0`;
}

export async function readCorpusLatestPriceDate(env: Env): Promise<string | null> {
  try {
    const row = await get<{ d: string | null }>(
      env.DB,
      'SELECT MAX(latest_price_date) AS d FROM securities_ref',
    );
    return await resolveUsMarketPriceDate(env.DB, row?.d);
  } catch {
    return null;
  }
}

/**
 * When the bulk EOD corpus is already through the last completed session, a
 * handful of permanently-unpriceable tail tickers must not hold the stall alarm.
 */
export function isTailOnlyPeerPriceBacklog(
  pending: number,
  neverPricedPending: number,
  corpusLatest: string | null,
  now: Date,
): boolean {
  if (pending <= 0 || pending > ST_PEER_PRICE_TAIL_STALL_MAX_PENDING) return false;
  // Stale-bar backlog (has history but behind freshThrough) must still page.
  if (neverPricedPending !== pending) return false;
  const freshThrough = lastTradingDay(now);
  return isCurrentPriceFresh(corpusLatest, freshThrough);
}
