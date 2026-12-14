/**
 * Socratic.Trade → Congress.Trade peer price lane health (EOD/current refresh).
 * Shared by `/api/health` (`st_peer_prices` check) and pipeline loud stall alerts.
 */

import type { Env } from '../shared/types.ts';
import { all, get } from '../shared/db.ts';
import { hasConfiguredKeyedEnrichmentProvider } from '../enrichment/service.ts';
import {
  isTailOnlyPeerPriceBacklog,
  readCorpusLatestPriceDate,
  stPeerPriceAlertablePendingFromSql,
  stPeerPriceNeverPricedPendingFromSql,
  stPeerPricePendingBindParams,
  stPeerPricePendingBindsForSubqueries,
  stPeerPricePendingFromSql,
} from './peerPricePending.ts';
import { stNotCoveredTickersFromSql } from './notCovered.ts';
import { stTerminalTickersFromSql, type TerminalTickerSample } from './terminalListing.ts';
import { parseTerminalReason } from './service.ts';
import { readPeerPriceDrainLastProgressAt } from './peerPriceDrainProgress.ts';
import type { PipelineCheck, PipelineStatus } from '../shared/pipelineHealth.ts';

export interface StPeerPricesMetrics {
  configured: boolean;
  skip: boolean;
  pending: number;
  neverPricedPending: number;
  /** ISO time the drain last shrank pending or priced tickers (KV). */
  lastProgressAt: string | null;
  /** MIN(price_checked_at) over the pending set — informational only. */
  oldestPendingCheckedAt: string | null;
  corpusLatestDate: string | null;
  freshThrough: string;
  pendingSample: string[];
  /** Stage-4 tickers (ST cannot price them): visible, but never stall/degrade on their own. */
  notCovered: number;
  notCoveredSample: string[];
  /** Stage-5 tickers (confirmed no longer trading): visible, excluded from pending and the stall clock. */
  terminal: number;
  terminalSample: TerminalTickerSample[];
  stallThresholdHours: number;
  stalled: boolean;
  detail: string;
}

const NO_TERMINAL = { terminal: 0, terminalSample: [] as TerminalTickerSample[] };

function terminalDetailSuffix(terminal: number, sample: TerminalTickerSample[]): string {
  if (terminal <= 0) return '';
  const shown = sample.slice(0, 10).map((row) => `${row.ticker} ${row.reason}`).join(', ');
  return `; ${terminal} no longer trading` + (shown ? ` (${shown})` : '');
}

async function readTerminalTickers(env: Env): Promise<{ terminal: number; terminalSample: TerminalTickerSample[] }> {
  try {
    const row = await get<{ n: number }>(
      env.DB,
      `SELECT COUNT(*) AS n ${stTerminalTickersFromSql()}`,
    );
    const terminal = Number(row?.n ?? 0);
    if (terminal <= 0) return { terminal: 0, terminalSample: [] };
    const names = await all<{ ticker: string; reason: string | null }>(
      env.DB,
      `SELECT sr.ticker AS ticker, sr.price_unavailable_reason AS reason
         ${stTerminalTickersFromSql()}
        ORDER BY sr.ticker ASC
        LIMIT 10`,
    );
    return {
      terminal,
      terminalSample: names.map((name) => {
        const parsed = parseTerminalReason(name.reason);
        return {
          ticker: name.ticker,
          reason: parsed?.reason ?? 'no_longer_trading',
          since: parsed?.since ?? null,
          lastTrade: parsed?.lastTrade ?? null,
        };
      }),
    };
  } catch {
    return { terminal: 0, terminalSample: [] };
  }
}

function pendingPriceProgressIdle(lastAt: string | null, now: Date, thresholdMs: number): boolean {
  const lastMs = lastAt ? Date.parse(lastAt) : NaN;
  // A missing, expired, or unparseable drain stamp is idle. Callers only ask
  // once a non-empty backlog is already in hand, so "no clock" must stall
  // instead of reading as a healthy drain that has simply never reported.
  if (!Number.isFinite(lastMs)) return true;
  return now.getTime() - lastMs >= thresholdMs;
}

export function hoursSinceIso(lastAt: string | null, now: Date): string {
  const lastMs = lastAt ? Date.parse(lastAt) : NaN;
  if (!Number.isFinite(lastMs)) return 'never';
  return ((now.getTime() - lastMs) / 3_600_000).toFixed(1);
}

/** `12.3h ago`, or `never` when there is no parseable timestamp (no `neverh ago`). */
export function progressAgoLabel(lastAt: string | null, now: Date): string {
  const h = hoursSinceIso(lastAt, now);
  return h === 'never' ? 'never' : `${h}h ago`;
}

/**
 * Evaluate ST peer price transfer freshness. When `stallThresholdHours` is set,
 * `stalled` follows the same rules as the hourly `st_peer_prices` loud alert.
 */
export async function collectStPeerPricesMetrics(
  env: Env,
  now: Date,
  stallThresholdHours: number,
): Promise<StPeerPricesMetrics> {
  const configured = await hasConfiguredKeyedEnrichmentProvider(env);
  if (!configured) {
    return {
      configured: false,
      skip: true,
      pending: 0,
      neverPricedPending: 0,
      lastProgressAt: null,
      oldestPendingCheckedAt: null,
      corpusLatestDate: null,
      freshThrough: '',
      pendingSample: [],
      notCovered: 0,
      notCoveredSample: [],
      ...NO_TERMINAL,
      stallThresholdHours,
      stalled: false,
      detail: 'ST peer prices not configured',
    };
  }

  const pendingParams = stPeerPricePendingBindParams(now);
  const pendingFrom = stPeerPricePendingFromSql();
  const neverPricedFrom = stPeerPriceNeverPricedPendingFromSql();
  const countAndProgressBinds = stPeerPricePendingBindsForSubqueries(pendingParams, 3);
  const thresholdMs = stallThresholdHours * 3_600_000;

  let pending = 0;
  let neverPricedPending = 0;
  let oldestPendingCheckedAt: string | null = null;
  let pendingSample: string[] = [];
  try {
    const row = await get<{ n: number; never_n: number; oldest_at: string | null }>(
      env.DB,
      `SELECT
         (SELECT COUNT(DISTINCT t.ticker) ${pendingFrom}) AS n,
         (SELECT COUNT(DISTINCT t.ticker) ${neverPricedFrom}) AS never_n,
         (SELECT MIN(sr.price_checked_at) ${pendingFrom}) AS oldest_at`,
      countAndProgressBinds,
    );
    pending = Number(row?.n ?? 0);
    neverPricedPending = Number(row?.never_n ?? 0);
    oldestPendingCheckedAt = row?.oldest_at ?? null;
  } catch {
    return {
      configured: true,
      skip: true,
      pending: 0,
      neverPricedPending: 0,
      lastProgressAt: null,
      oldestPendingCheckedAt: null,
      corpusLatestDate: null,
      freshThrough: pendingParams.freshThrough,
      pendingSample: [],
      notCovered: 0,
      notCoveredSample: [],
      ...NO_TERMINAL,
      stallThresholdHours,
      stalled: false,
      detail: 'ST price stall query failed',
    };
  }

  const corpusLatestDate = await readCorpusLatestPriceDate(env);
  const lastProgressAt = await readPeerPriceDrainLastProgressAt(env);

  // Visibility-only: stage-4 tickers ST cannot price. Best-effort — a failure
  // here must not fail the whole check, and the count never affects status.
  let notCovered = 0;
  let notCoveredSample: string[] = [];
  try {
    const ncRow = await get<{ n: number }>(
      env.DB,
      `SELECT COUNT(*) AS n ${stNotCoveredTickersFromSql()}`,
    );
    notCovered = Number(ncRow?.n ?? 0);
    if (notCovered > 0) {
      const names = await all<{ ticker: string }>(
        env.DB,
        `SELECT sr.ticker AS ticker ${stNotCoveredTickersFromSql()}
         ORDER BY sr.ticker ASC
         LIMIT 10`,
      );
      notCoveredSample = names.map((r) => r.ticker);
    }
  } catch {
    /* optional */
  }
  const notCoveredSuffix = notCovered > 0 ? `; ${notCovered} not covered by ST` : '';
  const terminalVisibility = await readTerminalTickers(env);
  const terminalSuffix = terminalDetailSuffix(terminalVisibility.terminal, terminalVisibility.terminalSample);

  if (pending <= 0) {
    return {
      configured: true,
      skip: false,
      pending,
      neverPricedPending,
      lastProgressAt,
      oldestPendingCheckedAt,
      corpusLatestDate,
      freshThrough: pendingParams.freshThrough,
      pendingSample: [],
      notCovered,
      notCoveredSample,
      terminal: terminalVisibility.terminal,
      terminalSample: terminalVisibility.terminalSample,
      stallThresholdHours,
      stalled: false,
      detail: 'ST price refresh moving (no pending tickers)' + notCoveredSuffix + terminalSuffix,
    };
  }

  if (isTailOnlyPeerPriceBacklog(pending, neverPricedPending, corpusLatestDate, now)) {
    return {
      configured: true,
      skip: false,
      pending,
      neverPricedPending,
      lastProgressAt,
      oldestPendingCheckedAt,
      corpusLatestDate,
      freshThrough: pendingParams.freshThrough,
      pendingSample: [],
      notCovered,
      notCoveredSample,
      terminal: terminalVisibility.terminal,
      terminalSample: terminalVisibility.terminalSample,
      stallThresholdHours,
      stalled: false,
      detail:
        `ST price tail backlog only (${pending} pending); corpus EOD current through ${pendingParams.freshThrough}` +
        notCoveredSuffix +
        terminalSuffix,
    };
  }

  // Brand-new tickers with no price history and no drain clock yet are pending
  // but the catch-up lane has not stamped progress — do not page until ST has
  // been attempted or stale-bar backlog exists (neverPricedPending < pending).
  if (
    neverPricedPending === pending
    && oldestPendingCheckedAt == null
    && lastProgressAt == null
  ) {
    return {
      configured: true,
      skip: false,
      pending,
      neverPricedPending,
      lastProgressAt,
      oldestPendingCheckedAt,
      corpusLatestDate,
      freshThrough: pendingParams.freshThrough,
      pendingSample: [],
      notCovered,
      notCoveredSample,
      terminal: terminalVisibility.terminal,
      terminalSample: terminalVisibility.terminalSample,
      stallThresholdHours,
      stalled: false,
      detail:
        `${pending} never-priced ticker(s) awaiting first ST drain; no drain progress recorded yet` +
        notCoveredSuffix +
        terminalSuffix,
    };
  }

  if (!pendingPriceProgressIdle(lastProgressAt, now, thresholdMs)) {
    try {
      const names = await all<{ ticker: string }>(
        env.DB,
        `SELECT DISTINCT t.ticker AS ticker ${pendingFrom}
         ORDER BY t.ticker ASC
         LIMIT 10`,
        stPeerPricePendingBindsForSubqueries(pendingParams, 1),
      );
      pendingSample = names.map((r) => r.ticker);
    } catch {
      /* optional */
    }
    const sampleSuffix = pendingSample.length ? `; pending sample: ${pendingSample.join(', ')}` : '';
    const oldestSuffix = oldestPendingCheckedAt
      ? `; oldest pending check ${progressAgoLabel(oldestPendingCheckedAt, now)}`
      : '';
    return {
      configured: true,
      skip: false,
      pending,
      neverPricedPending,
      lastProgressAt,
      oldestPendingCheckedAt,
      corpusLatestDate,
      freshThrough: pendingParams.freshThrough,
      pendingSample,
      notCovered,
      notCoveredSample,
      terminal: terminalVisibility.terminal,
      terminalSample: terminalVisibility.terminalSample,
      stallThresholdHours,
      stalled: false,
      detail:
        `${pending} ticker(s) pending ST EOD/current prices${sampleSuffix}; ` +
        `drain progress ${progressAgoLabel(lastProgressAt, now)} (under ${stallThresholdHours}h threshold)` +
        oldestSuffix +
        notCoveredSuffix +
        terminalSuffix,
    };
  }

  try {
    const names = await all<{ ticker: string }>(
      env.DB,
      `SELECT DISTINCT t.ticker AS ticker ${pendingFrom}
       ORDER BY t.ticker ASC
       LIMIT 10`,
      stPeerPricePendingBindsForSubqueries(pendingParams, 1),
    );
    pendingSample = names.map((r) => r.ticker);
  } catch {
    /* optional */
  }
  const sampleSuffix = pendingSample.length ? `; pending sample: ${pendingSample.join(', ')}` : '';
  const oldestSuffix = oldestPendingCheckedAt
    ? `; oldest pending check ${progressAgoLabel(oldestPendingCheckedAt, now)}`
    : '';
  const idleFor = hoursSinceIso(lastProgressAt, now);
  // hoursSinceIso returns the word "never", which must not be glued onto "h".
  const progressClause = idleFor === 'never'
    ? `drain progress never (threshold ${stallThresholdHours}h)`
    : `no drain progress in ${idleFor}h (threshold ${stallThresholdHours}h)`;
  const detail =
    `${pending} ticker(s) still need EOD/current prices from Socratic.Trade` +
    sampleSuffix +
    `; ${progressClause}` +
    oldestSuffix +
    notCoveredSuffix +
    terminalSuffix;

  return {
    configured: true,
    skip: false,
    pending,
    neverPricedPending,
    lastProgressAt,
    oldestPendingCheckedAt,
    corpusLatestDate,
    freshThrough: pendingParams.freshThrough,
    pendingSample,
    notCovered,
    notCoveredSample,
    terminal: terminalVisibility.terminal,
    terminalSample: terminalVisibility.terminalSample,
    stallThresholdHours,
    stalled: true,
    detail,
  };
}

export function stPeerPricesMetricsToCheck(metrics: StPeerPricesMetrics): PipelineCheck {
  let status: PipelineStatus = 'ok';
  if (!metrics.configured || metrics.skip) {
    status = metrics.configured && metrics.detail.includes('failed') ? 'unknown' : 'ok';
  } else if (metrics.stalled) {
    status = 'stalled';
  }
  // A non-stalled backlog (in progress under the threshold, or the tail-only
  // case with a current corpus) stays ok:  the loud alert treats it as healthy
  // too, and there is almost always some pending ticker, so 'degraded' here
  // would pin pipeline.status off ok.  pending stays in value and detail.

  return {
    id: 'st_peer_prices',
    status,
    detail: metrics.detail,
    value: {
      pending: metrics.pending,
      neverPricedPending: metrics.neverPricedPending,
      freshThrough: metrics.freshThrough,
      corpusLatestDate: metrics.corpusLatestDate,
      lastProgressAt: metrics.lastProgressAt,
      oldestPendingCheckedAt: metrics.oldestPendingCheckedAt,
      stallThresholdHours: metrics.stallThresholdHours,
      pendingSample: metrics.pendingSample,
      notCovered: metrics.notCovered,
      notCoveredSample: metrics.notCoveredSample,
      terminal: metrics.terminal,
      terminalSample: metrics.terminalSample,
    },
  };
}

/**
 * The alertable slice of the pending set: pending tickers carrying no
 * `price_unavailable` mark (see stPeerPriceAlertablePendingFromSql).  Returns
 * null when the read fails — the caller then keeps the unfiltered stall
 * verdict rather than suppressing a possibly real alert on a broken filter.
 */
export async function readStPeerPriceAlertablePending(
  env: Env,
  now: Date,
): Promise<{ count: number; sample: string[] } | null> {
  try {
    const params = stPeerPricePendingBindParams(now);
    const from = stPeerPriceAlertablePendingFromSql();
    const row = await get<{ n: number }>(
      env.DB,
      `SELECT COUNT(DISTINCT t.ticker) AS n ${from}`,
      stPeerPricePendingBindsForSubqueries(params, 1),
    );
    const count = Number(row?.n ?? 0);
    if (count <= 0) return { count: 0, sample: [] };
    const names = await all<{ ticker: string }>(
      env.DB,
      `SELECT DISTINCT t.ticker AS ticker ${from}
       ORDER BY t.ticker ASC
       LIMIT 10`,
      stPeerPricePendingBindsForSubqueries(params, 1),
    );
    return { count, sample: names.map((r) => r.ticker) };
  } catch {
    return null;
  }
}

/** Thin adapter for pipeline loud alerts (stall detector). */
export async function evaluateStPeerPricesStall(
  env: Env,
  now: Date,
  thresholdMs: number,
): Promise<{ stalled: boolean; detail: string; skip?: boolean }> {
  const stallThresholdHours = Math.max(1, Math.round(thresholdMs / 3_600_000));
  const metrics = await collectStPeerPricesMetrics(env, now, stallThresholdHours);
  if (!metrics.configured) {
    return { stalled: false, detail: metrics.detail, skip: true };
  }
  if (metrics.skip) {
    return { stalled: false, detail: metrics.detail, skip: true };
  }
  if (!metrics.stalled) {
    return { stalled: false, detail: metrics.detail };
  }
  // Capture-site filter (Jay, Oct 26–27, 2026): a stall whose pending set is
  // entirely exclusion-list tickers (any price_unavailable stage — not
  // covered, terminal, or negative-cached names ST cannot price, incl. OTC)
  // must not produce the Sentry stall capture at all.  A mixed set still
  // alerts, but the capture names only the priceable tickers.
  const alertable = await readStPeerPriceAlertablePending(env, now);
  if (alertable && alertable.count <= 0) {
    return {
      stalled: false,
      detail:
        `${metrics.pending} ticker(s) pending ST EOD/current prices, all on the peer-price ` +
        `exclusion list (price_unavailable); stall alert suppressed`,
    };
  }
  if (alertable && alertable.count < metrics.pending) {
    const excluded = metrics.pending - alertable.count;
    const sampleSuffix = alertable.sample.length
      ? `; pending sample: ${alertable.sample.join(', ')}`
      : '';
    const idleFor = hoursSinceIso(metrics.lastProgressAt, now);
    const progressClause = idleFor === 'never'
      ? `drain progress never (threshold ${stallThresholdHours}h)`
      : `no drain progress in ${idleFor}h (threshold ${stallThresholdHours}h)`;
    return {
      stalled: true,
      detail:
        `${alertable.count} priceable ticker(s) still need EOD/current prices from Socratic.Trade` +
        sampleSuffix +
        `; ${progressClause}` +
        `; ${excluded} exclusion-list ticker(s) omitted from this alert`,
    };
  }
  return { stalled: true, detail: metrics.detail };
}
