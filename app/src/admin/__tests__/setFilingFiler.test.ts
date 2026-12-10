import { afterEach, describe, expect, it } from 'vitest';

import { setFilingFiler } from '../setFilingFiler.ts';
import { openMigratedD1 } from '../../prices/__tests__/sqliteD1.ts';

const DOC = 'H-2021-20019020';
const FILER = 'senate-john-curtis';

let closeDb: (() => void) | null = null;
afterEach(() => {
  closeDb?.();
  closeDb = null;
});

async function setup(filerOnFiling: string | null = null) {
  const { db, d1, close } = await openMigratedD1();
  closeDb = close;
  db.prepare(`INSERT INTO filers (bioguide_id, chamber, full_name) VALUES (?, 'senate', 'John Curtis')`).run(FILER);
  db.prepare(`INSERT INTO filers (bioguide_id, chamber, full_name) VALUES ('house-x', 'house', 'Other')`).run();
  db.prepare(`INSERT INTO filings (doc_id, chamber, filer_id, ingest_status, first_seen_at) VALUES (?, 'house', ?, 'needs_review', '2026-12-10T00:00:00Z')`).run(DOC, filerOnFiling);
  db.prepare(`INSERT INTO transactions (id, doc_id, filer_id, source) VALUES ('t1', ?, NULL, 'primary'), ('t2', ?, 'house-x', 'primary')`).run(DOC, DOC);
  return { db, env: { DB: d1 } };
}

describe('setFilingFiler', () => {
  it('sets the filer on a filing with none and its unassigned trades, silently, with an audit row', async () => {
    const { db, env } = await setup();
    const r = await setFilingFiler(env, DOC, { filerId: FILER });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ docId: DOC, filerId: FILER, silent: true });
    expect((db.prepare('SELECT filer_id FROM filings WHERE doc_id = ?').get(DOC) as { filer_id: string }).filer_id).toBe(FILER);
    // only the unassigned trade moves
    expect(db.prepare('SELECT id, filer_id FROM transactions ORDER BY id').all()).toEqual([
      { id: 't1', filer_id: FILER },
      { id: 't2', filer_id: 'house-x' },
    ]);
    const audit = db.prepare("SELECT payload FROM ingestion_decisions WHERE doc_id = ? AND action = 'filer_set'").get(DOC) as { payload: string };
    expect(JSON.parse(audit.payload)).toMatchObject({ filerId: FILER, retroactive: true, webhookSuppressed: true });
  });

  it('refuses to reassign a filing that already has a filer', async () => {
    const { db, env } = await setup('house-x');
    const r = await setFilingFiler(env, DOC, { filerId: FILER });
    expect(r.status).toBe(409);
    expect((db.prepare('SELECT filer_id FROM filings WHERE doc_id = ?').get(DOC) as { filer_id: string }).filer_id).toBe('house-x');
  });

  it('rejects an unknown filer, a missing filing and a malformed body', async () => {
    const { env } = await setup();
    expect((await setFilingFiler(env, DOC, { filerId: 'nobody' })).status).toBe(400);
    expect((await setFilingFiler(env, 'H-1999-1', { filerId: FILER })).status).toBe(404);
    expect((await setFilingFiler(env, DOC, { filerId: FILER, extra: 1 })).status).toBe(400);
    expect((await setFilingFiler(env, DOC, {})).status).toBe(400);
  });

  it('loses a race cleanly: another request set the filer first, so no trade moves and it answers 409', async () => {
    const { db, env } = await setup();
    const racing = {
      DB: new Proxy(env.DB, {
        get(target, prop, receiver) {
          if (prop !== 'batch') return Reflect.get(target, prop, receiver);
          return (stmts: D1PreparedStatement[]) => {
            // the competing request commits between our pre-read and our batch
            db.prepare("UPDATE filings SET filer_id = 'house-x' WHERE doc_id = ?").run(DOC);
            return target.batch(stmts);
          };
        },
      }),
    };
    const r = await setFilingFiler(racing, DOC, { filerId: FILER });
    expect(r.status).toBe(409);
    expect(db.prepare("SELECT COUNT(*) AS n FROM transactions WHERE filer_id = ?").get(FILER)).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM ingestion_decisions WHERE action = 'filer_set'").get()).toEqual({ n: 0 });
  });
});
