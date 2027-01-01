import type { Env } from '../shared/types.ts';
import { fetchHouseIndex } from './houseSource.ts';
import { isHouseIndexNotPublished } from './houseIndexErrors.ts';
import { run, all } from '../shared/db.ts';
import { notifyAdmin } from '../alerts/notify.ts';
import { housePriorYearOverlapDays, inHousePriorYearWindow, insertFilingIfNew } from './watcher.ts';

/** House XML FilingDate is M/D/YYYY; filings.filed_date is ISO YYYY-MM-DD.
 *  Normalize both to ISO before comparing or every row reads as mutated. */
function toIsoDate(value: string): string {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value.trim());
  if (m) return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  return value.slice(0, 10);
}

/**
 * Reconcile every House index year in scope for `now`, each year
 * INDEPENDENTLY: a year's diff runs only against an index that was actually
 * fetched, and a year whose index cannot be fetched draws NO conclusions
 * (never orphan/missed reports against an unavailable index).
 *
 * Years in scope: the current ET year, plus — during the January prior-year
 * overlap window — the prior year. The watcher already sweeps both indexes
 * in that window for discovery (same tunable, same predicate, shared via
 * watcher.ts so the two paths cannot drift), but reconciliation used to diff
 * only the current year: a December filing surfacing late in the prior
 * year's index was discovered yet never reconciled (CT-1562).
 *
 * Completeness contract: if any in-scope year's index fetch fails, the
 * remaining years still reconcile, but this function then THROWS — the run
 * is incomplete, and the caller (the daily filer lane's stamp-on-success
 * receipt) must not record it as done. The same applies to missed-filing
 * recovery: a recovery that comes back 'deferred' from insertFilingIfNew
 * (write-governor cap, nothing written) or throws is NOT a durable enqueue,
 * so it is accounted separately and also leaves the run incomplete —
 * compare completion is not queue completion.
 */
/**
 * The Eastern scope a reconciliation run at `now` covers: the Eastern
 * (America/New_York) calendar date, the index years in scope for that
 * date, and a receipt key joining the two. This is the ONE definition of
 * the scope — runHouseReconciler reconciles exactly these years, and the
 * daily filer lane stamps its reconciler receipt with this key, so the
 * receipt can never claim a scope the comparison did not cover.
 *
 * The key matters because the scope is Eastern while the filer lane's
 * other receipts (lane stamp, enrichment stages) are UTC-day keyed: ET
 * midnight falls at 05:00/06:00 UTC, inside the UTC day, so the scope can
 * widen mid-UTC-day (Jan 1, 05:37 UTC is the first moment the scope is
 * [2027, 2026], hours after the 00:37 UTC tick reconciled [2026] and
 * stamped the UTC day). Two moments share a key only when they share
 * the Eastern date AND the archive scope.
 */
export interface HouseReconcilerScope {
  /** Eastern calendar date the scope belongs to, ISO format. */
  etDate: string;
  /** Index years in scope for that Eastern date, current year first. */
  years: number[];
  /** Receipt key: `${etDate}|${years ascending, comma-joined}`. */
  key: string;
}

export async function houseReconcilerScope(env: Env, now: Date): Promise<HouseReconcilerScope> {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const part = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const year = Number(part('year'));
  const etDate = `${part('year')}-${part('month')}-${part('day')}`;
  const years = [year];
  if (inHousePriorYearWindow(now, await housePriorYearOverlapDays(env))) {
    years.push(year - 1);
  }
  const key = `${etDate}|${[...years].sort((a, b) => a - b).join(',')}`;
  return { etDate, years, key };
}

export async function runHouseReconciler(env: Env, now: Date): Promise<void> {
  const { years } = await houseReconcilerScope(env, now);

  const incomplete: string[] = [];
  for (const y of years) {
    try {
      const outcome = await reconcileHouseYear(env, now, y);
      if (outcome.recoveryDeferred.length > 0 || outcome.recoveryFailed.length > 0) {
        incomplete.push(
          `${y} recovery outstanding (deferred: ${outcome.recoveryDeferred.length}, failed: ${outcome.recoveryFailed.length})`,
        );
      }
    } catch (err) {
      // The current year's ZIP is 404 until the Clerk indexes the year's first
      // filing; inside the prior-year overlap window (years has both) there is
      // nothing to reconcile yet, not an outage.  Matches the watcher's bound.
      if (isHouseIndexNotPublished(err) && y === years[0] && years.length > 1) {
        console.info(`house reconciler: ${y} bulk index not published yet (HTTP 404); nothing to reconcile`);
        continue;
      }
      incomplete.push(`${y} (${(err as Error).message})`);
      console.warn(`house reconciler: ${y} could not be reconciled, year skipped:`, (err as Error).message);
    }
  }
  if (incomplete.length > 0) {
    throw new Error(`house reconciler incomplete — not reconciled: ${incomplete.join('; ')}`);
  }
}

/** Diff one year's DB rows against that year's fetched bulk index. Throws
 *  when the index fetch (or the DB read) fails — the caller treats a throw
 *  as "this year was not reconciled", never as "this year is clean".
 *  Returns the missed-filing recoveries that did NOT durably enqueue
 *  (deferred / failed), which the caller folds into the run's receipt. */
async function reconcileHouseYear(
  env: Env,
  now: Date,
  year: number,
): Promise<{ recoveryDeferred: string[]; recoveryFailed: string[] }> {
  const bulkFilings = (await fetchHouseIndex(year, {
    relayUrl: env.HOUSE_RELAY_URL || env.INGEST_RELAY_URL,
  })).filter((f) => f.isPtr);
  const bulkByDocId = new Map(bulkFilings.map((f) => [f.pipelineDocId, f]));

  // Fetch all house filings from the DB for this year
  const dbFilings = (await all(
    env.DB,
    `SELECT doc_id, filed_date, source_url, ingest_status 
     FROM filings 
     WHERE chamber = 'house' AND doc_id LIKE 'H-' || ? || '-%'`,
    [year.toString()]
  )) as Array<{ doc_id: string; filed_date: string; source_url: string; ingest_status: string }>;

  const dbByDocId = new Map(dbFilings.map((f) => [f.doc_id, f]));

  const orphaned: string[] = [];
  const mutated: string[] = [];
  const missed: string[] = [];

  // Check for orphaned and mutated
  for (const dbFiling of dbFilings) {
    const bulkFiling = bulkByDocId.get(dbFiling.doc_id);
    if (!bulkFiling) {
      // It is in DB but missing from the bulk XML index
      orphaned.push(dbFiling.doc_id);
    } else {
      // Check for mutations
      if ((bulkFiling.filingDate && toIsoDate(dbFiling.filed_date) !== toIsoDate(bulkFiling.filingDate)) || dbFiling.source_url !== bulkFiling.sourceUrl) {
        mutated.push(`${dbFiling.doc_id} (DB filed_date: ${dbFiling.filed_date}, XML: ${bulkFiling.filingDate} | DB url: ${dbFiling.source_url}, XML: ${bulkFiling.sourceUrl})`);
      }
    }
  }

  // Check for missed filings (including un-ingested phantoms stuck in not_found).
  // Recovery outcomes are accounted distinctly: 'inserted' (and 'duplicate',
  // where the row is already durable) is a durable enqueue; 'deferred' means
  // insertFilingIfNew returned before any write (D1 write-governor cap) and
  // a throw means the write failed — neither may be counted as recovered.
  const recoveryDeferred: string[] = [];
  const recoveryFailed: string[] = [];
  for (const bulkFiling of bulkFilings) {
    const existing = dbByDocId.get(bulkFiling.pipelineDocId);
    if (!existing || existing.ingest_status === 'not_found') {
      missed.push(bulkFiling.pipelineDocId);
      try {
        const result = await insertFilingIfNew(env, {
          docId: bulkFiling.pipelineDocId,
          chamber: 'house',
          filerId: null,
          filerName: `${bulkFiling.first} ${bulkFiling.last}`.trim(),
          filedDate: bulkFiling.filingDate,
          sourceUrl: bulkFiling.sourceUrl,
          docKind: 'text_pdf',
        }, now.toISOString());
        if (result === 'deferred') recoveryDeferred.push(bulkFiling.pipelineDocId);
      } catch (err) {
        recoveryFailed.push(bulkFiling.pipelineDocId);
        console.warn('houseReconciler: auto-recovery insert failed for', bulkFiling.pipelineDocId, err);
      }
    }
  }

  if (orphaned.length === 0 && mutated.length === 0 && missed.length === 0) {
    return { recoveryDeferred, recoveryFailed };
  }

  // There are discrepancies! Log to dead_letter_events and notify admin.
  const issues: string[] = [];
  if (missed.length > 0) issues.push(`Missed: ${missed.length} filings (${missed.slice(0, 5).join(', ')}${missed.length > 5 ? ', ...' : ''})`);
  if (recoveryDeferred.length > 0) issues.push(`Recovery deferred (not enqueued): ${recoveryDeferred.length} filings (${recoveryDeferred.slice(0, 5).join(', ')}${recoveryDeferred.length > 5 ? ', ...' : ''})`);
  if (recoveryFailed.length > 0) issues.push(`Recovery failed (not enqueued): ${recoveryFailed.length} filings (${recoveryFailed.slice(0, 5).join(', ')}${recoveryFailed.length > 5 ? ', ...' : ''})`);
  if (orphaned.length > 0) issues.push(`Orphaned: ${orphaned.length} filings (${orphaned.slice(0, 5).join(', ')}${orphaned.length > 5 ? ', ...' : ''})`);
  if (mutated.length > 0) issues.push(`Mutated: ${mutated.length} filings (${mutated.slice(0, 5).join(', ')}${mutated.length > 5 ? ', ...' : ''})`);

  const errorText = `House Reconciler found discrepancies:\n- ${issues.join('\n- ')}`;
  console.warn(errorText);

  try {
    await run(
      env.DB,
      `INSERT INTO dead_letter_events (queue, msg_type, doc_id, tx_id, attempts, error, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ['house-reconciler', 'data-quality', null, null, 1, errorText.slice(0, 1000), new Date().toISOString()]
    );
  } catch (e) {
    console.warn('houseReconciler: D1 insert failed:', (e as Error).message);
  }

  try {
    await notifyAdmin(env, {
      subject: `Congress.Trade Data Quality: House Index Discrepancies`,
      text: `The nightly House Reconciler job found discrepancies between our database and the official bulk XML index for ${year}.\n\n${errorText}\n\nInvestigate whether these are live-search artifacts, true mutations, or ingestion failures.`,
      dedupeKey: `house-reconciler-${year}-${now.toISOString().slice(0, 10)}`,
      throttleSec: 86400, // Once a day
    });
  } catch (e) {
    console.warn('houseReconciler: alert failed:', (e as Error).message);
  }

  return { recoveryDeferred, recoveryFailed };
}
