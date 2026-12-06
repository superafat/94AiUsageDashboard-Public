import {
  HISTORY_HORIZON_DAYS,
  isCarriedDay,
  isWithinCalendarWindow,
  toLocalDateKey,
  type DailyUsageAggregate,
  type UsageHistorySnapshot,
} from './history';

function syncMillis(snapshot: UsageHistorySnapshot): number {
  const parsed = Date.parse(snapshot.syncedAt);
  return Number.isFinite(parsed) ? parsed : 0;
}

function snapshotFingerprint(snapshot: UsageHistorySnapshot): string {
  const cohort = snapshot.sourceScope === 'combined' && snapshot.coveredDeviceIds && snapshot.coveredDeviceIds.length > 0
    ? [...snapshot.coveredDeviceIds].sort()
    : null;
  if (snapshot.sourceRevision && snapshot.sourceId) {
    return JSON.stringify(['source', snapshot.userId, snapshot.providerId, snapshot.sourceId, cohort, snapshot.sourceRevision]);
  }
  return JSON.stringify(['observation', snapshot.userId, snapshot.deviceId, snapshot.providerId, snapshot.syncedAt, snapshot.daily.length]);
}

function isCanonicalPayloadEqual(a: UsageHistorySnapshot, b: UsageHistorySnapshot): boolean {
  if (a.hasConflict || b.hasConflict) return false;
  if (a.uncertainCoverage || b.uncertainCoverage) return false;
  if (a.currency !== b.currency) return false;
  if (a.sourceScope !== b.sourceScope) return false;

  const aDevices = (a.coveredDeviceIds ?? []).slice().sort();
  const bDevices = (b.coveredDeviceIds ?? []).slice().sort();
  if (aDevices.length !== bDevices.length) return false;
  for (let i = 0; i < aDevices.length; i++) {
    if (aDevices[i] !== bDevices[i]) return false;
  }

  if (a.replacedDeviceId !== b.replacedDeviceId) return false;
  if (a.lineage?.replacedDeviceId !== b.lineage?.replacedDeviceId) return false;
  if (Boolean(a.lineage?.unverified) !== Boolean(b.lineage?.unverified)) return false;
  const aPredecessors = (a.lineage?.predecessorDeviceIds ?? []).slice().sort();
  const bPredecessors = (b.lineage?.predecessorDeviceIds ?? []).slice().sort();
  if (aPredecessors.length !== bPredecessors.length) return false;
  for (let i = 0; i < aPredecessors.length; i++) {
    if (aPredecessors[i] !== bPredecessors[i]) return false;
  }

  const periods = ['today', 'yesterday', 'last30Days'] as const;
  for (const p of periods) {
    const aP = a.periods[p];
    const bP = b.periods[p];
    if (!aP && !bP) continue;
    if (!aP || !bP) return false;
    if (aP.tokens !== bP.tokens) return false;
    if (aP.estimatedCostUsd !== bP.estimatedCostUsd) return false;
  }

  if (a.daily.length !== b.daily.length) return false;
  const sortedA = [...a.daily].sort((x, y) => x.date.localeCompare(y.date));
  const sortedB = [...b.daily].sort((x, y) => x.date.localeCompare(y.date));
  for (let i = 0; i < sortedA.length; i++) {
    const dayA = sortedA[i]!;
    const dayB = sortedB[i]!;
    if (dayA.date !== dayB.date) return false;
    if (dayA.tokens !== dayB.tokens) return false;
    if (dayA.estimatedCostUsd !== dayB.estimatedCostUsd) return false;
    if (dayA.finalized !== dayB.finalized) return false;
  }

  return true;
}

function deduplicateSnapshots(snapshots: UsageHistorySnapshot[]): UsageHistorySnapshot[] {
  const groups = new Map<string, UsageHistorySnapshot[]>();
  for (const s of snapshots) {
    const fp = snapshotFingerprint(s);
    const list = groups.get(fp);
    if (list) list.push(s);
    else groups.set(fp, [s]);
  }

  const result: UsageHistorySnapshot[] = [];

  for (const [, group] of groups) {
    if (group.length === 1) {
      result.push(group[0]!);
      continue;
    }

    // Sort group deterministically so result is invariant under arrival order
    const deterministic = [...group].sort((a, b) => {
      const byDev = a.deviceId.localeCompare(b.deviceId);
      if (byDev !== 0) return byDev;
      const bySync = syncMillis(a) - syncMillis(b);
      if (bySync !== 0) return bySync;
      return a.syncedAt.localeCompare(b.syncedAt);
    });

    const first = deterministic[0]!;
    let hasMismatch = false;
    for (let i = 1; i < deterministic.length; i++) {
      if (!isCanonicalPayloadEqual(first, deterministic[i]!)) {
        hasMismatch = true;
        break;
      }
    }

    if (hasMismatch) {
      // Conflict: same identity/fingerprint, different payload
      result.push({
        ...first,
        hasConflict: true,
        conflictReason: 'payload_mismatch',
        daily: [],
        periods: {},
      });
    } else {
      // Identical payload => pick the newest/most complete snapshot
      const chosen = [...deterministic].sort((a, b) => {
        const bySync = syncMillis(b) - syncMillis(a);
        if (bySync !== 0) return bySync;
        const byLen = b.daily.length - a.daily.length;
        if (byLen !== 0) return byLen;
        return a.deviceId.localeCompare(b.deviceId);
      })[0]!;
      result.push(chosen);
    }
  }

  return result;
}

function doesReplace(primary: UsageHistorySnapshot, candidate: UsageHistorySnapshot): boolean {
  if (primary.lineage?.unverified) {
    return false;
  }
  if (primary.replacedDeviceId && primary.replacedDeviceId === candidate.deviceId) {
    return true;
  }
  if (primary.lineage?.replacedDeviceId && primary.lineage.replacedDeviceId === candidate.deviceId) {
    return true;
  }
  if (primary.lineage?.predecessorDeviceIds?.includes(candidate.deviceId)) {
    return true;
  }
  return false;
}

function mergeReplacementDaily(
  primaryDaily: DailyUsageAggregate[],
  candidateDaily: DailyUsageAggregate[],
  anchorDateKey: string,
): DailyUsageAggregate[] {
  const dailyByDate = new Map<string, DailyUsageAggregate>(primaryDaily.map((d) => [d.date, d]));

  for (const day of candidateDaily) {
    // Only backfill older finalized dates that do not exist in primary
    if (!dailyByDate.has(day.date)) {
      if (day.finalized) {
        dailyByDate.set(day.date, { ...day });
      }
      continue;
    }

    // For existing dates: if both primary and candidate are finalized with identical tokens,
    // and primary is missing cost, carry over the candidate's finalized cost.
    // NEVER overwrite or copy cost from unfinalized rows.
    const existing = dailyByDate.get(day.date)!;
    if (
      existing.finalized
      && day.finalized
      && existing.tokens === day.tokens
      && existing.estimatedCostUsd === undefined
      && day.estimatedCostUsd !== undefined
    ) {
      dailyByDate.set(day.date, {
        ...existing,
        estimatedCostUsd: day.estimatedCostUsd,
      });
    }
  }

  return [...dailyByDate.values()]
    .filter((day) => isWithinCalendarWindow(day.date, anchorDateKey, HISTORY_HORIZON_DAYS))
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-HISTORY_HORIZON_DAYS);
}

function foldReplacementHistory(
  primary: UsageHistorySnapshot,
  candidate: UsageHistorySnapshot,
  now?: Date,
): UsageHistorySnapshot {
  const anchorDateKey = toLocalDateKey(now ?? primary.syncedAt);
  const originalPrimaryCount = primary.daily.length;
  const mergedDaily = mergeReplacementDaily(primary.daily, candidate.daily, anchorDateKey);

  // If daily coverage changed, recompute/adjust periods so periods and daily remain consistent
  const coverageChanged = mergedDaily.length !== originalPrimaryCount;
  let periods = { ...primary.periods };

  if (coverageChanged) {
    // Invalidate last30Days if it was from the smaller daily set and does not match merged daily
    const last30DaysDaily = mergedDaily.slice(-30);
    const last30Tokens = last30DaysDaily.reduce((sum, d) => sum + d.tokens, 0);
    const allDaysComplete = last30DaysDaily.length > 0
      && last30DaysDaily.every((d) => d.estimatedCostUsd !== undefined || d.tokens === 0);

    periods = {
      ...periods,
      last30Days: {
        tokens: last30Tokens,
        ...(allDaysComplete
          ? { estimatedCostUsd: last30DaysDaily.reduce((sum, d) => sum + (d.estimatedCostUsd ?? 0), 0) }
          : {}),
      },
    };
  }

  return {
    ...primary,
    daily: mergedDaily,
    periods,
  };
}

const NATIVE_LOCAL_REVISION = /^local-(?:codex|claude|antigravity)-v1(?:-partial)?$/;

function newestFirst(a: UsageHistorySnapshot, b: UsageHistorySnapshot): number {
  const bySync = syncMillis(b) - syncMillis(a);
  if (bySync !== 0) return bySync;
  return b.daily.length - a.daily.length;
}

/** A row only claims its date when it carries usage; a zero row adds nothing and cannot double count. */
function claimsDate(day: DailyUsageAggregate): boolean {
  return day.tokens > 0 || (day.estimatedCostUsd ?? 0) > 0;
}

/**
 * Snapshots from distinct devices whose relationship is unproven (no verified lineage or coverage).
 * Proven relationships are applied first: members of the same declared combined cohort collapse to the
 * newest one, and device-local snapshots inside a declared cohort are dropped. Then a date reported with
 * usage by two or more of the remaining devices is excluded from every one of them; every other date is
 * counted from the single device that reported it. A snapshot that lost dates keeps its own markers on
 * kept days, drops its precomputed periods (they may include excluded dates) and lists the lost dates.
 */
function resolveUnprovenOverlap(items: UsageHistorySnapshot[]): UsageHistorySnapshot[] {
  const cohortPrimaries = new Map<string, UsageHistorySnapshot>();
  const candidates: UsageHistorySnapshot[] = [];
  for (const item of items) {
    if (item.sourceScope === 'combined' && item.coveredDeviceIds && item.coveredDeviceIds.length > 0) {
      const key = JSON.stringify([...item.coveredDeviceIds].sort());
      const existing = cohortPrimaries.get(key);
      if (!existing || newestFirst(item, existing) < 0) cohortPrimaries.set(key, item);
    } else {
      candidates.push(item);
    }
  }
  const covered = new Set<string>();
  for (const cohort of cohortPrimaries.values()) {
    for (const id of cohort.coveredDeviceIds ?? []) covered.add(id);
  }
  const remaining = [
    ...cohortPrimaries.values(),
    ...candidates.filter((item) => item.sourceScope === 'combined' || !covered.has(item.deviceId)),
  ];

  const claimants = new Map<string, Set<string>>();
  for (const item of remaining) {
    // Flagged snapshots are never counted, so they cannot cause another device's date to be dropped.
    if (item.hasConflict || item.uncertainCoverage) continue;
    for (const day of item.daily) {
      if (!claimsDate(day)) continue;
      const devices = claimants.get(day.date) ?? new Set<string>();
      devices.add(item.deviceId);
      claimants.set(day.date, devices);
    }
  }
  const ambiguous = new Set([...claimants].filter(([, devices]) => devices.size > 1).map(([date]) => date));

  return remaining.map((item) => {
    if (item.hasConflict || item.uncertainCoverage) return item;
    const lost = item.daily.filter((day) => ambiguous.has(day.date)).map((day) => day.date).sort();
    if (lost.length === 0) return item;
    return {
      ...item,
      daily: item.daily.filter((day) => !ambiguous.has(day.date)),
      periods: {},
      conflictReason: 'ambiguous_overlap',
      ambiguousOverlapDates: lost,
    };
  });
}

/**
 * Resolves history accounting at the domain boundary:
 * 1. Partitions strictly by userId and exact providerId (tenant and account isolation).
 * 2. Idempotent against duplicate callbacks and identical revisions.
 * 3. Collapses older devices ONLY when verified installation replacement lineage is declared.
 * 4. Deduplicates already-combined ('combined') upstream history fixtures so multi-Mac iCloud sync isn't summed twice.
 * 5. Preserves independent 'device-local' records additively across distinct active or offline Macs.
 * 6. Guarantees 180-day canonical horizon and cost/token coverage consistency.
 * 7. Invariant under clock-only freshness timer changes.
 */
export function resolveCanonicalHistorySnapshots(
  snapshots: UsageHistorySnapshot[],
  options: { now?: Date } = {},
): UsageHistorySnapshot[] {
  // Step 0: rows carried across a legacy source change belong to another source; never count them.
  const countable = snapshots.map((snapshot) => snapshot.daily.some(isCarriedDay)
    ? { ...snapshot, daily: snapshot.daily.filter((day) => !isCarriedDay(day)) }
    : snapshot);
  // Step 1: Idempotency deduplication
  const uniqueSnapshots = deduplicateSnapshots(countable);

  // Step 2: Domain boundary partition by (userId, providerId)
  const partitions = new Map<string, UsageHistorySnapshot[]>();
  for (const snapshot of uniqueSnapshots) {
    const key = JSON.stringify([snapshot.userId, snapshot.providerId]);
    const list = partitions.get(key);
    if (list) list.push(snapshot);
    else partitions.set(key, [snapshot]);
  }

  const result: UsageHistorySnapshot[] = [];

  for (const [, group] of partitions) {
    // Sort snapshots deterministically: newest synced first, then more daily records, then deviceId
    const sorted = [...group].sort((a, b) => {
      const bySync = syncMillis(b) - syncMillis(a);
      if (bySync !== 0) return bySync;
      const byLen = b.daily.length - a.daily.length;
      if (byLen !== 0) return byLen;
      return a.deviceId.localeCompare(b.deviceId);
    });

    // Step 3: Handle verified replacement lineage
    // First identify all devices that have been replaced by a successor
    const subsumedDevices = new Set<string>();
    for (const item of sorted) {
      for (const candidate of sorted) {
        if (item === candidate) continue;
        if (doesReplace(item, candidate)) {
          subsumedDevices.add(candidate.deviceId);
        }
      }
    }

    const activeList: UsageHistorySnapshot[] = [];
    for (const item of sorted) {
      if (subsumedDevices.has(item.deviceId)) continue;

      let folded = item;
      for (const candidate of sorted) {
        if (item === candidate) continue;
        if (doesReplace(item, candidate)) {
          folded = foldReplacementHistory(folded, candidate, options.now);
        }
      }
      activeList.push(folded);
    }

    // Step 4: Deduplicate multiple snapshots with the exact same deviceId (pick newest)
    const byDevice = new Map<string, UsageHistorySnapshot>();
    for (const item of activeList) {
      const existing = byDevice.get(item.deviceId);
      if (!existing || syncMillis(item) > syncMillis(existing)) {
        byDevice.set(item.deviceId, item);
      }
    }
    const distinctDevices = [...byDevice.values()];

    // Native readers observe files copied onto this Mac, without establishing their original device.
    // Unless replacement lineage already resolved the relationship, per-device rows can overlap:
    // resolve per date instead of letting one unproven source blank the whole partition.
    if (distinctDevices.length > 1 && distinctDevices.some((item) =>
      NATIVE_LOCAL_REVISION.test(item.sourceRevision ?? ''))) {
      result.push(...resolveUnprovenOverlap(distinctDevices));
      continue;
    }

    // Step 5: Handle source scopes
    // 5a. If any snapshot is 'combined' (Across-your-Macs):
    const combinedSnapshots = distinctDevices.filter((item) => item.sourceScope === 'combined');
    if (combinedSnapshots.length > 0) {
      const nonCombinedSnapshots = distinctDevices.filter((item) => item.sourceScope !== 'combined');

      // Check if combined snapshots have coveredDeviceIds:
      const hasCoverageList = combinedSnapshots.filter((s) => Array.isArray(s.coveredDeviceIds) && s.coveredDeviceIds.length > 0);
      const allHaveCoverage = hasCoverageList.length === combinedSnapshots.length;
      const noneHaveCoverage = hasCoverageList.length === 0;

      // If no combined snapshot has coverage declared:
      if (noneHaveCoverage) {
        if (nonCombinedSnapshots.length === 0) {
          // Pure combined across Macs without explicit coverage declared:
          // Collapse to single newest combined observation (historical behavior for "Across your Macs")
          const primaryCombined = combinedSnapshots.sort((a, b) => {
            const bySync = syncMillis(b) - syncMillis(a);
            if (bySync !== 0) return bySync;
            return b.daily.length - a.daily.length;
          })[0]!;
          result.push(primaryCombined);
          continue;
        } else {
          // Encountering other local or unknown snapshots without knowing what combined covers:
          // count dates only one device reported; dates reported by several are excluded everywhere.
          result.push(...resolveUnprovenOverlap(distinctDevices));
          continue;
        }
      }

      // If some have coverage and some don't: resolve the unproven part per date.
      if (!allHaveCoverage) {
        result.push(...resolveUnprovenOverlap(distinctDevices));
        continue;
      }

      // Group combined snapshots by cohort (sorted coveredDeviceIds)
      const cohorts = new Map<string, UsageHistorySnapshot[]>();
      for (const s of combinedSnapshots) {
        const cohortKey = JSON.stringify((s.coveredDeviceIds ?? []).slice().sort());
        const list = cohorts.get(cohortKey);
        if (list) list.push(s);
        else cohorts.set(cohortKey, [s]);
      }

      // Pick the primary snapshot for each cohort
      const primaryCohorts: UsageHistorySnapshot[] = [];
      for (const [, cohortMembers] of cohorts) {
        const chosen = cohortMembers.sort((a, b) => {
          const bySync = syncMillis(b) - syncMillis(a);
          if (bySync !== 0) return bySync;
          return b.daily.length - a.daily.length;
        })[0]!;
        primaryCohorts.push(chosen);
      }

      // Check pairwise overlap between distinct cohorts:
      let cohortsOverlap = false;
      for (let i = 0; i < primaryCohorts.length; i++) {
        const setI = new Set(primaryCohorts[i]!.coveredDeviceIds ?? []);
        for (let j = i + 1; j < primaryCohorts.length; j++) {
          const devsJ = primaryCohorts[j]!.coveredDeviceIds ?? [];
          if (devsJ.some((id) => setI.has(id))) {
            cohortsOverlap = true;
            break;
          }
        }
        if (cohortsOverlap) break;
      }

      const hasUnknown = nonCombinedSnapshots.some((item) => item.sourceScope === 'unknown' || !item.sourceScope);

      if (cohortsOverlap || hasUnknown) {
        result.push(...resolveUnprovenOverlap(distinctDevices));
        continue;
      }

      // All cohorts are disjoint and non-combined snapshots are known (device-local):
      const allCoveredSet = new Set<string>();
      for (const cohort of primaryCohorts) {
        for (const id of cohort.coveredDeviceIds ?? []) {
          allCoveredSet.add(id);
        }
        result.push(cohort);
      }

      for (const item of nonCombinedSnapshots) {
        if (!allCoveredSet.has(item.deviceId)) {
          // Independent local device outside any combined cohort remains additive!
          result.push(item);
        }
      }
      continue;
    }

    // 5b. If any snapshot is 'account-wide' (e.g. Cursor):
    // It encompasses the account across Macs. Fold older non-overlapping finalized daily entries
    // from other devices so no historical data is lost, without double-counting overlapping dates.
    const accountWideSnapshots = distinctDevices.filter((item) => item.sourceScope === 'account-wide');
    if (accountWideSnapshots.length > 0) {
      const primaryAccountWide = accountWideSnapshots.sort((a, b) => {
        const bySync = syncMillis(b) - syncMillis(a);
        if (bySync !== 0) return bySync;
        return b.daily.length - a.daily.length;
      })[0]!;

      let foldedAccountWide = primaryAccountWide;
      for (const candidate of distinctDevices) {
        if (candidate === primaryAccountWide) continue;
        foldedAccountWide = foldReplacementHistory(foldedAccountWide, candidate, options.now);
      }
      result.push(foldedAccountWide);
      continue;
    }

    // 5c. If all are device-local (or unknown/legacy distinct devices):
    // Independent devices add together!
    for (const item of distinctDevices) {
      result.push(item);
    }
  }

  // Sort final results deterministically by deviceId
  return result.sort((a, b) => {
    const byProvider = a.providerId.localeCompare(b.providerId);
    if (byProvider !== 0) return byProvider;
    return a.deviceId.localeCompare(b.deviceId);
  });
}
