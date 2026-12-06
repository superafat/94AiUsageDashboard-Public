import fs from 'node:fs';
import { projectQuotaObservations, providerFamilyOf } from '@94ai/core';
import { describe, expect, it } from 'vitest';
import { normalizeOpenUsageLimits } from './normalize';

function fixture(name: string): unknown {
  return JSON.parse(fs.readFileSync(new URL(`../test/fixtures/${name}.json`, import.meta.url), 'utf8'));
}

const ctx = { userId: 'user-1', deviceId: 'device-1', syncedAt: '2026-09-05T10:00:15.000Z' };

describe('normalizeOpenUsageLimits', () => {
  it('maps Codex resources by stable resource key', () => {
    const [snapshot] = normalizeOpenUsageLimits(fixture('normal'), ctx);
    expect(snapshot?.providerId).toBe('codex');
    expect(snapshot?.resources.session).toMatchObject({ kind: 'consumption', remaining: 51 });
    expect(snapshot?.resources.weekly).toMatchObject({ kind: 'consumption', remaining: 48 });
    expect(snapshot?.resources.rateLimitResets).toMatchObject({ kind: 'balance', available: 3 });
    expect(snapshot?.resources.rateLimitResets && 'expiries' in snapshot.resources.rateLimitResets ? snapshot.resources.rateLimitResets.expiries : undefined).toHaveLength(3);
  });

  it('does not invent a missing session resource', () => {
    const [snapshot] = normalizeOpenUsageLimits(fixture('missing-session'), ctx);
    expect(snapshot?.resources.session).toBeUndefined();
    expect(snapshot?.resources.weekly).toBeDefined();
  });

  it('preserves stale state and non-sensitive provider error', () => {
    const [snapshot] = normalizeOpenUsageLimits(fixture('stale'), ctx);
    expect(snapshot?.stale).toBe(true);
    expect(snapshot?.errorSummary).toBe('refresh failed');
  });

  it('preserves unknown scalar resources without provider-only fields', () => {
    const [snapshot] = normalizeOpenUsageLimits(fixture('unknown-resource'), ctx);
    expect(snapshot?.resources.futureQuota).toEqual({ kind: 'balance', unit: 'count', available: 7 });
  });

  it('preserves the four first-class Antigravity quota resources', () => {
    const [snapshot] = normalizeOpenUsageLimits(fixture('antigravity'), ctx);
    expect(snapshot?.providerId).toBe('antigravity');
    expect(snapshot?.plan).toBe('Ultra');
    expect(snapshot?.resources.geminiSession).toMatchObject({ kind: 'consumption', remaining: 96 });
    expect(snapshot?.resources.geminiWeekly).toMatchObject({ kind: 'consumption', remaining: 77 });
    expect(snapshot?.resources.nonGeminiSession).toMatchObject({ kind: 'consumption', remaining: 90 });
    expect(snapshot?.resources.nonGeminiWeekly).toMatchObject({ kind: 'consumption', remaining: 22 });
  });

  it('preserves account-scoped Claude Code quotas and balances', () => {
    const [snapshot] = normalizeOpenUsageLimits(fixture('claude'), ctx);
    expect(snapshot?.providerId).toBe('claude@personal');
    expect(snapshot?.plan).toBe('Max');
    expect(snapshot?.resources.session).toMatchObject({ kind: 'consumption', remaining: 63 });
    expect(snapshot?.resources.weekly).toMatchObject({ kind: 'consumption', remaining: 42 });
    expect(snapshot?.resources.fable).toMatchObject({ kind: 'consumption', remaining: 80 });
    expect(snapshot?.resources.sonnet).toMatchObject({ kind: 'consumption', remaining: 85 });
    expect(snapshot?.resources.extraUsage).toEqual({ kind: 'balance', unit: 'usd', available: 31.84 });
  });

  it('rejects malformed envelopes', () => {
    expect(() => normalizeOpenUsageLimits(fixture('malformed'), ctx)).toThrow(/openusage/i);
  });
  it('isolates malformed providers instead of dropping healthy providers', () => {
    const normal = fixture('normal') as { providers: Record<string, Record<string, unknown>> };
    const broken = { ...normal.providers.codex, fetchedAt: 'invalid-date' };
    const result = normalizeOpenUsageLimits({ schema: 'openusage.limits.v1', providers: { broken, ...normal.providers } }, ctx);
    expect(result.map((item) => item.providerId)).toEqual(['codex']);
  });

  it('omits an invalid future resource while retaining healthy quota fields', () => {
    const normal = fixture('normal') as { providers: Record<string, { resources: Record<string, unknown> }> };
    normal.providers.codex!.resources.futureBadQuota = { kind: 'consumption', unit: 'percent', remaining: 150 };
    const [result] = normalizeOpenUsageLimits(normal, ctx);
    expect(result?.resources.futureBadQuota).toBeUndefined();
    expect(result?.resources.weekly).toMatchObject({ remaining: 48 });
  });

  it('normalizes upstream errors to bounded allowlisted diagnostic labels without leaking paths or tokens', () => {
    const normal = fixture('normal') as { providers: Record<string, unknown> };
    const envelope = {
      schema: 'openusage.limits.v1',
      providers: normal.providers,
      errors: [
        { providerId: 'codex', message: `Failed to authenticate: Bearer ${['ghp', '1234567890abcdef12345678901234567890'].join('_')} at ${['', 'Users', 'synthetic-user', '.tokens.json'].join('/')}` },
        { providerId: 'other', message: 'Rate limit exceeded: 429 Too Many Requests' },
      ],
    };
    const [result] = normalizeOpenUsageLimits(envelope, ctx);
    expect(result?.errorSummary).toBe('not logged in');
    expect(result?.errorSummary).not.toMatch(/Bearer|ghp_|\/Users/);
  });

  it('marks snapshot stale when expiresAt is expired relative to syncedAt', () => {
    const normal = fixture('normal') as { providers: Record<string, { fetchedAt: string; expiresAt: string; stale?: boolean }> };
    const expiredProvider = {
      ...normal.providers.codex!,
      fetchedAt: '2026-09-05T09:50:00.000Z',
      expiresAt: '2026-09-05T09:55:00.000Z', // Before ctx.syncedAt (10:00:15)
      stale: false, // Upstream claims false, but expiresAt is in past!
    };
    const [result] = normalizeOpenUsageLimits({
      schema: 'openusage.limits.v1',
      providers: { codex: expiredProvider },
    }, ctx);
    expect(result?.stale).toBe(true);
  });

  it('does not treat passed resetsAt as replenishment', () => {
    const normal = fixture('normal') as { providers: Record<string, { resources: Record<string, unknown> }> };
    normal.providers.codex!.resources.session = {
      kind: 'consumption',
      unit: 'percent',
      remaining: 0,
      resetsAt: '2026-09-05T09:00:00.000Z', // In the past
    };
    const [result] = normalizeOpenUsageLimits(normal, ctx);
    expect(result?.resources.session && 'remaining' in result.resources.session ? result.resources.session.remaining : undefined).toBe(0);
  });
});

describe('OpenUsage v2 account isolation', () => {
  const account = {
    displayName: 'Private Account',
    fetchedAt: '2026-09-05T10:00:00.000Z',
    expiresAt: '2026-09-05T10:10:00.000Z',
    resources: { session: { kind: 'consumption', unit: 'percent', remaining: 58 } },
  };
  const envelope = {
    schema: 'openusage.limits.v2',
    providers: { 'codex@1a2b3c4d': account, 'codex@1a2b3c4e': account, 'claude@23456789': { ...account, fetchedAt: 'invalid' } },
  };

  it('keeps every valid account separate and omits the source account identifier and label', () => {
    const items = normalizeOpenUsageLimits(envelope, ctx);
    expect(items).toHaveLength(2);
    expect(items[0]?.providerId).toMatch(/^codex\.ou2\.[a-f0-9]{32}$/);
    expect(items[0]?.providerId).not.toBe(items[1]?.providerId);
    expect(normalizeOpenUsageLimits(envelope, ctx)).toEqual(items);
    expect(normalizeOpenUsageLimits(envelope, { ...ctx, deviceId: 'device-2' })[0]?.providerId).not.toBe(items[0]?.providerId);
    expect(normalizeOpenUsageLimits(envelope, { ...ctx, userId: 'user-2' })[0]?.providerId).not.toBe(items[0]?.providerId);
    expect(JSON.stringify(items)).not.toMatch(/1a2b3c4[de]|Private Account/);
    expect(items[0]?.resources.session).toEqual({ kind: 'consumption', unit: 'percent', remaining: 58 });
  });

  it('rejects malformed staleness and contradictory resources without dropping other accounts', () => {
    const items = normalizeOpenUsageLimits({
      schema: 'openusage.limits.v2',
      providers: {
        'codex@1a2b3c4d': { ...account, stale: 'true' },
        'codex@1a2b3c4e': {
          ...account,
          resources: {
            ...account.resources,
            weekly: { kind: 'consumption', unit: 'percent', used: 60, remaining: 60, limit: 100 },
          },
        },
      },
    }, ctx);
    expect(items).toHaveLength(1);
    expect(items[0]?.resources).toEqual({ session: account.resources.session });
  });

  it('exports separate scoped observations with unknown shared-pool binding and no allocation eligibility', () => {
    const one = normalizeOpenUsageLimits(envelope, ctx);
    const two = normalizeOpenUsageLimits(envelope, { ...ctx, deviceId: 'device-2' });
    const result = projectQuotaObservations([...one, ...two], { userId: ctx.userId, now: ctx.syncedAt });
    expect(result.status).toBe('OK');
    expect(result.observations).toHaveLength(4);
    expect(new Set(result.observations.map((row) => row.scope.providerId)).size).toBe(4);
    for (const row of result.observations) {
      expect(providerFamilyOf(row.scope.providerId)).toBe('codex');
      expect(row).toMatchObject({ accountBinding: 'UNKNOWN', poolBinding: 'UNKNOWN', allocationEligible: false, remaining: 58 });
    }
  });
});
