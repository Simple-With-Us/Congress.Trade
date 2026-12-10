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
 * - the House PDF url must carry the same year and number as the doc id;
 * - the row is inserted as `needs_review`, so no pipeline stage extracts or
 *   publishes it; publishing stays a separate, explicit manual review.
 */
import { rawKeyFor } from '../ingestion/fetcher.ts';
import { preclassifyDocKind } from '../ingestion/watcher.ts';
import { get, run } from '../shared/db.ts';
import { recordIngestionDecision } from '../shared/ingestionDecisions.ts';
import { trackedFetch } from '../shared/thirdPartyTelemetry.ts';
import { z } from 'zod';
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

/** Largest wait for the official source, headers and body together. */
export const RESTORE_FETCH_TIMEOUT_MS = 30_000;

/** A real calendar date (rejects 2015-02-31 and 2015-13-01) that is not in the future. */
function isRealPastDate(value: string, now: Date): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) return false;
  return y >= 1990 && t.getTime() <= now.getTime() + 24 * 3600 * 1000;
}

/** Strict request body: unknown keys, wrong types and impossible dates are 400s. */
export const RestoreFilingBodySchema = z
  .object({
    sourceUrl: z.string().min(1).max(2000),
    filerId: z.string().trim().max(200).nullish(),
    filedDate: z.string().refine((v) => isRealPastDate(v, new Date()), 'filedDate must be a real YYYY-MM-DD date that is not in the future'),
  })
  .strict();

export type RestoreFilingBody = z.infer<typeof RestoreFilingBodySchema>;

export type RestoreResult = { status: 200 | 400 | 404 | 409 | 500 | 502; body: Record<string, unknown> };

function chamberFor(docId: string): 'house' | 'executive' | null {
  if (/^H-\d{4}-\d{1,12}$/.test(docId)) return 'house';
  if (/^E-[A-Za-z0-9-]{1,200}$/.test(docId)) return 'executive';
  return null;
}

const HOUSE_HOST = 'disclosures-clerk.house.gov';

/**
 * House ids are H-{year}-{number} and the Clerk URL carries the same year and
 * number, so a mismatched URL (a different member's PDF) is refused before it
 * is stored under this doc's key.  Executive ids are name slugs with no URL
 * counterpart, so executive restores are limited to the OGE hosts.
 */
function sourceMatchesDoc(docId: string, chamber: 'house' | 'executive', url: URL): string | null {
  if (chamber === 'house') {
    const m = /^H-(\d{4})-(\d+)$/.exec(docId);
    if (url.hostname !== HOUSE_HOST) return `House doc ${docId} must come from ${HOUSE_HOST}`;
    if (!m || url.pathname !== `/public_disc/ptr-pdfs/${m[1]}/${m[2]}.pdf`) {
      return `sourceUrl path must be /public_disc/ptr-pdfs/${m?.[1]}/${m?.[2]}.pdf for ${docId}`;
    }
    return null;
  }
  return url.hostname === HOUSE_HOST ? 'executive doc must come from an OGE host' : null;
}

/** Read the body with a running byte cap so an oversized source never fully buffers. */
async function readCapped(res: Response, maxBytes: number): Promise<Uint8Array | null> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    return buf.byteLength > maxBytes ? null : buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/** The only bindings restoreFiling touches, so tests can fake them without casts. */
export interface RestoreEnv {
  DB: Env['DB'];
  RAW_FILES?: {
    put(key: string, value: Uint8Array, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
    delete(key: string): Promise<unknown>;
  };
}

export async function restoreFiling(
  env: RestoreEnv,
  docId: string,
  rawBody: unknown,
  fetchImpl: typeof fetch = fetch,
): Promise<RestoreResult> {
  const chamber = chamberFor(docId);
  if (!chamber) return { status: 400, body: { error: 'restore supports House (H-YYYY-n) and executive (E-...) doc ids only' } };
  const parsed = RestoreFilingBodySchema.safeParse(rawBody ?? {});
  if (!parsed.success) {
    return { status: 400, body: { error: 'invalid restore request', issues: parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`) } };
  }
  const body = parsed.data;
  let url: URL;
  try {
    url = new URL(body.sourceUrl);
  } catch {
    return { status: 400, body: { error: 'sourceUrl is not a valid URL' } };
  }
  if (url.protocol !== 'https:' || !OFFICIAL_SOURCE_HOSTS.includes(url.hostname)) {
    return { status: 400, body: { error: `sourceUrl must be https on an official source host (${OFFICIAL_SOURCE_HOSTS.join(', ')})` } };
  }
  const mismatch = sourceMatchesDoc(docId, chamber, url);
  if (mismatch) return { status: 400, body: { error: mismatch } };
  if (!env.RAW_FILES) return { status: 502, body: { error: 'RAW_FILES binding unavailable' } };

  const known = await get<{ n: number }>(env.DB, 'SELECT COUNT(*) AS n FROM review_queue WHERE doc_id = ?', [docId]);
  if (!known || known.n === 0) return { status: 404, body: { error: 'no review_queue item for this doc; restore only re-creates filings CT already knew' } };
  const existing = await get<{ doc_id: string }>(env.DB, 'SELECT doc_id FROM filings WHERE doc_id = ?', [docId]);
  if (existing) return { status: 409, body: { error: 'filing row already exists', docId } };
  // Same invariant as insertFilingIfNew: a filing never points at a filer CT
  // has no row for, or its trades would publish under a nameless filer.
  const filerId = body.filerId?.trim() ? body.filerId.trim() : null;
  if (filerId) {
    const filer = await get<{ bioguide_id: string }>(env.DB, 'SELECT bioguide_id FROM filers WHERE bioguide_id = ?', [filerId]);
    if (!filer) return { status: 400, body: { error: 'filerId has no filers row', filerId } };
  }

  let res: Response;
  try {
    res = await trackedFetch(
      url.toString(),
      { redirect: 'manual', signal: AbortSignal.timeout(RESTORE_FETCH_TIMEOUT_MS) },
      { service: 'filing-discovery', operation: 'restore-filing-source', dynamicTarget: 'filing-source' },
      fetchImpl,
    );
  } catch (err) {
    return { status: 502, body: { error: `source fetch failed: ${(err as Error).message}` } };
  }
  if (res.status !== 200) return { status: 502, body: { error: `source returned HTTP ${res.status}` } };
  let bytes: Uint8Array | null;
  try {
    bytes = await readCapped(res, RESTORE_MAX_BYTES);
  } catch (err) {
    return { status: 502, body: { error: `source fetch failed: ${(err as Error).message}` } };
  }
  if (!bytes) return { status: 502, body: { error: 'source document exceeds the size limit' } };
  const isPdf = bytes.length >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
  if (!isPdf) return { status: 502, body: { error: 'source did not return a PDF' } };

  const key = rawKeyFor(docId);
  await env.RAW_FILES.put(key, bytes, { httpMetadata: { contentType: 'application/pdf' } });
  const nowIso = new Date().toISOString();
  // Executive 278-T ids end in '-278t'; the House uses the generic 'P'.
  const filingType = chamber === 'executive' && docId.toLowerCase().endsWith('-278t') ? '278T' : 'P';
  try {
    // Plain INSERT (not OR IGNORE): any constraint failure must surface as
    // itself, not be reported as a duplicate.
    await run(
      env.DB,
      `INSERT INTO filings
         (doc_id, chamber, filer_id, filing_type, filed_date, source_url, raw_object_key,
          ingest_status, doc_kind, first_seen_at, discovered_via)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'needs_review', ?, ?, 'admin_restore')`,
      [docId, chamber, filerId, filingType, body.filedDate, url.toString(), key, preclassifyDocKind(url.toString(), chamber), nowIso],
    );
  } catch (err) {
    const raced = await get<{ doc_id: string }>(env.DB, 'SELECT doc_id FROM filings WHERE doc_id = ?', [docId]);
    // A row that appeared meanwhile owns the stored PDF; otherwise the PDF is an orphan.
    if (raced) return { status: 409, body: { error: 'filing row already exists', docId } };
    await env.RAW_FILES.delete(key).catch(() => undefined);
    return { status: 500, body: { error: `filing insert failed: ${(err as Error).message}` } };
  }
  // A restore is always a retroactive backfill: it never notifies subscribers
  // or any agent webhook, and the audit trail says so.
  await recordIngestionDecision(env.DB, {
    docId,
    action: 'filing_restored',
    source: 'admin',
    reason: 'restored purged filing from its official source',
    payload: { sourceUrl: url.toString(), filingType, retroactive: true, silent: true, webhookSuppressed: true },
    createdAt: nowIso,
  });
  return { status: 200, body: { restored: true, silent: true, docId, chamber, filingType, rawObjectKey: key, bytes: bytes.byteLength } };
}
