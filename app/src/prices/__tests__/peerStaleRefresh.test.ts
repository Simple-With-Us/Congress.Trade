/**
 * End-to-end: strict peer client HTTP 502 stale bodies surface as st_peer_stale_hits
 * in runPriceRefresh (not bare PEER_HTTP_502 markers).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../shared/types.ts';
import { lastTradingDay, parsePeerStaleHitCount, runPriceRefresh } from '../service.ts';
import { d1OnlyEnv, openMigratedD1, type SqliteDatabase } from './sqliteD1.ts';

vi.mock('../../shared/pace.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../shared/pace.ts')>()),
  getSharedStPeerPacer: () => async () => {},
}));

vi.mock('../../secrets/infisical', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../secrets/infisical')>()),
  resolveSecrets: vi.fn(async () => ({})),
}));

vi.mock('../../enrichment/service.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../enrichment/service.ts')>();
  return { ...actual, hasConfiguredKeyedEnrichmentProvider: vi.fn(async () => false) };
});

const NOW = new Date('2026-10-23T15:00:00.000Z');
const FRESH_THROUGH = lastTradingDay(NOW);

let db: SqliteDatabase;
let env: Env;
let close: () => void;
let restoreFetch: (() => void) | undefined;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  const opened = await openMigratedD1();
  db = opened.db;
  close = opened.close;
  env = {
    ...d1OnlyEnv(opened.d1),
    APP_B_IMPORT_URL: 'https://socratic.trade',
    APP_B_INGEST_TOKEN: 'test-peer-token',
  } as Env;
});

afterEach(() => {
  restoreFetch?.();
  restoreFetch = undefined;
  vi.useRealTimers();
  close();
});

function seedTrade(id: string, ticker: string): void {
  db.prepare(
    `INSERT INTO transactions (id, ticker, tx_date, source, asset_type, created_at)
     VALUES (?, ?, '2026-01-05', 'primary', 'ST', '2026-01-05T00:00:00Z')`,
  ).run(id, ticker);
}

function seedFreshCorpus(): void {
  seedTrade('t-corp', 'CORP');
  db.prepare(
    `INSERT INTO securities_ref (ticker, latest_price_date, price_checked_at, price_unavailable)
     VALUES ('CORP', ?, '2000-01-01T00:00:00Z', 0)`,
  ).run(FRESH_THROUGH);
  db.prepare('INSERT INTO price_eod (ticker, date, close) VALUES (?, ?, 10)').run('CORP', FRESH_THROUGH);
}

describe('runPriceRefresh — HTTP 502 stale via real peer client', () => {
  it('records st_peer_stale_hits instead of PEER_HTTP_502 when ST returns stale JSON', async () => {
    seedFreshCorpus();
    seedTrade('t-otc', 'AAIGF');
    const globalFetch = globalThis.fetch;
    restoreFetch = () => {
      globalThis.fetch = globalFetch;
    };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/market/spx')) {
        return new Response(JSON.stringify({ closes: [{ date: FRESH_THROUGH, close: 5000 }] }), { status: 200 });
      }
      if (url.includes('/api/market/prices/AAIGF')) {
        return new Response(JSON.stringify({ error: 'stale', closes: [{ date: FRESH_THROUGH, close: 12.5 }] }), {
          status: 502,
        });
      }
      return new Response(JSON.stringify({ closes: [] }), { status: 200 });
    }) as typeof fetch;

    await runPriceRefresh(env, { max: 10 });

    const row = db
      .prepare('SELECT price_unavailable, price_unavailable_reason FROM securities_ref WHERE ticker = ?')
      .get('AAIGF') as { price_unavailable: number; price_unavailable_reason: string | null };
    expect(row).toBeDefined();
    expect(parsePeerStaleHitCount(row.price_unavailable_reason)).toBe(1);
    expect(row.price_unavailable_reason ?? '').not.toContain('PEER_HTTP_502');
    expect(row.price_unavailable).toBe(0);
  });
});