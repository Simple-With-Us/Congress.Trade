import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'libsql';
import { z } from 'zod';
import { d1Database } from '../../prices/__tests__/sqliteD1.ts';
import { runMigrations } from '../migrations.ts';
import { createAdminApp } from '../routes.ts';
import { findElectronicOriginal, normalizePrintedFilingId } from '../../extraction/paperCopy.ts';
import type { Env } from '../../shared/types.ts';

// H-2026-9116458 was a 130-page hand-delivered printout of Rep. McBath's
// e-filed PTR H-2026-20035402 ("Filing ID #20035402" on every page).
const SubmitResponse = z.object({
  published: z.boolean(),
  duplicateOf: z.string().optional(),
  closed: z.boolean().optional(),
});

describe('paper copy of an e-filed House PTR', () => {
  let fileDb: Database.Database;
  let d1: ReturnType<typeof d1Database>;
  const sent: unknown[] = [];

  function makeEnv(): Env {
    return {
      DB: d1,
      RAW_FILES: { get: async () => null } as unknown,
      INGEST_QUEUE: { send: async (m: unknown) => { sent.push(m); } } as unknown,
      ADMIN_OPEN_IN_DEV: 'true',
      ADMIN_TOKEN: 'test-admin-token',
    } as unknown as Env;
  }

  async function insertFiling(docId: string, filerId: string | null, docKind: string) {
    await d1.prepare(
      `INSERT INTO filings (doc_id, chamber, filer_id, filing_type, filed_date, source_url, ingest_status, doc_kind, first_seen_at)
       VALUES (?, 'house', ?, 'P', '2026-12-22', 'https://example.com/x.pdf', 'needs_review', ?, ?)`,
    ).bind(docId, filerId, docKind, new Date().toISOString()).run();
  }

  async function submit(docId: string, printedFilingId?: string) {
    const app = createAdminApp();
    return app.request('/ingest-local-vision', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-admin-token' },
      body: JSON.stringify({
        docId,
        transactions: [],
        workerId: 'server_cpu_1',
        extractor: 'server_cpu_v1',
        source: 'server_cpu',
        ...(printedFilingId ? { printedFilingId } : {}),
      }),
    }, makeEnv());
  }

  beforeEach(async () => {
    fileDb = new Database(':memory:');
    d1 = d1Database(fileDb);
    sent.length = 0;
    await runMigrations(d1);
  });

  afterEach(() => {
    try { fileDb.close(); } catch { /* closed */ }
  });

  it('normalizes only 8-digit 20xxxxxx filing ids', () => {
    expect(normalizePrintedFilingId('20035402')).toBe('20035402');
    expect(normalizePrintedFilingId('#20035402')).toBe('20035402');
    expect(normalizePrintedFilingId('9116458')).toBeNull();
    expect(normalizePrintedFilingId('30035402')).toBeNull();
    expect(normalizePrintedFilingId(undefined)).toBeNull();
  });

  it('closes a zero-row paper scan as a named duplicate of the same filer\'s e-filed original', async () => {
    await insertFiling('H-2026-20035402', 'house-ga07-lucia-kay-mcbath', 'text_pdf');
    await insertFiling('H-2026-9116458', 'house-ga07-lucia-kay-mcbath', 'scanned_pdf');

    const res = await submit('H-2026-9116458', '20035402');
    expect(res.status).toBe(200);
    const json = SubmitResponse.parse(await res.json());
    expect(json.duplicateOf).toBe('H-2026-20035402');
    expect(json.closed).toBe(true);
    expect(json.published).toBe(false);

    const review = await d1.prepare(
      'SELECT resolved, resolution_kind, resolution_reason FROM review_queue WHERE doc_id = ?',
    ).bind('H-2026-9116458').first<{ resolved: number; resolution_kind: string; resolution_reason: string }>();
    expect(review).toMatchObject({
      resolved: 1,
      resolution_kind: 'rejected',
      resolution_reason: 'duplicate_paper_copy_of:H-2026-20035402',
    });
    const filing = await d1.prepare('SELECT ingest_status, error FROM filings WHERE doc_id = ?')
      .bind('H-2026-9116458').first<{ ingest_status: string; error: string }>();
    expect(filing).toMatchObject({ ingest_status: 'error', error: 'duplicate_paper_copy_of:H-2026-20035402' });
    const decision = await d1.prepare(
      "SELECT reason FROM ingestion_decisions WHERE doc_id = ? AND action = 'rejected'",
    ).bind('H-2026-9116458').first<{ reason: string }>();
    expect(decision?.reason).toBe('duplicate_paper_copy_of:H-2026-20035402');
  });

  it('resolves an already-open review row for the paper scan', async () => {
    await insertFiling('H-2026-20035402', 'f1', 'text_pdf');
    await insertFiling('H-2026-9116458', 'f1', 'scanned_pdf');
    await d1.prepare(
      "INSERT INTO review_queue (doc_id, reason, created_at, resolved) VALUES (?, 'extract_empty_failure', ?, 0)",
    ).bind('H-2026-9116458', new Date().toISOString()).run();
    const res = await submit('H-2026-9116458', '20035402');
    expect(SubmitResponse.parse(await res.json()).closed).toBe(true);
    const review = await d1.prepare('SELECT resolved, resolution_kind FROM review_queue WHERE doc_id = ?')
      .bind('H-2026-9116458').first<{ resolved: number; resolution_kind: string }>();
    expect(review).toMatchObject({ resolved: 1, resolution_kind: 'rejected' });
  });

  it('does not treat a printed id from another filer, an unknown id, or a missing filer as a duplicate', async () => {
    await insertFiling('H-2026-20035402', 'other-filer', 'text_pdf');
    await insertFiling('H-2026-9116458', 'f1', 'scanned_pdf');
    await insertFiling('H-2026-9116459', null, 'scanned_pdf');
    expect(await findElectronicOriginal(d1, 'H-2026-9116458', '20035402')).toBeNull();
    expect(await findElectronicOriginal(d1, 'H-2026-9116458', '20099999')).toBeNull();
    expect(await findElectronicOriginal(d1, 'H-2026-9116459', '20035402')).toBeNull();
    // An e-filed doc is never a "paper copy" of anything.
    expect(await findElectronicOriginal(d1, 'H-2026-20035402', '20035402')).toBeNull();

    const res = await submit('H-2026-9116458', '20035402');
    const json = SubmitResponse.parse(await res.json());
    expect(json.duplicateOf).toBeUndefined();
  });

  it('finds the same-filer original even when another filer holds the id under a later year', async () => {
    await insertFiling('H-2026-20035402', 'f1', 'text_pdf');
    await insertFiling('H-2027-20035402', 'other-filer', 'text_pdf');
    await insertFiling('H-2027-9116501', 'f1', 'scanned_pdf');
    expect(await findElectronicOriginal(d1, 'H-2027-9116501', '20035402')).toBe('H-2026-20035402');
  });

  it('never closes a paper doc that is persisted or has live rows', async () => {
    await insertFiling('H-2026-20035402', 'f1', 'text_pdf');
    await insertFiling('H-2026-9116458', 'f1', 'scanned_pdf');
    await d1.prepare(
      "INSERT INTO transactions (id, doc_id, filer_id, tx_date, asset_name, tx_type, source, created_at) VALUES ('t1', 'H-2026-9116458', 'f1', '2026-10-01', 'X', 'B', 'server_cpu', ?)",
    ).bind(new Date().toISOString()).run();
    const res = await submit('H-2026-9116458', '20035402');
    const json = SubmitResponse.parse(await res.json());
    expect(json.closed).toBe(false);
    const review = await d1.prepare('SELECT resolved FROM review_queue WHERE doc_id = ?')
      .bind('H-2026-9116458').first<{ resolved: number }>();
    expect(review).toBeNull();
    const filing = await d1.prepare('SELECT ingest_status FROM filings WHERE doc_id = ?')
      .bind('H-2026-9116458').first<{ ingest_status: string }>();
    expect(filing?.ingest_status).toBe('needs_review');
  });

  it('matches an original filed the year before the printout', async () => {
    await insertFiling('H-2026-20035402', 'f1', 'text_pdf');
    await insertFiling('H-2027-9116500', 'f1', 'scanned_pdf');
    expect(await findElectronicOriginal(d1, 'H-2027-9116500', '20035402')).toBe('H-2026-20035402');
  });

  it('admin reject records a stated resolutionReason instead of the queue reason', async () => {
    await insertFiling('H-2026-9116458', 'f1', 'scanned_pdf');
    await d1.prepare(
      "INSERT INTO review_queue (doc_id, reason, created_at, resolved, review_revision) VALUES (?, 'extract_empty_failure,no_transactions_extracted', ?, 0, 1)",
    ).bind('H-2026-9116458', new Date().toISOString()).run();
    const app = createAdminApp();
    const bad = await app.request('/review/H-2026-9116458', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-admin-token' },
      body: JSON.stringify({ decision: 'reject', reviewRevision: 1, resolutionReason: 'x' }),
    }, makeEnv());
    expect(bad.status).toBe(400);
    // null / blank mean "not given": the reject succeeds with the queue reason.
    for (const [i, blank] of [null, '', '   '].entries()) {
      const docId = `H-2026-911650${i}`;
      await insertFiling(docId, 'f1', 'scanned_pdf');
      await d1.prepare(
        "INSERT INTO review_queue (doc_id, reason, created_at, resolved, review_revision) VALUES (?, 'extract_empty_failure', ?, 0, 1)",
      ).bind(docId, new Date().toISOString()).run();
      const ok = await app.request(`/review/${docId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-admin-token' },
        body: JSON.stringify({ decision: 'reject', reviewRevision: 1, resolutionReason: blank }),
      }, makeEnv());
      expect(ok.status).toBe(200);
      const row = await d1.prepare('SELECT resolution_reason FROM review_queue WHERE doc_id = ?')
        .bind(docId).first<{ resolution_reason: string }>();
      expect(row?.resolution_reason).toBe('rejected: extract_empty_failure');
    }
    const res = await app.request('/review/H-2026-9116458', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-admin-token' },
      body: JSON.stringify({
        decision: 'reject',
        reviewRevision: 1,
        resolutionReason: 'duplicate_paper_copy_of:H-2026-20035402',
      }),
    }, makeEnv());
    expect(res.status).toBe(200);
    const review = await d1.prepare('SELECT resolution_reason FROM review_queue WHERE doc_id = ?')
      .bind('H-2026-9116458').first<{ resolution_reason: string }>();
    expect(review?.resolution_reason).toBe('rejected: duplicate_paper_copy_of:H-2026-20035402');
  });
});
