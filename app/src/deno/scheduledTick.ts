/**
 * Shared Deno scheduled-tick body: watcher → outbox flush → durable queue drain
 * → daily jobs. Used by Deno.cron and by POST /api/admin/runtime-tick so Coolify
 * (or any external scheduler) can own background work and leave Deno Deploy as
 * an HTTP edge only.
 */

import type { Env } from '../shared/types.ts';
import { isSqliteLockBusy } from '../shared/db.ts';
import { flushD1Budget } from '../shared/d1Budget.ts';
import { abortIfSignal } from '../shared/signalAbort.ts';
import { maybeRunDailyJobs } from '../jobs.ts';
import { runWatcher } from '../ingestion/watcher.ts';
import { runDisclosureLatencyProbe } from '../ingestion/tradeLatency.ts';
import { runLeasedLatencyProbe } from '../ingestion/scoutHandoff.ts';
import { flushDeliveryOutbox } from '../delivery/outbox.ts';
import { flushParkedDeliveries } from '../delivery/targetCircuit.ts';
import { flushIngestionOutbox } from '../ingestion/outbox.ts';
import { AGREEMENT_CLAIM_LEASE_MS, maybeRunAgreementAutopublish } from '../extraction/agreement.ts';
import { maybeStartBacklogAutopilot } from '../extraction/autopilot.ts';
import { TERMINAL_REVIEW_REASON_EXCLUDE_SQL } from '../extraction/reviewQueueHealth.ts';
import { refreshSecrets } from '../secrets/infisical.ts';
import { captureMessage } from './sentry.ts';
import {
  isMaintenanceLaneTimeout,
  raceMaintenanceLane,
} from './maintenanceLaneTimeout.ts';
import { flushUsageTelemetryFallback } from '../shared/thirdPartyTelemetry.ts';
import {
  drainDurableQueues,
  type DurableQueueHandlers,
} from './durableQueue.ts';
import type { DenoCostProfile } from './costProfile.ts';

export interface PendingWorkProbe {
  ingestQueue: boolean;
  deliveryQueue: boolean;
  ingestionOutbox: boolean;
  deliveryOutbox: boolean;
  /** Claimable review-queue docs; a quiet tick must not skip this work. */
  eligibleReview: boolean;
}

export interface ScheduledTickResult {
  profile: DenoCostProfile['name'];
  skippedDrain: boolean;
  /** True when no lanes ran: the singleton lock was held, or the lock write was busy. */
  skippedOverlap: boolean;
  /** True when the AbortSignal stopped the pipeline between lanes. */
  aborted: boolean;
  watcher: Awaited<ReturnType<typeof runWatcher>> | null;
  /** Per-tick agreement cron backstop (enqueue only). Null when disabled/errored. */
  agreementAutopublish: Awaited<ReturnType<typeof maybeRunAgreementAutopublish>> | null;
  /** Backlog autopilot gate (may start a run / report blocked). Null on error. */
  autopilot: Awaited<ReturnType<typeof maybeStartBacklogAutopilot>> | null;
  ingestionOutbox: { claimed: number; enqueued: number; failed: number } | null;
  deliveryOutbox: { claimed: number; enqueued: number; failed: number } | null;
  apnsFanout: Awaited<ReturnType<typeof import('../delivery/apnsFanout.ts').fanOutApnsProductEvents>> | null;
  drained: {
    ingest: { claimed: number; completed: number; retried: number; failed: number };
    delivery: { claimed: number; completed: number; retried: number; failed: number };
  } | null;
  errors: string[];
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Busy lock errors must not fail open.  A second tick on the same connection
 * keeps the WAL from truncating.  A missing table during migrate still
 * fail-opens, or that gap parks the whole pipeline.
 */
export function tickLockErrorShouldFailOpen(err: unknown): boolean {
  return !isSqliteLockBusy(err);
}

/**
 * CT-2459: the eligibleReview probe (review_queue JOIN filings + NOT EXISTS
 * transactions) is by far the priciest of the five idle probes. Cache a
 * POSITIVE result for 5 minutes: "work exists" only makes lanes run and
 * self-check, so a stale true costs one empty lane pass; a negative is
 * never cached, so newly claimable work is still seen on the next tick.
 */
const ELIGIBLE_REVIEW_POSITIVE_CACHE_MS = 5 * 60_000;
// Keyed by DB binding (like the pipeline-health cache): one shim per prod
// process, while per-test fake DBs stay isolated from each other.
const eligibleReviewPositiveAtMs = new WeakMap<object, number>();
let eligibleReviewPositiveFallbackMs = 0;
function eligibleReviewCachedPositive(env: Env, nowMs: number): boolean {
  const key = (env as { DB?: unknown }).DB;
  const at = key && (typeof key === 'object' || typeof key === 'function')
    ? (eligibleReviewPositiveAtMs.get(key as object) ?? 0)
    : eligibleReviewPositiveFallbackMs;
  return nowMs - at < ELIGIBLE_REVIEW_POSITIVE_CACHE_MS;
}
function markEligibleReviewPositive(env: Env, nowMs: number): void {
  const key = (env as { DB?: unknown }).DB;
  if (key && (typeof key === 'object' || typeof key === 'function')) {
    eligibleReviewPositiveAtMs.set(key as object, nowMs);
  } else {
    eligibleReviewPositiveFallbackMs = nowMs;
  }
}

/**
 * Cheap EXISTS-style probes so idle ticks avoid multi-statement outbox flushes
 * and empty claim loops. Fail-open: any probe error returns true (do the work).
 */
export async function probePendingWork(env: Env, now = new Date()): Promise<PendingWorkProbe> {
  const nowIso = now.toISOString();
  const staleEnqueuedBefore = new Date(now.getTime() - 15 * 60_000).toISOString();

  const exists = async (sql: string, args: unknown[] = []): Promise<boolean> => {
    try {
      const row = await env.DB.prepare(sql).bind(...args).first<{ ok: number }>();
      return row != null;
    } catch {
      return true;
    }
  };

  const existsOrFalse = async (sql: string, args: unknown[] = []): Promise<boolean> => {
    try {
      const row = await env.DB.prepare(sql).bind(...args).first<{ ok: number }>();
      return row != null;
    } catch {
      return false;
    }
  };

  const leaseExpired = new Date(now.getTime() - AGREEMENT_CLAIM_LEASE_MS).toISOString();
  const [ingestQueue, deliveryQueue, ingestionOutbox, deliveryOutbox, eligibleReview] = await Promise.all([
    exists(
      `SELECT 1 AS ok FROM deno_runtime_queue
        WHERE queue_name = 'ingest'
          AND (
            (status = 'pending' AND available_at <= ?)
            OR (status = 'processing' AND lease_until IS NOT NULL AND lease_until <= ?)
          )
        LIMIT 1`,
      [nowIso, nowIso],
    ),
    exists(
      `SELECT 1 AS ok FROM deno_runtime_queue
        WHERE queue_name = 'delivery'
          AND (
            (status = 'pending' AND available_at <= ?)
            OR (status = 'processing' AND lease_until IS NOT NULL AND lease_until <= ?)
          )
        LIMIT 1`,
      [nowIso, nowIso],
    ),
    exists(
      `SELECT 1 AS ok FROM ingestion_outbox
        WHERE (status IN ('pending', 'sending') AND available_at <= ?)
           OR (status = 'enqueued' AND updated_at <= ?)
        LIMIT 1`,
      [nowIso, staleEnqueuedBefore],
    ),
    exists(
      `SELECT 1 AS ok FROM delivery_outbox
        WHERE (status IN ('pending', 'sending') AND available_at <= ?)
           OR (status = 'enqueued' AND updated_at <= ?)
        LIMIT 1`,
      [nowIso, staleEnqueuedBefore],
    ),
    // Fail-closed: missing review_queue (tests / pre-migrate) is not work.
    // Selector due-now, not health `eligible`.  Conservative defaults
    // (attempt cap 3, skip senate_html) so a quiet paid tick cannot skip
    // claimable House filings.
    eligibleReviewCachedPositive(env, now.getTime())
      ? Promise.resolve(true)
      : existsOrFalse(
      `SELECT 1 AS ok
         FROM review_queue rq JOIN filings f ON f.doc_id = rq.doc_id
        WHERE rq.resolved = 0
          AND rq.agreement_suppressed_at IS NULL
          AND ${TERMINAL_REVIEW_REASON_EXCLUDE_SQL}
          AND COALESCE(rq.agreement_attempts, 0) < 3
          AND (rq.agreement_next_attempt_at IS NULL OR rq.agreement_next_attempt_at <= ?)
          AND (rq.agreement_claim_token IS NULL OR rq.agreement_claimed_at IS NULL OR rq.agreement_claimed_at <= ?)
          AND f.raw_object_key IS NOT NULL
          AND COALESCE(f.doc_kind, '') NOT IN ('senate_html')
          AND NOT EXISTS (
            SELECT 1 FROM transactions t
             WHERE t.doc_id = rq.doc_id AND t.source IN ('primary', 'manual')
               AND t.deprecated_at IS NULL
          )
        LIMIT 1`,
      [nowIso, leaseExpired],
    ).then((found) => {
      if (found) markEligibleReviewPositive(env, now.getTime());
      return found;
    }),
  ]);

  return { ingestQueue, deliveryQueue, ingestionOutbox, deliveryOutbox, eligibleReview };
}

export function hasDrainableWork(probe: PendingWorkProbe): boolean {
  return probe.ingestQueue || probe.deliveryQueue
    || probe.ingestionOutbox || probe.deliveryOutbox
    || probe.eligibleReview;
}

export interface ScheduledTickOptions {
  /** Cancels the tick between lanes and stops the durable-queue drain. */
  signal?: AbortSignal;
  /** Singleton-lock TTL; bounds how long a crashed tick blocks successors. */
  lockTtlMs?: number;
  /**
   * Forwarded to the maintenance pipeline. The Deno internal cron passes
   * false: dedicated staggered daily lane crons (deno/cronLanes.ts) own
   * daily work, so the 45s 15-minute tick no longer runs (or starves) it.
   */
  includeDailyJobs?: boolean;
  /**
   * When false, skip disclosure_latency and latency_price_snapshots. The Deno
   * internal cron passes false; dedicated sub-minute lane crons (cronLanes.ts)
   * own these lanes (CONGRESS-TRADE-1B).
   */
  includeLatencyLanes?: boolean;
}

export interface TickSingletonLock {
  token: string;
  release(): Promise<void>;
}

const TICK_LOCK_NAMESPACE = 'locks';
const TICK_LOCK_KEY = 'scheduled-tick';
const TICK_LOCK_DEFAULT_TTL_MS = 2 * 60_000;

/**
 * DB-backed singleton over deno_runtime_kv, generalized from the tick lock so
 * the staggered daily lane crons (deno/cronLanes.ts) can also guard against
 * cross-isolate overlap with distinct keys. The claim is one atomic
 * insert-or-replace-if-expired statement; release is token-guarded so a slow
 * holder never deletes its successor's lock.
 */
export async function acquireDenoCronSingleton(
  env: Env,
  lockKey: string,
  now: Date,
  ttlMs: number,
): Promise<TickSingletonLock | null> {
  const token = crypto.randomUUID();
  const nowMs = now.getTime();
  const claimed = await env.DB.prepare(`
    INSERT INTO deno_runtime_kv (namespace, key, value, expires_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(namespace, key) DO UPDATE
      SET value = excluded.value, expires_at = excluded.expires_at
      WHERE deno_runtime_kv.expires_at IS NULL
         OR deno_runtime_kv.expires_at <= ?
  `).bind(TICK_LOCK_NAMESPACE, lockKey, token, nowMs + ttlMs, nowMs).run();
  if ((claimed.meta.changes ?? 0) !== 1) return null;
  return {
    token,
    release: async () => {
      await env.DB.prepare(`
        DELETE FROM deno_runtime_kv
        WHERE namespace = ? AND key = ? AND value = ?
      `).bind(TICK_LOCK_NAMESPACE, lockKey, token).run();
    },
  };
}

function tickAbortError(): Error {
  const error = new Error('scheduled tick aborted');
  error.name = 'AbortError';
  return error;
}

function isTickAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export type MaintenanceLane =
  | 'secrets_refresh'
  | 'watcher'
  | 'deterministic_drain'
  | 'agreement_autopublish'
  | 'backlog_autopilot'
  | 'ingestion_outbox'
  | 'delivery_outbox'
  | 'apns_fanout'
  | 'durable_queue'
  | 'parked_deliveries'
  | 'usage_telemetry'
  | 'disclosure_latency'
  | 'latency_price_snapshots'
  | 'daily_jobs'
  | 'd1_budget';

/** Default per-lane wall-clock budgets (ms) for the Deno minute tick. */
export const DEFAULT_MAINTENANCE_LANE_TIMEOUT_MS: Record<MaintenanceLane, number> = {
  secrets_refresh: 12_000,
  // House 7 s + Senate 13 s + OGE 7 s source budgets, plus D1 work.
  watcher: 30_000,
  deterministic_drain: 15_000,
  agreement_autopublish: 8_000,
  backlog_autopilot: 8_000,
  ingestion_outbox: 12_000,
  delivery_outbox: 12_000,
  apns_fanout: 18_000,
  durable_queue: 18_000,
  parked_deliveries: 8_000,
  usage_telemetry: 8_000,
  disclosure_latency: 15_000,
  latency_price_snapshots: 15_000,
  daily_jobs: 30_000,
  d1_budget: 8_000,
};

/**
 * CONGRESS-TRADE-1T: per-lane timeout alerts are rate-limited so a lane that
 * times out every tick does not flood Sentry. Alert once the lane has timed
 * out on this many consecutive ticks, then at most once per
 * LANE_TIMEOUT_ALERT_SUPPRESS_MS while it keeps timing out. Any in-budget
 * completion (success or non-timeout error) resets the streak.
 */
const LANE_TIMEOUT_ALERT_STREAK_THRESHOLD = 3;
const LANE_TIMEOUT_ALERT_SUPPRESS_MS = 60 * 60_000;

interface LaneTimeoutAlertState {
  consecutiveTimeouts: number;
  lastAlertAtMs: number | null;
}

const laneTimeoutAlertState = new Map<MaintenanceLane, LaneTimeoutAlertState>();

function resetLaneTimeoutAlertStreak(lane: MaintenanceLane): void {
  laneTimeoutAlertState.delete(lane);
}

/** Test-only reset for the module-level lane-timeout alert streaks. */
export function __resetLaneTimeoutAlertStateForTests(): void {
  laneTimeoutAlertState.clear();
}

export interface MaintenancePipelineOptions {
  outboxLimit: number;
  /** When set, re-dispatch circuit-parked deliveries. */
  parkedDeliveryLimit?: number;
  /** When set, drain the usage-telemetry fallback outbox. */
  usageTelemetryLimit?: number;
  /** When true, run the disclosure-latency (missed-filing) probe. */
  disclosureLatency?: boolean;
  /**
   * When false, skip the daily_jobs lane entirely. The Deno internal cron
   * passes false because dedicated staggered daily lane crons
   * (deno/cronLanes.ts) own daily work; legacy/external paths leave it true.
   */
  includeDailyJobs?: boolean;
  /**
   * When false, skip disclosure_latency and latency_price_snapshots. The Deno
   * internal cron passes false; dedicated sub-minute lane crons (cronLanes.ts)
   * own these lanes (CONGRESS-TRADE-1B).
   */
  includeLatencyLanes?: boolean;
  now?: Date;
  signal?: AbortSignal;
  /** Gate for the two outbox lanes (Deno idle short-circuit). Default: run. */
  beforeOutboxFlush?: () => Promise<boolean>;
  /** Runs right after the outbox lanes when they are not gated off (Deno drain). */
  afterOutboxFlush?: (opts: { signal?: AbortSignal }) => Promise<unknown>;
  /** Per-lane observability wrapper (Workers cron uses Sentry monitors). */
  observeLane?: (
    lane: MaintenanceLane,
    run: () => Promise<unknown>,
  ) => Promise<unknown>;
  /** Override per-lane wall-clock budgets (see DEFAULT_MAINTENANCE_LANE_TIMEOUT_MS). */
  laneTimeoutMs?: Partial<Record<MaintenanceLane, number>>;
}

export interface MaintenancePipelineResult {
  skippedOutboxFlush: boolean;
  aborted: boolean;
  watcher: Awaited<ReturnType<typeof runWatcher>> | null;
  deterministicDrain: { scanned: number; published: number; stillReview: number; skipped: number; errors: number } | null;
  agreementAutopublish: Awaited<ReturnType<typeof maybeRunAgreementAutopublish>> | null;
  autopilot: Awaited<ReturnType<typeof maybeStartBacklogAutopilot>> | null;
  ingestionOutbox: { claimed: number; enqueued: number; failed: number } | null;
  deliveryOutbox: { claimed: number; enqueued: number; failed: number } | null;
  apnsFanout: Awaited<ReturnType<typeof import('../delivery/apnsFanout.ts').fanOutApnsProductEvents>> | null;
  errors: string[];
}

/**
 * The single maintenance-lane orchestration shared by the Workers scheduled()
 * handler (index.ts) and the Deno scheduled tick. Lane order and per-lane
 * error isolation live here so the two cron paths cannot drift — they already
 * did once, when the Workers path silently dropped the agreement/autopilot
 * lanes after the Deno migration. Runtime-specific lanes are parameterized
 * (limits, opt-in lanes, hooks), not forked.
 */
export async function runMaintenancePipeline(
  env: Env,
  options: MaintenancePipelineOptions,
): Promise<MaintenancePipelineResult> {
  const now = options.now ?? new Date();
  const errors: string[] = [];
  const result: MaintenancePipelineResult = {
    skippedOutboxFlush: false,
    aborted: false,
    watcher: null,
    deterministicDrain: null,
    agreementAutopublish: null,
    autopilot: null,
    ingestionOutbox: null,
    deliveryOutbox: null,
    apnsFanout: null,
    errors,
  };
  const throwIfAborted = () => {
    if (options.signal?.aborted) throw tickAbortError();
  };
  const deadlineFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    throwIfAborted();
    const reqAbort = new AbortController();
    const timeoutId = setTimeout(() => reqAbort.abort(new Error('upstream fetch timeout')), 15000);
    const signals: AbortSignal[] = [reqAbort.signal];
    if (options.signal) signals.push(options.signal);
    if (init?.signal) signals.push(init.signal);
    try {
      return await fetch(input, { ...init, signal: AbortSignal.any(signals) });
    } finally {
      clearTimeout(timeoutId);
    }
  };

  const laneTimeoutFor = (lane: MaintenanceLane): number =>
    options.laneTimeoutMs?.[lane] ?? DEFAULT_MAINTENANCE_LANE_TIMEOUT_MS[lane];

  const mergeLaneSignal = (laneSignal: AbortSignal): AbortSignal => {
    if (!options.signal) return laneSignal;
    return AbortSignal.any([laneSignal, options.signal]);
  };

  const alertLaneTimeout = (lane: MaintenanceLane, timeoutMs: number, err: unknown, nowMs: number) => {
    const detail = errorText(err);
    const message = `Cron maintenance lane timed out: ${lane} (${timeoutMs}ms) — ${detail}`;
    if (lane === 'usage_telemetry') {
      // Match index.ts observeLane: receiver outages must not create Sentry
      // envelopes (Usage Monitor amplification). console.log stays outside
      // the Sentry warn/error log integration.
      console.log(message);
      return;
    }
    console.error(message);
    let state = laneTimeoutAlertState.get(lane);
    if (!state) {
      state = { consecutiveTimeouts: 0, lastAlertAtMs: null };
      laneTimeoutAlertState.set(lane, state);
    }
    state.consecutiveTimeouts += 1;
    const streakReached = state.consecutiveTimeouts >= LANE_TIMEOUT_ALERT_STREAK_THRESHOLD;
    const holdoffElapsed = state.lastAlertAtMs === null
      || nowMs - state.lastAlertAtMs >= LANE_TIMEOUT_ALERT_SUPPRESS_MS;
    if (!streakReached || !holdoffElapsed) return;
    state.lastAlertAtMs = nowMs;
    try {
      captureMessage(message, 'error');
    } catch {
      /* fail-soft */
    }
  };

  const runLane = async <T>(
    lane: MaintenanceLane,
    run: (laneSignal: AbortSignal) => Promise<T>,
  ): Promise<T | null> => {
    const timeoutMs = laneTimeoutFor(lane);
    try {
      throwIfAborted();
      const result = await raceMaintenanceLane(lane, timeoutMs, (laneSignal) => {
        const signal = mergeLaneSignal(laneSignal);
        const work = run(signal);
        const observed = options.observeLane
          ? options.observeLane(lane, () => work)
          : work;
        return observed as Promise<T>;
      });
      resetLaneTimeoutAlertStreak(lane);
      return result;
    } catch (err) {
      if (isTickAbort(err)) throw err;
      if (isMaintenanceLaneTimeout(err)) {
        alertLaneTimeout(lane, timeoutMs, err, now.getTime());
        errors.push(`${lane}: timed out after ${timeoutMs}ms`);
        return null;
      }
      resetLaneTimeoutAlertStreak(lane);
      errors.push(`${lane}: ${errorText(err)}`);
      console.error(`maintenance lane ${lane} failed:`, err);
      return null;
    }
  };

  try {
    await runLane('secrets_refresh', (signal) => refreshSecrets(env, { signal }));
    result.watcher = await runLane('watcher', (signal) =>
      runWatcher(env, now, { signal }),
    );
    // Autonomy lanes run before the outbox gate so newly enqueued
    // agreement.check / autopilot.tick messages are visible to the gate probe.
    // A2: deterministic text/html drain runs even when OpenRouter autopilot is
    // halted on quota — never block free publish paths behind paid agreement.
    result.deterministicDrain = await runLane(
      'deterministic_drain',
      async (signal) => {
        const { maybeRunDeterministicReviewDrain } = await import(
          '../extraction/deterministicDrain.ts'
        );
        const drain = await maybeRunDeterministicReviewDrain(env, { signal });
        const { maybePublishFromStoredRuns } = await import(
          '../extraction/storedRunPublish.ts'
        );
        await maybePublishFromStoredRuns(env, { signal });
        return drain;
      },
    );
    result.agreementAutopublish = await runLane(
      'agreement_autopublish',
      (signal) => maybeRunAgreementAutopublish(env, { signal }),
    );
    result.autopilot = await runLane(
      'backlog_autopilot',
      (signal) => maybeStartBacklogAutopilot(env, now, { signal }),
    );

    throwIfAborted();
    const flushOutboxes = options.beforeOutboxFlush
      ? await options.beforeOutboxFlush()
      : true;
    if (!flushOutboxes) result.skippedOutboxFlush = true;

    if (flushOutboxes) {
      result.ingestionOutbox = await runLane(
        'ingestion_outbox',
        (signal) => flushIngestionOutbox(env, { limit: options.outboxLimit, now, signal }),
      );
      result.deliveryOutbox = await runLane(
        'delivery_outbox',
        (signal) => flushDeliveryOutbox(env, { limit: options.outboxLimit, now, signal }),
      );
      if (options.afterOutboxFlush) {
        await runLane('durable_queue', (signal) => options.afterOutboxFlush!({ signal }));
      }
    }
    // APNs is independent of the idle outbox gate so a prior throw can still
    // recover the 2h lookback.  fanOut cheap-probes delivery_outbox / review_queue
    // (PK lookup, not an unindexed transactions.created_at scan) and only runs
    // TRADE_SQL when events are pending or a recent lane error needs recovery.
    result.apnsFanout = await runLane('apns_fanout', (signal) =>
      import('../delivery/apnsFanout.ts').then((mod) => mod.fanOutApnsProductEvents(env, { now, signal })),
    );
    if (options.parkedDeliveryLimit !== undefined) {
      const limit = options.parkedDeliveryLimit;
      await runLane('parked_deliveries', (signal) => flushParkedDeliveries(env, { limit, signal }));
    }
    if (options.usageTelemetryLimit !== undefined) {
      const limit = options.usageTelemetryLimit;
      await runLane(
        'usage_telemetry',
        (signal) => flushUsageTelemetryFallback(env, { limit, signal }),
      );
    }
    if (options.disclosureLatency && options.includeLatencyLanes !== false) {
      // Lease-gated: the server fetches only the providers it currently owns.
      // Before this, the server probed every configured provider on every tick
      // even for providers it had already handed to the Mac scout — both hosts
      // hitting the same free-tier quota, which is pure waste.
      // NOTE: when includeLatencyLanes=false these lanes run in their own
      // dedicated sub-minute crons (cronLanes.ts) so the main tick is not
      // burdened by their abort-ignorant external HTTP calls (CONGRESS-TRADE-1B).
      await runLane('disclosure_latency', (signal) => {
        abortIfSignal(signal);
        return runLeasedLatencyProbe(
          env,
          (providers) => runDisclosureLatencyProbe(env, now, deadlineFetch, { providers }),
          now,
        );
      });
      await runLane('latency_price_snapshots', async (signal) => {
        const { runLatencyPriceSnapshotTick } = await import('../ingestion/latencyPriceSnapshots.ts');
        return runLatencyPriceSnapshotTick(env, now, deadlineFetch, signal);
      });
    }
    if (options.includeDailyJobs !== false) {
      await runLane('daily_jobs', (signal) => {
        abortIfSignal(signal);
        return maybeRunDailyJobs(env, now);
      });
    }
    await runLane('d1_budget', (signal) => {
      abortIfSignal(signal);
      return flushD1Budget(env, now);
    });
  } catch (err) {
    if (!isTickAbort(err)) throw err;
    result.aborted = true;
    errors.push('tick: aborted');
  }
  return result;
}

export async function runScheduledTick(
  env: Env,
  handlers: DurableQueueHandlers,
  profile: DenoCostProfile,
  now = new Date(),
  options: ScheduledTickOptions = {},
): Promise<ScheduledTickResult> {
  const errors: string[] = [];
  const result: ScheduledTickResult = {
    profile: profile.name,
    skippedDrain: false,
    skippedOverlap: false,
    aborted: false,
    watcher: null,
    agreementAutopublish: null,
    autopilot: null,
    ingestionOutbox: null,
    deliveryOutbox: null,
    apnsFanout: null,
    drained: null,
    errors,
  };

  // Singleton guard: a second tick (cron overlap or admin runtime-tick) exits
  // immediately instead of racing watcher/outbox writes.  A busy lock must not
  // fail open.  That second tick shares this connection and the WAL cannot
  // truncate.  Any other lock error (a missing table during migrate) still
  // fail-opens so a schema gap cannot park background work.
  let lock: TickSingletonLock | null = null;
  try {
    lock = await acquireDenoCronSingleton(
      env,
      TICK_LOCK_KEY,
      now,
      Math.max(1_000, options.lockTtlMs ?? TICK_LOCK_DEFAULT_TTL_MS),
    );
  } catch (err) {
    errors.push(`tick_singleton_unavailable: ${errorText(err)}`);
    if (!tickLockErrorShouldFailOpen(err)) {
      result.skippedOverlap = true;
      console.error('Deno tick singleton lock busy; skipping tick:', err);
      return result;
    }
    console.error('Deno tick singleton lock unavailable; running unguarded:', err);
  }
  if (!lock && !errors.some((entry) => entry.startsWith('tick_singleton_unavailable'))) {
    result.skippedOverlap = true;
    return result;
  }

  const signal = options.signal;
  const throwIfAborted = () => {
    if (signal?.aborted) throw tickAbortError();
  };

  try {
    const pipeline = await runMaintenancePipeline(env, {
      outboxLimit: profile.outboxLimit,
      // Re-dispatch deliveries parked behind per-target circuit breakers,
      // drain the usage-telemetry fallback outbox, and run the
      // missed-filing disclosure-latency probe. These lanes were previously
      // only enabled on the legacy Workers cron path; Deno Deploy is prod.
      parkedDeliveryLimit: 50,
      usageTelemetryLimit: 25,
      disclosureLatency: true,
      includeDailyJobs: options.includeDailyJobs,
      includeLatencyLanes: options.includeLatencyLanes,
      now,
      signal,
      // Idle short-circuit: skip multi-statement outbox flushes and the empty
      // claim loop when nothing is drainable. Runs after the autonomy lanes
      // so their enqueues are visible to the probe.
      beforeOutboxFlush: async () => {
        if (!profile.idleShortCircuit) return true;
        const probe = await probePendingWork(env, now);
        return hasDrainableWork(probe);
      },
      afterOutboxFlush: async ({ signal: drainSignal }) => {
        const drained = await drainDurableQueues(env, handlers, {
          limit: profile.drainLimit,
          claimSize: profile.drainClaimSize,
          signal: drainSignal,
        });
        result.drained = drained;
        if (drained.ingest.claimed > 0 || drained.delivery.claimed > 0) {
          console.log('Deno durable queues drained', drained);
        }
      },
    });
    errors.push(...pipeline.errors);
    result.watcher = pipeline.watcher;
    result.agreementAutopublish = pipeline.agreementAutopublish;
    result.autopilot = pipeline.autopilot;
    result.ingestionOutbox = pipeline.ingestionOutbox;
    result.deliveryOutbox = pipeline.deliveryOutbox;
    result.apnsFanout = pipeline.apnsFanout;
    result.skippedDrain = pipeline.skippedOutboxFlush;
    result.aborted = pipeline.aborted;
    return result;
  } catch (err) {
    if (!isTickAbort(err)) throw err;
    result.aborted = true;
    errors.push('tick: aborted');
    return result;
  } finally {
    if (lock) {
      try {
        await lock.release();
      } catch (err) {
        errors.push(`tick_singleton_release: ${errorText(err)}`);
        console.error('Deno tick singleton lock release failed:', err);
      }
    }
  }
}
