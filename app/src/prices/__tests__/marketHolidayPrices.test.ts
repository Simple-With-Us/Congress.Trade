import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../shared/types.ts';

vi.mock('../../enrichment/service.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../enrichment/service.ts')>()),
  hasConfiguredKeyedEnrichmentProvider: vi.fn(async () => true),
}));

import { lastTradingDay, selectTickersNeedingPrices } from '../service.ts';
import { readCorpusLatestPriceDate } from '../peerPricePending.ts';
import { collectStPeerPricesMetrics, stPeerPricesMetricsToCheck } from '../stPeerPricesHealth.ts';
import { readPeerPricePending } from '../peerPriceCatchUp.ts';
import { PRICE_DRAIN_LAST_PROGRESS_KEY } from '../peerPriceDrainProgress.ts';
import { openMigratedD1, type SqliteDatabase } from './sqliteD1.ts';

let db: SqliteDatabase;
let env: Env;
let close: () => void;

beforeEach(async () => {
  const opened = await openMigratedD1();
  db = opened.db;
  close = opened.close;
  env = {
    DB: opened.d1,
    CONFIG_KV: {
      get: async (key: string) =>
        key === PRICE_DRAIN_LAST_PROGRESS_KEY ? '2026-12-26T07:07:00.001Z' : null,
      put: async () => {},
      delete: async () => {},
    },
  } as unknown as Env;
});

afterEach(() => {
  vi.useRealTimers();
  close();
});

function seed(ticker: string, dates: string[]): void {
  db.prepare(
    "INSERT INTO transactions (id, ticker, tx_date, source, created_at) VALUES (?, ?, '2026-01-05', 'primary', '2026-01-05T00:00:00Z')",
  ).run('tx-' + ticker, ticker);
  db.prepare(
    'INSERT INTO securities_ref (ticker, latest_price_date, price_unavailable, price_checked_at) VALUES (?, ?, 0, ?)',
  ).run(ticker, dates[dates.length - 1] ?? null, '2026-12-26T07:07:00.001Z');
  for (const date of dates) {
    db.prepare('INSERT INTO price_eod (ticker, date, close) VALUES (?, ?, 100)').run(ticker, date);
  }
}

describe('US market holidays and peer price freshness', () => {
  it.each([
    ['2026-12-25T15:00:00Z', '2026-12-24'],
    ['2026-12-26T05:00:00Z', '2026-12-24'],
    ['2026-12-26T13:42:00Z', '2026-12-24'],
    ['2026-12-27T15:00:00Z', '2026-12-24'],
    ['2026-12-28T15:00:00Z', '2026-12-24'],
    ['2026-12-29T04:59:59Z', '2026-12-24'],
    ['2026-12-29T05:00:00Z', '2026-12-28'],
    ['2026-01-02T15:00:00Z', '2025-12-31'],
    ['2026-01-20T15:00:00Z', '2026-01-16'],
    ['2026-02-17T15:00:00Z', '2026-02-13'],
    ['2026-04-06T15:00:00Z', '2026-04-02'],
    ['2026-05-26T15:00:00Z', '2026-05-22'],
    ['2026-06-22T15:00:00Z', '2026-06-18'],
    ['2026-07-06T15:00:00Z', '2026-07-02'],
    ['2026-07-07T15:00:00Z', '2026-07-06'],
    ['2026-09-08T15:00:00Z', '2026-09-04'],
    ['2026-11-27T15:00:00Z', '2026-11-25'],
    ['2026-11-30T15:00:00Z', '2026-11-27'],
    ['2027-12-27T15:00:00Z', '2027-12-23'],
    ['2028-01-03T15:00:00Z', '2027-12-31'],
    ['2028-01-04T15:00:00Z', '2028-01-03'],
    ['2028-01-05T15:00:00Z', '2028-01-04'],
    ['2027-07-06T15:00:00Z', '2027-07-02'],
    ['2025-01-10T15:00:00Z', '2025-01-08'],
  ])('at %s expects the completed US session %s', (now, expected) => {
    expect(lastTradingDay(new Date(now))).toBe(expected);
  });

  it('does not stall over Christmas weekend when equities have the last US close', async () => {
    seed('AAPL', ['2026-12-23', '2026-12-24']);
    seed('MSFT', ['2026-12-24']);
    seed('SKLTY', ['2026-12-24', '2026-12-25']);
    seed('BTC-USD', ['2026-12-26', '2026-12-27']);

    for (const time of ['2026-12-26T13:42:00Z', '2026-12-27T15:00:00Z', '2026-12-28T15:00:00Z']) {
      const now = new Date(time);
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(now);
      const metrics = await collectStPeerPricesMetrics(env, now, 6);
      expect(metrics).toMatchObject({
        pending: 0,
        freshThrough: '2026-12-24',
        corpusLatestDate: '2026-12-24',
        stalled: false,
      });
      expect(stPeerPricesMetricsToCheck(metrics).status).toBe('ok');
      expect(await selectTickersNeedingPrices(env, 100)).toEqual([]);
      expect(await readPeerPricePending(env, now)).toEqual({
        freshThrough: '2026-12-24',
        corpusFresh: true,
        pending: 0,
      });
    }
    // Non-session bars remain available for the instruments that supplied them.
    expect(db.prepare("SELECT date FROM price_eod WHERE ticker = 'SKLTY' ORDER BY date").all())
      .toEqual([{ date: '2026-12-24' }, { date: '2026-12-25' }]);
  });

  it('still reports a real stall on a holiday weekend and after the next session', async () => {
    seed('AAPL', ['2026-12-24']);
    seed('MSFT', ['2026-12-23']);
    seed('ENTL', ['2026-12-25']);

    const weekend = new Date('2026-12-26T13:42:00Z');
    const holidayMetrics = await collectStPeerPricesMetrics(env, weekend, 6);
    expect(holidayMetrics).toMatchObject({ pending: 1, pendingSample: ['MSFT'], stalled: true });

    const tuesday = new Date('2026-12-29T15:00:00Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(tuesday);
    const metrics = await collectStPeerPricesMetrics(env, tuesday, 6);
    expect(metrics).toMatchObject({
      pending: 3,
      freshThrough: '2026-12-28',
      corpusLatestDate: '2026-12-24',
      stalled: true,
    });
    expect((await selectTickersNeedingPrices(env, 100)).sort()).toEqual(['AAPL', 'ENTL', 'MSFT']);
  });

  it('finds earlier US-session bars stored only under tickers with holiday bars', async () => {
    expect(await readCorpusLatestPriceDate(env)).toBeNull();
    seed('SKLTY', ['2026-12-23', '2026-12-24', '2026-12-25', '2026-12-26']);
    seed('OLD', ['2026-12-18']);
    expect(await readCorpusLatestPriceDate(env)).toBe('2026-12-24');
  });

  it('returns no corpus date when only non-session bars exist', async () => {
    seed('BTC-USD', ['2026-12-25', '2026-12-26']);
    expect(await readCorpusLatestPriceDate(env)).toBeNull();
  });
});
