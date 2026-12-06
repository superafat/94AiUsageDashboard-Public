import { fetchOpenUsageLimits } from './client';
import { isLimitsEnvelope, type EngineHealth, type LimitsReadOptions, type UsageEngine } from './engine';

export type LimitsReader = (signal?: AbortSignal) => Promise<unknown>;

export class HttpOpenUsageEngine implements UsageEngine {
  readonly kind = 'http' as const;
  constructor(private readonly read: LimitsReader = (signal) => fetchOpenUsageLimits(signal ? { signal } : {})) {}

  async health(): Promise<EngineHealth> {
    let value: unknown;
    try { value = await this.read(); }
    catch { return { state: 'missing', kind: this.kind, detailCode: 'http_unreachable' }; }
    return isLimitsEnvelope(value) && value.schema === 'openusage.limits.v1'
      ? { state: 'ready', kind: this.kind, detailCode: 'http_reachable' }
      : { state: 'error', kind: this.kind, detailCode: 'http_invalid_response' };
  }

  async readLimits(options?: LimitsReadOptions): Promise<unknown> {
    const value = await this.read(options?.signal);
    if (!isLimitsEnvelope(value) || value.schema !== 'openusage.limits.v1') throw new Error('http_invalid_response');
    return value;
  }
}
