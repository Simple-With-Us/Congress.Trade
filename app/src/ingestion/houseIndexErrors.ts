/**
 * Typed errors for the House Clerk yearly bulk index ({YEAR}FD.ZIP).
 *
 * Kept in its own module (not houseSource.ts) so callers that mock
 * houseSource in tests still get the real classifier.
 */

/**
 * The Clerk answered HTTP 404 for a yearly ZIP.  On January 1 the new year's
 * archive does not exist yet (the Clerk publishes it only after the first
 * filing of the year is indexed), so a 404 for the current ET year in January
 * means "not published yet", not "the source is down".  Callers tolerate it
 * only inside the HOUSE_PRIOR_YEAR_OVERLAP_DAYS window; after that a 404 is a
 * real failure again so a missing index still alerts.
 */
export class HouseIndexNotPublishedError extends Error {
  readonly code = 'HOUSE_INDEX_NOT_PUBLISHED';
  constructor(
    readonly year: string,
    readonly url: string,
  ) {
    super(`house bulk zip ${url} -> HTTP 404 (${year} index not published yet)`);
    this.name = 'HouseIndexNotPublishedError';
  }
}

export function isHouseIndexNotPublished(err: unknown): err is HouseIndexNotPublishedError {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === 'HOUSE_INDEX_NOT_PUBLISHED'
  );
}
