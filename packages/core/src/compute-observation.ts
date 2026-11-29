import { isValidCalendarDate } from './schema';
import { isSafeScalarIdentifier } from './quota-observation';

export type ComputeObservationQuality = 'measured' | 'estimated' | 'unknown';
export type ComputeResourceKind =
  | 'local_cpu'
  | 'local_memory'
  | 'colab_compute_unit'
  | 'accelerator_duration'
  | 'provider_api_tokens'
  | 'agent_reported_tokens'
  | 'provider_api_cost_estimate'
  | 'api_equivalent_estimate'
  | 'api_calls'
  | 'wall_duration';

export interface ComputeTaskContext {
  taskId: string;
  attemptId: string | 'unknown';
  productContexts: string[];
}

export interface ComputeProducerInfo {
  producerId: string;
  environment: string;
  schemaVersion: 1;
}

export interface ComputeIntegrityRef {
  sourceSha256: string | 'unknown';
  inputSha256: string | 'unknown';
  resultSha256: string | 'unknown';
  artifactId: string | 'unknown';
}

export interface ComputeObservationWindow {
  startedAt: string | 'unknown';
  endedAt: string | 'unknown';
  durationMs: number | null;
}

export interface ComputeResourceObservation {
  kind: ComputeResourceKind;
  unit: string;
  value: number | null;
  quality: ComputeObservationQuality;
  unitPriceUsd: number | null;
  totalCostUsd: number | null;
  isApiEquivalentEstimate: boolean;
  unverifiedGpuStatus?: string | null;
}

export type ComputeFreshnessReason =
  | 'EXCESSIVE_AGE'
  | 'FUTURE_TIMESTAMP'
  | 'INVALID_TIMESTAMP_ORDER'
  | 'UNKNOWN_TIMESTAMP';

export interface ComputeObservation {
  schemaVersion: 1;
  task: ComputeTaskContext;
  producer: ComputeProducerInfo;
  integrity: ComputeIntegrityRef;
  window: ComputeObservationWindow;
  resources: ComputeResourceObservation[];
  doubleCountFree: boolean | 'unknown';
  importScope: {
    userId: string;
  };
  freshness: {
    isFresh: boolean;
    reasons: ComputeFreshnessReason[];
  };
  accountBinding: 'UNKNOWN';
}

export interface ComputeObservationRejection {
  code: string;
  index: number;
  detail?: string;
}

export type ComputeProjectionStatus = 'OK' | 'PARTIAL' | 'EMPTY' | 'ERROR';

export interface ComputeObservationResult {
  schemaVersion: 1;
  status: ComputeProjectionStatus;
  generatedAt: string;
  observations: ComputeObservation[];
  rejections: ComputeObservationRejection[];
  allDoubleCountFree: boolean | 'unknown';
}

export interface ProjectComputeObservationsOptions {
  expectedUserId: string;
  expectedTaskId?: string;
  expectedAttemptId?: string;
  expectedProductContext?: string;
  expectedSourceSha256?: string;
  expectedInputSha256?: string;
  expectedResultSha256?: string;
  now?: string | Date;
  maxAgeMs?: number;
}

const SAFE_ID_RE = /^[a-zA-Z0-9._-]+$/;
const ISO_DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

const KNOWN_ERROR_CODES = new Set([
  'EXPECTED_BINDING_MISMATCH',
  'EXPECTED_USER_ID_MISMATCH',
  'UNSUPPORTED_SCHEMA_VERSION',
  'INVALID_TASK',
  'INVALID_TASK_ID',
  'INVALID_ATTEMPT_ID',
  'INVALID_PRODUCT_CONTEXT',
  'INVALID_PRODUCER',
  'INVALID_PRODUCER_ID',
  'INVALID_ENVIRONMENT',
  'INVALID_WINDOW_START',
  'INVALID_WINDOW_END',
  'INVALID_WINDOW_ORDER',
  'INVALID_DURATION',
  'EMPTY_RESOURCES',
  'WRONG_UNIT',
  'INVALID_RESOURCE_QUALITY',
  'INVALID_RESOURCE_VALUE',
  'INVALID_RESOURCE_VALUE_FOR_QUALITY',
  'INVALID_UNIT_PRICE',
  'INVALID_TOTAL_COST',
  'CONFLICTING_DUPLICATE',
  'DUPLICATE_OBSERVATION',
  'MALFORMED_OBSERVATION'
]);

function isSafeId(v: unknown, maxLen = 128): boolean {
  if (typeof v !== 'string' || v.length === 0 || v.length > maxLen) return false;
  return SAFE_ID_RE.test(v) && isSafeScalarIdentifier(v, maxLen);
}

function parseSha256(val: unknown): string {
  if (typeof val !== 'string') return 'unknown';
  const hex = val.replace(/^sha256:/i, '').toLowerCase();
  if (/^[0-9a-f]{64}$/.test(hex)) return hex;
  return 'unknown';
}

function isValidIsoCalendarDate(value: string): boolean {
  if (typeof value !== 'string') return false;
  const match = ISO_DATE_REGEX.exec(value);
  if (!match || !match[1] || !match[2] || !match[3] || !match[4] || !match[5] || !match[6] || !match[7]) {
    return false;
  }
  const year = parseInt(match[1], 10);
  const month = parseInt(match[2], 10);
  const day = parseInt(match[3], 10);
  const hour = parseInt(match[4], 10);
  const minute = parseInt(match[5], 10);
  const second = parseInt(match[6], 10);
  const tz = match[7];

  if (!isValidCalendarDate(year, month, day)) return false;
  if (hour < 0 || hour > 23) return false;
  if (minute < 0 || minute > 59) return false;
  if (second < 0 || second > 59) return false;

  if (tz !== 'Z') {
    const tzH = parseInt(tz.slice(1, 3), 10);
    const tzM = parseInt(tz.slice(4, 6), 10);
    if (tzH < 0 || tzH > 23 || tzM < 0 || tzM > 59) return false;
  }
  return Number.isFinite(Date.parse(value));
}

function isFiniteNonNegative(v: unknown): boolean {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

function validateUnitForKind(kind: ComputeResourceKind, unit: string) {
  const u = unit.toLowerCase();
  switch (kind) {
    case 'agent_reported_tokens':
    case 'provider_api_tokens':
      if (u !== 'tokens' && u !== 'api_tokens') throw new Error('WRONG_UNIT');
      break;
    case 'api_calls':
      if (u !== 'calls') throw new Error('WRONG_UNIT');
      break;
    case 'provider_api_cost_estimate':
    case 'api_equivalent_estimate':
      if (u !== 'usd') throw new Error('WRONG_UNIT');
      break;
    case 'local_cpu':
    case 'wall_duration':
    case 'accelerator_duration':
      if (u !== 's' && u !== 'seconds' && u !== 'ms') throw new Error('WRONG_UNIT');
      break;
    case 'local_memory':
      if (u !== 'mb' && u !== 'gb' && u !== 'kb' && u !== 'bytes') throw new Error('WRONG_UNIT');
      break;
    case 'colab_compute_unit':
      if (u !== 'cu' && u !== 'compute_units') throw new Error('WRONG_UNIT');
      break;
    default:
      throw new Error('WRONG_UNIT');
  }
}

function parseOneResource(raw: unknown): ComputeResourceObservation {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('MALFORMED_OBSERVATION');
  const r = raw as Record<string, unknown>;
  if ((r['kind'] !== undefined && r['resource_type'] !== undefined) ||
      (r['value'] !== undefined && r['quantity'] !== undefined)) throw new Error('MALFORMED_OBSERVATION');

  let kind = r['kind'] as ComputeResourceKind;
  const resourceType = r['resource_type'];
  if (resourceType) {
    if (resourceType === 'gpu_seconds') kind = 'accelerator_duration';
    else if (resourceType === 'cpu_seconds') kind = 'local_cpu';
    else if (resourceType === 'wall_seconds') kind = 'wall_duration';
    else if (resourceType === 'memory_peak_mb') kind = 'local_memory';
    else if (resourceType === 'api_tokens') kind = 'provider_api_tokens';
    else if (resourceType === 'api_calls') kind = 'api_calls';
    else throw new Error('MALFORMED_OBSERVATION');
  } else {
    if (!['local_cpu', 'local_memory', 'colab_compute_unit', 'accelerator_duration', 'provider_api_tokens', 'agent_reported_tokens', 'provider_api_cost_estimate', 'api_equivalent_estimate', 'api_calls', 'wall_duration'].includes(kind)) {
      throw new Error('MALFORMED_OBSERVATION');
    }
  }

  const unit = r['unit'] as string;
  if (typeof unit !== 'string') throw new Error('WRONG_UNIT');
  validateUnitForKind(kind, unit);

  const quality = r['quality'] as ComputeObservationQuality;
  if (quality !== 'measured' && quality !== 'estimated' && quality !== 'unknown') {
    throw new Error('INVALID_RESOURCE_QUALITY');
  }

  const rawValue = r['quantity'] !== undefined ? r['quantity'] : r['value'];
  let value: number | null = null;
  if (rawValue !== null && rawValue !== undefined) {
    if (typeof rawValue !== 'number' || !Number.isFinite(rawValue) || rawValue < 0) {
      throw new Error('INVALID_RESOURCE_VALUE');
    }
    value = rawValue;
  }

  if (quality === 'unknown' && value !== null) {
    throw new Error('INVALID_RESOURCE_VALUE_FOR_QUALITY');
  }
  if ((quality === 'measured' || quality === 'estimated') && value === null) {
    throw new Error('INVALID_RESOURCE_VALUE_FOR_QUALITY');
  }

  let unitPriceUsd: number | null = null;
  if (r['unitPriceUsd'] !== null && r['unitPriceUsd'] !== undefined) {
    if (!isFiniteNonNegative(r['unitPriceUsd'])) throw new Error('INVALID_UNIT_PRICE');
    unitPriceUsd = r['unitPriceUsd'] as number;
  }

  let totalCostUsd: number | null = null;
  if (r['totalCostUsd'] !== null && r['totalCostUsd'] !== undefined) {
    if (!isFiniteNonNegative(r['totalCostUsd'])) throw new Error('INVALID_TOTAL_COST');
    totalCostUsd = r['totalCostUsd'] as number;
  }

  // Device metadata is a bounded producer claim, never proof of execution.
  const label = r['device_label'] ?? r['unverifiedGpuStatus'];
  const unverifiedGpuStatus = typeof label === 'string' && /^(cpu|cuda(?::[0-9]{1,2})?|unknown)$/.test(label)
    ? label : null;

  return {
    kind,
    unit,
    value,
    quality,
    unitPriceUsd,
    totalCostUsd,
    isApiEquivalentEstimate: kind === 'api_equivalent_estimate',
    unverifiedGpuStatus
  };
}

export function projectComputeObservations(
  inputs: unknown[],
  options: ProjectComputeObservationsOptions,
): ComputeObservationResult {
  let nowMs = Date.now();
  if (options && options.now) {
    if (typeof options.now === 'string' && isValidIsoCalendarDate(options.now)) nowMs = Date.parse(options.now);
    else if (options.now instanceof Date && Number.isFinite(options.now.getTime())) nowMs = options.now.getTime();
    else return { schemaVersion: 1, status: 'ERROR', generatedAt: new Date().toISOString(), observations: [], rejections: [{ code: 'INVALID_CLOCK', index: -1 }], allDoubleCountFree: true };
  }
  const generatedAt = new Date(nowMs).toISOString();

  if (!options || typeof options !== 'object' || !isSafeId(options.expectedUserId)) {
    return { schemaVersion: 1, status: 'ERROR', generatedAt, observations: [], rejections: [{ code: 'INVALID_USER_ID', index: -1 }], allDoubleCountFree: true };
  }

  const maxAgeMs = options.maxAgeMs ?? 300000;
  if (!isFiniteNonNegative(maxAgeMs) || maxAgeMs > 86400000) {
    return { schemaVersion: 1, status: 'ERROR', generatedAt, observations: [], rejections: [{ code: 'INVALID_MAX_AGE', index: -1 }], allDoubleCountFree: 'unknown' };
  }
  const expectedDigests = [options.expectedSourceSha256, options.expectedInputSha256, options.expectedResultSha256];
  if (expectedDigests.some(value => value !== undefined && parseSha256(value) === 'unknown')) {
    return { schemaVersion: 1, status: 'ERROR', generatedAt, observations: [], rejections: [{ code: 'INVALID_EXPECTED_DIGEST', index: -1 }], allDoubleCountFree: 'unknown' };
  }

  if (!Array.isArray(inputs)) {
    return { schemaVersion: 1, status: 'ERROR', generatedAt, observations: [], rejections: [{ code: 'INVALID_INPUT_TYPE', index: -1 }], allDoubleCountFree: true };
  }
  if (inputs.length === 0) {
    return { schemaVersion: 1, status: 'EMPTY', generatedAt, observations: [], rejections: [], allDoubleCountFree: true };
  }

  const observationsMap = new Map<string, ComputeObservation>();
  const conflictingKeys = new Set<string>();
  const rejections: ComputeObservationRejection[] = [];

  for (let i = 0; i < inputs.length; i++) {
    const raw = inputs[i];
    try {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('MALFORMED_OBSERVATION');
      const r = raw as Record<string, unknown>;
      
      const sv = r['schemaVersion'] ?? r['schema_version'];
      let isEval = false;
      if (sv === '1.0.0') {
        isEval = true;
      } else if (sv === 1) {
        isEval = false;
      } else {
        throw new Error('UNSUPPORTED_SCHEMA_VERSION');
      }
      
      // Parse User ID and bindings
      let rawUserId = 'unknown';
      if (!isEval) {
        const scope = r['scope'] as Record<string, unknown>;
        if (scope && typeof scope.userId === 'string' && isSafeId(scope.userId)) {
          rawUserId = scope.userId;
        }
      }
      if (rawUserId !== 'unknown' && rawUserId !== options.expectedUserId) {
        throw new Error('EXPECTED_USER_ID_MISMATCH');
      }

      // Parse task
      let taskId = 'unknown';
      let attemptId = 'unknown';
      let productContexts: string[] = [];
      if (isEval) {
        taskId = typeof r['task_id'] === 'string' ? r['task_id'] : 'unknown';
        attemptId = typeof r['attempt_id'] === 'string' ? r['attempt_id'] : 'unknown';
        productContexts = Array.isArray(r['product_contexts']) ? (r['product_contexts'] as string[]) : [];
      } else {
        const t = r['task'] as Record<string, unknown>;
        if (!t || typeof t !== 'object') throw new Error('INVALID_TASK');
        taskId = typeof t['taskId'] === 'string' ? t['taskId'] : 'unknown';
        attemptId = typeof t['attemptId'] === 'string' ? t['attemptId'] : 'unknown';
        productContexts = Array.isArray(t['productContexts']) ? (t['productContexts'] as string[]) : [];
      }
      if (!isSafeId(taskId) || taskId === 'unknown') throw new Error('INVALID_TASK_ID');
      if (!isSafeId(attemptId) || attemptId === 'unknown') throw new Error('INVALID_ATTEMPT_ID');
      if (productContexts.length === 0 || !productContexts.every(pc => isSafeId(pc))) throw new Error('INVALID_PRODUCT_CONTEXT');

      // Parse producer
      let producerId = 'unknown';
      let env = 'unknown';
      const VALID_ENVS = new Set(['local', 'colab', 'agent', 'custom', 'unknown']);
      if (isEval) {
        const e = r['environment'] as Record<string, unknown>;
        if (e) {
          producerId = typeof e['backend'] === 'string' ? e['backend'] : 'eval-script';
          env = typeof e['device'] === 'string' ? e['device'] : 'local';
        }
      } else {
        const p = r['producer'] as Record<string, unknown>;
        if (!p || typeof p !== 'object') throw new Error('INVALID_PRODUCER');
        producerId = typeof p['producerId'] === 'string' ? p['producerId'] : 'unknown';
        env = typeof p['environment'] === 'string' ? p['environment'] : 'unknown';
      }
      if (!isSafeId(producerId)) throw new Error('INVALID_PRODUCER_ID');
      if (!VALID_ENVS.has(env)) env = 'unknown';

      // Parse integrity
      let sourceSha256 = 'unknown';
      let inputSha256 = 'unknown';
      let resultSha256 = 'unknown';
      let artifactId = 'unknown';
      if (isEval) {
        const d = r['digests'] as Record<string, unknown>;
        if (d) {
          sourceSha256 = parseSha256(d['source_digest']);
          inputSha256 = parseSha256(d['input_digest']);
          resultSha256 = parseSha256(d['output_digest']);
        }
      } else {
        const d = r['integrity'] as Record<string, unknown>;
        if (d) {
          sourceSha256 = parseSha256(d['sourceSha256']);
          inputSha256 = parseSha256(d['inputSha256']);
          resultSha256 = parseSha256(d['resultSha256']);
          artifactId = isSafeId(d['artifactId']) ? (d['artifactId'] as string) : 'unknown';
        }
      }

      // Check Expected Bindings Mismatches MUST THROW
      if (options.expectedTaskId && taskId !== options.expectedTaskId) throw new Error('EXPECTED_BINDING_MISMATCH');
      if (options.expectedAttemptId && attemptId !== options.expectedAttemptId) throw new Error('EXPECTED_BINDING_MISMATCH');
      if (options.expectedProductContext && !productContexts.includes(options.expectedProductContext)) throw new Error('EXPECTED_BINDING_MISMATCH');
      if (options.expectedSourceSha256 && sourceSha256 !== parseSha256(options.expectedSourceSha256)) throw new Error('EXPECTED_BINDING_MISMATCH');
      if (options.expectedInputSha256 && inputSha256 !== parseSha256(options.expectedInputSha256)) throw new Error('EXPECTED_BINDING_MISMATCH');
      if (options.expectedResultSha256 && resultSha256 !== parseSha256(options.expectedResultSha256)) throw new Error('EXPECTED_BINDING_MISMATCH');

      // Parse window
      let startedAt = 'unknown';
      let endedAt = 'unknown';
      let durationMs: number | null = null;
      if (isEval) {
        const t = r['timing'] as Record<string, unknown>;
        if (t) {
          startedAt = typeof t['started_at'] === 'string' ? t['started_at'] : 'unknown';
          endedAt = typeof t['completed_at'] === 'string' ? t['completed_at'] : 'unknown';
          if (typeof t['wall_seconds'] === 'number') {
            durationMs = t['wall_seconds'] * 1000;
          }
        }
      } else {
        const w = r['window'] as Record<string, unknown>;
        if (w) {
          startedAt = typeof w['startedAt'] === 'string' ? w['startedAt'] : 'unknown';
          endedAt = typeof w['endedAt'] === 'string' ? w['endedAt'] : 'unknown';
          durationMs = typeof w['durationMs'] === 'number' ? w['durationMs'] : null;
        }
      }

      if (durationMs !== null) {
        if (!isFiniteNonNegative(durationMs)) throw new Error('INVALID_DURATION');
      }

      if (startedAt !== 'unknown' && !isValidIsoCalendarDate(startedAt)) throw new Error('INVALID_WINDOW_START');
      if (endedAt !== 'unknown' && !isValidIsoCalendarDate(endedAt)) throw new Error('INVALID_WINDOW_END');
      if (startedAt !== 'unknown' && endedAt !== 'unknown') {
        const startMs = Date.parse(startedAt);
        const endMs = Date.parse(endedAt);
        if (endMs < startMs) throw new Error('INVALID_WINDOW_ORDER');
      }

      const freshnessReasons: ComputeFreshnessReason[] = [];
      let isFresh = true;
      if (startedAt !== 'unknown') {
        const startMs = Date.parse(startedAt);
        if (startMs > nowMs) {
          freshnessReasons.push('FUTURE_TIMESTAMP');
          isFresh = false;
        }
        if (nowMs - startMs > maxAgeMs) {
          freshnessReasons.push('EXCESSIVE_AGE');
          isFresh = false;
        }
      } else {
        freshnessReasons.push('UNKNOWN_TIMESTAMP');
        isFresh = false;
      }

      if (endedAt !== 'unknown') {
        const endMs = Date.parse(endedAt);
        if (endMs > nowMs) {
          if (!freshnessReasons.includes('FUTURE_TIMESTAMP')) {
            freshnessReasons.push('FUTURE_TIMESTAMP');
          }
          isFresh = false;
        }
      }

      if (endedAt === 'unknown') {
        if (!freshnessReasons.includes('UNKNOWN_TIMESTAMP')) freshnessReasons.push('UNKNOWN_TIMESTAMP');
        isFresh = false;
      }

      // Parse resources
      let resArray: unknown[] = [];
      if (isEval) resArray = r['resource_observations'] as unknown[];
      else resArray = r['resources'] as unknown[];
      
      if (!Array.isArray(resArray) || resArray.length === 0) throw new Error('EMPTY_RESOURCES');
      const resources = resArray.map((item) => parseOneResource(item));

      const doubleCountFree: boolean | 'unknown' = 'unknown';

      // A conflict remains quarantined even if the producer repeats a prior version later.
      const key = `${taskId}:${attemptId}`;
      if (conflictingKeys.has(key)) throw new Error('CONFLICTING_DUPLICATE');
      if (observationsMap.has(key)) {
        const existing = observationsMap.get(key)!;
        const existingData = [existing.integrity, existing.resources, existing.window, existing.task.productContexts, existing.producer];
        const incomingData = [{ sourceSha256, inputSha256, resultSha256, artifactId }, resources, { startedAt, endedAt, durationMs }, productContexts, { producerId, environment: env, schemaVersion: 1 }];
        if (JSON.stringify(existingData) !== JSON.stringify(incomingData)) {
          conflictingKeys.add(key);
          observationsMap.delete(key);
          throw new Error('CONFLICTING_DUPLICATE');
        }
        throw new Error('DUPLICATE_OBSERVATION');
      }

      observationsMap.set(key, {
        schemaVersion: 1,
        task: { taskId, attemptId, productContexts },
        producer: { producerId, environment: env, schemaVersion: 1 },
        integrity: { sourceSha256, inputSha256, resultSha256, artifactId },
        window: { startedAt, endedAt, durationMs },
        resources,
        doubleCountFree,
        importScope: { userId: options.expectedUserId },
        freshness: { isFresh, reasons: freshnessReasons },
        accountBinding: 'UNKNOWN'
      });
      
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : '';
      let msg = 'INVALID_OBSERVATION';
      if (KNOWN_ERROR_CODES.has(rawMsg)) {
        msg = rawMsg;
      }
      
      // If conflicting duplicate, we MUST remove the existing one!
      if (msg === 'CONFLICTING_DUPLICATE') {
        const r = raw as Record<string, unknown>;
        const taskId = typeof (r['task_id'] || (r['task'] as Record<string, unknown>)?.['taskId']) === 'string' ? (r['task_id'] || (r['task'] as Record<string, unknown>)?.['taskId']) : 'unknown';
        const attemptId = typeof (r['attempt_id'] || (r['task'] as Record<string, unknown>)?.['attemptId']) === 'string' ? (r['attempt_id'] || (r['task'] as Record<string, unknown>)?.['attemptId']) : 'unknown';
        const key = `${taskId}:${attemptId}`;
        observationsMap.delete(key);
      }
      
      rejections.push({ code: msg, index: i });
    }
  }

  const observations = Array.from(observationsMap.values());
  const allDoubleCountFree: boolean | 'unknown' = observations.length > 0 && observations.every(o => o.doubleCountFree === true) ? true : 'unknown';

  let status: ComputeProjectionStatus = 'OK';
  if (rejections.length > 0 && observations.length === 0) status = 'ERROR';
  else if (rejections.length > 0) status = 'PARTIAL';
  else if (observations.length === 0) status = 'EMPTY';

  return Object.freeze({
    schemaVersion: 1,
    status,
    generatedAt,
    observations,
    rejections,
    allDoubleCountFree,
  });
}
