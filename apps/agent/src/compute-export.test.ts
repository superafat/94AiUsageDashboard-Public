import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const agentDir = path.resolve(__dirname, '..');
const cliPath = path.resolve(__dirname, 'cli.ts');

const SYNTHETIC_SHA = 'a'.repeat(64);

const validComputeObservation = {
  schema_version: '1.0.0',
  task_id: 'issue10',
  attempt_id: '1',
  environment: {
    backend: 'custom',
    device: 'cpu'
  },
  product_contexts: ['agy-cli'],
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
  ]
};

function runCli(args: string[], input: string) {
  return spawnSync(
    process.execPath,
    ['--import', 'tsx', cliPath, ...args],
    {
      input,
      cwd: agentDir,
      encoding: 'utf-8',
      timeout: 20000,
    },
  );
}

describe('CLI compute-export command (subprocess test)', () => {
  it('accepts valid JSON array and projects compute observations', () => {
    const child = runCli(['compute-export', '--user-id', 'alice'], JSON.stringify([validComputeObservation]));
    expect(child.status).toBe(0);
    const output = JSON.parse(child.stdout);
    expect(output.schemaVersion).toBe(1);
    expect(output.status).toBe('OK');
    expect(output.observations).toHaveLength(1);
    expect(output.observations[0].task.taskId).toBe('issue10');
  });

  it('rejects without user-id', () => {
    const child = runCli(['compute-export'], JSON.stringify([validComputeObservation]));
    expect(child.status).toBe(2);
    const output = JSON.parse(child.stdout);
    expect(output.status).toBe('ERROR');
    expect(output.error).toBe('MISSING_USER_ID');
  });

  it('accepts bindings as arguments', () => {
    const child = runCli(['compute-export', '--user-id', 'alice', '--task-id', 'issue10'], JSON.stringify([validComputeObservation]));
    expect(child.status).toBe(0);
    const output = JSON.parse(child.stdout);
    expect(output.status).toBe('OK');
  });

  it('rejects CLI missing value (e.g. --task-id at end)', () => {
    const child = runCli(['compute-export', '--user-id', 'alice', '--task-id'], JSON.stringify([validComputeObservation]));
    expect(child.status).toBe(2);
    const output = JSON.parse(child.stdout);
    expect(output.status).toBe('ERROR');
    // It should be handled by my CLI arg parser
  });

  it('rejects rejected projection (returns exit code 2 if ERROR)', () => {
    // using incorrect task ID so projection status is ERROR
    const child = runCli(['compute-export', '--user-id', 'alice', '--task-id', 'hacker'], JSON.stringify([validComputeObservation]));
    expect(child.status).toBe(2);
    const output = JSON.parse(child.stdout);
    expect(output.status).toBe('ERROR');
  });
});


describe('CLI strict binding selectors', () => {
  for (const args of [
    ['--user-id','alice','--user-id','bob'],
    ['--user-id','alice','--task-id='],
    ['--user-id','--task-id','x'],
    ['--user-id=alice=extra'],
  ]) it(`rejects ambiguous selectors ${args.join(' ')}`, () => {
    const child=runCli(['compute-export',...args],JSON.stringify([validComputeObservation]));
    expect(child.status).toBe(2);expect(JSON.parse(child.stdout).status).toBe('ERROR');
  });
});
