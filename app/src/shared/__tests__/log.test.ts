/**
 * src/shared/__tests__/log.test.ts
 *
 * CT-1625: the structured logger — JSONL shape, level routing, the strict
 * no-secrets contract (no error text, allowlisted metadata only), and the
 * bounded dedup that keeps recurring probe failures from flooding logs.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { logEvent, logSwallowed, errorKindOf, _resetSwallowDedupForTests, _dedupSizeForTests } from '../log.ts';

afterEach(() => {
  vi.restoreAllMocks();
  _resetSwallowDedupForTests();
});

describe('logEvent', () => {
  it('emits one JSON line with ts/level/component/event', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    logEvent('warn', 'pipeline-health', 'price-eod-latest-date-probe', { count: 3 });
    expect(spy).toHaveBeenCalledTimes(1);
    const entry = JSON.parse(spy.mock.calls[0][0] as string);
    expect(entry.level).toBe('warn');
    expect(entry.component).toBe('pipeline-health');
    expect(entry.event).toBe('price-eod-latest-date-probe');
    expect(entry.count).toBe(3);
    expect(typeof entry.ts).toBe('string');
  });

  it('reduces dynamic component or event labels to fixed unknown labels', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    logEvent('warn', 'tenant-' + 'controlled', 'price-eod-latest-date-probe');
    logEvent('warn', 'pipeline-health', 'operation-' + 'controlled');
    const first = JSON.parse(spy.mock.calls[0][0] as string);
    const second = JSON.parse(spy.mock.calls[1][0] as string);
    expect(first).toMatchObject({ component: 'unknown', event: 'unknown' });
    expect(second).toMatchObject({ component: 'pipeline-health', event: 'unknown' });
    expect(spy.mock.calls.flat().join('\n')).not.toContain('controlled');
  });

  it('routes levels to the matching console method', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    logEvent('error', 'pipeline-health', 'price-eod-latest-date-probe');
    logEvent('warn', 'pipeline-health', 'price-eod-latest-date-probe');
    logEvent('info', 'pipeline-health', 'price-eod-latest-date-probe');
    logEvent('debug', 'pipeline-health', 'price-eod-latest-date-probe');
    expect(err).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(1);
    expect(debug).toHaveBeenCalledTimes(1);
  });

  it('drops non-allowlisted field keys entirely', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    logEvent('info', 'pipeline-health', 'price-eod-latest-date-probe', { keep: undefined, count: 3, apiKey: 'x', note: 'hello', requestId: 'req_1' } as never);
    const line = spy.mock.calls[0][0] as string;
    const entry = JSON.parse(line);
    expect(entry.count).toBe(3);
    // requestId is not allowlisted in this batch — even a clean one is dropped.
    expect(entry.requestId).toBeUndefined();
    expect(line).not.toContain('apiKey');
    expect(line).not.toContain('note');
  });

  it('rejects allowlisted keys whose VALUES are free text, URLs, or carry secrets', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    logEvent('info', 'pipeline-health', 'price-eod-latest-date-probe', {
      requestId: 'req_caller_controlled_anything',
      requestIdUrl: 'https://internal.example/x?token=abc123',
      probe: 'd1 down: SELECT * FROM users',
      provider: 'sk-live-9876543210',
      source: 'fmp',
      status: 'has space',
      count: 7,
    } as never);
    const line = spy.mock.calls[0][0] as string;
    const entry = JSON.parse(line);
    expect(entry.count).toBe(7);
    // requestId is NOT allowlisted in this batch: even a clean one is dropped.
    expect(entry.requestId).toBeUndefined();
    expect(entry.probe).toBeUndefined();
    expect(entry.provider).toBeUndefined();
    expect(entry.source).toBeUndefined();
    expect(entry.status).toBeUndefined();
    expect(line).not.toContain('abc123');
    expect(line).not.toContain('sk-live');
    expect(line).not.toContain('SELECT');
    expect(line).not.toContain('caller_controlled');
  });

  it('accepts only the closed errorKind enum for string metadata', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    logEvent('info', 'pipeline-health', 'price-eod-latest-date-probe', {
      errorKind: 'sk-live-9876543210',
      count: 1,
    });
    const line = spy.mock.calls[0][0] as string;
    const entry = JSON.parse(line);
    expect(entry.count).toBe(1);
    expect(entry.errorKind).toBeUndefined();
    expect(line).not.toContain('sk-live');
  });
});

describe('logSwallowed — no error text, ever', () => {
  it('logs only the fixed label and error class name for a message carrying a token URL', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const err = new Error('GET https://api.stripe.com/v1/charges?key=sk-live-SECRETLEAK failed with 401');
    logSwallowed('telemetry', 'usage-telemetry-outbox-count-marker-write', err);
    const line = spy.mock.calls[0][0] as string;
    const entry = JSON.parse(line);
    expect(entry.event).toBe('usage-telemetry-outbox-count-marker-write');
    expect(entry.errorKind).toBe('Error');
    expect(line).not.toContain('SECRETLEAK');
    expect(line).not.toContain('stripe.com');
    expect(line).not.toContain('401');
    expect(line).not.toContain('GET');
  });

  it('logs no message for a D1/SQL error echoing a query with data', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const err = new TypeError("D1_ERROR: near 'sensitive@example.com': syntax error in INSERT INTO t VALUES ('sensitive@example.com')");
    logSwallowed('pipeline-health', 'ingestion-outbox-pending-probe', err);
    const line = spy.mock.calls[0][0] as string;
    expect(JSON.parse(line).errorKind).toBe('TypeError');
    expect(line).not.toContain('sensitive@example.com');
    expect(line).not.toContain('INSERT');
  });

  it('stringifies non-Error throws to the class fallback, never the value', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    logSwallowed('telemetry', 'usage-telemetry-r2-expiry-sweep', 'bearer abc.def.ghi');
    const line = spy.mock.calls[0][0] as string;
    expect(JSON.parse(line).errorKind).toBe('Error');
    expect(line).not.toContain('bearer');
    expect(line).not.toContain('abc.def.ghi');
  });

  it('maps class names onto a closed enum — identifier-shaped secrets included', () => {
    expect(errorKindOf(new TypeError('x'))).toBe('TypeError');
    expect(errorKindOf(new AggregateError([], 'x'))).toBe('AggregateError');
    const urlName = new Error('x') as Error & { name: string };
    urlName.name = 'https://evil.example/x?token=1';
    expect(errorKindOf(urlName)).toBe('Error');
    // A forged name that IS a valid identifier (could be a token shape) is not a kind.
    const forged = new Error('x') as Error & { name: string };
    forged.name = 'skliveabc123XYZ';
    expect(errorKindOf(forged)).toBe('Error');
    const forged2 = new Error('x') as Error & { name: string };
    forged2.name = 'StripeLiveKey';
    expect(errorKindOf(forged2)).toBe('Error');
  });

  it('still swallows when reading an Error name fails', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const err = new Error('private rejection text');
    Object.defineProperty(err, 'name', {
      get() { throw new Error('private accessor text'); },
    });
    expect(() => logSwallowed('telemetry', 'usage-telemetry-r2-listing', err)).not.toThrow();
    expect(warn).toHaveBeenCalledOnce();
    const line = warn.mock.calls[0][0] as string;
    expect(JSON.parse(line)).toMatchObject({ component: 'telemetry', event: 'usage-telemetry-r2-listing', errorKind: 'Error' });
    expect(line).not.toContain('private');
  });

  it('never emits a forged-identifier error name on the wire', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const forged = new Error('x') as Error & { name: string };
    forged.name = 'skliveabc123XYZ';
    logSwallowed('telemetry', 'usage-telemetry-r2-listing', forged);
    const line = spy.mock.calls[0][0] as string;
    expect(JSON.parse(line).errorKind).toBe('Error');
    expect(line).not.toContain('skliveabc123XYZ');
  });
});

describe('logSwallowed — bounded dedup', () => {
  it('logs the first failure, suppresses window repeats, then summarises the count', () => {
    vi.useFakeTimers();
    try {
      const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.setSystemTime(new Date('2026-12-15T22:00:00Z'));
      logSwallowed('pipeline-health', 'spx-eod-latest-date-probe', new Error('down'));
      expect(spy).toHaveBeenCalledTimes(1);
      for (let i = 0; i < 100; i++) logSwallowed('pipeline-health', 'spx-eod-latest-date-probe', new Error('down'));
      expect(spy).toHaveBeenCalledTimes(1); // window repeats are silent
      // After the window, the next failure logs once and reports the count.
      vi.setSystemTime(new Date('2026-12-15T22:06:00Z'));
      logSwallowed('pipeline-health', 'spx-eod-latest-date-probe', new Error('down'));
      expect(spy).toHaveBeenCalledTimes(2);
      const entry = JSON.parse(spy.mock.calls[1][0] as string);
      expect(entry.suppressed).toBe(100);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the dedup map is size-bounded, not only time-bounded', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (let i = 0; i < 600; i++) logSwallowed('pipeline-health', 'probe_' + i, new Error('x'));
    // 600 distinct keys > 500 cap: oldest were evicted, memory bounded.
    expect(_dedupSizeForTests()).toBeLessThanOrEqual(500);
    expect(spy.mock.calls.length).toBe(600); // distinct sites still each log once
  });

  it('dedup is keyed per component+event, not global', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    logSwallowed('pipeline-health', 'probe_a', new Error('x'));
    logSwallowed('pipeline-health', 'probe_b', new Error('x'));
    logSwallowed('telemetry', 'probe_a', new Error('x'));
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it('dedup keys cannot collide by concatenating component and event', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    logSwallowed('pipeline-health', 'x', new Error('first'));
    logSwallowed('pipeline-healthx', '', new Error('second'));
    expect(spy).toHaveBeenCalledTimes(2);
  });
});
