/**
 * Defense-in-depth CSRF guard for cookie-authenticated mutations (CT-1750).
 *
 * Cookie mutations otherwise rely solely on the session cookie's
 * SameSite=Lax.  Lax stops classic cross-site form POSTs, but a same-site
 * attacker (an XSS or a taken-over sibling subdomain under *.congress.trade)
 * still rides the cookie, including on operator admin mutations.  This
 * middleware rejects a non-safe request that carries the session cookie when
 * the browser's own signals say it did not originate from this site:
 *
 * - `Sec-Fetch-Site: cross-site` or `same-site` — always rejected.
 * - An `Origin` header whose host is not this request's host (a leading
 *   `www.` is normalized away, matching the apex redirect in index.ts).
 *
 * Requests without the session cookie are out of scope: header/bearer
 * credentials (the iOS client, admin tokens, signed webhooks) are not
 * ambient authority, and a cross-site page cannot attach those headers
 * without a CORS preflight.  Requests with no browser signals at all
 * (server-to-server callers, curl, health probes) pass unchanged.
 */

import type { MiddlewareHandler } from 'hono';
import { SESSION_COOKIE } from '../auth/session.ts';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function normalizedHost(host: string): string {
  return host.toLowerCase().replace(/^www\./, '');
}

export const csrfOriginMiddleware: MiddlewareHandler = async (c, next) => {
  if (SAFE_METHODS.has(c.req.method)) return next();
  // Header-authenticated callers are not ambient-authority; skip them.
  if (c.req.header('authorization')) return next();
  const cookie = c.req.header('cookie') ?? '';
  const sessionCookie = new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=`);
  if (!sessionCookie.test(cookie)) return next();

  const secFetchSite = (c.req.header('sec-fetch-site') ?? '').toLowerCase();
  if (secFetchSite === 'cross-site' || secFetchSite === 'same-site') {
    return c.json({ error: 'cross-site request rejected' }, 403);
  }
  const origin = c.req.header('origin');
  if (origin) {
    let originHost = '';
    try {
      originHost = new URL(origin).host;
    } catch {
      originHost = '';
    }
    const requestHost = new URL(c.req.url).host;
    if (!originHost || normalizedHost(originHost) !== normalizedHost(requestHost)) {
      return c.json({ error: 'cross-site request rejected' }, 403);
    }
  }
  return next();
};
