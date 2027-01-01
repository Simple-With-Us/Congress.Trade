/** Resolution reason prefix for a paper filing rejected as a copy of another filing. */
export const PAPER_COPY_DUPLICATE_REJECT_PREFIX = 'rejected: duplicate — paper copy of';

/** SQL predicate for a resolved paper-copy duplicate; the prefix is a trusted constant. */
export function closedPaperCopyDuplicateSql(docIdExpr: string): string {
  return "EXISTS (SELECT 1 FROM review_queue pc_rq WHERE pc_rq.doc_id = " + docIdExpr +
    " AND pc_rq.resolved = 1 AND pc_rq.resolution_kind = 'rejected'" +
    " AND substr(pc_rq.resolution_reason, 1, " + PAPER_COPY_DUPLICATE_REJECT_PREFIX.length + ")" +
    " = '" + PAPER_COPY_DUPLICATE_REJECT_PREFIX + "')";
}
