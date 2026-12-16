/**
 * scripts/check-dashboard-client-served.ts
 *
 * Independent reproducibility proof for the chunked dashboard representation.
 * This intentionally does not call build-dashboard-client.ts: it reads the
 * canonical browser source, applies the same public inject() values, minifies
 * through the existing pinned Deno esbuild import, and compares those bytes
 * with the committed SERVED payload. It has no write mode.
 */

import { stop, transform } from 'esbuild';
import {
  DASHBOARD_APP_JS_SERVED,
  DASHBOARD_APP_JS_VERSION,
} from '../src/ui/dashboardClient.ts';
import { assetVersion } from '../src/ui/assets.ts';
import { inject } from './dashboard-client-escape.ts';

const SOURCE_PATH = new URL('../src/ui/client/dashboard.js', import.meta.url);
const source = await Deno.readTextFile(SOURCE_PATH);
const regenerated = (
  await transform(inject(source), {
    loader: 'js',
    minifyWhitespace: true,
    minifySyntax: true,
    minifyIdentifiers: false,
  })
).code;
stop();

if (DASHBOARD_APP_JS_SERVED !== regenerated) {
  console.error(
    'DASHBOARD_APP_JS_SERVED differs from an independent regeneration of client/dashboard.js',
  );
  Deno.exit(1);
}
if (DASHBOARD_APP_JS_VERSION !== assetVersion(regenerated)) {
  console.error('DASHBOARD_APP_JS_VERSION does not fingerprint the regenerated served bytes');
  Deno.exit(1);
}
console.log(
  `dashboard served bytes reproduce exactly (${regenerated.length} bytes, version ${DASHBOARD_APP_JS_VERSION})`,
);
