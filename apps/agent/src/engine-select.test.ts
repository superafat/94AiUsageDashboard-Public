import { describe, expect, it, vi } from 'vitest';
import { CliOpenUsageEngine, HttpOpenUsageEngine, type EngineHealth, type UsageEngine } from '@94ai/openusage';
import { AgentSetupError, readPreferredLimits, selectUsageEngine } from './engine-select';

function engine(kind: 'cli' | 'http', health: EngineHealth, value: unknown = { schema: 'openusage.limits.v1', providers: {}, errors: [] }): UsageEngine {
  return { kind, health: async () => health, readLimits: async () => value };
}

describe('selectUsageEngine', () => {
  it('prefers a ready CLI over HTTP', async () => {
    const cli = engine('cli', { state: 'ready', kind: 'cli', detailCode: 'cli_ready' });
    const http = engine('http', { state: 'ready', kind: 'http', detailCode: 'http_reachable' });
    await expect(selectUsageEngine([cli, http])).resolves.toBe(cli);
  });

  it('falls back to loopback HTTP when CLI is missing', async () => {
    const cli = engine('cli', { state: 'missing', kind: 'cli', detailCode: 'cli_missing' });
    const http = engine('http', { state: 'ready', kind: 'http', detailCode: 'http_reachable' });
    await expect(selectUsageEngine([cli, http])).resolves.toBe(http);
  });

  it('fails with a stable setup code when no engine is ready', async () => {
    const cli = engine('cli', { state: 'missing', kind: 'cli', detailCode: 'cli_missing' });
    const http = engine('http', { state: 'missing', kind: 'http', detailCode: 'http_unreachable' });
    await expect(selectUsageEngine([cli, http])).rejects.toMatchObject({ code: 'engine_missing' });
  });

  it('keeps a valid CLI envelope ready even when provider errors are present', async () => {
    const cli = engine('cli', { state: 'ready', kind: 'cli', detailCode: 'cli_ready' }, { schema: 'openusage.limits.v1', providers: {}, errors: [{ providerId: 'claude', message: 'not logged in' }] });
    const selected = await selectUsageEngine([cli]);
    await expect(selected.readLimits()).resolves.toMatchObject({ schema: 'openusage.limits.v1' });
  });

  it('uses a typed setup error with no raw diagnostics', () => {
    expect(new AgentSetupError('engine_missing').message).toBe('engine_missing');
  });

  it('reads limits from the selected preferred engine', async () => {
    const cli = engine('cli', { state: 'ready', kind: 'cli', detailCode: 'cli_ready' }, { schema: 'openusage.limits.v1', providers: { codex: {} }, errors: [] });
    const http = engine('http', { state: 'ready', kind: 'http', detailCode: 'http_reachable' });
    await expect(readPreferredLimits([cli, http])).resolves.toMatchObject({ providers: { codex: {} } });
  });

});

describe('account-keyed CLI', () => {
  it('reads the cached envelope once and never probes removed HTTP on empty v2 output', async () => {
    const runner = vi.fn(async () => ({
      exitCode: 4, stdout: '{"schema":"openusage.limits.v2","providers":{}}', stderr: '',
    }));
    const readHttp = vi.fn();
    await expect(readPreferredLimits([new CliOpenUsageEngine(runner), new HttpOpenUsageEngine(readHttp)]))
      .resolves.toMatchObject({ providers: {} });
    expect(runner).toHaveBeenCalledOnce();
    expect(readHttp).not.toHaveBeenCalled();
  });

  it('preserves diagnosed v2 incompatibility and only falls back to proven v1 HTTP', async () => {
    const readHttp = vi.fn(async () => ({ schema: 'openusage.limits.v1', providers: {} }));
    const http = new HttpOpenUsageEngine(readHttp);
    const badV2 = new CliOpenUsageEngine(async () => ({
      exitCode: 0, stdout: '{"schema":"openusage.limits.v2","providers":[]}', stderr: '',
    }));
    await expect(readPreferredLimits([badV2, http])).rejects.toMatchObject({ code: 'cli_invalid_output' });
    expect(readHttp).not.toHaveBeenCalled();
    const missing = new CliOpenUsageEngine(async () => { throw Object.assign(new Error(), { code: 'ENOENT' }); });
    await expect(readPreferredLimits([missing, http])).resolves.toMatchObject({ schema: 'openusage.limits.v1' });
    expect(readHttp).toHaveBeenCalledOnce();
  });
});

it('propagates the coordinator deadline and skips a fallback after cancellation', async () => {
  const controller = new AbortController();
  const runner = vi.fn(async (_command: string, _args: string[], signal?: AbortSignal) => {
    expect(signal).toBe(controller.signal);
    controller.abort(new Error('deadline'));
    throw new Error('process stopped');
  });
  const readHttp = vi.fn();
  await expect(readPreferredLimits([new CliOpenUsageEngine(runner), new HttpOpenUsageEngine(readHttp)], controller.signal))
    .rejects.toThrow('deadline');
  expect(runner).toHaveBeenCalledOnce();
  expect(readHttp).not.toHaveBeenCalled();
});
