/**
 * HAND-DELIVERED PAPER COPIES OF E-FILED HOUSE PTRS.
 *
 * Some members e-file a PTR (House DocID 200xxxxx, a typed text PDF) and then
 * also hand-deliver a printout of the same report.  The Clerk scans the
 * printout as a separate paper DocID (822xxxx / 911xxxx) — an image-only PDF
 * whose pages still carry the e-filed report's printed "Filing ID #200xxxxx"
 * header.  H-2026-9116458 (Rep. McBath, 130 scanned pages) was the paper copy
 * of H-2026-20035402: the grid reader found no grid rows, the filing landed
 * in review as extract_empty_failure, and publishing it would have duplicated
 * every trade of the e-filed original.
 *
 * The scan reader OCRs the page headers and reports the printed Filing ID.
 * When it names an e-filed House PTR we already hold for the same filer, the
 * paper DocID is a duplicate: close its review row as rejected with an
 * explicit duplicate_paper_copy_of reason (never verified_empty, never a
 * silent drop) and leave the e-filed original as the one source of rows.
 */
import { batch, get } from '../shared/db.ts';
import { recordIngestionDecision } from '../shared/ingestionDecisions.ts';
import { housePtrNumericId, isHousePaperScanDocId } from './extractRouting.ts';

export const PAPER_COPY_REASON_PREFIX = 'duplicate_paper_copy_of:';

const PRINTED_FILING_ID_RE = /^20\d{6}$/;

/** A printed House e-file Filing ID (8 digits, starting 20), or null. */
export function normalizePrintedFilingId(value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const digits = String(value).trim().replace(/^#/, '');
  return PRINTED_FILING_ID_RE.test(digits) ? digits : null;
}

interface FilingFilerRow {
  doc_id: string;
  filer_id: string | null;
}

/**
 * The e-filed House PTR a paper DocID is a printout of, or null when the
 * paper doc is not a House paper scan, the printed id is missing, no such
 * e-filed doc exists, or the filers differ / cannot be compared.
 */
export async function findElectronicOriginal(
  db: D1Database,
  paperDocId: string,
  printedFilingId: unknown,
): Promise<string | null> {
  if (!isHousePaperScanDocId(paperDocId)) return null;
  const printed = normalizePrintedFilingId(printedFilingId);
  if (!printed) return null;
  const paperNumeric = housePtrNumericId(paperDocId);
  if (!paperNumeric || paperNumeric === printed) return null;

  const paper = await get<FilingFilerRow>(
    db,
    'SELECT doc_id, filer_id FROM filings WHERE doc_id = ?',
    [paperDocId],
  );
  if (!paper?.filer_id) return null;

  // The e-filed original can carry the prior year in its DocID when the
  // printout is delivered after New Year, so match on the numeric id alone.
  // Filer match is in SQL so a same-numbered doc of another filer under a
  // different year prefix can never hide the real original.
  const original = await get<FilingFilerRow>(
    db,
    `SELECT doc_id, filer_id FROM filings
      WHERE chamber = 'house' AND doc_id LIKE 'H-%-' || ? AND filer_id = ? AND doc_id <> ?
      ORDER BY doc_id DESC LIMIT 1`,
    [printed, paper.filer_id, paperDocId],
  );
  return original?.doc_id ?? null;
}

/**
 * Close a paper copy's review row as rejected with an explicit duplicate
 * reason.  Opens the review row first when none is open so the close is
 * visible in the queue history.  Returns false when nothing was closed: the
 * row was resolved by someone else meanwhile, or the paper doc is already
 * persisted or has live rows (a published filing is never downgraded to a
 * rejected duplicate here; that needs a human unpublish).
 */
export async function closePaperCopyDuplicate(
  db: D1Database,
  paperDocId: string,
  originalDocId: string,
  actor: string,
): Promise<boolean> {
  const nowIso = new Date().toISOString();
  const reason = `${PAPER_COPY_REASON_PREFIX}${originalDocId}`;
  // Every statement re-checks "not persisted, no live rows" so the batch is
  // a no-op for a filing that was published meanwhile.
  const notPublished = `NOT EXISTS (SELECT 1 FROM transactions
        WHERE doc_id = ? AND deprecated_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM filings
        WHERE doc_id = ? AND ingest_status = 'persisted')`;
  const results = await batch(db, [
    [
      `INSERT INTO review_queue (doc_id, reason, created_at, resolved)
       SELECT ?, ?, ?, 0
        WHERE NOT EXISTS (SELECT 1 FROM review_queue WHERE doc_id = ?)
          AND ${notPublished}`,
      [paperDocId, reason, nowIso, paperDocId, paperDocId, paperDocId],
    ],
    [
      `UPDATE filings SET ingest_status = 'error', error = ?
        WHERE doc_id = ? AND EXISTS (
          SELECT 1 FROM review_queue WHERE doc_id = ? AND resolved = 0
        ) AND ${notPublished}`,
      [reason, paperDocId, paperDocId, paperDocId, paperDocId],
    ],
    [
      `UPDATE review_queue
          SET resolved = 1,
              reason = ?,
              resolution_kind = 'rejected',
              resolution_reason = ?,
              resolved_at = ?,
              review_revision = COALESCE(review_revision, 1) + 1
        WHERE doc_id = ? AND resolved = 0 AND ${notPublished}`,
      [reason, reason, nowIso, paperDocId, paperDocId, paperDocId],
    ],
  ]);
  if ((results[results.length - 1]?.meta?.changes ?? 0) === 0) return false;
  try {
    await recordIngestionDecision(db, {
      docId: paperDocId,
      action: 'rejected',
      source: 'pipeline',
      actor,
      reason,
      payload: { duplicateOf: originalDocId },
      createdAt: nowIso,
    });
  } catch (err) {
    // Log only the doc id and the error class, never the raw message.
    console.error('paper copy close: audit receipt failed', paperDocId, err instanceof Error ? err.name : 'unknown');
  }
  return true;
}
