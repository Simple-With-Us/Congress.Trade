import { describe, expect, it } from 'vitest';
import type { Env } from '../../shared/types.ts';
import { setLastPollAt } from '../../shared/config.ts';
import {
  addFmpLatencyUsed,
  FMP_LATENCY_DAILY_CAP_PER_KEY,
  FMP_LATENCY_QUIET_DAY_CAP_PER_KEY,
  getFmpLatencyFleetRemaining,
  selectFmpLatencyKey,
} from '../tradeLatency.ts';

function makeEnv(extra: Record<string, unknown> = {}): Env {
  const kv = new Map<string, string>();
  return {
    FMP_LATENCY_API_KEY: 'fixture-key-1',
    CONFIG_KV: {
      get: async (k: string) => kv.get(k) ?? null,
      put: async (k: string, v: string) => { kv.set(k, v); },
    },
    ...extra,
  } as unknown as Env;
}

describe('FMP weekly quota protection', () => {
  it('keeps a full week well below the observed weekly rate-limit threshold', () => {
    expect(5 * FMP_LATENCY_DAILY_CAP_PER_KEY + 2 * FMP_LATENCY_QUIET_DAY_CAP_PER_KEY)
      .toBeLessThanOrEqual(1200);
  });

  it.each([
    ['2026-12-24T15:00:00Z', 180],
    ['2026-12-25T15:00:00Z', 80],
    ['2026-12-26T15:00:00Z', 80],
    ['2026-12-27T15:00:00Z', 80],
    ['2026-12-28T15:00:00Z', 180],
  ])('applies the day budget on %s', async (iso, expected) => {
    const env = makeEnv();
    const now = new Date(iso);
    expect((await selectFmpLatencyKey(env, now, { force: true }))?.cap).toBe(expected);
    expect((await getFmpLatencyFleetRemaining(env, now)).freeTierCap).toBe(expected);
    await addFmpLatencyUsed(env, '1', expected, now);
    expect(await selectFmpLatencyKey(env, now, { force: true })).toBeNull();
  });

  it('honors lower configured limits and does not let an override exceed the safe budget', async () => {
    const now = new Date('2026-12-26T15:00:00Z');
    expect((await selectFmpLatencyKey(makeEnv({ FMP_LATENCY_DAILY_CAP: '20' }), now, { force: true }))?.cap).toBe(20);
    expect((await selectFmpLatencyKey(makeEnv({ FMP_LATENCY_DAILY_CAP: '250' }), now, { force: true }))?.cap).toBe(80);
  });
  it('spaces the two keys apart instead of probing the same disclosures minutes apart', async () => {
    const env = makeEnv({ FMP_LATENCY_API_KEY_2: 'fixture-key-2' });
    const start = new Date('2026-12-26T00:00:00Z');
    await setLastPollAt(env, 'fmp-disclosure-latency-key1', start);
    await addFmpLatencyUsed(env, '1', 2, start);

    expect(await selectFmpLatencyKey(env, new Date(start.getTime() + 3 * 60_000))).toBeNull();
    // Failover and explicit probes can still use the other key immediately.
    expect(await selectFmpLatencyKey(env, new Date(start.getTime() + 3 * 60_000), { force: true })).not.toBeNull();
    expect((await selectFmpLatencyKey(env, new Date(start.getTime() + 21 * 60_000)))?.slot).toBe('2');
  });

  it('covers a full quiet day with evenly spaced probes and no long silence', async () => {
    const env = makeEnv({ FMP_LATENCY_API_KEY_2: 'fixture-key-2' });
    const start = Date.parse('2026-12-26T00:00:00Z');
    const times: number[] = [];
    for (let minute = 0; minute < 1440; minute += 3) {
      const now = new Date(start + minute * 60_000);
      const selected = await selectFmpLatencyKey(env, now);
      if (!selected) continue;
      await addFmpLatencyUsed(env, selected.slot, 2, now);
      await setLastPollAt(env, `fmp-disclosure-latency-key${selected.slot}`, now);
      times.push(minute);
    }
    expect(times.length).toBeGreaterThan(30);
    expect(times.length).toBeLessThanOrEqual(80);
    const gaps = times.slice(1).map((time, i) => time - times[i]!);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(9);
    expect(Math.max(...gaps, 1440 - times[times.length - 1]!)).toBeLessThan(60);
  });
});
