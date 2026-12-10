import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { restoreFiling, RESTORE_MAX_BYTES, type RestoreEnv } from '../restoreFiling.ts';
import { openMigratedD1 } from '../../prices/__tests__/sqliteD1.ts';

const DOC = 'H-2015-20003329';
const URL_OK = 'https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2015/20003329.pdf';
const PDF = new TextEncoder().encode('%PDF-1.4 test');

let closeDb: (() => void) | null = null;
afterEach(() => {
  closeDb?.();
  closeDb = null;
});

async function setup(withQueue = true) {
  const { db, d1, close } = await openMigratedD1();
  closeDb = close;
  if (withQueue) {
    db.prepare(
      `INSERT INTO review_queue (doc_id, reason, payload, created_at, resolved, review_revision)
       VALUES (?, 'rejected: low_confidence', NULL, '2026-08-04T00:00:00.000Z', 1, 2)`,
    ).run(DOC);
  }
  db.prepare(`INSERT INTO filers (bioguide_id, chamber, full_name) VALUES ('house-nj03-thomas-macarthur', 'house', 'Thomas MacArthur')`).run();
  const stored = new Map<string, Uint8Array>();
  const env: RestoreEnv = {
    DB: d1,
    RAW_FILES: {
      put: async (k, v) => { stored.set(k, v); },
      delete: async (k) => { stored.delete(k); },
    },
  };
  return { db, env, stored };
}

const fetcher = (make: () => Response): typeof fetch => async () => make();
const okFetch = fetcher(() => new Response(PDF, { status: 200 }));
const FilingRow = z.object({
  chamber: z.string(), filer_id: z.string().nullable(), filed_date: z.string().nullable(),
  source_url: z.string(), raw_object_key: z.string(), ingest_status: z.string(), discovered_via: z.string().nullable(),
});

describe('restoreFiling', () => {
  it('restores the filings row and stored PDF for a known purged doc, held for review', async () => {
    const { db, env, stored } = await setup();
    const r = await restoreFiling(env, DOC, { sourceUrl: URL_OK, filerId: 'house-nj03-thomas-macarthur', filedDate: '2015-07-01' }, okFetch);
    expect(r.status).toBe(200);
    expect(stored.get('raw/H-2015-20003329')).toEqual(PDF);
    const row = FilingRow.parse(db.prepare('SELECT chamber, filer_id, filed_date, source_url, raw_object_key, ingest_status, discovered_via FROM filings WHERE doc_id = ?').get(DOC));
    expect(row).toMatchObject({
      chamber: 'house', filer_id: 'house-nj03-thomas-macarthur', filed_date: '2015-07-01',
      raw_object_key: 'raw/H-2015-20003329', ingest_status: 'needs_review', discovered_via: 'admin_restore',
    });
    const audit = db.prepare("SELECT payload FROM ingestion_decisions WHERE doc_id = ? AND action = 'filing_restored'").get(DOC) as { payload: string } | undefined;
    expect(JSON.parse(audit?.payload ?? '{}')).toMatchObject({ retroactive: true, webhookSuppressed: true });
  });

  it('refuses a doc the review queue never knew', async () => {
    const { env } = await setup(false);
    const r = await restoreFiling(env, DOC, { sourceUrl: URL_OK, filedDate: '2015-07-01' }, okFetch);
    expect(r.status).toBe(404);
  });

  it('refuses when the filing row already exists', async () => {
    const { env } = await setup();
    await restoreFiling(env, DOC, { sourceUrl: URL_OK, filedDate: '2015-07-01' }, okFetch);
    const again = await restoreFiling(env, DOC, { sourceUrl: URL_OK, filedDate: '2015-07-01' }, okFetch);
    expect(again.status).toBe(409);
  });

  it('only fetches from official source hosts over https', async () => {
    const { env } = await setup();
    for (const sourceUrl of ['https://example.com/x.pdf', 'http://disclosures-clerk.house.gov/x.pdf', 'not a url']) {
      const r = await restoreFiling(env, DOC, { sourceUrl, filedDate: '2015-07-01' }, okFetch);
      expect(r.status).toBe(400);
    }
  });

  it('stores nothing when the source is not a PDF or not a 200', async () => {
    const { db, env, stored } = await setup();
    const html = fetcher(() => new Response('<html>blocked</html>', { status: 200 }));
    const missing = fetcher(() => new Response('', { status: 404 }));
    expect((await restoreFiling(env, DOC, { sourceUrl: URL_OK, filedDate: '2015-07-01' }, html)).status).toBe(502);
    expect((await restoreFiling(env, DOC, { sourceUrl: URL_OK, filedDate: '2015-07-01' }, missing)).status).toBe(502);
    expect(stored.size).toBe(0);
    expect(db.prepare('SELECT COUNT(*) AS n FROM filings').get()).toEqual({ n: 0 });
  });

  it('rejects a malformed filedDate or doc id', async () => {
    const { env } = await setup();
    expect((await restoreFiling(env, DOC, { sourceUrl: URL_OK, filedDate: '7/1/2015' }, okFetch)).status).toBe(400);
    expect((await restoreFiling(env, 'S-2015-x', { sourceUrl: URL_OK, filedDate: '2015-07-01' }, okFetch)).status).toBe(400);
  });

  it('rejects impossible and future filed dates, unknown keys and non-object bodies', async () => {
    const { env } = await setup();
    for (const filedDate of ['2015-02-31', '2015-13-01', '2099-01-01', '1900-01-01']) {
      expect((await restoreFiling(env, DOC, { sourceUrl: URL_OK, filedDate }, okFetch)).status).toBe(400);
    }
    expect((await restoreFiling(env, DOC, { sourceUrl: URL_OK, filedDate: '2015-07-01', extra: 1 }, okFetch)).status).toBe(400);
    expect((await restoreFiling(env, DOC, { sourceUrl: 42, filedDate: '2015-07-01' }, okFetch)).status).toBe(400);
    expect((await restoreFiling(env, DOC, 'nope', okFetch)).status).toBe(400);
    expect((await restoreFiling(env, DOC, { sourceUrl: URL_OK, filerId: 7, filedDate: '2015-07-01' }, okFetch)).status).toBe(400);
  });

  it('refuses a filerId that has no filers row', async () => {
    const { db, env } = await setup();
    const r = await restoreFiling(env, DOC, { sourceUrl: URL_OK, filerId: 'house-xx00-nobody', filedDate: '2015-07-01' }, okFetch);
    expect(r.status).toBe(400);
    expect(db.prepare('SELECT COUNT(*) AS n FROM filings').get()).toEqual({ n: 0 });
  });

  it('refuses a House source whose year or number is a different document', async () => {
    const { stored, env } = await setup();
    for (const sourceUrl of [
      'https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2015/20003330.pdf',
      'https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2016/20003329.pdf',
      'https://extapps2.oge.gov/x/20003329.pdf',
    ]) {
      expect((await restoreFiling(env, DOC, { sourceUrl, filedDate: '2015-07-01' }, okFetch)).status).toBe(400);
    }
    expect(stored.size).toBe(0);
  });

  it('stores an executive 278-T with the 278T filing type, not the House P', async () => {
    const execDoc = 'E-2025-jane-doe-05-09-2025-278t';
    const { db, env } = await setup();
    db.prepare(
      `INSERT INTO review_queue (doc_id, reason, payload, created_at, resolved, review_revision) VALUES (?, 'x', NULL, '2026-08-04T00:00:00.000Z', 1, 2)`,
    ).run(execDoc);
    db.prepare(`INSERT INTO filers (bioguide_id, chamber, full_name) VALUES ('EXEC-JANE-DOE', 'executive', 'Jane Doe')`).run();
    const exec = await restoreFiling(env, execDoc, { sourceUrl: 'https://extapps2.oge.gov/201/Presiden.nsf/x.pdf', filerId: 'EXEC-JANE-DOE', filedDate: '2025-05-09' }, okFetch);
    expect(exec.status).toBe(200);
    expect(db.prepare('SELECT filing_type FROM filings WHERE doc_id = ?').get(execDoc)).toEqual({ filing_type: '278T' });
    const house = await restoreFiling(env, DOC, { sourceUrl: URL_OK, filedDate: '2015-07-01' }, okFetch);
    expect(house.status).toBe(200);
    expect(db.prepare('SELECT filing_type FROM filings WHERE doc_id = ?').get(DOC)).toEqual({ filing_type: 'P' });
  });

  it('refuses an oversized source by content-length and by running byte count, storing nothing', async () => {
    const { env, stored } = await setup();
    const declared = fetcher(() => new Response(PDF, { status: 200, headers: { 'content-length': String(RESTORE_MAX_BYTES + 1) } }));
    expect((await restoreFiling(env, DOC, { sourceUrl: URL_OK, filedDate: '2015-07-01' }, declared)).status).toBe(502);
    const chunk = new Uint8Array(8 * 1024 * 1024).fill(0x25);
    let pulled = 0;
    const endless = fetcher(() => new Response(new ReadableStream<Uint8Array>({
      pull(controller) { pulled += 1; controller.enqueue(chunk); },
    }), { status: 200 }));
    const r = await restoreFiling(env, DOC, { sourceUrl: URL_OK, filedDate: '2015-07-01' }, endless);
    expect(r.status).toBe(502);
    expect(pulled).toBeLessThan(10);
    expect(stored.size).toBe(0);
  });

  it('gives the source fetch an abort signal so a stalled source cannot hang the request', async () => {
    const { env } = await setup();
    let signal: AbortSignal | null | undefined;
    const spy: typeof fetch = async (_input, init) => { signal = init?.signal; return new Response(PDF, { status: 200 }); };
    await restoreFiling(env, DOC, { sourceUrl: URL_OK, filedDate: '2015-07-01' }, spy);
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  it('reports a real insert failure as itself and removes the PDF it stored', async () => {
    const { db, env, stored } = await setup();
    db.prepare('CREATE TRIGGER block_restore BEFORE INSERT ON filings BEGIN SELECT RAISE(ABORT, \'forced constraint failure\'); END').run();
    const r = await restoreFiling(env, DOC, { sourceUrl: URL_OK, filedDate: '2015-07-01' }, okFetch);
    expect(r.status).toBe(500);
    expect(String(r.body.error)).toContain('forced constraint failure');
    expect(stored.size).toBe(0);
  });
});
