import { describe, expect, it } from 'vitest';
import type { UsageHistorySnapshot, UsageSnapshot } from '@94ai/core';
import { historyForDisplay, isPartialHistory } from './history-display';

function snapshot(
  providerId: string,
  deviceId: string,
  syncedAt: string,
  daily: UsageHistorySnapshot['daily'],
  periods: UsageHistorySnapshot['periods'] = {},
): UsageHistorySnapshot {
  return {
    schemaVersion: 1,
    userId: 'alice',
    deviceId,
    providerId,
    syncedAt,
    currency: 'USD',
    periods,
    daily,
  };
}

function usage(providerId: string, deviceId: string): UsageSnapshot {
  return {
    schemaVersion: 1,
    userId: 'alice',
    deviceId,
    providerId,
    fetchedAt: '2026-09-23T01:10:00.000Z',
    syncedAt: '2026-09-23T01:10:05.000Z',
    expiresAt: '2026-09-23T01:15:00.000Z',
    stale: false,
    resources: {},
  };
}

const sharedFinalized = [
  { date: '2026-09-20', tokens: 100, estimatedCostUsd: 1, finalized: true },
  { date: '2026-09-21', tokens: 110, estimatedCostUsd: 1.1, finalized: true },
  { date: '2026-09-22', tokens: 120, estimatedCostUsd: 1.2, finalized: true },
] satisfies UsageHistorySnapshot['daily'];

describe('historyForDisplay', () => {
  it('collapses a replacement-device duplicate when verified replacement lineage is declared', () => {
    const older = snapshot('codex', 'device-old', '2026-09-23T00:10:00.000Z', [
      { date: '2026-09-18', tokens: 80, estimatedCostUsd: 0.8, finalized: true },
      { date: '2026-09-19', tokens: 90, estimatedCostUsd: 0.9, finalized: true },
      ...sharedFinalized,
      { date: '2026-09-23', tokens: 250, estimatedCostUsd: 2.5, finalized: false },
      { date: '2026-09-24', tokens: 999, finalized: false },
    ], { today: { tokens: 250, estimatedCostUsd: 2.5 } });
    const current = {
      ...snapshot('codex', 'device-new', '2026-09-23T01:10:00.000Z', [
        { date: '2026-09-20', tokens: 100, finalized: true },
        { date: '2026-09-21', tokens: 110, estimatedCostUsd: 1.1, finalized: true },
        { date: '2026-09-22', tokens: 120, estimatedCostUsd: 1.2, finalized: true },
        { date: '2026-09-23', tokens: 300, estimatedCostUsd: 3, finalized: false },
      ], { today: { tokens: 300, estimatedCostUsd: 3 } }),
      replacedDeviceId: 'device-old',
    };

    const items = historyForDisplay(
      [older, current],
      [usage('codex', 'device-new')],
      Date.parse('2026-09-23T01:11:00.000Z'),
    );

    expect(items).toHaveLength(1);
    const result = items[0];
    expect(result).toBeDefined();
    if (!result) throw new Error('Expected result');
    expect(result.deviceId).toBe('device-new');
    expect(result.periods.today).toEqual({ tokens: 300, estimatedCostUsd: 3 });
    expect(result.daily).toEqual([
      { date: '2026-09-18', tokens: 80, estimatedCostUsd: 0.8, finalized: true },
      { date: '2026-09-19', tokens: 90, estimatedCostUsd: 0.9, finalized: true },
      { date: '2026-09-20', tokens: 100, estimatedCostUsd: 1, finalized: true },
      { date: '2026-09-21', tokens: 110, estimatedCostUsd: 1.1, finalized: true },
      { date: '2026-09-22', tokens: 120, estimatedCostUsd: 1.2, finalized: true },
      { date: '2026-09-23', tokens: 300, estimatedCostUsd: 3, finalized: false },
    ]);
  });

  it('preserves an offline distinct Mac when overlapping finalized token history differs', () => {
    const current = snapshot('codex', 'device-new', '2026-09-23T01:10:00.000Z', [
      ...sharedFinalized,
      { date: '2026-09-23', tokens: 300, finalized: false },
    ]);
    const oldOtherMac = snapshot('codex', 'device-other', '2026-09-22T12:00:00.000Z', [
      { date: '2026-09-20', tokens: 30, finalized: true },
      { date: '2026-09-21', tokens: 40, finalized: true },
      { date: '2026-09-22', tokens: 50, finalized: true },
    ]);

    const items = historyForDisplay(
      [oldOtherMac, current],
      [usage('codex', 'device-new')],
      Date.parse('2026-09-23T01:11:00.000Z'),
    );

    expect(items).toHaveLength(2);
    expect(items.map((item) => item.deviceId)).toEqual(['device-new', 'device-other']);
  });

  it('preserves distinct history devices when no replacement lineage is declared', () => {
    const current = snapshot('codex', 'device-new', '2026-09-23T01:10:00.000Z', sharedFinalized);
    const ambiguous = snapshot('codex', 'device-old', '2026-09-22T12:00:00.000Z', sharedFinalized.slice(0, 2));

    const items = historyForDisplay(
      [ambiguous, current],
      [usage('codex', 'device-new')],
      Date.parse('2026-09-23T01:11:00.000Z'),
    );

    expect(items).toHaveLength(2);
  });

  it('keeps two currently active Macs separate for machine-local history', () => {
    const macA = snapshot('codex', 'device-a', '2026-09-23T01:10:00.000Z', [
      { date: '2026-09-23', tokens: 100, finalized: false },
    ]);
    const macB = snapshot('codex', 'device-b', '2026-09-23T01:10:00.000Z', [
      { date: '2026-09-23', tokens: 200, finalized: false },
    ]);

    const items = historyForDisplay(
      [macA, macB],
      [usage('codex', 'device-a'), usage('codex', 'device-b')],
      Date.parse('2026-09-23T01:11:00.000Z'),
    );

    expect(items).toHaveLength(2);
    expect(items.map((item) => item.deviceId)).toEqual(['device-a', 'device-b']);
  });

  it('collapses older history when replacement lineage is declared regardless of quota presence', () => {
    const nowMs = Date.parse('2026-09-23T01:11:00.000Z');
    const staleUsage = { ...usage('codex', 'device-old'), stale: true };
    const oldHistory = snapshot('codex', 'device-old', '2026-09-23T00:40:00.000Z', [
      ...sharedFinalized,
      { date: '2026-09-23', tokens: 250, finalized: false },
    ]);
    const freshHistory = {
      ...snapshot('codex', 'device-new', '2026-09-23T01:10:00.000Z', [
        ...sharedFinalized,
        { date: '2026-09-23', tokens: 300, finalized: false },
      ]),
      replacedDeviceId: 'device-old',
    };

    const items = historyForDisplay([oldHistory, freshHistory], [staleUsage], nowMs);

    expect(items).toHaveLength(1);
    expect(items[0]?.deviceId).toBe('device-new');
  });

  it('keeps multiple history devices separate without quota identity when no replacement declared', () => {
    const nowMs = Date.parse('2026-09-23T01:05:00.000Z');
    const macA = snapshot('codex', 'device-a', '2026-09-23T01:02:00.000Z', [
      { date: '2026-09-23', tokens: 100, finalized: false },
    ]);
    const macB = snapshot('codex', 'device-b', '2026-09-23T01:03:00.000Z', [
      { date: '2026-09-23', tokens: 200, finalized: false },
    ]);

    const items = historyForDisplay([macA, macB], [], nowMs);

    expect(items).toHaveLength(2);
    expect(items.map((item) => item.deviceId)).toEqual(['device-a', 'device-b']);
  });

  it('keeps account-scoped provider IDs independent', () => {
    const items = historyForDisplay([
      snapshot('codex@personal', 'device-1', '2026-09-23T01:00:00.000Z', []),
      snapshot('codex@work', 'device-2', '2026-09-23T01:00:00.000Z', []),
    ]);

    expect(items.map((item) => item.providerId)).toEqual(['codex@personal', 'codex@work']);
  });
});

describe('isPartialHistory', () => {
  it.each(['codex', 'claude', 'antigravity'])('recognizes a partial native %s scan', (provider) => {
    const item = snapshot(provider, 'mac', '2026-09-23T01:00:00.000Z', []);
    expect(isPartialHistory({ ...item, sourceRevision: `local-${provider}-v1-partial` })).toBe(true);
    expect(isPartialHistory({ ...item, sourceRevision: `local-${provider}-v1` })).toBe(false);
  });
});
