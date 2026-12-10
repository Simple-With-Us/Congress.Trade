import { describe, it, expect } from 'vitest';
import {
  STOCK_ACT_BRACKETS,
  matchBracket,
  isValidBracket,
  nearestBracket,
} from '../brackets.ts';

describe('STOCK_ACT_BRACKETS (shared re-export)', () => {
  it('includes the product $0–$1,000 tier first', () => {
    expect(STOCK_ACT_BRACKETS[0]).toEqual({ min: 0, max: 1000 });
    expect(STOCK_ACT_BRACKETS).toHaveLength(12);
    expect(isValidBracket(0, 1000)).toBe(true);
    expect(matchBracket(0, 1000)).toEqual({ min: 0, max: 1000 });
  });

  it('snaps exact sub-$1,001 dollars into $0–$1,000', () => {
    expect(nearestBracket(456, 456)).toEqual({ min: 0, max: 1000 });
    expect(nearestBracket(1, 999)).toEqual({ min: 0, max: 1000 });
    expect(nearestBracket(0, 1000)).toEqual({ min: 0, max: 1000 });
  });

  it('still matches the classic $1,001–$15,000 band', () => {
    expect(nearestBracket(5000, 10000)).toEqual({ min: 1001, max: 15000 });
    expect(isValidBracket(1001, 15000)).toBe(true);
  });
});

describe('open-ended Over $1,000,000 bracket', () => {
  it('is a valid stored bracket with no upper bound', () => {
    expect(isValidBracket(1_000_001, null)).toBe(true);
    expect(matchBracket(1_000_001, null)).toEqual({ min: 1_000_001, max: null });
    // The closed $1,000,001 - $5,000,000 tier is unchanged.
    expect(matchBracket(1_000_001, 5_000_000)).toEqual({ min: 1_000_001, max: 5_000_000 });
  });

  it('snaps an open $1,000,000 read to the open bracket, never to a closed one', () => {
    expect(nearestBracket(1_000_000, null)).toEqual({ min: 1_000_001, max: null });
    expect(nearestBracket(1_000_001, null)).toEqual({ min: 1_000_001, max: null });
    expect(nearestBracket(50_000_001, null)).toEqual({ min: 50_000_001, max: null });
    expect(nearestBracket(3_000_000, null)).toBeNull();
  });
});
