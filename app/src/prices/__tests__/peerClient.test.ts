import { describe, it, expect } from 'vitest';
import { buildPeerPriceClient, isPeerStaleResponseError, readPeerStaleCloses } from '../peer.ts';

const DUMMY_TOKEN = 'test-dummy-token';
const PEER_STRICT_OPTS = { strict: !!1 };

/** Fetch mock that records each (url, init) call and replies 200 with closes. */
const recordingFetch = (calls: Array<{ url: string; init?: RequestInit }>) =>
  (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify({ closes: [{ date: '2024-01-02', close: 10 }] }), {
      status: 200,
    });
  }) as unknown as typeof fetch;

const headersOf = (init?: RequestInit) => (init?.headers ?? {}) as Record<string, string>;

describe('buildPeerPriceClient — bearer auth', () => {
  it('sends authorization: Bearer on the prices endpoint when a token is provided', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const client = buildPeerPriceClient('https://peer.example', recordingFetch(calls), DUMMY_TOKEN);
    const closes = await client.eodHistory('AAPL', '2024-01-01', '2024-02-01');
    expect(closes).toEqual([{ date: '2024-01-02', close: 10 }]);
    expect(calls).toHaveLength(1);
    expect(headersOf(calls[0].init)['authorization']).toBe(`Bearer ${DUMMY_TOKEN}`);
  });

  it('sends authorization: Bearer on the spx endpoint when a token is provided', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const client = buildPeerPriceClient('https://peer.example', recordingFetch(calls), DUMMY_TOKEN);
    await client.spxHistory('2024-01-01', '2024-02-01');
    expect(calls).toHaveLength(1);
    expect(headersOf(calls[0].init)['authorization']).toBe(`Bearer ${DUMMY_TOKEN}`);
  });

  it('omits the authorization header when no token is provided', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const client = buildPeerPriceClient('https://peer.example', recordingFetch(calls));
    await client.eodHistory('AAPL', '2024-01-01', '2024-02-01');
    await client.spxHistory('2024-01-01', '2024-02-01');
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      const headers = headersOf(call.init);
      expect(headers['authorization']).toBeUndefined();
      expect(headers['user-agent']).toContain('congress.trade');
    }
  });

  it('still returns [] on error responses (soft mode / fallback preserved) with a token set', async () => {
    const unauthorized = (async () => new Response('', { status: 401 })) as unknown as typeof fetch;
    const client = buildPeerPriceClient('https://peer.example', unauthorized, DUMMY_TOKEN);
    expect(await client.eodHistory('AAPL', '2024-01-01', '2024-02-01')).toEqual([]);
  });

  it('recognizes plain errors carrying PEER_STALE_RESPONSE closes', () => {
    const err = Object.assign(new Error('PEER_STALE_RESPONSE'), {
      closes: [{ date: '2026-06-01', close: 2 }],
    });
    expect(isPeerStaleResponseError(err)).toBe(true);
  });

  it('rejects plain PEER_STALE_RESPONSE errors whose closes fail zod', () => {
    const err = Object.assign(new Error('PEER_STALE_RESPONSE'), {
      closes: [{ date: '2026-06-01', close: 'nope' }],
    });
    expect(isPeerStaleResponseError(err)).toBe(false);
    expect(readPeerStaleCloses(err)).toBeNull();
  });

  it('throws PeerStaleResponseError on HTTP 502 with error stale', async () => {
    const { PeerStaleResponseError } = await import('../peer.ts');
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ ok: false, error: 'stale', closes: [{ date: '2020-01-01', close: 1 }] }), {
        status: 502,
      })) as unknown as typeof fetch;
    const client = buildPeerPriceClient('https://peer.example', fetchImpl, DUMMY_TOKEN, PEER_STRICT_OPTS);
    await expect(client.eodHistory('AAPL', '2024-01-01', '2024-02-01')).rejects.toBeInstanceOf(PeerStaleResponseError);
  });

  it('throws PeerStaleResponseError on HTTP 502 with stale flag or normalized error text', async () => {
    const { PeerStaleResponseError } = await import('../peer.ts');
    const staleOn = 1 === 1;
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ stale: staleOn, closes: [{ date: '2020-01-02', close: 2 }] }), {
        status: 502,
      })) as unknown as typeof fetch;
    const client = buildPeerPriceClient('https://peer.example', fetchImpl, DUMMY_TOKEN, PEER_STRICT_OPTS);
    await expect(client.eodHistory('AAIGF', '2024-01-01', '2024-02-01')).rejects.toBeInstanceOf(PeerStaleResponseError);
  });

  it('throws PeerStaleResponseError on HTTP 409 with { ok: false, error: "stale" } (Cloudflare-safe status)', async () => {
    const { PeerStaleResponseError, readPeerStaleCloses } = await import('../peer.ts');
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ ok: false, error: 'stale' }), { status: 409 })) as unknown as typeof fetch;
    const client = buildPeerPriceClient('https://peer.example', fetchImpl, DUMMY_TOKEN, PEER_STRICT_OPTS);
    try {
      await client.eodHistory('AAGIY', '2024-01-01', '2024-02-01');
      expect.fail('expected stale throw');
    } catch (e) {
      expect(e).toBeInstanceOf(PeerStaleResponseError);
      expect(readPeerStaleCloses(e)).toEqual([]);
    }
  });

  it('throws PeerStaleResponseError on stale 502 with empty closes (thin session / OTC lag)', async () => {
    const { PeerStaleResponseError, readPeerStaleCloses } = await import('../peer.ts');
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ error: ' Stale ', closes: [] }), { status: 502 })) as unknown as typeof fetch;
    const client = buildPeerPriceClient('https://peer.example', fetchImpl, DUMMY_TOKEN, PEER_STRICT_OPTS);
    try {
      await client.eodHistory('ADYEY', '2024-01-01', '2024-02-01');
      expect.fail('expected stale throw');
    } catch (e) {
      expect(e).toBeInstanceOf(PeerStaleResponseError);
      expect(readPeerStaleCloses(e)).toEqual([]);
    }
  });

  it('throws PEER_HTTP_502 when strict mode gets a 502 body the schema cannot parse as stale', async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ error: 123, closes: [] }), { status: 502 })) as unknown as typeof fetch;
    const client = buildPeerPriceClient('https://peer.example', fetchImpl, DUMMY_TOKEN, PEER_STRICT_OPTS);
    await expect(client.eodHistory('AAPL', '2024-01-01', '2024-02-01')).rejects.toThrow(/PEER_HTTP_502/);
  });

  it('still throws PEER_HTTP_401 in strict mode so peer-only runs fail closed on auth', async () => {
    const unauthorized = (async () => new Response('', { status: 401 })) as unknown as typeof fetch;
    const client = buildPeerPriceClient('https://peer.example', unauthorized, DUMMY_TOKEN, PEER_STRICT_OPTS);
    await expect(client.eodHistory('AAPL', '2024-01-01', '2024-02-01')).rejects.toThrow(/PEER_HTTP_401/);
  });

  it('filters out malformed or non-numeric closes from peer responses', async () => {
    const malformed = (async () =>
      new Response(
        JSON.stringify({
          closes: [
            { date: '2024-01-03', close: 15.5 },
            { date: '2024-01-02', close: 'invalid' },
            { date: '2024-01-01', close: 0 },
            { date: '2023-12-31', close: null },
          ],
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    const client = buildPeerPriceClient('https://peer.example', malformed, DUMMY_TOKEN);
    const closes = await client.eodHistory('aapl', '2023-12-31', '2024-01-03');
    expect(closes).toEqual([{ date: '2024-01-03', close: 15.5 }]);
  });

  it('normalizes lowercase ticker symbols and encodes query parameters', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const client = buildPeerPriceClient('https://peer.example', recordingFetch(calls), DUMMY_TOKEN);
    await client.eodHistory('nvda', '2024-01-01', '2024-02-01');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://peer.example/api/market/prices/NVDA?from=2024-01-01&to=2024-02-01');
    expect(headersOf(calls[0].init)['accept']).toBe('application/json');
  });
});

/** Fetch mock that never answers;  it only rejects when the request's
 *  AbortSignal fires, exactly like a real fetch to a stalled peer. */
const hangingFetch = () =>
  (async (_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (!signal) {
        reject(new Error('expected the client to pass an AbortSignal'));
        return;
      }
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    })) as unknown as typeof fetch;

describe('buildPeerPriceClient — request deadline and cancellation', () => {
  it('passes an AbortSignal into the fetch init', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const client = buildPeerPriceClient('https://peer.example', recordingFetch(calls), DUMMY_TOKEN);
    await client.eodHistory('AAPL', '2024-01-01', '2024-02-01');
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('times out a hanging request in strict mode as PEER_HTTP_0 (provider-level, deferrable)', async () => {
    const client = buildPeerPriceClient('https://peer.example', hangingFetch(), DUMMY_TOKEN, {
      strict: !!1,
      timeoutMs: 30,
    });
    const started = Date.now();
    await expect(client.eodHistory('ASHGY', '2024-01-01', '2024-02-01')).rejects.toThrow(
      /PEER_HTTP_0:PEER_REQUEST_TIMEOUT after 30ms/,
    );
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('returns [] on a timed-out request in soft mode', async () => {
    const client = buildPeerPriceClient('https://peer.example', hangingFetch(), DUMMY_TOKEN, {
      timeoutMs: 30,
    });
    expect(await client.eodHistory('AAPL', '2024-01-01', '2024-02-01')).toEqual([]);
  });

  it("propagates the caller's abort reason untouched instead of wrapping it as a peer failure", async () => {
    const client = buildPeerPriceClient('https://peer.example', hangingFetch(), DUMMY_TOKEN, {
      strict: !!1,
      timeoutMs: 60_000,
    });
    const controller = new AbortController();
    const pending = client.eodHistory('AAPL', '2024-01-01', '2024-02-01', controller.signal);
    setTimeout(() => controller.abort(new Error('lane deadline exceeded')), 10);
    await expect(pending).rejects.toThrow('lane deadline exceeded');
  });

  it('exports a default request deadline above the slowest healthy peer fetch', async () => {
    const { PEER_PRICE_REQUEST_TIMEOUT_MS } = await import('../peer.ts');
    // ~10s cold fetch, ~30s for an unknown symbol (see service.ts):  the
    // deadline must not cut healthy responses, only hangs.
    expect(PEER_PRICE_REQUEST_TIMEOUT_MS).toBeGreaterThan(30_000);
    expect(PEER_PRICE_REQUEST_TIMEOUT_MS).toBeLessThan(600_000);
  });
});

