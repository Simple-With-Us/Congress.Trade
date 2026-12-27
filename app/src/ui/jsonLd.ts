/**
 * src/ui/jsonLd.ts
 * OWNER: dashboard agent
 *
 * CT-1636: schema.org JSON-LD for the dashboard document. The SPA shipped no
 * structured data at all, so the first-party disclosure corpus was invisible
 * to rich results (sitelinks search box, Google Dataset Search, knowledge
 * panels) and to LLM/answer engines. Blocks are built server-side from the
 * same resolved deep-link context as the OG cards and injected into the
 * %JSON_LD% head placeholder in dashboardHtml.ts:
 *
 *   - Organization + WebSite (with a SearchAction against the real
 *     ?view=trades&fq= search route) on every dashboard page;
 *   - Dataset for the STOCK Act disclosure corpus, with its public RSS
 *     distribution and the Premium CSV export;
 *   - Person on a RESOLVED ?member= deep link (same SEOSOCIAL-06 rule as the
 *     OG cards: only a DB-confirmed filer earns branded markup). Include a
 *     Biographical Directory sameAs only for a BioGuide-shaped filer ID;
 *     resolved internal route IDs are valid local URLs, not BioGuide IDs.
 *
 * Deliberately absent:
 *   - FAQPage: the site ships no FAQ / how-it-works copy to mark up (checked
 *     dashboardHtml.ts and the legal pages 2026-12-15), and structured data
 *     must describe content visible on the page — emitting Q&A markup for
 *     copy that is not there would be non-compliant. Authoring a visible FAQ
 *     section is a product copy decision, not markup;
 *   - Dataset license: the only licence the Terms of Service grant covers
 *     Premium delivered data, not the public corpus, so there is no honest
 *     license URL to reference (owner review 2026-12-15).
 */

import { SITE } from './ogMeta.ts';

export type JsonLdOptions = {
  /** DB-resolved member display name (?member=); null/absent when unresolved. */
  memberDisplayName?: string | null;
  /** Formatted seat descriptor (e.g. "D-CA-11", "Treasury Secretary"). */
  memberDistrict?: string | null;
  /** The DB-resolved filer route ID, which can be an internal slug. */
  memberBioguideId?: string | null;
};

/**
 * Serialize one block for an inline <script>. JSON.stringify never emits a
 * raw "</" sequence from well-formed input, but member names are DB content:
 * escape every "<" as \u003c so no value can ever close the tag early.
 */
function ldJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

function scriptTag(value: unknown): string {
  return `<script type="application/ld+json">${ldJson(value)}</script>`;
}

/** Render the %JSON_LD% head block for one dashboard request. */
export function renderJsonLd(requestUrl: string, opts: JsonLdOptions = {}): string {
  const blocks: unknown[] = [
    {
      '@context': 'https://schema.org',
      '@type': 'Organization',
      name: 'Congress.Trade',
      url: `${SITE}/`,
      logo: `${SITE}/icon-192.png`,
      description:
        'Independent service publishing U.S. House, Senate, and Executive Branch STOCK Act ' +
        'stock trade disclosures, with politician and ticker analytics. Not affiliated with ' +
        'the U.S. Congress or any government agency.',
    },
    {
      '@context': 'https://schema.org',
      '@type': 'WebSite',
      name: 'Congress.Trade',
      url: `${SITE}/`,
      potentialAction: {
        '@type': 'SearchAction',
        target: {
          '@type': 'EntryPoint',
          // The real search route: ?fq= hydrates the Trades filter (see
          // syncFilterUrl/restore in client/dashboard.js).
          urlTemplate: `${SITE}/?view=trades&fq={search_term_string}`,
        },
        'query-input': 'required name=search_term_string',
      },
    },
    {
      '@context': 'https://schema.org',
      '@type': 'Dataset',
      name: 'U.S. Congressional STOCK Act Trade Disclosures',
      description:
        'Every disclosed U.S. House, Senate, and Executive Branch (OGE 278-T) stock trade, ' +
        'ingested from the official filing portals and republished as a searchable dataset ' +
        'with politician and ticker analytics.',
      url: `${SITE}/`,
      isAccessibleForFree: true,
      // No license field: the only licence the Terms grant covers Premium
      // delivered data, not the public dataset, and no public licence
      // document exists to reference.
      creator: { '@type': 'Organization', name: 'Congress.Trade', url: `${SITE}/` },
      distribution: [
        {
          '@type': 'DataDownload',
          name: 'Latest disclosed trades (RSS 2.0)',
          encodingFormat: 'application/rss+xml',
          contentUrl: `${SITE}/api/feed.xml`,
        },
        {
          '@type': 'DataDownload',
          name: 'Full transactions export (CSV, Premium)',
          encodingFormat: 'text/csv',
          contentUrl: `${SITE}/api/export/transactions.csv`,
        },
      ],
      keywords: [
        'STOCK Act',
        'congressional stock trading',
        'House financial disclosures',
        'Senate eFD',
        'OGE Form 278-T',
      ],
      temporalCoverage: '2012/..',
    },
  ];

  const name = (opts.memberDisplayName || '').trim();
  if (name) {
    const person: Record<string, unknown> = {
      '@context': 'https://schema.org',
      '@type': 'Person',
      name,
      url: `${SITE}/?member=${encodeURIComponent((opts.memberBioguideId || '').trim())}`,
    };
    const district = (opts.memberDistrict || '').trim();
    if (district) person.jobTitle = `U.S. Congress (${district})`;
    const bioguide = (opts.memberBioguideId || '').trim();
    if (/^[A-Z][0-9]{6}$/i.test(bioguide)) {
      person.sameAs = `https://bioguide.congress.gov/search/bio/${encodeURIComponent(bioguide)}`;
    }
    blocks.push(person);
  }

  return blocks.map(scriptTag).join('\n');
}
