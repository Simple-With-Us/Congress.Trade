/**
 * Known-filer transaction reports: House PTRs (H-), Senate PTRs (S-) and
 * executive OGE 278-T reports (E-...-278t, optionally with a -N copy suffix).
 *
 * Nobody files an empty transaction report.  A zero-row read of one is an
 * extraction failure (wrong doc class, scan, parser gap, fetch failure),
 * never "verified empty", so automation must keep it open and visible in
 * the review queue instead of closing it.
 *
 * Annual / termination reports (278e, 278term) are not transaction reports:
 * their Part 7 can honestly say "None".
 */
export const ZERO_ROW_TRANSACTION_REPORT_REASON = 'transaction_report_zero_rows';

const EXEC_278T = /^E-.*-278t(?:-\d+)?$/i;

export function isKnownTransactionReport(docId: string | null | undefined): boolean {
  if (!docId) return false;
  if (docId.startsWith('provider-missing-')) return false;
  if (docId.startsWith('H-') || docId.startsWith('S-')) return true;
  return EXEC_278T.test(docId);
}
