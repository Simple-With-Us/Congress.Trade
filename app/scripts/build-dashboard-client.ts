/**
 * scripts/build-dashboard-client.ts
 *
 * CT-1500: generates `src/ui/dashboardClient.ts` from `src/ui/client/dashboard.js`.
 *
 * Why this exists. The dashboard's ~545 KB of browser JavaScript used to live
 * only inside a TypeScript template literal, so `tsc` saw a string and eslint
 * saw nothing at all. An undefined global — the review finding that motivated
 * this cites `updateTrWindowLabels` — shipped without anything failing. This
 * script makes the browser code a real `.js` file that eslint can parse, and
 * regenerates the served string from it so the two cannot drift.
 *
 * Direction of truth: `dashboard.js` is the source; `dashboardClient.ts` is
 * generated. The four module-load values are injected here rather than being
 * interpolated in the template literal, which is what forced the code to be a
 * template literal in the first place. They are written as `__CT_*__`
 * sentinels in the source file and substituted verbatim here.
 *
 *   deno run -A scripts/build-dashboard-client.ts          # write
 *   deno run -A scripts/build-dashboard-client.ts --check  # verify only
 *
 * `--check` is what CI runs. It exits non-zero and prints a diff hint if the
 * committed file does not match, so a hand-edit to `dashboardClient.ts` fails
 * the build instead of being silently overwritten by the next generation.
 */

import { stop, transform } from 'esbuild';
import { assetVersion } from '../src/ui/assets.ts';
import { chunkServedPayload, escapeForTemplateLiteral, findUnescapedDelimiter, inject } from './dashboard-client-escape.ts';

const SOURCE_PATH = new URL('../src/ui/client/dashboard.js', import.meta.url);
const TARGET_PATH = new URL('../src/ui/dashboardClient.ts', import.meta.url);

const HEADER = `/**
 * src/ui/dashboardClient.ts
 * OWNER: dashboard agent
 *
 * The dashboard application script, served as /assets/dashboard.js.
 *
 * CT-2418: this used to be a ~545 KB inline <script> in the dashboard document,
 * so it was re-downloaded on every navigation and re-invalidated on every
 * deploy. Extracted verbatim and served \`immutable\`, which turns the repeat-visit
 * cost of the app's JavaScript into a cache hit.
 *
 * CT-1500: GENERATED FILE, DO NOT EDIT. The source of truth is
 * \`src/ui/client/dashboard.js\`, which is real JavaScript that eslint parses
 * with browser globals and \`no-undef\` enabled. Regenerate with
 * \`deno run -A scripts/build-dashboard-client.ts\`; \`--check\` is wired into CI
 * and fails if this file and the source have drifted apart.
 *
 * It is loaded as a CLASSIC script at the exact position the inline block used
 * to occupy (after the boot markup it queries, before the trailing dialogs),
 * never \`type="module"\` and never \`async\`:
 *
 *   - \`type="module"\` would scope the ~775 top-level \`var\`/\`function\`
 *     declarations off \`window\`, and the ~163 inline \`onclick\`/\`onchange\`
 *     handlers in the body markup resolve those names as globals at dispatch
 *     time. Every handler would die silently.
 *   - \`async\` could execute the block before the markup it queries exists.
 */

import { assetVersion } from './assets.ts';

export const DASHBOARD_APP_JS = /* js */ \``;

/** Top-level function declarations — the global surface inline handlers
 *  resolve at dispatch time. Minification must preserve every one. */
function topLevelFunctionNames(code: string, minified: boolean): string[] {
  // Source: declarations at column 0. Minified (single line): declarations
  // right after a statement boundary. IIFE-internal names like
  // `(function foo(){})()` are excluded on purpose — esbuild may drop
  // those unused expression names, and no handler can reference them.
  const re = minified
    ? /(?:^|[;}])\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/g
    : /^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/gm;
  return [...code.matchAll(re)].map((m) => m[1]).sort();
}

/** Builds the full generated file content. */
async function build(source: string): Promise<string> {
  const injectedJs = inject(source);
  // CT-2459: DASHBOARD_APP_JS_SERVED is what browsers download (minified);
  // DASHBOARD_APP_JS stays verbatim for tests/tooling. Identifiers are
  // never minified (inline handlers resolve them as globals), asserted below.
  const minified = (
    await transform(injectedJs, {
      loader: 'js',
      minifyWhitespace: true,
      minifySyntax: true,
      minifyIdentifiers: false,
    })
  ).code;
  // Distinct-name subset (not exact multiset): the regex also sees
  // `function` inside comments/strings in the source, which minification
  // legitimately strips. What must never happen is a real declaration
  // name disappearing — inline handlers resolve those as globals.
  const before = new Set(topLevelFunctionNames(injectedJs, false));
  const after = new Set(topLevelFunctionNames(minified, true));
  const lost = [...before].filter((n) => !after.has(n));
  if (lost.length > 0) {
    throw new Error(
      'minified dashboard.js lost/renamed functions: ' + lost.slice(0, 10).join(', ') +
        ' — inline handlers would break',
    );
  }
  const minifiedEscaped = escapeForTemplateLiteral(minified);
  const strayMin = findUnescapedDelimiter(minifiedEscaped);
  if (strayMin) {
    throw new Error('minified dashboard.js contains an unescaped ' + strayMin.what + ' after escaping');
  }
  // Generated-diff reviewability: store the served bytes as an ARRAY of
  // JSON-encoded chunks joined at module load, not one ~390 KB template-
  // literal line. GitHub omits the patch for a diff dominated by one giant
  // line, so neither human reviewers nor the review bot ever saw the
  // generated bytes change — every dashboard PR's review silently covered
  // only the hand-written files.
  // Chunks split at top-level function boundaries (position-independent
  // anchors, so a change re-chunks nothing downstream) with a hard length cap,
  // which bounds every future diff of this section to a few short lines.
  //
  // The served bytes are EXACTLY the minified payload: JSON.stringify makes
  // any split point safe, and the equality assertion below pins reconstruction
  // at generation time; src/__tests__/dashboardClientServed.test.ts pins it
  // again in CI against an independent regeneration, along with the chunk
  // bounds. `assetVersion` therefore reports the same cache fingerprint as the
  // single-line form.
  const servedChunks = chunkServedPayload(minified);
  if (servedChunks.join('') !== minified) {
    throw new Error('served chunks do not reconstruct the minified payload');
  }
  const injected = escapeForTemplateLiteral(injectedJs);
  // Belt and braces: after escaping, no UNESCAPED backtick or ${ may survive. A
  // silent corruption here is exactly the failure mode CT-1500 is about — the
  // old template literal could swallow one and only a browser would find out.
  //
  // This checks for unescaped delimiters, not for the characters at all: the
  // escaper turns a backtick into \` and ${ into \${, so a plain includes() would
  // fire on those perfectly valid escaped forms and reject any template literal
  // in the browser source. Parity is decided by findUnescapedDelimiter.
  const stray = findUnescapedDelimiter(injected);
  if (stray) {
    const line = injected.slice(0, stray.offset).split('\n').length;
    throw new Error(`dashboard.js still contains an unescaped ${stray.what} at line ${line} after escaping`);
  }
  // DASHBOARD_APP_JS_VERSION must come after the literal: assetVersion() reads
  // the string, so referencing it earlier would be a temporal-dead-zone error.
  // No separator before the body: dashboard.js already opens with the same two
  // newlines the old template literal had, and adding one more would change the
  // served bytes for no reason.
  return (
    `${HEADER}${injected}\n\`;\n\n` +
    '/** CT-2459: minified bytes browsers download (identifiers preserved), stored as\n' +
    ' *  JSON-encoded chunks joined at load so generated diffs stay reviewable — see\n' +
    ' *  scripts/build-dashboard-client.ts. Chunks are not a public API. */\n' +
    'export const DASHBOARD_APP_JS_SERVED_CHUNKS: readonly string[] = [\n' +
    servedChunks.map((c) => JSON.stringify(c) + ',').join('\n') +
    '\n];\n\n' +
    '/** The exact minified dashboard.js payload — `DASHBOARD_APP_JS_SERVED_CHUNKS.join("\")`. */\n' +
    'export const DASHBOARD_APP_JS_SERVED = DASHBOARD_APP_JS_SERVED_CHUNKS.join(\'\');\n\n' +
    '/** `?v=` cache-busting fingerprint over the SERVED bytes; see assetVersion(). */\n' +
    'export const DASHBOARD_APP_JS_VERSION = assetVersion(DASHBOARD_APP_JS_SERVED);\n'
  );
}

const source = await Deno.readTextFile(SOURCE_PATH);
const next = await build(source);
stop();

if (Deno.args.includes('--check')) {
  const current = await Deno.readTextFile(TARGET_PATH);
  if (current === next) {
    console.log('dashboardClient.ts is in sync with client/dashboard.js');
    Deno.exit(0);
  }
  console.error(
    'dashboardClient.ts is OUT OF SYNC with src/ui/client/dashboard.js.\n' +
      'Run: deno run -A scripts/build-dashboard-client.ts',
  );
  Deno.exit(1);
}

await Deno.writeTextFile(TARGET_PATH, next);
console.log(
  `wrote dashboardClient.ts (${next.length} chars) from client/dashboard.js (${source.length} chars)`,
);