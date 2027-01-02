/**
 * Close open House paper-scan reviews that are printouts of an electronic PTR
 * filed by the same member on the same day.  The electronic sibling and its
 * publish limits are never modified.
 */
import { z } from 'zod';
import type { Env } from '../shared/types.ts';
import { all, batch, get, type SqlParam } from '../shared/db.ts';
import { recordIngestionDecision } from '../shared/ingestionDecisions.ts';
import { PIPELINE_TX_SOURCES_SQL } from '../extraction/sourceSupersede.ts';
import { PAPER_COPY_DUPLICATE_REJECT_PREFIX } from '../shared/paperCopyDuplicate.ts';
import { normalizeCorrectionText } from '../admin/reviewCorrection.ts';

export { PAPER_COPY_DUPLICATE_REJECT_PREFIX };

export function paperCopyDuplicateReason(siblingDocId: string): string {
  return PAPER_COPY_DUPLICATE_REJECT_PREFIX + ' ' + siblingDocId;
}

const MIN_PAPER_ROWS = 5;
// Every paper row must pair with its own distinct electronic row carrying the
// same date, type, security and amount.  A single unmatched row may be a
// legitimate trade that exists only on paper; such documents stay open.
const MIN_CONTAINMENT = 1;
const PAPER_ID = new RegExp('^H-[0-9]{4}-(822|911)[0-9]{4}$');
const HOUSE_ID = new RegExp('^H-[0-9]{4}-[0-9]+$');
const PAGE_SIZE = 100;
const PIPELINE_SOURCES = new Set(['primary', 'manual', 'local_mac', 'server_cpu']);

export function isPaperCopyDocId(docId: string): boolean {
  return PAPER_ID.test(docId);
}

export interface PaperCopyCloseResult {
  closed: boolean;
  docId: string;
  siblingDocId?: string;
  containment?: number;
  reason?: string;
}

export interface PaperCopyReconcileResult {
  scanned: number;
  rejected: number;
}

interface ReviewRow {
  doc_id: string;
  payload: string | null;
  resolved: number;
  review_revision: number;
  agreement_suppressed_at: string | null;
  agreement_suppression_reason: string | null;
  chamber: string | null;
  filer_id: string | null;
  filed_date: string | null;
  ingest_status: string | null;
}

interface TxRow {
  id: string;
  tx_date: string | null;
  tx_type: string | null;
  asset_name: string | null;
  ticker: string | null;
  amount_min: number | null;
  owner: string | null;
  amount_max: number | null;
  deprecated_at: string | null;
  source: string | null;
}

type RowKey = string | null;

interface DocRows {
  stored: RowKey[];
  payload: RowKey[];
  selected: RowKey[];
  malformed: boolean;
  incomplete: boolean;
  snapshot: string;
  liveSnapshot: string;
  otherLiveSources: boolean;
}

function normalizeDate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  const iso = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(s);
  const us = /^([0-9]{1,2})[/]([0-9]{1,2})[/]([0-9]{4})$/.exec(s);
  let y: number, m: number, d: number;
  if (iso) {
    y = Number(iso[1]); m = Number(iso[2]); d = Number(iso[3]);
  } else if (us) {
    m = Number(us[1]); d = Number(us[2]); y = Number(us[3]);
  } else {
    return null;
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return String(y).padStart(4, '0') + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0');
}

function normalizeType(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const s = value.trim().toUpperCase().split(/\s+/).join(' ');
  switch (s) {
    case 'B': case 'P': case 'BUY': case 'PURCHASE':
      return 'B';
    case 'S': case 'SELL': case 'SALE': case 'S (PARTIAL)': case 'S(PARTIAL)':
    case 'SALE (PARTIAL)': case 'PARTIAL SALE':
      return 'S';
    case 'E': case 'EXCHANGE':
      return 'E';
    default:
      return null;
  }
}

/** Security identity: the normalized asset name, else the ticker. */
function normalizeAsset(name: unknown, ticker: unknown): string | null {
  if (typeof name === 'string') {
    const n = name.toLowerCase().replace(/[^a-z0-9]+/g, '');
    if (n.length >= 2) return 'n:' + n;
  }
  if (typeof ticker === 'string') {
    const t = ticker.toUpperCase().replace(/[^A-Z0-9.]+/g, '');
    if (t.length >= 1) return 't:' + t;
  }
  return null;
}

function normalizeAmount(value: unknown): string | null {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? String(Math.round(n)) : null;
}

function isMissing(value: unknown): boolean {
  return value == null || (typeof value === 'string' && value.trim() === '');
}

// Undefined means an unreadable value, which never matches.  Null means the
// field is absent: it matches only another absent field, never a known value.
function normalizeOwner(value: unknown): string | null | undefined {
  if (isMissing(value)) return null;
  return typeof value === 'string' ? normalizeCorrectionText(value) : undefined;
}

function normalizeAmountMax(value: unknown): string | null | undefined {
  if (isMissing(value)) return null;
  return normalizeAmount(value) ?? undefined;
}

/**
 * Match on (tx_date, tx_type, security, amount_min, owner, amount_max).  A date/type pair alone is
 * weak evidence: five different securities traded on the same days would look
 * identical, so auto-close also needs the row-level security and amount to
 * agree.  Rows where OCR mangled or dropped any field never match but still
 * count in the denominator, so the document stays open for human review (or
 * the printed-Filing-ID duplicateOf route from #3354) instead of being closed.
 */
function rowKey(
  date: unknown, type: unknown, asset: unknown, ticker: unknown, amountMin: unknown,
  owner: unknown, amountMax: unknown,
): RowKey {
  const d = normalizeDate(date);
  const t = normalizeType(type);
  const a = normalizeAsset(asset, ticker);
  const m = normalizeAmount(amountMin);
  const o = normalizeOwner(owner);
  const max = normalizeAmountMax(amountMax);
  if (o === undefined || max === undefined) return null;
  return d && t && a && m ? [d, t, a, m, JSON.stringify([o, max])].join('|') : null;
}

const PayloadRowSchema = z.object({
  id: z.unknown().optional(),
  txDate: z.unknown().optional(),
  tx_date: z.unknown().optional(),
  txType: z.unknown().optional(),
  tx_type: z.unknown().optional(),
  assetName: z.unknown().optional(),
  asset_name: z.unknown().optional(),
  ticker: z.unknown().optional(),
  amountMin: z.unknown().optional(),
  amount_min: z.unknown().optional(),
  owner: z.unknown().optional(),
  amountMax: z.unknown().optional(),
  amount_max: z.unknown().optional(),
  deprecatedAt: z.unknown().optional(),
  deprecated_at: z.unknown().optional(),
});
const PayloadRowsSchema = z.array(z.unknown().transform((entry) => {
  const row = PayloadRowSchema.safeParse(entry);
  return row.success ? row.data : null;
}));
const ReviewPayloadSchema = z.union([
  PayloadRowsSchema,
  z.object({
    transactions: PayloadRowsSchema.nullish(),
    truncated: z.boolean().nullish(),
    transactionCount: z.number().int().nonnegative().nullish(),
    resolvedBy: z.unknown().optional(),
  }),
]);

async function loadRows(db: D1Database, docId: string, payload: string | null): Promise<DocRows> {
  const txs = await all<TxRow>(
    db,
    "SELECT id, tx_date, tx_type, asset_name, ticker, amount_min, owner, amount_max, deprecated_at, source FROM transactions WHERE doc_id = ? ORDER BY id",
    [docId],
  );
  const live = txs.filter((t) => t.deprecated_at == null);
  const deprecatedIds = new Set(txs.filter((t) => t.deprecated_at != null).map((t) => t.id));
  const stored = live.map((t) => rowKey(t.tx_date, t.tx_type, t.asset_name, t.ticker, t.amount_min, t.owner, t.amount_max));

  const parsedRows: RowKey[] = [];
  let malformed = false;
  let truncated = false;
  let declaredCount = 0;
  let removedDeprecated = 0;
  if (payload != null && payload !== '') {
    try {
      const parsed: unknown = JSON.parse(payload);
      const result = ReviewPayloadSchema.safeParse(parsed);
      if (!result.success) {
        malformed = true;
      } else {
        const obj = Array.isArray(result.data) ? { transactions: result.data } : result.data;
        truncated = obj.truncated ?? false;
        declaredCount = obj.transactionCount ?? 0;
        for (const row of obj.transactions ?? []) {
          if (!row) {
            parsedRows.push(null);
          } else if (
            row.deprecatedAt != null || row.deprecated_at != null
            || (typeof row.id === 'string' && deprecatedIds.has(row.id))
          ) {
            removedDeprecated += 1;
          } else {
            // Same payload fields as reviewCorrection.ts: owner and amountMax.
            const conflictingMax = row.amountMax != null && row.amount_max != null
              && normalizeAmountMax(row.amountMax) !== normalizeAmountMax(row.amount_max);
            parsedRows.push(conflictingMax ? null : rowKey(
              row.txDate ?? row.tx_date, row.txType ?? row.tx_type,
              row.assetName ?? row.asset_name, row.ticker, row.amountMin ?? row.amount_min,
              row.owner, row.amountMax ?? row.amount_max,
            ));
          }
        }
      }
    } catch {
      malformed = true;
    }
  }

  // Review payloads can be capped (for example at 2,000 rows); use the more
  // complete source.  On a tie, prefer the transactions table.
  const selected = parsedRows.length > stored.length ? parsedRows : stored;
  const payloadComplete = !truncated
    && (declaredCount === 0 || parsedRows.length + removedDeprecated >= declaredCount);
  const storedComplete = declaredCount > 0 && stored.length >= declaredCount;
  const incomplete = !payloadComplete && !storedComplete;

  return {
    stored,
    payload: parsedRows,
    selected,
    malformed,
    incomplete,
    snapshot: JSON.stringify(txs),
    liveSnapshot: JSON.stringify(live.map((t) => [
      t.id, t.tx_date, t.tx_type, t.asset_name, t.ticker, t.amount_min, t.owner ?? null, t.amount_max ?? null, t.source,
    ])),
    otherLiveSources: live.some((t) => t.source == null || !PIPELINE_SOURCES.has(t.source)),
  };
}

/** Count electronic rows per key so each one can back at most one paper row. */
function keyCounts(rows: RowKey[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const key of rows) {
    if (key !== null) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/**
 * Multiset containment: a paper row matches only while an unused electronic
 * row with the same key remains, so five same-day purchases on paper need five
 * same-day purchases in the electronic filing.
 */
function measure(paper: RowKey[], sibling: Map<string, number>): { matched: number; containment: number } {
  const remaining = new Map(sibling);
  let matched = 0;
  for (const key of paper) {
    if (key === null) continue;
    const left = remaining.get(key) ?? 0;
    if (left > 0) {
      remaining.set(key, left - 1);
      matched += 1;
    }
  }
  return { matched, containment: paper.length ? matched / paper.length : 0 };
}

function isHumanHold(review: ReviewRow): boolean {
  if (review.agreement_suppressed_at == null) return false;
  const reason = review.agreement_suppression_reason ?? '';
  return reason.startsWith('reopened_after_reject:')
    || reason.startsWith('unpublished:')
    || reason.startsWith('rejected:');
}

interface SiblingRow {
  doc_id: string;
  payload: string | null;
  resolved: number | null;
  resolution_kind: string | null;
  ingest_status: string | null;
}

const SIBLING_SQL = `
SELECT f.doc_id, rq.payload, rq.resolved, rq.resolution_kind, f.ingest_status
  FROM filings f
  LEFT JOIN review_queue rq ON rq.doc_id = f.doc_id
 WHERE f.chamber = 'house'
   AND f.filer_id = ?
   AND f.filed_date = ?
   AND f.doc_id <> ?
   AND f.doc_id LIKE 'H-%'
   AND f.doc_id NOT LIKE 'H-____-911%'
   AND f.doc_id NOT LIKE 'H-____-822%'
 ORDER BY CASE WHEN f.ingest_status = 'persisted' THEN 0 ELSE 1 END, f.doc_id`;

function eligibleSibling(s: SiblingRow): boolean {
  return HOUSE_ID.test(s.doc_id)
    && !isPaperCopyDocId(s.doc_id)
    // Only a published electronic filing with no open review can stand in for
    // the paper trades.  Reconciliation can mark a filing persisted while its
    // review is still open, and that review could still be rejected later.
    && s.ingest_status === 'persisted'
    && s.resolved !== 0
    // A rejected electronic filing cannot preserve the paper document's trades.
    && !(s.resolved === 1 && (s.resolution_kind === 'rejected' || s.resolution_kind === 'orphan_deleted'));
}

export async function closePaperCopyIfDuplicate(
  env: Env,
  docId: string,
  nowIso = new Date().toISOString(),
): Promise<PaperCopyCloseResult> {
  const skip = (reason: string, containment?: number): PaperCopyCloseResult => ({
    closed: false, docId, reason, ...(containment === undefined ? {} : { containment }),
  });
  if (!isPaperCopyDocId(docId)) return skip('not_paper_scan');

  const review = await get<ReviewRow>(
    env.DB,
    `SELECT rq.doc_id, rq.payload, rq.resolved, rq.review_revision,
            rq.agreement_suppressed_at, rq.agreement_suppression_reason,
            f.chamber, f.filer_id, f.filed_date, f.ingest_status
       FROM review_queue rq
       JOIN filings f ON f.doc_id = rq.doc_id
      WHERE rq.doc_id = ?`,
    [docId],
  );
  // Every resolved review, including a human decision, is final.
  if (!review || review.resolved !== 0) return skip('not_open');
  if (isHumanHold(review)) return skip('human_hold');
  if (review.ingest_status === 'persisted') return skip('already_published');
  if (review.chamber !== 'house' || !review.filer_id?.trim() || !review.filed_date?.trim()) {
    return skip('missing_identity');
  }

  const siblingParams: SqlParam[] = [review.filer_id, review.filed_date, docId];
  const siblings = await all<SiblingRow>(env.DB, SIBLING_SQL, siblingParams);
  const candidates = siblings.filter(eligibleSibling);
  if (candidates.length === 0) return skip('no_sibling');

  const paper = await loadRows(env.DB, docId, review.payload);
  // Unseen paper rows may contain new trades, so incomplete evidence stays open.
  if (paper.malformed || paper.incomplete) return skip('paper_payload_incomplete');
  if (paper.selected.length < MIN_PAPER_ROWS) return skip('too_few_rows');
  if (paper.otherLiveSources) return skip('other_live_sources');

  let bestContainment = 0;
  for (const sibling of candidates) {
    const electronic = await loadRows(env.DB, sibling.doc_id, sibling.payload);
    // Only trades actually persisted and still active on the published sibling
    // can preserve the paper trades.  Its review payload may be stale.
    const keys = keyCounts(electronic.stored);
    if (keys.size === 0) continue;
    const { matched, containment } = measure(paper.selected, keys);
    bestContainment = Math.max(bestContainment, containment);
    if (containment < MIN_CONTAINMENT) continue;
    // A smaller, divergent representation could hide new trades.
    const secondary = paper.selected === paper.stored ? paper.payload : paper.stored;
    if (secondary.length > 0 && measure(secondary, keys).containment < MIN_CONTAINMENT) continue;

    const freshPaper = await loadRows(env.DB, docId, review.payload);
    const freshSiblings = await all<SiblingRow>(env.DB, SIBLING_SQL, siblingParams);
    const freshSibling = freshSiblings.find((s) => s.doc_id === sibling.doc_id);
    if (
      !freshSibling || !eligibleSibling(freshSibling)
      || freshSibling.payload !== sibling.payload
      || freshSibling.ingest_status !== sibling.ingest_status
      || freshPaper.snapshot !== paper.snapshot
    ) return skip('changed');
    const freshElectronic = await loadRows(env.DB, sibling.doc_id, freshSibling.payload);
    if (freshElectronic.snapshot !== electronic.snapshot) return skip('changed');

    const rejectionReason = paperCopyDuplicateReason(sibling.doc_id);
    const guard = `EXISTS (
            SELECT 1 FROM review_queue g
              JOIN filings gf ON gf.doc_id = g.doc_id
             WHERE g.doc_id = ? AND g.resolved = 0 AND g.review_revision = ?
               AND g.payload IS ?
               AND gf.chamber = 'house' AND gf.filer_id = ? AND gf.filed_date = ?
               AND COALESCE(gf.ingest_status, '') <> 'persisted'
          )
          AND EXISTS (
            SELECT 1 FROM filings sf
             WHERE sf.doc_id = ? AND sf.chamber = 'house'
               AND sf.filer_id = ? AND sf.filed_date = ?
               AND sf.ingest_status = 'persisted'
               AND NOT EXISTS (
                 SELECT 1 FROM review_queue sr
                  WHERE sr.doc_id = sf.doc_id
                    AND (sr.resolved = 0
                      OR (sr.resolved = 1 AND sr.resolution_kind IN ('rejected', 'orphan_deleted')))
               )
          )
          AND (SELECT COUNT(*) FROM transactions st
                WHERE st.doc_id = ? AND st.deprecated_at IS NULL) = ?
          AND NOT EXISTS (
                SELECT 1 FROM json_each(?) expected
                 WHERE NOT EXISTS (
                   SELECT 1 FROM transactions st
                    WHERE st.id = json_extract(expected.value, '$[0]')
                      AND st.doc_id = ?
                      AND st.deprecated_at IS NULL
                      AND st.tx_date IS json_extract(expected.value, '$[1]')
                      AND st.tx_type IS json_extract(expected.value, '$[2]')
                      AND st.asset_name IS json_extract(expected.value, '$[3]')
                      AND st.ticker IS json_extract(expected.value, '$[4]')
                      AND st.amount_min IS json_extract(expected.value, '$[5]')
                      AND st.owner IS json_extract(expected.value, '$[6]')
                      AND st.amount_max IS json_extract(expected.value, '$[7]')
                 )
              )`;
    const guardParams: SqlParam[] = [
      docId, review.review_revision, review.payload, review.filer_id, review.filed_date,
      sibling.doc_id, review.filer_id, review.filed_date,
      sibling.doc_id, electronic.stored.length,
      electronic.liveSnapshot, sibling.doc_id,
    ];

    // The first statement may deprecate only the paper rows that were verified.
    // Later statements in the same batch verify that those exact rows were
    // deprecated by this close and that no new paper rows became active.
    const paperIdentity = ['tx_date', 'tx_type', 'asset_name', 'ticker', 'amount_min', 'owner', 'amount_max', 'source']
      .map((column, i) => "AND pt." + column + " IS json_extract(pe.value, '$[" + (i + 1) + "]')")
      .join(' ');
    const paperRowsGuard = (deprecated: boolean): string => `AND (SELECT COUNT(*) FROM transactions pt
                  WHERE pt.doc_id = ? AND pt.deprecated_at IS NULL) = ?
            AND NOT EXISTS (
                  SELECT 1 FROM json_each(?) pe
                   WHERE NOT EXISTS (
                     SELECT 1 FROM transactions pt
                      WHERE pt.id = json_extract(pe.value, '$[0]')
                        AND pt.doc_id = ?
                        AND ${deprecated ? 'pt.deprecated_at = ? AND pt.deprecated_reason = ?' : 'pt.deprecated_at IS NULL'}
                        ${paperIdentity}
                   )
                )`;
    const initialGuard = guard + '\n            ' + paperRowsGuard(false);
    const finalGuard = guard + '\n            ' + paperRowsGuard(true);
    const initialGuardParams: SqlParam[] = [
      ...guardParams, docId, paper.stored.length, paper.liveSnapshot, docId,
    ];
    const finalGuardParams: SqlParam[] = [
      ...guardParams, docId, 0, paper.liveSnapshot, docId, nowIso, rejectionReason,
    ];

    const results = await batch(env.DB, [
      [
        `UPDATE transactions
            SET deprecated_at = ?, deprecated_reason = ?
          WHERE doc_id = ? AND source IN (${PIPELINE_TX_SOURCES_SQL})
            AND deprecated_at IS NULL
            AND ${initialGuard}`,
        [nowIso, rejectionReason, docId, ...initialGuardParams],
      ],
      [
        `UPDATE filings SET ingest_status = 'error'
          WHERE doc_id = ? AND ${finalGuard}`,
        [docId, ...finalGuardParams],
      ],
      [
        `UPDATE review_queue
            SET resolved = 1,
                reason = ?,
                agreement_claim_token = NULL,
                agreement_claimed_at = NULL,
                agreement_suppressed_at = ?,
                agreement_suppression_reason = ?,
                resolution_kind = 'rejected',
                resolution_reason = ?,
                resolved_at = ?,
                review_revision = review_revision + 1
          WHERE doc_id = ? AND resolved = 0 AND review_revision = ?
            AND ${finalGuard}`,
        [
          rejectionReason, nowIso, rejectionReason, rejectionReason, nowIso,
          docId, review.review_revision, ...finalGuardParams,
        ],
      ],
    ]);
    if ((results[2]?.meta?.changes ?? 0) === 0) return skip('changed');

    try {
      await recordIngestionDecision(env.DB, {
        docId,
        action: 'rejected',
        source: 'pipeline',
        actor: 'pipeline:paper-copy-duplicate-close',
        reason: rejectionReason,
        payload: {
          siblingDocId: sibling.doc_id,
          paperRows: paper.selected.length,
          matchedRows: matched,
          containment,
          siblingRows: electronic.stored.length,
        },
        createdAt: nowIso,
      });
    } catch (err) {
      console.error('paper-copy-duplicate-close: audit receipt failed', docId, (err as Error).message);
    }
    return { closed: true, docId, siblingDocId: sibling.doc_id, containment };
  }
  return skip('low_containment', bestContainment);
}

/** Fail-soft hook: a comparison error leaves the review open for the hourly sweep. */
export async function tryClosePaperCopyOnReview(env: Env, docId: string): Promise<boolean> {
  if (!isPaperCopyDocId(docId)) return false;
  try {
    return (await closePaperCopyIfDuplicate(env, docId)).closed;
  } catch (err) {
    console.warn('paper-copy-duplicate-close: left review open', docId, (err as Error).message);
    return false;
  }
}

export async function reconcilePaperCopyDuplicates(
  env: Env,
  opts: { now?: Date; signal?: AbortSignal; limit?: number } = {},
): Promise<PaperCopyReconcileResult> {
  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();
  const limit = Math.max(1, Math.min(Math.floor(opts.limit ?? 200), 1000));
  let scanned = 0;
  let rejected = 0;
  let cursor = '';
  const errors: string[] = [];
  const paperSql = "(rq.doc_id GLOB 'H-[0-9][0-9][0-9][0-9]-911[0-9][0-9][0-9][0-9]' "
    + "OR rq.doc_id GLOB 'H-[0-9][0-9][0-9][0-9]-822[0-9][0-9][0-9][0-9]')";
  const count = await get<{ n: number }>(
    env.DB,
    "SELECT COUNT(*) AS n FROM review_queue rq WHERE rq.resolved = 0 AND " + paperSql,
    [],
  );
  const total = Number(count?.n ?? 0);
  if (total === 0) return { scanned: 0, rejected: 0 };
  // Rotate through hourly windows so open documents that remain unmatched
  // cannot starve later documents.
  const windows = Math.ceil(total / limit);
  const offset = (Math.floor(now.getTime() / 3_600_000) % windows) * limit;
  if (offset > 0) {
    const before = await get<{ doc_id: string }>(
      env.DB,
      "SELECT rq.doc_id FROM review_queue rq WHERE rq.resolved = 0 AND " + paperSql
        + " ORDER BY rq.doc_id LIMIT 1 OFFSET ?",
      [offset - 1],
    );
    cursor = before?.doc_id ?? '';
  }
  for (;;) {
    if (opts.signal?.aborted) throw new Error('autonomy sweeps aborted');
    if (scanned >= limit) break;
    const pageSize = Math.min(PAGE_SIZE, limit - scanned);
    const page = await all<{ doc_id: string }>(
      env.DB,
      `SELECT rq.doc_id
         FROM review_queue rq
        WHERE rq.resolved = 0
          AND (rq.doc_id GLOB 'H-[0-9][0-9][0-9][0-9]-911[0-9][0-9][0-9][0-9]'
            OR rq.doc_id GLOB 'H-[0-9][0-9][0-9][0-9]-822[0-9][0-9][0-9][0-9]')
          AND rq.doc_id > ?
        ORDER BY rq.doc_id
        LIMIT ?`,
      [cursor, pageSize],
    );
    for (const row of page) {
      if (opts.signal?.aborted) throw new Error('autonomy sweeps aborted');
      scanned += 1;
      try {
        const result = await closePaperCopyIfDuplicate(env, row.doc_id, nowIso);
        if (result.closed) rejected += 1;
      } catch (err) {
        errors.push(row.doc_id + ': ' + (err as Error).message);
      }
    }
    if (page.length < pageSize) break;
    cursor = page[page.length - 1].doc_id;
  }
  if (errors.length) throw new Error(errors.join('; '));
  return { scanned, rejected };
}
