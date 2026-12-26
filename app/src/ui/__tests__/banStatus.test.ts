/**
 * banStatus.test.ts — guards the CT-2532 stock ban status panel copy.
 *
 * The panel states verified legislative facts on a public page, so the tests
 * pin the facts the copy must carry (dated milestones, the January 3, 2027
 * expiry, the STOCK Act regime in force) and the framing it must never carry
 * (anything implying enactment is imminent while the phase is "stalled").
 * When the daily watch verifies a real status change, update STOCK_BAN_STATUS
 * and these expectations together.
 */
import { describe, expect, it } from 'vitest';
import { STOCK_BAN_STATUS, banStatusSectionHtml } from '../banStatus.ts';
import { DASHBOARD_HTML } from '../dashboardHtml.ts';

describe('stock ban status data (CT-2532)', () => {
  it('shows the stalled phase with the dated milestones', () => {
    expect(STOCK_BAN_STATUS.phase).toBe('stalled');
    const all = STOCK_BAN_STATUS.milestones.map((m) => `${m.date} ${m.text}`).join('\n');
    // H.R. 11235 House passage, December 9, 2026, 296-126.
    expect(all).toContain('December 9, 2026');
    expect(all).toContain('H.R. 11235');
    expect(all).toContain('Stop Insider Trading Act');
    expect(all).toContain('296');
    // Senate companion blocked December 16, 2026: UC objection, no vote held.
    expect(all).toContain('December 16, 2026');
    expect(all).toContain('S. 4134');
    expect(all).toContain('Stopping Insider Trading Act');
    expect(all).toContain('unanimous consent');
    expect(all).toContain('no Senate vote held');
    // December 17, 2026 stricter alternative.
    expect(all).toContain('December 17, 2026');
    expect(all).toContain('Restore Trust in Government Act');
    expect(all).toContain('owning');
    // Expiry at the end of the 119th Congress.
    expect(all).toContain('January 3, 2027');
    expect(all).toContain('expires');
  });

  it('states the 2012 STOCK Act disclosure regime remains in force', () => {
    expect(STOCK_BAN_STATUS.currentLaw).toContain('STOCK Act of 2012');
    expect(STOCK_BAN_STATUS.currentLaw).toContain('45 days');
    expect(STOCK_BAN_STATUS.summary).toContain('No ban has been enacted');
  });

  it('carries no framing that implies enactment is imminent', () => {
    const copy = [
      STOCK_BAN_STATUS.summary,
      STOCK_BAN_STATUS.currentLaw,
      ...STOCK_BAN_STATUS.milestones.map((m) => m.text),
    ]
      .join('\n')
      .toLowerCase();
    for (const banned of ['will become law', 'expected to pass', 'about to pass', 'poised to', 'imminent']) {
      expect(copy).not.toContain(banned);
    }
  });
});

describe('stock ban status panel rendering', () => {
  it('renders the milestones and the current-law statement', () => {
    const html = banStatusSectionHtml();
    expect(html).toContain('Stock Trading Ban Status');
    expect(html).toContain('H.R. 11235');
    expect(html).toContain('January 3, 2027');
    expect(html).toContain('STOCK Act of 2012');
  });

  it('is interpolated into the served dashboard HTML', () => {
    expect(DASHBOARD_HTML).toContain('Stock Trading Ban Status');
    expect(DASHBOARD_HTML).toContain('Restore Trust in Government Act');
  });
});
