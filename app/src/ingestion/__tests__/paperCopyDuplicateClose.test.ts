import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'libsql';
import { d1Database } from '../../prices/__tests__/sqliteD1.ts';
import { runMigrations } from '../../admin/migrations.ts';
import { buildAdminRouter } from '../../admin/routes.ts';
import type { Env } from '../../shared/types.ts';
import {
  closePaperCopyIfDuplicate,
  reconcilePaperCopyDuplicates,
  PAPER_COPY_DUPLICATE_REJECT_PREFIX,
} from '../paperCopyDuplicateClose.ts';
import { closedPaperCopyDuplicateSql } from '../../shared/paperCopyDuplicate.ts';

const PAPER = 'H-2026-9116458';
const ELECTRONIC = 'H-2026-20035402';
const OTHER = 'H-2026-20049999';
const NOW = new Date('2027-01-01T21:00:00.000Z');

interface TestTx {
  txDate: string;
  txType: string;
  assetName: string;
  amountMin: number;
  owner?: string | null;
  amountMax?: number | null;
}

function rows(count: number, type = 'B'): TestTx[] {
  return Array.from({ length: count }, (_, i) => ({
    txDate: new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10),
    txType: type,
    assetName: 'OCR asset ' + i,
    amountMin: 1001,
    owner: 'self',
    amountMax: 15000,
  }));
}

describe('paperCopyDuplicateClose', () => {
  let fileDb: Database.Database;
  let d1: ReturnType<typeof d1Database>;
  let sent: unknown[];
  const app = buildAdminRouter();

  function makeEnv(): Env {
    return {
      DB: d1,
      ADMIN_TOKEN: 'admin-secret',
      INGEST_QUEUE: {
        send: async (m: unknown) => { sent.push(m); },
        sendBatch: async (m: unknown) => { sent.push(m); },
      },
    } as unknown as Env;
  }

  async function exec(sql: string, ...params: unknown[]) {
    return await d1.prepare(sql).bind(...params).run();
  }
  async function one<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T> {
    const row = await d1.prepare(sql).bind(...params).first<T>();
    if (row && typeof row === 'object') {
      const { _metadata, ...rest } = row as Record<string, unknown>;
      void _metadata;
      return rest as T;
    }
    return row as T;
  }
  async function filing(docId: string, filer = 'house-ga07-lucia-kay-mcbath', filed = '2026-12-22') {
    await exec(
      "INSERT INTO filings (doc_id, chamber, filer_id, filing_type, filed_date, ingest_status, doc_kind, first_seen_at, error) " +
      "VALUES (?, 'house', ?, 'P', ?, 'needs_review', ?, '2026-12-23T00:00:00.000Z', 'extract_empty_failure')",
      docId, filer, filed, docId === PAPER ? 'scanned_pdf' : 'text_pdf',
    );
  }
  async function review(docId: string, transactions: TestTx[], extra: Record<string, unknown> = {}) {
    await exec(
      "INSERT INTO review_queue (doc_id, reason, payload, created_at, resolved, review_revision) " +
      "VALUES (?, 'agreement_cascade_unresolved', ?, '2027-01-01T20:00:00.000Z', 0, 6)",
      docId, JSON.stringify({ transactions, transactionCount: transactions.length, truncated: false, ...extra }),
    );
  }
  async function store(docId: string, transactions: TestTx[]) {
    for (let i = 0; i < transactions.length; i++) {
      const tx = transactions[i];
      await exec(
        "INSERT INTO transactions (id, doc_id, tx_date, tx_type, source, owner, asset_name, amount_min, amount_max) VALUES (?, ?, ?, ?, 'local_mac', ?, ?, ?, ?)",
        docId + '-' + i, docId, tx.txDate, tx.txType,
        tx.owner ?? null, tx.assetName, tx.amountMin, tx.amountMax ?? null,
      );
    }
  }
  async function publish(docId = ELECTRONIC) {
    await exec("UPDATE filings SET ingest_status = 'persisted', error = NULL WHERE doc_id = ?", docId);
    await exec(
      "UPDATE review_queue SET resolved = 1, resolution_kind = 'published', resolved_at = '2027-01-01T20:30:00.000Z' WHERE doc_id = ?",
      docId,
    );
  }
  async function expectPaperOpen(result: Promise<unknown>, reason: string) {
    expect(await result).toMatchObject({ closed: false, reason });
    expect((await state()).resolved).toBe(0);
    expect(await liveRows(PAPER)).toBe(10);
    expect((await one<{ ingest_status: string }>("SELECT ingest_status FROM filings WHERE doc_id = ?", PAPER)).ingest_status)
      .toBe('needs_review');
  }
  async function seed(paperRows: TestTx[] = rows(10), electronicRows: TestTx[] = rows(20)) {
    await filing(PAPER);
    await filing(ELECTRONIC);
    await review(PAPER, paperRows);
    await review(ELECTRONIC, electronicRows);
  }
  const liveRows = async (docId: string) => (await one<{ n: number }>(
    "SELECT COUNT(*) AS n FROM transactions WHERE doc_id = ? AND deprecated_at IS NULL", docId,
  )).n;
  const state = (docId = PAPER) => one<{
    resolved: number; resolution_kind: string | null; resolution_reason: string | null; review_revision: number;
  }>("SELECT resolved, resolution_kind, resolution_reason, review_revision FROM review_queue WHERE doc_id = ?", docId);

  function admin(path: string, body?: unknown) {
    return app.request(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer admin-secret', 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }, makeEnv());
  }

  beforeEach(async () => {
    sent = [];
    fileDb = new Database(':memory:');
    d1 = d1Database(fileDb);
    await runMigrations(d1);
  });
  afterEach(() => { fileDb.close(); });

  it('closes a paper copy fully contained in a published sibling, deprecates its rows, and audits once', async () => {
    const paper = rows(10);
    await seed(paper);
    await store(PAPER, paper);
    await store(ELECTRONIC, rows(20));
    await publish();

    expect(await reconcilePaperCopyDuplicates(makeEnv(), { now: NOW })).toEqual({ scanned: 1, rejected: 1 });
    const reason = PAPER_COPY_DUPLICATE_REJECT_PREFIX + ' ' + ELECTRONIC;
    expect(await state()).toEqual({
      resolved: 1, resolution_kind: 'rejected', resolution_reason: reason, review_revision: 7,
    });
    expect((await one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM transactions WHERE doc_id = ? AND deprecated_at IS NULL", PAPER,
    )).n).toBe(0);
    expect((await one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM transactions WHERE doc_id = ? AND deprecated_at IS NULL", ELECTRONIC,
    )).n).toBe(20);
    expect((await state(ELECTRONIC)).resolved).toBe(1);
    expect(await one(
      "SELECT actor, action FROM ingestion_decisions WHERE doc_id = ? AND action = 'rejected'", PAPER,
    )).toEqual({ actor: 'pipeline:paper-copy-duplicate-close', action: 'rejected' });

    expect(await reconcilePaperCopyDuplicates(makeEnv(), { now: NOW })).toEqual({ scanned: 0, rejected: 0 });
    expect((await closePaperCopyIfDuplicate(makeEnv(), PAPER)).closed).toBe(false);
    expect((await one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM ingestion_decisions WHERE doc_id = ? AND action = 'rejected'", PAPER,
    )).n).toBe(1);
    expect(sent).toEqual([]);
    expect((await one<{ n: number }>("SELECT COUNT(*) AS n FROM delivery_outbox")).n).toBe(0);

    const diagnostics = await admin('/diagnostics');
    expect(diagnostics.status).toBe(200);
    const body = await diagnostics.json() as { errors: Array<{ area: string; subject: string }> };
    expect(body.errors.filter((e) => e.area === 'Filing').map((e) => e.subject)).not.toContain(PAPER);

    const failures = await admin('/review-queue?resolved=0');
    const q = await failures.json() as { totals: { ingestFailures: number } };
    expect(q.totals.ingestFailures).toBe(0);
  });

  it('leaves the review open when one legitimate paper row among ten has no electronic match', async () => {
    const paper = rows(10);
    paper[9] = { ...paper[9], txDate: '2025-12-31' };
    await seed(paper);
    await store(PAPER, paper);
    await store(ELECTRONIC, rows(20));
    await publish();
    expect(await closePaperCopyIfDuplicate(makeEnv(), PAPER)).toMatchObject({
      closed: false, reason: 'low_containment', containment: 0.9,
    });
    expect((await state()).resolved).toBe(0);
    expect(await liveRows(PAPER)).toBe(10);
    expect(await liveRows(ELECTRONIC)).toBe(20);
    expect((await state(ELECTRONIC)).resolved).toBe(1);
  });

  it('pairs each paper row with a distinct electronic row (same-date multiplicity)', async () => {
    const sameDay = Array.from({ length: 5 }, (_, i) => ({
      txDate: '2026-03-02', txType: 'B', assetName: 'Distinct asset ' + i, amountMin: 1001, owner: 'self', amountMax: 15000,
    }));
    const electronic = [sameDay[0], ...rows(10, 'S')];
    await seed(sameDay, electronic);
    await store(PAPER, sameDay);
    await store(ELECTRONIC, electronic);
    await publish();
    expect(await closePaperCopyIfDuplicate(makeEnv(), PAPER)).toMatchObject({
      closed: false, reason: 'low_containment', containment: 0.2,
    });
    expect(await liveRows(PAPER)).toBe(5);

    await exec("DELETE FROM transactions WHERE doc_id = ?", ELECTRONIC);
    const full = [...sameDay, ...rows(10, 'S')];
    await exec("UPDATE review_queue SET payload = ? WHERE doc_id = ?",
      JSON.stringify({ transactions: full, transactionCount: full.length, truncated: false }), ELECTRONIC);
    await store(ELECTRONIC, full);
    expect(await closePaperCopyIfDuplicate(makeEnv(), PAPER)).toMatchObject({
      closed: true, siblingDocId: ELECTRONIC, containment: 1,
    });
  });

  it('keeps the review open when different securities share the same dates and types', async () => {
    const dates = ['2026-02-02', '2026-02-03', '2026-02-04', '2026-02-05', '2026-02-06'];
    const paper = dates.map((txDate, i) => ({ txDate, txType: 'B', assetName: 'Paper security ' + i, amountMin: 1001, owner: 'self', amountMax: 15000 }));
    const electronic = dates.map((txDate, i) => ({ txDate, txType: 'B', assetName: 'Electronic security ' + i, amountMin: 1001, owner: 'self', amountMax: 15000 }));
    await seed(paper, electronic);
    await store(PAPER, paper);
    await store(ELECTRONIC, electronic);
    await publish();
    expect(await closePaperCopyIfDuplicate(makeEnv(), PAPER)).toMatchObject({
      closed: false, reason: 'low_containment', containment: 0,
    });
    expect((await state()).resolved).toBe(0);
    expect(await liveRows(PAPER)).toBe(5);
    expect(await liveRows(ELECTRONIC)).toBe(5);
  });

  it('keeps the review open when the same securities differ in amount', async () => {
    const paper = rows(5);
    const electronic = paper.map((r) => ({ ...r, amountMin: 15001 }));
    await seed(paper, electronic);
    await store(PAPER, paper);
    await store(ELECTRONIC, electronic);
    await publish();
    expect(await closePaperCopyIfDuplicate(makeEnv(), PAPER)).toMatchObject({
      closed: false, reason: 'low_containment', containment: 0,
    });
    expect(await liveRows(PAPER)).toBe(5);
  });

  it('does not close against an unpublished sibling even when its review is resolved', async () => {
    await seed(rows(10), rows(20));
    await store(PAPER, rows(10));
    await store(ELECTRONIC, rows(20));
    await publish();
    await exec("UPDATE filings SET ingest_status = 'needs_review' WHERE doc_id = ?", ELECTRONIC);
    await expectPaperOpen(closePaperCopyIfDuplicate(makeEnv(), PAPER), 'no_sibling');
  });

  it('does not close against a persisted sibling whose review is still open', async () => {
    await seed(rows(10), rows(20));
    await store(PAPER, rows(10));
    await store(ELECTRONIC, rows(20));
    await publish();
    await exec("UPDATE review_queue SET resolved = 0, resolution_kind = NULL WHERE doc_id = ?", ELECTRONIC);
    await expectPaperOpen(closePaperCopyIfDuplicate(makeEnv(), PAPER), 'no_sibling');
  });

  it('write guard refuses when the sibling is unpublished or reopened during the close', async () => {
    await seed(rows(10), rows(20));
    await store(PAPER, rows(10));
    await store(ELECTRONIC, rows(20));
    await publish();
    const original = d1.batch.bind(d1);
    for (const flip of [
      "UPDATE filings SET ingest_status = 'needs_review' WHERE doc_id = ?",
      "UPDATE review_queue SET resolved = 0, resolution_kind = NULL WHERE doc_id = ?",
    ]) {
      d1.batch = async (statements) => {
        await exec(flip, ELECTRONIC);
        return await original(statements);
      };
      await expectPaperOpen(closePaperCopyIfDuplicate(makeEnv(), PAPER), 'changed');
      d1.batch = original;
      await publish();
    }
  });

  it('uses the larger sibling transaction set when its review payload is truncated', async () => {
    const electronic = rows(30);
    await filing(PAPER);
    await filing(ELECTRONIC);
    await review(PAPER, electronic.slice(20));
    await review(ELECTRONIC, electronic.slice(0, 20), { truncated: true, transactionCount: 30 });
    await store(ELECTRONIC, electronic);
    await publish();
    expect(await closePaperCopyIfDuplicate(makeEnv(), PAPER)).toMatchObject({
      closed: true, siblingDocId: ELECTRONIC, containment: 1,
    });
  });

  it('leaves the paper review open at low containment and ignores deprecated sibling rows', async () => {
    await seed(rows(10), rows(10, 'S'));
    await store(PAPER, rows(10));
    await store(ELECTRONIC, rows(10));
    await publish();
    await exec("UPDATE transactions SET deprecated_at = '2026-12-30T00:00:00.000Z' WHERE doc_id = ?", ELECTRONIC);
    expect(await closePaperCopyIfDuplicate(makeEnv(), PAPER)).toMatchObject({
      closed: false, reason: 'low_containment',
    });
    expect((await state()).resolved).toBe(0);
    expect((await one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM transactions WHERE doc_id = ? AND deprecated_at IS NULL", PAPER,
    )).n).toBe(10);
  });

  it('leaves small or incompletely stored paper documents open', async () => {
    await seed(rows(4));
    await store(ELECTRONIC, rows(20));
    await publish();
    expect((await closePaperCopyIfDuplicate(makeEnv(), PAPER)).reason).toBe('too_few_rows');
    await exec("UPDATE review_queue SET payload = ? WHERE doc_id = ?",
      JSON.stringify({ transactions: rows(5), truncated: true, transactionCount: 12 }), PAPER);
    expect((await closePaperCopyIfDuplicate(makeEnv(), PAPER)).reason).toBe('paper_payload_incomplete');
    await exec("UPDATE review_queue SET payload = '{' WHERE doc_id = ?", PAPER);
    expect((await closePaperCopyIfDuplicate(makeEnv(), PAPER)).closed).toBe(false);
    expect((await state()).resolved).toBe(0);
  });

  it('skips when there is no electronic sibling for the same filer and filed date', async () => {
    await filing(PAPER);
    await review(PAPER, rows(10));
    await filing(ELECTRONIC, 'another-filer');
    await review(ELECTRONIC, rows(10));
    await filing(OTHER, 'house-ga07-lucia-kay-mcbath', '2026-12-21');
    await review(OTHER, rows(10));
    await filing('H-2026-8220001');
    await review('H-2026-8220001', rows(10));
    expect(await closePaperCopyIfDuplicate(makeEnv(), PAPER)).toMatchObject({
      closed: false, reason: 'no_sibling',
    });
    expect((await state()).resolved).toBe(0);
  });

  it('does not change a human-resolved review', async () => {
    await seed();
    await store(PAPER, rows(10));
    await exec(
      "UPDATE review_queue SET resolved = 1, resolution_kind = 'rejected', resolution_reason = 'rejected by human' WHERE doc_id = ?",
      PAPER,
    );
    expect(await reconcilePaperCopyDuplicates(makeEnv(), { now: NOW })).toEqual({ scanned: 0, rejected: 0 });
    expect((await closePaperCopyIfDuplicate(makeEnv(), PAPER)).closed).toBe(false);
    expect((await state()).resolution_reason).toBe('rejected by human');
    expect((await one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM transactions WHERE doc_id = ? AND deprecated_at IS NULL", PAPER,
    )).n).toBe(10);
  });

  it('does not overwrite a concurrent revision change', async () => {
    await seed();
    await store(PAPER, rows(10));
    await store(ELECTRONIC, rows(20));
    await publish();
    const original = d1.batch.bind(d1);
    d1.batch = async (statements) => {
      await exec("UPDATE review_queue SET review_revision = review_revision + 1 WHERE doc_id = ?", PAPER);
      return await original(statements);
    };
    expect(await closePaperCopyIfDuplicate(makeEnv(), PAPER)).toMatchObject({ closed: false, reason: 'changed' });
    expect((await state()).resolved).toBe(0);
    expect((await one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM transactions WHERE doc_id = ? AND deprecated_at IS NULL", PAPER,
    )).n).toBe(10);
    expect((await one<{ ingest_status: string }>("SELECT ingest_status FROM filings WHERE doc_id = ?", PAPER)).ingest_status)
      .toBe('needs_review');
  });

  async function expectFiveOpen(result: Promise<unknown>) {
    expect(await result).toMatchObject({ closed: false });
    expect(await state()).toMatchObject({ resolved: 0, review_revision: 6 });
    expect(await liveRows(PAPER)).toBe(5);
    expect((await one<{ ingest_status: string }>("SELECT ingest_status FROM filings WHERE doc_id = ?", PAPER)).ingest_status)
      .toBe('needs_review');
    expect((await one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM ingestion_decisions WHERE doc_id = ? AND actor = 'pipeline:paper-copy-duplicate-close'", PAPER,
    )).n).toBe(0);
  }

  it.each(['deprecated', 'missing'])('does not close five paper rows when the sibling payload has five but only four are active (%s)', async (kind) => {
    const five = rows(5);
    await seed(five, rows(5));
    await store(PAPER, five);
    await store(ELECTRONIC, kind === 'deprecated' ? five : five.slice(0, 4));
    if (kind === 'deprecated') {
      await exec("UPDATE transactions SET deprecated_at = '2026-12-30T00:00:00.000Z' WHERE id = ?", ELECTRONIC + '-4');
    }
    await publish();
    const result = closePaperCopyIfDuplicate(makeEnv(), PAPER);
    await expectFiveOpen(result);
    expect(await result).toMatchObject({ reason: 'low_containment', containment: 0.8 });
    expect(await liveRows(ELECTRONIC)).toBe(4);
  });

  it.each<{ name: string; paper: Partial<TestTx>; sibling: Partial<TestTx> }>([
    { name: 'owner mismatch', paper: { owner: 'self' }, sibling: { owner: 'spouse' } },
    { name: 'amount_max mismatch', paper: { amountMax: 15000 }, sibling: { amountMax: 50000 } },
    { name: 'owner missing on paper', paper: { owner: null }, sibling: { owner: 'self' } },
    { name: 'owner missing on sibling', paper: { owner: 'self' }, sibling: { owner: null } },
    { name: 'amount_max missing on paper', paper: { amountMax: null }, sibling: { amountMax: 15000 } },
    { name: 'amount_max missing on sibling', paper: { amountMax: 15000 }, sibling: { amountMax: null } },
  ])('keeps the review open for $name', async ({ paper: p, sibling: e }) => {
    const paper = rows(5);
    const sibling = rows(5);
    paper[4] = { ...paper[4], ...p };
    sibling[4] = { ...sibling[4], ...e };
    await seed(paper, sibling);
    await store(PAPER, paper);
    await store(ELECTRONIC, sibling);
    await publish();
    await expectFiveOpen(closePaperCopyIfDuplicate(makeEnv(), PAPER));
  });

  it.each([
    { name: 'normalized owners and numeric string amounts', owners: true },
    { name: 'owner and upper amount absent on both sides', owners: false },
  ])('closes matching rows with $name', async ({ owners }) => {
    const base = rows(5).map((r) => owners ? { ...r, owner: ' Spouse ' } : { ...r, owner: null, amountMax: null });
    const sibling = rows(5).map((r) => owners ? { ...r, owner: 'spouse' } : { ...r, owner: null, amountMax: null });
    await seed(base, sibling);
    const payload = base.map(({ amountMax, owner, ...rest }) => ({
      ...rest, owner, amount_max: amountMax == null ? null : String(amountMax),
    }));
    await exec("UPDATE review_queue SET payload = ? WHERE doc_id = ?", JSON.stringify({ transactions: payload }), PAPER);
    await store(PAPER, base);
    await store(ELECTRONIC, sibling);
    await publish();
    expect(await closePaperCopyIfDuplicate(makeEnv(), PAPER)).toMatchObject({
      closed: true, siblingDocId: ELECTRONIC, containment: 1,
    });
    expect(await liveRows(PAPER)).toBe(0);
  });

  it('keeps the review open when only the paper payload omits a known owner', async () => {
    const five = rows(5);
    await seed(five.map(({ owner, ...rest }) => rest), five);
    await store(PAPER, five);
    await store(ELECTRONIC, five);
    await publish();
    await expectFiveOpen(closePaperCopyIfDuplicate(makeEnv(), PAPER));
  });

  it.each([
    { name: 'deprecated sibling row', sql: "UPDATE transactions SET deprecated_at = '2026-12-31T00:00:00.000Z' WHERE id = 'H-2026-20035402-4'" },
    { name: 'deleted sibling row', sql: "DELETE FROM transactions WHERE id = 'H-2026-20035402-4'" },
    { name: 'changed owner', sql: "UPDATE transactions SET owner = 'spouse' WHERE id = 'H-2026-20035402-4'" },
    { name: 'changed upper amount', sql: "UPDATE transactions SET amount_max = 50000 WHERE id = 'H-2026-20035402-4'" },
    { name: 'changed security', sql: "UPDATE transactions SET asset_name = 'Other asset' WHERE id = 'H-2026-20035402-4'" },
    {
      name: 'replaced sibling row at the same count',
      sql: "UPDATE transactions SET id = 'replacement' WHERE id = 'H-2026-20035402-4'",
    },
    {
      name: 'reactivated sibling row',
      sql: "INSERT INTO transactions (id, doc_id, tx_date, tx_type, source, owner, asset_name, amount_min, amount_max) " +
        "VALUES ('extra', 'H-2026-20035402', '2026-02-01', 'B', 'local_mac', 'self', 'Extra asset', 1001, 15000)",
    },
  ])('write guard refuses a sibling change just before writing: $name', async ({ sql }) => {
    const five = rows(5);
    await seed(five, rows(5));
    await store(PAPER, five);
    await store(ELECTRONIC, five);
    await publish();
    const original = d1.batch.bind(d1);
    d1.batch = async (statements) => {
      await exec(sql);
      return await original(statements);
    };
    const result = closePaperCopyIfDuplicate(makeEnv(), PAPER);
    await expectFiveOpen(result);
    expect(await result).toMatchObject({ reason: 'changed' });
  });

  it.each([
    { name: 'new paper row', sql: "INSERT INTO transactions (id, doc_id, tx_date, tx_type, source, owner, asset_name, amount_min, amount_max) " +
        "VALUES ('new-paper', 'H-2026-9116458', '2026-02-01', 'B', 'local_mac', 'self', 'New paper asset', 1001, 15000)", live: 6 },
    { name: 'changed paper owner', sql: "UPDATE transactions SET owner = 'spouse' WHERE id = 'H-2026-9116458-4'", live: 5 },
    { name: 'changed paper upper amount', sql: "UPDATE transactions SET amount_max = 50000 WHERE id = 'H-2026-9116458-4'", live: 5 },
    { name: 'changed paper source', sql: "UPDATE transactions SET source = 'primary' WHERE id = 'H-2026-9116458-4'", live: 5 },
    { name: 'deprecated paper row', sql: "UPDATE transactions SET deprecated_at = '2026-12-31T00:00:00.000Z' WHERE id = 'H-2026-9116458-4'", live: 4 },
  ])('write guard refuses a paper change just before writing: $name', async ({ sql, live }) => {
    await seed(rows(5), rows(5));
    await store(PAPER, rows(5));
    await store(ELECTRONIC, rows(5));
    await publish();
    const original = d1.batch.bind(d1);
    d1.batch = async (statements) => {
      await exec(sql);
      return await original(statements);
    };
    expect(await closePaperCopyIfDuplicate(makeEnv(), PAPER)).toMatchObject({ closed: false, reason: 'changed' });
    expect(await state()).toMatchObject({ resolved: 0, review_revision: 6 });
    expect(await liveRows(PAPER)).toBe(live);
    expect((await one<{ ingest_status: string }>("SELECT ingest_status FROM filings WHERE doc_id = ?", PAPER)).ingest_status)
      .toBe('needs_review');
  });

  it('lets an admin reject with duplicateOf and validates the referenced document', async () => {
    await seed();
    await store(PAPER, rows(10));
    for (const duplicateOf of [PAPER, 'H-2026-20000000', '', 42, null]) {
      const res = await admin('/review/' + PAPER, { decision: 'reject', reviewRevision: 6, duplicateOf });
      expect(res.status).toBe(400);
    }
    const wrongDecision = await admin('/review/' + PAPER, {
      decision: 'verified_empty', reviewRevision: 6, duplicateOf: ELECTRONIC, resolutionReason: 'Nothing to report',
    });
    expect(wrongDecision.status).toBe(400);
    const stale = await admin('/review/' + PAPER, { decision: 'reject', reviewRevision: 5, duplicateOf: ELECTRONIC });
    expect(stale.status).toBe(409);
    expect((await state()).resolved).toBe(0);

    const res = await admin('/review/' + PAPER, { decision: 'reject', reviewRevision: 6, duplicateOf: ELECTRONIC });
    expect(res.status).toBe(200);
    expect(await state()).toEqual({
      resolved: 1,
      resolution_kind: 'rejected',
      resolution_reason: PAPER_COPY_DUPLICATE_REJECT_PREFIX + ' ' + ELECTRONIC,
      review_revision: 7,
    });
    expect((await one<{ closed: number }>(
      "SELECT " + closedPaperCopyDuplicateSql('f.doc_id') + " AS closed FROM filings f WHERE f.doc_id = ?", PAPER,
    )).closed).toBe(1);

    const again = await admin('/review/' + PAPER, { decision: 'reject', reviewRevision: 7 });
    expect(again.status).toBe(409);
    const generic = await admin('/review/' + ELECTRONIC, { decision: 'reject', reviewRevision: 6 });
    expect(generic.status).toBe(200);
    expect((await state(ELECTRONIC)).resolution_reason).toBe('rejected: agreement_cascade_unresolved');
  });
});
