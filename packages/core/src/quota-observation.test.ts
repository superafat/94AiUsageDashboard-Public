import { describe, expect, it } from 'vitest';
import { projectQuotaObservations } from './quota-observation';

const baseSnapshot = {
  schemaVersion: 1,
  userId: 'alice',
  deviceId: 'device-1',
  providerId: 'codex',
  fetchedAt: '2026-09-06T10:00:00.000Z',
  syncedAt: '2026-09-06T10:00:05.000Z',
  expiresAt: '2026-09-06T10:05:00.000Z',
  stale: false,
  resources: {
    session: {
      kind: 'consumption',
      unit: 'percent',
      used: 20,
      limit: 100,
      remaining: 80,
    },
  },
};

const fixedNow = new Date('2026-09-06T10:01:00.000Z');

describe('projectQuotaObservations', () => {
  it('returns EMPTY status when snapshot array is empty', () => {
    const result = projectQuotaObservations([], { userId: 'alice', now: fixedNow });
    expect(result.status).toBe('EMPTY');
    expect(result.observations).toEqual([]);
    expect(result.rejections).toEqual([]);
  });

  it('handles valid zero balance vs unknown remaining', () => {
    const snapshots = [
      {
        ...baseSnapshot,
        providerId: 'provider-zero',
        resources: {
          credits: {
            kind: 'balance',
            unit: 'credits',
            available: 0,
          },
          session: {
            kind: 'consumption',
            unit: 'requests',
            used: 10,
            // remaining is omitted -> unknown
          },
        },
      },
    ];

    const result = projectQuotaObservations(snapshots, { userId: 'alice', now: fixedNow });
    expect(result.status).toBe('OK');
    const creditsObs = result.observations.find((o) => o.scope.resourceId === 'credits');
    const sessionObs = result.observations.find((o) => o.scope.resourceId === 'session');

    expect(creditsObs?.available).toBe(0);
    expect(sessionObs?.remaining).toBeNull();
    expect(sessionObs?.used).toBe(10);
  });

  it('marks stale=false as expired when expiresAt <= now', () => {
    const snapshots = [
      {
        ...baseSnapshot,
        stale: false,
        expiresAt: '2026-09-06T10:00:30.000Z', // <= fixedNow (10:01:00)
      },
    ];

    const result = projectQuotaObservations(snapshots, { userId: 'alice', now: fixedNow });
    expect(result.observations[0]?.freshness.isFresh).toBe(false);
    expect(result.observations[0]?.freshness.reasons).toContain('EXPIRED');
  });

  it('flags future time or invalid timestamp order', () => {
    const snapshots = [
      {
        ...baseSnapshot,
        fetchedAt: '2026-09-06T10:05:00.000Z', // > syncedAt
        syncedAt: '2026-09-06T10:02:00.000Z',
      },
    ];

    const result = projectQuotaObservations(snapshots, { userId: 'alice', now: fixedNow });
    expect(result.observations[0]?.freshness.isFresh).toBe(false);
    expect(result.observations[0]?.freshness.reasons).toContain('INVALID_TIMESTAMP_ORDER');
  });

  it('marks past reset as REFRESH_REQUIRED and does not restore full balance', () => {
    const snapshots = [
      {
        ...baseSnapshot,
        resources: {
          session: {
            kind: 'consumption',
            unit: 'requests',
            used: 100,
            limit: 100,
            remaining: 0,
            resetsAt: '2026-09-06T10:00:30.000Z', // past reset
          },
        },
      },
    ];

    const result = projectQuotaObservations(snapshots, { userId: 'alice', now: fixedNow });
    const obs = result.observations[0];
    expect(obs).toBeDefined();
    expect(obs?.freshness.isFresh).toBe(false);
    expect(obs?.freshness.reasons).toContain('REFRESH_REQUIRED');
    expect(obs?.remaining).toBe(0); // Not restored to 100
  });

  it('rejects invalid calendar dates (such as Feb 31)', () => {
    const snapshots = [
      {
        ...baseSnapshot,
        fetchedAt: '2026-02-31T10:00:00.000Z', // Invalid calendar date
      },
    ];

    const result = projectQuotaObservations(snapshots, { userId: 'alice', now: fixedNow });
    expect(result.status).toBe('PARTIAL');
    expect(result.observations).toHaveLength(0);
    expect(result.rejections).toHaveLength(1);
    expect(result.rejections[0]?.code).toBe('MALFORMED_SNAPSHOT');
  });

  it('detects numeric conflicts and marks them non-dispatchable', () => {
    const snapshots = [
      {
        ...baseSnapshot,
        resources: {
          session: {
            kind: 'consumption',
            unit: 'count',
            used: 40,
            remaining: 30,
            limit: 50, // 40 + 30 = 70 !== 50
          },
        },
      },
    ];

    const result = projectQuotaObservations(snapshots, { userId: 'alice', now: fixedNow });
    expect(result.status).toBe('PARTIAL');
    expect(result.rejections.some((r) => r.code === 'NUMERIC_CONTRADICTION')).toBe(true);
  });

  it('suppresses cross-user snapshot without echoing foreign identifier', () => {
    const snapshots = [
      {
        ...baseSnapshot,
        userId: 'attacker_bob_secret_id_123',
      },
    ];

    const result = projectQuotaObservations(snapshots, { userId: 'alice', now: fixedNow });
    expect(result.status).toBe('PARTIAL');
    expect(result.observations).toHaveLength(0);
    expect(result.rejections[0]?.code).toBe('USER_SCOPE_MISMATCH');
    expect(JSON.stringify(result)).not.toContain('attacker_bob_secret_id_123');
  });

  it('keeps shared-looking Gemini aliases separate and unknown', () => {
    const snapshots = [
      {
        ...baseSnapshot,
        providerId: 'antigravity',
        resources: {
          'gemini-1.5-pro': {
            kind: 'consumption',
            unit: 'requests',
            remaining: 50,
          },
          'gemini-1.5-flash': {
            kind: 'consumption',
            unit: 'requests',
            remaining: 100,
          },
        },
      },
    ];

    const result = projectQuotaObservations(snapshots, { userId: 'alice', now: fixedNow });
    expect(result.status).toBe('OK');
    expect(result.observations).toHaveLength(2);
    for (const obs of result.observations) {
      expect(obs.accountBinding).toBe('UNKNOWN');
      expect(obs.poolBinding).toBe('UNKNOWN');
      expect(obs.windowBinding).toBe('UNKNOWN');
      expect(obs.allocationEligible).toBe(false);
    }
  });

  it('keeps simultaneous session and weekly resources separate', () => {
    const snapshots = [
      {
        ...baseSnapshot,
        resources: {
          session: {
            kind: 'consumption',
            unit: 'requests',
            remaining: 10,
          },
          weekly: {
            kind: 'consumption',
            unit: 'requests',
            remaining: 100,
          },
        },
      },
    ];

    const result = projectQuotaObservations(snapshots, { userId: 'alice', now: fixedNow });
    expect(result.observations).toHaveLength(2);
    const sessionObs = result.observations.find((o) => o.scope.resourceId === 'session');
    const weeklyObs = result.observations.find((o) => o.scope.resourceId === 'weekly');
    expect(sessionObs?.remaining).toBe(10);
    expect(weeklyObs?.remaining).toBe(100);
  });

  it('preserves valid provider observations when another provider fails (PARTIAL)', () => {
    const snapshots = [
      baseSnapshot,
      {
        ...baseSnapshot,
        providerId: 'broken-provider',
        fetchedAt: '2026-13-45T99:99:99Z', // malformed
      },
    ];

    const result = projectQuotaObservations(snapshots, { userId: 'alice', now: fixedNow });
    expect(result.status).toBe('PARTIAL');
    expect(result.observations).toHaveLength(1);
    expect(result.observations[0]?.scope.providerId).toBe('codex');
    expect(result.rejections).toHaveLength(1);
  });

  it('prevents double capacity from duplicate snapshot observations', () => {
    const snapshots = [
      baseSnapshot,
      baseSnapshot, // exact duplicate
    ];

    const result = projectQuotaObservations(snapshots, { userId: 'alice', now: fixedNow });
    expect(result.status).toBe('PARTIAL');
    const obs = result.observations.filter((o) => o.scope.resourceId === 'session');
    expect(obs.length).toBeLessThanOrEqual(1);
    if (obs.length === 1) {
      expect(obs[0]?.remaining).toBeNull();
      expect(obs[0]?.freshness.reasons).toContain('DUPLICATE_OBSERVATION');
    }
  });

  it('suppresses credential-bearing identifiers or errors without leaking secrets', () => {
    const snapshots = [
      {
        ...baseSnapshot,
        providerId: 'codex',
        resources: {
          'session..secret-key': {
            kind: 'consumption',
            unit: 'requests',
            remaining: 10,
          },
        },
      },
    ];

    const result = projectQuotaObservations(snapshots, { userId: 'alice', now: fixedNow });
    expect(result.status).toBe('PARTIAL');
    expect(result.rejections[0]?.code).toBe('INVALID_IDENTIFIER');
    expect(JSON.stringify(result)).not.toContain('secret-key');
  });

  it('validates maxAgeMs and rejects NaN, Infinity, negative values', () => {
    expect(() => projectQuotaObservations([], { userId: 'alice', maxAgeMs: NaN })).toThrow('INVALID_MAX_AGE');
    expect(() => projectQuotaObservations([], { userId: 'alice', maxAgeMs: -1 })).toThrow('INVALID_MAX_AGE');
    expect(() => projectQuotaObservations([], { userId: 'alice', maxAgeMs: Infinity })).toThrow('INVALID_MAX_AGE');
  });

  it('validates clock and rejects invalid Date or invalid string', () => {
    expect(() => projectQuotaObservations([], { userId: 'alice', now: new Date('invalid') })).toThrow('INVALID_CLOCK');
    // intentional type mismatch for runtime test
    expect(() => projectQuotaObservations([], { userId: 'alice', now: 'not-a-date' })).toThrow('INVALID_CLOCK');
  });

  it('accepts valid token resource metrics like input_tokens with tokens unit', () => {
    const snapshots = [
      {
        ...baseSnapshot,
        resources: {
          input_tokens: {
            kind: 'consumption',
            unit: 'tokens',
            used: 500,
            limit: 1000,
            remaining: 500,
          },
        },
      },
    ];

    const result = projectQuotaObservations(snapshots, { userId: 'alice', now: fixedNow });
    expect(result.status).toBe('OK');
    expect(result.observations).toHaveLength(1);
    expect(result.observations[0]?.scope.resourceId).toBe('input_tokens');
    expect(result.observations[0]?.unit).toBe('tokens');
  });

  it('preserves actual fetchedAt as observedAt and exposes syncedAt, expiresAt with null upstreamVersion when absent', () => {
    const snapshots = [
      {
        ...baseSnapshot,
        fetchedAt: '2026-09-06T10:00:00.000Z',
        syncedAt: '2026-09-06T10:00:05.000Z',
        expiresAt: '2026-09-06T10:05:00.000Z',
        sourceVersion: undefined,
      },
    ];

    const result = projectQuotaObservations(snapshots, { userId: 'alice', now: fixedNow });
    const obs = result.observations[0];
    expect(obs?.observedAt).toBe('2026-09-06T10:00:00.000Z');
    expect(obs?.fetchedAt).toBe('2026-09-06T10:00:00.000Z');
    expect(obs?.syncedAt).toBe('2026-09-06T10:00:05.000Z');
    expect(obs?.expiresAt).toBe('2026-09-06T10:05:00.000Z');
    expect(obs?.source.schema).toBe('UsageSnapshot/v1');
    expect(obs?.source.upstreamVersion).toBeNull();
  });

  it('rejects synthetic credential-prefix in userId with INVALID_USER_ID', () => {
    // Construct scanner-safe prefix using string concatenation
    const syntheticSecretUser = ['s', 'k', '-', 'testlive12345678'].join('');
    expect(() => projectQuotaObservations([], { userId: syntheticSecretUser, now: fixedNow })).toThrow('INVALID_USER_ID');
  });

  it('rejects synthetic credential-prefix in providerId or resourceId', () => {
    const syntheticKey = ['g', 'h', 'p', '_', '1234567890abcdef'].join('');
    const snapshots = [
      {
        ...baseSnapshot,
        providerId: syntheticKey,
      },
    ];

    const result = projectQuotaObservations(snapshots, { userId: 'alice', now: fixedNow });
    expect(result.status).toBe('PARTIAL');
    expect(result.rejections[0]?.code).toBe('INVALID_IDENTIFIER');
    expect(JSON.stringify(result)).not.toContain(syntheticKey);
  });
});
