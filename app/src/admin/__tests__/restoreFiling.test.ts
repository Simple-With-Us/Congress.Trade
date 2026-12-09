import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { restoreFiling } from '../restoreFiling.ts';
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
  const stored = new Map<string, Uint8Array>();
  const env = {
    DB: d1,
    RAW_FILES: { put: async (k: string, v: Uint8Array) => { stored.set(k, v); } },
  } as never;
  return { db, env, stored };
}

const okFetch = (async () => new Response(PDF, { status: 200 })) as unknown as typeof fetch;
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
    const html = (async () => new Response('<html>blocked</html>', { status: 200 })) as unknown as typeof fetch;
    const missing = (async () => new Response('', { status: 404 })) as unknown as typeof fetch;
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
});
