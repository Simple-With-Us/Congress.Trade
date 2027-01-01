/**
 * Current-year House ingest freshness (follow-up to #3352, CT-2534).
 *
 * In early January the current-year House bulk index ({YEAR}FD.ZIP) can 404
 * until the Clerk publishes it.  #3352 treats that as "not published yet" and
 * keeps polling the prior-year index plus live search, so the House poll (and
 * polling_house) stays ok even when current-year discovery is not actually
 * working.  This module records, in CONFIG_KV, whether the CURRENT year has had
 * a real success, so /api/health can show it as its own check.
 *
 * A real current-year success is only:
 *   - the current-year bulk index returning 200, or
 *   - live search for the current year returning rows (which the poll then
 *     persists and enqueues).
 * A live-search reply with 0 rows only proves the site is reachable.
 *
 * KV keys:
 *   house_current_year:degraded         JSON { year, reason, since }
 *   house_current_year:last_success_at  JSON { year, at }
 *   house_index_seen:{year}             ISO time the {year} bulk index last returned 200
 */
import type { Env } from '../shared/types.ts';
import type { PipelineCheck } from '../shared/pipelineHealth.ts';

/** The only binding this module touches. */
export interface HouseFreshnessEnv {
  CONFIG_KV?: Pick<KVNamespace, 'get' | 'put' | 'delete'>;
}

export const HOUSE_CURRENT_YEAR_DEGRADED_KV_KEY = 'house_current_year:degraded';
export const HOUSE_CURRENT_YEAR_LAST_SUCCESS_KV_KEY = 'house_current_year:last_success_at';
export const HOUSE_INDEX_SEEN_KV_PREFIX = 'house_index_seen:';
export const HOUSE_CURRENT_YEAR_CHECK_ID = 'house_current_year_freshness';

/** A recorded current-year success older than this is stale.  Generous on
 *  purpose: live search can legitimately return 0 rows for hours (weekends,
 *  holidays, quiet filing days), so only a full day without any real
 *  current-year success counts as stale. */
export const HOUSE_CURRENT_YEAR_STALE_MS = 24 * 3600 * 1000;
/** Rewrite last_success_at at most this often while it stays fresh (KV write budget). */
export const HOUSE_CURRENT_YEAR_LAST_SUCCESS_REWRITE_MS = 15 * 60 * 1000;

/** Current House filing year on the Clerk's ET clock, as pollHouse computes it. */
export function houseEtYear(nowMs: number): number {
  return Number(
    new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric' }).format(new Date(nowMs)),
  );
}

export type HouseCurrentYearDegradedReason =
  | 'live_search_disabled'
  | 'live_search_failed'
  | 'live_search_zero_rows'
  | 'stale_last_success'
  | 'seen_index_reverted_404';

export interface HouseCurrentYearDegraded {
  year: number;
  reason: HouseCurrentYearDegradedReason | string;
  since: string;
}

export interface HouseCurrentYearLastSuccess {
  year: number;
  at: string;
}

export function houseIndexSeenKey(year: number): string {
  return `${HOUSE_INDEX_SEEN_KV_PREFIX}${year}`;
}

function parseJson<T>(raw: unknown): T | null {
  if (raw == null) return null;
  if (typeof raw === 'object') return raw as T;
  if (typeof raw !== 'string') return null;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? (v as T) : null;
  } catch {
    return null;
  }
}

export async function readHouseIndexSeen(env: HouseFreshnessEnv, year: number): Promise<string | null> {
  if (!env.CONFIG_KV) return null;
  return (await env.CONFIG_KV.get(houseIndexSeenKey(year))) ?? null;
}

export interface HouseCurrentYearPollOutcome {
  year: number;
  nowIso: string;
  /** Current-year bulk index returned 200 this poll. */
  bulkOk: boolean;
  /** Current-year bulk index 404'd after it had previously returned 200. */
  seenReverted: boolean;
  liveEnabled: boolean;
  liveFailed: boolean;
  /** Rows returned by current-year live search this poll (0 when disabled/failed). */
  liveRows: number;
}

/**
 * Update the current-year freshness KV after the poll's rows were persisted
 * and enqueued.  Best-effort: never throws, so telemetry cannot fail a poll.
 */
export async function recordHouseCurrentYearOutcome(env: HouseFreshnessEnv, o: HouseCurrentYearPollOutcome): Promise<void> {
  if (!env.CONFIG_KV) return;
  const kv = env.CONFIG_KV;
  try {
    if (o.bulkOk && (await kv.get(houseIndexSeenKey(o.year))) == null) {
      // Presence flag only, so write it once per year.
      await kv.put(houseIndexSeenKey(o.year), o.nowIso);
    }
    const liveRealSuccess = o.liveEnabled && !o.liveFailed && o.liveRows > 0;
    if (o.bulkOk || liveRealSuccess) {
      const prevLast = parseJson<HouseCurrentYearLastSuccess>(await kv.get(HOUSE_CURRENT_YEAR_LAST_SUCCESS_KV_KEY));
      const prevMs = prevLast && prevLast.year === o.year ? Date.parse(prevLast.at) : NaN;
      const nowMs = Date.parse(o.nowIso);
      const rewrite = !Number.isFinite(prevMs) || nowMs - prevMs >= HOUSE_CURRENT_YEAR_LAST_SUCCESS_REWRITE_MS || nowMs < prevMs;
      if (rewrite) {
        const stamp: HouseCurrentYearLastSuccess = { year: o.year, at: o.nowIso };
        await kv.put(HOUSE_CURRENT_YEAR_LAST_SUCCESS_KV_KEY, JSON.stringify(stamp));
      }
      if ((await kv.get(HOUSE_CURRENT_YEAR_DEGRADED_KV_KEY)) != null) {
        await kv.delete(HOUSE_CURRENT_YEAR_DEGRADED_KV_KEY);
      }
      return;
    }
    // No real current-year success this poll.  Only meaningful while the
    // current-year bulk index is missing; with bulk 200 we returned above.
    if (o.bulkOk) return;

    const prev = parseJson<HouseCurrentYearDegraded>(await kv.get(HOUSE_CURRENT_YEAR_DEGRADED_KV_KEY));
    const last = parseJson<HouseCurrentYearLastSuccess>(await kv.get(HOUSE_CURRENT_YEAR_LAST_SUCCESS_KV_KEY));
    const lastMs = last && last.year === o.year ? Date.parse(last.at) : NaN;
    const lastFresh = Number.isFinite(lastMs) && Date.parse(o.nowIso) - lastMs < HOUSE_CURRENT_YEAR_STALE_MS;

    let reason: HouseCurrentYearDegradedReason;
    if (o.seenReverted) reason = 'seen_index_reverted_404';
    else if (!o.liveEnabled) reason = 'live_search_disabled';
    else if (o.liveFailed) reason = 'live_search_failed';
    else if (prev && prev.year === o.year) {
      // Already degraded: a 0-row reply is reachability only, so keep the
      // existing degraded record (reason and since) unchanged.
      return;
    } else if (lastFresh) {
      // Live search answered with 0 rows, but a real current-year success is
      // recent: nothing new to report, and never clear an existing degraded.
      return;
    } else if (Number.isFinite(lastMs)) reason = 'stale_last_success';
    else reason = 'live_search_zero_rows';

    const since = prev && prev.year === o.year && prev.since ? prev.since : o.nowIso;
    const next: HouseCurrentYearDegraded = { year: o.year, reason, since };
    if (prev && prev.year === next.year && prev.reason === next.reason && prev.since === next.since) return;
    await kv.put(HOUSE_CURRENT_YEAR_DEGRADED_KV_KEY, JSON.stringify(next));
  } catch (err) {
    console.warn(JSON.stringify({ event: 'house_current_year_freshness_update_failed', message: 'House current-year freshness update failed (ignored)' }));
  }
}

/** Pure evaluation of the house_current_year_freshness check. */
export function evaluateHouseCurrentYearFreshness(
  degraded: HouseCurrentYearDegraded | null,
  last: HouseCurrentYearLastSuccess | null,
  nowMs: number,
): PipelineCheck {
  const id = HOUSE_CURRENT_YEAR_CHECK_ID;
  // Records from another filing year say nothing about this year's freshness.
  const currentYear = houseEtYear(nowMs);
  if (degraded && degraded.year !== currentYear) degraded = null;
  if (last && last.year !== currentYear) last = null;
  const lastAt = last?.at ?? null;
  const lastMs = lastAt ? Date.parse(lastAt) : NaN;
  const ageH = Number.isFinite(lastMs) ? Math.round(((nowMs - lastMs) / 3600_000) * 10) / 10 : null;
  const lastPhrase = lastAt ? `last real current-year success ${lastAt} (${ageH}h ago, ${last?.year})` : 'no real current-year success recorded';
  if (degraded) {
    return {
      id,
      status: 'degraded',
      detail: `House ${degraded.year} current-year ingest degraded (${degraded.reason}) since ${degraded.since}; ${lastPhrase}. Prior-year ingest is unaffected.`,
      value: { year: degraded.year, reason: degraded.reason, since: degraded.since, lastSuccessAt: lastAt, lastSuccessYear: last?.year ?? null },
    };
  }
  if (last && Number.isFinite(lastMs) && nowMs - lastMs >= HOUSE_CURRENT_YEAR_STALE_MS) {
    return {
      id,
      status: 'degraded',
      detail: `House current-year ingest stale: ${lastPhrase}`,
      value: { year: last.year, reason: 'stale_last_success', since: null, lastSuccessAt: lastAt, lastSuccessYear: last.year },
    };
  }
  return {
    id,
    status: 'ok',
    detail: last ? `House current-year ingest fresh: ${lastPhrase}` : 'No House current-year degradation recorded',
    value: { lastSuccessAt: lastAt, lastSuccessYear: last?.year ?? null },
  };
}

export async function collectHouseCurrentYearFreshnessCheck(env: HouseFreshnessEnv, now = new Date()): Promise<PipelineCheck> {
  try {
    if (!env.CONFIG_KV) {
      return { id: HOUSE_CURRENT_YEAR_CHECK_ID, status: 'unknown', detail: 'House current-year freshness uncollected', value: null };
    }
    const degraded = parseJson<HouseCurrentYearDegraded>(await env.CONFIG_KV.get(HOUSE_CURRENT_YEAR_DEGRADED_KV_KEY));
    const last = parseJson<HouseCurrentYearLastSuccess>(await env.CONFIG_KV.get(HOUSE_CURRENT_YEAR_LAST_SUCCESS_KV_KEY));
    return evaluateHouseCurrentYearFreshness(degraded, last, now.getTime());
  } catch (err) {
    return {
      id: HOUSE_CURRENT_YEAR_CHECK_ID,
      status: 'unknown',
      detail: `House current-year freshness unreadable: ${(err as Error).message}`,
      value: null,
    };
  }
}
