import { describe, expect, it } from 'vitest';
import { resolveCanonicalHistorySnapshots, shiftDateKey, summarizeHistory, type UsageHistorySnapshot } from '@94ai/core';
import { normalizeLegacyUsageHistory, type ProviderHistoryInput } from '@94ai/openusage';
import { buildHistorySnapshot, mergeHistory, resolveSourceId } from './history-sync';

const previous: UsageHistorySnapshot = {
  schemaVersion: 1, userId: 'alice', deviceId: 'device-1', providerId: 'codex',
  syncedAt: '2026-09-05T10:00:00.000Z', currency: 'USD',
  periods: { yesterday: { tokens: 100, estimatedCostUsd: 1.25 } },
  daily: [
    { date: '2026-09-04', tokens: 50, estimatedCostUsd: 0.5, finalized: true },
    { date: '2026-09-05', tokens: 100, estimatedCostUsd: 1.25, finalized: true },
  ],
};

const incoming: ProviderHistoryInput = {
  providerId: 'codex',
  periods: { today: { tokens: 200, estimatedCostUsd: 2.5 }, yesterday: { tokens: 120 }, last30Days: { tokens: 370, estimatedCostUsd: 9 } },
  daily: [
    { date: '2026-09-05', tokens: 120, finalized: true },
    { date: '2026-09-06', tokens: 200, estimatedCostUsd: 2.5, finalized: false },
  ],
};

describe('history writer never emits resolution-only fields', () => {
  it('buildHistorySnapshot and mergeHistory output never contain ambiguousOverlapDates', () => {
    const tainted = { ...incoming, ambiguousOverlapDates: ['2026-09-05'] } as ProviderHistoryInput;
    const next = buildHistorySnapshot(tainted, { userId: 'alice', deviceId: 'device-1', syncedAt: '2026-09-06T10:00:00.000Z' });
    expect('ambiguousOverlapDates' in next).toBe(false);
    expect('ambiguousOverlapDates' in mergeHistory(previous, next)).toBe(false);
    // A canonical (resolved) snapshot that lost dates carries the field only in memory.
    const otherMac = { ...next, deviceId: 'device-2', sourceRevision: 'local-codex-v1' };
    const resolved = resolveCanonicalHistorySnapshots([next, otherMac], { now: new Date('2026-09-06T12:00:00.000Z') });
    expect(resolved.some((item) => item.ambiguousOverlapDates !== undefined)).toBe(true);
  });
});

describe('history sync merge', () => {
  it('drops stale daily cost when incoming tokens change without fresh cost on finalized or current day', () => {
    const priorWithCurrentDay: UsageHistorySnapshot = {
      ...previous,
      daily: [
        { date: '2026-09-05', tokens: 100, estimatedCostUsd: 1.25, finalized: true },
        { date: '2026-09-06', tokens: 150, estimatedCostUsd: 1.50, finalized: false },
      ],
    };
    const incomingWithoutPeriodsCost: ProviderHistoryInput = {
      providerId: 'codex',
      periods: {},
      daily: [
        { date: '2026-09-05', tokens: 120, finalized: true }, // finalized day tokens changed (100 -> 120)
        { date: '2026-09-06', tokens: 200, finalized: false }, // current day tokens changed (150 -> 200)
      ],
    };
    const next = buildHistorySnapshot(incomingWithoutPeriodsCost, { userId: 'alice', deviceId: 'device-1', syncedAt: '2026-09-06T10:00:00.000Z' });
    const merged = mergeHistory(priorWithCurrentDay, next);

    const day5 = merged.daily.find((item) => item.date === '2026-09-05');
    expect(day5).toMatchObject({ tokens: 120, finalized: true });
    expect(day5?.estimatedCostUsd).toBeUndefined();

    const day6 = merged.daily.find((item) => item.date === '2026-09-06');
    expect(day6).toMatchObject({ tokens: 200, finalized: false });
    expect(day6?.estimatedCostUsd).toBeUndefined();

    // 7d summary: incomplete daily cost results in costComplete = false and undefined cost
    const summary7d = summarizeHistory(merged, '7d', new Date('2026-09-06T10:00:00.000Z'));
    expect(summary7d.costComplete).toBe(false);
    expect(summary7d.estimatedCostUsd).toBeUndefined();

    // 30d summary: without period cost, costComplete must be false and cost undefined
    const summary30d = summarizeHistory(merged, '30d', new Date('2026-09-06T10:00:00.000Z'));
    expect(summary30d.costComplete).toBe(false);
    expect(summary30d.estimatedCostUsd).toBeUndefined();
  });

  it('preserves prior daily cost when incoming tokens exactly match prior tokens', () => {
    const matchingTokensIncoming: ProviderHistoryInput = {
      providerId: 'codex',
      periods: {},
      daily: [
        { date: '2026-09-05', tokens: 100, finalized: true }, // tokens match previous (100)
      ],
    };
    const next = buildHistorySnapshot(matchingTokensIncoming, { userId: 'alice', deviceId: 'device-1', syncedAt: '2026-09-06T10:00:00.000Z' });
    const merged = mergeHistory(previous, next);
    const day5 = merged.daily.find((item) => item.date === '2026-09-05');
    expect(day5).toMatchObject({ tokens: 100, estimatedCostUsd: 1.25, finalized: true });
  });

  it('discards prior daily cost when sourceRevision changes even if tokens are identical', () => {
    const priorWithRev: UsageHistorySnapshot = {
      ...previous,
      sourceRevision: '2026-09-05T10:00:00.000Z',
      daily: [
        { date: '2026-09-05', tokens: 100, estimatedCostUsd: 1.25, finalized: true },
      ],
    };
    const incomingNewRev: ProviderHistoryInput = {
      providerId: 'codex',
      sourceRevision: '2026-09-06T10:00:00.000Z', // revision changed!
      periods: {},
      daily: [
        { date: '2026-09-05', tokens: 100, finalized: true }, // identical tokens (100) but no fresh cost
      ],
    };
    const next = buildHistorySnapshot(incomingNewRev, { userId: 'alice', deviceId: 'device-1', syncedAt: '2026-09-06T10:00:00.000Z' });
    const merged = mergeHistory(priorWithRev, next);
    const day5 = merged.daily.find((item) => item.date === '2026-09-05');
    expect(day5).toMatchObject({ tokens: 100, finalized: true });
    // Cost must NOT be carried over from older revision!
    expect(day5?.estimatedCostUsd).toBeUndefined();

    const summary7d = summarizeHistory(merged, '7d', new Date('2026-09-06T10:00:00.000Z'));
    expect(summary7d.costComplete).toBe(false);
    expect(summary7d.estimatedCostUsd).toBeUndefined();

    const summary30d = summarizeHistory(merged, '30d', new Date('2026-09-06T10:00:00.000Z'));
    expect(summary30d.costComplete).toBe(false);
    expect(summary30d.estimatedCostUsd).toBeUndefined();
  });

  it('discards prior daily cost when sourceId changes even if sourceRevision and tokens are identical', () => {
    const rev = '2026-09-06T10:00:00.000Z';
    const priorWithSourceA: UsageHistorySnapshot = {
      ...previous,
      sourceId: 'codex:device-local:mac-a',
      sourceRevision: rev,
      daily: [
        { date: '2026-09-05', tokens: 100, estimatedCostUsd: 1.25, finalized: true },
      ],
    };
    const incomingSourceB: ProviderHistoryInput = {
      providerId: 'codex',
      sourceId: 'codex:device-local:mac-b', // sourceId changed!
      sourceRevision: rev, // same revision!
      periods: {},
      daily: [
        { date: '2026-09-05', tokens: 100, finalized: true }, // identical tokens, missing cost
      ],
    };
    const next = buildHistorySnapshot(incomingSourceB, { userId: 'alice', deviceId: 'device-1', syncedAt: rev });
    const merged = mergeHistory(priorWithSourceA, next);
    const day5 = merged.daily.find((item) => item.date === '2026-09-05');
    expect(day5).toMatchObject({ tokens: 100, finalized: true });
    // Cost must NOT be carried over into a different source identity!
    expect(day5?.estimatedCostUsd).toBeUndefined();

    const summary7d = summarizeHistory(merged, '7d', new Date(rev));
    expect(summary7d.costComplete).toBe(false);
    expect(summary7d.estimatedCostUsd).toBeUndefined();

    const summary30d = summarizeHistory(merged, '30d', new Date(rev));
    expect(summary30d.costComplete).toBe(false);
    expect(summary30d.estimatedCostUsd).toBeUndefined();
  });



  it('retains a rolling 180-day calendar horizon without inventing missing days', () => {
    // Reference date: 2026-09-12T10:00:00.000Z
    // 180 calendar days horizon ending on 2026-09-12: 2026-03-17 to 2026-09-12 (exactly 180 calendar days)
    // 2026-03-17 is 179 days before 2026-09-12 (day 180 of the window -> kept)
    // 2026-03-16 is 180 days before 2026-09-12 (day 181 of the window -> pruned)
    const sparseAcrossYear: UsageHistorySnapshot = {
      ...previous,
      syncedAt: '2026-09-12T10:00:00.000Z',
      daily: [
        { date: '2026-03-16', tokens: 10, estimatedCostUsd: 0.1, finalized: true }, // 181st day -> pruned
        { date: '2026-03-17', tokens: 20, estimatedCostUsd: 0.2, finalized: true }, // 180th day (boundary) -> kept
        { date: '2026-05-01', tokens: 30, estimatedCostUsd: 0.3, finalized: true }, // sparse -> kept
        { date: '2026-07-20', tokens: 40, estimatedCostUsd: 0.4, finalized: true }, // sparse -> kept
        { date: '2026-09-11', tokens: 50, estimatedCostUsd: 0.5, finalized: true }, // yesterday -> kept
      ],
    };
    const next = buildHistorySnapshot({
      providerId: 'codex',
      periods: { today: { tokens: 60 } },
      daily: [{ date: '2026-09-12', tokens: 60, finalized: false }],
    }, { userId: 'alice', deviceId: 'device-1', syncedAt: '2026-09-12T10:00:00.000Z' });

    const merged = mergeHistory(sparseAcrossYear, next);
    // Boundary check:
    expect(merged.daily.find((d) => d.date === '2026-03-16')).toBeUndefined();
    expect(merged.daily.find((d) => d.date === '2026-03-17')).toBeDefined();
    // Sparse check: exactly 5 retained entries, no fabricated zero-fill days
    expect(merged.daily.map((d) => d.date)).toEqual([
      '2026-03-17', '2026-05-01', '2026-07-20', '2026-09-11', '2026-09-12'
    ]);
  });

  it('keeps up to 180 consecutive daily rows in rolling horizon', () => {
    const dates180 = Array.from({ length: 180 }, (_, index) => {
      const d = new Date(Date.UTC(2026, 2, 17 + index, 12));
      return {
        date: d.toISOString().slice(0, 10),
        tokens: index + 1,
        finalized: index < 179,
      };
    });
    const many180: UsageHistorySnapshot = {
      ...previous,
      syncedAt: '2026-09-12T10:00:00.000Z',
      daily: dates180,
    };
    const next = buildHistorySnapshot({
      providerId: 'codex',
      periods: {},
      daily: [{ date: '2026-09-12', tokens: 999, finalized: false }],
    }, { userId: 'alice', deviceId: 'device-1', syncedAt: '2026-09-12T10:00:00.000Z' });
    const merged = mergeHistory(many180, next);
    expect(merged.daily).toHaveLength(180);
    expect(merged.daily[0]!.date).toBe('2026-03-17');
    expect(merged.daily.at(-1)!.date).toBe('2026-09-12');
  });



  it('rejects merging across users, devices or providers', () => {
    const next = buildHistorySnapshot(incoming, { userId: 'alice', deviceId: 'device-1', syncedAt: '2026-09-06T10:00:00.000Z' });
    expect(() => mergeHistory({ ...previous, userId: 'bob' }, next)).toThrow(/identity/i);
    expect(() => mergeHistory({ ...previous, deviceId: 'device-2' }, next)).toThrow(/identity/i);
    expect(() => mergeHistory({ ...previous, providerId: 'claude' }, next)).toThrow(/identity/i);
  });

  it('filters first sync so future rows and rows older than 180 days are dropped', () => {
    const firstSyncInput: ProviderHistoryInput = {
      providerId: 'codex',
      periods: {},
      daily: [
        { date: '2026-03-09', tokens: 10, finalized: true },  // 180 days ago -> must be dropped
        { date: '2026-03-10', tokens: 20, finalized: true },  // 179 days ago -> exact boundary, kept
        { date: '2026-09-05', tokens: 30, finalized: false }, // anchor day -> kept
        { date: '2026-09-20', tokens: 40, finalized: false }, // future row -> must be dropped
      ],
    };
    const next = buildHistorySnapshot(firstSyncInput, { userId: 'alice', deviceId: 'device-1', syncedAt: '2026-09-05T12:00:00.000Z' });
    const merged = mergeHistory(undefined, next);
    expect(merged.daily.map((d) => d.date)).toEqual(['2026-03-10', '2026-09-05']);
  });

  it('never shifts retention anchor from observed daily rows and drops incoming future row', () => {
    const prior: UsageHistorySnapshot = {
      ...previous,
      syncedAt: '2026-09-04T10:00:00.000Z',
      daily: [
        { date: '2026-03-10', tokens: 20, estimatedCostUsd: 0.2, finalized: true }, // exact boundary for anchor 2026-09-05
        { date: '2026-09-04', tokens: 50, estimatedCostUsd: 0.5, finalized: true },
      ],
    };
    // Incoming contains an illegitimate future row 2026-09-20
    const next = buildHistorySnapshot({
      providerId: 'codex',
      periods: {},
      daily: [
        { date: '2026-09-05', tokens: 60, finalized: false },
        { date: '2026-09-20', tokens: 999, finalized: false },
      ],
    }, { userId: 'alice', deviceId: 'device-1', syncedAt: '2026-09-05T12:00:00.000Z' });

    const merged = mergeHistory(prior, next);
    // Future row must be dropped
    expect(merged.daily.find((d) => d.date === '2026-09-20')).toBeUndefined();
    // Boundary row 2026-03-10 must NOT be dropped due to anchor shift
    expect(merged.daily.map((d) => d.date)).toEqual(['2026-03-10', '2026-09-04', '2026-09-05']);
  });

  it('anchors on local calendar components of syncedAt instead of UTC date string slicing (regression for UTC-negative local evening)', () => {
    // 2026-09-06T02:30:00.000Z is 2026-09-05 22:30:00 in America/New_York (UTC-4)
    // UTC date is 2026-09-06, but local date is 2026-09-05!
    const next = buildHistorySnapshot({
      providerId: 'codex',
      periods: {},
      daily: [
        { date: '2026-03-09', tokens: 10, finalized: true },  // 180 days ago relative to 2026-09-05 -> dropped
        { date: '2026-03-10', tokens: 20, finalized: true },  // 179 days ago relative to 2026-09-05 -> kept
        { date: '2026-09-05', tokens: 30, finalized: false }, // local today -> kept
        { date: '2026-09-06', tokens: 40, finalized: false }, // local tomorrow (future) -> dropped
      ],
    }, { userId: 'alice', deviceId: 'device-1', syncedAt: '2026-09-06T02:30:00.000Z' });

    // When processed with America/New_York timezone
    const merged = mergeHistory(undefined, next, 'America/New_York');
    expect(merged.daily.map((d) => d.date)).toEqual(['2026-03-10', '2026-09-05']);
    expect(merged.daily.some((d) => d.date === '2026-09-06')).toBe(false);
    expect(merged.daily.some((d) => d.date === '2026-03-09')).toBe(false);
  });

  describe('normalize -> build/merge -> summarize 30d lifecycle', () => {
    const ctx = { userId: 'alice', deviceId: 'device-1', syncedAt: '2026-09-06T12:00:00.000Z' };
    const collectorNow = new Date('2026-09-06T12:00:00.000Z');

    it('rejects future source so no future or stale 30d cost leaks into snapshot summary', () => {
      const futurePayload = [{
        providerId: 'codex',
        plan: 'Pro 20x',
        fetchedAt: '2026-09-10T12:00:00.000Z',
        lines: [
          { type: 'text', label: 'Today', value: '$25.00 · 25M tokens' },
          { type: 'text', label: 'Last 30 Days', value: '$999.00 · 500M tokens' },
          { type: 'barChart', label: 'Usage Trend', points: [
            { date: '2026-09-10', value: 25_000_000 },
          ] },
        ],
      }];
      const normalized = normalizeLegacyUsageHistory(futurePayload, collectorNow);
      expect(normalized).toEqual([]);
    });

    it('rejects >179-day stale source so no ancient 30d cost leaks into snapshot summary', () => {
      // Collector now: 2026-09-06. 180-day collector window: [2026-03-11, 2026-09-06].
      // Source fetched on 2026-01-01 (248 days ago).
      const ancientPayload = [{
        providerId: 'codex',
        plan: 'Pro 20x',
        fetchedAt: '2026-01-01T12:00:00.000Z',
        lines: [
          { type: 'text', label: 'Today', value: '$10.00 · 10M tokens' },
          { type: 'text', label: 'Last 30 Days', value: '$450.00 · 200M tokens' },
          { type: 'barChart', label: 'Usage Trend', points: [
            { date: '2025-12-30', value: 5_000_000 },
            { date: '2026-01-01', value: 10_000_000 },
          ] },
        ],
      }];
      const normalized = normalizeLegacyUsageHistory(ancientPayload, collectorNow);
      // All rows are older than collector 180-day window, so normalized is empty
      expect(normalized).toEqual([]);
    });

    it('summarizes all merged prior-only and incoming rows instead of trusting incoming last30Days.tokens', () => {
      const prior: UsageHistorySnapshot = {
        schemaVersion: 1, userId: 'alice', deviceId: 'device-1', providerId: 'codex',
        sourceScope: 'device-local', sourceId: 'codex:device-local:device-1',
        syncedAt: '2026-09-05T12:00:00.000Z', currency: 'USD', periods: {},
        daily: [
          { date: '2026-08-20', tokens: 100_000, estimatedCostUsd: 1, finalized: true },
        ],
      };
      const payload = [{
        providerId: 'codex',
        fetchedAt: '2026-09-06T12:00:00.000Z',
        lines: [
          { type: 'text', label: 'Last 30 Days', value: '$5.00 · 500K tokens' },
          { type: 'barChart', label: 'Usage Trend', points: [
            { date: '2026-09-05', value: 200_000 },
            { date: '2026-09-06', value: 300_000 },
          ] },
        ],
      }];
      const normalized = normalizeLegacyUsageHistory(payload, collectorNow);
      expect(normalized).toHaveLength(1);
      expect(normalized[0]!.periods.last30Days?.tokens).toBe(500_000);

      const next = buildHistorySnapshot(normalized[0]!, ctx);
      const merged = mergeHistory(prior, next);
      expect(merged.daily.map((row) => row.date)).toEqual(['2026-08-20', '2026-09-05', '2026-09-06']);

      const summary = summarizeHistory(merged, '30d', collectorNow);
      expect(summary.tokens).toBe(600_000);
      expect(summary.daysWithData).toBe(3);
      expect(summary.estimatedCostUsd).toBe(5);
      expect(summary.costComplete).toBe(true);
    });

    it('preserves valid in-window daily tokens for stale-within-horizon source while proving no stale 30d cost leakage', () => {
      // Collector now: 2026-09-06. 30-day window: [2026-08-08, 2026-09-06].
      // Stale source fetched on 2026-08-25 (12 days ago, well within 180d horizon).
      const staleWithinHorizon = [{
        providerId: 'codex',
        plan: 'Pro 20x',
        fetchedAt: '2026-08-25T12:00:00.000Z',
        lines: [
          { type: 'text', label: 'Today', value: '$15.00 · 15M tokens' },
          { type: 'text', label: 'Last 30 Days', value: '$500.00 · 300M tokens' },
          { type: 'barChart', label: 'Usage Trend', points: [
            { date: '2026-08-01', value: 1_000_000 }, // outside collector 30d, within 180d
            { date: '2026-08-20', value: 2_000_000 }, // inside collector 30d
            { date: '2026-08-25', value: 3_000_000 }, // inside collector 30d
          ] },
        ],
      }];
      const normalized = normalizeLegacyUsageHistory(staleWithinHorizon, collectorNow);
      expect(normalized).toHaveLength(1);
      const input = normalized[0]!;

      // 1. normalize step:
      // tokens inside collector [now-29, now] = 2M + 3M = 5M tokens
      expect(input.periods.last30Days?.tokens).toBe(5_000_000);
      // cost must NOT leak
      expect(input.periods.last30Days?.estimatedCostUsd).toBeUndefined();
      expect(input.periods.today).toBeUndefined();
      expect(input.periods.yesterday).toBeUndefined();

      // 2. build / merge step:
      const snapshot = buildHistorySnapshot(input, ctx);
      expect(snapshot.periods.last30Days?.tokens).toBe(5_000_000);
      expect(snapshot.periods.last30Days?.estimatedCostUsd).toBeUndefined();

      // 3. summarize 30d step:
      const summary = summarizeHistory(snapshot, '30d', collectorNow);
      expect(summary.tokens).toBe(5_000_000);
      // Cost must be undefined (costComplete = false), absolutely NO stale $500 cost leakage!
      expect(summary.estimatedCostUsd).toBeUndefined();
      expect(summary.costComplete).toBe(false);
    });
  });

  describe('resolveSourceId canonicalization', () => {
    it('canonicalizes missing or generic device-local sourceId using deviceId', () => {
      expect(resolveSourceId({ providerId: 'codex', sourceScope: 'device-local' }, 'mac-1'))
        .toBe('codex:device-local:mac-1');
      expect(resolveSourceId({ providerId: 'codex', sourceScope: 'device-local', sourceId: 'codex:device-local' }, 'mac-1'))
        .toBe('codex:device-local:mac-1');
    });

    it('preserves already-bound or explicit device-local dataset IDs', () => {
      expect(resolveSourceId({ providerId: 'codex', sourceScope: 'device-local', sourceId: 'codex:device-local:mac-custom' }, 'mac-1'))
        .toBe('codex:device-local:mac-custom');
      expect(resolveSourceId({ providerId: 'codex', sourceScope: 'device-local', sourceId: 'codex:cluster-west' }, 'mac-1'))
        .toBe('codex:cluster-west');
    });

    it('canonicalizes missing or generic unknown sourceId using deviceId', () => {
      expect(resolveSourceId({ providerId: 'copilot', sourceScope: 'unknown' }, 'mac-2'))
        .toBe('copilot:unknown:mac-2');
      expect(resolveSourceId({ providerId: 'copilot', sourceScope: 'unknown', sourceId: 'copilot:unknown' }, 'mac-2'))
        .toBe('copilot:unknown:mac-2');
    });

    it('preserves already-bound or explicit unknown dataset IDs', () => {
      expect(resolveSourceId({ providerId: 'copilot', sourceScope: 'unknown', sourceId: 'copilot:cluster-east' }, 'mac-2'))
        .toBe('copilot:cluster-east');
    });

    it('keeps account-wide identities collector-independent', () => {
      expect(resolveSourceId({ providerId: 'cursor', sourceScope: 'account-wide' }, 'mac-1'))
        .toBe('cursor:account-wide');
      expect(resolveSourceId({ providerId: 'cursor', sourceScope: 'account-wide', sourceId: 'cursor:account-wide' }, 'mac-1'))
        .toBe('cursor:account-wide');
      expect(resolveSourceId({ providerId: 'cursor', sourceScope: 'account-wide', sourceId: 'cursor:enterprise' }, 'mac-1'))
        .toBe('cursor:enterprise');
    });

    it('keeps combined identities collector-independent', () => {
      expect(resolveSourceId({ providerId: 'codex', sourceScope: 'combined' }, 'mac-1'))
        .toBe('codex:combined');
      expect(resolveSourceId({ providerId: 'codex', sourceScope: 'combined', sourceId: 'codex:combined' }, 'mac-1'))
        .toBe('codex:combined');
    });

    it('preserves existing sourceId or undefined when sourceScope is missing', () => {
      expect(resolveSourceId({ providerId: 'codex' }, 'mac-1')).toBeUndefined();
      expect(resolveSourceId({ providerId: 'codex', sourceId: 'custom-id' }, 'mac-1')).toBe('custom-id');
    });
  });

  describe('end-to-end adapter -> agent -> storage -> core integration', () => {
    it('propagates coveredDeviceIds through adapter, agent, JSON storage, and resolves additive independent locals', () => {
      const now = new Date('2026-09-23T12:00:00.000Z');
      // 1. Adapter receives legacy payload with coveredDeviceIds
      const legacyPayload = [
        {
          providerId: 'codex',
          fetchedAt: '2026-09-23T10:00:00.000Z',
          coveredDeviceIds: ['mac-a', 'mac-b'],
          lines: [
            { type: 'text', label: 'Today', value: '$2.00 · 2M tokens' },
            { type: 'barChart', label: 'Usage Trend', note: 'Across your Macs', points: [
              { date: '2026-09-23', value: 2_000_000 },
            ] },
          ],
        },
      ];
      const adapterOutputs = normalizeLegacyUsageHistory(legacyPayload, now, 'mac-a');
      expect(adapterOutputs).toHaveLength(1);
      expect(adapterOutputs[0]!.sourceScope).toBe('combined');
      expect(adapterOutputs[0]!.coveredDeviceIds).toEqual(['mac-a', 'mac-b']);

      // 2. Agent builds snapshot from adapter output
      const agentSnapshotA = buildHistorySnapshot(adapterOutputs[0]!, {
        userId: 'alice',
        deviceId: 'mac-a',
        syncedAt: '2026-09-23T10:05:00.000Z',
      });
      expect(agentSnapshotA.coveredDeviceIds).toEqual(['mac-a', 'mac-b']);

      // 3. Storage serialization round-trip (e.g. Firestore / JSON document)
      const storedSnapshotA: UsageHistorySnapshot = JSON.parse(JSON.stringify(agentSnapshotA));

      // Independent local mac-c snapshot
      const localSnapshotC = buildHistorySnapshot({
        providerId: 'codex',
        sourceScope: 'device-local',
        daily: [{ date: '2026-09-23', tokens: 500_000, estimatedCostUsd: 0.5, finalized: false }],
        periods: { today: { tokens: 500_000, estimatedCostUsd: 0.5 } },
      }, {
        userId: 'alice',
        deviceId: 'mac-c',
        syncedAt: '2026-09-23T10:05:00.000Z',
      });
      const storedSnapshotC: UsageHistorySnapshot = JSON.parse(JSON.stringify(localSnapshotC));

      // 4. Core domain resolution
      const canonical = resolveCanonicalHistorySnapshots([storedSnapshotA, storedSnapshotC], { now });
      expect(canonical).toHaveLength(2);
      expect(canonical.some((c) => c.deviceId === 'mac-a')).toBe(true);
      expect(canonical.some((c) => c.deviceId === 'mac-c')).toBe(true);

      const totalTokens = canonical.reduce((sum, c) => sum + summarizeHistory(c, '7d', now).tokens, 0);
      expect(totalTokens).toBe(2_500_000);
    });

    it('detects payload_mismatch end-to-end when same revision has conflicting daily payload under same cohort', () => {
      const now = new Date('2026-09-23T12:00:00.000Z');
      const rev = '2026-09-23T10:00:00.000Z';
      const snap1 = buildHistorySnapshot({
        providerId: 'codex',
        sourceScope: 'combined',
        sourceRevision: rev,
        coveredDeviceIds: ['mac-a', 'mac-b'],
        daily: [{ date: '2026-09-23', tokens: 1_000_000, finalized: false }],
        periods: {},
      }, { userId: 'alice', deviceId: 'mac-a', syncedAt: rev });

      const snap2 = buildHistorySnapshot({
        providerId: 'codex',
        sourceScope: 'combined',
        sourceRevision: rev,
        coveredDeviceIds: ['mac-a', 'mac-b'],
        daily: [{ date: '2026-09-23', tokens: 2_000_000, finalized: false }], // conflicting tokens
        periods: {},
      }, { userId: 'alice', deviceId: 'mac-b', syncedAt: rev });

      const stored1: UsageHistorySnapshot = JSON.parse(JSON.stringify(snap1));
      const stored2: UsageHistorySnapshot = JSON.parse(JSON.stringify(snap2));

      const canonical = resolveCanonicalHistorySnapshots([stored1, stored2], { now });
      expect(canonical).toHaveLength(1);
      expect(canonical[0]!.hasConflict).toBe(true);
      expect(canonical[0]!.conflictReason).toBe('payload_mismatch');
      expect(summarizeHistory(canonical[0]!, '7d', now).tokens).toBe(0);
    });

    it('detects ambiguous_overlap end-to-end when combined cohorts have overlapping devices', () => {
      const now = new Date('2026-09-23T12:00:00.000Z');
      const rev = '2026-09-23T10:00:00.000Z';
      const snap1 = buildHistorySnapshot({
        providerId: 'codex',
        sourceScope: 'combined',
        sourceRevision: rev,
        coveredDeviceIds: ['mac-a', 'mac-b'],
        daily: [{ date: '2026-09-23', tokens: 1_000_000, finalized: false }],
        periods: {},
      }, { userId: 'alice', deviceId: 'mac-a', syncedAt: rev });

      const snap2 = buildHistorySnapshot({
        providerId: 'codex',
        sourceScope: 'combined',
        sourceRevision: rev,
        coveredDeviceIds: ['mac-a', 'mac-c'], // overlapping on mac-a!
        daily: [{ date: '2026-09-23', tokens: 1_000_000, finalized: false }],
        periods: {},
      }, { userId: 'alice', deviceId: 'mac-b', syncedAt: rev });

      const stored1: UsageHistorySnapshot = JSON.parse(JSON.stringify(snap1));
      const stored2: UsageHistorySnapshot = JSON.parse(JSON.stringify(snap2));

      const canonical = resolveCanonicalHistorySnapshots([stored1, stored2], { now });
      expect(canonical).toHaveLength(2);
      for (const item of canonical) {
        // Date-level resolution: the shared date is excluded from both cohorts, nothing is flagged as a whole.
        expect(item.hasConflict).toBeUndefined();
        expect(item.uncertainCoverage).toBeUndefined();
        expect(item.conflictReason).toBe('ambiguous_overlap');
        expect(item.ambiguousOverlapDates).toEqual(['2026-09-23']);
        expect(item.daily).toEqual([]);
      }
      expect(canonical.reduce((sum, item) => sum + summarizeHistory(item, '7d', now).tokens, 0)).toBe(0);
    });
  });
});

describe('native history cutover', () => {
  const context = { userId: 'alice', deviceId: 'device-1', syncedAt: '2026-09-06T10:00:00.000Z' };
  const native = buildHistorySnapshot({
    ...incoming, sourceId: 'codex:local-usage:device-1', sourceRevision: 'local-codex-v1', sourceScope: 'device-local',
  }, context);

  it('preserves legacy dates through every incremental scan and rebuilds periods from retained rows', () => {
    const legacy = { ...previous, sourceScope: 'device-local' as const };
    const migrated = mergeHistory(legacy, native);
    // Legacy values stay as synced; the native 120 that disagrees with the settled legacy 100 is recorded, not applied.
    expect(migrated.daily.slice(0, 2)).toEqual([previous.daily[0], {
      ...previous.daily[1], completeness: 'conflict', completenessReason: 'legacy_native_mismatch',
      conflict: { nativeTokens: 120, nativeSourceRevision: 'local-codex-v1' },
    }]);
    expect(migrated.periods.yesterday?.tokens).toBe(100);
    const repeated = mergeHistory(migrated, native);
    expect(repeated.daily).toEqual(migrated.daily);
    expect(mergeHistory(repeated, buildHistorySnapshot(incoming, context))).toEqual(repeated);
  });

  it.each([
    ['combined scope', { sourceScope: 'combined' as const }],
    ['unknown scope', { sourceScope: 'unknown' as const }],
    ['declared coverage', { sourceScope: 'device-local' as const, coveredDeviceIds: ['device-1', 'device-2'] }],
    ['a conflict flag', { sourceScope: 'device-local' as const, hasConflict: true, conflictReason: 'payload_mismatch' }],
    ['uncertain coverage', { sourceScope: 'device-local' as const, uncertainCoverage: true }],
  ])('starts native history over a legacy document with %s, keeping its days carried and uncounted', (_label, legacyShape) => {
    const legacy: UsageHistorySnapshot = { ...previous, ...legacyShape };
    const migrated = mergeHistory(legacy, native);
    expect(migrated.daily).toEqual([
      expect.objectContaining({ ...previous.daily[0], completeness: 'unverified', completenessReason: 'source_changed' }),
      // A native row for a carried date becomes that date's counted value.
      { date: '2026-09-05', tokens: 120, finalized: true },
      { date: '2026-09-06', tokens: 200, estimatedCostUsd: 2.5, finalized: false },
    ]);
    expect(migrated).toMatchObject({ sourceScope: 'device-local', sourceId: 'codex:local-usage:device-1', sourceRevision: 'local-codex-v1' });
    expect(migrated.coveredDeviceIds).toBeUndefined();
    expect(migrated.hasConflict).toBeUndefined();
    expect(migrated.uncertainCoverage).toBeUndefined();
  });

  it('starts native Antigravity history beside an OpenUsage v1 "Across your Macs" document without counting it', () => {
    const combined: UsageHistorySnapshot = {
      ...previous, providerId: 'antigravity', sourceScope: 'combined', sourceId: 'antigravity:combined',
      sourceRevision: '2026-09-05T09:00:00.000Z',
    };
    const agy = buildHistorySnapshot({
      providerId: 'antigravity', periods: {}, sourceScope: 'device-local', sourceId: 'antigravity:local-usage:device-1',
      sourceRevision: 'local-antigravity-v1',
      daily: [{ date: '2026-09-05', tokens: 70, finalized: true }, { date: '2026-09-06', tokens: 30, finalized: false }],
    }, context);
    const migrated = mergeHistory(combined, agy);
    expect(migrated).toMatchObject({ providerId: 'antigravity', sourceScope: 'device-local', sourceRevision: 'local-antigravity-v1' });
    expect(migrated.daily).toEqual([
      expect.objectContaining({ ...previous.daily[0], completeness: 'unverified', completenessReason: 'source_changed' }),
      { date: '2026-09-05', tokens: 70, finalized: true },
      { date: '2026-09-06', tokens: 30, finalized: false },
    ]);
    // The carried combined day is evidence only: totals come from this Mac's native rows.
    expect(summarizeHistory(migrated, '30d', new Date('2026-09-06T12:00:00.000Z')).tokens).toBe(100);
    expect(mergeHistory(migrated, agy)).toEqual(migrated);
    // As a native source, a later scan that could not read 09-05 downgrades that settled day instead of keeping it final.
    const rescan = mergeHistory(migrated, { ...agy, daily: [{ date: '2026-09-06', tokens: 30, finalized: false }] }, undefined,
      { incompleteRanges: [{ from: '2026-09-05', to: '2026-09-05', reason: 'source_incomplete' }] });
    expect(rescan.daily.find((row) => row.date === '2026-09-05' && !row.carriedFrom))
      .toMatchObject({ tokens: 70, finalized: false, completeness: 'unverified' });
  });

  it('retains confirmed dates and cutover through partial then complete native observations', () => {
    const legacy = { ...previous, sourceScope: 'device-local' as const };
    const migrated = mergeHistory(legacy, native);
    const partial = mergeHistory(migrated, { ...native, sourceRevision: 'local-codex-v1-partial',
      syncedAt: '2026-09-08T10:00:00.000Z',
      daily: [{ date: '2026-09-06', tokens: 250, finalized: false },
        { date: '2026-09-07', tokens: 5, finalized: false }],
    });
    expect(partial.sourceId).toBe(migrated.sourceId);
    expect(partial.daily.slice(0, 2)).toEqual(migrated.daily.slice(0, 2));
    // The partial scan cannot replace the stored 09-06 value, but the day is now labelled partial.
    expect(partial.daily[2]).toEqual({ ...migrated.daily[2], completeness: 'partial', completenessReason: 'source_incomplete' });
    expect(partial.daily.at(-1)).toMatchObject({ date: '2026-09-07', tokens: 5, finalized: false });
    const completed = mergeHistory(partial, { ...native, syncedAt: '2026-09-08T10:00:00.000Z',
      daily: [{ date: '2026-09-06', tokens: 200, estimatedCostUsd: 2.5, finalized: true },
        { date: '2026-09-07', tokens: 50, finalized: true }],
    });
    expect(completed.sourceId).toBe(migrated.sourceId);
    expect(completed.sourceRevision).toBe('local-codex-v1');
    expect(completed.daily.slice(0, 2)).toEqual(migrated.daily.slice(0, 2));
    expect(completed.daily[2]).toEqual({ date: '2026-09-06', tokens: 200, estimatedCostUsd: 2.5, finalized: true });
    expect(completed.daily.at(-1)).toMatchObject({ date: '2026-09-07', tokens: 50, finalized: true });
  });

  describe('date-level completeness', () => {
    const legacyOpenDay: UsageHistorySnapshot = {
      ...previous, sourceScope: 'device-local', sourceRevision: 'openusage-legacy', syncedAt: '2026-09-05T10:00:00.000Z',
      daily: [
        { date: '2026-09-04', tokens: 50, estimatedCostUsd: 0.5, finalized: true },
        { date: '2026-09-05', tokens: 100, estimatedCostUsd: 1, finalized: false },
      ],
    };
    const nativeAt = (syncedAt: string, daily: UsageHistorySnapshot['daily']) => buildHistorySnapshot({
      providerId: 'codex', periods: {}, daily,
      sourceId: 'codex:local-usage:device-1', sourceRevision: 'local-codex-v1', sourceScope: 'device-local',
    }, { ...context, syncedAt });

    it('writes proven-complete days normally and keeps a partial day explicitly partial', () => {
      const merged = mergeHistory(legacyOpenDay, nativeAt('2026-09-08T04:00:00.000Z', [
        // A complete native count that agrees with the unsettled legacy value settles that day.
        { date: '2026-09-05', tokens: 100, estimatedCostUsd: 1, finalized: true },
        { date: '2026-09-06', tokens: 30, finalized: false, completeness: 'partial', completenessReason: 'source_incomplete' },
        { date: '2026-09-07', tokens: 70, estimatedCostUsd: 0.7, finalized: true },
      ]));
      // One partial day must not hold the whole provider back: the snapshot stays writable.
      expect(merged.sourceRevision).toBe('local-codex-v1');
      expect(merged.daily).toEqual([
        legacyOpenDay.daily[0],
        { date: '2026-09-05', tokens: 100, estimatedCostUsd: 1, finalized: true },
        { date: '2026-09-06', tokens: 30, finalized: false, completeness: 'partial', completenessReason: 'source_incomplete' },
        { date: '2026-09-07', tokens: 70, estimatedCostUsd: 0.7, finalized: true },
      ]);
      // A later complete observation settles the partial day and clears the marker.
      const settled = mergeHistory(merged, nativeAt('2026-09-09T04:00:00.000Z', [
        { date: '2026-09-06', tokens: 45, estimatedCostUsd: 0.45, finalized: true },
      ]));
      expect(settled.daily.find((item) => item.date === '2026-09-06')).toEqual({ date: '2026-09-06', tokens: 45, estimatedCostUsd: 0.45, finalized: true });
    });

    it('keeps an unverifiable legacy day untouched with a reason, never zero-filled and never finalized by elapsed time', () => {
      let stored = legacyOpenDay;
      const days = ['06', '07', '08', '09', '10', '11', '12', '13', '14', '15'];
      for (const [index, day] of days.entries()) {
        const merged = mergeHistory(stored, nativeAt(`2026-09-${day}T04:00:00.000Z`,
          days.slice(0, index + 1).map((seen) => ({ date: `2026-09-${seen}`, tokens: 10, finalized: seen !== day }))));
        expect(merged.sourceRevision).toBe('local-codex-v1');
        stored = merged;
      }
      // Ten days later the native collector still never observed 09-05: the legacy value and cost stay as synced.
      expect(stored.daily.find((item) => item.date === '2026-09-05')).toEqual({
        date: '2026-09-05', tokens: 100, estimatedCostUsd: 1, finalized: false,
        completeness: 'unverified', completenessReason: 'native_not_observed',
      });
      expect(stored.daily[0]).toEqual(legacyOpenDay.daily[0]);
      // Dates that no source reported are absent, not invented as zero.
      expect(stored.daily.map((item) => item.date)).toEqual(['2026-09-04', '2026-09-05', '2026-09-06', '2026-09-07',
        '2026-09-08', '2026-09-09', '2026-09-10', '2026-09-11', '2026-09-12', '2026-09-13', '2026-09-14', '2026-09-15']);
      expect(stored.daily.some((item) => item.tokens === 0)).toBe(false);
    });

    it('records a legacy/native mismatch as an unresolved conflict and keeps the synced cloud value', () => {
      // Native settles the legacy open day with a smaller count: neither number is proven, keep the cloud value.
      const smaller = mergeHistory(legacyOpenDay, nativeAt('2026-09-06T04:00:00.000Z', [
        { date: '2026-09-05', tokens: 90, estimatedCostUsd: 0.9, finalized: true },
        { date: '2026-09-06', tokens: 10, finalized: false },
      ]));
      expect(smaller.sourceRevision).toBe('local-codex-v1');
      expect(smaller.daily.find((item) => item.date === '2026-09-05')).toEqual({
        date: '2026-09-05', tokens: 100, estimatedCostUsd: 1, finalized: false,
        completeness: 'conflict', completenessReason: 'legacy_native_mismatch',
        conflict: {
          cloudSourceRevision: 'openusage-legacy',
          nativeTokens: 90, nativeEstimatedCostUsd: 0.9, nativeSourceRevision: 'local-codex-v1',
        },
      });
      // A larger native count is not adopted either: being larger does not make it correct.
      const larger = mergeHistory(legacyOpenDay, nativeAt('2026-09-06T04:00:00.000Z', [
        { date: '2026-09-05', tokens: 140, estimatedCostUsd: 1.4, finalized: true },
      ]));
      expect(larger.daily.find((item) => item.date === '2026-09-05')).toEqual({
        date: '2026-09-05', tokens: 100, estimatedCostUsd: 1, finalized: false,
        completeness: 'conflict', completenessReason: 'legacy_native_mismatch',
        conflict: {
          cloudSourceRevision: 'openusage-legacy',
          nativeTokens: 140, nativeEstimatedCostUsd: 1.4, nativeSourceRevision: 'local-codex-v1',
        },
      });
      // A settled legacy day that a complete native scan disagrees with is a conflict too, not a silent skip.
      const settledMismatch = mergeHistory(legacyOpenDay, nativeAt('2026-09-06T04:00:00.000Z', [
        { date: '2026-09-04', tokens: 80, finalized: true },
      ]));
      expect(settledMismatch.daily[0]).toEqual({
        date: '2026-09-04', tokens: 50, estimatedCostUsd: 0.5, finalized: true,
        completeness: 'conflict', completenessReason: 'legacy_native_mismatch',
        conflict: { cloudSourceRevision: 'openusage-legacy', nativeTokens: 80, nativeSourceRevision: 'local-codex-v1' },
      });
      // Re-observing the same disagreement is stable and keeps the original cloud provenance.
      const repeated = mergeHistory(smaller, nativeAt('2026-09-07T04:00:00.000Z', [
        { date: '2026-09-05', tokens: 90, estimatedCostUsd: 0.9, finalized: true },
      ]));
      expect(repeated.daily.find((item) => item.date === '2026-09-05')).toEqual(smaller.daily.find((item) => item.date === '2026-09-05'));
    });
  });

  it('does not let a bounded rescan replace a proven larger daily total', () => {
    const smaller = { ...native, daily: [{ date: '2026-09-06', tokens: 1, finalized: false }] };
    expect(mergeHistory(native, smaller).daily).toEqual(native.daily);
  });
});

describe('history source transitions (ported from #88)', () => {
  // A row kept across a source change stays in the document but is not counted for the new source.
  const carried = (row: UsageHistorySnapshot['daily'][number]) => ({ ...row, completeness: 'unverified', completenessReason: 'source_changed', carriedFrom: expect.stringMatching(/^[a-f0-9]{32}$/) });

  it('does not relabel combined history as local or double-count another Mac', () => {
    const old: UsageHistorySnapshot = { ...previous, sourceScope: 'combined', sourceId: 'codex:combined', coveredDeviceIds: ['device-1', 'device-2'] };
    const next: UsageHistorySnapshot = { ...previous, syncedAt: '2026-09-06T10:00:00.000Z', sourceScope: 'device-local', sourceId: 'codex:device-local:device-1', daily: [{ date: '2026-09-06', tokens: 5, finalized: false }] };
    const merged = mergeHistory(old, next);
    expect(merged.daily).toEqual([...old.daily.map(carried), ...next.daily]);
    expect(merged.coveredDeviceIds).toBeUndefined();
    const other: UsageHistorySnapshot = { ...next, deviceId: 'device-2', sourceId: 'codex:device-local:device-2', daily: [{ date: '2026-09-05', tokens: 60, finalized: true }] };
    const canonical = resolveCanonicalHistorySnapshots([merged, other], { now: new Date(next.syncedAt) });
    expect(canonical.flatMap((item) => item.daily).reduce((sum, day) => sum + day.tokens, 0)).toBe(65);
  });

  it.each(['sourceId', 'sourceScope', 'coveredDeviceIds'] as const)('keeps old rows uncounted when %s is removed', (key) => {
    const old: UsageHistorySnapshot = { ...previous, sourceId: 'source-a', sourceScope: 'combined', coveredDeviceIds: ['device-1'] };
    const next = { ...old, daily: [] };
    delete next[key];
    const merged = mergeHistory(old, next);
    expect(merged.daily).toEqual(old.daily.map(carried));
    expect(merged[key]).toBeUndefined();
  });

  it('preserves accumulated days when only source revision advances', () => {
    const next = { ...previous, sourceRevision: 'revision-2', daily: [] };
    expect(mergeHistory({ ...previous, sourceRevision: 'revision-1' }, next).daily).toEqual(previous.daily);
  });

  it('does not merge distinct coverage arrays with colliding comma-joined identities', () => {
    const old: UsageHistorySnapshot = { ...previous, sourceScope: 'combined', coveredDeviceIds: ['mac-a,mac-b', 'mac-c'] };
    const next: UsageHistorySnapshot = { ...old, coveredDeviceIds: ['mac-a', 'mac-b,mac-c'], daily: [] };
    expect(mergeHistory(old, next).daily).toEqual(old.daily.map(carried));
  });

  it('never drops synced days when the legacy source switches between one Mac and across Macs, and restores them on switch back', () => {
    const day = (offset: number) => shiftDateKey('2026-09-05', -offset);
    const rows = (count: number, tokens: number) => Array.from({ length: count }, (_, index) => ({ date: day(count - 1 - index), tokens, finalized: index < count - 1 }));
    const local: UsageHistorySnapshot = { ...previous, sourceScope: 'device-local', sourceId: 'codex:device-local:device-1', sourceRevision: 'r1',
      syncedAt: '2026-09-05T11:00:00.000Z', periods: {}, daily: rows(90, 10).map((row) => ({ ...row, finalized: true })) };
    const across: UsageHistorySnapshot = { ...local, sourceScope: 'combined', sourceId: 'codex:combined', coveredDeviceIds: ['device-1', 'device-2'],
      sourceRevision: 'r2', syncedAt: '2026-09-05T12:00:00.000Z', daily: rows(30, 25) };
    const now = new Date('2026-09-05T12:30:00.000Z');
    const switched = mergeHistory(local, across);
    expect(switched.daily).toHaveLength(90);
    expect(switched.daily.slice(0, 60)).toEqual(local.daily.slice(0, 60).map(carried));
    expect(switched.daily.slice(60)).toEqual(across.daily);
    expect(switched).toMatchObject({ sourceScope: 'combined', sourceId: 'codex:combined', coveredDeviceIds: ['device-1', 'device-2'] });
    // Days the new source does not report are kept but not counted as across-Macs usage.
    expect(summarizeHistory(switched, '90d', now).tokens).toBe(30 * 25);
    // A later sync of the same new source keeps the carried rows untouched.
    expect(mergeHistory(switched, { ...across, sourceRevision: 'r3', syncedAt: '2026-09-05T12:10:00.000Z' }).daily).toEqual(switched.daily);

    const back: UsageHistorySnapshot = { ...local, sourceRevision: 'r4', syncedAt: '2026-09-05T13:00:00.000Z', daily: rows(30, 11) };
    const restored = mergeHistory(switched, back);
    expect(restored.daily.slice(0, 60)).toEqual(local.daily.slice(0, 60));
    expect(restored.daily.slice(60)).toEqual(back.daily);
    expect(restored.coveredDeviceIds).toBeUndefined();
    expect(summarizeHistory(restored, '90d', now).tokens).toBe(60 * 10 + 30 * 11);
  });
});

describe('native history completeness after the handoff', () => {
  const context = { userId: 'alice', deviceId: 'device-1', syncedAt: '2026-09-04T10:00:00.000Z' };
  const nativeAt = (syncedAt: string, daily: UsageHistorySnapshot['daily']) => buildHistorySnapshot({
    providerId: 'codex', periods: {}, daily,
    sourceId: 'codex:local-usage:device-1', sourceRevision: 'local-codex-v1', sourceScope: 'device-local',
  }, { ...context, syncedAt });

  it('starts native history on a Mac whose cloud document is OpenUsage "Across your Macs" without coverage (production shape)', () => {
    const daysBack = (end: string, count: number) => Array.from({ length: count }, (_, index) => shiftDateKey(end, index - count + 1));
    // Production: combined, no coveredDeviceIds, 45 days, last synced 2026-10-28.
    const combined: UsageHistorySnapshot = {
      ...previous, sourceScope: 'combined', sourceId: 'codex:combined', sourceRevision: '2026-10-28T09:00:00.000Z',
      syncedAt: '2026-10-28T09:00:05.000Z', periods: { last30Days: { tokens: 45_000 } },
      daily: daysBack('2026-10-28', 45).map((date, index) => ({ date, tokens: 1_000, finalized: index < 44 })),
    };
    // Native: 40 days, overlapping the combined document's last 10 days, one partial day.
    const nativeDates = daysBack('2026-11-27', 40);
    const nativeRows = nativeDates.map((date) => date === '2026-11-10'
      ? { date, tokens: 30, finalized: false, completeness: 'partial' as const, completenessReason: 'source_incomplete' as const }
      : { date, tokens: 100, finalized: true });
    const first = mergeHistory(combined, nativeAt('2026-11-30T10:00:00.000Z', nativeRows));
    expect(first).toMatchObject({ sourceScope: 'device-local', sourceId: 'codex:local-usage:device-1', sourceRevision: 'local-codex-v1' });
    expect(first.coveredDeviceIds).toBeUndefined();
    // Every combined day is still in the document: 35 carried, 10 now counted from native rows.
    const carriedRows = first.daily.filter((day) => day.completenessReason === 'source_changed');
    expect(carriedRows.map((day) => day.date)).toEqual(daysBack('2026-10-18', 35));
    expect(carriedRows.every((day) => day.tokens === 1_000 && /^[a-f0-9]{32}$/.test(day.carriedFrom ?? ''))).toBe(true);
    expect(first.daily.filter((day) => day.completenessReason !== 'source_changed')).toEqual(nativeRows);
    expect(new Set(first.daily.map((day) => day.date)).size).toBe(first.daily.length);
    // Only native days count; nothing from the across-Macs document is counted as this Mac's usage.
    expect(summarizeHistory(first, '180d', new Date('2026-11-30T12:00:00.000Z')).tokens).toBe(39 * 100 + 30);
    expect(first.periods.last30Days?.tokens).toBe(nativeRows.filter((row) => row.date >= '2026-11-01').reduce((sum, row) => sum + row.tokens, 0));
    // The next hourly native run keeps carried rows untouched and does not throw.
    const next = mergeHistory(first, nativeAt('2026-11-30T11:00:00.000Z', nativeRows));
    expect(next.daily).toEqual(first.daily);
  });

  it('syncs proven-complete native days older than the legacy history', () => {
    const legacy: UsageHistorySnapshot = { ...previous, sourceScope: 'device-local' };
    const merged = mergeHistory(legacy, nativeAt('2026-09-06T04:00:00.000Z', [
      { date: '2026-08-01', tokens: 30, estimatedCostUsd: 0.3, finalized: true },
      { date: '2026-08-02', tokens: 7, finalized: false, completeness: 'partial', completenessReason: 'source_incomplete' },
      { date: '2026-09-04', tokens: 50, finalized: true },
    ]));
    expect(merged.daily.slice(0, 3)).toEqual([
      { date: '2026-08-01', tokens: 30, estimatedCostUsd: 0.3, finalized: true },
      { date: '2026-08-02', tokens: 7, finalized: false, completeness: 'partial', completenessReason: 'source_incomplete' },
      legacy.daily[0],
    ]);
    // A later native scan of those days is reconciled, not skipped.
    const again = mergeHistory(merged, nativeAt('2026-09-07T04:00:00.000Z', [{ date: '2026-08-02', tokens: 9, finalized: true }]));
    expect(again.daily.find((item) => item.date === '2026-08-02')).toMatchObject({ tokens: 7, completeness: 'conflict', conflict: { nativeTokens: 9 } });
  });

  it('records native rescan disagreements as conflicts and downgrades finalized days inside a new unreadable range', () => {
    const first = mergeHistory(undefined, nativeAt('2026-09-04T10:00:00.000Z', [
      { date: '2026-09-01', tokens: 120, finalized: true },
      { date: '2026-09-02', tokens: 50, finalized: true },
      { date: '2026-09-03', tokens: 50, estimatedCostUsd: 0.5, finalized: true },
    ]));
    const rescan = mergeHistory(first, nativeAt('2026-09-05T10:00:00.000Z', [
      { date: '2026-09-01', tokens: 100, finalized: true },
      { date: '2026-09-02', tokens: 70, finalized: true },
    ]), undefined, { incompleteRanges: [{ from: '2026-09-03', to: '2026-09-03', reason: 'source_incomplete' }] });
    expect(rescan.daily).toEqual([
      { date: '2026-09-01', tokens: 120, finalized: true, completeness: 'conflict', completenessReason: 'native_rescan_mismatch',
        conflict: { cloudSourceRevision: 'local-codex-v1', nativeTokens: 100, nativeSourceRevision: 'local-codex-v1' } },
      { date: '2026-09-02', tokens: 50, finalized: true, completeness: 'conflict', completenessReason: 'native_rescan_mismatch',
        conflict: { cloudSourceRevision: 'local-codex-v1', nativeTokens: 70, nativeSourceRevision: 'local-codex-v1' } },
      { date: '2026-09-03', tokens: 50, estimatedCostUsd: 0.5, finalized: false, completeness: 'unverified', completenessReason: 'source_incomplete' },
    ]);
    // A partial native row on a settled day downgrades it too, without replacing the synced value.
    const partialRow = mergeHistory(first, nativeAt('2026-09-05T10:00:00.000Z', [
      { date: '2026-09-02', tokens: 40, finalized: false, completeness: 'partial', completenessReason: 'source_coverage_unbounded' },
    ]));
    expect(partialRow.daily[1]).toEqual({ date: '2026-09-02', tokens: 50, finalized: false, completeness: 'unverified', completenessReason: 'source_coverage_unbounded' });
    // Once a complete scan agrees again, the days settle and the markers clear.
    const agreed = mergeHistory(rescan, nativeAt('2026-09-06T10:00:00.000Z', [
      { date: '2026-09-01', tokens: 120, finalized: true },
      { date: '2026-09-03', tokens: 50, estimatedCostUsd: 0.5, finalized: true },
    ]));
    expect(agreed.daily[0]).toEqual({ date: '2026-09-01', tokens: 120, finalized: true });
    expect(agreed.daily[2]).toEqual({ date: '2026-09-03', tokens: 50, estimatedCostUsd: 0.5, finalized: true });
  });
});
