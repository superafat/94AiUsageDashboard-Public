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

  it('combined + unknown overlap surfaces uncertainty without silently dropping or double counting', () => {
    const combined = makeHistory('mac-a', shared(), {
      providerId: 'claude',
      sourceScope: 'combined',
      coveredDeviceIds: ['mac-a', 'mac-b'],
    });
    const legacyUnknown = makeHistory('mac-unknown', [day('2026-09-23', 100, 1, false)], {
      providerId: 'claude',
      sourceScope: 'unknown',
    });

    const result = resolveCanonicalHistorySnapshots([combined, legacyUnknown], { now });
    expect(result).toHaveLength(2);
    for (const snap of result) {
      expect(snap.hasConflict).toBe(true);
      expect(snap.uncertainCoverage).toBe(true);
      expect(snap.conflictReason).toBe('ambiguous_overlap');
      const summary = summarizeHistory(snap, '7d', now);
      expect(summary.tokens).toBe(0);
      expect(summary.costComplete).toBe(false);
    }
  });

  it('combined without declared coverage encountering other locals surfaces uncertainty', () => {
    const combined = makeHistory('mac-a', shared(), {
      providerId: 'claude',
      sourceScope: 'combined',
    });
    const localB = makeHistory('mac-b', [day('2026-09-23', 100, 1, false)], {
      providerId: 'claude',
      sourceScope: 'device-local',
    });

    const result = resolveCanonicalHistorySnapshots([combined, localB], { now });
    expect(result).toHaveLength(2);
    for (const snap of result) {
      expect(snap.hasConflict).toBe(true);
      expect(snap.uncertainCoverage).toBe(true);
      expect(snap.conflictReason).toBe('ambiguous_overlap');
      const summary = summarizeHistory(snap, '7d', now);
      expect(summary.tokens).toBe(0);
      expect(summary.costComplete).toBe(false);
    }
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

  it('surfaces ambiguous_overlap when distinct combined cohorts overlap in coveredDeviceIds', () => {
    const cohort1 = makeHistory('mac-1', [day('2026-09-23', 100, 1, false)], {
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
      expect(snap.hasConflict).toBe(true);
      expect(snap.uncertainCoverage).toBe(true);
      expect(snap.conflictReason).toBe('ambiguous_overlap');
    }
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
