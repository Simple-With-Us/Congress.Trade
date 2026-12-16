/**
 * Per-source network budgets for the watcher maintenance lane (~30s total).
 * Without these, one slow House/Senate/OGE fetch can consume the whole lane
 * (CONGRESS-TRADE-1V) even though the tick signal is threaded through.
 */

/** Wall-clock budget for a single source poll's outbound I/O. */
export const WATCHER_SOURCE_IO_BUDGET_MS = 7_000;

/**
 * pollSenate's own budget.  Senate eFD goes through the Texas residential
 * proxy (about 200 ms RTT over a lossy WireGuard tunnel), where one eFD
 * request takes 2.2-2.8 s.  The budget has to hold one full
 * SENATE_PROXY_FIRST_ANSWER_TIMEOUT_MS (10 s) proxy wait plus the direct
 * fallback's reserve, or the proxy leg would never start.
 */
export const SENATE_SOURCE_IO_BUDGET_MS = 13_000;

/**
 * Merge the tick abort signal with a per-source I/O timeout so Senate/OGE still
 * run when House is slow, and the lane finishes inside its maintenance budget.
 */
export function watcherSourceIoSignal(
  tickSignal?: AbortSignal,
  budgetMs: number = WATCHER_SOURCE_IO_BUDGET_MS,
): AbortSignal | undefined {
  const budget = AbortSignal.timeout(budgetMs);
  if (!tickSignal) return budget;
  return AbortSignal.any([tickSignal, budget]);
}
