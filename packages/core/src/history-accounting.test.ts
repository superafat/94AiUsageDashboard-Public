import { describe, expect, it } from 'vitest';
import {
  resolveCanonicalHistorySnapshots,
  parseUsageHistorySnapshot,
  summarizeHistory,
  type DailyUsageAggregate,
  type UsageHistorySnapshot,
} from './index';

const now = new Date('2026-09-23T02:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();
const day = (date: string, tokens: number, estimatedCostUsd?: number, finalized = true): DailyUsageAggregate => ({
  date,
  tokens,
  finalized,
  ...(estimatedCostUsd === undefined ? {} : { estimatedCostUsd }),
});

const shared = () => [day('2026-09-20', 100, 1), day('2026-09-21', 110, 1.1), day('2026-09-22', 120, 1.2)];
const zeros = () => ['2026-09-20', '2026-09-21', '2026-09-22'].map((date) => day(date, 0, 0));

function makeHistory(deviceId: string, daily: DailyUsageAggregate[], options: Partial<UsageHistorySnapshot> = {}): UsageHistorySnapshot {
  return {
    schemaVersion: 1,
    userId: 'alice',
    deviceId,
    providerId: 'codex',
    syncedAt: iso(now.getTime() - 60_000),
    currency: 'USD',
    periods: {},
    daily,
    ...options,
  };
}

describe('resolveCanonicalHistorySnapshots', () => {
  it('preserves single history unchanged', () => {
    const h = makeHistory('one', shared());
    expect(resolveCanonicalHistorySnapshots([h], { now })).toEqual([h]);
  });

  it('does not combine native logs across devices without known replacement lineage', () => {
    const a = makeHistory('a', shared(), { sourceScope: 'device-local', sourceRevision: 'local-codex-v1' });
    const b = makeHistory('b', shared(), { sourceScope: 'device-local', sourceRevision: 'local-codex-v1' });
    // Every date is reported by both devices, so every date is excluded from both (no double counting).
    const unresolved = resolveCanonicalHistorySnapshots([a, b], { now });
    const sharedDates = shared().map((d) => d.date);
    expect(unresolved).toEqual([
      expect.objectContaining({ deviceId: 'a', conflictReason: 'ambiguous_overlap', ambiguousOverlapDates: sharedDates, daily: [], periods: {} }),
      expect.objectContaining({ deviceId: 'b', conflictReason: 'ambiguous_overlap', ambiguousOverlapDates: sharedDates, daily: [], periods: {} }),
    ]);
    expect(unresolved.every((r) => !r.hasConflict && !r.uncertainCoverage)).toBe(true);
    expect(unresolved.reduce((sum, r) => sum + summarizeHistory(r, '7d', now).tokens, 0)).toBe(0);
    const successor = { ...b, replacedDeviceId: 'a' };
    expect(resolveCanonicalHistorySnapshots([a, successor], { now })).toEqual([
      expect.objectContaining({ deviceId: 'b', daily: shared() }),
    ]);
  });

  it('resolves native Antigravity history per date like the other native readers', () => {
    const agy = (deviceId: string, daily: DailyUsageAggregate[]) => makeHistory(deviceId, daily,
      { providerId: 'antigravity', sourceScope: 'device-local', sourceRevision: 'local-antigravity-v1' });
    const resolved = resolveCanonicalHistorySnapshots([
      agy('a', [day('2026-09-20', 100), day('2026-09-21', 5)]),
      agy('b', [day('2026-09-21', 5), day('2026-09-22', 7)]),
    ], { now });
    expect(resolved.map((item) => [item.deviceId, item.daily.map((row) => row.date), item.ambiguousOverlapDates])).toEqual([
      ['a', ['2026-09-20'], ['2026-09-21']],
      ['b', ['2026-09-22'], ['2026-09-21']],
    ]);
  });

  it('keeps distinct provider and account-scoped IDs separate', () => {
    const a = makeHistory('a', shared(), { providerId: 'codex@personal' });
    const b = makeHistory('b', shared(), { providerId: 'codex@work' });
    const result = resolveCanonicalHistorySnapshots([a, b], { now });
    expect(result).toHaveLength(2);
    expect(result.map((r) => r.providerId)).toEqual(['codex@personal', 'codex@work']);
  });

  it('strictly isolates cross-user history inputs without merging', () => {
    const a = makeHistory('a', shared(), { userId: 'alice' });
    const b = makeHistory('b', shared(), { userId: 'bob' });
    const result = resolveCanonicalHistorySnapshots([a, b], { now });
    expect(result).toHaveLength(2);
    expect(result.map((r) => r.userId)).toEqual(['alice', 'bob']);
  });

  it('keeps source identity tuple boundaries distinct for delimiter-bearing IDs', () => {
    const a = makeHistory('a', shared(), { sourceScope: 'device-local', sourceId: 'source:revision', sourceRevision: 'one' });
    const b = makeHistory('b', shared(), { sourceScope: 'device-local', sourceId: 'source', sourceRevision: 'revision:one' });
    const result = resolveCanonicalHistorySnapshots([a, b].map(parseUsageHistorySnapshot), { now });
    expect(result).toHaveLength(2);
    expect(result.map(r => r.deviceId).sort()).toEqual(['a', 'b']);
    expect(result.every(r => !r.hasConflict)).toBe(true);
  });

  it('does not deduplicate different tenants with delimiter-colliding source identities', () => {
    const a = makeHistory('a', shared(), { userId: 'alice:codex', providerId: 'work', sourceId: 'source', sourceRevision: 'one' });
    const b = makeHistory('b', shared(), { userId: 'alice', providerId: 'codex:work', sourceId: 'source', sourceRevision: 'one' });
    const result = resolveCanonicalHistorySnapshots([a, b].map(parseUsageHistorySnapshot), { now });
    expect(result).toHaveLength(2);
    expect(result.map(r => [r.userId, r.providerId])).toEqual(expect.arrayContaining([['alice:codex', 'work'], ['alice', 'codex:work']]));
  });

  it('isolates delimiter-colliding tenant partitions during account-wide folding', () => {
    const a = makeHistory('a', shared(), { userId: 'alice::codex', providerId: 'work', sourceScope: 'account-wide' });
    const b = makeHistory('b', shared(), { userId: 'alice', providerId: 'codex::work', sourceScope: 'account-wide' });
    const result = resolveCanonicalHistorySnapshots([a, b].map(parseUsageHistorySnapshot), { now });
    expect(result).toHaveLength(2);
    expect(result.map(r => [r.userId, r.providerId])).toEqual(expect.arrayContaining([['alice::codex', 'work'], ['alice', 'codex::work']]));
  });

  it.each([true, false])('keeps disjoint comma-bearing combined cohorts additive with source metadata %s', metadata => {
    const source = metadata ? { sourceId: 'codex:combined', sourceRevision: 'one' } : {};
    const a = makeHistory('collector-a', shared(), { sourceScope: 'combined', coveredDeviceIds: ['mac-a,mac-b', 'mac-c'], ...source });
    const b = makeHistory('collector-b', shared(), { sourceScope: 'combined', coveredDeviceIds: ['mac-a', 'mac-b,mac-c'], ...source });
    const result = resolveCanonicalHistorySnapshots([a, b].map(parseUsageHistorySnapshot), { now });
    expect(result).toHaveLength(2);
    expect(result.every(r => !r.hasConflict)).toBe(true);
    expect(result.reduce((sum, r) => sum + summarizeHistory(r, '7d', now).tokens, 0)).toBe(660);
  });

  it('is idempotent under duplicate snapshots and callbacks', () => {
    const a = makeHistory('a', shared());
    const once = resolveCanonicalHistorySnapshots([a], { now });
    const twice = resolveCanonicalHistorySnapshots([a, structuredClone(a)], { now });
    expect(twice).toEqual(once);
  });

  it('keeps two independent Macs separate even if they share zero-token dates', () => {
    const a = makeHistory('active-a', [...zeros(), day('2026-09-23', 200, 2, false)]);
    const b = makeHistory('offline-b', [...zeros(), day('2026-09-23', 100, 1, false)]);
    const result = resolveCanonicalHistorySnapshots([a, b], { now });
    expect(result).toHaveLength(2);
    const totalTokens = result.reduce((sum, item) => sum + summarizeHistory(item, '7d', now).tokens, 0);
    expect(totalTokens).toBe(300);
  });

  it('collapses an older device when verified replacement lineage is declared', () => {
    const older = makeHistory('old-dev', [
      day('2026-09-18', 80, 0.8),
      day('2026-09-19', 90, 0.9),
      ...shared(),
    ]);
    const current = makeHistory('new-dev', [
      ...shared(),
      day('2026-09-23', 300, 3, false),
    ], {
      replacedDeviceId: 'old-dev',
    });

    const result = resolveCanonicalHistorySnapshots([older, current], { now });
    expect(result).toHaveLength(1);
    expect(result[0]!.deviceId).toBe('new-dev');
    expect(result[0]!.daily.map((d) => d.date)).toEqual([
      '2026-09-18', '2026-09-19', '2026-09-20', '2026-09-21', '2026-09-22', '2026-09-23',
    ]);
  });

  it('does not sum across collectors when upstream history is combined (Across-your-Macs)', () => {
    const a = makeHistory('mac-1', [...shared(), day('2026-09-23', 300, 3, false)], { sourceScope: 'combined' });
    const b = makeHistory('mac-2', structuredClone(a.daily), { sourceScope: 'combined' });
    const result = resolveCanonicalHistorySnapshots([a, b], { now });
    expect(result).toHaveLength(1);
    expect(summarizeHistory(result[0]!, '7d', now).tokens).toBe(630);
  });

  it('subsumes local history into combined history when both are reported for the same account and covered by combined', () => {
    const combined = makeHistory('mac-1', [...shared(), day('2026-09-23', 300, 3, false)], {
      sourceScope: 'combined',
      coveredDeviceIds: ['mac-1', 'mac-2'],
    });
    const local = makeHistory('mac-2', [day('2026-09-23', 100, 1, false)], { sourceScope: 'device-local' });
    const result = resolveCanonicalHistorySnapshots([combined, local], { now });
    expect(result).toHaveLength(1);
    expect(result[0]!.sourceScope).toBe('combined');
  });

  it('bounds replacement output strictly to 180 days', () => {
    const final = Date.parse('2026-09-22T12:00:00.000Z');
    const series = (end: number) => Array.from({ length: 180 }, (_, i) =>
      day(iso(end - (179 - i) * 86_400_000).slice(0, 10), 100, 1),
    );
    const a = makeHistory('a', series(final), { replacedDeviceId: 'b' });
    const b = makeHistory('b', series(final - 177 * 86_400_000), { syncedAt: iso(now.getTime() - 177 * 86_400_000) });
    const result = resolveCanonicalHistorySnapshots([a, b], { now });
    expect(result).toHaveLength(1);
    expect(result[0]!.daily.length).toBeLessThanOrEqual(180);
  });

  it('recomputes 30d period cost when replacement backfills daily rows', () => {
    const a = makeHistory('a', shared(), {
      periods: { last30Days: { tokens: 330, estimatedCostUsd: 3.3 } },
      replacedDeviceId: 'b',
    });
    const b = makeHistory('b', [day('2026-09-19', 1000, 10), ...shared()]);
    const result = resolveCanonicalHistorySnapshots([a, b], { now });
    const summary = summarizeHistory(result[0]!, '30d', now);
    expect(summary.tokens).toBe(1330);
    expect(summary.estimatedCostUsd).toBeCloseTo(13.3);
  });

  it('does not fill unknown cost on current row from unfinalized old row', () => {
    const a = makeHistory('a', [...shared(), day('2026-09-23', 200, undefined, false)], { replacedDeviceId: 'b' });
    const b = makeHistory('b', [...shared(), day('2026-09-23', 200, 99, false)]);
    const result = resolveCanonicalHistorySnapshots([a, b], { now });
    const targetDay = result[0]!.daily.find((d) => d.date === '2026-09-23');
    expect(targetDay?.estimatedCostUsd).toBeUndefined();
  });
  it('counts once when two collectors observe the same account-wide Cursor history', () => {
    const macA = makeHistory('mac-a', [...shared(), day('2026-09-23', 500, 5, false)], {
      providerId: 'cursor',
      sourceScope: 'account-wide',
      sourceId: 'cursor:account-wide',
      sourceRevision: '2026-09-23T01:00:00.000Z',
    });
    const macB = makeHistory('mac-b', [...shared(), day('2026-09-23', 500, 5, false)], {
      providerId: 'cursor',
      sourceScope: 'account-wide',
      sourceId: 'cursor:account-wide',
      sourceRevision: '2026-09-23T01:00:00.000Z',
      syncedAt: iso(now.getTime() - 30_000), // slightly later sync
    });

    const result = resolveCanonicalHistorySnapshots([macA, macB], { now });
    expect(result).toHaveLength(1);
    expect(result[0]!.sourceScope).toBe('account-wide');
    expect(summarizeHistory(result[0]!, '7d', now).tokens).toBe(830);
  });

  it('keeps two independent Codex device-local histories with identical fetchedAt additive', () => {
    const fetchedAt = '2026-09-23T01:00:00.000Z';
    const macA = makeHistory('mac-a', [day('2026-09-23', 200, 2, false)], {
      providerId: 'codex',
      sourceScope: 'device-local',
      sourceId: 'codex:device-local:mac-a',
      sourceRevision: fetchedAt,
    });
    const macB = makeHistory('mac-b', [day('2026-09-23', 100, 1, false)], {
      providerId: 'codex',
      sourceScope: 'device-local',
      sourceId: 'codex:device-local:mac-b',
      sourceRevision: fetchedAt,
    });

    const result = resolveCanonicalHistorySnapshots([macA, macB], { now });
    expect(result).toHaveLength(2);
    const totalTokens = result.reduce((sum, item) => sum + summarizeHistory(item, '7d', now).tokens, 0);
    expect(totalTokens).toBe(300);
  });

  it('remains idempotent when the same verified dataset revision is delivered twice', () => {
    const rev = '2026-09-23T01:00:00.000Z';
    const original = makeHistory('mac-a', shared(), {
      providerId: 'codex',
      sourceScope: 'device-local',
      sourceId: 'codex:device-local:mac-a',
      sourceRevision: rev,
    });
    const duplicate = makeHistory('mac-a', shared(), {
      providerId: 'codex',
      sourceScope: 'device-local',
      sourceId: 'codex:device-local:mac-a',
      sourceRevision: rev,
      syncedAt: iso(now.getTime() - 10_000),
    });

    const result = resolveCanonicalHistorySnapshots([original, duplicate], { now });
    expect(result).toHaveLength(1);
    expect(summarizeHistory(result[0]!, '7d', now).tokens).toBe(330);
  });

  it('refuses to collapse candidate history when lineage is unverified', () => {
    const older = makeHistory('fake-predecessor', [day('2026-09-19', 100, 1)]);
    const current = makeHistory('new-dev', shared(), {
      lineage: {
        predecessorDeviceIds: ['fake-predecessor'],
        unverified: true,
      },
    });

    const result = resolveCanonicalHistorySnapshots([older, current], { now });
    expect(result).toHaveLength(2);
    const totalTokens = result.reduce((sum, item) => sum + summarizeHistory(item, '7d', now).tokens, 0);
    expect(totalTokens).toBe(430);
  });

  it('subsumes device-local snapshot when account-wide snapshot is also reported', () => {
    const accountWide = makeHistory('mac-1', [...shared(), day('2026-09-23', 500, 5, false)], {
      providerId: 'cursor',
      sourceScope: 'account-wide',
    });
    const staleLocal = makeHistory('mac-2', [day('2026-09-23', 200, 2, false)], {
      providerId: 'cursor',
      sourceScope: 'device-local',
    });

    const result = resolveCanonicalHistorySnapshots([accountWide, staleLocal], { now });
    expect(result).toHaveLength(1);
    expect(result[0]!.sourceScope).toBe('account-wide');
    expect(summarizeHistory(result[0]!, '7d', now).tokens).toBe(830);
  });

  it('preserves distinct devices with unknown sourceScope without guessing', () => {
    const a = makeHistory('mac-1', shared(), { providerId: 'copilot', sourceScope: 'unknown' });
    const b = makeHistory('mac-2', shared(), { providerId: 'copilot', sourceScope: 'unknown' });

    const result = resolveCanonicalHistorySnapshots([a, b], { now });
    expect(result).toHaveLength(2);
    expect(result[0]!.sourceScope).toBe('unknown');
    expect(result[1]!.sourceScope).toBe('unknown');
  });

  it('combined(mac-a, mac-b) + local(mac-c) => combined counts once and independent local mac-c remains additive', () => {
    const combined = makeHistory('mac-a', [...shared(), day('2026-09-23', 500, 5, false)], {
      providerId: 'claude',
      sourceScope: 'combined',
      coveredDeviceIds: ['mac-a', 'mac-b'],
    });
    const subsumedB = makeHistory('mac-b', [day('2026-09-23', 200, 2, false)], {
      providerId: 'claude',
      sourceScope: 'device-local',
    });
    const independentC = makeHistory('mac-c', [day('2026-09-23', 100, 1, false)], {
      providerId: 'claude',
      sourceScope: 'device-local',
    });

    const result = resolveCanonicalHistorySnapshots([combined, subsumedB, independentC], { now });
    expect(result).toHaveLength(2);
    const combinedResult = result.find((r) => r.deviceId === 'mac-a')!;
    const localCResult = result.find((r) => r.deviceId === 'mac-c')!;
    expect(combinedResult).toBeDefined();
    expect(combinedResult.sourceScope).toBe('combined');
    expect(localCResult).toBeDefined();
    expect(localCResult.sourceScope).toBe('device-local');
    const totalTokens = result.reduce((sum, item) => sum + summarizeHistory(item, '7d', now).tokens, 0);
    expect(totalTokens).toBe(830 + 100);
  });

  it('combined + unknown overlap excludes the shared date from both and counts the rest without double counting', () => {
    const combined = makeHistory('mac-a', shared(), {
      providerId: 'claude',
      sourceScope: 'combined',
      coveredDeviceIds: ['mac-a', 'mac-b'],
    });
    const legacyUnknown = makeHistory('mac-unknown', [day('2026-09-22', 999, 9.99), day('2026-09-23', 100, 1, false)], {
      providerId: 'claude',
      sourceScope: 'unknown',
    });

    const result = resolveCanonicalHistorySnapshots([combined, legacyUnknown], { now });
    expect(result).toHaveLength(2);
    for (const snap of result) {
      expect(snap.hasConflict).toBeUndefined();
      expect(snap.uncertainCoverage).toBeUndefined();
      expect(snap.conflictReason).toBe('ambiguous_overlap');
      expect(snap.ambiguousOverlapDates).toEqual(['2026-09-22']);
      expect(snap.daily.some((d) => d.date === '2026-09-22')).toBe(false);
    }
    // 09-20 (100) + 09-21 (110) from combined, 09-23 (100) from unknown; 09-22 counted from neither.
    expect(result.reduce((sum, r) => sum + summarizeHistory(r, '7d', now).tokens, 0)).toBe(310);
  });

  it('combined without declared coverage encountering other locals counts unique dates and excludes shared ones', () => {
    const combined = makeHistory('mac-a', shared(), {
      providerId: 'claude',
      sourceScope: 'combined',
    });
    const localB = makeHistory('mac-b', [day('2026-09-22', 120, 1.2), day('2026-09-23', 100, 1, false)], {
      providerId: 'claude',
      sourceScope: 'device-local',
    });

    const result = resolveCanonicalHistorySnapshots([combined, localB], { now });
    expect(result).toHaveLength(2);
    for (const snap of result) {
      expect(snap.hasConflict).toBeUndefined();
      expect(snap.uncertainCoverage).toBeUndefined();
      expect(snap.conflictReason).toBe('ambiguous_overlap');
      expect(snap.ambiguousOverlapDates).toEqual(['2026-09-22']);
    }
    expect(result.reduce((sum, r) => sum + summarizeHistory(r, '7d', now).tokens, 0)).toBe(100 + 110 + 100);
  });

  it('partial coverage (one combined declares coverage, another does not) resolves per date', () => {
    const declared = makeHistory('mac-a', [day('2026-09-20', 100, 1), day('2026-09-21', 110, 1.1)], {
      providerId: 'claude',
      sourceScope: 'combined',
      coveredDeviceIds: ['mac-a', 'mac-b'],
    });
    const coveredLocal = makeHistory('mac-b', [day('2026-09-21', 999, 9.99)], { providerId: 'claude', sourceScope: 'device-local' });
    const undeclared = makeHistory('mac-c', [day('2026-09-21', 50, 0.5), day('2026-09-22', 70, 0.7)], { providerId: 'claude', sourceScope: 'combined' });

    const result = resolveCanonicalHistorySnapshots([declared, coveredLocal, undeclared], { now });
    // mac-b is inside the declared cohort and is dropped; 09-21 is shared by mac-a and mac-c and counted from neither.
    expect(result.map((r) => r.deviceId)).toEqual(['mac-a', 'mac-c']);
    expect(result.every((r) => r.ambiguousOverlapDates?.join() === '2026-09-21')).toBe(true);
    expect(result.reduce((sum, r) => sum + summarizeHistory(r, '7d', now).tokens, 0)).toBe(100 + 70);
  });

  it('retains multiple distinct non-overlapping combined cohorts additively', () => {
    const cohort1 = makeHistory('mac-1', [day('2026-09-23', 100, 1, false)], {
      providerId: 'codex',
      sourceScope: 'combined',
      coveredDeviceIds: ['mac-1', 'mac-2'],
    });
    const cohort2 = makeHistory('mac-3', [day('2026-09-23', 200, 2, false)], {
      providerId: 'codex',
      sourceScope: 'combined',
      coveredDeviceIds: ['mac-3', 'mac-4'],
    });

    const result = resolveCanonicalHistorySnapshots([cohort1, cohort2], { now });
    expect(result).toHaveLength(2);
    expect(result.some((r) => r.deviceId === 'mac-1')).toBe(true);
    expect(result.some((r) => r.deviceId === 'mac-3')).toBe(true);
    expect(result.every((r) => !r.hasConflict && !r.uncertainCoverage)).toBe(true);
  });

  it('cohort [mac-a, mac-b] and cohort [mac-c, mac-d] with same provider and same sourceRevision remain additive without conflict', () => {
    const rev = '2026-09-23T10:00:00.000Z';
    const cohort1 = makeHistory('mac-a', [day('2026-09-23', 100, 1, false)], {
      providerId: 'codex',
      sourceScope: 'combined',
      sourceId: 'codex:combined',
      sourceRevision: rev,
      coveredDeviceIds: ['mac-a', 'mac-b'],
    });
    const cohort2 = makeHistory('mac-c', [day('2026-09-23', 200, 2, false)], {
      providerId: 'codex',
      sourceScope: 'combined',
      sourceId: 'codex:combined',
      sourceRevision: rev, // same sourceRevision as cohort1!
      coveredDeviceIds: ['mac-c', 'mac-d'],
    });

    const result = resolveCanonicalHistorySnapshots([cohort1, cohort2], { now });
    expect(result).toHaveLength(2);
    expect(result.some((r) => r.deviceId === 'mac-a')).toBe(true);
    expect(result.some((r) => r.deviceId === 'mac-c')).toBe(true);
    expect(result.every((r) => !r.hasConflict && !r.uncertainCoverage)).toBe(true);

    const totalTokens = result.reduce((sum, r) => sum + summarizeHistory(r, '7d', now).tokens, 0);
    expect(totalTokens).toBe(300);
  });

  it('surfaces ambiguous_overlap dates when distinct combined cohorts overlap in coveredDeviceIds', () => {
    const cohort1 = makeHistory('mac-1', [day('2026-09-22', 40, 0.4), day('2026-09-23', 100, 1, false)], {
      providerId: 'codex',
      sourceScope: 'combined',
      coveredDeviceIds: ['mac-1', 'mac-2'],
    });
    const cohort2 = makeHistory('mac-2', [day('2026-09-23', 200, 2, false)], {
      providerId: 'codex',
      sourceScope: 'combined',
      coveredDeviceIds: ['mac-2', 'mac-3'], // mac-2 is in both cohorts!
    });

    const result = resolveCanonicalHistorySnapshots([cohort1, cohort2], { now });
    expect(result).toHaveLength(2);
    for (const snap of result) {
      expect(snap.hasConflict).toBeUndefined();
      expect(snap.uncertainCoverage).toBeUndefined();
      expect(snap.conflictReason).toBe('ambiguous_overlap');
      expect(snap.ambiguousOverlapDates).toEqual(['2026-09-23']);
    }
    // 09-23 is reported by both cohorts and counted from neither; 09-22 only by cohort1.
    expect(result.reduce((sum, r) => sum + summarizeHistory(r, '7d', now).tokens, 0)).toBe(40);
  });

  it('account-wide migration + older legacy coverage backfills older non-overlapping finalized daily entries without double-counting', () => {
    const recentDays = [
      day('2026-09-21', 100, 1),
      day('2026-09-22', 100, 1),
      day('2026-09-23', 200, 2, false),
    ];
    const accountWide = makeHistory('mac-current', recentDays, {
      providerId: 'cursor',
      sourceScope: 'account-wide',
    });

    const legacyDays = [
      day('2026-09-18', 30, 0.3),
      day('2026-09-19', 40, 0.4),
      day('2026-09-20', 50, 0.5),
      day('2026-09-21', 999, 9.99),
    ];
    const legacyLocal = makeHistory('mac-legacy', legacyDays, {
      providerId: 'cursor',
      sourceScope: 'device-local',
      syncedAt: iso(now.getTime() - 86_400_000),
    });

    const result = resolveCanonicalHistorySnapshots([accountWide, legacyLocal], { now });
    expect(result).toHaveLength(1);
    const canonical = result[0]!;
    expect(canonical.sourceScope).toBe('account-wide');
    const dates = canonical.daily.map((d) => d.date);
    expect(dates).toEqual(['2026-09-18', '2026-09-19', '2026-09-20', '2026-09-21', '2026-09-22', '2026-09-23']);
    const sep21 = canonical.daily.find((d) => d.date === '2026-09-21')!;
    expect(sep21.tokens).toBe(100);
    expect(summarizeHistory(canonical, '7d', now).tokens).toBe(520);
  });

  describe('same sourceId + sourceRevision conflict detection', () => {
    const rev = '2026-09-23T01:00:00.000Z';
    const sourceId = 'codex:device-local:shared';

    it('detects conflict on token difference and returns empty daily/periods with costComplete: false', () => {
      const snapA = makeHistory('mac-1', [day('2026-09-23', 200, 2, false)], {
        providerId: 'codex',
        sourceId,
        sourceRevision: rev,
      });
      const snapB = makeHistory('mac-2', [day('2026-09-23', 300, 2, false)], {
        providerId: 'codex',
        sourceId,
        sourceRevision: rev,
      });

      const result = resolveCanonicalHistorySnapshots([snapA, snapB], { now });
      expect(result).toHaveLength(1);
      expect(result[0]!.hasConflict).toBe(true);
      expect(result[0]!.conflictReason).toBe('payload_mismatch');
      expect(result[0]!.daily).toEqual([]);
      expect(result[0]!.periods).toEqual({});
      const summary = summarizeHistory(result[0]!, '7d', now);
      expect(summary.tokens).toBe(0);
      expect(summary.costComplete).toBe(false);
    });

    it('detects conflict on cost difference', () => {
      const snapA = makeHistory('mac-1', [day('2026-09-23', 200, 2, false)], {
        providerId: 'codex',
        sourceId,
        sourceRevision: rev,
      });
      const snapB = makeHistory('mac-2', [day('2026-09-23', 200, 5, false)], {
        providerId: 'codex',
        sourceId,
        sourceRevision: rev,
      });

      const result = resolveCanonicalHistorySnapshots([snapA, snapB], { now });
      expect(result).toHaveLength(1);
      expect(result[0]!.hasConflict).toBe(true);
      expect(result[0]!.conflictReason).toBe('payload_mismatch');
    });

    it('detects conflict on daily coverage difference', () => {
      const snapA = makeHistory('mac-1', [day('2026-09-22', 100, 1), day('2026-09-23', 200, 2, false)], {
        providerId: 'codex',
        sourceId,
        sourceRevision: rev,
      });
      const snapB = makeHistory('mac-2', [day('2026-09-23', 200, 2, false)], {
        providerId: 'codex',
        sourceId,
        sourceRevision: rev,
      });

      const result = resolveCanonicalHistorySnapshots([snapA, snapB], { now });
      expect(result).toHaveLength(1);
      expect(result[0]!.hasConflict).toBe(true);
      expect(result[0]!.conflictReason).toBe('payload_mismatch');
    });

    it('detects conflict when coveredDeviceIds differ under same sourceId + sourceRevision', () => {
      const snapA = makeHistory('mac-1', [day('2026-09-23', 200, 2, false)], {
        providerId: 'codex',
        sourceId,
        sourceRevision: rev,
        coveredDeviceIds: ['mac-1', 'mac-2'],
      });
      const snapB = makeHistory('mac-2', [day('2026-09-23', 200, 2, false)], {
        providerId: 'codex',
        sourceId,
        sourceRevision: rev,
        coveredDeviceIds: ['mac-1', 'mac-3'], // different coveredDeviceIds!
      });

      const result = resolveCanonicalHistorySnapshots([snapA, snapB], { now });
      expect(result).toHaveLength(1);
      expect(result[0]!.hasConflict).toBe(true);
      expect(result[0]!.conflictReason).toBe('payload_mismatch');
    });

    it('detects conflict when sourceScope differs under same sourceId + sourceRevision', () => {
      const snapA = makeHistory('mac-1', [day('2026-09-23', 200, 2, false)], {
        providerId: 'codex',
        sourceId,
        sourceRevision: rev,
        sourceScope: 'device-local',
      });
      const snapB = makeHistory('mac-2', [day('2026-09-23', 200, 2, false)], {
        providerId: 'codex',
        sourceId,
        sourceRevision: rev,
        sourceScope: 'unknown',
      });

      const result = resolveCanonicalHistorySnapshots([snapA, snapB], { now });
      expect(result).toHaveLength(1);
      expect(result[0]!.hasConflict).toBe(true);
      expect(result[0]!.conflictReason).toBe('payload_mismatch');
    });

    it('is invariant under arrival order ([a, b] vs [b, a])', () => {
      const snapA = makeHistory('mac-1', [day('2026-09-23', 200, 2, false)], {
        providerId: 'codex',
        sourceId,
        sourceRevision: rev,
      });
      const snapB = makeHistory('mac-2', [day('2026-09-23', 300, 3, false)], {
        providerId: 'codex',
        sourceId,
        sourceRevision: rev,
      });

      const resultForward = resolveCanonicalHistorySnapshots([snapA, snapB], { now });
      const resultBackward = resolveCanonicalHistorySnapshots([snapB, snapA], { now });
      expect(resultForward).toEqual(resultBackward);
    });
  });
});

describe('date-level resolution of unproven multi-device overlap', () => {
  const later = new Date('2026-10-30T02:00:00.000Z');
  const range = (from: string, to: string, tokens: number): DailyUsageAggregate[] => {
    const rows: DailyUsageAggregate[] = [];
    for (let ms = Date.parse(`${from}T12:00:00.000Z`); ms <= Date.parse(`${to}T12:00:00.000Z`); ms += 86_400_000) {
      rows.push(day(new Date(ms).toISOString().slice(0, 10), tokens, tokens / 100));
    }
    return rows;
  };
  const dates = (from: string, to: string) => range(from, to, 1).map((d) => d.date);
  const total = (items: UsageHistorySnapshot[]) => items.reduce((sum, item) => sum + summarizeHistory(item, '180d', later).tokens, 0);
  // Device A: September docs with no scope or lineage.
  const deviceA = makeHistory('mac-a', range('2026-09-10', '2026-09-14', 7), { syncedAt: '2026-09-14T10:00:00.000Z' });
  // Device B: device-local with verified lineage folding A.
  const deviceB = makeHistory('mac-b', range('2026-09-12', '2026-10-10', 10), {
    sourceScope: 'device-local',
    lineage: { replacedDeviceId: 'mac-a' },
    syncedAt: '2026-10-10T10:00:00.000Z',
    periods: { last30Days: { tokens: 290, estimatedCostUsd: 2.9 } },
  });
  const overlap = dates('2026-10-05', '2026-10-10');

  function expectDateLevel(result: UsageHistorySnapshot[]) {
    expect(result.map((r) => r.deviceId)).toEqual(['mac-b', 'mac-c']);
    const [b, c] = result as [UsageHistorySnapshot, UsageHistorySnapshot];
    for (const item of result) {
      expect(item.hasConflict).toBeUndefined();
      expect(item.uncertainCoverage).toBeUndefined();
      expect(item.conflictReason).toBe('ambiguous_overlap');
      expect(item.ambiguousOverlapDates).toEqual(overlap);
      expect(item.periods).toEqual({});
      expect(item.daily.some((d) => overlap.includes(d.date))).toBe(false);
    }
    // B keeps its unique dates plus the September dates folded from A through verified lineage.
    expect(b.daily.map((d) => d.date)).toEqual(dates('2026-09-10', '2026-10-04'));
    expect(c.daily.map((d) => d.date)).toEqual(dates('2026-10-11', '2026-10-28'));
    // Folded A (09-10, 09-11 at 7) + B unique (09-12..10-04 = 23 days at 10) + C unique (10-11..10-28 = 18 days at 20).
    // Overlapping 10-05..10-10 is counted from neither device.
    expect(total(result)).toBe(2 * 7 + 23 * 10 + 18 * 20);
  }

  it('B (device-local, lineage to A) + C (combined, no coverage) counts dates reported by one device and excludes shared dates', () => {
    const deviceC = makeHistory('mac-c', range('2026-10-05', '2026-10-28', 20), {
      sourceScope: 'combined',
      syncedAt: '2026-10-28T10:00:00.000Z',
      periods: { last30Days: { tokens: 480, estimatedCostUsd: 4.8 } },
    });
    expectDateLevel(resolveCanonicalHistorySnapshots([deviceA, deviceB, deviceC], { now: later }));
  });

  it('B (device-local, lineage to A) + C (native local-codex-v1) counts dates reported by one device and excludes shared dates', () => {
    const deviceC = makeHistory('mac-c', range('2026-10-05', '2026-10-28', 20), {
      sourceScope: 'device-local',
      sourceId: 'codex:local',
      sourceRevision: 'local-codex-v1',
      syncedAt: '2026-10-28T10:00:00.000Z',
    });
    expectDateLevel(resolveCanonicalHistorySnapshots([deviceA, deviceB, deviceC], { now: later }));
  });

  it('a combined doc whose range starts after the device-local doc ended counts both in full', () => {
    const deviceC = makeHistory('mac-c', range('2026-10-15', '2026-10-28', 20), {
      sourceScope: 'combined',
      syncedAt: '2026-10-28T10:00:00.000Z',
      periods: { last30Days: { tokens: 280, estimatedCostUsd: 2.8 } },
    });
    const result = resolveCanonicalHistorySnapshots([deviceA, deviceB, deviceC], { now: later });
    expect(result).toHaveLength(2);
    for (const item of result) {
      expect(item.ambiguousOverlapDates).toBeUndefined();
      expect(item.conflictReason).toBeUndefined();
      expect(item.hasConflict).toBeUndefined();
    }
    expect(result.find((r) => r.deviceId === 'mac-c')!.periods).toEqual(deviceC.periods);
    expect(total(result)).toBe(2 * 7 + 29 * 10 + 14 * 20);
  });

  it('zero-token rows never make a date ambiguous; a date with real usage on two devices is dropped everywhere', () => {
    const b = makeHistory('mac-b', [day('2026-10-20', 0, 0), day('2026-10-21', 50, 0.5), day('2026-10-22', 0, 0)], { sourceScope: 'device-local' });
    const c = makeHistory('mac-c', [day('2026-10-20', 40, 0.4), day('2026-10-21', 60, 0.6), day('2026-10-22', 0, 0)], {
      sourceScope: 'device-local',
      sourceRevision: 'local-codex-v1',
    });
    const result = resolveCanonicalHistorySnapshots([b, c], { now: later });
    const byId = Object.fromEntries(result.map((r) => [r.deviceId, r]));
    expect(byId['mac-b']!.daily.map((d) => d.date)).toEqual(['2026-10-20', '2026-10-22']);
    expect(byId['mac-c']!.daily.map((d) => d.date)).toEqual(['2026-10-20', '2026-10-22']);
    expect(byId['mac-b']!.ambiguousOverlapDates).toEqual(['2026-10-21']);
    expect(byId['mac-c']!.ambiguousOverlapDates).toEqual(['2026-10-21']);
    expect(total(result)).toBe(40);
  });

  it('kept days keep their partial, unverified and conflict markers', () => {
    const partial: DailyUsageAggregate = { date: '2026-10-25', tokens: 30, finalized: false, completeness: 'partial', completenessReason: 'source_incomplete' };
    const conflicted: DailyUsageAggregate = {
      date: '2026-10-24', tokens: 12, finalized: true, completeness: 'conflict', completenessReason: 'cloud_native_mismatch',
      conflict: { nativeTokens: 9, nativeSourceRevision: 'local-codex-v1' },
    };
    const b = makeHistory('mac-b', [day('2026-10-20', 10, 0.1), conflicted, partial], { sourceScope: 'device-local' });
    const c = makeHistory('mac-c', [day('2026-10-20', 20, 0.2), day('2026-10-26', 5, 0.05)], { sourceScope: 'combined' });
    const result = resolveCanonicalHistorySnapshots([b, c], { now: later });
    expect(result.find((r) => r.deviceId === 'mac-b')!.daily).toEqual([conflicted, partial]);
    expect(total(result)).toBe(12 + 30 + 5);
  });

  it('deduplicates identical snapshots before date-level resolution, so a copy never conflicts with itself', () => {
    const c = makeHistory('mac-c', range('2026-10-20', '2026-10-22', 20), { sourceScope: 'device-local', sourceId: 'codex:local', sourceRevision: 'local-codex-v1' });
    const copy = { ...structuredClone(c), deviceId: 'mac-c-copy' };
    const b = makeHistory('mac-b', range('2026-10-10', '2026-10-12', 10), { sourceScope: 'device-local' });
    const result = resolveCanonicalHistorySnapshots([b, c, copy], { now: later });
    expect(result).toHaveLength(2);
    expect(result.every((r) => r.ambiguousOverlapDates === undefined)).toBe(true);
    expect(total(result)).toBe(30 + 60);
  });

  it('the resolution-only ambiguousOverlapDates field is rejected by the history parser', () => {
    const doc = { ...makeHistory('mac-b', range('2026-10-10', '2026-10-12', 10)), ambiguousOverlapDates: ['2026-10-10'] };
    expect(() => parseUsageHistorySnapshot(doc)).toThrow(/unknown history field: ambiguousOverlapDates/);
  });
});
