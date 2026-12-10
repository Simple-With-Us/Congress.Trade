import { describe, it, expect, vi, beforeEach } from 'vitest';
import { buildAdminRouter } from '../routes.ts';
import { isKnownTransactionReport } from '../../extraction/transactionReport.ts';

const notifySpy = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../../ingestion/reviewQueueNotify.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../ingestion/reviewQueueNotify.ts')>()),
  notifyReviewQueuePublisher: notifySpy,
}));

const app = buildAdminRouter();
beforeEach(() => notifySpy.mockClear());

describe('isKnownTransactionReport', () => {
  it('treats PTRs and OGE 278-Ts as transaction reports, not annual/termination reports or feed leads', () => {
    expect(isKnownTransactionReport('H-2026-20035118')).toBe(true);
    expect(isKnownTransactionReport('S-fda235b3-bad7-4637-8fa1-053f354d929c')).toBe(true);
    expect(isKnownTransactionReport('E-2025-tulsi-gabbard-05-21-2025-278t')).toBe(true);
    expect(isKnownTransactionReport('E-2026-scott-a-kupor-06-22-2026-278t-1')).toBe(true);
    expect(isKnownTransactionReport('E-undated-pam-bondi-2026-278term')).toBe(false);
    expect(isKnownTransactionReport('E-2026-jane-doe-2026-278e')).toBe(false);
    expect(isKnownTransactionReport('provider-missing-quiver-house-quiver-abc')).toBe(false);
    expect(isKnownTransactionReport(null)).toBe(false);
  });
});

describe('POST /review/:docId/reopen-rejected on a zero-row verified_empty close', () => {
  async function setup(docId: string) {
    const { default: Database } = await import('libsql');
    const { d1Database } = await import('../../prices/__tests__/sqliteD1.ts');
    const { runMigrations } = await import('../migrations.ts');
    const fileDb = new Database(':memory:');
    const d1 = d1Database(fileDb);
    await runMigrations(d1);
    // Agreement-cascade columns come from the cascade's own schema step.
    for (const col of [
      'agreement_attempted_at TEXT', 'agreement_attempts INTEGER DEFAULT 0', 'agreement_tier TEXT',
      'agreement_next_attempt_at TEXT', 'agreement_claim_token TEXT', 'agreement_claimed_at TEXT',
      'agreement_suppressed_at TEXT', 'agreement_suppression_reason TEXT',
    ]) {
      await d1.prepare(`ALTER TABLE review_queue ADD COLUMN ${col}`).run().catch(() => undefined);
    }
    await d1.prepare(
      `INSERT INTO filings (doc_id, chamber, ingest_status, filing_type, first_seen_at, raw_object_key)
       VALUES (?, 'executive', 'verified_empty', 'P', '2026-08-04T00:00:00.000Z', ?)`,
    ).bind(docId, `raw/${docId}`).run();
    await d1.prepare(
      `INSERT INTO review_queue (doc_id, reason, payload, created_at, resolved, review_revision)
       VALUES (?, 'extract_empty_failure,no_transactions_extracted', '{}', '2026-08-04T00:00:00.000Z', 0, 1)`,
    ).bind(docId).run();
    await d1.prepare(
      `UPDATE review_queue SET resolved = 1, resolution_kind = 'verified_empty',
              resolution_reason = 'doc_class_empty_no_transactions', resolved_at = CURRENT_TIMESTAMP,
              review_revision = 2
        WHERE doc_id = ?`,
    ).bind(docId).run();
    const env = { ADMIN_TOKEN: 'test-token', DB: d1 } as never;
    const reopen = (body: unknown) => app.request(
      `/review/${docId}/reopen-rejected`,
      { method: 'POST', headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      env,
    );
    return { d1, fileDb, reopen };
  }

  it('reopens a 278-T that was closed verified_empty with zero rows', async () => {
    const docId = 'E-2025-tulsi-gabbard-05-21-2025-278t';
    const { d1, fileDb, reopen } = await setup(docId);
    try {
      const res = await reopen({ reviewRevision: 2, reason: 'zero-row close was an extraction failure' });
      expect(res.status).toBe(200);
      const row = await d1.prepare('SELECT resolved, resolution_kind, review_revision FROM review_queue WHERE doc_id = ?')
        .bind(docId).first<{ resolved: number; resolution_kind: string | null; review_revision: number }>();
      expect(row).toMatchObject({ resolved: 0, resolution_kind: null, review_revision: 3 });
      const filing = await d1.prepare('SELECT ingest_status FROM filings WHERE doc_id = ?')
        .bind(docId).first<{ ingest_status: string }>();
      expect(filing?.ingest_status).toBe('needs_review');
    } finally {
      fileDb.close();
    }
  });

  it('still refuses to reopen a verified_empty annual (278-E) report', async () => {
    const docId = 'E-2026-jane-doe-2026-278e';
    const { fileDb, reopen } = await setup(docId);
    try {
      const res = await reopen({ reviewRevision: 2 });
      expect(res.status).toBe(409);
    } finally {
      fileDb.close();
    }
  });

  it('marks a silent reopen retroactive (no agent wake) but leaves a normal reopen live, and audits the silent flag', async () => {
    const loud = 'E-2025-tulsi-gabbard-05-21-2025-278t';
    const a = await setup(loud);
    try {
      expect((await a.reopen({ reviewRevision: 2 })).status).toBe(200);
      expect(notifySpy).toHaveBeenCalledTimes(1);
      expect(notifySpy.mock.calls[0][1]).toMatchObject({ docId: loud, kind: 'reopen', retroactive: false });
    } finally {
      a.fileDb.close();
    }
    notifySpy.mockClear();
    const quiet = 'E-2025-tulsi-gabbard-06-21-2025-278t';
    const b = await setup(quiet);
    try {
      const res = await b.reopen({ reviewRevision: 2, silent: true });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ reopened: true, silent: true });
      expect(notifySpy).toHaveBeenCalledTimes(1);
      expect(notifySpy.mock.calls[0][1]).toMatchObject({ docId: quiet, retroactive: true });
      const decision = await b.d1.prepare('SELECT payload FROM ingestion_decisions WHERE doc_id = ? AND action = ?')
        .bind(quiet, 'reopened_after_reject').first<{ payload: string }>();
      expect(JSON.parse(decision?.payload ?? '{}')).toEqual({ retroactive: true, silent: true, webhookSuppressed: true });
    } finally {
      b.fileDb.close();
    }
  });

  it('treats suppressDelivery on a reopen as the same retroactive flag', async () => {
    const docId = 'E-2025-tulsi-gabbard-08-21-2025-278t';
    const { fileDb, reopen } = await setup(docId);
    try {
      expect((await reopen({ reviewRevision: 2, suppressDelivery: true })).status).toBe(200);
      expect(notifySpy.mock.calls[0][1]).toMatchObject({ docId, retroactive: true });
    } finally {
      fileDb.close();
    }
  });

  it('rejects a non-boolean silent flag', async () => {
    const { fileDb, reopen } = await setup('E-2025-tulsi-gabbard-07-21-2025-278t');
    try {
      expect((await reopen({ reviewRevision: 2, silent: 'yes' })).status).toBe(400);
      expect(notifySpy).not.toHaveBeenCalled();
    } finally {
      fileDb.close();
    }
  });
});
