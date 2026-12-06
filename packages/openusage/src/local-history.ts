import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, type FileHandle } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import * as zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import {
  HISTORY_HORIZON_DAYS,
  dateKeyToUtcOrdinal,
  shiftDateKey,
  toLocalDateKey,
} from '@94ai/core';
import type { ProviderHistoryInput } from './history';
import { ANTIGRAVITY_HISTORY_REVISION, readAntigravityHistory } from './antigravity-history';
import {
  historyHash, readClaudeRecord, readCodexRecord, recordObject,
  type CodexCursor, type UsageRecord, type UsageRecordResult,
} from './local-history-records';
import {
  readPrivateCache, summarizeProviderHistory, writePrivateCache, type CoverageGap,
} from './local-history-summary';

const MAX_LINE_BYTES = 16 * 1024 * 1024;
const MAX_FILE_OUTPUT_BYTES = 64 * 1024 * 1024;
const SCAN_TIME_MS = 5_000;
const CHECKPOINT_SAMPLE_BYTES = 4 * 1024;
const NATIVE_HISTORY_REVISIONS = ['local-codex-v1', 'local-claude-v1', ANTIGRAVITY_HISTORY_REVISION] as const;
export function isLocalHistoryRevision(revision: string | undefined): boolean {
  return NATIVE_HISTORY_REVISIONS.some((candidate) => revision === candidate || revision === `${candidate}-partial`);
}

interface SourceAdapter {
  providerId: 'codex' | 'claude';
  revision: 'local-codex-v1' | 'local-claude-v1';
  roots: (home: string) => string[];
  accepts: (name: string) => boolean;
  read: (event: Record<string, unknown>, cursor: CodexCursor, now: number) => UsageRecordResult;
  /** Session start date proven by the file's location or name, when the source records one. */
  sessionDate?: (root: string, relativePath: string) => string | undefined;
  /** Whether the file's creation time bounds its earliest record (sources without dated names). */
  creationBound?: boolean;
}

function validDateKey(year: string, month: string, day: string): string | undefined {
  const key = `${year}-${month}-${day}`;
  return dateKeyToUtcOrdinal(key) === undefined ? undefined : key;
}

// Codex writes live sessions to sessions/YYYY/MM/DD/rollout-YYYY-MM-DDThh-mm-ss-<id>.jsonl and keeps
// the same file name when archiving, so the session start date is provable without reading the file.
function codexSessionDate(root: string, relativePath: string): string | undefined {
  const candidates: string[] = [];
  const directory = basename(root) === 'sessions' ? /^(\d{4})[/\\](\d{2})[/\\](\d{2})[/\\]/.exec(relativePath) : null;
  if (directory) {
    const key = validDateKey(directory[1]!, directory[2]!, directory[3]!);
    if (key) candidates.push(key);
  }
  const name = /^rollout-(\d{4})-(\d{2})-(\d{2})T/.exec(basename(relativePath));
  if (name) {
    const key = validDateKey(name[1]!, name[2]!, name[3]!);
    if (key) candidates.push(key);
  }
  return candidates.sort()[0];
}

const sources: SourceAdapter[] = [
  {
    providerId: 'codex', revision: 'local-codex-v1',
    roots: (home) => [join(home, '.codex', 'sessions'), join(home, '.codex', 'archived_sessions')],
    accepts: (name) => /^rollout-.+\.jsonl(?:\.gz|\.zst)?$/.test(name),
    read: readCodexRecord,
    sessionDate: codexSessionDate,
  },
  {
    providerId: 'claude', revision: 'local-claude-v1',
    roots: (home) => [join(home, '.claude', 'projects')],
    accepts: (name) => /\.jsonl(?:\.gz|\.zst)?$/.test(name),
    read: (event, _cursor, now) => readClaudeRecord(event, now),
    creationBound: true,
  },
];

export interface LocalUsageHistoryOptions {
  now?: Date;
  homeDir?: string;
  cacheDir?: string;
  collectorDeviceId: string;
  providerIds?: readonly LocalHistoryProviderId[];
  signal?: AbortSignal;
  /** Per-source scan time budget; defaults to five seconds. */
  scanBudgetMs?: number;
  /** System sqlite3 binary for Antigravity databases; defaults to /usr/bin/sqlite3. */
  sqlitePath?: string;
}

export type LocalHistoryProviderId = 'codex' | 'claude' | 'antigravity';
export const LOCAL_HISTORY_PROVIDER_IDS: readonly LocalHistoryProviderId[] = ['codex', 'claude', 'antigravity'];

export interface LocalUsageHistoryResult {
  providers: ProviderHistoryInput[];
  incomplete: boolean;
}

interface HistoryFile {
  path: string;
  root: string;
  stat: Stats;
}

function coverageGap(
  adapter: SourceAdapter,
  file: HistoryFile,
  checkpoint: FileCheckpoint | undefined,
  tailOnly: boolean,
  today: string,
): CoverageGap | undefined {
  // Records are written before the file's last modification, so its local date bounds the newest day.
  const to = toLocalDateKey(file.stat.mtimeMs);
  if (tailOnly) {
    // Only the last line is unterminated: it is the write in progress at the modification time.
    // While the file is still being written today that line is pending, not missing data.
    return to >= today ? undefined : { from: to, to, reason: 'source_incomplete' };
  }
  const starts: string[] = [];
  const session = adapter.sessionDate?.(file.root, file.path.slice(file.root.length + 1));
  if (session) starts.push(session);
  if (adapter.creationBound && file.stat.birthtimeMs > 0) {
    // A transcript is created before its first record. A copied file gets a new creation time, so the
    // earliest record already read from it lowers the bound further.
    starts.push(toLocalDateKey(file.stat.birthtimeMs));
    for (const record of checkpoint?.records ?? []) starts.push(toLocalDateKey(record.at));
  }
  const start = starts.sort()[0];
  // One day of margin absorbs a session date or clock in a different time zone than this Mac.
  const from = start ? shiftDateKey(start, -1) : undefined;
  return from && from <= to ? { from, to, reason: 'source_incomplete' } : { to, reason: 'source_coverage_unbounded' };
}

interface FileCheckpoint {
  inode: number;
  device: number;
  modified: number;
  changed: number;
  size: number;
  offset: number;
  incomplete: boolean;
  complete: boolean;
  incompleteTail: boolean;
  boundary?: string;
  skippingLine?: boolean;
  codex?: CodexCursor;
  records: UsageRecord[];
}

type Checkpoints = Record<string, FileCheckpoint>;

async function findSourceFiles(
  folder: string,
  root: string,
  adapter: SourceAdapter,
  oldest: number,
  signal: AbortSignal | undefined,
): Promise<HistoryFile[]> {
  signal?.throwIfAborted();
  const files: HistoryFile[] = [];
  let entries;
  try {
    entries = await readdir(folder, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  for (const entry of entries) {
    signal?.throwIfAborted();
    const filePath = join(folder, entry.name);
    if (entry.isDirectory()) {
      files.push(...await findSourceFiles(filePath, root, adapter, oldest, signal));
    } else if (entry.isFile() && adapter.accepts(entry.name)) {
      const file = await lstat(filePath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (file?.isFile() && file.mtimeMs >= oldest) files.push({ path: filePath, root, stat: file });
    }
  }
  return files;
}

async function loadCheckpoints(cachePath: string): Promise<Checkpoints> {
  const input = recordObject(await readPrivateCache(cachePath));
  // Cache writes are atomic and private. Invalid caches rebuild on the next pass.
  if (input?.version !== 2 || !recordObject(input.files)
    || Object.values(input.files as Record<string, unknown>).some((value) => {
      const row = recordObject(value);
      return !row || !Number.isSafeInteger(row.offset) || Number(row.offset) < 0
        || typeof row.complete !== 'boolean' || !Array.isArray(row.records)
        || row.records.some((entry: unknown) => {
          const item = recordObject(entry);
          return !item || typeof item.id !== 'string' || !/^[a-f0-9]{64}$/.test(item.id)
            || !Number.isSafeInteger(item.at) || !Number.isSafeInteger(item.tokens) || Number(item.tokens) < 0
            || (item.estimatedCostUsd !== undefined
              && (!Number.isFinite(item.estimatedCostUsd) || Number(item.estimatedCostUsd) < 0));
        });
    })) return {};
  return input.files as Checkpoints;
}

async function saveCheckpoints(cachePath: string, checkpoints: Checkpoints): Promise<void> {
  await writePrivateCache(cachePath, { version: 2, files: checkpoints });
}

function unchanged(file: Stats, checkpoint: FileCheckpoint | undefined): boolean {
  return Boolean(checkpoint && file.ino === checkpoint.inode && file.dev === checkpoint.device
    && file.size === checkpoint.size && file.mtimeMs === checkpoint.modified && file.ctimeMs === checkpoint.changed);
}

async function readBoundary(handle: FileHandle, offset: number): Promise<string> {
  const length = Math.min(CHECKPOINT_SAMPLE_BYTES, offset);
  const hash = createHash('sha256');
  for (const position of new Set([0, offset - length])) {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, position);
    if (bytesRead !== length) throw new Error('local_history_file_changed');
    hash.update(buffer);
  }
  return hash.digest('hex');
}

async function scanFile(
  filePath: string,
  adapter: SourceAdapter,
  checkpoint: FileCheckpoint | undefined,
  since: number,
  now: number,
  deadline: number,
  signal: AbortSignal | undefined,
): Promise<{ checkpoint: FileCheckpoint; pending: boolean }> {
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const file = await handle.stat();
    if (!file.isFile()) throw new Error('local_history_non_regular');
    const compressed = /\.(?:gz|zst)$/.test(filePath);
    if (checkpoint?.complete && unchanged(file, checkpoint)) {
      return { checkpoint, pending: false };
    }
    const resume = !compressed && checkpoint && file.ino === checkpoint.inode && file.dev === checkpoint.device
      && (file.size > checkpoint.size || unchanged(file, checkpoint))
      && checkpoint.offset <= file.size && checkpoint.boundary === await readBoundary(handle, checkpoint.offset);
    let offset = resume ? checkpoint.offset : 0;
    let codex = (resume ? checkpoint.codex : undefined) ?? { exact: false };
    const records = new Map((resume ? checkpoint.records : []).map((item) => [item.id, item]));
    let incomplete = Boolean(resume && checkpoint.incomplete);
    let discardLine = Boolean(resume && checkpoint.skippingLine);
    const finalize = async (pending: boolean, incompleteTail = false) => ({
      checkpoint: {
        inode: file.ino, device: file.dev, modified: file.mtimeMs, changed: file.ctimeMs, size: file.size, offset, incomplete,
        complete: !pending, incompleteTail,
        ...(compressed ? {} : { boundary: await readBoundary(handle, offset) }),
        ...(discardLine ? { skippingLine: true } : {}),
        ...(adapter.providerId === 'codex' ? { codex } : {}),
        records: [...records.values()].filter((row) => row.at >= since),
      },
      pending,
    });
    if (file.size <= offset) return await finalize(false);
    const decompress = compressed && (filePath.endsWith('.gz') ? zlib.createGunzip() : zlib.createZstdDecompress?.());
    if (compressed && !decompress) throw new Error('local_history_archive_codec_unavailable');
    const input = handle.createReadStream({
      start: offset, end: file.size - 1, autoClose: false, ...(signal ? { signal } : {}),
    });
    if (decompress) input.once('error', (error) => decompress.destroy(error));
    const stream = decompress ? input.pipe(decompress) : input;
    // Keep an unterminated line as chunk references; concatenating on every chunk is quadratic
    // for long lines and can exhaust the scan budget before the output cap is reached.
    let carry: Buffer[] = [];
    let carryLength = 0;
    let outputBytes = 0;
    const consume = (line: Buffer) => {
      if (line.length === 0 || line.every((byte) => byte === 13 || byte === 32)) return;
      try {
        const event = recordObject(JSON.parse(line.toString('utf8')) as unknown);
        if (!event) { incomplete = true; return; }
        const result = adapter.read(event, codex, now);
        if (result.discardLegacy && records.size > 0) { records.clear(); incomplete = true; }
        codex = result.codexCursor ?? codex;
        if (result.invalid) incomplete = true;
        if (result.record?.at !== undefined && result.record.at >= since) {
          const prior = records.get(result.record.id);
          if (preferRecord(result.record, prior)) records.set(result.record.id, result.record);
        }
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        incomplete = true;
      }
    };
    try {
      for await (const chunk of stream as AsyncIterable<Buffer>) {
        signal?.throwIfAborted();
        outputBytes += chunk.length;
        if (performance.now() > deadline || outputBytes > MAX_FILE_OUTPUT_BYTES) {
          // A compressed stream cannot be resumed at a decompressed byte offset.
          // Continue reporting incomplete without committing a partial archive.
          if (compressed) {
            if (outputBytes <= MAX_FILE_OUTPUT_BYTES) throw new Error('local_history_archive_budget');
            incomplete = true;
            records.clear();
            return await finalize(false);
          }
          return await finalize(true);
        }
        let start = 0;
        for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
          const lineLength = carryLength + end - start;
          if (discardLine || lineLength > MAX_LINE_BYTES) incomplete = true;
          else consume(carryLength ? Buffer.concat([...carry, chunk.subarray(start, end)]) : chunk.subarray(start, end));
          offset += lineLength + 1;
          start = end + 1;
          carry = [];
          carryLength = 0;
          discardLine = false;
        }
        const rest = chunk.subarray(start);
        if (discardLine || carryLength + rest.length > MAX_LINE_BYTES) {
          discardLine = true;
          offset += carryLength + rest.length;
          carry = [];
          carryLength = 0;
        } else if (rest.length) {
          carry.push(rest);
          carryLength += rest.length;
        }
      }
      if (compressed && carryLength && !discardLine) consume(Buffer.concat(carry));
      return await finalize(false, !compressed && (carryLength > 0 || discardLine));
    } finally {
      input.destroy();
      if (decompress) decompress.destroy();
    }
  } finally {
    await handle.close();
  }
}

function preferRecord(next: UsageRecord, previous: UsageRecord | undefined): boolean {
  return !previous || next.tokens > previous.tokens
    || (next.tokens === previous.tokens && next.at < previous.at);
}

function aggregate(
  adapter: SourceAdapter,
  checkpoints: Checkpoints,
  liveFiles: ReadonlySet<string>,
  today: string,
  deviceId: string,
  gaps: readonly CoverageGap[],
): ProviderHistoryInput | undefined {
  const files = Object.entries(checkpoints).filter(([key]) => liveFiles.has(key)).map(([, checkpoint]) => checkpoint);
  const exactThreads = new Set(files.filter((file) => file.codex?.exact).map((file) => file.codex?.thread));
  const unique = new Map<string, UsageRecord>();
  for (const file of files) {
    if (file.codex?.thread && !file.codex.exact && exactThreads.has(file.codex.thread)) continue;
    for (const item of file.records) {
      const previous = unique.get(item.id);
      if (preferRecord(item, previous)) unique.set(item.id, item);
    }
  }
  return summarizeProviderHistory(adapter.providerId, adapter.revision, unique.values(), today, deviceId, gaps);
}

async function readSource(adapter: SourceAdapter, options: Required<Pick<LocalUsageHistoryOptions, 'homeDir' | 'cacheDir' | 'now'>> & LocalUsageHistoryOptions) {
  const today = toLocalDateKey(options.now);
  const oldest = new Date(`${shiftDateKey(today, -(HISTORY_HORIZON_DAYS - 1))}T00:00:00`).getTime();
  const roots = await Promise.all(adapter.roots(options.homeDir).map(async (root) => {
    const resolved = await realpath(root).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (resolved === undefined) return [];
    if (resolved !== root) throw new Error('local_history_symlinked_source');
    return findSourceFiles(root, root, adapter, oldest, options.signal);
  }));
  const files = roots.flat().sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs || basename(a.path).localeCompare(basename(b.path)));
  const cachePath = join(options.cacheDir, `${adapter.providerId}.json`);
  const checkpoints = await loadCheckpoints(cachePath);
  const liveFiles = new Set(files.map(({ path }) => historyHash('history-file', path)));
  const deadline = performance.now() + (options.scanBudgetMs ?? SCAN_TIME_MS);
  let changed = false;
  let incomplete = false;
  const gaps: CoverageGap[] = [];
  for (const key of Object.keys(checkpoints)) {
    if (!liveFiles.has(key)) { delete checkpoints[key]; changed = true; }
  }
  for (const file of files) {
    options.signal?.throwIfAborted();
    const key = historyHash('history-file', file.path);
    const previous = checkpoints[key];
    let fileIncomplete: boolean;
    let tailOnly = false;
    if (previous?.complete && unchanged(file.stat, previous)) {
      fileIncomplete = previous.incomplete || previous.incompleteTail;
      tailOnly = !previous.incomplete && previous.incompleteTail;
    } else if (performance.now() > deadline) {
      // Out of budget: this file is not read now, so only its own dates lose completeness.
      fileIncomplete = true;
    } else {
      try {
        const next = await scanFile(file.path, adapter, previous, oldest, options.now.getTime(), deadline, options.signal);
        checkpoints[key] = next.checkpoint;
        fileIncomplete = next.checkpoint.incomplete || next.checkpoint.incompleteTail || next.pending;
        tailOnly = !next.checkpoint.incomplete && next.checkpoint.incompleteTail && !next.pending;
        changed = true;
      } catch {
        options.signal?.throwIfAborted();
        fileIncomplete = true;
      }
    }
    if (fileIncomplete) {
      incomplete = true;
      const gap = coverageGap(adapter, file, checkpoints[key], tailOnly, today);
      if (gap) gaps.push(gap);
    }
  }
  if (changed) await saveCheckpoints(cachePath, checkpoints);
  return { input: aggregate(adapter, checkpoints, liveFiles, today, options.collectorDeviceId, gaps), incomplete };
}

// Antigravity databases are large; each sync gives them a longer (still bounded) round so the first
// catch-up takes fewer runs. Every query is cut at the hard deadline, well inside the sync's history timeout.
const ANTIGRAVITY_SCAN_TIME_MS = 8_000;

/**
 * Runs the Antigravity reader so that a slow database can never cost the other sources their results:
 * past its own hard deadline it is abandoned (and reported incomplete) while Codex and Claude return.
 */
async function isolatedAntigravity(homeDir: string, cacheDir: string, now: Date, options: LocalUsageHistoryOptions) {
  const budget = options.scanBudgetMs ?? ANTIGRAVITY_SCAN_TIME_MS;
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abandoned = new Promise<{ input: undefined; incomplete: true }>((resolve) => {
    timer = setTimeout(() => { controller.abort(new Error('antigravity_budget_exceeded')); resolve({ input: undefined, incomplete: true }); },
      Math.max(0, budget) + Math.min(3_000, Math.max(500, budget)) + 1_000);
  });
  const reading = readAntigravityHistory({
    homeDir, cacheDir, now, collectorDeviceId: options.collectorDeviceId, scanBudgetMs: budget, signal,
    ...(options.sqlitePath ? { sqlitePath: options.sqlitePath } : {}),
  }).catch((error: unknown) => {
    options.signal?.throwIfAborted();
    throw error;
  });
  // An abandoned read may still reject later; that outcome is already reported as incomplete.
  reading.catch(() => undefined);
  try {
    return await Promise.race([reading, abandoned]);
  } finally {
    clearTimeout(timer);
  }
}

export async function readLocalUsageHistory(options: LocalUsageHistoryOptions): Promise<LocalUsageHistoryResult> {
  const enabled = options.providerIds;
  const selected = enabled ? sources.filter((source) => enabled.includes(source.providerId)) : sources;
  const antigravity = !enabled || enabled.includes('antigravity');
  if (selected.length === 0 && !antigravity) return { providers: [], incomplete: false };
  const homeDir = await realpath(options.homeDir ?? homedir());
  const cacheDir = options.cacheDir ?? join(homeDir, '.config', '94ai-usage-dashboard', 'history-cache');
  const now = options.now ?? new Date();
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  const directory = await lstat(cacheDir);
  if (!directory.isDirectory() || (directory.mode & 0o077) !== 0 || directory.uid !== process.getuid?.()) {
    throw new Error('local_history_cache_not_private');
  }
  const results = await Promise.allSettled([
    ...selected.map((source) => readSource(source, { ...options, homeDir, cacheDir, now })),
    ...(antigravity ? [isolatedAntigravity(homeDir, cacheDir, now, options)] : []),
  ]);
  options.signal?.throwIfAborted();
  return {
    providers: results.flatMap((result) => result.status === 'fulfilled' && result.value.input ? [result.value.input] : []),
    incomplete: results.some((result) => result.status === 'rejected' || result.value.incomplete),
  };
}
