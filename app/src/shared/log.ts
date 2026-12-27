/**
 * src/shared/log.ts
 *
 * CT-1625: structured JSONL logging. With Sentry disabled, console output is
 * the only production signal, and until now it was either a raw console.* call
 * with no request id/component, or worse, silence — dozens of `catch {}`
 * blocks swallowed failures whole, so degraded tiles and stale lists had no
 * trace at all.
 *
 * Safety contract (deliberately strict — console is shared infrastructure):
 *   - one JSON object per line with ts, level, component, event;
 *   - component and event are FIXED caller-side labels, never built from
 *     data;
 *   - error text is NEVER logged: messages can carry URLs, tokens, request
 *     data, or SQL. The error's class is mapped onto a closed enum of error
 *     kinds — even an identifier-shaped forged name reduces to 'Error';
 *   - extra fields are limited to an explicit allowlist of operation-
 *     metadata keys. Numeric/boolean only, apart from the enum-constrained
 *     errorKind; requestId is not allowlisted in this batch (no call site
 *     passes an independently generated, proven-safe identifier);
 *   - logSwallowed() repeats (a failing probe hit on every dashboard load)
 *     are deduplicated: first occurrence logs, repeats within the window are
 *     counted and summarised once, so logs cannot flood. Logging-only; the
 *     swallowing behavior is unchanged.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/** Allowlisted operation-metadata keys. Anything else is dropped. The only
 *  string field is errorKind, and its value comes from the closed
 *  ERROR_KINDS enum below — never from caller or error content. Numeric and
 *  boolean operation metadata cannot carry secrets. `requestId` is
 *  deliberately NOT allowlisted: no current call site passes an
 *  independently generated, proven-safe identifier, and a caller-controlled
 *  id could be anything. Add a string key back only with an enumerated
 *  vocabulary. */
const SAFE_FIELD_KEYS: ReadonlySet<string> = new Set([
  'errorKind',
  'attempt',
  'count',
  'pending',
  'total',
  'durationMs',
  'suppressed',
]);

/** Keys allowed to carry a string value (errorKind only; enum-constrained). */
const STRING_FIELD_KEYS: ReadonlySet<string> = new Set(['errorKind']);

/** Closed enum of internally classified error kinds. An error whose class
 *  name is anything else — including a valid-identifier forged name like a
 *  token shape — is reported as plain 'Error'. */
const ERROR_KINDS: ReadonlySet<string> = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'EvalError',
  'URIError',
  'AggregateError',
  'AbortError',
  'TimeoutError',
]);

/** Fixed component/event labels for structured logging. Dynamic caller input
 *  reduces to unknown/unknown instead of reaching a log line. */
const FIXED_EVENTS: Readonly<Record<string, ReadonlySet<string>>> = {
  'pipeline-health': new Set([
    'config-expected-latency-providers-probe',
    'delivery-quarantine-count-probe',
    'dishonest-resolution-count-probe',
    'extraction-error-sample-probe',
    'fmp-latency-429-count-from-kv',
    'ingestion-outbox-failed-probe',
    'ingestion-outbox-identity-build',
    'ingestion-outbox-parked-retryable-breakdown',
    'ingestion-outbox-pending-probe',
    'last-extraction-success-probe',
    'latency-provider-assembly',
    'latest-transaction-probe',
    'local-worker-activity-probe',
    'oge-last-poll-probe',
    'oge-watch-enabled-probe',
    'orphaned-needs-review-count-probe',
    'poll-source-last-success-assembly',
    'price-eod-latest-date-probe',
    'provider-freshness-assembly',
    'rejected-credential-latency-providers-probe',
    'review-queue-totals-probe',
    'spx-eod-latest-date-probe',
    'stranded-filings-probe',
    'unreadable-executive-block',
    'unreadable-executive-doc-ids-query',
  ]),
  telemetry: new Set([
    'usage-telemetry-drain-complete-marker-write',
    'usage-telemetry-fallback-count',
    'usage-telemetry-outbox-count-marker-write',
    'usage-telemetry-r2-expiry-sweep',
    'usage-telemetry-r2-listing',
  ]),
  'admin': new Set([
    'migration-statement-run',
  ]),
  'auth': new Set([
    'referer-origin-parse',
    'referer-origin-parse-2',
    'referer-origin-parse-3',
  ]),
  'autonomy-sweeps': new Set([
    'auto-recover-attempt-count-probe',
    'auto-recover-attempt-marker-read',
    'auto-recover-attempt-marker-read-2',
    'auto-recover-attempt-marker-write',
    'auto-recover-episode-read',
    'auto-recover-marker-clear',
    'liveness-alarm-episode-read',
  ]),
  'delivery': new Set([
    'push-receipt-reader-cancel',
    'sse-lease-release',
    'sse-lease-sweep',
    'sse-writer-abort',
    'subscriber-response-body-release',
    'target-parked-overflow-notify',
    'webhook-terminal-notify',
  ]),
  extraction: new Set([
    'budget-alert-send',
    'provider-substitution-audit',
    'terminal-review-update',
  ]),
  'filing-fetcher': new Set([
    'agreement-wall-retry-body-cancel',
    'error-response-body-cancel',
    'head-error-body-cancel',
    'oversize-body-cancel',
    'reader-cancel-oversize',
    'relay-unreachable-body-cancel',
    'senate-session-kv-delete',
  ]),
  'latency-snapshots': new Set([
    'inline-ct-publish-insert',
    'missing-snapshot-insert',
  ]),
  'senate-browser-fetch': new Set([
    'abortable-onabort-work',
    'abortable-pre-aborted-work',
    'agreement-title-wait',
    'browser-close',
    'warmup-failure-browser-close',
  ]),
  'senate-paper-media': new Set([
    'media-batch',
    'media-download-attempt',
    'media-download-attempt-2',
  ]),
  'senate-relay-health': new Set([
    'probe-body-cancel',
  ]),
  'senate-source': new Set([
    'agreement-redirect-body-cancel',
    'reader-cancel-truncated',
    'session-kv-delete',
  ]),
  'settings': new Set([
    'logo-display-read',
    'logo-display-write',
    'refresh-timer-unref',
  ]),
  'trade-latency': new Set([
    'duplicate-observation-delete',
  ]),
  'worker-boot': new Set([
    'boot-listener-start',
    'env-file-parse',
    'sentry-flush-on-error',
    'uncaughtexception-capture',
    'unhandledrejection-capture',
  ]),
};

/** Plain identifier/slug charset — no URLs, no whitespace, no free text. */
const SAFE_VALUE = /^[A-Za-z0-9._-]{1,60}$/;

const MAX_FIELDS_VALUE_LEN = 60;

export type LogFields = Record<string, string | number | boolean | null | undefined>;

function fixedLabels(component: string, event: string): { component: string; event: string } {
  const events = FIXED_EVENTS[component];
  if (!events) return { component: 'unknown', event: 'unknown' };
  return { component, event: events.has(event) ? event : 'unknown' };
}

function scrub(fields: LogFields | undefined): LogFields {
  const out: LogFields = {};
  if (!fields) return out;
  for (const [key, value] of Object.entries(fields)) {
    if (!SAFE_FIELD_KEYS.has(key)) continue;
    if (value == null) continue;
    if (typeof value === 'boolean') out[key] = value;
    else if (typeof value === 'number') out[key] = Number.isFinite(value) ? value : undefined;
    else {
      if (!STRING_FIELD_KEYS.has(key)) continue;
      const s = String(value);
      if (s.length <= MAX_FIELDS_VALUE_LEN && SAFE_VALUE.test(s) && ERROR_KINDS.has(s)) out[key] = s;
      // Anything else (URLs, free text, whitespace) never reaches a log line.
    }
  }
  return out;
}

/** The only error detail ever logged: its class mapped onto ERROR_KINDS. */
export function errorKindOf(err: unknown): string {
  try {
    // Read once: Error subclasses can expose a getter rather than a string field.
    const name = err instanceof Error ? err.name : undefined;
    return typeof name === 'string' && ERROR_KINDS.has(name) ? name : 'Error';
  } catch {
    // An unreadable error kind cannot turn logging into a second failure.
    return 'Error';
  }
}

function emit(level: LogLevel, component: string, event: string, fields?: LogFields): void {
  const labels = fixedLabels(component, event);
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    component: labels.component,
    event: labels.event,
    ...scrub(fields),
  });
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else if (level === 'debug') console.debug(line);
  else console.log(line);
}

/** One structured JSONL line at the given level. */
export function logEvent(level: LogLevel, component: string, event: string, fields?: LogFields): void {
  emit(level, component, event, fields);
}

/** Bounded dedup for recurring failures: per (component,event) key, the
 *  first failure logs immediately; repeats inside the window only increment
 *  a counter, and the first failure AFTER the window reports how many were
 *  suppressed. Per-isolate memory, ~1 entry per distinct failure site. */
const SWALLOW_DEDUP_WINDOW_MS = 5 * 60 * 1000;
/** Size-bounded as well as time-bounded: past the cap the oldest tracked key
 *  is evicted before a new one is recorded, so a pathological set of distinct
 *  failing operations cannot grow memory without limit. */
const SWALLOW_DEDUP_MAX_KEYS = 500;
const swallowSeen = new Map<string, { at: number; suppressed: number }>();

/**
 * The explicit `catch {}` replacement for best-effort operations whose
 * failure must not change behavior (telemetry, health probes, cache
 * best-effort writes): warn with the fixed operation label and the error's
 * class name, deduplicated, then swallow exactly as before.
 */
export function logSwallowed(component: string, operation: string, err: unknown, fields?: LogFields): void {
  const key = JSON.stringify([component, operation]);
  const now = Date.now();
  const seen = swallowSeen.get(key);
  const errorKind = errorKindOf(err);
  if (seen && now - seen.at < SWALLOW_DEDUP_WINDOW_MS) {
    seen.suppressed += 1;
    return;
  }
  const suppressed = seen ? seen.suppressed : 0;
  if (!seen && swallowSeen.size >= SWALLOW_DEDUP_MAX_KEYS) {
    const oldest = swallowSeen.keys().next();
    if (!oldest.done) swallowSeen.delete(oldest.value);
  }
  swallowSeen.set(key, { at: now, suppressed: 0 });
  emit('warn', component, operation, { ...fields, errorKind, ...(suppressed > 0 ? { suppressed } : {}) } as LogFields);
}

/** Test hook: reset dedup state. */
export function _resetSwallowDedupForTests(): void {
  swallowSeen.clear();
}

/** Test hook: tracked dedup keys (bounded at SWALLOW_DEDUP_MAX_KEYS). */
export function _dedupSizeForTests(): number {
  return swallowSeen.size;
}
