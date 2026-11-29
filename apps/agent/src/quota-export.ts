/**
 * quota-export.ts
 *
 * Noninteractive stdin quota-export CLI seam.
 * No Keychain reads, no provider calls, no credit consumption.
 * Reads JSON array of snapshots from stdin, projects quota observations,
 * emits a single JSON document to stdout.
 */
import { projectQuotaObservations } from '@94ai/core';

export const MAX_STDIN_BYTES = 1024 * 1024; // 1 MiB

const KNOWN_ERROR_CODES = new Set([
  'MISSING_USER_ID',
  'INVALID_ARGUMENTS',
  'INPUT_TOO_LARGE',
  'INVALID_INPUT_FORMAT',
  'INVALID_USER_ID',
  'SNAPSHOT_COUNT_EXCEEDED',
  'INVALID_INPUT_TYPE',
  'INVALID_MAX_AGE',
  'INVALID_CLOCK',
]);

export function parseUserIdFromArgs(args: string[]): string {
  if (args.length === 0) {
    throw new Error('MISSING_USER_ID');
  }

  if (args.length === 1) {
    const single = args[0]!;
    if (single === '--user-id') {
      throw new Error('MISSING_USER_ID');
    }
    if (single.startsWith('--user-id=')) {
      const val = single.slice('--user-id='.length);
      if (!val || val.startsWith('--')) {
        throw new Error('MISSING_USER_ID');
      }
      return val;
    }
    throw new Error('INVALID_ARGUMENTS');
  }

  if (args.length === 2) {
    if (args[0] === '--user-id') {
      const val = args[1]!;
      if (!val || val.startsWith('--')) {
        throw new Error('MISSING_USER_ID');
      }
      return val;
    }
    throw new Error('INVALID_ARGUMENTS');
  }

  throw new Error('INVALID_ARGUMENTS');
}

export async function readStdinBounded(
  stream: NodeJS.ReadableStream = process.stdin,
  maxBytes: number = MAX_STDIN_BYTES,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let totalLength = 0;
    let chunks: Buffer[] | null = [];
    let settled = false;

    const cleanup = () => {
      stream.removeListener('data', onData);
      stream.removeListener('end', onEnd);
      stream.removeListener('error', onError);
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      totalLength += buf.length;
      if (totalLength > maxBytes) {
        settled = true;
        cleanup();
        chunks = null;
        if ('pause' in stream && typeof stream.pause === 'function') {
          stream.pause();
        }
        if ('destroy' in stream && typeof stream.destroy === 'function') {
          (stream as unknown as { destroy: () => void }).destroy();
        }
        reject(new Error('INPUT_TOO_LARGE'));
        return;
      }
      chunks?.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const result = chunks ? Buffer.concat(chunks).toString('utf-8') : '';
      chunks = null;
      resolve(result);
    };

    const onError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      chunks = null;
      reject(new Error('INVALID_INPUT_FORMAT'));
    };

    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onError);

    if ('resume' in stream && typeof stream.resume === 'function') {
      stream.resume();
    }
  });
}

export async function runQuotaExportCommand(
  args: string[],
  stdinStream: NodeJS.ReadableStream = process.stdin,
): Promise<void> {
  try {
    const userId = parseUserIdFromArgs(args);
    const rawInput = await readStdinBounded(stdinStream);

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawInput);
    } catch {
      throw new Error('INVALID_INPUT_FORMAT');
    }

    if (!Array.isArray(parsed)) {
      throw new Error('INVALID_INPUT_FORMAT');
    }

    const result = projectQuotaObservations(parsed, {
      userId,
      now: new Date(),
    });

    console.log(JSON.stringify(result));
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : '';
    const boundedCode = KNOWN_ERROR_CODES.has(rawMsg) ? rawMsg : 'INVALID_INPUT_FORMAT';

    const errorDocument = {
      schemaVersion: 1,
      status: 'ERROR',
      error: boundedCode,
    };
    console.log(JSON.stringify(errorDocument));
    process.exitCode = 2;
  }
}
