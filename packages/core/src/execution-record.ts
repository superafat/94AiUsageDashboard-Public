/**
 * 94AiUsageDashboard Execution Record & Empirical Telemetry Aggregations (Issue #79)
 *
 * Provenance, model confirmation and independent_acceptance are declared telemetry fields,
 * not authenticated provider/device/live evidence. The trusted ingestion boundary remains #79 work.
 * Strictly bounded in-memory read-only telemetry projection:
 * - Routing Authority: NONE. Advisory factual sample distributions only; zero routing recommendations or dispatch policy.
 * - Persistence & Live Adoption: REMAINS OPEN for #79. Pure in-memory calculation; no Firestore storage, collections, rules, or adapters.
 * - Affirmative Provenance: Requires explicit real_development origin AND ai_development purpose. Unknown/missing origins excluded.
 * - Snapshot Deduplication: Identical record_id snapshots deduplicated; conflicting record_id snapshots excluded from aggregation. Distinct attempts preserved.
 * - Metric Integrity: Preserves explicit nulls for unmeasured metrics. Never coerces unmeasured telemetry to fake zeros. Finite nonnegative numbers only.
 * - Usage Statuses: measured, estimated, unknown, partial, unsupported. Estimates are not measured. Input+output fallback never double-counts reasoning/cache subsets.
 * - Currency Integrity: Explicit USD only. Non-USD and unmeasured currencies tracked in coverage. Measured zero survives as 0 USD.
 * - Reliability: Verified PASS/FAIL forms the pass rate denominator; UNVERIFIED and PENDING tracked in unresolved coverage.
 * - Model Grouping: Confirmed models only. Incomplete covered_score is never averaged as full score.
 */

export type ExecutionRecordPurpose =
  | 'ai_development'
  | 'instrumentation_canary'
  | 'contract_verification'
  | 'benchmark'
  | 'synthetic_demo'
  | string;

export type EvidenceOrigin =
  | 'real_development'
  | 'benchmark'
  | 'synthetic'
  | 'historical_import'
  | 'unknown'
  | string;

export type UsageMeasurementStatus =
  | 'measured'
  | 'estimated'
  | 'unknown'
  | 'partial'
  | 'unsupported';

export type AcceptanceStatus =
  | 'PASS'
  | 'FAIL'
  | 'UNVERIFIED'
  | 'PENDING';

export type ReconciliationState =
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'partial'
  | 'inconclusive';

export interface ExecutionRecordModel {
  requested?: string | null | undefined;
  observed?: string | null | undefined;
  confirmed?: string | null | undefined;
  confirmation_status: 'confirmed' | 'unconfirmed' | 'unknown';
  provider?: string | null | undefined;
  version?: string | null | undefined;
  effort?: string | null | undefined;
}

export interface ExecutionRecordTiming {
  assigned_at?: string | null | undefined;
  started_at: string;
  ended_at?: string | null | undefined;
  elapsed_wall_ms?: number | null | undefined;
  time_to_first_usable_result_ms?: number | null | undefined;
  time_to_first_accepted_result_ms?: number | null | undefined;
  durations?: {
    active_ms?: number | null | undefined;
    queue_ms?: number | null | undefined;
    auth_wait_ms?: number | null | undefined;
    review_ms?: number | null | undefined;
    rework_ms?: number | null | undefined;
  } | undefined;
}

export interface ExecutionRecordUsage {
  measurement_status: UsageMeasurementStatus;
  tokens: {
    input?: number | null | undefined;
    output?: number | null | undefined;
    reasoning?: number | null | undefined;
    cache_read?: number | null | undefined;
    total?: number | null | undefined;
  };
  source_receipt?: unknown | undefined;
}

export interface ExecutionRecordCost {
  actual_billed_marginal_cost?: {
    amount: number | null | undefined;
    currency: string;
  } | null | undefined;
  estimated_cost?: {
    amount: number | null | undefined;
    currency: string;
  } | null | undefined;
}

export interface ExecutionRecordOutcome {
  reconciliation_state: ReconciliationState;
  claimed_output?: string | undefined;
  independent_acceptance?: {
    status: AcceptanceStatus;
    verifier?: string | null | undefined;
    evidence_refs?: string[] | undefined;
  } | undefined;
}

export interface ExecutionRecordAssessment {
  rubric_version?: string | undefined;
  evaluator?: string | undefined;
  total_score?: number | null | undefined;
  covered_score?: number | null | undefined;
  covered_max?: number | null | undefined;
  hard_safety_failure?: boolean | undefined;
}

export interface ExecutionRecord {
  schema_version: string;
  record_id: string;
  task_id: string;
  run_id: string;
  attempt?: number | null | undefined;
  purpose?: ExecutionRecordPurpose | null | undefined;
  evidence_origin?: EvidenceOrigin | null | undefined;
  task_context?: {
    task_family?: string | null | undefined;
    difficulty?: string | null | undefined;
    risk?: string | null | undefined;
    urgency?: string | null | undefined;
  } | null | undefined;
  executor: {
    platform: string;
    role: string;
    worker_id?: string | null | undefined;
  };
  model: ExecutionRecordModel;
  runtime?: {
    environment?: string | null | undefined;
    lane?: string | null | undefined;
    tool_route?: string | null | undefined;
    parallelism?: number | null | undefined;
  } | null | undefined;
  timing: ExecutionRecordTiming;
  usage?: ExecutionRecordUsage | null | undefined;
  cost?: ExecutionRecordCost | null | undefined;
  outcome: ExecutionRecordOutcome;
  mistakes?: Array<{
    symptom: string;
    attempted_action: string;
    severity?: string | undefined;
    rework_ms?: number | null | undefined;
  }> | null | undefined;
  assessment?: ExecutionRecordAssessment | null | undefined;
}

/**
 * Checks if a value is a valid finite nonnegative number (>= 0).
 * Rejects NaN, Infinity, negative values, and non-numeric types.
 */
export function isFiniteNonNegative(val: unknown): val is number {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0;
}

/**
 * Calculates the median of an array of finite nonnegative numbers.
 * Returns null if the array contains no valid numbers.
 */
export function calculateMedian(values: number[]): number | null {
  if (!Array.isArray(values)) return null;
  const valid = values.filter(isFiniteNonNegative);
  if (valid.length === 0) return null;

  const sorted = [...valid].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 !== 0) {
    return sorted[mid] ?? null;
  }
  const low = sorted[mid - 1];
  const high = sorted[mid];
  if (low !== undefined && high !== undefined) {
    return low + (high - low) / 2;
  }
  return high ?? null;
}

/**
 * Affirmative classification: Record is genuine AI real-development performance
 * ONLY when evidence_origin is explicitly 'real_development' AND purpose is explicitly 'ai_development'.
 * Any missing, unknown, benchmark, synthetic, canary, or unverified values return false.
 */
export function isGenuineAiPerformanceRecord(record: ExecutionRecord): boolean {
  if (!record || typeof record !== 'object') return false;
  return record.evidence_origin === 'real_development' && record.purpose === 'ai_development';
}

function isSyntheticRecord(record: ExecutionRecord): boolean {
  if (!record || typeof record !== 'object') return false;
  return (
    record.evidence_origin === 'synthetic' ||
    record.evidence_origin === 'benchmark' ||
    record.purpose === 'benchmark' ||
    record.purpose === 'synthetic_demo'
  );
}

function isCanaryRecord(record: ExecutionRecord): boolean {
  if (!record || typeof record !== 'object') return false;
  return record.purpose === 'instrumentation_canary' || record.purpose === 'contract_verification';
}

/**
 * Serializes a record deterministically to identify identical vs conflicting snapshots.
 * Recursively sorts keys at all nested levels.
 */
function canonicalizeSnapshot(val: unknown, seen = new Set<object>(), depth = 0): string {
  if (depth > 32) throw new Error('Snapshot exceeds bounded JSON depth');
  if (typeof val === 'number' && !Number.isFinite(val)) return JSON.stringify({ invalid_number: String(val) });
  if (val === null || typeof val !== 'object') {
    if (val === undefined) return 'null';
    if (typeof val === 'function' || typeof val === 'symbol' || typeof val === 'bigint') throw new Error('Non-JSON snapshot');
    return JSON.stringify(val);
  }
  if (seen.has(val)) throw new Error('Cyclic or shared-reference snapshot');
  seen.add(val);
  if (!Array.isArray(val) && ![Object.prototype, null].includes(Object.getPrototypeOf(val))) throw new Error('Non-plain snapshot');
  const descriptors = Object.getOwnPropertyDescriptors(val);
  if (Object.keys(descriptors).length > 10000 || Object.values(descriptors).some(d => !('value' in d))) throw new Error('Executable or oversized snapshot');
  if (Array.isArray(val)) {
    const keys = Object.keys(descriptors).filter(k => k !== 'length');
    if (keys.length !== val.length || keys.some(k => !/^\d+$/.test(k))) throw new Error('Sparse or extended array snapshot');
    return `[${keys.map(k => canonicalizeSnapshot(descriptors[k]!.value, seen, depth + 1)).join(',')}]`;
  }
  return `{${Object.keys(descriptors).sort().map(k => `${JSON.stringify(k)}:${canonicalizeSnapshot(descriptors[k]!.value, seen, depth + 1)}`).join(',')}}`;
}

function comparableMeanScore(runs: ExecutionRecord[]): number | null {
  // A partial grade or different task/rubric must never become a universal model score.
  let key: string | undefined;
  const scores: number[] = [];
  for (const r of runs) {
    const assessment = r.assessment;
    const context = r.task_context;
    if (!isFiniteNonNegative(assessment?.total_score) || assessment?.hard_safety_failure || !assessment?.rubric_version ||
      !context?.task_family || !context.difficulty || !context.risk) return null;
    const current = JSON.stringify([context.task_family, context.difficulty, context.risk, assessment.rubric_version]);
    if (key !== undefined && current !== key) return null;
    key = current; scores.push(assessment.total_score);
  }
  return scores.length ? scores.reduce((mean, value, i) => mean + (value - mean) / (i + 1), 0) : null;
}

export interface SnapshotDeduplicationResult {
  admitted: ExecutionRecord[];
  identicalDuplicatesCount: number;
  conflictingRecordIdsCount: number;
  conflictingRecordsCount: number;
  invalidRecordsCount: number;
}

/**
 * Deduplicates identical record_id snapshots (retains 1).
 * Excludes conflicting record_id snapshots entirely (retains 0).
 * Distinct attempts with different record_ids are preserved.
 */
export function resolveRecordSnapshots(records: ExecutionRecord[]): SnapshotDeduplicationResult {
  const groups = new Map<string, ExecutionRecord[]>();

  let invalidRecordsCount = 0;
  for (const input of records) {
    let r: ExecutionRecord;
    try { r = JSON.parse(canonicalizeSnapshot(input)) as ExecutionRecord; } catch { invalidRecordsCount++; continue; }
    if (!r || typeof r !== 'object' || r.schema_version !== '1.0.0' || typeof r.task_id !== 'string' || !r.task_id.trim() || typeof r.run_id !== 'string' || !r.run_id.trim() || typeof r.record_id !== 'string' || r.record_id.trim() === '') {
      invalidRecordsCount++; continue;
    }
    const id = r.record_id.trim();
    if (!groups.has(id)) {
      groups.set(id, []);
    }
    groups.get(id)!.push(r);
  }

  const admitted: ExecutionRecord[] = [];
  let identicalDuplicatesCount = 0;
  let conflictingRecordIdsCount = 0;
  let conflictingRecordsCount = 0;

  for (const [, group] of groups.entries()) {
    if (group.length === 1) {
      admitted.push(group[0]!);
      continue;
    }

    const firstCanonical = canonicalizeSnapshot(group[0]!);
    let allIdentical = true;

    for (let i = 1; i < group.length; i++) {
      if (canonicalizeSnapshot(group[i]!) !== firstCanonical) {
        allIdentical = false;
        break;
      }
    }

    if (allIdentical) {
      admitted.push(group[0]!);
      identicalDuplicatesCount += group.length - 1;
    } else {
      conflictingRecordIdsCount += 1;
      conflictingRecordsCount += group.length;
    }
  }

  return {
    admitted,
    identicalDuplicatesCount,
    conflictingRecordIdsCount,
    conflictingRecordsCount,
    invalidRecordsCount
  };
}

export interface AggregatedExecutionRecordsView {
  evidence_scope: 'DECLARED_TELEMETRY';
  total_records: number;
  deduplicated_admitted_records: number;
  snapshot_accounting: {
    identical_duplicates_dropped: number;
    conflicting_record_ids_excluded: number;
    conflicting_records_excluded: number;
    invalid_records_excluded: number;
  };
  provenance_breakdown: {
    genuine_ai_records: number;
    synthetic_records: number;
    instrumentation_canaries: number;
    unknown_or_other_provenance: number;
  };
  metrics: {
    completed_runs: number;
    pass_rate: number | null;
    acceptance_coverage: {
      verified_runs: number;
      passed_runs: number;
      failed_runs: number;
      unresolved_runs: number;
    };
    wall_duration_ms: {
      median: number | null;
      total: number | null;
      measured_runs: number;
      unmeasured_runs: number;
    };
    time_to_first_usable_ms: {
      median: number | null;
      measured_runs: number;
      unmeasured_runs: number;
    };
    time_to_first_accepted_ms: {
      median: number | null;
      measured_runs: number;
      unmeasured_runs: number;
    };
    tokens: {
      total_measured_runs: number;
      unmeasured_runs: number;
      input_total: number | null;
      output_total: number | null;
      reasoning_total: number | null;
      cache_read_total: number | null;
      grand_total: number | null;
      measured_coverage: {
        input_runs: number;
        output_runs: number;
        reasoning_runs: number;
        cache_read_runs: number;
        grand_total_runs: number;
      };
    };
    cost: {
      total_billed_marginal_usd: number | null;
      measured_usd_runs: number;
      non_usd_runs: number;
      unmeasured_cost_runs: number;
      has_unmeasured_or_foreign_cost: boolean;
    };
    mistakes: {
      total: number | null;
      measured_runs: number;
      unmeasured_runs: number;
    };
  };
  configurations: Array<{
    config_key: string;
    runs_count: number;
    verified_runs: number;
    pass_rate: number | null;
    mean_score: number | null;
    median_wall_ms: number | null;
    median_first_usable_ms: number | null;
  }>;
  unconfirmed_model_runs_count: number;
}

/**
 * Aggregates execution records into a strictly read-only factual telemetry view.
 * Handles deduplication, unmeasured-null preservation, USD currency integrity,
 * and confirmed-model attribution.
 */
export function aggregateExecutionRecordsView(
  records: ExecutionRecord[],
  options: {
    includeSynthetic?: boolean;
    includeCanaries?: boolean;
    includeUnknownProvenance?: boolean;
  } = {}
): AggregatedExecutionRecordsView {
  const includeSynthetic = options.includeSynthetic ?? false;
  const includeCanaries = options.includeCanaries ?? false;
  const includeUnknownProvenance = options.includeUnknownProvenance ?? false;

  const dedup = resolveRecordSnapshots(records);
  const admitted = dedup.admitted;

  let genuineAiCount = 0;
  let syntheticCount = 0;
  let canaryCount = 0;
  let unknownProvenanceCount = 0;

  for (const r of admitted) {
    if (isGenuineAiPerformanceRecord(r)) {
      genuineAiCount++;
    } else if (isSyntheticRecord(r)) {
      syntheticCount++;
    } else if (isCanaryRecord(r)) {
      canaryCount++;
    } else {
      unknownProvenanceCount++;
    }
  }

  const filtered = admitted.filter(r => {
    if (isGenuineAiPerformanceRecord(r)) return true;
    if (includeSynthetic && isSyntheticRecord(r)) return true;
    if (includeCanaries && isCanaryRecord(r)) return true;
    if (includeUnknownProvenance && !isGenuineAiPerformanceRecord(r) && !isSyntheticRecord(r) && !isCanaryRecord(r)) {
      return true;
    }
    return false;
  });

  const wallTimes: number[] = [];
  const usableTimes: number[] = [];
  const acceptedTimes: number[] = [];

  let completedRuns = 0;
  let passedRuns = 0;
  let failedRuns = 0;
  let unresolvedAcceptanceRuns = 0;

  let measuredInputTokens = 0;
  let measuredOutputTokens = 0;
  let measuredReasoningTokens = 0;
  let measuredCacheTokens = 0;
  let measuredGrandTokens = 0;

  let measuredInputRuns = 0;
  let measuredOutputRuns = 0;
  let measuredReasoningRuns = 0;
  let measuredCacheRuns = 0;
  let measuredGrandRuns = 0;
  let measuredTokenRuns = 0;

  let totalBilledUsd = 0;
  let measuredUsdRuns = 0;
  let nonUsdRuns = 0;
  let unmeasuredCostRuns = 0;

  let totalMistakes = 0;
  let measuredMistakeRuns = 0;

  let unconfirmedModelRunsCount = 0;

  interface ConfigEntry {
    runs: ExecutionRecord[];
    totalScores: number[];
  }
  const configMap = new Map<string, ConfigEntry>();

  for (const r of filtered) {
    if (r.outcome?.reconciliation_state === 'completed') {
      completedRuns++;
    }

    const acceptanceStatus = r.outcome?.independent_acceptance?.status;
    if (acceptanceStatus === 'PASS') {
      passedRuns++;
    } else if (acceptanceStatus === 'FAIL') {
      failedRuns++;
    } else {
      unresolvedAcceptanceRuns++;
    }

    if (isFiniteNonNegative(r.timing?.elapsed_wall_ms)) {
      wallTimes.push(r.timing.elapsed_wall_ms);
    }
    if (isFiniteNonNegative(r.timing?.time_to_first_usable_result_ms)) {
      usableTimes.push(r.timing.time_to_first_usable_result_ms);
    }
    if (isFiniteNonNegative(r.timing?.time_to_first_accepted_result_ms)) {
      acceptedTimes.push(r.timing.time_to_first_accepted_result_ms);
    }

    // Usage tokens: status must be explicitly 'measured'
    // Estimates, unknown, partial, unsupported are never treated as measured.
    if (r.usage && r.usage.measurement_status === 'measured' && r.usage.tokens) {
      const inTok = isFiniteNonNegative(r.usage.tokens.input) ? r.usage.tokens.input : null;
      const outTok = isFiniteNonNegative(r.usage.tokens.output) ? r.usage.tokens.output : null;
      const totTok = isFiniteNonNegative(r.usage.tokens.total) ? r.usage.tokens.total : null;
      const reasTok = isFiniteNonNegative(r.usage.tokens.reasoning) ? r.usage.tokens.reasoning : null;
      const cacheTok = isFiniteNonNegative(r.usage.tokens.cache_read) ? r.usage.tokens.cache_read : null;

      let runHasMeasuredTokens = false;

      if (inTok !== null) {
        measuredInputTokens += inTok;
        measuredInputRuns++;
        runHasMeasuredTokens = true;
      }
      if (outTok !== null) {
        measuredOutputTokens += outTok;
        measuredOutputRuns++;
        runHasMeasuredTokens = true;
      }
      if (reasTok !== null) {
        measuredReasoningTokens += reasTok;
        measuredReasoningRuns++;
        runHasMeasuredTokens = true;
      }
      if (cacheTok !== null) {
        measuredCacheTokens += cacheTok;
        measuredCacheRuns++;
        runHasMeasuredTokens = true;
      }

      // Grand total calculation:
      // If total is present, use it. Otherwise fallback to input + output.
      // Reasoning and cache subsets are NEVER additive to grand total.
      let runGrand: number | null = null;
      if (totTok !== null) {
        runGrand = totTok;
      } else if (inTok !== null && outTok !== null) {
        runGrand = inTok + outTok;
      }

      if (runGrand !== null) {
        measuredGrandTokens += runGrand;
        measuredGrandRuns++;
        runHasMeasuredTokens = true;
      }

      if (runHasMeasuredTokens) {
        measuredTokenRuns++;
      }
    }

    // Cost: Explicit USD only
    // Measured zero survives as 0. Non-USD and unmeasured are tracked in coverage.
    const billedCost = r.cost?.actual_billed_marginal_cost;
    if (billedCost && typeof billedCost === 'object') {
      const curr = typeof billedCost.currency === 'string' ? billedCost.currency.trim().toUpperCase() : '';
      const amt = billedCost.amount;

      if (curr === 'USD') {
        if (isFiniteNonNegative(amt)) {
          totalBilledUsd += amt;
          measuredUsdRuns++;
        } else {
          unmeasuredCostRuns++;
        }
      } else if (curr !== '') {
        nonUsdRuns++;
      } else {
        unmeasuredCostRuns++;
      }
    } else {
      unmeasuredCostRuns++;
    }

    // Mistakes: Must be array
    if (Array.isArray(r.mistakes)) {
      totalMistakes += r.mistakes.length;
      measuredMistakeRuns++;
    }

    // Confirmed model grouping only
    const isConfirmedModel =
      r.model &&
      r.model.confirmation_status === 'confirmed' &&
      typeof r.model.confirmed === 'string' &&
      r.model.confirmed.trim().length > 0;

    if (!isConfirmedModel) {
      unconfirmedModelRunsCount++;
    } else {
      const platform =
        typeof r.executor?.platform === 'string' && r.executor.platform.trim().length > 0
          ? r.executor.platform.trim()
          : 'unknown';
      const modelName = r.model.confirmed!.trim();
      const effort =
        typeof r.model?.effort === 'string' && r.model.effort.trim().length > 0
          ? r.model.effort.trim()
          : 'default';
      const cfgKey = JSON.stringify([platform, modelName, effort]);

      if (!configMap.has(cfgKey)) {
        configMap.set(cfgKey, { runs: [], totalScores: [] });
      }
      const entry = configMap.get(cfgKey)!;
      entry.runs.push(r);

      // Incomplete covered_score is NEVER averaged as full score
      if (isFiniteNonNegative(r.assessment?.total_score)) {
        entry.totalScores.push(r.assessment!.total_score);
      }
    }
  }

  const configurations = Array.from(configMap.entries()).map(([config_key, { runs }]) => {
    const pCount = runs.filter(r => r.outcome?.independent_acceptance?.status === 'PASS').length;
    const fCount = runs.filter(r => r.outcome?.independent_acceptance?.status === 'FAIL').length;
    const verified = pCount + fCount;

    const wTimes = runs
      .map(r => r.timing?.elapsed_wall_ms)
      .filter((v): v is number => isFiniteNonNegative(v));
    const uTimes = runs
      .map(r => r.timing?.time_to_first_usable_result_ms)
      .filter((v): v is number => isFiniteNonNegative(v));

    return {
      config_key,
      runs_count: runs.length,
      verified_runs: verified,
      pass_rate: verified > 0 ? pCount / verified : null,
      mean_score: comparableMeanScore(runs),
      median_wall_ms: calculateMedian(wTimes),
      median_first_usable_ms: calculateMedian(uTimes)
    };
  });

  const verifiedAcceptanceTotal = passedRuns + failedRuns;

  return {
    evidence_scope: 'DECLARED_TELEMETRY',
    total_records: records.length,
    deduplicated_admitted_records: admitted.length,
    snapshot_accounting: {
      identical_duplicates_dropped: dedup.identicalDuplicatesCount,
      conflicting_record_ids_excluded: dedup.conflictingRecordIdsCount,
      conflicting_records_excluded: dedup.conflictingRecordsCount,
      invalid_records_excluded: dedup.invalidRecordsCount
    },
    provenance_breakdown: {
      genuine_ai_records: genuineAiCount,
      synthetic_records: syntheticCount,
      instrumentation_canaries: canaryCount,
      unknown_or_other_provenance: unknownProvenanceCount
    },
    metrics: {
      completed_runs: completedRuns,
      pass_rate: verifiedAcceptanceTotal > 0 ? passedRuns / verifiedAcceptanceTotal : null,
      acceptance_coverage: {
        verified_runs: verifiedAcceptanceTotal,
        passed_runs: passedRuns,
        failed_runs: failedRuns,
        unresolved_runs: unresolvedAcceptanceRuns
      },
      wall_duration_ms: {
        median: calculateMedian(wallTimes),
        total: wallTimes.length > 0 && isFiniteNonNegative(wallTimes.reduce((a, b) => a + b, 0)) ? wallTimes.reduce((a, b) => a + b, 0) : null,
        measured_runs: wallTimes.length,
        unmeasured_runs: filtered.length - wallTimes.length
      },
      time_to_first_usable_ms: {
        median: calculateMedian(usableTimes),
        measured_runs: usableTimes.length,
        unmeasured_runs: filtered.length - usableTimes.length
      },
      time_to_first_accepted_ms: {
        median: calculateMedian(acceptedTimes),
        measured_runs: acceptedTimes.length,
        unmeasured_runs: filtered.length - acceptedTimes.length
      },
      tokens: {
        total_measured_runs: measuredTokenRuns,
        unmeasured_runs: filtered.length - measuredTokenRuns,
        input_total: measuredInputRuns > 0 && isFiniteNonNegative(measuredInputTokens) ? measuredInputTokens : null,
        output_total: measuredOutputRuns > 0 && isFiniteNonNegative(measuredOutputTokens) ? measuredOutputTokens : null,
        reasoning_total: measuredReasoningRuns > 0 && isFiniteNonNegative(measuredReasoningTokens) ? measuredReasoningTokens : null,
        cache_read_total: measuredCacheRuns > 0 && isFiniteNonNegative(measuredCacheTokens) ? measuredCacheTokens : null,
        grand_total: measuredGrandRuns > 0 && isFiniteNonNegative(measuredGrandTokens) ? measuredGrandTokens : null,
        measured_coverage: {
          input_runs: measuredInputRuns,
          output_runs: measuredOutputRuns,
          reasoning_runs: measuredReasoningRuns,
          cache_read_runs: measuredCacheRuns,
          grand_total_runs: measuredGrandRuns
        }
      },
      cost: {
        total_billed_marginal_usd: measuredUsdRuns > 0 && isFiniteNonNegative(totalBilledUsd) ? totalBilledUsd : null,
        measured_usd_runs: measuredUsdRuns,
        non_usd_runs: nonUsdRuns,
        unmeasured_cost_runs: unmeasuredCostRuns,
        has_unmeasured_or_foreign_cost: nonUsdRuns + unmeasuredCostRuns > 0
      },
      mistakes: {
        total: measuredMistakeRuns > 0 ? totalMistakes : null,
        measured_runs: measuredMistakeRuns,
        unmeasured_runs: filtered.length - measuredMistakeRuns
      }
    },
    configurations,
    unconfirmed_model_runs_count: unconfirmedModelRunsCount
  };
}

export interface DecisionDistributionRoute {
  config_key: string;
  runs_count: number;
  has_sample_coverage: boolean;
  median_first_usable_s: number | null;
  pass_rate: number | null;
  mean_score: number | null;
}

export interface DecisionCurvesView {
  routing_authority: 'NONE';
  advisory_notice: string;
  task_family: string;
  sample_coverage_threshold: number;
  all_routes_meet_coverage: boolean;
  distributions: DecisionDistributionRoute[];
  non_monotonic_alerts: string[];
}

/**
 * Computes an empirical decision distribution view for telemetry observation.
 * Routing Authority: NONE. Strictly advisory factual distributions; zero recommendations.
 * Sample threshold represents sample coverage (finite integer >= 3), not statistical confidence.
 */
export function computeDecisionCurvesView(
  records: ExecutionRecord[],
  options: {
    taskFamily?: string;
    minConfidenceSamples?: number;
    sampleCoverageThreshold?: number;
  } = {}
): DecisionCurvesView {
  const taskFamily = options.taskFamily || 'contract_audit';

  // Sample threshold is coverage, not statistical confidence; finite integer min >= 3
  const rawThreshold = options.sampleCoverageThreshold ?? options.minConfidenceSamples ?? 3;
  const sampleCoverageThreshold =
    typeof rawThreshold === 'number' && Number.isFinite(rawThreshold)
      ? Math.max(3, Math.floor(rawThreshold))
      : 3;

  // Deduplicate snapshots first
  const dedup = resolveRecordSnapshots(records);

  // Filter: genuine AI records in the specified task family with confirmed models
  const genuineRecords = dedup.admitted.filter(
    r =>
      isGenuineAiPerformanceRecord(r) &&
      r.task_context?.task_family === taskFamily &&
      r.model?.confirmation_status === 'confirmed' &&
      typeof r.model?.confirmed === 'string' &&
      r.model.confirmed.trim().length > 0
  );

  const configGroups = new Map<string, { runs: ExecutionRecord[]; totalScores: number[] }>();
  for (const r of genuineRecords) {
    const platform =
      typeof r.executor?.platform === 'string' && r.executor.platform.trim().length > 0
        ? r.executor.platform.trim()
        : 'unknown';
    const model = r.model.confirmed!.trim();
    const effort =
      typeof r.model?.effort === 'string' && r.model.effort.trim().length > 0
        ? r.model.effort.trim()
        : 'default';
    const cfgKey = JSON.stringify([platform, model, effort]);

    if (!configGroups.has(cfgKey)) {
      configGroups.set(cfgKey, { runs: [], totalScores: [] });
    }
    const entry = configGroups.get(cfgKey)!;
    entry.runs.push(r);

    // Incomplete covered_score is never averaged as full score
    if (isFiniteNonNegative(r.assessment?.total_score)) {
      entry.totalScores.push(r.assessment!.total_score);
    }
  }

  const distributions: DecisionDistributionRoute[] = Array.from(configGroups.entries())
    .map(([config_key, { runs }]) => {
      const usableTimes = runs
        .map(r => r.timing?.time_to_first_usable_result_ms)
        .filter((v): v is number => isFiniteNonNegative(v));
      const medUsable = calculateMedian(usableTimes);

      const pCount = runs.filter(r => r.outcome?.independent_acceptance?.status === 'PASS').length;
      const fCount = runs.filter(r => r.outcome?.independent_acceptance?.status === 'FAIL').length;
      const verified = pCount + fCount;

      return {
        config_key,
        runs_count: runs.length,
        has_sample_coverage: runs.length >= sampleCoverageThreshold,
        median_first_usable_s: medUsable !== null ? Number((medUsable / 1000).toFixed(2)) : null,
        pass_rate: verified > 0 ? pCount / verified : null,
        mean_score: comparableMeanScore(runs)
      };
    })
    .sort((a, b) => a.config_key.localeCompare(b.config_key));

  const allRoutesMeetCoverage =
    distributions.length > 0 && distributions.every(d => d.has_sample_coverage);

  // No provider-neutral effort ordering or paired-case contract exists in this telemetry view.
  // Preserve the field for compatibility, but do not infer comparisons or rankings.
  const nonMonotonicAlerts: string[] = [];

  return {
    routing_authority: 'NONE',
    advisory_notice:
      'Declared telemetry fields only, not authenticated provider/device/live evidence; zero routing authority or recommendation signals.',
    task_family: taskFamily,
    sample_coverage_threshold: sampleCoverageThreshold,
    all_routes_meet_coverage: allRoutesMeetCoverage,
    distributions,
    non_monotonic_alerts: nonMonotonicAlerts
  };
}
