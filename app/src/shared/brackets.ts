/**
 * src/shared/brackets.ts
 * STOCK Act disclosure amount brackets.  The shared package owns the canonical
 * STOCK Act set so App A and App B agree on it; CT adds the open-ended filed
 * brackets that the shared set lacks.
 *
 * "Over $1,000,000" is a real filed amount, not a guess: the House PTR
 * (column K, "Spouse/DC Over $1,000,000") and the OGE 278-T both offer it for
 * spouse / dependent-child assets.  It has no upper bound, so it is stored as
 * { min: 1,000,001, max: null } like the "Over $50,000,000" top tier.  It used
 * to be snapped to $1,000,001 - $5,000,000, which invented a $5M ceiling the
 * filer never reported.
 */
import {
  type AmountBracket,
  STOCK_ACT_BRACKETS as SHARED_STOCK_ACT_BRACKETS,
  matchBracket as sharedMatchBracket,
  nearestBracket as sharedNearestBracket,
} from '@jaywedgeworth22/congress-trading-shared';

export type { AmountBracket };

/** "Over $1,000,000" (spouse / dependent-child assets, House and OGE forms). */
export const OVER_1M_BRACKET: AmountBracket = Object.freeze({ min: 1_000_001, max: null });

/** Open-ended filed brackets CT accepts beyond the shared STOCK Act set. */
export const OPEN_ENDED_FILED_BRACKETS: readonly AmountBracket[] = Object.freeze([OVER_1M_BRACKET]);

/**
 * Every bracket CT stores: the shared STOCK Act set first (so a bare
 * "$1,000,001" still resolves to $1,000,001 - $5,000,000), then the
 * open-ended filed brackets.
 */
export const STOCK_ACT_BRACKETS: readonly AmountBracket[] = Object.freeze([
  ...SHARED_STOCK_ACT_BRACKETS,
  ...OPEN_ENDED_FILED_BRACKETS,
]);

/** The bracket exactly matching [min, max] (max null = open-ended), or null. */
export function matchBracket(min: number, max: number | null): AmountBracket | null {
  return sharedMatchBracket(min, max)
    ?? OPEN_ENDED_FILED_BRACKETS.find((b) => b.min === min && b.max === max)
    ?? null;
}

/** True iff [min, max] is a bracket CT stores. */
export function isValidBracket(min: number, max: number | null): boolean {
  return matchBracket(min, max) !== null;
}

/**
 * Snap a near-miss [min, max] onto a bracket.  An open-ended range ("Over
 * $1,000,000", "$1,000,000 +") only ever snaps to an open-ended bracket:
 * it is never closed with an upper bound the filing did not state.
 */
export function nearestBracket(min: number, max: number | null): AmountBracket | null {
  if (max === null && Number.isFinite(min)) {
    const open = OPEN_ENDED_FILED_BRACKETS.find((b) => min === b.min || min === b.min - 1);
    if (open) return open;
  }
  return sharedNearestBracket(min, max);
}
