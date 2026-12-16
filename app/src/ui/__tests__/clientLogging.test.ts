import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const source = readFileSync('src/ui/client/dashboard.js', 'utf8');
const generated = readFileSync('src/ui/dashboardClient.ts', 'utf8');
const helper = source.slice(source.indexOf('var __CLOG_ERROR_KINDS'), source.indexOf('function stateRow'));

describe('CT-1625 client swallowed-error logging', () => {
  it('uses only the fixed reviewed component/event labels', () => {
    const calls = [...source.matchAll(/cLogWarn\('([^']+)', '([^']+)'/g)].map((match) => match.slice(1, 3));
    expect(calls).toEqual([
      ['benchmark', 'history-reload-after-pause'],
      ['benchmark', 'history-reload-after-run-all'],
      ['trade-drawer', 'company-section-lazy-load'],
      ['trade-drawer', 'performance-line-lazy-load'],
      ['trade-drawer', 'filing-links-refresh'],
      ['pricing', 'proof-line-refresh'],
    ]);
    expect(helper).toContain("var componentLabel = componentEvents ? component : 'unknown';");
    expect(helper).toContain("var operationLabel = componentEvents && componentEvents[operation] ? operation : 'unknown';");
  });

  it('bounds dedup keys and keeps them collision-safe', () => {
    expect(helper).toContain('var __CLOG_MAX_KEYS = 200;');
    expect(helper).toContain('JSON.stringify([component, operation])');
    expect(helper).toContain('5 * 60 * 1000');
  });

  it('logs a closed error kind and never error text', () => {
    expect(helper).toContain('__CLOG_ERROR_KINDS[String(err.name)]');
    expect(helper).toContain("component: componentLabel");
    expect(helper).toContain("event: operationLabel");
    expect(helper).not.toContain('err.message');
    expect(helper).not.toContain('String(err)');
  });

  it('keeps the generated client representation in scope for review', () => {
    expect(generated).toContain('__CLOG_EVENTS');
    expect(generated).toContain('history-reload-after-pause');
    expect(generated).toContain('company-section-lazy-load');
    expect(generated).toContain('proof-line-refresh');
  });
});
