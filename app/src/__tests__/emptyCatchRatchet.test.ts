/**
 * src/__tests__/emptyCatchRatchet.test.ts
 *
 * CT-1625: empty catches fail silently — with Sentry off, a swallowed error
 * leaves no signal at all. The full conversion lands incrementally (shared/
 * log.ts logSwallowed is the replacement pattern; pipelineHealth and
 * thirdPartyTelemetry are done). Until the backlog reaches zero, this ratchet
 * makes "no NEW silent catch" the enforced floor: any count ABOVE the
 * recorded baseline fails CI. Lower the baselines as files convert; never
 * raise them.
 *
 * The generated dashboardClient.ts is excluded on purpose: client/dashboard.js
 * is its canonical source (CI check:client pins them together), so counting
 * both would double-count every client catch.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

// Measured 2026-12-15 on main after the second conversion batch
// (operational backend files + delivery alert paths). Only ever move these DOWN.
const BASELINE = {
  backendEmptyCatch: 19,
  backendEmptyPromiseCatch: 28,
  clientEmptyCatch: 46,
  clientEmptyPromiseCatch: 0,
  documentEmptyPromiseCatch: 1, // boot script's documented non-fatal SW registration
};

const EMPTY_CATCH = /catch\s*(\([^)]*\))?\s*\{\s*\}/gs;
const EMPTY_PROMISE_CATCH = /\.catch\(\s*(\(\s*\)\s*=>\s*\{\s*\}|function\s*\(\s*\)\s*\{\s*\})\s*\)/gs;

function* backendFiles(dir = 'src'): Generator<string> {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      if (entry !== '__tests__') yield* backendFiles(path);
    } else if (path.endsWith('.ts') && !path.endsWith('ui/dashboardClient.ts')) {
      yield path;
    }
  }
}

function count(pattern: RegExp, text: string): number {
  return [...text.matchAll(pattern)].length;
}

describe('CT-1625 silent-catch ratchet', () => {
  let backendCatch = 0;
  let backendPromise = 0;
  for (const file of backendFiles()) {
    const text = readFileSync(file, 'utf8');
    backendCatch += count(EMPTY_CATCH, text);
    backendPromise += count(EMPTY_PROMISE_CATCH, text);
  }
  const client = readFileSync('src/ui/client/dashboard.js', 'utf8');
  const document = readFileSync('src/ui/dashboardHtml.ts', 'utf8');

  it('backend empty catch blocks do not increase', () => {
    expect(backendCatch).toBeLessThanOrEqual(BASELINE.backendEmptyCatch);
  });
  it('backend empty promise catches do not increase', () => {
    expect(backendPromise).toBeLessThanOrEqual(BASELINE.backendEmptyPromiseCatch);
  });
  it('client empty catch blocks do not increase', () => {
    expect(count(EMPTY_CATCH, client)).toBeLessThanOrEqual(BASELINE.clientEmptyCatch);
  });
  it('client empty promise catches do not increase', () => {
    expect(count(EMPTY_PROMISE_CATCH, client)).toBeLessThanOrEqual(BASELINE.clientEmptyPromiseCatch);
  });
  it('document boot script keeps exactly its one documented non-fatal catch', () => {
    expect(count(EMPTY_PROMISE_CATCH, document)).toBeLessThanOrEqual(BASELINE.documentEmptyPromiseCatch);
  });

  it('the converted files use logSwallowed instead of silence', () => {
    for (const file of ['src/shared/pipelineHealth.ts', 'src/shared/thirdPartyTelemetry.ts']) {
      const text = readFileSync(file, 'utf8');
      expect(count(EMPTY_CATCH, text), file).toBe(0);
      expect(text).toContain("from './log.ts'");
    }
  });
});
