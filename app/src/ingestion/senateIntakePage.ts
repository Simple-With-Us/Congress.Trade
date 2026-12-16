/**
 * src/ingestion/senateIntakePage.ts
 * OWNER: ingestion agent
 *
 * Senate PTR pages delivered by the Mac eFD fetcher (GB-PUBLISHER,
 * 2026-12-15).
 *
 * The Mac fetcher already loads eFD in a real Chrome.  When the residential
 * proxy is down, the server could discover a filing through the intake but
 * could not download its report page (terminal_ingest_failed "fetcher:
 * fetch failed").  The fetcher now loads each new report page itself and
 * sends its HTML with the intake row as page_html.  The intake checks that
 * it is the eFD report page for that row (never the agreement wall or an
 * Akamai deny page), stages it in RAW_FILES, and fetchFiling stores it as
 * the filing's raw original (raw/{docId}) instead of downloading the same
 * official page again through the proxy.  Extraction then runs the normal
 * senate_html path.  Rows without page_html keep the proxy download.
 */

import { parse } from 'node-html-parser';
import { looksLikeAkamaiAccessDenied } from './senateEdgeDeny.ts';
import { looksLikeSenateAgreementWall, type SenateFiling } from './senateSource.ts';

const SENATE_ORIGIN = 'https://efdsearch.senate.gov';

/**
 * A paper report's eFD viewer: the viewer markers senatePaperMedia.ts keys on
 * plus at least one efd-media-public page image.  Kept local because
 * importing the extraction module here would close an import cycle through
 * the fetcher.
 */
function looksLikeSenatePaperViewer(html: string): boolean {
  const h = html.toLowerCase();
  const viewer = h.includes('filingimage')
    || h.includes('/search/view/paper/')
    || h.includes('/search/print/paper/')
    || h.includes('page 1 of');
  return viewer && /https?:\/\/efd-media-public\.senate\.gov\/media\//i.test(html);
}

/** Largest page_html accepted (UTF-16 chars).  A 32-trade eFD PTR is about 67 KB. */
export const SENATE_INTAKE_PAGE_MAX_CHARS = 2_000_000;

/** RAW_FILES key where an accepted fetcher page waits for fetchFiling. */
export function senateIntakePageKey(docId: string): string {
  return `intake/senate-page/${docId}`;
}

/** ok with the page kind, or not ok with a short reason code. */
export interface SenateIntakePageVerdict {
  ok: boolean;
  kind?: 'ptr' | 'paper';
  reason?: string;
}

function normalizedPath(path: string): string {
  const trimmed = path.split(/[?#]/, 1)[0] ?? '';
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
}

function reportPathOf(filing: Pick<SenateFiling, 'reportPath' | 'sourceUrl'>): string {
  if (filing.reportPath.startsWith('/')) return normalizedPath(filing.reportPath);
  try {
    return normalizedPath(new URL(filing.sourceUrl).pathname);
  } catch {
    return '';
  }
}

function letters(text: string): string {
  return text.toLowerCase().replace(/[^a-z]/g, '');
}

/**
 * Pure: is html the official eFD page for this filing?  Checks the size cap,
 * refuses the agreement wall and Akamai's deny page, requires the final page
 * URL (when the fetcher sent one) to be this report on efdsearch.senate.gov,
 * and requires the page's own markers: an electronic PTR's title or heading,
 * its Transactions section and table, and the filer header naming the row's
 * last name; a paper report's viewer with its efd-media page images.  eFD
 * report pages do not print their own report id, so the id check is the URL.
 */
export function validateSenateIntakePage(
  html: unknown,
  filing: Pick<SenateFiling, 'reportPath' | 'sourceUrl' | 'last'>,
  pageUrl?: string | null,
): SenateIntakePageVerdict {
  if (typeof html !== 'string' || html.trim() === '') return { ok: false, reason: 'empty' };
  if (html.length > SENATE_INTAKE_PAGE_MAX_CHARS) return { ok: false, reason: 'too_large' };
  if (looksLikeSenateAgreementWall(html)) return { ok: false, reason: 'agreement_wall' };
  if (looksLikeAkamaiAccessDenied(html)) return { ok: false, reason: 'access_denied' };
  const reportPath = reportPathOf(filing);
  const kind = /^\/search\/view\/ptr\//i.test(reportPath)
    ? 'ptr'
    : /^\/search\/view\/paper\//i.test(reportPath) ? 'paper' : null;
  if (!kind) return { ok: false, reason: 'not_a_report_url' };
  if (pageUrl) {
    let url: URL;
    try {
      url = new URL(pageUrl);
    } catch {
      return { ok: false, reason: 'page_url_invalid' };
    }
    if (url.origin !== SENATE_ORIGIN || normalizedPath(url.pathname) !== reportPath) {
      return { ok: false, reason: 'page_url_mismatch' };
    }
  }
  if (kind === 'paper') {
    if (!looksLikeSenatePaperViewer(html)) {
      return { ok: false, reason: 'not_a_paper_viewer' };
    }
    return { ok: true, kind };
  }
  const root = parse(html);
  const title = root.querySelector('title')?.text ?? '';
  const heading = root.querySelector('h1')?.text ?? '';
  if (!/periodic transaction report/i.test(title) && !/periodic transaction report/i.test(heading)) {
    return { ok: false, reason: 'not_a_ptr_page' };
  }
  if (!/\bTransactions\b/.test(root.text) || !root.querySelector('table')) {
    return { ok: false, reason: 'no_transactions_section' };
  }
  const last = letters(filing.last ?? '');
  if (last) {
    const filer = root.querySelector('h2.filedReport')?.text ?? '';
    if (!letters(filer).includes(last)) return { ok: false, reason: 'filer_mismatch' };
  }
  return { ok: true, kind };
}

export interface SenateIntakePageItem {
  filing: SenateFiling;
  html: string;
}

/**
 * Stage accepted pages before the filings are enqueued, so fetchFiling finds
 * them on its first attempt.  Fail-soft: a failed write only leaves that
 * filing on the proxy download path.  Returns how many were staged.
 */
export async function stageSenateIntakePages(
  bucket: R2Bucket | undefined,
  items: SenateIntakePageItem[],
): Promise<number> {
  if (!bucket || items.length === 0) return 0;
  let staged = 0;
  for (const { filing, html } of items) {
    try {
      await bucket.put(senateIntakePageKey(filing.pipelineDocId), new TextEncoder().encode(html), {
        httpMetadata: { contentType: 'text/html; charset=utf-8' },
        customMetadata: { origin: 'mac-efd-fetcher', reportUrl: filing.sourceUrl },
      });
      staged++;
    } catch (err) {
      console.warn(
        `senate-ptr-intake: could not stage the fetcher page for ${filing.pipelineDocId}:`,
        (err as Error).message,
      );
    }
  }
  return staged;
}

/**
 * The staged fetcher page for docId, re-checked against the filing's own
 * source_url, or null (none staged, unreadable, or no longer valid).  Never
 * throws: any problem leaves the proxy download as the path.
 */
export async function loadSenateIntakePage(
  bucket: R2Bucket | undefined,
  docId: string,
  sourceUrl: string,
): Promise<Uint8Array | null> {
  if (!bucket || typeof bucket.get !== 'function') return null;
  try {
    const obj = await bucket.get(senateIntakePageKey(docId));
    if (!obj) return null;
    const bytes = new Uint8Array(await obj.arrayBuffer());
    const html = new TextDecoder().decode(bytes);
    let reportPath = '';
    try {
      reportPath = new URL(sourceUrl).pathname;
    } catch {
      return null;
    }
    const verdict = validateSenateIntakePage(html, { reportPath, sourceUrl, last: '' });
    if (!verdict.ok) {
      console.warn(`fetcher: staged fetcher page for ${docId} failed its re-check (${verdict.reason}); using the proxy download`);
      return null;
    }
    return bytes;
  } catch (err) {
    console.warn(`fetcher: could not read the staged fetcher page for ${docId}:`, (err as Error).message);
    return null;
  }
}
