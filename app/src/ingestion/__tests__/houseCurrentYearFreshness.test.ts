import { describe, expect, it } from 'vitest';
import {
  collectHouseCurrentYearFreshnessCheck,
  evaluateHouseCurrentYearFreshness,
  type HouseFreshnessEnv,
} from '../houseCurrentYearFreshness.ts';

function kvEnv(seed: Record<string, string>): HouseFreshnessEnv {
  return {
    CONFIG_KV: {
      async get(key: string) {
        return seed[key] ?? null;
      },
      async put() {},
      async delete() {},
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
    const check = await collectHouseCurrentYearFreshnessCheck(kvEnv({
      'house_current_year:degraded': JSON.stringify({ year: 2027, reason: 'seen_index_reverted_404', since: '2027-01-02T10:00:00.000Z' }),
      'house_current_year:last_success_at': JSON.stringify({ year: 2027, at: '2027-01-02T09:00:00.000Z' }),
    }), NOW);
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

  it('is ok with a recent last success and no degraded status', () => {
    const check = evaluateHouseCurrentYearFreshness(null, { year: 2027, at: '2027-01-02T11:00:00.000Z' }, NOW.getTime());
    expect(check.status).toBe('ok');
  });
});
