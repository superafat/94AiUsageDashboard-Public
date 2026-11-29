import { describe, expect, it } from 'vitest';
import { projectComputeObservations, ProjectComputeObservationsOptions } from './compute-observation';

const DEFAULT_OPTIONS: ProjectComputeObservationsOptions = {
  expectedUserId: 'alice',
  now: new Date('2026-09-28T10:00:00Z'),
};

const SYNTHETIC_SHA = 'a'.repeat(64);

function makeValidEvalObservation(overrides: Record<string, unknown> = {}) {
  return {
    schema_version: '1.0.0',
    task_id: 'issue10',
    attempt_id: '1',
    environment: {
      backend: 'custom',
      device: 'cpu'
    },
    digests: {
      source_digest: `sha256:${SYNTHETIC_SHA}`,
      input_digest: `sha256:${SYNTHETIC_SHA}`,
      output_digest: `sha256:${SYNTHETIC_SHA}`
    },
    timing: {
      started_at: '2026-09-28T09:00:00.000Z',
      completed_at: '2026-09-28T09:01:00.000Z',
      wall_seconds: 60
    },
    resource_observations: [
      {
        resource_type: 'cpu_seconds',
        quantity: 1.2,
        unit: 's',
        quality: 'measured',
        device_label: 'cpu'
      }
    ],
    product_contexts: ['agy-cli'],
    ...overrides
  };
}

describe('compute-observation defect 1: Explicit user binding', () => {
  it('rejects raw scope userId if it contradicts expectedUserId', () => {
    const raw = {
      schemaVersion: 1,
      task: { taskId: 'issue10', attemptId: '1', productContexts: ['agy-cli'] },
      producer: { producerId: 'p', environment: 'local' },
      window: { startedAt: '2026-09-28T09:00:00Z', endedAt: 'unknown', durationMs: 0 },
      resources: [{ kind: 'local_cpu', unit: 's', value: 1, quality: 'measured' }],
      scope: { userId: 'bob' } // Conflict!
    };
    const result = projectComputeObservations([raw], DEFAULT_OPTIONS);
    expect(result.status).toBe('ERROR');
    expect(result.rejections[0]?.code).toBe('EXPECTED_USER_ID_MISMATCH');
  });

  it('labels importScope separately from verified user account binding UNKNOWN for Eval producer', () => {
    // Eval producer has no scope.userId
    const result = projectComputeObservations([makeValidEvalObservation()], DEFAULT_OPTIONS);
    expect(result.status).toBe('OK');
    expect(result.observations[0]?.importScope.userId).toBe('alice');
    expect(result.observations[0]?.accountBinding).toBe('UNKNOWN');
  });

  it('does not turn matching untrusted user text into verified account ownership', () => {
    const raw = {
      schemaVersion: 1,
      task: { taskId: 'issue10', attemptId: '1', productContexts: ['agy-cli'] },
      producer: { producerId: 'p', environment: 'local' },
      window: { startedAt: '2026-09-28T09:00:00Z', endedAt: 'unknown', durationMs: 0 },
      resources: [{ kind: 'local_cpu', unit: 's', value: 1, quality: 'measured' }],
      scope: { userId: 'alice' }
    };
    const result = projectComputeObservations([raw], DEFAULT_OPTIONS);
    expect(result.status).toBe('OK');
    expect(result.observations[0]?.accountBinding).toBe('UNKNOWN');
  });
});

describe('compute-observation defect 2 & 7: Missing/mismatch expected bindings', () => {
  it('fails if expectedSourceSha256 is supplied but actual is unknown', () => {
    const raw = makeValidEvalObservation();
    Reflect.deleteProperty(raw.digests, 'source_digest'); // -> unknown
    const result = projectComputeObservations([raw], { ...DEFAULT_OPTIONS, expectedSourceSha256: SYNTHETIC_SHA });
    expect(result.status).toBe('ERROR');
    expect(result.rejections[0]?.code).toBe('EXPECTED_BINDING_MISMATCH');
  });

  it('fails if expectedSourceSha256 mismatches actual', () => {
    const result = projectComputeObservations([makeValidEvalObservation()], { ...DEFAULT_OPTIONS, expectedSourceSha256: 'b'.repeat(64) });
    expect(result.status).toBe('ERROR');
    expect(result.rejections[0]?.code).toBe('EXPECTED_BINDING_MISMATCH');
  });

  it('fails if expectedProductContext mismatches', () => {
    const result = projectComputeObservations([makeValidEvalObservation()], { ...DEFAULT_OPTIONS, expectedProductContext: 'other-context' });
    expect(result.status).toBe('ERROR');
    expect(result.rejections[0]?.code).toBe('EXPECTED_BINDING_MISMATCH');
  });

  it('returns OK when expected bindings match successfully', () => {
    const result = projectComputeObservations([makeValidEvalObservation()], { 
      ...DEFAULT_OPTIONS, 
      expectedTaskId: 'issue10',
      expectedAttemptId: '1',
      expectedProductContext: 'agy-cli',
      expectedSourceSha256: SYNTHETIC_SHA,
      expectedInputSha256: SYNTHETIC_SHA,
      expectedResultSha256: SYNTHETIC_SHA
    });
    expect(result.status).toBe('OK');
    expect(result.observations).toHaveLength(1);
  });
});

describe('compute-observation defect 3: Unsupported schema versions', () => {
  it('rejects schema_version 99', () => {
    const result = projectComputeObservations([makeValidEvalObservation({ schema_version: '99' })], DEFAULT_OPTIONS);
    expect(result.status).toBe('ERROR');
    expect(result.rejections[0]?.code).toBe('UNSUPPORTED_SCHEMA_VERSION');
  });
});

describe('compute-observation defect 4: Resource kind and explicit unit map', () => {
  it('rejects colab_compute_unit with api_tokens', () => {
    const obs = makeValidEvalObservation({
      resource_observations: [{ kind: 'colab_compute_unit', quantity: 1, unit: 'api_tokens', quality: 'measured' }]
    });
    const result = projectComputeObservations([obs], DEFAULT_OPTIONS);
    expect(result.status).toBe('ERROR');
    expect(result.rejections[0]?.code).toBe('WRONG_UNIT');
  });

  it('accepts colab_compute_unit with cu', () => {
    const obs = makeValidEvalObservation({
      resource_observations: [{ kind: 'colab_compute_unit', quantity: 1, unit: 'cu', quality: 'measured' }]
    });
    const result = projectComputeObservations([obs], DEFAULT_OPTIONS);
    expect(result.status).toBe('OK');
  });

  it('maps wall_seconds to wall_duration', () => {
    const obs = makeValidEvalObservation({
      resource_observations: [{ resource_type: 'wall_seconds', quantity: 10, unit: 's', quality: 'measured' }]
    });
    const result = projectComputeObservations([obs], DEFAULT_OPTIONS);
    expect(result.status).toBe('OK');
    expect(result.observations[0]?.resources[0]?.kind).toBe('wall_duration');
  });
});

describe('compute-observation defect 5: Formats, Enums, Error Codes', () => {
  it('rejects unknown environment and falls back to unknown', () => {
    const obs = makeValidEvalObservation({ environment: { backend: 'custom', device: 'hacker-env' } });
    const result = projectComputeObservations([obs], DEFAULT_OPTIONS);
    expect(result.status).toBe('OK');
    expect(result.observations[0]?.producer.environment).toBe('unknown');
  });

  it('rejects non-64hex digests, falling back to unknown, which fails explicit binding', () => {
    const obs = makeValidEvalObservation({ digests: { source_digest: 'sha256:short' } });
    const result = projectComputeObservations([obs], { ...DEFAULT_OPTIONS, expectedSourceSha256: 'b'.repeat(64) });
    expect(result.status).toBe('ERROR');
    expect(result.rejections[0]?.code).toBe('EXPECTED_BINDING_MISMATCH');
  });

  it('never echoes arbitrary input exception strings', () => {
    const obs = makeValidEvalObservation({ task_id: 'a'.repeat(200) });
    const result = projectComputeObservations([obs], DEFAULT_OPTIONS);
    expect(result.rejections[0]?.code).toBe('INVALID_TASK_ID');
  });
});

describe('compute-observation defect 6: Timestamps and duration', () => {
  it('rejects negative durationMs', () => {
    const raw = {
      schemaVersion: 1,
      task: { taskId: 'issue10', attemptId: '1', productContexts: ['agy-cli'] },
      producer: { producerId: 'p', environment: 'local' },
      window: { startedAt: 'unknown', endedAt: 'unknown', durationMs: -1 },
      resources: [{ kind: 'local_cpu', unit: 's', value: 1, quality: 'measured' }]
    };
    const result = projectComputeObservations([raw], DEFAULT_OPTIONS);
    expect(result.status).toBe('ERROR');
    expect(result.rejections[0]?.code).toBe('INVALID_DURATION');
  });

  it('marks unknown timestamp as UNKNOWN_TIMESTAMP and isFresh=false', () => {
    const obs = makeValidEvalObservation();
    Reflect.deleteProperty(obs.timing, 'started_at');
    const result = projectComputeObservations([obs], DEFAULT_OPTIONS);
    expect(result.status).toBe('OK');
    expect(result.observations[0]?.freshness.isFresh).toBe(false);
    expect(result.observations[0]?.freshness.reasons).toContain('UNKNOWN_TIMESTAMP');
  });
});

describe('compute-observation defect 8: Cross-context duplicates and double count', () => {
  it('keeps one shared run record with productContexts list', () => {
    const obs = makeValidEvalObservation({ product_contexts: ['ctx1', 'ctx2'] });
    const result = projectComputeObservations([obs], DEFAULT_OPTIONS);
    expect(result.status).toBe('OK');
    expect(result.observations).toHaveLength(1);
    expect(result.observations[0]?.task.productContexts).toEqual(['ctx1', 'ctx2']);
  });

  it('throws CONFLICTING_DUPLICATE for identical task/attempt but differing resultSha256', () => {
    const obs1 = makeValidEvalObservation();
    const obs2 = makeValidEvalObservation({ digests: { ...obs1.digests, output_digest: 'sha256:' + 'b'.repeat(64) } });
    const result = projectComputeObservations([obs1, obs2], DEFAULT_OPTIONS);
    expect(result.status).toBe('ERROR'); // BOTH are dropped due to conflict
    expect(result.rejections).toHaveLength(1);
    expect(result.rejections[0]?.code).toBe('CONFLICTING_DUPLICATE');
  });

  it('doubleCountFree is unknown when unproven', () => {
    const obs = makeValidEvalObservation();
    const result = projectComputeObservations([obs], DEFAULT_OPTIONS);
    // neither real cost nor estimated cost is present
    expect(result.observations[0]?.doubleCountFree).toBe('unknown');
  });
});

describe('compute-observation defect 9: Value/Quality semantics', () => {
  it('rejects estimated quality with null value', () => {
    const obs = makeValidEvalObservation({
      resource_observations: [{ kind: 'local_cpu', quantity: null, unit: 's', quality: 'estimated' }]
    });
    const result = projectComputeObservations([obs], DEFAULT_OPTIONS);
    expect(result.status).toBe('ERROR');
    expect(result.rejections[0]?.code).toBe('INVALID_RESOURCE_VALUE_FOR_QUALITY');
  });
});


describe('independent coordinator integrity regressions', () => {
  const digest = 'a'.repeat(64);
  const base = () => ({ schema_version: '1.0.0', task_id: 'retrieval-quality.v1', attempt_id: 'attempt-1', product_contexts: ['education_help', 'faq_assistance'], environment: { backend: 'pytorch', device: 'cpu' }, digests: { source_digest: `sha256:${digest}`, input_digest: `sha256:${digest}`, output_digest: `sha256:${digest}` }, timing: { started_at: '2026-09-28T00:00:00Z', completed_at: '2026-09-28T00:00:10Z', wall_seconds: 10 }, resource_observations: [{resource_type: 'wall_seconds', quantity: 10, unit: 'seconds', quality: 'measured', device_label: null}] });
  const options = { expectedUserId: 'synthetic-owner', now: '2026-09-28T00:00:15Z' };
  it('accepts actual Eval seconds units without merging CPU and wall accounting', () => {
    const raw = base(); raw.resource_observations.push({resource_type: 'cpu_seconds', quantity: 3, unit: 'seconds', quality: 'measured', device_label: null});
    const out = projectComputeObservations([raw], options);
    expect(out.status).toBe('OK'); expect(out.observations).toHaveLength(1);
    expect(out.observations[0]?.resources.map(r => r.kind)).toEqual(['wall_duration', 'local_cpu']);
  });
  it('normalizes prefixed expected hashes', () => {
    const raw = base(); raw.resource_observations[0]!.unit = 's';
    expect(projectComputeObservations([raw], {...options, expectedSourceSha256: `sha256:${digest}`}).status).toBe('OK');
  });
  it('rejects invalid maximum age', () => {
    const raw = base(); raw.resource_observations[0]!.unit = 's';
    expect(projectComputeObservations([raw], {...options, maxAgeMs: NaN}).rejections[0]?.code).toBe('INVALID_MAX_AGE');
  });
  it('never marks unknown end timestamp fresh', () => {
    const raw = base(); raw.resource_observations[0]!.unit = 's';raw.timing.completed_at = 'unknown';
    expect(projectComputeObservations([raw], options).observations[0]?.freshness.isFresh).toBe(false);
  });
  it('does not resurrect a conflicted attempt on a third record', () => {
    const a = base(); a.resource_observations[0]!.unit = 's';const b = structuredClone(a);b.digests.output_digest = `sha256:${'b'.repeat(64)}`;
    expect(projectComputeObservations([a,b,a], options).observations).toHaveLength(0);
  });
  it('detects different resource amounts despite matching asserted output digest', () => {
    const a = base(); a.resource_observations[0]!.unit = 's';const b = structuredClone(a);b.resource_observations[0]!.quantity=99;
    expect(projectComputeObservations([a,b], options).observations).toHaveLength(0);
  });
  it('never echoes an arbitrary device label', () => {
    const raw: Record<string, unknown> = base();raw.resource_observations=[{resource_type:'cpu_seconds',quantity:1,unit:'s',quality:'measured',device_label:'SYNTHETIC_PRIVATE_CANARY'}];
    expect(JSON.stringify(projectComputeObservations([raw],options))).not.toContain('SYNTHETIC_PRIVATE_CANARY');
  });
  it('cannot convert API calls to tokens', () => {
    const raw=base();raw.resource_observations=[{resource_type:'api_calls',quantity:1,unit:'tokens',quality:'measured',device_label:null}];
    expect(projectComputeObservations([raw],options).observations).toHaveLength(0);
  });
});


describe('agent subscription token observations', () => {
  it('keeps native agent counters distinct from provider API tokens and charges', () => {
    const raw = {schemaVersion:1,task:{taskId:'task-native',attemptId:'step-42',productContexts:['eval']},producer:{schemaVersion:1,producerId:'gemini-3.1-pro-high',environment:'agent'},integrity:{sourceSha256:'unknown',inputSha256:'unknown',resultSha256:'unknown',artifactId:'step-42'},window:{startedAt:'unknown',endedAt:'unknown',durationMs:null},resources:[{kind:'agent_reported_tokens',unit:'tokens',value:500,quality:'measured'}]};
    const out=projectComputeObservations([raw],{expectedUserId:'synthetic-owner'});
    expect(out.status).toBe('OK');expect(out.observations[0]?.resources[0]?.kind).toBe('agent_reported_tokens');
    expect(out.observations[0]?.resources[0]?.totalCostUsd).toBeNull();
  });
});

describe('root exact-head alias and identity review', () => {
  const raw = () => ({schemaVersion:1,task:{taskId:'native-task',attemptId:'step-7',productContexts:['eval']},producer:{schemaVersion:1,producerId:'native-agent',environment:'agent'},integrity:{sourceSha256:'unknown',inputSha256:'unknown',resultSha256:'unknown',artifactId:'step-7'},window:{startedAt:'unknown',endedAt:'unknown',durationMs:null},resources:[{kind:'agent_reported_tokens',unit:'tokens',value:7,quality:'measured'}]});
  it('rejects a native kind combined with a different producer resource type', () => {
    const value=raw();Object.assign(value.resources[0]!,{resource_type:'api_tokens'});
    expect(projectComputeObservations([value],{expectedUserId:'owner'}).observations).toHaveLength(0);
  });
  it('rejects contradictory numeric aliases rather than picking quantity', () => {
    const value=raw();Object.assign(value.resources[0]!,{quantity:9000});
    expect(projectComputeObservations([value],{expectedUserId:'owner'}).observations).toHaveLength(0);
  });
  for(const field of ['taskId','attemptId'] as const) it(`rejects missing and placeholder ${field}`,()=>{
    const value=raw();const task=value.task as Record<string,unknown>;
    delete task[field];expect(projectComputeObservations([value],{expectedUserId:'owner'}).observations).toHaveLength(0);
    task[field]='unknown';expect(projectComputeObservations([value],{expectedUserId:'owner'}).observations).toHaveLength(0);
  });
});
