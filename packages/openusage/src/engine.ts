export type EngineKind = 'cli' | 'http';

export type EngineHealth =
  | { state: 'ready'; kind: EngineKind; detailCode: string }
  | { state: 'missing'; kind?: EngineKind; detailCode: string }
  | { state: 'error'; kind: EngineKind; detailCode: string };

export interface LimitsReadOptions { force?: boolean; signal?: AbortSignal }

export interface UsageEngine {
  readonly kind: EngineKind;
  health(): Promise<EngineHealth>;
  readLimits(options?: LimitsReadOptions): Promise<unknown>;
}

export const LIMITS_CAPABILITIES = {
  'openusage.limits.v1': { transport: ['cli', 'http'], refresh: 'on-request', multiAccount: false },
  'openusage.limits.v2': { transport: ['cli'], refresh: 'app-cache', multiAccount: true },
} as const;

export type LimitsSchema = keyof typeof LIMITS_CAPABILITIES;
export interface LimitsEnvelope {
  schema: LimitsSchema;
  providers: Record<string, unknown>;
  errors?: unknown[];
}

export function limitsSchema(value: unknown): LimitsSchema | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { schema } = value as Record<string, unknown>;
  if (schema === 'openusage.limits.v1' || schema === 'openusage.limits.v2') return schema;
  return undefined;
}

export function isLimitsEnvelope(value: unknown): value is LimitsEnvelope {
  if (!limitsSchema(value)) return false;
  const { providers } = value as Record<string, unknown>;
  return Boolean(providers) && typeof providers === 'object' && !Array.isArray(providers);
}

export { HttpOpenUsageEngine } from './http-engine';
