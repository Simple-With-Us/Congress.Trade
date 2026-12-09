/**
 * POST /api/admin/filings/:docId/restore — re-create a purged filing from its
 * official source (GB-PUBLISHER backlog recovery).
 *
 * Some old review-queue items (2015 and 2021 House PTRs, a few OGE 278-Ts)
 * outlived their `filings` row.  Without that row the manual review path can
 * only resolve the item as an orphan, so the trades can never be published
 * even after a human reads them from the source PDF.  This route restores the
 * row and the stored original, and nothing else:
 *
 * - only for a doc CT already knows (a review_queue row exists) that has no
 *   filings row;
 * - only from an official source host (House Clerk, OGE);
 * - the body must be a real PDF, stored at the same `raw/{docId}` key the
 *   fetcher uses;
 * - the row is inserted as `needs_review`, so no pipeline stage extracts or
 *   publishes it; publishing stays a separate, explicit manual review.
 */
import { rawKeyFor } from '../ingestion/fetcher.ts';
import { preclassifyDocKind } from '../ingestion/watcher.ts';
import { get, run } from '../shared/db.ts';
import { trackedFetch } from '../shared/thirdPartyTelemetry.ts';
import type { Env } from '../shared/types.ts';

/** Hosts whose documents are official disclosure sources. */
export const OFFICIAL_SOURCE_HOSTS: readonly string[] = [
  'disclosures-clerk.house.gov',
  'extapps2.oge.gov',
  'www.oge.gov',
  'oge.gov',
];

/** 50 MB: far above any PTR or 278-T, small enough to stay safe in a Worker. */
export const RESTORE_MAX_BYTES = 50 * 1024 * 1024;

export interface RestoreFilingBody {
  sourceUrl?: unknown;
  filerId?: unknown;
  filedDate?: unknown;
}

export type RestoreResult = { status: 200 | 400 | 404 | 409 | 502; body: Record<string, unknown> };

function chamberFor(docId: string): 'house' | 'executive' | null {
  if (/^H-\d{4}-\d{1,12}$/.test(docId)) return 'house';
  if (/^E-[A-Za-z0-9-]{1,200}$/.test(docId)) return 'executive';
  return null;
}

export async function restoreFiling(
  env: Env,
  docId: string,
  body: RestoreFilingBody,
  fetchImpl: typeof fetch = fetch,
): Promise<RestoreResult> {
  const chamber = chamberFor(docId);
  if (!chamber) return { status: 400, body: { error: 'restore supports House (H-YYYY-n) and executive (E-...) doc ids only' } };
  if (typeof body.sourceUrl !== 'string') return { status: 400, body: { error: 'sourceUrl is required' } };
  let url: URL;
  try {
    url = new URL(body.sourceUrl);
  } catch {
    return { status: 400, body: { error: 'sourceUrl is not a valid URL' } };
  }
  if (url.protocol !== 'https:' || !OFFICIAL_SOURCE_HOSTS.includes(url.hostname)) {
    return { status: 400, body: { error: `sourceUrl must be https on an official source host (${OFFICIAL_SOURCE_HOSTS.join(', ')})` } };
  }
  if (body.filerId !== undefined && body.filerId !== null && (typeof body.filerId !== 'string' || body.filerId.length > 200)) {
    return { status: 400, body: { error: 'filerId must be a string when present' } };
  }
  if (typeof body.filedDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.filedDate)) {
    return { status: 400, body: { error: 'filedDate must be YYYY-MM-DD' } };
  }
  if (!env.RAW_FILES) return { status: 502, body: { error: 'RAW_FILES binding unavailable' } };

  const known = await get<{ n: number }>(env.DB, 'SELECT COUNT(*) AS n FROM review_queue WHERE doc_id = ?', [docId]);
  if (!known || known.n === 0) return { status: 404, body: { error: 'no review_queue item for this doc; restore only re-creates filings CT already knew' } };
  const existing = await get<{ doc_id: string }>(env.DB, 'SELECT doc_id FROM filings WHERE doc_id = ?', [docId]);
  if (existing) return { status: 409, body: { error: 'filing row already exists', docId } };

  let res: Response;
  try {
    res = await trackedFetch(
      url.toString(),
      { redirect: 'manual' },
      { service: 'filing-discovery', operation: 'restore-filing-source', dynamicTarget: 'filing-source' },
      fetchImpl,
    );
  } catch (err) {
    return { status: 502, body: { error: `source fetch failed: ${(err as Error).message}` } };
  }
  if (res.status !== 200) return { status: 502, body: { error: `source returned HTTP ${res.status}` } };
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength > RESTORE_MAX_BYTES) return { status: 502, body: { error: 'source document exceeds the size limit' } };
  const isPdf = bytes.length >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
  if (!isPdf) return { status: 502, body: { error: 'source did not return a PDF' } };

  const key = rawKeyFor(docId);
  await env.RAW_FILES.put(key, bytes, { httpMetadata: { contentType: 'application/pdf' } });
  const nowIso = new Date().toISOString();
  const filerId = typeof body.filerId === 'string' && body.filerId.trim() ? body.filerId.trim() : null;
  const inserted = await run(
    env.DB,
    `INSERT OR IGNORE INTO filings
       (doc_id, chamber, filer_id, filing_type, filed_date, source_url, raw_object_key,
        ingest_status, doc_kind, first_seen_at, discovered_via)
     VALUES (?, ?, ?, 'P', ?, ?, ?, 'needs_review', ?, ?, 'admin_restore')`,
    [docId, chamber, filerId, body.filedDate, url.toString(), key, preclassifyDocKind(url.toString(), chamber), nowIso],
  );
  if ((inserted?.meta?.changes ?? 0) === 0) return { status: 409, body: { error: 'filing row already exists', docId } };
  return { status: 200, body: { restored: true, docId, chamber, rawObjectKey: key, bytes: bytes.byteLength } };
}
