import { CliOpenUsageEngine, HttpOpenUsageEngine, OpenUsageCliError, type CliErrorCode, type UsageEngine } from '@94ai/openusage';

export type AgentSetupErrorCode = 'engine_missing' | 'engine_error' | Exclude<CliErrorCode, 'cli_missing'>;

export class AgentSetupError extends Error {
  constructor(readonly code: AgentSetupErrorCode) {
    super(code);
    this.name = 'AgentSetupError';
  }
}

export async function selectUsageEngine(
  candidates: UsageEngine[] = [new CliOpenUsageEngine(), new HttpOpenUsageEngine()],
): Promise<UsageEngine> {
  for (const candidate of candidates) {
    const health = await candidate.health();
    if (health.state === 'ready') return candidate;
  }
  throw new AgentSetupError('engine_missing');
}

export async function readPreferredLimits(
  candidates: UsageEngine[] = [new CliOpenUsageEngine(), new HttpOpenUsageEngine()],
  signal?: AbortSignal,
): Promise<unknown> {
  let failure: AgentSetupErrorCode = 'engine_missing';
  for (const candidate of candidates) {
    try {
      signal?.throwIfAborted();
      return await candidate.readLimits(signal ? { signal } : undefined);
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof OpenUsageCliError) {
        if (error.code === 'cli_unsupported_schema' || error.schema === 'openusage.limits.v2') {
          throw new AgentSetupError(error.code === 'cli_missing' ? 'engine_missing' : error.code);
        }
        if (error.code !== 'cli_missing') failure = error.code;
      } else if (candidate.kind === 'cli' || (error instanceof Error && error.message === 'http_invalid_response')) {
        if (failure === 'engine_missing') failure = 'engine_error';
      }
    }
  }
  throw new AgentSetupError(failure);
}
