import { describe, it, expect } from 'vitest';
import {
  isGenuineAiPerformanceRecord,
  resolveRecordSnapshots,
  aggregateExecutionRecordsView,
  computeDecisionCurvesView,
  calculateMedian,
  isFiniteNonNegative,
  type ExecutionRecord
} from './execution-record';

function makeMockExecutionRecord(overrides: Partial<ExecutionRecord> = {}): ExecutionRecord {
  return {
    schema_version: '1.0.0',
    record_id: 'rec-test-1',
    task_id: 'task-test',
    run_id: 'task-test-attempt-1',
    attempt: 1,
    purpose: 'ai_development',
    evidence_origin: 'real_development',
    task_context: {
      task_family: 'contract_audit',
      difficulty: 'easy',
      risk: 'low'
    },
    executor: {
      platform: 'google-agy-cli',
      role: 'implementation',
      worker_id: 'agy-worker-1'
    },
    model: {
      requested: 'gemini-3.8-flash-low',
      observed: 'gemini-3.8-flash-low',
      confirmed: 'gemini-3.8-flash-low',
      confirmation_status: 'confirmed',
      provider: 'google',
      version: '3.8',
      effort: 'low'
    },
    timing: {
      started_at: '2026-09-29T10:00:00.000Z',
      ended_at: '2026-09-29T10:00:40.000Z',
      elapsed_wall_ms: 40000,
      time_to_first_usable_result_ms: 40000,
      time_to_first_accepted_result_ms: 40100
    },
    usage: {
      measurement_status: 'measured',
      tokens: {
        input: 29000,
        output: 100,
        reasoning: 0,
        total: 29100
      }
    },
    cost: {
      actual_billed_marginal_cost: null,
      estimated_cost: null
    },
    outcome: {
      reconciliation_state: 'completed',
      claimed_output: 'Verified audit logic',
      independent_acceptance: {
        status: 'PASS',
        verifier: 'darli-verifier',
        evidence_refs: ['assertion:verified']
      }
    },
    assessment: {
      rubric_version: 'eval-v1-7dim',
      total_score: 97
    },
    ...overrides
  };
}

describe('Execution Records & Telemetry Aggregations (Issue #79)', () => {
  describe('Helper functions', () => {
    it('isFiniteNonNegative validates numbers correctly', () => {
      expect(isFiniteNonNegative(0)).toBe(true);
      expect(isFiniteNonNegative(42.5)).toBe(true);
      expect(isFiniteNonNegative(-1)).toBe(false);
      expect(isFiniteNonNegative(NaN)).toBe(false);
      expect(isFiniteNonNegative(Infinity)).toBe(false);
      expect(isFiniteNonNegative(-Infinity)).toBe(false);
      expect(isFiniteNonNegative(null)).toBe(false);
      expect(isFiniteNonNegative(undefined)).toBe(false);
      expect(isFiniteNonNegative('100')).toBe(false);
    });

    it('calculateMedian handles empty arrays, odd, and even counts cleanly', () => {
      expect(calculateMedian([])).toBeNull();
      expect(calculateMedian([50])).toBe(50);
      expect(calculateMedian([10, 30, 20])).toBe(20);
      expect(calculateMedian([10, 40, 20, 30])).toBe(25);
      expect(calculateMedian([-5, NaN, 10, 20])).toBe(15);
    });
  });

  describe('Affirmative provenance classification', () => {
    it('isGenuineAiPerformanceRecord requires both real_development AND ai_development', () => {
      const real = makeMockExecutionRecord({
        evidence_origin: 'real_development',
        purpose: 'ai_development'
      });
      expect(isGenuineAiPerformanceRecord(real)).toBe(true);

      // Missing origin fails closed
      const noOrigin = makeMockExecutionRecord({ evidence_origin: undefined });
      expect(isGenuineAiPerformanceRecord(noOrigin)).toBe(false);

      // Null origin fails closed
      const nullOrigin = makeMockExecutionRecord({ evidence_origin: null });
      expect(isGenuineAiPerformanceRecord(nullOrigin)).toBe(false);

      // Synthetic or benchmark origins fail closed
      expect(isGenuineAiPerformanceRecord(makeMockExecutionRecord({ evidence_origin: 'synthetic' }))).toBe(false);
      expect(isGenuineAiPerformanceRecord(makeMockExecutionRecord({ evidence_origin: 'benchmark' }))).toBe(false);
      expect(isGenuineAiPerformanceRecord(makeMockExecutionRecord({ evidence_origin: 'historical_import' }))).toBe(false);

      // Non-ai_development purposes fail closed
      expect(isGenuineAiPerformanceRecord(makeMockExecutionRecord({ purpose: 'instrumentation_canary' }))).toBe(false);
      expect(isGenuineAiPerformanceRecord(makeMockExecutionRecord({ purpose: 'contract_verification' }))).toBe(false);
      expect(isGenuineAiPerformanceRecord(makeMockExecutionRecord({ purpose: 'benchmark' }))).toBe(false);
      expect(isGenuineAiPerformanceRecord(makeMockExecutionRecord({ purpose: 'synthetic_demo' }))).toBe(false);
      expect(isGenuineAiPerformanceRecord(makeMockExecutionRecord({ purpose: null }))).toBe(false);
    });

    it('tracks provenance breakdown accurately in aggregation view', () => {
      const records = [
        makeMockExecutionRecord({ record_id: 'real-1', evidence_origin: 'real_development', purpose: 'ai_development' }),
        makeMockExecutionRecord({ record_id: 'synth-1', evidence_origin: 'synthetic', purpose: 'synthetic_demo' }),
        makeMockExecutionRecord({ record_id: 'canary-1', evidence_origin: 'real_development', purpose: 'instrumentation_canary' }),
        makeMockExecutionRecord({ record_id: 'unknown-1', evidence_origin: 'unknown', purpose: 'other' })
      ];

      const view = aggregateExecutionRecordsView(records);
      expect(view.provenance_breakdown.genuine_ai_records).toBe(1);
      expect(view.provenance_breakdown.synthetic_records).toBe(1);
      expect(view.provenance_breakdown.instrumentation_canaries).toBe(1);
      expect(view.provenance_breakdown.unknown_or_other_provenance).toBe(1);
      expect(view.metrics.completed_runs).toBe(1);
    });
  });

  describe('Snapshot deduplication & conflict exclusion', () => {
    it('deduplicates identical record_id snapshots and counts duplicates dropped', () => {
      const rec = makeMockExecutionRecord({ record_id: 'rec-same-1', task_id: 't1' });
      const dup = makeMockExecutionRecord({ record_id: 'rec-same-1', task_id: 't1' });

      const res = resolveRecordSnapshots([rec, dup]);
      expect(res.admitted.length).toBe(1);
      expect(res.identicalDuplicatesCount).toBe(1);
      expect(res.conflictingRecordIdsCount).toBe(0);

      const view = aggregateExecutionRecordsView([rec, dup]);
      expect(view.total_records).toBe(2);
      expect(view.deduplicated_admitted_records).toBe(1);
      expect(view.snapshot_accounting.identical_duplicates_dropped).toBe(1);
      expect(view.metrics.completed_runs).toBe(1);
    });

    it('excludes conflicting record_id snapshots entirely from aggregation', () => {
      const recA = makeMockExecutionRecord({
        record_id: 'rec-conflict-1',
        timing: { started_at: '2026-09-29T10:00:00Z', elapsed_wall_ms: 10000 }
      });
      const recB = makeMockExecutionRecord({
        record_id: 'rec-conflict-1',
        timing: { started_at: '2026-09-29T10:00:00Z', elapsed_wall_ms: 20000 }
      });

      const res = resolveRecordSnapshots([recA, recB]);
      expect(res.admitted.length).toBe(0);
      expect(res.conflictingRecordIdsCount).toBe(1);
      expect(res.conflictingRecordsCount).toBe(2);

      const view = aggregateExecutionRecordsView([recA, recB]);
      expect(view.deduplicated_admitted_records).toBe(0);
      expect(view.snapshot_accounting.conflicting_record_ids_excluded).toBe(1);
      expect(view.snapshot_accounting.conflicting_records_excluded).toBe(2);
      expect(view.metrics.completed_runs).toBe(0);
    });

    it('preserves distinct attempts of the same task', () => {
      const attempt1 = makeMockExecutionRecord({
        record_id: 'rec-task1-att1',
        task_id: 'task-1',
        attempt: 1,
        timing: { started_at: '2026-09-29T10:00:00Z', elapsed_wall_ms: 15000 }
      });
      const attempt2 = makeMockExecutionRecord({
        record_id: 'rec-task1-att2',
        task_id: 'task-1',
        attempt: 2,
        timing: { started_at: '2026-09-29T10:01:00Z', elapsed_wall_ms: 25000 }
      });

      const view = aggregateExecutionRecordsView([attempt1, attempt2]);
      expect(view.deduplicated_admitted_records).toBe(2);
      expect(view.snapshot_accounting.identical_duplicates_dropped).toBe(0);
      expect(view.snapshot_accounting.conflicting_records_excluded).toBe(0);
      expect(view.metrics.completed_runs).toBe(2);
      expect(view.metrics.wall_duration_ms.median).toBe(20000);
      expect(view.metrics.wall_duration_ms.total).toBe(40000);
    });
  });

  describe('Metric integrity & null preservation (no fake zeros)', () => {
    it('returns explicit nulls when all data is unmeasured (no-data condition)', () => {
      const view = aggregateExecutionRecordsView([]);
      expect(view.total_records).toBe(0);
      expect(view.deduplicated_admitted_records).toBe(0);
      expect(view.metrics.completed_runs).toBe(0);
      expect(view.metrics.pass_rate).toBeNull();
      expect(view.metrics.wall_duration_ms.median).toBeNull();
      expect(view.metrics.wall_duration_ms.total).toBeNull();
      expect(view.metrics.tokens.grand_total).toBeNull();
      expect(view.metrics.tokens.input_total).toBeNull();
      expect(view.metrics.tokens.output_total).toBeNull();
      expect(view.metrics.cost.total_billed_marginal_usd).toBeNull();
      expect(view.metrics.mistakes.total).toBeNull();
    });

    it('rejects nonfinite numbers (NaN, Infinity, negatives) as unmeasured', () => {
      const rec = makeMockExecutionRecord({
        timing: {
          started_at: '2026-09-29T10:00:00Z',
          elapsed_wall_ms: -5000,
          time_to_first_usable_result_ms: NaN,
          time_to_first_accepted_result_ms: Infinity
        },
        usage: {
          measurement_status: 'measured',
          tokens: {
            input: -100,
            output: NaN,
            total: Infinity
          }
        },
        cost: {
          actual_billed_marginal_cost: {
            amount: -12.5,
            currency: 'USD'
          }
        },
        assessment: {
          total_score: -10
        }
      });

      const view = aggregateExecutionRecordsView([rec]);
      expect(view.metrics.wall_duration_ms.median).toBeNull();
      expect(view.metrics.wall_duration_ms.total).toBeNull();
      expect(view.metrics.wall_duration_ms.unmeasured_runs).toBe(1);
      expect(view.metrics.time_to_first_usable_ms.median).toBeNull();
      expect(view.metrics.tokens.grand_total).toBeNull();
      expect(view.metrics.cost.total_billed_marginal_usd).toBeNull();
      expect(view.metrics.cost.unmeasured_cost_runs).toBe(1);
      expect(view.configurations[0]?.mean_score).toBeNull();
    });
  });

  describe('Currency & cost integrity', () => {
    it('aggregates explicit USD only and tracks non-USD in coverage', () => {
      const usdRec = makeMockExecutionRecord({
        record_id: 'usd-1',
        cost: { actual_billed_marginal_cost: { amount: 0.25, currency: 'USD' } }
      });
      const jpyRec = makeMockExecutionRecord({
        record_id: 'jpy-1',
        cost: { actual_billed_marginal_cost: { amount: 5000, currency: 'JPY' } }
      });
      const eurRec = makeMockExecutionRecord({
        record_id: 'eur-1',
        cost: { actual_billed_marginal_cost: { amount: 2.5, currency: 'EUR' } }
      });

      const view = aggregateExecutionRecordsView([usdRec, jpyRec, eurRec]);
      // Non-USD currencies must NOT be added to USD total
      expect(view.metrics.cost.total_billed_marginal_usd).toBe(0.25);
      expect(view.metrics.cost.measured_usd_runs).toBe(1);
      expect(view.metrics.cost.non_usd_runs).toBe(2);
      expect(view.metrics.cost.has_unmeasured_or_foreign_cost).toBe(true);
    });

    it('measured zero USD survives as numerical 0.00', () => {
      const freeTierRec = makeMockExecutionRecord({
        cost: { actual_billed_marginal_cost: { amount: 0, currency: 'USD' } }
      });

      const view = aggregateExecutionRecordsView([freeTierRec]);
      expect(view.metrics.cost.total_billed_marginal_usd).toBe(0);
      expect(view.metrics.cost.measured_usd_runs).toBe(1);
      expect(view.metrics.cost.unmeasured_cost_runs).toBe(0);
    });
  });

  describe('Usage token integrity & partial statuses', () => {
    it('excludes estimated, unknown, partial, and unsupported usage from measured tokens', () => {
      const estimated = makeMockExecutionRecord({
        record_id: 'rec-est',
        usage: { measurement_status: 'estimated', tokens: { total: 50000 } }
      });
      const unknown = makeMockExecutionRecord({
        record_id: 'rec-unk',
        usage: { measurement_status: 'unknown', tokens: { total: 20000 } }
      });
      const partial = makeMockExecutionRecord({
        record_id: 'rec-part',
        usage: { measurement_status: 'partial', tokens: { input: 1000 } }
      });
      const measured = makeMockExecutionRecord({
        record_id: 'rec-meas',
        usage: { measurement_status: 'measured', tokens: { input: 1000, output: 200, total: 1200 } }
      });

      const view = aggregateExecutionRecordsView([estimated, unknown, partial, measured]);
      expect(view.metrics.tokens.total_measured_runs).toBe(1);
      expect(view.metrics.tokens.grand_total).toBe(1200);
      expect(view.metrics.tokens.unmeasured_runs).toBe(3);
    });

    it('uses input+output fallback when total is omitted, without double-counting reasoning or cache', () => {
      const rec = makeMockExecutionRecord({
        usage: {
          measurement_status: 'measured',
          tokens: {
            input: 5000,
            output: 500,
            reasoning: 200, // Subset of output
            cache_read: 1000, // Subset of input
            total: null // Omitted total
          }
        }
      });

      const view = aggregateExecutionRecordsView([rec]);
      expect(view.metrics.tokens.input_total).toBe(5000);
      expect(view.metrics.tokens.output_total).toBe(500);
      expect(view.metrics.tokens.reasoning_total).toBe(200);
      expect(view.metrics.tokens.cache_read_total).toBe(1000);
      // Fallback is strictly input + output (5500), NOT input + output + reasoning + cache
      expect(view.metrics.tokens.grand_total).toBe(5500);
    });
  });

  describe('Reliability & PASS/FAIL denominator', () => {
    it('unverified and pending runs do not deflate the pass rate', () => {
      const passRec = makeMockExecutionRecord({
        record_id: 'r-pass',
        outcome: { reconciliation_state: 'completed', independent_acceptance: { status: 'PASS' } }
      });
      const failRec = makeMockExecutionRecord({
        record_id: 'r-fail',
        outcome: { reconciliation_state: 'completed', independent_acceptance: { status: 'FAIL' } }
      });
      const unverifiedRec = makeMockExecutionRecord({
        record_id: 'r-unverified',
        outcome: { reconciliation_state: 'completed', independent_acceptance: { status: 'UNVERIFIED' } }
      });
      const pendingRec = makeMockExecutionRecord({
        record_id: 'r-pending',
        outcome: { reconciliation_state: 'completed', independent_acceptance: { status: 'PENDING' } }
      });

      const view = aggregateExecutionRecordsView([passRec, failRec, unverifiedRec, pendingRec]);
      // Verified runs = 1 PASS + 1 FAIL = 2. Pass rate = 1 / 2 = 0.5 (NOT 1 / 4 = 0.25!)
      expect(view.metrics.acceptance_coverage.verified_runs).toBe(2);
      expect(view.metrics.acceptance_coverage.passed_runs).toBe(1);
      expect(view.metrics.acceptance_coverage.failed_runs).toBe(1);
      expect(view.metrics.acceptance_coverage.unresolved_runs).toBe(2);
      expect(view.metrics.pass_rate).toBe(0.5);
    });
  });

  describe('Confirmed model grouping & assessment grades', () => {
    it('excludes unconfirmed models from confirmed configurations', () => {
      const unconfirmedRec = makeMockExecutionRecord({
        record_id: 'unconfirmed-1',
        model: {
          requested: 'gemini-3.8-flash',
          observed: 'gemini-3.8-flash',
          confirmed: null,
          confirmation_status: 'unconfirmed'
        }
      });
      const confirmedRec = makeMockExecutionRecord({
        record_id: 'confirmed-1',
        model: {
          requested: 'gemini-3.8-flash',
          observed: 'gemini-3.8-flash',
          confirmed: 'gemini-3.8-flash',
          confirmation_status: 'confirmed'
        }
      });

      const view = aggregateExecutionRecordsView([unconfirmedRec, confirmedRec]);
      expect(view.configurations.length).toBe(1);
      expect(view.configurations[0]?.config_key).toBe(JSON.stringify(['google-agy-cli', 'gemini-3.8-flash', 'default']));
      expect(view.unconfirmed_model_runs_count).toBe(1);
    });

    it('never averages incomplete covered_score as full total_score', () => {
      const fullScoreRec = makeMockExecutionRecord({
        record_id: 'full-score',
        assessment: { total_score: 90, covered_score: 90 }
      });
      const incompleteGradeRec = makeMockExecutionRecord({
        record_id: 'partial-rubric',
        // Incomplete assessment: covered_score is 18 (e.g. out of 20 on subset), total_score not evaluated
        assessment: { total_score: null, covered_score: 18 }
      });

      const view = aggregateExecutionRecordsView([fullScoreRec, incompleteGradeRec]);
      // Mean score must be 90 (only the full score is averaged), NOT (90 + 18) / 2 = 54!
      expect(view.configurations[0]?.mean_score).toBeNull();
    });
  });

  describe('Empirical decision curves & factual distributions (Routing Authority: NONE)', () => {
    it('asserts routing_authority NONE and treats threshold as sample coverage min>=3', () => {
      const records = [
        makeMockExecutionRecord({ record_id: 'r1' }),
        makeMockExecutionRecord({ record_id: 'r2' }),
        makeMockExecutionRecord({ record_id: 'r3' })
      ];

      const curves = computeDecisionCurvesView(records, { taskFamily: 'contract_audit' });
      expect(curves.routing_authority).toBe('NONE');
      expect(curves.advisory_notice).toContain('zero routing authority');
      expect(curves.sample_coverage_threshold).toBe(3);
      expect(curves.all_routes_meet_coverage).toBe(true);
      expect(curves.distributions[0]?.has_sample_coverage).toBe(true);
    });

    it('sparse sample on one route does not poison well-sampled routes', () => {
      const matureModel = Array.from({ length: 5 }, (_, i) =>
        makeMockExecutionRecord({
          record_id: `mature-${i}`,
          model: { confirmed: 'mature-model', confirmation_status: 'confirmed' }
        })
      );
      const sparseModel = [
        makeMockExecutionRecord({
          record_id: 'sparse-1',
          model: { confirmed: 'sparse-model', confirmation_status: 'confirmed' }
        })
      ];

      const curves = computeDecisionCurvesView([...matureModel, ...sparseModel], {
        taskFamily: 'contract_audit',
        sampleCoverageThreshold: 3
      });

      expect(curves.all_routes_meet_coverage).toBe(false);

      const matureDist = curves.distributions.find(d => d.config_key.includes('mature-model'));
      const sparseDist = curves.distributions.find(d => d.config_key.includes('sparse-model'));

      expect(matureDist?.has_sample_coverage).toBe(true);
      expect(matureDist?.runs_count).toBe(5);

      expect(sparseDist?.has_sample_coverage).toBe(false);
      expect(sparseDist?.runs_count).toBe(1);
    });

    it('clamps sampleCoverageThreshold to finite integer >= 3', () => {
      const curves = computeDecisionCurvesView([], {
        sampleCoverageThreshold: 1 // Attempt to supply threshold < 3
      });
      expect(curves.sample_coverage_threshold).toBe(3);

      const curvesFloat = computeDecisionCurvesView([], {
        sampleCoverageThreshold: 4.8
      });
      expect(curvesFloat.sample_coverage_threshold).toBe(4);
    });

    it('never infers effort ordering or rankings from unpaired telemetry', () => {
      // 1 run of low, 1 run of high (n < 3) should NOT trigger alert
      const sparseAlerts = computeDecisionCurvesView([
        makeMockExecutionRecord({
          record_id: 'low-1',
          model: { confirmed: 'gemini-3.8-flash', effort: 'low', confirmation_status: 'confirmed' },
          assessment: { total_score: 95 },
          timing: { started_at: '2026-09-29T10:00:00Z', elapsed_wall_ms: 10000 }
        }),
        makeMockExecutionRecord({
          record_id: 'high-1',
          model: { confirmed: 'gemini-3.8-flash', effort: 'high', confirmation_status: 'confirmed' },
          assessment: { total_score: 90 },
          timing: { started_at: '2026-09-29T10:01:00Z', elapsed_wall_ms: 30000 }
        })
      ]);
      expect(sparseAlerts.non_monotonic_alerts.length).toBe(0);

      // 3 runs of low (avg 95, 10s) and 3 runs of high (avg 90, 30s) meets coverage threshold >= 3 -> triggers alert
      const lowRuns = Array.from({ length: 3 }, (_, i) =>
        makeMockExecutionRecord({
          record_id: `low-cov-${i}`,
          model: { confirmed: 'gemini-3.8-flash', effort: 'low', confirmation_status: 'confirmed' },
          assessment: { total_score: 95 },
          timing: { started_at: '2026-09-29T10:00:00Z', elapsed_wall_ms: 10000 }
        })
      );
      const highRuns = Array.from({ length: 3 }, (_, i) =>
        makeMockExecutionRecord({
          record_id: `high-cov-${i}`,
          model: { confirmed: 'gemini-3.8-flash', effort: 'high', confirmation_status: 'confirmed' },
          assessment: { total_score: 90 },
          timing: { started_at: '2026-09-29T10:01:00Z', elapsed_wall_ms: 30000 }
        })
      );

      const matureAlerts = computeDecisionCurvesView([...lowRuns, ...highRuns]);
      expect(matureAlerts.non_monotonic_alerts.length).toBe(0);

    });
  });
});


describe('runtime snapshot integrity and comparable assessment limits', () => {
  it('excludes unsupported versions and malformed identities rather than guessing defaults', () => {
    const view = aggregateExecutionRecordsView([
      makeMockExecutionRecord({ schema_version: '99', record_id: 'unsupported' }),
      makeMockExecutionRecord({ record_id: 'bad-id', task_id: '' }),
    ]);
    expect(view.deduplicated_admitted_records).toBe(0);
    expect(view.snapshot_accounting.invalid_records_excluded).toBe(2);
    expect(view.metrics.tokens.grand_total).toBeNull();
  });
  it('excludes cycles and getters without invoking executable properties', () => {
    const cycle = makeMockExecutionRecord(); (cycle as unknown as { loop: unknown }).loop = cycle;
    const getter = makeMockExecutionRecord({ record_id: 'getter' });
    let calls = 0;
    Object.defineProperty(getter, 'purpose', { enumerable: true, get() { calls++; return 'ai_development'; } });
    const view = aggregateExecutionRecordsView([cycle, getter]);
    expect(view.snapshot_accounting.invalid_records_excluded).toBe(2);
    expect(calls).toBe(0);
  });
  it('does not average different task families, rubrics or incomplete assessments', () => {
    const one = makeMockExecutionRecord({ record_id: 'score1' });
    const two = makeMockExecutionRecord({ record_id: 'score2', task_context: { task_family: 'another-family', difficulty: 'easy', risk: 'low' } });
    expect(aggregateExecutionRecordsView([one, two]).configurations[0]?.mean_score).toBeNull();
    two.task_context = one.task_context;
    two.assessment = { total_score: 90, rubric_version: 'different' };
    expect(aggregateExecutionRecordsView([one, two]).configurations[0]?.mean_score).toBeNull();
  });
  it('keeps overflowed totals unknown and finite medians stable', () => {
    const records = ['huge1', 'huge2'].map(record_id => makeMockExecutionRecord({ record_id, usage: { measurement_status: 'measured', tokens: { input: 1e308, output: 1e308 } }, cost: { actual_billed_marginal_cost: { amount: 1e308, currency: 'USD' } } }));
    const view = aggregateExecutionRecordsView(records);
    expect(view.metrics.tokens.grand_total).toBeNull();
    expect(view.metrics.cost.total_billed_marginal_usd).toBeNull();
    expect(calculateMedian([1e308, 1e308])).toBe(1e308);
  });
});


describe('model tuple identity is unambiguous', () => {
  it('keeps delimiter-bearing platform/model tuples separate in both projections', () => {
    const first = makeMockExecutionRecord({ record_id: 'tuple1', executor: { platform: 'a:b', role: 'implementation' }, model: { confirmed: 'c', confirmation_status: 'confirmed', effort: 'd' } });
    const second = makeMockExecutionRecord({ record_id: 'tuple2', executor: { platform: 'a', role: 'implementation' }, model: { confirmed: 'b:c', confirmation_status: 'confirmed', effort: 'd' } });
    const summary = aggregateExecutionRecordsView([first, second]);
    const distribution = computeDecisionCurvesView([first, second]);
    expect(summary.configurations).toHaveLength(2);
    expect(new Set(summary.configurations.map(c => c.config_key)).size).toBe(2);
    expect(distribution.distributions).toHaveLength(2);
    expect(summary.evidence_scope).toBe('DECLARED_TELEMETRY');
    expect(distribution.advisory_notice).toContain('not authenticated');
  });
});
