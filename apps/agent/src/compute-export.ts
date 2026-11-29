import { projectComputeObservations, ProjectComputeObservationsOptions } from '@94ai/core';

export const MAX_STDIN_BYTES = 1024 * 1024; // 1 MiB

const KNOWN_COMPUTE_ERROR_CODES = new Set([
  'MISSING_USER_ID',
  'MISSING_FORMAT',
  'INVALID_ARGUMENTS',
  'INPUT_TOO_LARGE',
  'INVALID_INPUT_FORMAT',
  'INVALID_INPUT_TYPE',
]);

export function parseComputeExportArgs(args: string[]): ProjectComputeObservationsOptions {
  const names: Record<string, keyof ProjectComputeObservationsOptions> = {
    '--user-id': 'expectedUserId', '--task-id': 'expectedTaskId',
    '--attempt-id': 'expectedAttemptId', '--product-context': 'expectedProductContext',
    '--source-sha256': 'expectedSourceSha256', '--input-sha256': 'expectedInputSha256',
    '--result-sha256': 'expectedResultSha256',
  };
  const values: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const equals = arg.indexOf('=');
    const name = equals < 0 ? arg : arg.slice(0, equals);
    const key = names[name];
    const value = equals < 0 ? args[++i] : arg.slice(equals + 1);
    if (!key || values[key] !== undefined || !value || value.startsWith('--') || value.includes('=')) {
      throw new Error('INVALID_ARGUMENTS');
    }
    values[key] = value;
  }
  if (!values['expectedUserId']) throw new Error('MISSING_USER_ID');
  return values as unknown as ProjectComputeObservationsOptions;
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
        if ('pause' in stream && typeof stream.pause === 'function') stream.pause();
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

export async function runComputeExportCommand(
  args: string[],
  stdinStream: NodeJS.ReadableStream = process.stdin,
): Promise<void> {
  try {
    const options = parseComputeExportArgs(args);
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

    const result = projectComputeObservations(parsed, options);

    console.log(JSON.stringify(result));
    if (result.status === 'ERROR') {
      process.exitCode = 2;
    } else {
      process.exitCode = 0;
    }
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : '';
    const boundedCode = KNOWN_COMPUTE_ERROR_CODES.has(rawMsg) ? rawMsg : 'INVALID_INPUT_FORMAT';

    const errorDocument = {
      schemaVersion: 1,
      status: 'ERROR',
      error: boundedCode,
    };
    console.log(JSON.stringify(errorDocument));
    process.exitCode = 2;
  }
}
