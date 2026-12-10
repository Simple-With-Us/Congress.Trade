/**
 * The 5-year retention sweep must never delete a filing that has trades or
 * that a human published, confirmed or restored: old disclosures are the
 * product.  Runs against a real migrated SQLite so the keep predicate is
 * exercised as SQL, not as a string.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { runFilingRetentionSweep } from '../jobs.ts';
import { openMigratedD1 } from '../prices/__tests__/sqliteD1.ts';
import type { Env } from '../shared/types.ts';

let closeDb: (() => void) | null = null;
afterEach(() => {
  closeDb?.();
  closeDb = null;
});

const NOW = new Date('2026-12-10T00:00:00Z');
const OLD = '2015-07-01';
const SEEN = '2026-01-01T00:00:00.000Z'; // well past the 30-day minimum age
const SEEN_OLD = '2016-01-01T00:00:00.000Z'; // a NULL-filed_date filing is aged by first_seen_at

async function setup() {
  const { db, d1, close } = await openMigratedD1();
  closeDb = close;
  const filing = (docId: string, opts: { filed?: string | null; via?: string | null; seen?: string } = {}) =>
    db
      .prepare(
        `INSERT INTO filings (doc_id, chamber, filed_date, ingest_status, first_seen_at, discovered_via)
         VALUES (?, 'house', ?, 'needs_review', ?, ?)`,
      )
      .run(docId, opts.filed === undefined ? OLD : opts.filed, opts.seen ?? SEEN, opts.via ?? null);
  const tx = (id: string, docId: string) =>
    db
      .prepare(`INSERT INTO transactions (id, doc_id, source, created_at) VALUES (?, ?, 'primary', ?)`)
      .run(id, docId, SEEN);
  const decision = (docId: string, action: string) =>
    db
      .prepare(
        `INSERT INTO ingestion_decisions (id, doc_id, action, source, transaction_ids, created_at)
         VALUES (?, ?, ?, 'admin', '[]', ?)`,
      )
      .run(`d-${docId}-${action}`, docId, action, SEEN);
  const left = () =>
    (db.prepare('SELECT doc_id FROM filings ORDER BY doc_id').all() as Array<{ doc_id: string }>).map((r) => r.doc_id);
  const env = { DB: d1, RAW_FILES: { delete: async () => undefined } } as unknown as Env;
  return { db, env, filing, tx, decision, left };
}

describe('runFilingRetentionSweep keeps published and hand-handled filings', () => {
  it('still prunes an old filing with no trades and no human decision', async () => {
    const { env, filing, left } = await setup();
    filing('H-2015-1');
    expect(await runFilingRetentionSweep(env, NOW)).toBe(1);
    expect(left()).toEqual([]);
  });

  it('keeps an old filing that has transactions, and its transactions', async () => {
    const { db, env, filing, tx, left } = await setup();
    filing('H-2015-2');
    tx('tx-2', 'H-2015-2');
    expect(await runFilingRetentionSweep(env, NOW)).toBe(0);
    expect(left()).toEqual(['H-2015-2']);
    expect((db.prepare('SELECT COUNT(*) AS n FROM transactions').get() as { n: number }).n).toBe(1);
  });

  it('keeps old filings a human published, confirmed or restored, even with no trade rows', async () => {
    const { env, filing, decision, left } = await setup();
    filing('H-2015-3');
    decision('H-2015-3', 'manual');
    filing('H-2015-4');
    decision('H-2015-4', 'confirmed');
    filing('H-2015-5');
    decision('H-2015-5', 'filing_restored');
    expect(await runFilingRetentionSweep(env, NOW)).toBe(0);
    expect(left()).toEqual(['H-2015-3', 'H-2015-4', 'H-2015-5']);
  });

  it('keeps an admin-restored filing, including one with a NULL filed_date', async () => {
    const { env, filing, left } = await setup();
    filing('H-2015-6', { via: 'admin_restore' });
    filing('H-2015-7', { filed: null, via: 'admin_restore', seen: SEEN_OLD });
    expect(await runFilingRetentionSweep(env, NOW)).toBe(0);
    expect(left()).toEqual(['H-2015-6', 'H-2015-7']);
  });

  it('prunes only the untouched filings in a mixed batch, with their own rows', async () => {
    const { db, env, filing, tx, decision, left } = await setup();
    filing('H-2015-8'); // junk: pruned
    filing('H-2015-9', { filed: null, seen: SEEN_OLD }); // junk with NULL date: pruned
    filing('H-2015-10'); // published: kept
    tx('tx-10', 'H-2015-10');
    filing('H-2015-11'); // an unrelated decision does not protect it
    decision('H-2015-11', 'rejected');
    expect(await runFilingRetentionSweep(env, NOW)).toBe(3);
    expect(left()).toEqual(['H-2015-10']);
    expect((db.prepare('SELECT COUNT(*) AS n FROM transactions').get() as { n: number }).n).toBe(1);
  });
});
