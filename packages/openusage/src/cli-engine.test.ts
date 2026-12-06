import { describe, expect, it } from 'vitest';
import { CliOpenUsageEngine, OpenUsageCliError, type ProcessRunner } from './cli-engine';

describe('CliOpenUsageEngine', () => {
  it('uses cached refresh by default and --force only when requested', async () => {
    const calls: string[][] = [];
    const runner: ProcessRunner = async (_cmd, args) => {
      calls.push(args);
      return { exitCode: 0, stdout: JSON.stringify({ schema: 'openusage.limits.v1', providers: {}, errors: [] }), stderr: '' };
    };
    const engine = new CliOpenUsageEngine(runner);
    await engine.readLimits();
    await engine.readLimits({ force: true });
    expect(calls).toEqual([[], ['--force']]);
  });

  it('maps missing executable, nonzero exit, and malformed output to stable codes', async () => {
    const syntheticHome = ['/', 'Users', 'alice'].join('/');
    const missing: ProcessRunner = async () => { throw Object.assign(new Error(`private path ${syntheticHome}/bin`), { code: 'ENOENT' }); };
    await expect(new CliOpenUsageEngine(missing).readLimits()).rejects.toMatchObject({ code: 'cli_missing' });

    const failed: ProcessRunner = async () => ({ exitCode: 4, stdout: '', stderr: `Bearer private-secret ${syntheticHome}/private` });
    await expect(new CliOpenUsageEngine(failed).readLimits()).rejects.toMatchObject({ code: 'cli_failed' });

    const invalid: ProcessRunner = async () => ({ exitCode: 0, stdout: '{"wrong":true}', stderr: '' });
    await expect(new CliOpenUsageEngine(invalid).readLimits()).rejects.toMatchObject({ code: 'cli_invalid_output' });
  });

  it('reports health without returning raw stderr or machine paths', async () => {
    const syntheticHome = ['/', 'Users', 'alice'].join('/');
    const runner: ProcessRunner = async () => ({ exitCode: 4, stdout: '', stderr: `Bearer secret ${syntheticHome}/private` });
    const health = await new CliOpenUsageEngine(runner).health();
    expect(health).toEqual({ state: 'error', kind: 'cli', detailCode: 'cli_failed' });
    expect(JSON.stringify(health)).not.toContain('secret');
    expect(JSON.stringify(health)).not.toContain(syntheticHome);
  });

  it('exposes a typed stable error rather than provider diagnostics', () => {
    expect(new OpenUsageCliError('cli_failed').message).toBe('cli_failed');
  });
});

describe('OpenUsage v2 CLI compatibility', () => {
  it('accepts a valid exit-4 empty cache and never requests a force refresh', async () => {
    const calls: string[][] = [];
    const engine = new CliOpenUsageEngine(async (_command, args) => {
      calls.push(args);
      return { exitCode: 4, stdout: '{"schema":"openusage.limits.v2","providers":{}}', stderr: '' };
    });
    await expect(engine.readLimits({ force: true })).resolves.toMatchObject({ providers: {} });
    expect(calls).toEqual([[]]);
  });

  it('rejects an unknown schema with a bounded diagnostic', async () => {
    const engine = new CliOpenUsageEngine(async () => ({
      exitCode: 0, stdout: '{"schema":"openusage.limits.v999","providers":{}}', stderr: '',
    }));
    await expect(engine.readLimits()).rejects.toMatchObject({ code: 'cli_unsupported_schema' });
  });
});
