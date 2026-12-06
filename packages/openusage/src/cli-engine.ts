import { spawn } from 'node:child_process';
import { isLimitsEnvelope, limitsSchema, LIMITS_CAPABILITIES, type EngineHealth, type LimitsEnvelope, type LimitsReadOptions, type LimitsSchema, type UsageEngine } from './engine';

export type CliErrorCode = 'cli_missing' | 'cli_failed' | 'cli_timeout' | 'cli_invalid_output' | 'cli_unsupported_schema';
export interface ProcessResult { exitCode: number; stdout: string; stderr: string }
export type ProcessRunner = (command: string, args: string[], signal?: AbortSignal) => Promise<ProcessResult>;

export class OpenUsageCliError extends Error {
  constructor(readonly code: CliErrorCode, readonly schema?: LimitsSchema) {
    super(code);
    this.name = 'OpenUsageCliError';
  }
}

const MAX_OUTPUT = 2 * 1024 * 1024;
const TIMEOUT_MS = 15_000;

export const runOpenUsageProcess: ProcessRunner = (command, args, signal) => new Promise((resolve, reject) => {
  signal?.throwIfAborted();
  const child = spawn(command, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let stdoutSize = 0;
  let stderrSize = 0;
  let settled = false;

  const finish = (error?: Error, result?: ProcessResult) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    if (error) reject(error); else resolve(result!);
  };
  const abort = () => {
    child.kill('SIGKILL');
    finish(new OpenUsageCliError('cli_timeout'));
  };
  const timer = setTimeout(() => {
    child.kill('SIGKILL');
    finish(new OpenUsageCliError('cli_timeout'));
  }, TIMEOUT_MS);

  signal?.addEventListener('abort', abort, { once: true });
  child.once('error', (error) => finish(error));
  child.stdout.on('data', (chunk: Buffer) => {
    stdoutSize += chunk.length;
    if (stdoutSize > MAX_OUTPUT) {
      child.kill('SIGKILL');
      finish(new Error('cli_output_too_large'));
      return;
    }
    stdout.push(chunk);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderrSize += chunk.length;
    if (stderrSize <= MAX_OUTPUT) stderr.push(chunk);
  });
  child.once('close', (code) => finish(undefined, {
    exitCode: code ?? 1,
    stdout: Buffer.concat(stdout).toString('utf8'),
    stderr: Buffer.concat(stderr).toString('utf8'),
  }));
});

export class CliOpenUsageEngine implements UsageEngine {
  readonly kind = 'cli' as const;
  private schema?: LimitsSchema;

  constructor(private readonly runner: ProcessRunner = runOpenUsageProcess) {}

  async health(): Promise<EngineHealth> {
    try {
      const value = await this.readLimits();
      const detailCode = Object.keys(value.providers).length === 0 ? 'cli_no_cached_data' : 'cli_ready';
      return { state: 'ready', kind: this.kind, detailCode };
    } catch (error) {
      const code = error instanceof OpenUsageCliError ? error.code : 'cli_failed';
      return code === 'cli_missing'
        ? { state: 'missing', kind: this.kind, detailCode: code }
        : { state: 'error', kind: this.kind, detailCode: code };
    }
  }

  async readLimits(options: LimitsReadOptions = {}): Promise<LimitsEnvelope> {
    const cached = this.schema;
    if (options.force && cached === undefined) {
      const probe = await this.run([], options.signal);
      if (LIMITS_CAPABILITIES[probe.schema].refresh === 'app-cache') return probe;
      return this.run(['--force'], options.signal);
    }
    return this.run(options.force && cached === 'openusage.limits.v1' ? ['--force'] : [], options.signal);
  }

  private async run(args: string[], signal?: AbortSignal): Promise<LimitsEnvelope> {
    let result: ProcessResult;
    try {
      result = await this.runner('openusage', args, signal);
    } catch (error) {
      if (error instanceof OpenUsageCliError) throw error;
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        throw new OpenUsageCliError('cli_missing');
      }
      throw new OpenUsageCliError('cli_failed');
    }
    if (result.exitCode !== 0 && result.exitCode !== 4) throw new OpenUsageCliError('cli_failed');
    let value: unknown;
    try {
      value = JSON.parse(result.stdout);
    } catch {
      throw new OpenUsageCliError(result.exitCode === 4 ? 'cli_failed' : 'cli_invalid_output');
    }
    if (!limitsSchema(value) && value && typeof value === 'object' && 'schema' in value
      && typeof value.schema === 'string') {
      throw new OpenUsageCliError('cli_unsupported_schema');
    }
    if (!isLimitsEnvelope(value)) throw new OpenUsageCliError('cli_invalid_output', limitsSchema(value));
    if (result.exitCode === 4 && (value.schema !== 'openusage.limits.v2' || Object.keys(value.providers).length !== 0)) {
      throw new OpenUsageCliError('cli_failed', value.schema);
    }
    this.schema = value.schema;
    return value;
  }
}
