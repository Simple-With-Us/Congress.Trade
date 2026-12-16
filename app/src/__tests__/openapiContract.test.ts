/**
 * src/__tests__/openapiContract.test.ts
 *
 * CT-1622: openapi.yaml drifted so far from the served contract that it would
 * not validate a single live /api/client/v1 response (entitlement documented
 * as a string enum, POST /commands documenting a 201 the code never returns,
 * command enums missing three types, ClientTrade/TradeSummary/MemberProfile
 * shapes from another era, and a dozen live paths undocumented).
 *
 * These tests pin the fixed items to the CODE they describe, so the next
 * drift fails CI instead of reaching a consumer:
 *   - every newly documented path is a real mounted route (route inventory,
 *     not a string grep);
 *   - the command enums in the spec equal the commandType() accept-list;
 *   - the Entitlement schema carries every field of the Entitlement
 *     interface it documents.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildProductionApp } from '../apiRouters.ts';

const SPEC = readFileSync(new URL('../../docs/openapi.yaml', import.meta.url), 'utf8');
const MOBILE_DOC = readFileSync(new URL('../../docs/client-mobile-api.md', import.meta.url), 'utf8');
const COMMANDS_SRC = readFileSync(new URL('../client/commands.ts', import.meta.url), 'utf8');
const TYPES_SRC = readFileSync(new URL('../shared/types.ts', import.meta.url), 'utf8');

/** The spec's text for one component schema, up to the next schema key. */
function schemaBlock(name: string): string {
  const start = SPEC.indexOf(`    ${name}:`);
  expect(start, `components.schemas.${name} exists`).toBeGreaterThan(-1);
  const rest = SPEC.slice(start + 1);
  const next = rest.search(/\n    [A-Z][A-Za-z]*:/);
  return next === -1 ? SPEC.slice(start) : SPEC.slice(start, start + 1 + next);
}

/** The spec's text for one path entry, up to the next path key. */
function pathBlock(path: string): string {
  const start = SPEC.indexOf(`  ${path}:`);
  expect(start, `paths.${path} exists`).toBeGreaterThan(-1);
  const rest = SPEC.slice(start + 1);
  const next = rest.search(/\n  \//);
  return next === -1 ? SPEC.slice(start) : SPEC.slice(start, start + 1 + next);
}

describe('CT-1622 documented paths are real routes', () => {
  const app = buildProductionApp();
  const live = new Set(app.routes.map((r) => `${r.method} ${r.path}`));
  const DOCUMENTED = [
    'GET /api/assets',
    'GET /api/feed.xml',
    'GET /api/photos/member',
    'POST /api/webhooks/apple',
    'POST /auth/apple',
    'GET /auth/apple/start',
    'GET /auth/apple/status',
    'GET /auth/apple/callback',
    'POST /auth/apple/callback',
    'GET /billing/status',
    'POST /billing/checkout',
    'POST /billing/apple/confirm',
    'POST /billing/portal',
    'POST /billing/webhook',
    'POST /api/client/v1/entitlements/apple/redeem',
  ];
  for (const route of DOCUMENTED) {
    it(`${route} is mounted`, () => {
      expect(live.has(route), `${route} missing from the production app`).toBe(true);
    });
  }
});

describe('CT-1622 command enums match commandType()', () => {
  it('spec enum equals the accept-list in client/commands.ts', () => {
    // Only the accept-list inside commandType() — the executor's own
    // `type === '...'` branches further down must not leak in.
    const fnStart = COMMANDS_SRC.indexOf('const type = String(value');
    const fnEnd = COMMANDS_SRC.indexOf('unsupported command type');
    const acceptList = COMMANDS_SRC.slice(fnStart, fnEnd);
    const accepted = [...acceptList.matchAll(/type === '([a-z_]+)'/g)].map((m) => m[1]).sort();
    expect(accepted.length).toBeGreaterThan(0);
    const specEnum = schemaBlock('ClientCommand').match(/enum: \[([a-z_,\s]+)\]/);
    expect(specEnum, 'ClientCommand.type enum').not.toBeNull();
    const documented = specEnum![1].split(',').map((v) => v.trim()).sort();
    expect(documented).toEqual(accepted);
  });
});

describe('CT-1622 Entitlement is the object the code returns', () => {
  it('no surface still documents entitlement as a string enum', () => {
    expect(SPEC).not.toContain('enum: [free, premium]');
  });
  it('Entitlement schema carries every field of the Entitlement interface', () => {
    const ifaceStart = TYPES_SRC.indexOf('export interface Entitlement');
    const iface = TYPES_SRC.slice(ifaceStart, TYPES_SRC.indexOf('\n}', ifaceStart));
    const fields = [...iface.matchAll(/^ {2}(\w+)\??:/gm)].map((m) => m[1]);
    expect(fields).toContain('premium');
    const block = schemaBlock('Entitlement');
    for (const f of fields) {
      expect(block, `Entitlement.${f} documented`).toContain(`${f}:`);
    }
  });
});

describe('CT-1622 POST /commands documents 200/202, never 201', () => {
  it('has a 202 and no 201', () => {
    const block = pathBlock('/api/client/v1/commands');
    expect(block).toContain('"202"');
    expect(block).not.toContain('"201"');
  });
});

describe('CT-1622 Client DTO schemas match the emitted shapes', () => {
  it('ClientTrade carries filing{...} and estValue/isOption, not filedAt', () => {
    const block = schemaBlock('ClientTrade');
    expect(block).toContain('filing:');
    for (const f of ['filedDate', 'firstSeenAt', 'sourceUrl', 'estValue', 'isOption']) {
      expect(block, `ClientTrade ${f}`).toContain(`${f}:`);
    }
    expect(block).not.toContain('filedAt');
    // Feed rows embed the smaller member projection, not the detail profile.
    expect(block).toContain('ClientTradeMember');
  });
  it('TradeSummary uses totalTrades and the live baseSummary fields', () => {
    const block = schemaBlock('TradeSummary');
    expect(block).toContain('totalTrades:');
    expect(block).not.toContain('tradeCount');
    for (const f of ['estimatedVolumeUsd', 'firstTrade', 'lastTrade']) {
      expect(block, `TradeSummary ${f}`).toContain(`${f}:`);
    }
  });
  it('MemberProfile carries committees and title', () => {
    const block = schemaBlock('MemberProfile');
    expect(block).toContain('committees:');
    expect(block).toContain('title:');
  });
  it('PublicSubscription scopes clientId to the delivery surface', () => {
    const block = schemaBlock('PublicSubscription');
    expect(block).toContain('clientId');
    expect(block).toContain('/api/subscriptions surface only');
  });
});

describe('CT-1622 feed and detail params match filtersFromQuery', () => {
  it('client feed documents the full filter set', () => {
    const block = pathBlock('/api/client/v1/feed');
    for (const p of ['memberName', 'party', 'assetClass', 'minAmount', 'maxAmount', 'feedSort', 'offset', 'stockAct', 'owner', 'source']) {
      expect(block, `feed param ${p}`).toContain(p);
    }
  });
  it('ticker detail documents include/window/granularity', () => {
    const block = pathBlock('/api/client/v1/ticker/{ticker}');
    for (const p of ['include', 'window', 'granularity']) {
      expect(block, `ticker param ${p}`).toContain(p);
    }
  });
  it('member detail documents sort', () => {
    expect(pathBlock('/api/client/v1/member/{memberIdOrName}')).toContain('feedSort');
  });
});

describe('CT-1622 mobile doc key paths', () => {
  it('client-mobile-api.md places title on the member object, not member.profile', () => {
    expect(MOBILE_DOC).not.toContain('`title` field is on the `member.profile` object');
  });
});
