import { describe, it, expect, vi } from 'vitest';
import {
  SENATE_INTAKE_PAGE_MAX_CHARS,
  loadSenateIntakePage,
  senateIntakePageKey,
  stageSenateIntakePages,
  validateSenateIntakePage,
} from '../senateIntakePage.ts';
import type { SenateFiling } from '../senateSource.ts';

const ID = 'e67780bf-56e4-46f0-a81e-574a701dd539';
const URL_ = 'https://efdsearch.senate.gov/search/view/ptr/' + ID + '/';

/** The structure of a real eFD electronic PTR page (S-e67780bf, trimmed). */
const PTR_PAGE = [
  '<!DOCTYPE html><html><head><title>eFD: Print Periodic Transaction Report</title></head><body>',
  '<h1 class="mb-2">Periodic Transaction Report for 10/26/2026</h1>',
  '<h2 class="filedReport">The Honorable Richard Blumenthal (Blumenthal, Richard)</h2>',
  '<p class="muted"><strong>Filed 10/26/2026 @ 10:42 AM</strong></p>',
  '<h3><i class="fa fa-list"></i>Transactions</h3><ul><li>(1 transactions total)</li></ul>',
  '<table class="table"><thead><tr><th>#</th><th>Transaction Date</th><th>Owner</th><th>Ticker</th>',
  '<th>Asset Name</th><th>Asset Type</th><th>Type</th><th>Amount</th><th>Comment</th></tr></thead>',
  '<tbody><tr><td>1</td><td>10/01/2026</td><td>Spouse</td><td>AAPL</td><td>Apple Inc.</td><td>Stock</td>',
  '<td>Purchase</td><td>$1,001 - $15,000</td><td>--</td></tr></tbody></table></body></html>',
].join('\n');

const PAPER_PAGE = '<html><body><h1>Paper report</h1>'
  + '<img class="filingImage" src="https://efd-media-public.senate.gov/media/2026/2/000/000/000000513.gif"></body></html>';

const WALL = '<form id="agreement_form" method="post"><input type="checkbox" name="prohibition_agreement"></form>';
const AKAMAI = '<HTML><HEAD><TITLE>Access Denied</TITLE></HEAD><BODY>errors&#46;edgesuite&#46;net</BODY></HTML>';

function filing(overrides: Partial<SenateFiling> = {}): SenateFiling {
  return {
    reportId: ID,
    first: 'Richard',
    last: 'Blumenthal',
    fullName: 'Blumenthal, Richard (Senator)',
    filingTypeLabel: 'Periodic Transaction Report for 10/26/2026',
    filedDate: '10/26/2026',
    reportPath: '/search/view/ptr/' + ID + '/',
    sourceUrl: URL_,
    pipelineDocId: 'S-' + ID,
    ...overrides,
  };
}

describe('validateSenateIntakePage', () => {
  it('accepts the eFD electronic PTR page for the row', () => {
    expect(validateSenateIntakePage(PTR_PAGE, filing(), URL_)).toEqual({ ok: true, kind: 'ptr' });
    // The final URL may come back without its trailing slash.
    expect(validateSenateIntakePage(PTR_PAGE, filing(), URL_.slice(0, -1)).ok).toBe(true);
    // page_url is optional (the row's report_url already names the report).
    expect(validateSenateIntakePage(PTR_PAGE, filing()).ok).toBe(true);
  });

  it('refuses the agreement wall, the Akamai deny page and empty pages', () => {
    expect(validateSenateIntakePage(WALL, filing(), URL_)).toEqual({ ok: false, reason: 'agreement_wall' });
    expect(validateSenateIntakePage(AKAMAI, filing(), URL_)).toEqual({ ok: false, reason: 'access_denied' });
    expect(validateSenateIntakePage('  ', filing(), URL_)).toEqual({ ok: false, reason: 'empty' });
    expect(validateSenateIntakePage(42, filing(), URL_)).toEqual({ ok: false, reason: 'empty' });
  });

  it('refuses pages over the size cap', () => {
    const big = PTR_PAGE + ' '.repeat(SENATE_INTAKE_PAGE_MAX_CHARS);
    expect(validateSenateIntakePage(big, filing(), URL_)).toEqual({ ok: false, reason: 'too_large' });
  });

  it('refuses a page whose final URL is another report, another site, or the landing page', () => {
    const other = 'https://efdsearch.senate.gov/search/view/ptr/00000000-0000-0000-0000-000000000000/';
    expect(validateSenateIntakePage(PTR_PAGE, filing(), other).reason).toBe('page_url_mismatch');
    expect(validateSenateIntakePage(PTR_PAGE, filing(), 'https://evil.example/search/view/ptr/' + ID + '/').reason)
      .toBe('page_url_mismatch');
    expect(validateSenateIntakePage(PTR_PAGE, filing(), 'https://efdsearch.senate.gov/search/home/').reason)
      .toBe('page_url_mismatch');
    expect(validateSenateIntakePage(PTR_PAGE, filing(), 'not a url').reason).toBe('page_url_invalid');
  });

  it('refuses a PTR page for another filer, or one without the PTR markers', () => {
    expect(validateSenateIntakePage(PTR_PAGE, filing({ last: 'Tuberville' }), URL_).reason).toBe('filer_mismatch');
    expect(validateSenateIntakePage('<html><title>eFD: Find Reports</title><table></table></html>', filing(), URL_).reason)
      .toBe('not_a_ptr_page');
    const noTable = PTR_PAGE.replace(/<table[\s\S]*<\/table>/, '');
    expect(validateSenateIntakePage(noTable, filing(), URL_).reason).toBe('no_transactions_section');
  });

  it('accepts a paper report viewer with its page images, and refuses one without', () => {
    const paper = filing({ reportPath: '/search/view/paper/' + ID + '/', sourceUrl: 'https://efdsearch.senate.gov/search/view/paper/' + ID + '/' });
    expect(validateSenateIntakePage(PAPER_PAGE, paper)).toEqual({ ok: true, kind: 'paper' });
    expect(validateSenateIntakePage('<html><body>nothing</body></html>', paper).reason).toBe('not_a_paper_viewer');
  });
});

function memoryBucket() {
  const store = new Map<string, Uint8Array>();
  const put = vi.fn(async (key: string, value: Uint8Array) => { store.set(key, value); });
  const get = vi.fn(async (key: string) => {
    const bytes = store.get(key);
    return bytes ? { arrayBuffer: async () => bytes.slice().buffer } : null;
  });
  return { store, put, get, bucket: { put, get } as unknown as R2Bucket };
}

describe('staging and loading fetcher pages', () => {
  it('stages a page under the intake key and loads it back for fetchFiling', async () => {
    const { bucket, put, store } = memoryBucket();
    expect(await stageSenateIntakePages(bucket, [{ filing: filing(), html: PTR_PAGE }])).toBe(1);
    expect(put).toHaveBeenCalledWith(senateIntakePageKey('S-' + ID), expect.any(Uint8Array), expect.objectContaining({
      httpMetadata: { contentType: 'text/html; charset=utf-8' },
      customMetadata: { origin: 'mac-efd-fetcher', reportUrl: URL_ },
    }));
    expect(store.size).toBe(1);
    const loaded = await loadSenateIntakePage(bucket, 'S-' + ID, URL_);
    expect(new TextDecoder().decode(loaded!)).toBe(PTR_PAGE);
  });

  it('loads nothing when none is staged, the bucket has no get, or the staged page fails its re-check', async () => {
    const { bucket, store } = memoryBucket();
    expect(await loadSenateIntakePage(bucket, 'S-' + ID, URL_)).toBeNull();
    expect(await loadSenateIntakePage({ put: vi.fn() } as unknown as R2Bucket, 'S-' + ID, URL_)).toBeNull();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    store.set(senateIntakePageKey('S-' + ID), new TextEncoder().encode(WALL));
    expect(await loadSenateIntakePage(bucket, 'S-' + ID, URL_)).toBeNull();
    warn.mockRestore();
  });

  it('a failed staging write only skips that page', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bucket = { put: vi.fn(async () => { throw new Error('r2 down'); }) } as unknown as R2Bucket;
    expect(await stageSenateIntakePages(bucket, [{ filing: filing(), html: PTR_PAGE }])).toBe(0);
    warn.mockRestore();
  });
});
