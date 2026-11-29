import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { readStdinBounded } from './quota-export';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const agentDir = path.resolve(__dirname, '..');
const cliPath = path.resolve(__dirname, 'cli.ts');

const validSnapshot = {
  schemaVersion: 1,
  userId: 'alice',
  deviceId: 'device-1',
  providerId: 'codex',
  fetchedAt: new Date().toISOString(),
  syncedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 300000).toISOString(),
  stale: false,
  resources: {
    session: {
      kind: 'consumption',
      unit: 'percent',
      used: 20,
      limit: 100,
      remaining: 80,
    },
  },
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

describe('CLI quota-export command (subprocess test)', () => {
  it('accepts valid JSON snapshot array from stdin and produces a single JSON document', () => {
    const child = runCli(['quota-export', '--user-id', 'alice'], JSON.stringify([validSnapshot]));

    expect(child.status).toBe(0);
    const output = JSON.parse(child.stdout);
    expect(output.schemaVersion).toBe(1);
    expect(output.status).toBe('OK');
    expect(output.expectedUserId).toBe('alice');
    expect(output.observations).toHaveLength(1);
    expect(output.observations[0].scope.resourceId).toBe('session');
    expect(output.observations[0].accountBinding).toBe('UNKNOWN');
    expect(output.observations[0].poolBinding).toBe('UNKNOWN');
    expect(output.observations[0].windowBinding).toBe('UNKNOWN');
    expect(output.observations[0].allocationEligible).toBe(false);
  });

  it('handles empty snapshot array from stdin returning EMPTY status', () => {
    const child = runCli(['quota-export', '--user-id', 'alice'], JSON.stringify([]));

    expect(child.status).toBe(0);
    const output = JSON.parse(child.stdout);
    expect(output.status).toBe('EMPTY');
    expect(output.observations).toEqual([]);
    expect(output.rejections).toEqual([]);
  });

  it('rejects invocation without --user-id with exit code 2 and machine JSON on stdout', () => {
    const child = runCli(['quota-export'], JSON.stringify([validSnapshot]));
    expect(child.status).toBe(2);
    expect(child.stderr).toBe('');
    const output = JSON.parse(child.stdout);
    expect(output.status).toBe('ERROR');
    expect(output.error).toBe('MISSING_USER_ID');
  });

  it('rejects duplicate --user-id flags with exit code 2 and machine JSON', () => {
    const child = runCli(
      ['quota-export', '--user-id', 'alice', '--user-id', 'bob'],
      JSON.stringify([validSnapshot]),
    );
    expect(child.status).toBe(2);
    expect(child.stderr).toBe('');
    const output = JSON.parse(child.stdout);
    expect(output.status).toBe('ERROR');
    expect(output.error).toBe('INVALID_ARGUMENTS');
  });

  it('rejects duplicate --user-id= variants with exit code 2 and machine JSON', () => {
    const child = runCli(
      ['quota-export', '--user-id=alice', '--user-id=bob'],
      JSON.stringify([validSnapshot]),
    );
    expect(child.status).toBe(2);
    expect(child.stderr).toBe('');
    const output = JSON.parse(child.stdout);
    expect(output.status).toBe('ERROR');
    expect(output.error).toBe('INVALID_ARGUMENTS');
  });

  it('rejects unknown arguments before or after selector with exit code 2 and machine JSON', () => {
    const childBefore = runCli(
      ['quota-export', '--unknown-flag', '--user-id', 'alice'],
      JSON.stringify([validSnapshot]),
    );
    expect(childBefore.status).toBe(2);
    expect(childBefore.stderr).toBe('');
    const outBefore = JSON.parse(childBefore.stdout);
    expect(outBefore.status).toBe('ERROR');
    expect(outBefore.error).toBe('INVALID_ARGUMENTS');

    const childAfter = runCli(
      ['quota-export', '--user-id', 'alice', 'trailing-arg'],
      JSON.stringify([validSnapshot]),
    );
    expect(childAfter.status).toBe(2);
    expect(childAfter.stderr).toBe('');
    const outAfter = JSON.parse(childAfter.stdout);
    expect(outAfter.status).toBe('ERROR');
    expect(outAfter.error).toBe('INVALID_ARGUMENTS');
  });

  it('rejects caller attempts to override clock with --now with exit code 2 and machine JSON', () => {
    const child = runCli(
      ['quota-export', '--user-id', 'alice', '--now', '2026-01-01T00:00:00Z'],
      JSON.stringify([validSnapshot]),
    );
    expect(child.status).toBe(2);
    expect(child.stderr).toBe('');
    const output = JSON.parse(child.stdout);
    expect(output.status).toBe('ERROR');
    expect(output.error).toBe('INVALID_ARGUMENTS');
  });

  it('rejects non-array JSON input with exit code 2 and machine JSON', () => {
    const child = runCli(
      ['quota-export', '--user-id', 'alice'],
      JSON.stringify(validSnapshot), // Object, not Array
    );
    expect(child.status).toBe(2);
    expect(child.stderr).toBe('');
    const output = JSON.parse(child.stdout);
    expect(output.status).toBe('ERROR');
    expect(output.error).toBe('INVALID_INPUT_FORMAT');
  });

  it('rejects malformed non-JSON stdin with exit code 2 and machine JSON', () => {
    const child = runCli(['quota-export', '--user-id', 'alice'], 'not-json-content');
    expect(child.status).toBe(2);
    expect(child.stderr).toBe('');
    const output = JSON.parse(child.stdout);
    expect(output.status).toBe('ERROR');
    expect(output.error).toBe('INVALID_INPUT_FORMAT');
  });

  it('rejects oversized input exceeding 1MiB with exit code 2 and machine JSON', () => {
    const largeStr = 'a'.repeat(1024 * 1024 + 100);
    const child = runCli(['quota-export', '--user-id', 'alice'], largeStr);
    expect(child.status).toBe(2);
    expect(child.stderr).toBe('');
    const output = JSON.parse(child.stdout);
    expect(output.status).toBe('ERROR');
    expect(output.error).toBe('INPUT_TOO_LARGE');
  });

  it('produces PARTIAL status on cross-user input without echoing foreign identifier', () => {
    const foreign = {
      ...validSnapshot,
      userId: 'foreign_hacker_leak_target_999',
    };
    const child = runCli(['quota-export', '--user-id', 'alice'], JSON.stringify([foreign]));
    expect(child.status).toBe(0);
    const output = JSON.parse(child.stdout);
    expect(output.status).toBe('PARTIAL');
    expect(output.observations).toHaveLength(0);
    expect(child.stdout).not.toContain('foreign_hacker_leak_target_999');
    expect(child.stderr).not.toContain('foreign_hacker_leak_target_999');
  });

  it('expired snapshot with stale=false returns EXPIRED freshness reason (stale=false is not sufficient for freshness)', () => {
    const expiredSnapshot = {
      ...validSnapshot,
      stale: false,
      expiresAt: new Date(Date.now() - 60000).toISOString(), // 1 minute ago
    };
    const child = runCli(['quota-export', '--user-id', 'alice'], JSON.stringify([expiredSnapshot]));
    expect(child.status).toBe(0);
    const output = JSON.parse(child.stdout);
    expect(output.status).toBe('OK');
    expect(output.observations[0].freshness.isFresh).toBe(false);
    expect(output.observations[0].freshness.reasons).toContain('EXPIRED');
  });
});

describe('readStdinBounded stream mechanics', () => {
  it('removes only its own listeners without removing external listeners', async () => {
    const stream = new Readable({
      read() {
        this.push('{"data": 1}');
        this.push(null);
      },
    });

    let externalListenerCalled = false;
    const externalListener = () => {
      externalListenerCalled = true;
    };
    stream.on('data', externalListener);

    const result = await readStdinBounded(stream, 1000);
    expect(result).toBe('{"data": 1}');
    expect(externalListenerCalled).toBe(true);
    // External listener should still be present
    expect(stream.listeners('data')).toContain(externalListener);
  });

  it('pauses and rejects when stream exceeds maxBytes', async () => {
    const stream = new Readable({
      read() {
        this.push(Buffer.alloc(200, 'x'));
        this.push(Buffer.alloc(200, 'y'));
        this.push(null);
      },
    });

    await expect(readStdinBounded(stream, 100)).rejects.toThrow('INPUT_TOO_LARGE');
  });
});
