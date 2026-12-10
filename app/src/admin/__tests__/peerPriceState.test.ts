import { afterEach, describe, expect, it } from 'vitest';

import { listPeerPriceState, resetTerminalPeerPrices, ResetTerminalBodySchema, PriceStateQuerySchema } from '../peerPriceState.ts';
import { formatTerminalReason, PRICE_UNAVAILABLE_TERMINAL } from '../../prices/service.ts';
import { openMigratedD1 } from '../../prices/__tests__/sqliteD1.ts';

let closeDb: (() => void) | null = null;
afterEach(() => {
  closeDb?.();
  closeDb = null;
});

async function setup() {
  const { db, d1, close } = await openMigratedD1();
  closeDb = close;
  const sr = (ticker: string, stage: number, reason: string | null, latest: string | null = '2026-07-31') =>
    db
      .prepare(
        `INSERT INTO securities_ref (ticker, latest_price_date, price_unavailable, price_checked_at, price_unavailable_reason)
         VALUES (?, ?, ?, '2026-12-10T00:00:00.000Z', ?)`,
      )
      .run(ticker, latest, stage, reason);
  const row = (ticker: string) =>
    db
      .prepare('SELECT price_unavailable AS pu, price_unavailable_reason AS pr, price_checked_at AS pc, latest_price_date AS ld FROM securities_ref WHERE ticker = ?')
      .get(ticker) as { pu: number; pr: string | null; pc: string | null; ld: string | null };
  const dec10 = new Date('2026-12-10T15:00:00.000Z');
  const nov10 = new Date('2026-11-10T15:00:00.000Z');
  sr('ABM', PRICE_UNAVAILABLE_TERMINAL, formatTerminalReason(dec10, 'no_longer_trading', '2026-07-31'));
  sr('ABB', PRICE_UNAVAILABLE_TERMINAL, formatTerminalReason(nov10, 'no_longer_trading', '2023-05-22'), '2023-05-22');
  sr('NCOV', 4, 'st_not_covered since 2026-12-01: x');
  sr('AAPL', 0, null, '2026-12-09');
  return { db, env: { DB: d1 }, row };
}

describe('listPeerPriceState', () => {
  it('lists terminal rows with parsed since and last-trade, and filters by since date', async () => {
    const { env } = await setup();
    const all = await listPeerPriceState(env, PriceStateQuerySchema.parse({}));
    expect(all.map((r) => r.ticker)).toEqual(['ABB', 'ABM']);
    const dec = await listPeerPriceState(env, PriceStateQuerySchema.parse({ since: '2026-12-10' }));
    expect(dec).toEqual([expect.objectContaining({ ticker: 'ABM', stage: 5, terminalSince: '2026-12-10', lastTrade: '2026-07-31' })]);
  });

  it('can read another stage and named tickers', async () => {
    const { env } = await setup();
    const ncov = await listPeerPriceState(env, PriceStateQuerySchema.parse({ stage: '4' }));
    expect(ncov.map((r) => r.ticker)).toEqual(['NCOV']);
    const named = await listPeerPriceState(env, PriceStateQuerySchema.parse({ tickers: 'abm, nope' }));
    expect(named.map((r) => r.ticker)).toEqual(['ABM']);
  });
});

describe('resetTerminalPeerPrices', () => {
  it('puts terminal rows back to stage 0 and leaves every other row alone', async () => {
    const { env, row } = await setup();
    const res = await resetTerminalPeerPrices(env, ['ABM', 'NCOV', 'AAPL', 'NOPE', 'ABM']);
    expect(res).toEqual({ requested: 4, reset: 1 });
    expect(row('ABM')).toEqual({ pu: 0, pr: null, pc: null, ld: '2026-07-31' });
    expect(row('ABB').pu).toBe(PRICE_UNAVAILABLE_TERMINAL);
    expect(row('NCOV').pu).toBe(4);
    expect(row('AAPL').pu).toBe(0);
  });

  it('validates the body', () => {
    expect(ResetTerminalBodySchema.safeParse({ tickers: ['abm'] }).data?.tickers).toEqual(['ABM']);
    expect(ResetTerminalBodySchema.safeParse({ tickers: [] }).success).toBe(false);
    expect(ResetTerminalBodySchema.safeParse({ tickers: ['bad ticker!'] }).success).toBe(false);
    expect(ResetTerminalBodySchema.safeParse({ tickers: ['A'], extra: 1 }).success).toBe(false);
    expect(ResetTerminalBodySchema.safeParse({ tickers: Array.from({ length: 501 }, (_, i) => `T${i}`) }).success).toBe(false);
  });
});
