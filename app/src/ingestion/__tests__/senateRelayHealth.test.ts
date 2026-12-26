import { describe, expect, it, vi } from 'vitest';
import {
  isSenateRelayUnreachable,
  probeSenateRelay,
  refreshSenateRelayHealth,
  senateRelayAuthHeaders,
  senateRelayHost,
  senateRelayBaseUrl,
} from '../senateRelayHealth.ts';
import type { Env } from '../../shared/types.ts';

describe('isSenateRelayUnreachable', () => {
  it('treats Cloudflare origin-down statuses as unreachable', () => {
    expect(isSenateRelayUnreachable(new Response('', { status: 502 }))).toBe(true);
    expect(isSenateRelayUnreachable(new Response('', { status: 503 }))).toBe(true);
    expect(isSenateRelayUnreachable(new Response('', { status: 524 }))).toBe(true);
  });

  it('does not treat mirrored upstream statuses as unreachable (#1610)', () => {
    expect(isSenateRelayUnreachable(new Response('', { status: 404 }))).toBe(false);
    expect(isSenateRelayUnreachable(new Response('', { status: 403 }))).toBe(false);
    expect(isSenateRelayUnreachable(new Response('', { status: 400 }))).toBe(false);
    expect(isSenateRelayUnreachable(new Response('ok', { status: 200 }))).toBe(false);
  });

  it('does not treat 401 as unreachable (misconfigured relay secret)', () => {
    expect(isSenateRelayUnreachable(new Response('', { status: 401 }))).toBe(false);
  });
});

describe('senateRelay URL helpers', () => {
  it('strips a trailing slash and extracts the host', () => {
    expect(senateRelayBaseUrl('https://scout.jays.services/')).toBe('https://scout.jays.services');
    expect(senateRelayHost('https://scout.jays.services/')).toBe('scout.jays.services');
  });

  it('returns undefined/null when unset', () => {
    expect(senateRelayBaseUrl(undefined)).toBeUndefined();
    expect(senateRelayHost('')).toBeNull();
  });
});

describe('senateRelayAuthHeaders', () => {
  it('omits Authorization when the secret is blank', () => {
    expect(senateRelayAuthHeaders(undefined)).toEqual({});
    expect(senateRelayAuthHeaders('  ')).toEqual({});
  });

  it('sends a Bearer token when set', () => {
    expect(senateRelayAuthHeaders('abc')).toEqual({ authorization: 'Bearer abc' });
  });
});

describe('probeSenateRelay cleanup', () => {
  it('keeps the successful result when releasing the response body fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cancel = vi.fn(() => { throw new TypeError('private cleanup detail'); });
    const fetchImpl: typeof fetch = async () => new Response(new ReadableStream({ cancel }));
    try {
      const result = await probeSenateRelay(
        { SENATE_RELAY_URL: 'https://relay.example.test' } as Env,
        new Date('2026-01-01T00:00:00Z'),
        fetchImpl,
      );
      expect(result).toMatchObject({ ok: true, configured: true, mode: 'relay', status: 200 });
      expect(cancel).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledOnce();
      const line = warn.mock.calls[0][0] as string;
      expect(JSON.parse(line)).toMatchObject({
        level: 'warn', component: 'senate-relay-health', event: 'probe-body-cancel', errorKind: 'TypeError',
      });
      expect(line).not.toContain('private cleanup detail');
      expect(line).not.toContain('relay.example.test');
    } finally {
      warn.mockRestore();
    }
  });
});

describe('refreshSenateRelayHealth', () => {
  it('does not poll or write telemetry state for the retired Mac relay', async () => {
    const fetchMock = vi.fn();
    const put = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    try {
      await refreshSenateRelayHealth({
        SENATE_RELAY_URL: 'https://scout.jays.services/',
        CONFIG_KV: { put },
      } as unknown as Env);
      await refreshSenateRelayHealth({
        SENATE_RELAY_URL: 'https://scout.jays.services:8443/',
        CONFIG_KV: { put },
      } as unknown as Env);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(put).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('still polls a different configured relay', async () => {
    const fetchMock = vi.fn(async () => new Response('ok'));
    const put = vi.fn(async () => {});
    vi.stubGlobal('fetch', fetchMock);
    try {
      await refreshSenateRelayHealth({
        SENATE_RELAY_URL: 'https://relay.example.test',
        CONFIG_KV: { put },
      } as unknown as Env);
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(put).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
