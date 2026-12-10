/**
 * Admin bulk-recovery flag shared by the reopen, unpublish, restore and
 * publish routes.  `silent`, `retroactive` and `suppressDelivery` are
 * accepted as the same intent: a retroactive fix or backfill of an old
 * filing, which must neither alert subscribers nor wake any agent webhook.
 * Absent flags mean a normal live action (alerts and agent wakes unchanged).
 */
export const RETROACTIVE_FLAG_KEYS = ['silent', 'retroactive', 'suppressDelivery'] as const;

export interface RetroactiveFlag {
  retroactive: boolean;
  /** Set when a flag is present but not a boolean (a 400). */
  error: string | null;
}

export function readRetroactiveFlag(body: Record<string, unknown>): RetroactiveFlag {
  let retroactive = false;
  for (const key of RETROACTIVE_FLAG_KEYS) {
    const value = body[key];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') return { retroactive: false, error: `${key} must be a boolean when present` };
    retroactive = retroactive || value;
  }
  return { retroactive, error: null };
}

/** Audit payload fields recorded whenever the retroactive flag suppressed notifications. */
export function retroactiveAudit(retroactive: boolean): Record<string, boolean> {
  return retroactive ? { retroactive: true, silent: true, webhookSuppressed: true } : {};
}
