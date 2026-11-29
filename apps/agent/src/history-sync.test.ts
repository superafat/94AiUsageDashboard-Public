import { describe, expect, it } from 'vitest';
import { resolveCanonicalHistorySnapshots, summarizeHistory, type UsageHistorySnapshot } from '@94ai/core';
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
      expect(canonical.length).toBeGreaterThanOrEqual(1);
      for (const item of canonical) {
        expect(item.hasConflict).toBe(true);
        expect(item.uncertainCoverage).toBe(true);
        expect(item.conflictReason).toBe('ambiguous_overlap');
      }
    });
  });
});
