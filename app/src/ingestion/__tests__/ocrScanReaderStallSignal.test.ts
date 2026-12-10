/**
 * The scan-reader stall alert must read the signal the local_mac / server_cpu
 * workers actually leave (a `scan_reader_result` receipt, or the transaction
 * rows they wrote), and must name the stuck doc ids.  Real migrated SQLite.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../reviewQueueNotify.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../reviewQueueNotify.ts')>();
  return { ...actual, notifyPipelineStallPublisher: vi.fn(async () => undefined) };
});

import { sweepPipelineStallAlerts } from '../pipelineLoudAlerts.ts';
import { notifyPipelineStallPublisher } from '../reviewQueueNotify.ts';
import { openMigratedD1 } from '../../prices/__tests__/sqliteD1.ts';

const stallSpy = vi.mocked(notifyPipelineStallPublisher);
const NOW = new Date('2026-12-10T12:00:00.000Z');

let closeDb: (() => void) | null = null;
afterEach(() => {
  closeDb?.();
  closeDb = null;
  stallSpy.mockClear();
});

async function setup() {
  const { db, d1, close } = await openMigratedD1();
  closeDb = close;
  const store = new Map<string, string>();
  const env = {
    DB: d1,
    CONFIG_KV: {
      get: async (k: string) => (store.has(k) ? JSON.parse(store.get(k)!) : null),
      put: async (k: string, v: string) => { store.set(k, v); },
      delete: async (k: string) => { store.delete(k); },
    },
  } as never;
  const scannedBacklog = (docId: string, seen: string) =>
    db
      .prepare(
        `INSERT INTO filings (doc_id, chamber, doc_kind, raw_object_key, ingest_status, first_seen_at)
         VALUES (?, 'house', 'scanned_pdf', ?, 'extraction_pending_local', ?)`,
      )
      .run(docId, `raw/${docId}`, seen);
  const receipt = (docId: string, at: string) =>
    db
      .prepare(
        `INSERT INTO ingestion_decisions (id, doc_id, action, source, transaction_ids, created_at)
         VALUES (?, ?, 'scan_reader_result', 'pipeline', '[]', ?)`,
      )
      .run(`r-${docId}-${at}`, docId, at);
  const tx = (id: string, docId: string, source: string, at: string) =>
    db
      .prepare(`INSERT INTO transactions (id, doc_id, source, created_at) VALUES (?, ?, ?, ?)`)
      .run(id, docId, source, at);
  const ocrAlert = () => stallSpy.mock.calls.find((c) => (c[1] as { pipeline?: string })?.pipeline === 'ocr_scan_reader')?.[1] as
    | { detail: string; wakeDocId?: string | null }
    | undefined;
  return { env, scannedBacklog, receipt, tx, ocrAlert };
}

describe('ocr_scan_reader stall alert', () => {
  it('a fresh scan_reader_result receipt means the reader is not stalled', async () => {
    const { env, scannedBacklog, receipt, ocrAlert } = await setup();
    scannedBacklog('H-2026-1', '2026-12-01T00:00:00.000Z');
    receipt('H-2026-9', '2026-12-10T11:00:00.000Z');
    await sweepPipelineStallAlerts(env, NOW);
    expect(ocrAlert()).toBeUndefined();
  });

  it('local_mac transaction rows written recently also count as reader activity', async () => {
    const { env, scannedBacklog, tx, ocrAlert } = await setup();
    scannedBacklog('H-2026-1', '2026-12-01T00:00:00.000Z');
    tx('t1', 'H-2026-8', 'local_mac', '2026-12-10T10:00:00.000Z');
    await sweepPipelineStallAlerts(env, NOW);
    expect(ocrAlert()).toBeUndefined();
  });

  it('alerts with the stuck doc ids and a real idle time when the last reader activity is old', async () => {
    const { env, scannedBacklog, receipt, ocrAlert } = await setup();
    scannedBacklog('H-2026-2', '2026-12-02T00:00:00.000Z');
    scannedBacklog('H-2026-1', '2026-12-01T00:00:00.000Z');
    receipt('H-2026-9', '2026-12-09T12:00:00.000Z');
    await sweepPipelineStallAlerts(env, NOW);
    const alert = ocrAlert();
    expect(alert).toBeDefined();
    expect(alert!.detail).toContain('no OCR/scan-reader submission in 24.0h');
    expect(alert!.detail).toContain('stuck docs: H-2026-1, H-2026-2');
    expect(alert!.wakeDocId).toBe('H-2026-1');
  });

  it('says never only when no reader activity exists at all, and still names the stuck docs', async () => {
    const { env, scannedBacklog, ocrAlert } = await setup();
    scannedBacklog('H-2026-1', '2026-12-01T00:00:00.000Z');
    await sweepPipelineStallAlerts(env, NOW);
    const alert = ocrAlert();
    expect(alert!.detail).toContain('in never');
    expect(alert!.detail).toContain('stuck docs: H-2026-1');
  });
});
