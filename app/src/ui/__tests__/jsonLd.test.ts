/**
 * src/ui/__tests__/jsonLd.test.ts
 *
 * CT-1636: the dashboard ships schema.org JSON-LD — Organization + WebSite
 * (SearchAction against the real ?view=trades&fq= route) and Dataset on every
 * page, Person only on a DB-resolved ?member= deep link (same SEOSOCIAL-06
 * anti-spoofing rule as the OG cards).
 */

import { describe, it, expect } from 'vitest';
import { renderJsonLd } from '../jsonLd.ts';
import { DASHBOARD_HTML } from '../dashboardHtml.ts';

/** Parse every ld+json block out of a rendered head snippet. */
function blocks(html: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const re = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) out.push(JSON.parse(m[1]));
  return out;
}

describe('CT-1636 renderJsonLd', () => {
  it('emits Organization, WebSite (+SearchAction) and Dataset on the home page', () => {
    const html = renderJsonLd('https://congress.trade/');
    const b = blocks(html);
    const types = b.map((x) => x['@type']);
    expect(types).toContain('Organization');
    expect(types).toContain('WebSite');
    expect(types).toContain('Dataset');

    const site = b.find((x) => x['@type'] === 'WebSite') as {
      potentialAction: { '@type': string; target: { urlTemplate: string }; 'query-input': string };
    };
    const action = site.potentialAction;
    expect(action['@type']).toBe('SearchAction');
    expect(action.target.urlTemplate).toBe('https://congress.trade/?view=trades&fq={search_term_string}');
    expect(action['query-input']).toBe('required name=search_term_string');

    const dataset = b.find((x) => x['@type'] === 'Dataset') as {
      isAccessibleForFree: boolean;
      license?: string;
      distribution: Array<{ encodingFormat: string }>;
    };
    expect(dataset.isAccessibleForFree).toBe(true);
    // No license field: the Terms only license Premium delivered data, not
    // the public dataset (owner review 2026-12-15).
    expect(dataset.license).toBeUndefined();
    const formats = dataset.distribution.map((d) => d.encodingFormat);
    expect(formats).toContain('application/rss+xml');
    expect(formats).toContain('text/csv');
    expect(JSON.stringify(dataset.distribution)).toContain('/api/feed.xml');
  });

  it('emits no Person block without a resolved member', () => {
    const html = renderJsonLd('https://congress.trade/?member=NOPE');
    expect(blocks(html).some((x) => x['@type'] === 'Person')).toBe(false);
  });

  it('emits Person with jobTitle and bioguide sameAs on a resolved member', () => {
    const html = renderJsonLd('https://congress.trade/?member=P000197', {
      memberDisplayName: 'Nancy Pelosi',
      memberDistrict: 'D-CA-11',
      memberBioguideId: 'P000197',
    });
    const person = blocks(html).find((x) => x['@type'] === 'Person') as {
      name: string;
      jobTitle: string;
      sameAs: string;
      url: string;
    };
    expect(person.name).toBe('Nancy Pelosi');
    expect(person.jobTitle).toBe('U.S. Congress (D-CA-11)');
    expect(person.sameAs).toBe('https://bioguide.congress.gov/search/bio/P000197');
    expect(person.url).toBe('https://congress.trade/?member=P000197');
  });

  it.each(['house-ca17-ro-khanna', 'EXEC-DJT'])(
    'keeps the local Person URL but omits sameAs for internal filer ID %s',
    (memberId) => {
      const html = renderJsonLd(`https://congress.trade/?member=${memberId}`, {
        memberDisplayName: 'Resolved filer',
        memberBioguideId: memberId,
      });
      const person = blocks(html).find((x) => x['@type'] === 'Person');
      expect(person).toMatchObject({ url: `https://congress.trade/?member=${memberId}` });
      expect(person).not.toHaveProperty('sameAs');
    },
  );

  it('escapes "<" so DB content can never close the script tag', () => {
    const html = renderJsonLd('https://congress.trade/?member=X1', {
      memberDisplayName: 'Evil </script><script>alert(1)</script>',
      memberBioguideId: 'X1',
    });
    expect(html).not.toContain('</script><script>alert');
    expect(html).toContain('\\u003c/script>');
    // Still valid JSON inside every block.
    const person = blocks(html).find((x) => x['@type'] === 'Person') as { name: string };
    expect(person.name).toBe('Evil </script><script>alert(1)</script>');
  });

  it('lives behind the %JSON_LD% head placeholder in the template', () => {
    expect(DASHBOARD_HTML).toContain('%JSON_LD%');
  });

  it('is filled (never left as a placeholder) in the served HTML', async () => {
    const { buildUiRouter } = await import('../routes.ts');
    const res = await buildUiRouter().request('http://localhost/', {}, {} as never);
    const html = await res.text();
    expect(html).not.toContain('%JSON_LD%');
    expect(html).toContain('<script type="application/ld+json">');
    expect(html).toContain('"@type":"Dataset"');
    expect(html).toContain('urlTemplate');
  });

  it('adds Person to the served HTML for a DB-resolved ?member= deep link', async () => {
    const { buildUiRouter } = await import('../routes.ts');
    const dbEnv = {
      DB: {
        prepare: (sql: string) => ({
          bind() {
            return this;
          },
          async first() {
            if (/FROM filers/i.test(sql)) {
              return { full_name: 'Nancy Pelosi', chamber: 'house', party: 'Democrat', state: 'CA', district: '11' };
            }
            return null;
          },
        }),
      },
    };
    const res = await buildUiRouter().request('http://localhost/?member=P000197', {}, dbEnv as never);
    const html = await res.text();
    expect(html).toContain('"@type":"Person"');
    expect(html).toContain('"name":"Nancy Pelosi"');
    expect(html).toContain('bioguide.congress.gov/search/bio/P000197');
  });

  it('falls back to no Person for an unresolved ?member= (SEOSOCIAL-06 rule)', async () => {
    const { buildUiRouter } = await import('../routes.ts');
    const res = await buildUiRouter().request('http://localhost/?member=hacker', {}, {} as never);
    const html = await res.text();
    expect(html).not.toContain('"@type":"Person"');
    // The unresolved id never earns a bioguide sameAs.
    expect(html).not.toContain('bioguide.congress.gov/search/bio/hacker');
  });
});
