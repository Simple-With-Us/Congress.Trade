/**
 * banStatus.ts — the congressional stock trading ban status panel (CT-2532).
 *
 * The status is typed data, not free-floating markup, so the daily stock-ban
 * watch (Fleet-OPS automation) and the tests can assert on the exact facts the
 * page displays: the phase, the dated milestones, and the law currently in
 * force.  Copy rules: dated milestones only, the 2012 STOCK Act regime stated
 * as in force, and no wording that implies enactment is imminent.  Facts are
 * verified against Congress.gov action records at the time of each update;
 * the legislative facts and wording were verified with GB-Publisher
 * (Dec 26, 2026).
 */

export interface BanMilestone {
  /** Display date, e.g. "December 9, 2026". */
  date: string;
  /** One or two plain sentences describing what happened on that date. */
  text: string;
}

export type StockBanPhase = 'stalled' | 'enacted' | 'expired';

export interface StockBanStatus {
  phase: StockBanPhase;
  headline: string;
  summary: string;
  milestones: BanMilestone[];
  /** The disclosure regime in force until a ban is actually enacted. */
  currentLaw: string;
  /** ISO date (YYYY-MM-DD) the status was last verified against primary sources. */
  verifiedOn: string;
  verifiedOnDisplay: string;
}

export const STOCK_BAN_STATUS: StockBanStatus = {
  phase: 'stalled',
  headline: 'Stock Trading Ban Status',
  summary:
    'A ban on stock trading by federal officials passed the House in December 2026 and then stalled in the Senate.&#160; No ban has been enacted.',
  milestones: [
    {
      date: 'September 2026',
      text: 'An earlier Senate version of the ban fell short in a 53\u201347 procedural vote, seven votes shy of the 60 needed to advance it.',
    },
    {
      date: 'December 9, 2026',
      text: 'The House passed H.R. 11235, the Stop Insider Trading Act, by 296\u2013126.&#160; The bill would bar members of Congress, the president, the vice president, Supreme Court justices, and their spouses and dependent children from buying individual stocks, and would require public notice 7 to 14 days before a sale.',
    },
    {
      date: 'December 10, 2026',
      text: 'The Senate received H.R. 11235.&#160; That remains its latest recorded action.',
    },
    {
      date: 'December 16, 2026',
      text: 'Blocked by an objection to unanimous consent; no Senate vote held.&#160; Sen. Todd Young (R-IN) asked the Senate to pass S. 4134, the Stopping Insider Trading Act (sponsored by Sen. Pete Ricketts), by unanimous consent, and Sen. Jeff Merkley (D-OR) objected, arguing the bill did not go far enough.',
    },
    {
      date: 'December 17, 2026',
      text: 'Sens. Mark Kelly and Jon Ossoff introduced the Restore Trust in Government Act, a stricter alternative that would bar covered officials and their families from owning individual stocks and cryptocurrency, not just buying them, and would require current officials to divest within 180 days of enactment.&#160; It has not advanced.&#160; It mirrors a House effort led by Reps. Seth Magaziner and Pramila Jayapal.',
    },
    {
      date: 'January 3, 2027',
      text: 'The 119th Congress ends at noon.&#160; Any bill that has not passed both chambers and been signed into law by then expires, and its sponsors must reintroduce it in the 120th Congress.',
    },
  ],
  currentLaw:
    'Until a ban is enacted, the law in force is the STOCK Act of 2012 (Stop Trading on Congressional Knowledge Act).&#160; Officials may still buy and sell individual stocks, and they must publicly disclose covered transactions within 45 days.&#160; The filings tracked on this site are made under that disclosure regime.',
  verifiedOn: '2026-12-26',
  verifiedOnDisplay: 'December 26, 2026',
};

function escapeHtml(value: string): string {
  return value
    .replace(/&(?![a-zA-Z#0-9]+;)/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** The ban status panel, rendered in the Trends tab above Disclosure Timeliness. */
export function banStatusSectionHtml(status: StockBanStatus = STOCK_BAN_STATUS): string {
  const rows = status.milestones
    .map(
      (m) =>
        `        <tr><td style="white-space:nowrap">${escapeHtml(m.date)}</td><td>${escapeHtml(m.text)}</td></tr>`,
    )
    .join('\n');
  return `    <!-- Stock trading ban status (CT-2532) -->
    <details class="section trends-fold" open>
      <summary class="tf-h">${escapeHtml(status.headline)}<span class="fold-cue" aria-hidden="true"></span></summary>
      <p class="sub">${escapeHtml(status.summary)}</p>
      <div class="table-wrap"><table>
        <thead><tr><th scope="col">Date</th><th scope="col">What Happened</th></tr></thead>
        <tbody>
${rows}
        </tbody>
      </table></div>
      <p class="sub">${escapeHtml(status.currentLaw)}</p>
      <p class="sub">Status verified ${escapeHtml(status.verifiedOnDisplay)} against Congress.gov action records.</p>
    </details>
`;
}
