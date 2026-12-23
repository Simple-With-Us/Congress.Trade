import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Env } from '../shared/types.ts';

// Every collaborator maybeRunDailyJobs calls out to is mocked so this test is
// purely about how the daily-jobs entry point resolves + wires
// ST_PEER_MAX_PER_MINUTE / EDGAR_MAX_PER_MINUTE, not about enrichment/price/share
// business logic (those have their own test suites).
const mocks = vi.hoisted(() => ({
  resolveSecrets: vi.fn(),
  runEnrichment: vi.fn(),
  runPriceRefresh: vi.fn(),
  notifyAdmin: vi.fn(),
  shareWithPeer: vi.fn(),
  runFreshnessCheck: vi.fn(),
  runPhotoEnrichment: vi.fn(),
  runTickerBackfill: vi.fn(),
  runBulkSnapshot: vi.fn(),
  runCommitteeSync: vi.fn(),
  runIdentitySync: vi.fn(),
  backfillCurrentPricesFromEod: vi.fn(),
  createUsageTelemetryClient: vi.fn(),
  isD1RowBudgetExceeded: vi.fn(),
  dbRun: vi.fn(),
  runHouseReconciler: vi.fn(),
  // Faithful stand-in for houseReconciler.houseReconcilerScope with the
  // default 14-day prior-year overlap (the lane tests never tune it):
  // the Eastern date plus the index years in scope for that date. The
  // real helper is pinned directly in houseReconciler.test.ts.
  houseReconcilerScope: vi.fn(async (_env: unknown, now: Date) => {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(now);
    const part = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
    const year = Number(part('year'));
    const years = [year];
    if (Number(part('month')) === 1 && Number(part('day')) <= 14) years.push(year - 1);
    const etDate = `${part('year')}-${part('month')}-${part('day')}`;
    return { etDate, years, key: `${etDate}|${[...years].sort((a, b) => a - b).join(',')}` };
  }),
}));

vi.mock('../secrets/infisical', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../secrets/infisical.ts')>();
  return {
    ...actual,
    resolveSecrets: mocks.resolveSecrets,
  };
});
vi.mock('../enrichment/service', () => ({
  runEnrichment: mocks.runEnrichment,
  DEFAULT_DAILY_CAP: 230,
}));
vi.mock('../prices/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../prices/service.ts')>();
  return {
    ...actual,
    runPriceRefresh: mocks.runPriceRefresh,
    backfillCurrentPricesFromEod: mocks.backfillCurrentPricesFromEod,
  };
});
vi.mock('../prices/notCovered', () => ({
  markDisclosureUnsupportedPeerPrices: vi.fn(async () => ({ marked: 0, qualified: 0 })),
  markStuckPeerPriceTickersNotCovered: vi.fn(async () => ({ marked: 0, qualified: 0 })),
  recheckNotCoveredPeerPrices: vi.fn(async () => ({
    checked: 0, repriced: 0, backfilled: 0, restamped: 0, errors: [], aborted: false,
  })),
}));
vi.mock('../alerts/notify', () => ({
  notifyAdmin: mocks.notifyAdmin,
}));
vi.mock('../share/outbound', () => ({
  shareWithPeer: mocks.shareWithPeer,
}));
vi.mock('../share/freshness', () => ({
  runFreshnessCheck: mocks.runFreshnessCheck,
}));
vi.mock('../admin/routes', () => ({
  runPhotoEnrichment: mocks.runPhotoEnrichment,
  runTickerBackfill: mocks.runTickerBackfill,
}));
vi.mock('../enrichment/committeeSync', () => ({
  runCommitteeSync: mocks.runCommitteeSync,
}));
vi.mock('../enrichment/identitySync', () => ({
  runIdentitySync: mocks.runIdentitySync,
}));
vi.mock('../export/snapshot', () => ({
  runBulkSnapshot: mocks.runBulkSnapshot,
}));
vi.mock('../../vendor/congress-trading-shared/dist/index.mjs', () => ({
  createUsageTelemetryClient: mocks.createUsageTelemetryClient,
}));
vi.mock('../shared/d1Budget', () => ({
  isD1RowBudgetExceeded: mocks.isD1RowBudgetExceeded,
}));
vi.mock('../ingestion/houseReconciler', () => ({
  runHouseReconciler: mocks.runHouseReconciler,
  houseReconcilerScope: mocks.houseReconcilerScope,
}));
// Only `run` is stubbed (retention sweep DELETEs); everything else stays real
// so transitive importers of shared/db keep their actual helpers.
vi.mock('../shared/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../shared/db.ts')>()),
  run: mocks.dbRun,
}));

import {
  maybeRunDailyJobs,
  maybeRunDailyMarketDataJobs,
  runHourlyEnrichmentSlice,
  HOURLY_ENRICHMENT_SLICE_MAX,
  HOURLY_ENRICHMENT_SLICE_DEADLINE_MS,
  maybeRunDailySnapshotJob,
  maybeRunDailyFilerJobs,
  maybeRunDailyRetentionJobs,
  runRetentionSweep,
  RETENTION_POLICIES,
  RETENTION_DELETE_BATCH,
  RETENTION_MAX_BATCHES_PER_TABLE,
  RETENTION_MAX_ROWS_PER_RUN,
} from '../jobs.ts';

function fakeEnv(): Env {
  const kv = new Map<string, string>();
  return {
    CONFIG_KV: {
      async get(key: string) {
        return kv.get(key) ?? null;
      },
      async put(key: string, value: string) {
        kv.set(key, value);
      },
      async delete(key: string) {
        kv.delete(key);
      },
    },
  } as unknown as Env;
}

describe('maybeRunDailyJobs secret resolution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveSecrets.mockResolvedValue({});
    mocks.isD1RowBudgetExceeded.mockResolvedValue(false);
    mocks.runEnrichment.mockResolvedValue({
      hasFmpKey: false,
      dailyCap: null,
      fmpCalls: 0,
      errors: [],
      shareRefs: [],
      scanned: 0,
      enriched: 0,
    });
    mocks.runPriceRefresh.mockResolvedValue({
      hasFmpKey: false,
      fmpCalls: 0,
      errors: [],
      sharePrices: [],
      shareSpx: [],
    });
    mocks.shareWithPeer.mockResolvedValue({ sent: false, reason: 'not configured' });
    mocks.runFreshnessCheck.mockResolvedValue([]);
    mocks.runBulkSnapshot.mockResolvedValue({ tables: {} });
    mocks.runPhotoEnrichment.mockResolvedValue({ filers: 0, matched: 0, unmatched: 0, upgraded: 0 });
    mocks.runTickerBackfill.mockResolvedValue(undefined);
    mocks.runCommitteeSync.mockResolvedValue({ filersScanned: 0, updated: 0, skipped: 0, unmatched: 0, noBioguide: 0, sourceBioguides: 0 });
    mocks.runIdentitySync.mockResolvedValue({ filersScanned: 0, bioguideResolved: 0, displayNamesSet: 0, fieldsBackfilled: 0, cleaned: 0, unresolved: 0, dryRun: false });
    mocks.backfillCurrentPricesFromEod.mockResolvedValue({ currentPriceFilled: 0, latestDateFilled: 0 });
    mocks.dbRun.mockResolvedValue({ meta: { changes: 0 } });
    mocks.runHouseReconciler.mockResolvedValue(undefined);
  });

  it('runs the retention sweep as part of the daily pass, one bounded DELETE per table', async () => {
    const env = fakeEnv();

    await maybeRunDailyJobs(env, new Date('2026-07-10T00:00:00Z'));

    const sqls = mocks.dbRun.mock.calls.map(([, sql]) => sql as string);
    for (const policy of RETENTION_POLICIES) {
      const del = sqls.filter((s) => s.includes(`DELETE FROM ${policy.table}`) && (!policy.where || s.includes(policy.where)));
      // changes:0 on the first batch → exactly one bounded DELETE per table policy.
      expect(del).toHaveLength(1);
      expect(del[0]).toContain(`${policy.column} < ?`);
      expect(del[0]).toContain('LIMIT ?');
    }
    // Cutoff + LIMIT params: ISO cutoff `days` before `now`, batch-size LIMIT.
    const [, dlqSql, dlqParams] = mocks.dbRun.mock.calls.find(([, sql]) =>
      (sql as string).includes('DELETE FROM dead_letter_events'),
    )!;
    expect(dlqSql).toContain('IN (SELECT id FROM dead_letter_events');
    expect(dlqParams).toEqual([
      new Date(Date.parse('2026-07-10T00:00:00Z') - 30 * 86_400_000).toISOString(),
      RETENTION_DELETE_BATCH,
    ]);
  });

  it('legacy pass retries the filer reconciler the same day after a failure (CT-1562)', async () => {
    // Jet's fixture on the legacy route: the 05:37 UTC pass hits a Clerk
    // (reconciler) failure. The combined DAILY_KEY stamp is claim-before-run,
    // so without a release the reconciler would never retry that day. The
    // pass must release the stamp on a lane 'error', and the 06:37 retry
    // must run only the outstanding reconciler — completed lanes and filer
    // stages keep their own receipts and do not re-run.
    const env = fakeEnv();
    const t1 = new Date('2027-01-01T05:37:00.000Z');
    const t2 = new Date('2027-01-01T06:37:00.000Z');
    mocks.runHouseReconciler
      .mockRejectedValueOnce(new Error('house reconciler incomplete — not reconciled: 2026 (HTTP 500)'))
      .mockResolvedValue(undefined);

    await maybeRunDailyJobs(env, t1);
    expect(mocks.runHouseReconciler).toHaveBeenCalledTimes(1);
    expect(mocks.runIdentitySync).toHaveBeenCalledTimes(1);
    expect(mocks.runBulkSnapshot).toHaveBeenCalledTimes(1);

    await maybeRunDailyJobs(env, t2);
    expect(mocks.runHouseReconciler).toHaveBeenCalledTimes(2);
    expect(mocks.runIdentitySync).toHaveBeenCalledTimes(1);
    expect(mocks.runBulkSnapshot).toHaveBeenCalledTimes(1);

    // After a fully successful pass the combined stamp holds again.
    await maybeRunDailyJobs(env, t2);
    expect(mocks.runHouseReconciler).toHaveBeenCalledTimes(2);
    expect(mocks.runIdentitySync).toHaveBeenCalledTimes(1);
  });

  it('legacy pass, New Year rollover, clean pass: the outer guard does not suppress the widened Eastern scope (CT-1562)', async () => {
    // The same three ticks as the direct-route fixture, through the
    // legacy combined entry point. Tick 1's clean pass claims DAILY_KEY
    // for UTC Jan 1; at tick 2 the claim-before-run outer guard used to
    // return before any lane ran, parking the 2027+2026 comparison
    // until Jan 2 even though the Eastern scope widened at 05:37 UTC.
    // The guard must still let the filer lane's Eastern-scope catch-up
    // through — the reconciler runs for the new scope, nothing else
    // does — and at tick 3 (a new UTC day) the full pass runs on the
    // lanes' own cadence with no third reconciler run, ET Jan 1's scope
    // having been reconciled at tick 2.
    const env = fakeEnv();
    const t1 = new Date('2027-01-01T00:37:00.000Z');
    const t2 = new Date('2027-01-01T05:37:00.000Z');
    const t3 = new Date('2027-01-02T00:37:00.000Z');

    await maybeRunDailyJobs(env, t1);
    expect(mocks.runHouseReconciler).toHaveBeenCalledTimes(1);
    expect(mocks.runIdentitySync).toHaveBeenCalledTimes(1);
    expect(mocks.runBulkSnapshot).toHaveBeenCalledTimes(1);

    await maybeRunDailyJobs(env, t2);
    expect(mocks.runHouseReconciler).toHaveBeenCalledTimes(2);
    expect(mocks.runHouseReconciler.mock.calls[1][1]).toEqual(t2);
    expect(mocks.runIdentitySync).toHaveBeenCalledTimes(1);
    expect(mocks.runBulkSnapshot).toHaveBeenCalledTimes(1);

    await maybeRunDailyJobs(env, t3);
    expect(mocks.runHouseReconciler).toHaveBeenCalledTimes(2);
    expect(mocks.runIdentitySync).toHaveBeenCalledTimes(2);
    expect(mocks.runBulkSnapshot).toHaveBeenCalledTimes(2);
  });

  it('caps retention batches per table when the backlog never drains', async () => {
    // Every DELETE reports a full batch → the loop must stop at the cap
    // instead of spinning until the table is empty.
    mocks.dbRun.mockResolvedValue({ meta: { changes: RETENTION_DELETE_BATCH } });

    const deleted = await runRetentionSweep(fakeEnv(), new Date('2026-07-10T00:00:00Z'));

    const expectedCalls = Math.min(
      RETENTION_POLICIES.length * RETENTION_MAX_BATCHES_PER_TABLE,
      Math.ceil(RETENTION_MAX_ROWS_PER_RUN / RETENTION_DELETE_BATCH),
    );
    expect(mocks.dbRun).toHaveBeenCalledTimes(expectedCalls);
  });

  it('retention failure on one table does not abort the others or the daily run', async () => {
    mocks.dbRun.mockImplementation(async (_db: unknown, sql: string) => {
      if (sql.includes('ingest_log')) throw new Error('no such table: ingest_log');
      return { meta: { changes: 0 } };
    });

    const deleted = await runRetentionSweep(fakeEnv(), new Date('2026-07-10T00:00:00Z'));

    expect(deleted).toEqual({
      dead_letter_events: 0,
      ingest_log: 0,
      source_attempts: 0,
      peer_import_receipts: 0,
      deno_runtime_queue_completed: 0,
      deno_runtime_queue_failed: 0,
      ingestion_outbox_completed: 0,
      delivery_outbox_completed: 0,
    });
  });

  it('folds ST_PEER_MAX_PER_MINUTE and EDGAR_MAX_PER_MINUTE into the market-data lane resolveSecrets call alongside the USAGE_MONITOR_* vars', async () => {
    const env = fakeEnv();

    await maybeRunDailyJobs(env, new Date('2026-07-10T00:00:00Z'));

    // The market-data lane resolves pacing + telemetry vars in ONE call (not
    // per var). Since the staggered-lane split, the retention lane separately
    // resolves its own R2-usage/Pushover keys, so assert on the FIRST call
    // rather than an exact total count.
    const [, keys] = mocks.resolveSecrets.mock.calls[0];
    expect(keys).toEqual(
      expect.arrayContaining([
        'ST_PEER_MAX_PER_MINUTE',
        'EDGAR_MAX_PER_MINUTE',
        'USAGE_MONITOR_ENABLED',
        'USAGE_MONITOR_INGEST_URL',
        'USAGE_MONITOR_INGEST_TOKEN',
        'USAGE_MONITOR_ENVIRONMENT',
      ]),
    );
  });

  it('passes the resolved ST_PEER_MAX_PER_MINUTE / EDGAR_MAX_PER_MINUTE through to runEnrichment/runPriceRefresh as maxPerMinute/edgarMaxPerMinute', async () => {
    const env = fakeEnv();
    mocks.resolveSecrets.mockResolvedValue({
      ST_PEER_MAX_PER_MINUTE: '123',
      EDGAR_MAX_PER_MINUTE: '456',
    });

    await maybeRunDailyJobs(env, new Date('2026-07-10T00:00:00Z'));

    expect(mocks.runEnrichment).toHaveBeenCalledWith(
      env,
      expect.objectContaining({ maxPerMinute: 123, edgarMaxPerMinute: 456 }),
    );
    expect(mocks.runPriceRefresh).toHaveBeenCalledWith(
      env,
      expect.objectContaining({ maxPerMinute: 123 }),
    );
  });

  it('passes undefined when resolveSecrets yields nothing for either var (the shared ST pacer then applies its 100/min ceiling)', async () => {
    const env = fakeEnv();
    mocks.resolveSecrets.mockResolvedValue({});

    await maybeRunDailyJobs(env, new Date('2026-07-10T00:00:00Z'));

    expect(mocks.runEnrichment).toHaveBeenCalledWith(
      env,
      expect.objectContaining({ maxPerMinute: undefined, edgarMaxPerMinute: undefined }),
    );
  });

  it('re-checks the D1 budget between expensive daily stages', async () => {
    const env = fakeEnv();
    mocks.isD1RowBudgetExceeded
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    await maybeRunDailyJobs(env, new Date('2026-07-10T00:00:00Z'));

    expect(mocks.runEnrichment).toHaveBeenCalledTimes(1);
    expect(mocks.runPriceRefresh).not.toHaveBeenCalled();
    expect(mocks.runBulkSnapshot).not.toHaveBeenCalled();
    expect(mocks.isD1RowBudgetExceeded).toHaveBeenCalledTimes(2);
  });

  describe('enrichment is not capped by an FMP day budget', () => {
    it('does not pass an FMP budget max when an FMP key is configured', async () => {
      const env = fakeEnv();
      mocks.resolveSecrets.mockResolvedValue({
        FMP_API_KEY: 'test-key',
        FMP_DAILY_CALL_CAP: '1000',
      });

      await maybeRunDailyJobs(env, new Date('2026-07-10T00:00:00Z'));

      expect(mocks.runEnrichment).toHaveBeenCalledWith(
        env,
        expect.not.objectContaining({ max: expect.any(Number) }),
      );
    });

    it('alerts when Socratic profile or price reads fail auth', async () => {
      const env = fakeEnv();
      mocks.runEnrichment.mockResolvedValue({
        hasFmpKey: false,
        dailyCap: 0,
        fmpCalls: 0,
        errors: ['AAPL socratic: SOCRATIC_HTTP_401'],
        shareRefs: [],
        scanned: 1,
        enriched: 0,
      });

      await maybeRunDailyJobs(env, new Date('2026-07-10T00:00:00Z'));

      expect(mocks.notifyAdmin).toHaveBeenCalledWith(
        env,
        expect.objectContaining({ dedupeKey: 'socratic-peer-auth' }),
      );
    });

    it('alerts when Socratic / peer reads hit HTTP 429 rate-limit', async () => {
      const env = fakeEnv();
      mocks.runEnrichment.mockResolvedValue({
        hasFmpKey: false,
        dailyCap: 0,
        fmpCalls: 0,
        errors: [],
        shareRefs: [],
        scanned: 0,
        enriched: 0,
      });
      mocks.runPriceRefresh.mockResolvedValue({
        aborted: true,
        tickersPriced: 0,
        errors: ['spx: PEER_HTTP_429'],
        sharePrices: [],
        shareSpx: [],
      });

      await maybeRunDailyJobs(env, new Date('2026-07-10T00:00:00Z'));

      expect(mocks.notifyAdmin).toHaveBeenCalledWith(
        env,
        expect.objectContaining({ dedupeKey: 'socratic-peer-auth' }),
      );
    });
  });
});

function stickyPriceDb(row: Record<string, unknown> | null) {
  const statement = {
    bind() {
      return statement;
    },
    async first() {
      return row;
    },
    async all() {
      return { results: [] };
    },
    async run() {
      return { success: true, meta: { changes: 0 } };
    },
  };
  return {
    prepare() {
      return statement;
    },
  };
}

function priceProbeDb(rows: Array<Record<string, unknown> | null>) {
  const queue = [...rows];
  return {
    prepare(sql: string) {
      const statement = {
        bind() {
          return statement;
        },
        async first() {
          // The terminal sweep (CT-2466) reads on the same tick as the catch-up
          // probe. It must not consume the scripted corpus/pending rows.
          if (String(sql).includes('terminal-peer-price')) return { n: 0, d: null };
          return queue.shift() ?? null;
        },
        async all() {
          return { results: [] };
        },
        async run() {
          return { success: true, meta: { changes: 0 } };
        },
      };
      return statement;
    },
  };
}

describe('staggered daily lanes', () => {
  // Same env shape as fakeEnv(), but with an injectable KV map so tests can
  // pre-seed per-lane date stamps.
  function laneEnv(kv: Map<string, string> = new Map()): Env {
    return {
      CONFIG_KV: {
        async get(key: string) {
          return kv.get(key) ?? null;
        },
        async put(key: string, value: string) {
          kv.set(key, value);
        },
        async delete(key: string) {
          kv.delete(key);
        },
      },
    } as unknown as Env;
  }
  const DAY = new Date('2026-07-10T00:00:00Z');

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveSecrets.mockResolvedValue({});
    mocks.isD1RowBudgetExceeded.mockResolvedValue(false);
    mocks.runEnrichment.mockResolvedValue({
      hasFmpKey: false, dailyCap: null, fmpCalls: 0, errors: [], shareRefs: [], scanned: 0, enriched: 0,
    });
    mocks.runPriceRefresh.mockResolvedValue({
      hasFmpKey: false, fmpCalls: 0, errors: [], sharePrices: [], shareSpx: [],
    });
    mocks.shareWithPeer.mockResolvedValue({ sent: false, reason: 'not configured' });
    mocks.runFreshnessCheck.mockResolvedValue([]);
    mocks.runBulkSnapshot.mockResolvedValue({ tables: {} });
    mocks.runPhotoEnrichment.mockResolvedValue({ filers: 0, matched: 0, unmatched: 0, upgraded: 0 });
    mocks.runTickerBackfill.mockResolvedValue(undefined);
    mocks.runCommitteeSync.mockResolvedValue({ filersScanned: 0, updated: 0, skipped: 0, unmatched: 0, noBioguide: 0, sourceBioguides: 0 });
    mocks.runIdentitySync.mockResolvedValue({ filersScanned: 0, bioguideResolved: 0, displayNamesSet: 0, fieldsBackfilled: 0, cleaned: 0, unresolved: 0, dryRun: false });
    mocks.backfillCurrentPricesFromEod.mockResolvedValue({ currentPriceFilled: 0, latestDateFilled: 0 });
    mocks.dbRun.mockResolvedValue({ meta: { changes: 0 } });
    mocks.runHouseReconciler.mockResolvedValue(undefined);
  });

  it('snapshot lane still runs when only the market-data lane is stamped', async () => {
    const kv = new Map([['jobs:daily:lastdate:market-data', '2026-07-10']]);
    const status = await maybeRunDailySnapshotJob(laneEnv(kv), DAY);
    expect(status).toBe('ran');
    expect(mocks.runBulkSnapshot).toHaveBeenCalledTimes(1);
  });

  it('each lane no-ops on its own stamp the same UTC day', async () => {
    const env = laneEnv();
    expect(await maybeRunDailyFilerJobs(env, DAY)).toBe('ran');
    expect(await maybeRunDailyFilerJobs(env, DAY)).toBe('stamped');
    expect(mocks.runIdentitySync).toHaveBeenCalledTimes(1);
    expect(mocks.runPhotoEnrichment).toHaveBeenCalledTimes(1);
    expect(mocks.runCommitteeSync).toHaveBeenCalledTimes(1);
    expect(mocks.runTickerBackfill).toHaveBeenCalledTimes(1);
  });

  it('filer lane runs identity, photos, committees, then ticker backfill', async () => {
    await maybeRunDailyFilerJobs(laneEnv(), DAY);
    expect(mocks.runIdentitySync).toHaveBeenCalledTimes(1);
    expect(mocks.runPhotoEnrichment).toHaveBeenCalledTimes(1);
    expect(mocks.runCommitteeSync).toHaveBeenCalledTimes(1);
    expect(mocks.runTickerBackfill).toHaveBeenCalledTimes(1);
    const idOrder = mocks.runIdentitySync.mock.invocationCallOrder[0];
    const photoOrder = mocks.runPhotoEnrichment.mock.invocationCallOrder[0];
    const commOrder = mocks.runCommitteeSync.mock.invocationCallOrder[0];
    expect(idOrder).toBeLessThan(photoOrder);
    expect(photoOrder).toBeLessThan(commOrder);
  });

  it('filer lane does NOT stamp when the house reconciler fails — the receipt stays incomplete (CT-1562)', async () => {
    mocks.runHouseReconciler.mockRejectedValue(new Error('house reconciler incomplete — not reconciled: 2026 (HTTP 500)'));
    const env = laneEnv();
    expect(await maybeRunDailyFilerJobs(env, DAY)).toBe('error');
    // No day stamp was taken, so the next tick retries the lane instead of
    // no-oping as 'stamped'; once the reconciler completes, the lane runs
    // and only then stamps.
    mocks.runHouseReconciler.mockResolvedValue(undefined);
    expect(await maybeRunDailyFilerJobs(env, DAY)).toBe('ran');
    expect(await maybeRunDailyFilerJobs(env, DAY)).toBe('stamped');
    expect(mocks.runHouseReconciler).toHaveBeenCalledTimes(2);
  });

  it('filer lane retry after a reconciler failure runs ONLY the reconciler — completed stages stay complete (CT-1562)', async () => {
    // Jet's fixture: Jan 1, the 05:37 UTC filer tick hits a Clerk
    // (reconciler) failure; the 06:37 UTC tick must retry the reconciler
    // WITHOUT re-running identity/photos/committees, and without the
    // ticker backfill processing a second page. The first run's ticker
    // scan processes a full 5,000-row page and saves its cursor — a
    // whole-lane retry would burn a second page starting at that cursor.
    const t1 = new Date('2027-01-01T05:37:00.000Z');
    const t2 = new Date('2027-01-01T06:37:00.000Z');
    mocks.runTickerBackfill.mockResolvedValue({ scanned: 5000, resolved: 3, lastId: 'row-5000' });
    mocks.runHouseReconciler
      .mockRejectedValueOnce(new Error('house reconciler incomplete — not reconciled: 2026 (HTTP 500)'))
      .mockResolvedValue(undefined);
    const env = laneEnv();

    expect(await maybeRunDailyFilerJobs(env, t1)).toBe('error');
    expect(mocks.runIdentitySync).toHaveBeenCalledTimes(1);
    expect(mocks.runPhotoEnrichment).toHaveBeenCalledTimes(1);
    expect(mocks.runCommitteeSync).toHaveBeenCalledTimes(1);
    expect(mocks.runTickerBackfill).toHaveBeenCalledTimes(1);
    expect(mocks.runHouseReconciler).toHaveBeenCalledTimes(1);

    expect(await maybeRunDailyFilerJobs(env, t2)).toBe('ran');
    expect(mocks.runIdentitySync).toHaveBeenCalledTimes(1);
    expect(mocks.runPhotoEnrichment).toHaveBeenCalledTimes(1);
    expect(mocks.runCommitteeSync).toHaveBeenCalledTimes(1);
    expect(mocks.runTickerBackfill).toHaveBeenCalledTimes(1);
    expect(mocks.runHouseReconciler).toHaveBeenCalledTimes(2);

    expect(await maybeRunDailyFilerJobs(env, t2)).toBe('stamped');
  });

  it('New Year rollover, clean pass: the reconciler receipt follows EASTERN scope across three ticks (CT-1562)', async () => {
    // Jet's no-failure three-tick fixture. Nothing fails anywhere — the
    // question is purely which archive scope each tick reconciles.
    //   tick 1 — Jan 1, 00:37 UTC (Dec 31, 19:37 ET): the Eastern scope
    //     is 2026 only; the lane runs and stamps UTC Jan 1.
    //   tick 2 — Jan 1, 05:37 UTC (Jan 1, 00:37 ET): the Eastern scope
    //     has widened to 2027+2026 but the UTC day has not changed. A
    //     UTC-day reconciler receipt reads 'stamped' here and parks the
    //     wider comparison until Jan 2 — a possible daily-backstop delay
    //     (the watcher still discovers intraday; this proves no filing
    //     miss). The reconciler must run for the new Eastern scope,
    //     WITHOUT re-running the enrichment stages or re-processing a
    //     ticker page.
    //   tick 3 — Jan 2, 00:37 UTC (Jan 1, 19:37 ET): a new UTC day, so
    //     the enrichment stages run on their own cadence and the ticker
    //     backfill takes the NEXT page from its saved cursor (not a
    //     duplicate) — while the Eastern scope is unchanged since
    //     tick 2, so the reconciler does not re-run: both archives were
    //     already compared for ET Jan 1 at tick 2.
    const t1 = new Date('2027-01-01T00:37:00.000Z');
    const t2 = new Date('2027-01-01T05:37:00.000Z');
    const t3 = new Date('2027-01-02T00:37:00.000Z');
    mocks.runTickerBackfill
      .mockResolvedValueOnce({ scanned: 5000, resolved: 3, lastId: 'row-5000' })
      .mockResolvedValue({ scanned: 5000, resolved: 1, lastId: 'row-10000' });
    const env = laneEnv();

    expect(await maybeRunDailyFilerJobs(env, t1)).toBe('ran');
    expect(mocks.runIdentitySync).toHaveBeenCalledTimes(1);
    expect(mocks.runPhotoEnrichment).toHaveBeenCalledTimes(1);
    expect(mocks.runCommitteeSync).toHaveBeenCalledTimes(1);
    expect(mocks.runTickerBackfill).toHaveBeenCalledTimes(1);
    expect(mocks.runHouseReconciler).toHaveBeenCalledTimes(1);
    expect(mocks.runHouseReconciler.mock.calls[0][1]).toEqual(t1);

    expect(await maybeRunDailyFilerJobs(env, t2)).toBe('ran');
    expect(mocks.runIdentitySync).toHaveBeenCalledTimes(1);
    expect(mocks.runPhotoEnrichment).toHaveBeenCalledTimes(1);
    expect(mocks.runCommitteeSync).toHaveBeenCalledTimes(1);
    expect(mocks.runTickerBackfill).toHaveBeenCalledTimes(1);
    expect(mocks.runHouseReconciler).toHaveBeenCalledTimes(2);
    expect(mocks.runHouseReconciler.mock.calls[1][1]).toEqual(t2);

    expect(await maybeRunDailyFilerJobs(env, t3)).toBe('ran');
    expect(mocks.runIdentitySync).toHaveBeenCalledTimes(2);
    expect(mocks.runPhotoEnrichment).toHaveBeenCalledTimes(2);
    expect(mocks.runCommitteeSync).toHaveBeenCalledTimes(2);
    expect(mocks.runTickerBackfill).toHaveBeenCalledTimes(2);
    // The second ticker page starts at the first page's saved cursor —
    // the next page of the sweep, never a re-processed duplicate.
    expect(
      mocks.runTickerBackfill.mock.calls.map((c) => (c[2] as { afterId?: string })?.afterId),
    ).toEqual(['', 'row-5000']);
    expect(mocks.runHouseReconciler).toHaveBeenCalledTimes(2);
  });

  it('retention lane runs both retention sweeps', async () => {
    await maybeRunDailyRetentionJobs(laneEnv(), DAY);
    const sqls = mocks.dbRun.mock.calls.map(([, sql]) => sql as string);
    for (const policy of RETENTION_POLICIES) {
      expect(sqls.some((s) => s.includes(`DELETE FROM ${policy.table}`))).toBe(true);
    }
  });

  it('a lane RETRIES when the D1 budget trips, instead of parking the work for 24h (stamp-on-success)', async () => {
    // Bug fix 2026-09-20: the old "stamp before run" design silently parked
    // failed daily work for the rest of the UTC day. Observed in prod when
    // the S&P 500 price series froze at 2026-08-03 for 46 days — the one FMP
    // refresh attempt 401/403'd but the day stamp stuck, so the lane
    // wouldn't retry until the next UTC day. The new stamp-on-success
    // semantic lets the next hourly cron tick re-attempt as soon as the
    // underlying condition (D1 budget, FMP key, transient error) clears.
    mocks.isD1RowBudgetExceeded.mockResolvedValue(true);
    const env = laneEnv();
    expect(await maybeRunDailySnapshotJob(env, DAY)).toBe('budget');
    expect(mocks.runBulkSnapshot).not.toHaveBeenCalled();
    // Next tick: budget still exceeded → retries (cheap re-check, no DB
    // work) and reports 'budget' again. Crucially, the day stamp is NOT
    // set, so a fresh budget (or /admin/recover-pipeline) can still run
    // the lane same-day.
    expect(await maybeRunDailySnapshotJob(env, DAY)).toBe('budget');
    expect(mocks.isD1RowBudgetExceeded).toHaveBeenCalledTimes(2);
  });

  it('a lane stamps the day ONLY after a successful run, not after a budget trip', async () => {
    const kv = new Map<string, string>();
    const env = laneEnv(kv);
    // Budget tripped: stamp must NOT be set so next tick retries.
    mocks.isD1RowBudgetExceeded.mockResolvedValue(true);
    await maybeRunDailySnapshotJob(env, DAY);
    expect(kv.get('jobs:daily:lastok:snapshot')).toBeUndefined();
    // Budget clears: lane runs successfully and stamps the day.
    mocks.isD1RowBudgetExceeded.mockResolvedValue(false);
    expect(await maybeRunDailySnapshotJob(env, DAY)).toBe('ran');
    expect(kv.get('jobs:daily:lastok:snapshot')).toBe(DAY.toISOString().slice(0, 10));
    // Same day, no work: cheap no-op via the stamp.
    expect(await maybeRunDailySnapshotJob(env, DAY)).toBe('stamped');
    expect(mocks.runBulkSnapshot).toHaveBeenCalledTimes(1);
  });

  it('does not stamp the market-data lane when price refresh throws, so the next tick retries', async () => {
    const kv = new Map<string, string>();
    const env = laneEnv(kv);
    const day = new Date('2026-10-15T00:07:00Z');
    mocks.runPriceRefresh.mockRejectedValue(
      new Error(
        'D1 statement error: SQLITE_ERROR: table securities_ref has no column named price_unavailable_reason',
      ),
    );

    expect(await maybeRunDailyMarketDataJobs(env, day)).toBe('error');
    expect(kv.get('jobs:daily:lastok:market-data')).toBeUndefined();
    expect(mocks.runPriceRefresh).toHaveBeenCalledTimes(1);

    mocks.runPriceRefresh.mockResolvedValue({
      hasFmpKey: false,
      fmpCalls: 0,
      errors: [],
      sharePrices: [],
      shareSpx: [],
      aborted: false,
    });
    expect(await maybeRunDailyMarketDataJobs(env, day)).toBe('ran');
    expect(mocks.runPriceRefresh).toHaveBeenCalledTimes(2);
    expect(kv.get('jobs:daily:lastok:market-data')).toBe('2026-10-15');
  });

  const CATCHUP_STATE_KEY = 'jobs:market-data:price-catchup-state';
  const catchUpState = (kv: Map<string, string>) => JSON.parse(kv.get(CATCHUP_STATE_KEY) ?? 'null');

  it('retries prices only when the lane is already stamped but the corpus is behind, bounded per run', async () => {
    const kv = new Map([['jobs:daily:lastok:market-data', '2026-10-15']]);
    const env = laneEnv(kv);
    (env as { DB: unknown }).DB = stickyPriceDb({ d: '2026-10-13' });

    const status = await maybeRunDailyMarketDataJobs(env, new Date('2026-10-15T08:42:00Z'));

    expect(status).toBe('ran');
    expect(mocks.runPriceRefresh).toHaveBeenCalledTimes(1);
    expect(mocks.runPriceRefresh.mock.calls[0][1]).toMatchObject({ max: 301, maxPerMinute: 60, afterCursorSeq: null });
    expect(mocks.runEnrichment).not.toHaveBeenCalled();
    expect(mocks.backfillCurrentPricesFromEod).toHaveBeenCalledTimes(1);
    expect(catchUpState(kv)).toMatchObject({ freshThrough: '2026-10-14', runs: 1, lastRunAt: '2026-10-15T08:42:00.000Z' });

    // 25 minutes later is inside the spacing:  no second walk.
    expect(await maybeRunDailyMarketDataJobs(env, new Date('2026-10-15T09:07:00Z'))).toBe('stamped');
    expect(mocks.runPriceRefresh).toHaveBeenCalledTimes(1);
  });

  it('caps the catch-up pace at the configured ST_PEER_MAX_PER_MINUTE when that is lower', async () => {
    const kv = new Map([['jobs:daily:lastok:market-data', '2026-10-15']]);
    const env = laneEnv(kv);
    (env as { DB: unknown }).DB = stickyPriceDb({ d: '2026-10-13' });
    mocks.resolveSecrets.mockResolvedValue({ ST_PEER_MAX_PER_MINUTE: '30' });

    expect(await maybeRunDailyMarketDataJobs(env, new Date('2026-10-15T08:42:00Z'))).toBe('ran');
    expect(mocks.runPriceRefresh.mock.calls[0][1]).toMatchObject({ maxPerMinute: 30 });
  });

  it('ignores the retired FMP_MAX_PER_MINUTE name', async () => {
    const kv = new Map([['jobs:daily:lastok:market-data', '2026-10-15']]);
    const env = laneEnv(kv);
    (env as { DB: unknown }).DB = stickyPriceDb({ d: '2026-10-13' });
    mocks.resolveSecrets.mockResolvedValue({ FMP_MAX_PER_MINUTE: '30' });

    expect(await maybeRunDailyMarketDataJobs(env, new Date('2026-10-15T08:42:00Z'))).toBe('ran');
    // Not read, so the catch-up keeps its own 60/min default.
    expect(mocks.runPriceRefresh.mock.calls[0][1]).toMatchObject({ maxPerMinute: 60 });
    for (const [, keys] of mocks.resolveSecrets.mock.calls) {
      expect(keys).not.toContain('FMP_MAX_PER_MINUTE');
    }
  });

  it('runs again in later hourly slots while pending shrinks, resuming from the cursor', async () => {
    const kv = new Map([['jobs:daily:lastok:market-data', '2026-10-15']]);
    const env = laneEnv(kv);
    // Each pending read is two first() calls:  corpus date, then the count.
    (env as { DB: unknown }).DB = priceProbeDb([
      { d: '2026-10-14' }, { n: 1427 }, // run 1 before
      { d: '2026-10-14' }, { n: 1130 }, // run 1 after
      { d: '2026-10-14' }, { n: 1130 }, // run 2 before
      { d: '2026-10-14' }, { n: 830 }, // run 2 after
    ]);
    mocks.runPriceRefresh.mockResolvedValue({
      aborted: false, errors: [], sharePrices: [], shareSpx: [], lastCursorSeq: 500, reachedEndOfPending: false,
    });

    expect(await maybeRunDailyMarketDataJobs(env, new Date('2026-10-15T13:07:00Z'))).toBe('ran');
    expect(await maybeRunDailyMarketDataJobs(env, new Date('2026-10-15T14:07:00Z'))).toBe('ran');
    expect(mocks.runPriceRefresh).toHaveBeenCalledTimes(2);
    expect(mocks.runPriceRefresh.mock.calls[1][1]).toMatchObject({ afterCursorSeq: 500 });
    expect(catchUpState(kv)).toMatchObject({ runs: 2, noProgressRuns: 0, cursorSeq: 500 });
    // The NULL-only EOD -> current-price repair runs on the first catch-up only.
    expect(mocks.backfillCurrentPricesFromEod).toHaveBeenCalledTimes(1);
  });

  it('parks for the session after two catch-ups with no progress', async () => {
    const kv = new Map([['jobs:daily:lastok:market-data', '2026-10-15']]);
    const env = laneEnv(kv);
    (env as { DB: unknown }).DB = stickyPriceDb({ d: '2026-10-13' });

    expect(await maybeRunDailyMarketDataJobs(env, new Date('2026-10-15T08:07:00Z'))).toBe('ran');
    expect(await maybeRunDailyMarketDataJobs(env, new Date('2026-10-15T09:07:00Z'))).toBe('ran');
    expect(await maybeRunDailyMarketDataJobs(env, new Date('2026-10-15T10:07:00Z'))).toBe('stamped');
    expect(await maybeRunDailyMarketDataJobs(env, new Date('2026-10-15T15:07:00Z'))).toBe('stamped');
    expect(mocks.runPriceRefresh).toHaveBeenCalledTimes(2);
    expect(catchUpState(kv)).toMatchObject({ runs: 2, noProgressRuns: 2 });
  });

  it('does not park on aborted runs (a 429 says nothing about coverage), but they spend the run budget', async () => {
    const kv = new Map([['jobs:daily:lastok:market-data', '2026-10-15']]);
    const env = laneEnv(kv);
    (env as { DB: unknown }).DB = stickyPriceDb({ d: '2026-10-13' });
    mocks.runPriceRefresh.mockResolvedValue({ aborted: true, errors: [], sharePrices: [], shareSpx: [] });

    for (const h of ['08', '09', '10']) {
      expect(await maybeRunDailyMarketDataJobs(env, new Date(`2026-10-15T${h}:07:00Z`))).toBe('error');
    }
    expect(catchUpState(kv)).toMatchObject({ runs: 3, noProgressRuns: 0 });
  });

  it('does not park or spend the session budget on catch-up runs where ST never engaged (503 outage)', async () => {
    const kv = new Map([['jobs:daily:lastok:market-data', '2026-10-15']]);
    const env = laneEnv(kv);
    (env as { DB: unknown }).DB = stickyPriceDb({ d: '2026-10-13' });
    // The outage signature: the refresh completes (a 503 is non-fatal per
    // ticker), prices nothing, and records provider errors.
    mocks.runPriceRefresh.mockResolvedValue({
      aborted: false, tickersPriced: 0,
      errors: ['spx: PEER_HTTP_503', 'ASGN: PEER_HTTP_503'],
      sharePrices: [], shareSpx: [], lastCursorSeq: null, reachedEndOfPending: false,
    });

    // Three hourly slots during the outage: each run executes (spacing is
    // honored) but none parks the session or spends its run budget.
    for (const h of ['08', '09', '10']) {
      expect(await maybeRunDailyMarketDataJobs(env, new Date(`2026-10-15T${h}:07:00Z`))).toBe('ran');
    }
    expect(mocks.runPriceRefresh).toHaveBeenCalledTimes(3);
    expect(catchUpState(kv)).toMatchObject({ runs: 0, noProgressRuns: 0, attempts: 3, lastRunAt: '2026-10-15T10:07:00.000Z' });

    // A slot inside the spacing still does not walk.
    expect(await maybeRunDailyMarketDataJobs(env, new Date('2026-10-15T10:32:00Z'))).toBe('stamped');
    expect(mocks.runPriceRefresh).toHaveBeenCalledTimes(3);

    // ST recovers: the next due slot drains immediately — it is not gated by
    // a park or a spent budget — and engaged runs spend budget as before.
    mocks.runPriceRefresh.mockResolvedValue({
      aborted: false, tickersPriced: 300, errors: [],
      sharePrices: [], shareSpx: [], lastCursorSeq: 500, reachedEndOfPending: false,
    });
    expect(await maybeRunDailyMarketDataJobs(env, new Date('2026-10-15T11:07:00Z'))).toBe('ran');
    expect(mocks.runPriceRefresh).toHaveBeenCalledTimes(4);
    expect(mocks.runPriceRefresh.mock.calls[3][1]).toMatchObject({ max: 301 });
    expect(catchUpState(kv)).toMatchObject({ runs: 1, noProgressRuns: 1, attempts: 4 });
  });

  it('counts zero-priced runs with ticker-level errors as engaged:  they spend the budget and park', async () => {
    const kv = new Map([['jobs:daily:lastok:market-data', '2026-10-15']]);
    const env = laneEnv(kv);
    (env as { DB: unknown }).DB = stickyPriceDb({ d: '2026-10-13' });
    // ST engaged and answered, but every attempt failed at the ticker level
    // (no provider-level error in the run) — that is information about the
    // pending set, not an outage, so the normal park and budget apply.
    mocks.runPriceRefresh.mockResolvedValue({
      aborted: false, tickersPriced: 0,
      errors: ['ASGN: unexpected payload shape', 'XYZ: no series available'],
      sharePrices: [], shareSpx: [], lastCursorSeq: null, reachedEndOfPending: false,
    });

    expect(await maybeRunDailyMarketDataJobs(env, new Date('2026-10-15T08:07:00Z'))).toBe('ran');
    expect(await maybeRunDailyMarketDataJobs(env, new Date('2026-10-15T09:07:00Z'))).toBe('ran');
    expect(await maybeRunDailyMarketDataJobs(env, new Date('2026-10-15T10:07:00Z'))).toBe('stamped');
    expect(mocks.runPriceRefresh).toHaveBeenCalledTimes(2);
    expect(catchUpState(kv)).toMatchObject({ runs: 2, noProgressRuns: 2, attempts: 2 });
  });

  it('stops walking at the per-session attempt cap even when no run ever spent the budget', async () => {
    const kv = new Map([
      ['jobs:daily:lastok:market-data', '2026-10-15'],
      [CATCHUP_STATE_KEY, JSON.stringify({ freshThrough: '2026-10-14', runs: 0, attempts: 24, lastRunAt: '2026-10-15T14:07:00Z', noProgressRuns: 0, cursorSeq: null })],
    ]);
    const env = laneEnv(kv);
    (env as { DB: unknown }).DB = stickyPriceDb({ d: '2026-10-13' });

    expect(await maybeRunDailyMarketDataJobs(env, new Date('2026-10-15T20:07:00Z'))).toBe('stamped');
    expect(mocks.runPriceRefresh).not.toHaveBeenCalled();
  });

  it('stops at the per-session run cap, and a new freshThrough session starts over', async () => {
    const kv = new Map([
      ['jobs:daily:lastok:market-data', '2026-10-15'],
      [CATCHUP_STATE_KEY, JSON.stringify({ freshThrough: '2026-10-14', runs: 8, lastRunAt: '2026-10-15T14:07:00Z', noProgressRuns: 0, cursorSeq: 42 })],
    ]);
    const env = laneEnv(kv);
    (env as { DB: unknown }).DB = stickyPriceDb({ d: '2026-10-13' });

    expect(await maybeRunDailyMarketDataJobs(env, new Date('2026-10-15T20:07:00Z'))).toBe('stamped');
    expect(mocks.runPriceRefresh).not.toHaveBeenCalled();

    // 04:07Z on 10-16 is past midnight ET, so freshThrough rolls to 10-15.
    kv.set('jobs:daily:lastok:market-data', '2026-10-16');
    expect(await maybeRunDailyMarketDataJobs(env, new Date('2026-10-16T04:07:00Z'))).toBe('ran');
    expect(mocks.runPriceRefresh.mock.calls[0][1]).toMatchObject({ afterCursorSeq: null });
    expect(catchUpState(kv)).toMatchObject({ freshThrough: '2026-10-15', runs: 1 });
  });

  it('resumes a weekend tail on a new ET day even when Friday spent the whole run budget', async () => {
    // The 2026-11-07 incident:  freshThrough is Friday 2026-11-06 and does
    // not roll until Tuesday, but the run budget belonged to Friday's ET
    // day — Saturday's tick gets a fresh budget and resumes from the
    // cursor instead of staying session-capped all weekend.
    const kv = new Map([
      ['jobs:daily:lastok:market-data', '2026-11-07'],
      [CATCHUP_STATE_KEY, JSON.stringify({
        freshThrough: '2026-11-06', runs: 8, attempts: 8,
        lastRunAt: '2026-11-07T12:17:00.000Z', noProgressRuns: 0,
        cursorSeq: 102624, budgetDay: '2026-11-06',
      })],
    ]);
    const env = laneEnv(kv);
    (env as { DB: unknown }).DB = stickyPriceDb({ d: '2026-11-05' });

    expect(await maybeRunDailyMarketDataJobs(env, new Date('2026-11-07T14:07:00Z'))).toBe('ran');
    expect(mocks.runPriceRefresh).toHaveBeenCalledTimes(1);
    expect(mocks.runPriceRefresh.mock.calls[0][1]).toMatchObject({ afterCursorSeq: 102624 });
    expect(catchUpState(kv)).toMatchObject({ freshThrough: '2026-11-06', runs: 1, budgetDay: '2026-11-07', cursorSeq: 102624 });
  });

  it('rolls a pre-budgetDay legacy state spent on an earlier ET day', async () => {
    // The state KV actually held at the incident: written by the code before
    // this field existed, so no budgetDay, runs at the cap.
    const kv = new Map([
      ['jobs:daily:lastok:market-data', '2026-11-08'],
      [CATCHUP_STATE_KEY, JSON.stringify({
        freshThrough: '2026-11-06', runs: 8, attempts: 8,
        lastRunAt: '2026-11-07T12:17:00.000Z', noProgressRuns: 0,
        cursorSeq: 102624,
      })],
    ]);
    const env = laneEnv(kv);
    (env as { DB: unknown }).DB = stickyPriceDb({ d: '2026-11-05' });

    expect(await maybeRunDailyMarketDataJobs(env, new Date('2026-11-08T14:07:00Z'))).toBe('ran');
    expect(mocks.runPriceRefresh.mock.calls[0][1]).toMatchObject({ afterCursorSeq: 102624 });
    expect(catchUpState(kv)).toMatchObject({ runs: 1, budgetDay: '2026-11-08', cursorSeq: 102624 });
  });

  it('skips a catch-up when the D1 budget is spent, and spaces out a retry after an aborted one', async () => {
    const kv = new Map([['jobs:daily:lastok:market-data', '2026-10-15']]);
    const env = laneEnv(kv);
    (env as { DB: unknown }).DB = stickyPriceDb({ d: '2026-10-13' });
    const now = new Date('2026-10-15T08:42:00Z');
    mocks.isD1RowBudgetExceeded.mockResolvedValue(true);

    expect(await maybeRunDailyMarketDataJobs(env, now)).toBe('budget');
    expect(mocks.runPriceRefresh).not.toHaveBeenCalled();
    expect(kv.has(CATCHUP_STATE_KEY)).toBe(false);

    mocks.isD1RowBudgetExceeded.mockResolvedValue(false);
    mocks.runPriceRefresh.mockResolvedValueOnce({ aborted: true, errors: [], sharePrices: [], shareSpx: [] });
    expect(await maybeRunDailyMarketDataJobs(env, now)).toBe('error');
    expect(catchUpState(kv)).toMatchObject({ runs: 1 });

    // A 429 abort must not retry on the very next tick.
    expect(await maybeRunDailyMarketDataJobs(env, new Date('2026-10-15T09:07:00Z'))).toBe('stamped');
    expect(mocks.runPriceRefresh).toHaveBeenCalledTimes(1);

    mocks.runPriceRefresh.mockRejectedValueOnce(new Error('boom'));
    expect(await maybeRunDailyMarketDataJobs(env, new Date('2026-10-15T09:42:00Z'))).toBe('error');
    expect(catchUpState(kv)).toMatchObject({ runs: 2 });
  });

  it('does not walk prices when the catch-up state cannot be read', async () => {
    const env = laneEnv(new Map([['jobs:daily:lastok:market-data', '2026-10-15']]));
    const kv = env.CONFIG_KV as unknown as { get: (k: string) => Promise<string | null> };
    const realGet = kv.get;
    kv.get = async (key: string) => {
      if (key === CATCHUP_STATE_KEY) throw new Error('kv down');
      return realGet(key);
    };
    (env as { DB: unknown }).DB = stickyPriceDb({ d: '2026-10-13' });

    expect(await maybeRunDailyMarketDataJobs(env, new Date('2026-10-15T08:42:00Z'))).toBe('stamped');
    expect(mocks.runPriceRefresh).not.toHaveBeenCalled();
  });

  it('runs the not-covered re-check from the stamped fast path, so an aborted one retries the same day', async () => {
    const kv = new Map([
      ['jobs:daily:lastok:market-data', '2026-10-15'],
    ]);
    const env = laneEnv(kv);

    expect(await maybeRunDailyMarketDataJobs(env, new Date('2026-10-15T09:07:00Z'))).toBe('stamped');
    // No price provider in this env, so the re-check is a clean no-op and stamps its own lane.
    expect(kv.get('jobs:daily:lastok:market-data-not-covered-recheck')).toBe('2026-10-15');
    expect(mocks.runPriceRefresh).not.toHaveBeenCalled();
  });

  it('stays stamped when the corpus is current and the pending tail is small', async () => {
    const kv = new Map([['jobs:daily:lastok:market-data', '2026-10-15']]);
    const env = laneEnv(kv);
    (env as { DB: unknown }).DB = priceProbeDb([{ d: '2026-10-14' }, { n: 2 }]);

    const status = await maybeRunDailyMarketDataJobs(env, new Date('2026-10-15T08:42:00Z'));

    expect(status).toBe('stamped');
    expect(mocks.runPriceRefresh).not.toHaveBeenCalled();
    expect(mocks.runEnrichment).not.toHaveBeenCalled();
  });

  it('combined wrapper runs all four lanes exactly once on a fresh day', async () => {
    await maybeRunDailyJobs(laneEnv(), DAY);
    expect(mocks.runEnrichment).toHaveBeenCalledTimes(1);
    expect(mocks.backfillCurrentPricesFromEod).toHaveBeenCalledTimes(1);
    expect(mocks.runPriceRefresh).toHaveBeenCalledTimes(1);
    expect(mocks.runBulkSnapshot).toHaveBeenCalledTimes(1);
    expect(mocks.runIdentitySync).toHaveBeenCalledTimes(1);
    expect(mocks.runPhotoEnrichment).toHaveBeenCalledTimes(1);
    expect(mocks.runCommitteeSync).toHaveBeenCalledTimes(1);
    expect(mocks.runTickerBackfill).toHaveBeenCalledTimes(1);
    const sqls = mocks.dbRun.mock.calls.map(([, sql]) => sql as string);
    for (const policy of RETENTION_POLICIES) {
      expect(sqls.some((s) => s.includes(`DELETE FROM ${policy.table}`))).toBe(true);
    }
  });
});

describe('runHourlyEnrichmentSlice', () => {
  function sliceEnv(kv: Map<string, string> = new Map()): Env {
    return {
      CONFIG_KV: {
        async get(key: string) {
          return kv.get(key) ?? null;
        },
        async put(key: string, value: string) {
          kv.set(key, value);
        },
      },
    } as unknown as Env;
  }
  const DAY = new Date('2026-08-01T12:47:00Z');

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveSecrets.mockResolvedValue({});
    mocks.isD1RowBudgetExceeded.mockResolvedValue(false);
    mocks.runEnrichment.mockResolvedValue({
      hasFmpKey: true, dailyCap: 5000, fmpCalls: 10, errors: [], shareRefs: [], scanned: 50, enriched: 40,
      budgetRemaining: 4000,
    });
    mocks.shareWithPeer.mockResolvedValue({ sent: false, reason: 'not configured' });
  });

  it('has no daily stamp: runs again the same day (daily FMP cap self-limits)', async () => {
    const env = sliceEnv();
    await runHourlyEnrichmentSlice(env, DAY);
    await runHourlyEnrichmentSlice(env, DAY);
    expect(mocks.runEnrichment).toHaveBeenCalledTimes(2);
  });

  it('caps each slice at HOURLY_ENRICHMENT_SLICE_MAX and time-boxes it', async () => {
    mocks.resolveSecrets.mockResolvedValue({ FMP_API_KEY: 'k', FMP_DAILY_CALL_CAP: '100000' });
    await runHourlyEnrichmentSlice(sliceEnv(), DAY);
    expect(mocks.runEnrichment).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ max: HOURLY_ENRICHMENT_SLICE_MAX, deadlineMs: HOURLY_ENRICHMENT_SLICE_DEADLINE_MS }),
    );
  });

  it('uses the slice cap even when an FMP key and a spent day counter are present', async () => {
    mocks.resolveSecrets.mockResolvedValue({ FMP_API_KEY: 'k', FMP_DAILY_CALL_CAP: '1000' });
    await runHourlyEnrichmentSlice(sliceEnv(), DAY);
    expect(mocks.runEnrichment).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ max: HOURLY_ENRICHMENT_SLICE_MAX }),
    );
  });

  it('shares freshly enriched refs to the peer (delta only)', async () => {
    mocks.runEnrichment.mockResolvedValue({
      hasFmpKey: true, dailyCap: 5000, fmpCalls: 3, errors: [],
      shareRefs: [{ ticker: 'AAPL' } as never], scanned: 5, enriched: 1, budgetRemaining: 4990,
    });
    const r = await runHourlyEnrichmentSlice(sliceEnv(), DAY);
    expect(mocks.shareWithPeer).toHaveBeenCalledWith(expect.anything(), { refs: [{ ticker: 'AAPL' }] });
    expect(r.enriched).toBe(1);
    expect(r.remainingBacklog).toBe(false);
  });
});
