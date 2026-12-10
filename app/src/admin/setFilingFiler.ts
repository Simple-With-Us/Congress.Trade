/**
 * POST /api/admin/filings/:docId/filer: attach a filer to a filing whose
 * filer_id is NULL (GB-PUBLISHER backlog recovery).
 *
 * A restore can leave a filing without a filer when the official document
 * names one CT had no id for at the time.  This sets filings.filer_id and the
 * filer_id of that doc's transactions, and nothing else:
 *
 * - the filing must exist and must not already have a filer (a filer is never
 *   reassigned here, so a wrong id cannot silently move other members' trades);
 * - the filer id must exist in `filers`;
 * - it notifies nobody (no subscriber alert, no agent webhook) and leaves an
 *   audit decision flagged retroactive and silent.
 */
import { batch, get } from '../shared/db.ts';
import { recordIngestionDecision } from '../shared/ingestionDecisions.ts';
import { z } from 'zod';
import type { Env } from '../shared/types.ts';

export const SetFilingFilerBodySchema = z.object({ filerId: z.string().trim().min(1).max(200) }).strict();

export type SetFilingFilerResult = { status: 200 | 400 | 404 | 409; body: Record<string, unknown> };

/** The only bindings this route touches, so tests can fake them without casts. */
export type SetFilingFilerEnv = Pick<Env, 'DB'>;

export async function setFilingFiler(env: SetFilingFilerEnv, docId: string, rawBody: unknown): Promise<SetFilingFilerResult> {
  const parsed = SetFilingFilerBodySchema.safeParse(rawBody);
  if (!parsed.success) return { status: 400, body: { error: 'body must be {"filerId": string}' } };
  const { filerId } = parsed.data;
  const filing = await get<{ filer_id: string | null }>(env.DB, 'SELECT filer_id FROM filings WHERE doc_id = ?', [docId]);
  if (!filing) return { status: 404, body: { error: 'filing not found', docId } };
  if (filing.filer_id) return { status: 409, body: { error: 'filing already has a filer', docId, filerId: filing.filer_id } };
  const filer = await get<{ bioguide_id: string }>(env.DB, 'SELECT bioguide_id FROM filers WHERE bioguide_id = ?', [filerId]);
  if (!filer) return { status: 400, body: { error: 'unknown filer id', filerId } };

  // One atomic batch.  The trade update only applies while the filing carries
  // THIS filer, so a request that lost a race (the filing update changed no
  // row) cannot move trades to a different filer than the filing's.
  const [filingUpdate, tx] = await batch(env.DB, [
    ['UPDATE filings SET filer_id = ? WHERE doc_id = ? AND filer_id IS NULL', [filerId, docId]],
    [
      `UPDATE transactions SET filer_id = ?
        WHERE doc_id = ? AND filer_id IS NULL
          AND EXISTS (SELECT 1 FROM filings WHERE doc_id = ? AND filer_id = ?)`,
      [filerId, docId, docId, filerId],
    ],
  ]);
  if (filingUpdate?.meta?.changes !== 1) {
    return { status: 409, body: { error: 'filing was assigned a filer by another request', docId } };
  }
  await recordIngestionDecision(env.DB, {
    docId,
    action: 'filer_set',
    source: 'admin',
    reason: 'filer attached to a filing restored without one',
    payload: { filerId, retroactive: true, silent: true, webhookSuppressed: true },
  });
  const changes = tx?.meta?.changes;
  return { status: 200, body: { docId, filerId, transactionsUpdated: typeof changes === 'number' ? changes : null, silent: true } };
}
