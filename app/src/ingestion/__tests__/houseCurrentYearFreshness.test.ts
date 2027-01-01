import { describe, expect, it } from 'vitest';
import {
  collectHouseCurrentYearFreshnessCheck,
  recordHouseCurrentYearOutcome,
  evaluateHouseCurrentYearFreshness,
  type HouseFreshnessEnv,
} from '../houseCurrentYearFreshness.ts';

function kvEnv(seed: Record<string, string> = {}): HouseFreshnessEnv & { store: Map<string, string> } {
  const store = new Map<string, string>(Object.entries(seed));
  return {
    store,
    CONFIG_KV: {
      async get(key: string) {
        return store.get(key) ?? null;
      },
      async put(key: string, value: string) {
        store.set(key, value);
      },
      async delete(key: string) {
        store.delete(key);
      },
    },
  };
}

const NOW = new Date('2027-01-02T12:00:00.000Z');

describe('house_current_year_freshness health check', () => {
  it('is ok when nothing is recorded', async () => {
    const check = await collectHouseCurrentYearFreshnessCheck(kvEnv({}), NOW);
    expect(check.id).toBe('house_current_year_freshness');
    expect(check.status).toBe('ok');
  });

  it('reports degraded from the KV status, including the last success', async () => {
    // Seed through the production recorder so the test pins the persisted shape.
    const env = kvEnv();
    const base = { year: 2027, liveEnabled: true, liveFailed: false, liveRows: 0 };
    await recordHouseCurrentYearOutcome(env, { ...base, nowIso: '2027-01-02T09:00:00.000Z', bulkOk: true, seenReverted: false });
    await recordHouseCurrentYearOutcome(env, { ...base, nowIso: '2027-01-02T10:00:00.000Z', bulkOk: false, seenReverted: true });
    const check = await collectHouseCurrentYearFreshnessCheck(env, NOW);
    expect(check.status).toBe('degraded');
    expect(check.detail).toContain('seen_index_reverted_404');
    expect(check.detail).toContain('2027-01-02T09:00:00.000Z');
    expect(check.value).toMatchObject({ year: 2027, reason: 'seen_index_reverted_404', lastSuccessAt: '2027-01-02T09:00:00.000Z' });
  });

  it('reports degraded when the last real current-year success is stale', () => {
    const check = evaluateHouseCurrentYearFreshness(null, { year: 2027, at: '2026-12-31T00:00:00.000Z' }, NOW.getTime());
    expect(check.status).toBe('degraded');
    expect(check.detail).toContain('stale');
  });

  it('ignores records from the prior filing year', () => {
    const jan1 = new Date('2027-01-01T12:00:00.000Z').getTime();
    const check = evaluateHouseCurrentYearFreshness(
      { year: 2026, reason: 'live_search_failed', since: '2026-12-30T00:00:00.000Z' },
      { year: 2026, at: '2026-12-31T20:00:00.000Z' },
      jan1,
    );
    expect(check.status).toBe('ok');
    expect(check.detail).toContain('No House current-year degradation recorded');
  });

  it('is ok with a recent last success and no degraded status', () => {
    const check = evaluateHouseCurrentYearFreshness(null, { year: 2027, at: '2027-01-02T11:00:00.000Z' }, NOW.getTime());
    expect(check.status).toBe('ok');
  });
});
