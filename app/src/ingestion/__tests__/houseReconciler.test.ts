import { HouseIndexNotPublishedError } from '../houseIndexErrors.ts';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Env } from '../../shared/types.ts';

const mocks = vi.hoisted(() => ({
  fetchHouseIndex: vi.fn(),
  dbAll: vi.fn(),
  dbRun: vi.fn(),
  notifyAdmin: vi.fn(),
  insertFilingIfNew: vi.fn(),
}));

vi.mock('../houseSource', () => ({
  fetchHouseIndex: mocks.fetchHouseIndex,
  pollHouseLiveSearch: vi.fn(async () => []),
}));

vi.mock('../../shared/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../shared/db.ts')>()),
  all: mocks.dbAll,
  run: mocks.dbRun,
}));

vi.mock('../../alerts/notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../alerts/notify.ts')>()),
  notifyAdmin: mocks.notifyAdmin,
}));

vi.mock('../watcher', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../watcher.ts')>()),
  insertFilingIfNew: mocks.insertFilingIfNew,
}));

import { runHouseReconciler, houseReconcilerScope } from '../houseReconciler.ts';

function fakeEnv(): Env {
  const kv = new Map<string, string>();
  return {
    DB: {},
    CONFIG_KV: {
      async get(key: string) { return kv.get(key) ?? null; },
      async put(key: string, value: string) { kv.set(key, value); },
      async delete(key: string) { kv.delete(key); },
    },
  } as unknown as Env;
}

interface BulkEntry {
  pipelineDocId: string;
  isPtr: boolean;
  filingDate: string;
  sourceUrl: string;
  first: string;
  last: string;
}

interface DbRow {
  doc_id: string;
  filed_date: string;
  source_url: string;
  ingest_status: string;
}

// Fri Jan 1, 2027, 5:01 AM UTC = 12:01 AM ET — the first watcher tick and
// the first daily-lane window after the year rolls over.
const NEW_YEAR_NOW = new Date('2027-01-01T05:01:00.000Z');

// A December filing that exists ONLY in the 2026 index after ET midnight.
const DEC_BULK: BulkEntry = {
  pipelineDocId: 'H-2026-30000001',
  isPtr: true,
  filingDate: '12/30/2026',
  sourceUrl: 'https://example.test/30000001.pdf',
  first: 'Jane',
  last: 'Smith',
};
const DEC_DB: DbRow = {
  doc_id: 'H-2026-30000001',
  filed_date: '2026-12-30',
  source_url: 'https://example.test/30000001.pdf',
  ingest_status: 'complete',
};

function dbByYear(rows: Record<string, DbRow[]>) {
  mocks.dbAll.mockImplementation(async (_db: unknown, _sql: string, params: unknown[]) => {
    return rows[String(params[0])] ?? [];
  });
}

describe('runHouseReconciler — New Year overlap (CT-1562)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.dbRun.mockResolvedValue({ meta: { changes: 1 } });
    mocks.notifyAdmin.mockResolvedValue(undefined);
    mocks.insertFilingIfNew.mockResolvedValue('inserted');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  it('prior-year index fails once then recovers: run stays incomplete, no false orphan, then reconciles clean', async () => {
    const env = fakeEnv();
    dbByYear({ '2026': [DEC_DB], '2027': [] });

    let priorFetches = 0;
    mocks.fetchHouseIndex.mockImplementation(async (year: number) => {
      if (year === 2027) return [] as BulkEntry[];
      if (year === 2026) {
        priorFetches += 1;
        if (priorFetches === 1) throw new Error('house bulk zip 2026FD.zip -> HTTP 500');
        return [DEC_BULK];
      }
      throw new Error(`unexpected year ${year}`);
    });

    // Run 1: the 2027 (current) archive succeeds; the 2026 archive fails.
    // The run must be INCOMPLETE — and while the 2026 index is unavailable,
    // the Dec filing in the DB must NOT be reported as orphaned (no
    // discrepancy receipt of any kind may be drawn from a missing index).
    await expect(runHouseReconciler(env, NEW_YEAR_NOW)).rejects.toThrow(/incomplete/);
    expect(mocks.fetchHouseIndex.mock.calls.map((c) => c[0])).toEqual([2027, 2026]);
    expect(mocks.dbRun).not.toHaveBeenCalled();
    expect(mocks.notifyAdmin).not.toHaveBeenCalled();
    expect(mocks.insertFilingIfNew).not.toHaveBeenCalled();

    // Run 2 (next lane retry): the 2026 archive recovers and contains the
    // Dec filing, which matches the DB row — the run completes clean.
    await expect(runHouseReconciler(env, NEW_YEAR_NOW)).resolves.toBeUndefined();
    expect(mocks.fetchHouseIndex.mock.calls.map((c) => c[0])).toEqual([2027, 2026, 2027, 2026]);
    expect(mocks.dbRun).not.toHaveBeenCalled();
    expect(mocks.notifyAdmin).not.toHaveBeenCalled();
    expect(mocks.insertFilingIfNew).not.toHaveBeenCalled();
  });

  it('skips (does not fail) the current year when its ZIP is not published yet in January', async () => {
    const env = fakeEnv();
    dbByYear({ '2026': [DEC_DB], '2027': [] });
    mocks.fetchHouseIndex.mockImplementation(async (year: number) => {
      if (year === 2027) throw new HouseIndexNotPublishedError('2027', 'https://x/2027FD.ZIP');
      return [DEC_BULK];
    });
    vi.spyOn(console, 'info').mockImplementation(() => {});
    await expect(runHouseReconciler(env, NEW_YEAR_NOW)).resolves.toBeUndefined();
    expect(mocks.fetchHouseIndex.mock.calls.map((c) => c[0])).toEqual([2027, 2026]);
    expect(mocks.notifyAdmin).not.toHaveBeenCalled();
  });

  it('backstops a missed December filing once the prior-year index is available', async () => {
    const env = fakeEnv();
    // The Dec filing is in the 2026 index but NOT in the DB.
    dbByYear({ '2026': [], '2027': [] });
    mocks.fetchHouseIndex.mockImplementation(async (year: number) =>
      year === 2026 ? [DEC_BULK] : ([] as BulkEntry[]),
    );

    await expect(runHouseReconciler(env, NEW_YEAR_NOW)).resolves.toBeUndefined();

    expect(mocks.fetchHouseIndex.mock.calls.map((c) => c[0])).toEqual([2027, 2026]);
    expect(mocks.insertFilingIfNew).toHaveBeenCalledTimes(1);
    expect(mocks.insertFilingIfNew).toHaveBeenCalledWith(
      env,
      expect.objectContaining({ docId: 'H-2026-30000001', chamber: 'house' }),
      NEW_YEAR_NOW.toISOString(),
    );
  });

  it('a deferred recovery is not a durable enqueue: reported distinctly, run stays incomplete', async () => {
    const env = fakeEnv();
    // The Dec filing is in the 2026 index but NOT in the DB, and the
    // recovery insert comes back 'deferred' (write-governor cap — nothing
    // was written), so the filing is still outstanding.
    dbByYear({ '2026': [], '2027': [] });
    mocks.fetchHouseIndex.mockImplementation(async (year: number) =>
      year === 2026 ? [DEC_BULK] : ([] as BulkEntry[]),
    );
    mocks.insertFilingIfNew.mockResolvedValue('deferred');

    await expect(runHouseReconciler(env, NEW_YEAR_NOW)).rejects.toThrow(/incomplete.*recovery outstanding/);

    // The discrepancy receipt distinguishes the deferred recovery from a
    // durable enqueue instead of folding it into "missed, handled".
    const report = mocks.dbRun.mock.calls
      .map((c) => (c[2] as unknown[])[5])
      .join('\n');
    expect(report).toContain('Missed: 1 filings');
    expect(report).toContain('Recovery deferred (not enqueued): 1 filings');
    expect(mocks.notifyAdmin).toHaveBeenCalled();
  });

  it('a failed recovery insert is not a durable enqueue: reported distinctly, run stays incomplete', async () => {
    const env = fakeEnv();
    dbByYear({ '2026': [], '2027': [] });
    mocks.fetchHouseIndex.mockImplementation(async (year: number) =>
      year === 2026 ? [DEC_BULK] : ([] as BulkEntry[]),
    );
    mocks.insertFilingIfNew.mockRejectedValue(new Error('D1 write failed'));

    await expect(runHouseReconciler(env, NEW_YEAR_NOW)).rejects.toThrow(/incomplete.*recovery outstanding/);

    const report = mocks.dbRun.mock.calls
      .map((c) => (c[2] as unknown[])[5])
      .join('\n');
    expect(report).toContain('Missed: 1 filings');
    expect(report).toContain('Recovery failed (not enqueued): 1 filings');
  });

  it('outside the overlap window only the current ET year is reconciled', async () => {
    const env = fakeEnv();
    dbByYear({ '2026': [], '2027': [] });
    mocks.fetchHouseIndex.mockResolvedValue([] as BulkEntry[]);

    await expect(
      runHouseReconciler(env, new Date('2026-07-10T12:00:00.000Z')),
    ).resolves.toBeUndefined();
    expect(mocks.fetchHouseIndex.mock.calls.map((c) => c[0])).toEqual([2026]);
  });

  it('scope helper pins the three rollover ticks: tick 2 widens, tick 3 shares tick 2\u2019s key', async () => {
    // The receipt key the filer lane stamps (CT-1562). Tick 1 (Jan 1,
    // 00:37 UTC) is still Dec 31 in ET — 2026 only. Tick 2 (05:37 UTC)
    // is the first moment of ET Jan 1 — the scope widens to 2027+2026
    // and the key changes, so a receipt stamped at tick 1 cannot stand
    // in for it. Tick 3 (Jan 2, 00:37 UTC) is ET Jan 1 again — the same
    // key as tick 2, so the wider comparison, once run at tick 2, is
    // not re-run: both archives are in ET Jan 1's comparison.
    const env = fakeEnv();
    await expect(houseReconcilerScope(env, new Date('2027-01-01T00:37:00.000Z'))).resolves.toEqual({
      etDate: '2026-12-31',
      years: [2026],
      key: '2026-12-31|2026',
    });
    await expect(houseReconcilerScope(env, new Date('2027-01-01T05:37:00.000Z'))).resolves.toEqual({
      etDate: '2027-01-01',
      years: [2027, 2026],
      key: '2027-01-01|2026,2027',
    });
    await expect(houseReconcilerScope(env, new Date('2027-01-02T00:37:00.000Z'))).resolves.toEqual({
      etDate: '2027-01-01',
      years: [2027, 2026],
      key: '2027-01-01|2026,2027',
    });
    // Window close: ET Jan 15 is past the default 14-day overlap, so
    // the prior year leaves the scope and the key changes again.
    await expect(houseReconcilerScope(env, new Date('2027-01-15T05:37:00.000Z'))).resolves.toEqual({
      etDate: '2027-01-15',
      years: [2027],
      key: '2027-01-15|2027',
    });
  });

  it('a current-year index failure fails the run (no silent clean bill)', async () => {
    const env = fakeEnv();
    dbByYear({ '2026': [] });
    mocks.fetchHouseIndex.mockRejectedValue(new Error('house bulk zip -> fetch failed'));

    await expect(
      runHouseReconciler(env, new Date('2026-07-10T12:00:00.000Z')),
    ).rejects.toThrow(/incomplete/);
    expect(mocks.dbRun).not.toHaveBeenCalled();
    expect(mocks.notifyAdmin).not.toHaveBeenCalled();
  });
});
