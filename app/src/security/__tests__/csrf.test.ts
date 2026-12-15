import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import { csrfOriginMiddleware } from '../csrf.ts';

function buildApp() {
  const app = new Hono();
  app.use('*', csrfOriginMiddleware);
  app.post('/mutate', (c) => c.json({ ok: true }));
  app.get('/read', (c) => c.json({ ok: true }));
  return app;
}

const SESSION = { cookie: 'ct_session=tok123' };

describe('csrfOriginMiddleware', () => {
  it('allows a same-origin cookie POST', async () => {
    const res = await buildApp().request('https://congress.trade/mutate', {
      method: 'POST',
      headers: { ...SESSION, origin: 'https://congress.trade', 'sec-fetch-site': 'same-origin' },
    });
    expect(res.status).toBe(200);
  });

  it('rejects a cross-site cookie POST by Sec-Fetch-Site', async () => {
    const res = await buildApp().request('https://congress.trade/mutate', {
      method: 'POST',
      headers: { ...SESSION, 'sec-fetch-site': 'cross-site' },
    });
    expect(res.status).toBe(403);
  });

  it('rejects a same-site (sibling subdomain) cookie POST', async () => {
    const res = await buildApp().request('https://congress.trade/mutate', {
      method: 'POST',
      headers: { ...SESSION, origin: 'https://evil.congress.trade', 'sec-fetch-site': 'same-site' },
    });
    expect(res.status).toBe(403);
  });

  it('rejects a cookie POST whose Origin host differs', async () => {
    const res = await buildApp().request('https://congress.trade/mutate', {
      method: 'POST',
      headers: { ...SESSION, origin: 'https://example.com' },
    });
    expect(res.status).toBe(403);
  });

  it('allows the www host against an apex Origin (apex redirect pair)', async () => {
    const res = await buildApp().request('https://www.congress.trade/mutate', {
      method: 'POST',
      headers: { ...SESSION, origin: 'https://congress.trade' },
    });
    expect(res.status).toBe(200);
  });

  it('passes requests without the session cookie (server-to-server)', async () => {
    const res = await buildApp().request('https://congress.trade/mutate', {
      method: 'POST',
      headers: { origin: 'https://example.com' },
    });
    expect(res.status).toBe(200);
  });

  it('passes bearer-authenticated requests even cross-site', async () => {
    const res = await buildApp().request('https://congress.trade/mutate', {
      method: 'POST',
      headers: { ...SESSION, authorization: 'Bearer abc', 'sec-fetch-site': 'cross-site' },
    });
    expect(res.status).toBe(200);
  });

  it('never blocks safe methods', async () => {
    const res = await buildApp().request('https://congress.trade/read', {
      headers: { ...SESSION, 'sec-fetch-site': 'cross-site' },
    });
    expect(res.status).toBe(200);
  });
});
