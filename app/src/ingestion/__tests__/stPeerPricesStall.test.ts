import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PIPELINE_STALL_HOURS,
  readPipelineStallHours,
  sweepPipelineStallAlerts,
} from '../pipelineLoudAlerts.ts';
import { openMigratedD1, type SqliteDatabase } from '../../prices/__tests__/sqliteD1.ts';
import { PRICE_DRAIN_LAST_PROGRESS_KEY } from '../../prices/peerPriceDrainProgress.ts';
import type { Env } from '../../shared/types.ts';

vi.mock('../reviewQueueNotify.ts', () => ({
  notifyReviewQueuePublisher: vi.fn(async () => {}),
  notifyPipelineStallPublisher: vi.fn(async () => {}),
}));

vi.mock('../../deno/sentry.ts', () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));

vi.mock('../ogeSource.ts', () => ({
  ogeWatchEnabled: vi.fn(async () => false),
}));

vi.mock('../../enrichment/service.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../enrichment/service.ts')>();
  return {
    ...actual,
    hasConfiguredKeyedEnrichmentProvider: vi.fn(async () => true),
  };
});

vi.mock('../../secrets/infisical.ts', () => ({
  resolveSecrets: vi.fn(async () => ({})),
}));

vi.mock('../../delivery/targetCircuit.ts', () => ({
  targetKeyForUrl: vi.fn(() => null),
  checkTargetCircuit: vi.fn(async () => ({ allowed: true, probe: false })),
}));

vi.mock('../../shared/pipelineHealth.ts', () => ({
  checkPipelineHealth: vi.fn(async () => ({ status: 'ok', checks: [] })),
  collectEmptyFetchHandoffCheck: vi.fn(async () => ({
    check: { id: 'empty_fetch_handoff', status: 'ok', detail: 'none', value: 0 },
    wakeDocId: null,
  })),
}));

let db: SqliteDatabase;
let d1: D1Database;
let close: () => void;

beforeEach(async () => {
  vi.clearAllMocks();
  const opened = await openMigratedD1();
  db = opened.db;
  d1 = opened.d1;
  close = opened.close;
});
afterEach(() => close());

function seedTrade(ticker: string): void {
  db.prepare(
    `INSERT INTO transactions (id, ticker, tx_date, source, created_at)
     VALUES (?, ?, '2026-01-05', 'primary', '2026-01-05T00:00:00Z')`,
  ).run(`tx-${ticker}`, ticker);
}

function envWithDb(kvStore?: Map<string, string>): Env {
  return { DB: d1, CONFIG_KV: createKv(kvStore) } as Env;
}

function createKv(initial?: Map<string, string>) {
  const store = initial ?? new Map<string, string>();
  return {
    get: async (key: string) => {
      const raw = store.get(key);
      if (raw === undefined) return null;
      if (key === PRICE_DRAIN_LAST_PROGRESS_KEY) return raw;
      try {
        return JSON.parse(raw);
      } catch {
        return raw;
      }
    },
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    delete: async (key: string) => {
      store.delete(key);
    },
  };
}

describe('st_peer_prices stall detector', () => {
  it('readPipelineStallHours defaults st_peer_prices to the general 6h window', () => {
    expect(readPipelineStallHours({} as Env, 'st_peer_prices')).toBe(DEFAULT_PIPELINE_STALL_HOURS);
    expect(readPipelineStallHours({} as Env, 'senate_fetch_success')).toBe(6);
  });

  it('ignores global price_checked_at when pending tickers were checked recently', async () => {
    seedTrade('FRESHP');
    seedTrade('STUCK');
    const recent = '2026-10-12T14:00:00.000Z';
    const old = '2026-10-01T00:00:00.000Z';
    db.prepare(
      `INSERT INTO securities_ref (ticker, latest_price_date, price_checked_at, source)
       VALUES ('FRESHP', '2026-10-10', ?, 'socratic'),
              ('STUCK', NULL, ?, 'socratic'),
              ('DONE', '2026-10-11', ?, 'socratic')`,
    ).run(recent, recent, old);

    const kv = new Map([
      [PRICE_DRAIN_LAST_PROGRESS_KEY, '2026-10-12T14:00:00.000Z'],
    ]);
    const now = new Date('2026-10-12T18:00:00.000Z');
    const result = await sweepPipelineStallAlerts(envWithDb(kv), now);
    expect(result.evaluated).toContain('st_peer_prices');
    expect(result.alerted).not.toContain('st_peer_prices');
  });

  it('alerts with pending ticker sample when pending set is idle beyond threshold', async () => {
    const { captureMessage } = await import('../../deno/sentry.ts');
    for (let i = 1; i <= 6; i++) seedTrade(`JUNK${i}`);
    const stale = '2026-10-01T00:00:00.000Z';
    const stmt = db.prepare(
      `INSERT INTO securities_ref (ticker, price_checked_at, source)
       VALUES (?, ?, 'socratic')`,
    );
    for (let i = 1; i <= 6; i++) stmt.run(`JUNK${i}`, stale);

    const kv = new Map([
      [PRICE_DRAIN_LAST_PROGRESS_KEY, stale],
    ]);
    const now = new Date('2026-10-12T18:00:00.000Z');
    const result = await sweepPipelineStallAlerts(envWithDb(kv), now);
    expect(result.alerted).toContain('st_peer_prices');
    const msg = (captureMessage as ReturnType<typeof vi.fn>).mock.calls.find((c) =>
      String(c[0]).includes('st_peer_prices'),
    );
    expect(msg?.[0]).toContain('JUNK1');
    expect(msg?.[0]).toContain('pending sample');
  });

  it('still stalls when pending tickers have stale bars while corpus MAX is fresh', async () => {
    const { captureMessage } = await import('../../deno/sentry.ts');
    seedTrade('STALE1');
    const staleChecked = '2026-10-01T00:00:00.000Z';
    db.prepare(
      `INSERT INTO securities_ref (ticker, latest_price_date, price_checked_at, source)
       VALUES ('STALE1', '2026-10-01', ?, 'socratic')`,
    ).run(staleChecked);
    seedTrade('FRESH');
    db.prepare(
      `INSERT INTO securities_ref (ticker, latest_price_date, price_checked_at, source)
       VALUES ('FRESH', '2026-10-10', datetime('now'), 'socratic')`,
    ).run();
    db.prepare(
      `INSERT INTO price_eod (ticker, date, close) VALUES ('FRESH', '2026-10-10', 100)`,
    ).run();

    const kv = new Map([
      [PRICE_DRAIN_LAST_PROGRESS_KEY, staleChecked],
    ]);
    const now = new Date('2026-10-12T18:00:00.000Z');
    const result = await sweepPipelineStallAlerts(envWithDb(kv), now);
    expect(result.alerted).toContain('st_peer_prices');
    const msg = (captureMessage as ReturnType<typeof vi.fn>).mock.calls.find((c) =>
      String(c[0]).includes('st_peer_prices'),
    );
    expect(msg?.[0]).toContain('STALE1');
  });

  it('does not stall on a tiny tail when corpus EOD is current through lastTradingDay', async () => {
    seedTrade('TAIL1');
    seedTrade('TAIL2');
    const stale = '2026-10-01T00:00:00.000Z';
    db.prepare(
      `INSERT INTO securities_ref (ticker, price_checked_at, source)
       VALUES ('TAIL1', ?, 'socratic'),
              ('TAIL2', ?, 'socratic')`,
    ).run(stale, stale);
    seedTrade('FRESH');
    db.prepare(
      `INSERT INTO securities_ref (ticker, latest_price_date, price_checked_at, source)
       VALUES ('FRESH', '2026-10-09', datetime('now'), 'socratic')`,
    ).run();
    db.prepare(
      `INSERT INTO price_eod (ticker, date, close) VALUES ('FRESH', '2026-10-09', 100)`,
    ).run();

    const now = new Date('2026-10-12T18:00:00.000Z');
    const result = await sweepPipelineStallAlerts(envWithDb(), now);
    expect(result.evaluated).toContain('st_peer_prices');
    expect(result.alerted).not.toContain('st_peer_prices');
  });

  it('does not stall when pending tickers were never price-checked', async () => {
    seedTrade('NEW1');
    seedTrade('NEW2');
    db.prepare(
      `INSERT INTO securities_ref (ticker, source) VALUES ('NEW1', 'socratic'), ('NEW2', 'socratic')`,
    ).run();

    const kv = new Map([
      [PRICE_DRAIN_LAST_PROGRESS_KEY, '2026-10-12T14:00:00.000Z'],
    ]);
    const now = new Date('2026-10-12T18:00:00.000Z');
    const result = await sweepPipelineStallAlerts(envWithDb(kv), now);
    expect(result.evaluated).toContain('st_peer_prices');
    expect(result.alerted).not.toContain('st_peer_prices');
  });

  it('does not count COMPETITOR-* fixture-only tickers as pending', async () => {
    seedTrade('BHI');
    db.prepare(
      `UPDATE transactions SET doc_id = 'COMPETITOR-synthetic-bhi', source = 'competitor_backfill' WHERE ticker = 'BHI'`,
    ).run();
    db.prepare(
      `INSERT INTO securities_ref (ticker, price_checked_at, source) VALUES ('BHI', datetime('now', '-40 days'), 'socratic')`,
    ).run();

    const now = new Date('2026-10-12T18:00:00.000Z');
    const result = await sweepPipelineStallAlerts(envWithDb(), now);
    expect(result.evaluated).toContain('st_peer_prices');
    expect(result.alerted).not.toContain('st_peer_prices');
  });

  it('does not alert when every pending ticker is on the peer-price exclusion list', async () => {
    const { captureMessage } = await import('../../deno/sentry.ts');
    // Stage-2 (repeat not-found) marks whose 30-day re-check TTL has lapsed:
    // the tickers are pending again for pricing, but they are exclusion-list
    // names and must not produce the stall capture.
    for (let i = 1; i <= 6; i++) seedTrade(`EXCL${i}`);
    const stmt = db.prepare(
      `INSERT INTO securities_ref (ticker, price_unavailable, price_checked_at, price_unavailable_reason, source)
       VALUES (?, 2, '2026-08-01T00:00:00.000Z', 'socratic_no_eod_history', 'socratic')`,
    );
    for (let i = 1; i <= 6; i++) stmt.run(`EXCL${i}`);

    const kv = new Map([
      [PRICE_DRAIN_LAST_PROGRESS_KEY, '2026-10-01T00:00:00.000Z'],
    ]);
    const now = new Date('2026-10-12T18:00:00.000Z');
    const result = await sweepPipelineStallAlerts(envWithDb(kv), now);
    expect(result.evaluated).toContain('st_peer_prices');
    expect(result.alerted).not.toContain('st_peer_prices');
    const msg = (captureMessage as ReturnType<typeof vi.fn>).mock.calls.find((c) =>
      String(c[0]).includes('st_peer_prices'),
    );
    expect(msg).toBeUndefined();
  });

  it('alerts naming only priceable tickers when pending mixes exclusion-list and priceable names', async () => {
    const { captureMessage } = await import('../../deno/sentry.ts');
    seedTrade('EXCL1');
    db.prepare(
      `INSERT INTO securities_ref (ticker, price_unavailable, price_checked_at, price_unavailable_reason, source)
       VALUES ('EXCL1', 2, '2026-08-01T00:00:00.000Z', 'socratic_no_eod_history', 'socratic')`,
    ).run();
    const stale = '2026-10-01T00:00:00.000Z';
    const stmt = db.prepare(
      `INSERT INTO securities_ref (ticker, price_checked_at, source)
       VALUES (?, ?, 'socratic')`,
    );
    for (let i = 1; i <= 5; i++) {
      seedTrade(`REAL${i}`);
      stmt.run(`REAL${i}`, stale);
    }

    const kv = new Map([
      [PRICE_DRAIN_LAST_PROGRESS_KEY, stale],
    ]);
    const now = new Date('2026-10-12T18:00:00.000Z');
    const result = await sweepPipelineStallAlerts(envWithDb(kv), now);
    expect(result.alerted).toContain('st_peer_prices');
    const msg = (captureMessage as ReturnType<typeof vi.fn>).mock.calls.find((c) =>
      String(c[0]).includes('st_peer_prices'),
    );
    expect(msg?.[0]).toContain('REAL1');
    expect(msg?.[0]).not.toContain('EXCL1');
    expect(msg?.[0]).toContain('5 priceable ticker(s)');
    expect(msg?.[0]).toContain('1 exclusion-list ticker(s) omitted');
  });

  it('does not count price_unavailable tickers as pending', async () => {
    seedTrade('GHOST');
    db.prepare(
      `INSERT INTO securities_ref (ticker, price_unavailable, price_checked_at, price_unavailable_reason)
       VALUES ('GHOST', 1, datetime('now'), 'manual_junk')`,
    ).run();

    const now = new Date('2026-10-12T18:00:00.000Z');
    const result = await sweepPipelineStallAlerts(envWithDb(), now);
    expect(result.evaluated).toContain('st_peer_prices');
    expect(result.alerted).not.toContain('st_peer_prices');
  });
});
