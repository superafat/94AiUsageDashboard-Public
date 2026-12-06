// Native Antigravity history: token accounting read from `~/.gemini/antigravity*/conversations/*.db`.
// Store discovery, the bounded `gen_metadata` query and the `steps.metadata` timestamp fallback follow
// OpenUsage v0.7.14 `AntigravityDbUsageScanner.swift` (MIT License, Copyright (c) 2026 Robin Ebers;
// discovered by FelixIsaac in openusage#1058/#1120). See THIRD_PARTY_NOTICES.md.
//
// SQLite access uses the system `/usr/bin/sqlite3` (absolute path, no shell, `-init /dev/null`, `-safe`,
// `-readonly`, bounded output and a timeout) instead of Node 22's experimental `node:sqlite`, which prints
// an ExperimentalWarning, is flagged before 22.13 (the package allows any 22.x) and runs synchronously on
// the event loop without a way to interrupt a slow query. The companion never writes next to the
// user's databases:
// - with no `-wal` file the database is opened `immutable=1` (SQLite would otherwise need to create
//   `-shm` for a WAL-mode file) and the file fingerprint is checked before and after; any change
//   discards that pass and the database is retried next run;
// - with `-wal` and `-shm` present (Antigravity running) it is opened `mode=ro`, reading WAL content
//   through the app's own shared-memory index as a normal concurrent reader, which never blocks writers;
// - a `-wal` without `-shm`, or a rollback `-journal`, cannot be read without writing and is reported
//   as unreadable for that database's dates.
//
// Blobs up to 1 MiB come back in the bounded batch. Larger ones (real ones reach ~28 MB, with the usage
// message near the end, after the conversation content) are streamed one at a time through a parser that
// skips content as it passes and keeps only small fields, so they are counted exactly without ever being
// held whole in memory; only blobs over 64 MiB stay unread and mark their day partial.
import { spawn } from 'node:child_process';
import { type Stats } from 'node:fs';
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { HISTORY_HORIZON_DAYS, shiftDateKey, toLocalDateKey } from '@94ai/core';
import type { ProviderHistoryInput } from './history';
import {
  AntigravityStreamDecoder, decodeAntigravityGeneration, stepTimestampSeconds, type AntigravityDecodeResult,
} from './antigravity-proto';
import { historyHash, recordObject } from './local-history-records';
import {
  readPrivateCache, summarizeProviderHistory, writePrivateCache, type CoverageGap,
} from './local-history-summary';

export const ANTIGRAVITY_HISTORY_REVISION = 'local-antigravity-v1';
export const DEFAULT_SQLITE_PATH = '/usr/bin/sqlite3';
const MAX_BLOB_BYTES = 1_048_576;
const BATCH_ROWS = 256;
const BATCH_BYTES = 8 * 1024 * 1024;
// Hex doubles each byte; a batch holds at most BATCH_BYTES plus one oversized-cap row and its step.
const MAX_QUERY_OUTPUT = 2 * (BATCH_BYTES + 2 * MAX_BLOB_BYTES) + 1024 * 1024;
const QUERY_TIMEOUT_MS = 10_000;
// Blobs over MAX_BLOB_BYTES are streamed through the parser one at a time, up to this hard cap.
const MAX_STREAM_BLOB_BYTES = 64 * 1024 * 1024;
const STREAM_TIMEOUT_MS = 30_000;
// Usage is kept in 15-minute UTC buckets: every real time-zone offset is a multiple of 15 minutes, so
// local days are rebuilt exactly without retaining per-generation records.
const BUCKET_MS = 15 * 60_000;
const CACHE_VERSION = 1;

export interface AntigravityReadOptions {
  homeDir: string;
  cacheDir: string;
  now: Date;
  collectorDeviceId: string;
  scanBudgetMs: number;
  sqlitePath?: string;
  signal?: AbortSignal;
  /** Dry-run hook: called with each decoded generation's model id. Never receives other content. */
  onModel?: (modelId: string | undefined) => void;
}

interface DatabaseFile {
  /** Resolved path; kept in memory only, never stored or logged. */
  path: string;
  key: string;
  conversation: string;
  stat: Stats;
  wal?: Stats;
  shm: boolean;
  journal: boolean;
}

interface DatabaseCheckpoint {
  inode: number;
  device: number;
  size: number;
  modified: number;
  walSize?: number;
  walModified?: number;
  birth: number;
  conversation: string;
  lastIndex: number;
  complete: boolean;
  steps: boolean;
  /** Bucket start (ms since epoch) → tokens. */
  buckets: Record<string, number>;
  /** Bucket starts of rows that could not be read (malformed, or over the streaming cap) but are dated. */
  skipped: number[];
  /** A row that could not be read or dated has no provable date. */
  undatedSkip: boolean;
  /** When the cursor first stopped at a row dated ahead of the clock (ms since epoch). */
  deferredSince?: number;
}

type Checkpoints = Record<string, DatabaseCheckpoint>;

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

async function loadCheckpoints(cachePath: string): Promise<Checkpoints> {
  const input = recordObject(await readPrivateCache(cachePath));
  const databases = recordObject(input?.databases);
  if (input?.version !== CACHE_VERSION || !databases) return {};
  for (const value of Object.values(databases)) {
    const row = recordObject(value);
    const buckets = recordObject(row?.buckets);
    if (!row || !buckets || !Number.isSafeInteger(row.lastIndex) || typeof row.complete !== 'boolean'
      || typeof row.steps !== 'boolean' || typeof row.undatedSkip !== 'boolean'
      || typeof row.conversation !== 'string' || !/^[a-f0-9]{64}$/.test(row.conversation)
      || !Array.isArray(row.skipped) || !row.skipped.every(isCount)
      || !Object.entries(buckets).every(([at, tokens]) => /^\d+$/.test(at) && isCount(tokens))
      || !['inode', 'device', 'size', 'modified', 'birth'].every((field) => typeof row[field] === 'number')
      || (row.deferredSince !== undefined && !isCount(row.deferredSince))) return {};
  }
  return databases as unknown as Checkpoints;
}

const DB_NAME = /^[^/\\]+\.db$/;

async function statOptional(path: string): Promise<Stats | undefined> {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
}

/**
 * Every `~/.gemini/antigravity*` store's conversation databases (CLI, IDE, app and future surfaces).
 * Symlinked or repeated stores resolve to the same directory and are read once; symlinked database
 * files are skipped. A missing `~/.gemini` means no stores; any other listing failure is raised.
 */
export async function findAntigravityDatabases(homeDir: string, oldest: number, signal?: AbortSignal): Promise<DatabaseFile[]> {
  const gemini = join(homeDir, '.gemini');
  let names: string[];
  try {
    names = (await readdir(gemini)).filter((name) => name.startsWith('antigravity')).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const directories = new Set<string>();
  for (const name of names) {
    signal?.throwIfAborted();
    const resolved = await realpath(join(gemini, name, 'conversations')).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
      throw error;
    });
    if (resolved) directories.add(resolved);
  }
  const files = new Map<string, DatabaseFile>();
  for (const directory of [...directories].sort()) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      signal?.throwIfAborted();
      if (!entry.isFile() || !DB_NAME.test(entry.name)) continue;
      const path = join(directory, entry.name);
      const file = await statOptional(path);
      if (!file?.isFile()) continue;
      const wal = await statOptional(`${path}-wal`);
      const latest = Math.max(file.mtimeMs, wal?.isFile() ? wal.mtimeMs : 0);
      if (latest < oldest) continue;
      const key = historyHash('antigravity-db', path);
      if (files.has(key)) continue;
      files.set(key, {
        path, key, conversation: historyHash('antigravity-conversation', entry.name), stat: file,
        ...(wal?.isFile() ? { wal } : {}),
        shm: Boolean((await statOptional(`${path}-shm`))?.isFile()),
        journal: Boolean(await statOptional(`${path}-journal`)),
      });
    }
  }
  return [...files.values()].sort((a, b) => latestModification(b) - latestModification(a) || basename(a.path).localeCompare(basename(b.path)));
}

function latestModification(file: DatabaseFile): number {
  return Math.max(file.stat.mtimeMs, file.wal?.mtimeMs ?? 0);
}

function sameFingerprint(file: DatabaseFile, checkpoint: DatabaseCheckpoint | undefined): boolean {
  return Boolean(checkpoint && checkpoint.inode === file.stat.ino && checkpoint.device === file.stat.dev
    && checkpoint.size === file.stat.size && checkpoint.modified === file.stat.mtimeMs
    && checkpoint.walSize === file.wal?.size && checkpoint.walModified === file.wal?.mtimeMs);
}

function databaseUri(path: string, immutable: boolean): string {
  const encoded = path.split('/').map((part) => encodeURIComponent(part)).join('/');
  return `file:${encoded}?${immutable ? 'immutable=1' : 'mode=ro'}`;
}

interface QueryLimits { maxOutput: number; timeoutMs: number; onChunk?: (chunk: Buffer) => void }

/** Runs one read-only query through the system sqlite3 CLI with bounded output and time. */
export function runSqliteQuery(
  binary: string,
  uri: string,
  sql: string,
  signal?: AbortSignal,
  limits: QueryLimits = { maxOutput: MAX_QUERY_OUTPUT, timeoutMs: QUERY_TIMEOUT_MS },
): Promise<string> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = spawn(binary, [
      '-init', '/dev/null', '-safe', '-readonly', '-batch', '-bail', '-noheader', '-list', '-separator', '|', uri, sql,
    ], { shell: false, stdio: ['ignore', 'pipe', 'ignore'], env: { LC_ALL: 'C' } });
    const chunks: Buffer[] = [];
    let length = 0;
    let failure: Error | undefined;
    const stop = (error: Error) => {
      failure ??= error;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => stop(new Error('antigravity_sqlite_timeout')), limits.timeoutMs);
    const onAbort = () => stop(new Error('antigravity_sqlite_aborted'));
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (chunk: Buffer) => {
      length += chunk.length;
      if (failure) return;
      if (length > limits.maxOutput) { stop(new Error('antigravity_sqlite_output_limit')); return; }
      if (!limits.onChunk) { chunks.push(chunk); return; }
      try { limits.onChunk(chunk); } catch (error) { stop(error instanceof Error ? error : new Error('antigravity_stream_failed')); }
    });
    child.once('error', () => stop(new Error('antigravity_sqlite_unavailable')));
    child.once('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) reject(signal.reason);
      else if (failure) reject(failure);
      else if (code !== 0) reject(new Error('antigravity_sqlite_failed'));
      else resolve(Buffer.concat(chunks).toString('latin1'));
    });
  });
}

/**
 * Decodes one oversized blob by streaming its hex through the parser: large content passes through in
 * chunks and is never held whole in the companion (only fields of at most 64 KiB are kept).
 */
async function streamOversizedRow(
  context: ScanContext,
  uri: string,
  index: number,
  length: number,
  step: Uint8Array | undefined,
): Promise<AntigravityDecodeResult> {
  const decoder = new AntigravityStreamDecoder(length);
  let carry = '';
  await runSqliteQuery(context.sqlitePath, uri, `SELECT hex(data) FROM gen_metadata WHERE idx = ${index};`, context.signal, {
    maxOutput: 2 * length + 16,
    timeoutMs: remainingMs(context, STREAM_TIMEOUT_MS),
    onChunk: (chunk) => {
      const text = carry + chunk.toString('latin1').replace(/\n$/, '');
      if (!/^[0-9A-F]*$/.test(text)) throw new Error('antigravity_invalid_rows');
      const even = text.length - (text.length % 2);
      carry = text.slice(even);
      decoder.push(Buffer.from(text.slice(0, even), 'hex'));
    },
  });
  if (carry) return { kind: 'malformed' };
  return decoder.finish(step);
}

const PROBE_SQL = "SELECT (SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = 'gen_metadata'),"
  + " (SELECT count(*) FROM pragma_table_info('steps') WHERE name IN ('idx', 'metadata'));";

/**
 * One bounded batch after `lastIndex`. `CASE` keeps SQLite from expanding blobs over the cap (they come
 * back as `-`), and the running length total stops a batch near BATCH_BYTES while always returning at
 * least one row so progress is guaranteed.
 */
export function antigravityBatchSql(lastIndex: number, steps: boolean): string {
  if (!Number.isSafeInteger(lastIndex)) throw new Error('antigravity_invalid_index');
  const stepLength = steps ? `COALESCE((SELECT min(length(s.metadata), ${MAX_BLOB_BYTES + 1}) FROM steps s WHERE s.idx = g.idx LIMIT 1), 0)` : '0';
  const stepHex = steps
    ? `COALESCE((SELECT CASE WHEN length(s.metadata) <= ${MAX_BLOB_BYTES} THEN hex(s.metadata) END FROM steps s WHERE s.idx = b.idx LIMIT 1), '')`
    : "''";
  return `WITH b AS (SELECT g.idx AS idx, sum(min(length(g.data), ${MAX_BLOB_BYTES + 1}) + ${stepLength})`
    + ' OVER (ORDER BY g.idx ROWS UNBOUNDED PRECEDING) AS run'
    + ` FROM gen_metadata g WHERE g.idx > ${lastIndex} AND g.data IS NOT NULL ORDER BY g.idx LIMIT ${BATCH_ROWS})`
    + ` SELECT b.idx, CASE WHEN length(g.data) <= ${MAX_BLOB_BYTES} THEN hex(g.data) ELSE '-' || length(g.data) END, ${stepHex}`
    + ' FROM b JOIN gen_metadata g ON g.idx = b.idx'
    + ` WHERE b.run <= ${BATCH_BYTES} OR b.idx = (SELECT min(idx) FROM b) ORDER BY b.idx;`;
}

const HEX = /^(?:[0-9A-F]{2})*$/;

function hexBytes(value: string): Buffer | undefined {
  return HEX.test(value) ? Buffer.from(value, 'hex') : undefined;
}

function bucketOf(at: number): number {
  return Math.floor(at / BUCKET_MS) * BUCKET_MS;
}

interface ScanContext {
  sqlitePath: string;
  oldest: number;
  now: number;
  /** No new database or batch starts after this. */
  deadline: number;
  /** Every query is cut by this, so the reader returns well inside the sync's history timeout. */
  hardDeadline: number;
  signal?: AbortSignal;
  onModel?: (modelId: string | undefined) => void;
}

/** A query's timeout: its own cap, never past the hard deadline. */
function remainingMs(context: ScanContext, cap: number): number {
  const left = Math.floor(context.hardDeadline - performance.now());
  if (left <= 0) throw new Error('antigravity_sqlite_timeout');
  return Math.min(cap, left);
}

function queryLimits(context: ScanContext) {
  return { maxOutput: MAX_QUERY_OUTPUT, timeoutMs: remainingMs(context, QUERY_TIMEOUT_MS) };
}

// A record dated a little ahead of this Mac's clock is counted; further ahead it holds the cursor (and
// keeps every later day of that database partial) until the clock reaches it. A row still ahead after a
// day is a bad clock, not a pending write: it is set aside as unreadable for its own date so the rows
// after it count again, instead of holding the database partial indefinitely.
const FUTURE_SKEW_MS = 5 * 60_000;
const FUTURE_HOLD_MS = 24 * 60 * 60_000;

function freshCheckpoint(file: DatabaseFile): DatabaseCheckpoint {
  return {
    inode: file.stat.ino, device: file.stat.dev, size: file.stat.size, modified: file.stat.mtimeMs,
    ...(file.wal ? { walSize: file.wal.size, walModified: file.wal.mtimeMs } : {}),
    birth: file.stat.birthtimeMs > 0 ? file.stat.birthtimeMs : 0,
    conversation: file.conversation, lastIndex: -1, complete: false, steps: false,
    buckets: {}, skipped: [], undatedSkip: false,
  };
}

async function scanDatabase(
  file: DatabaseFile,
  previous: DatabaseCheckpoint | undefined,
  context: ScanContext,
): Promise<{ checkpoint: DatabaseCheckpoint; pending: boolean; deferred?: boolean }> {
  if (file.journal || (file.wal && !file.shm)) throw new Error('antigravity_database_needs_recovery');
  const immutable = !file.wal;
  const uri = databaseUri(file.path, immutable);
  // A database that changed identity or shrank was rewritten: rebuild it instead of resuming.
  const resumable = previous && previous.inode === file.stat.ino && previous.device === file.stat.dev
    && previous.size <= file.stat.size;
  const base = freshCheckpoint(file);
  let checkpoint: DatabaseCheckpoint = resumable
    ? { ...previous, ...base, birth: previous.birth || base.birth, lastIndex: previous.lastIndex, steps: previous.steps,
      buckets: { ...previous.buckets }, skipped: [...previous.skipped], undatedSkip: previous.undatedSkip }
    : base;
  let probeOutput: string;
  try {
    probeOutput = await runSqliteQuery(context.sqlitePath, uri, PROBE_SQL, context.signal, queryLimits(context));
  } catch (error) {
    // Antigravity may have closed between discovery and open, removing -wal and -shm: read it immutably.
    if (!immutable && !(await statOptional(`${file.path}-wal`)) && !(await statOptional(`${file.path}-shm`))) {
      const reopened: DatabaseFile = { ...file, stat: await stat(file.path), shm: false };
      delete reopened.wal;
      return scanDatabase(reopened, previous, context);
    }
    throw error;
  }
  const probe = probeOutput.trim().split('|');
  if (probe.length !== 2) throw new Error('antigravity_probe_failed');
  if (probe[0] !== '1') return { checkpoint: { ...base, complete: true }, pending: false };
  const steps = probe[1] === '2';
  // A store that gained step timestamps re-reads rows that were dropped as undated.
  if (steps && !checkpoint.steps && checkpoint.lastIndex >= 0) checkpoint = base;
  checkpoint.steps = steps;
  let pending = false;
  let deferred = false;
  /** Returns false when the record is dated ahead of the clock and must wait. */
  const record = (event: AntigravityDecodeResult, skip: () => void): boolean => {
    if (event.kind === 'ignored') return true;
    if (event.kind !== 'generation') { skip(); return true; }
    if (event.at > context.now + FUTURE_SKEW_MS) return false;
    if (event.at < context.oldest) return true;
    context.onModel?.(event.modelId);
    const bucket = String(bucketOf(event.at));
    const next = (checkpoint.buckets[bucket] ?? 0) + event.tokens;
    if (!Number.isSafeInteger(next)) throw new Error('antigravity_token_overflow');
    checkpoint.buckets[bucket] = next;
    return true;
  };
  try {
  batches: for (;;) {
    context.signal?.throwIfAborted();
    if (performance.now() > context.deadline) { pending = true; break; }
    const output = await runSqliteQuery(context.sqlitePath, uri, antigravityBatchSql(checkpoint.lastIndex, steps), context.signal, queryLimits(context));
    const lines = output.split('\n').filter((line) => line.length > 0);
    if (lines.length === 0) break;
    for (const line of lines) {
      const [indexText, dataHex, stepHex, extra] = line.split('|');
      const index = Number(indexText);
      if (extra !== undefined || dataHex === undefined || stepHex === undefined || !/^-?\d+$/.test(indexText ?? '')
        || !Number.isSafeInteger(index) || index <= checkpoint.lastIndex) throw new Error('antigravity_invalid_rows');
      const step = stepHex ? hexBytes(stepHex) : undefined;
      if (stepHex && !step) throw new Error('antigravity_invalid_rows');
      const skip = () => {
        const seconds = stepTimestampSeconds(step);
        const at = seconds === undefined ? undefined : seconds * 1000;
        if (at === undefined || !Number.isSafeInteger(at)) checkpoint.undatedSkip = true;
        else if (at >= context.oldest && !checkpoint.skipped.includes(bucketOf(at))) checkpoint.skipped.push(bucketOf(at));
      };
      let event: AntigravityDecodeResult;
      const oversized = dataHex.startsWith('-');
      if (oversized) {
        const length = Number(dataHex.slice(1));
        if (!/^-\d+$/.test(dataHex) || !Number.isSafeInteger(length) || length <= MAX_BLOB_BYTES) throw new Error('antigravity_invalid_rows');
        event = length > MAX_STREAM_BLOB_BYTES ? { kind: 'malformed' } : await streamOversizedRow(context, uri, index, length, step);
      } else {
        const blob = hexBytes(dataHex);
        if (!blob) throw new Error('antigravity_invalid_rows');
        event = decodeAntigravityGeneration(blob, step);
      }
      if (!record(event, skip)) {
        const since = checkpoint.deferredSince ?? context.now;
        if (context.now - since < FUTURE_HOLD_MS) {
          checkpoint.deferredSince = since;
          deferred = true;
          break batches;
        }
        if (event.kind === 'generation' && !checkpoint.skipped.includes(bucketOf(event.at))) checkpoint.skipped.push(bucketOf(event.at));
      }
      delete checkpoint.deferredSince;
      // The cursor moves only past rows fully handled, so a cut resumes at the unfinished row.
      checkpoint.lastIndex = index;
      // Streaming a large blob can take a while: stop after it once the budget is spent.
      if (oversized && performance.now() > context.deadline) { pending = true; break batches; }
    }
  }
  } catch (error) {
    // A query cut by the budget keeps the rows read before it; anything else fails this pass.
    if (!(error instanceof Error) || error.message !== 'antigravity_sqlite_timeout' || context.signal?.aborted) throw error;
    pending = true;
  }
  // An immutable read is only valid while nothing touched the file; otherwise discard this pass.
  const after = await stat(file.path);
  const walAfter = await statOptional(`${file.path}-wal`);
  if (after.ino !== file.stat.ino || after.dev !== file.stat.dev
    || (immutable && (after.size !== file.stat.size || after.mtimeMs !== file.stat.mtimeMs || walAfter))) {
    throw new Error('antigravity_database_changed');
  }
  checkpoint.complete = !pending && !deferred;
  return { checkpoint, pending, ...(deferred ? { deferred } : {}) };
}

function prune(checkpoint: DatabaseCheckpoint, oldest: number): DatabaseCheckpoint {
  const oldestBucket = bucketOf(oldest);
  return {
    ...checkpoint,
    buckets: Object.fromEntries(Object.entries(checkpoint.buckets).filter(([at]) => Number(at) >= oldestBucket)),
    skipped: checkpoint.skipped.filter((at) => at >= oldestBucket),
  };
}

/** The dates a database's unread content could fall on: its creation (or earliest read usage) to its last write. */
function databaseGap(file: DatabaseFile, checkpoint: DatabaseCheckpoint | undefined): CoverageGap {
  const to = toLocalDateKey(latestModification(file));
  // Never read: a copied or moved file's creation time says nothing about how old its records are.
  if (!checkpoint || checkpoint.lastIndex < 0) return { to, reason: 'source_coverage_unbounded' };
  const starts: number[] = [];
  if (file.stat.birthtimeMs > 0) starts.push(file.stat.birthtimeMs);
  if (checkpoint?.birth) starts.push(checkpoint.birth);
  for (const at of Object.keys(checkpoint?.buckets ?? {})) starts.push(Number(at));
  const start = starts.length ? toLocalDateKey(Math.min(...starts)) : undefined;
  // One day of margin absorbs a creation time recorded in a different time zone than this Mac.
  const from = start ? shiftDateKey(start, -1) : undefined;
  return from && from <= to ? { from, to, reason: 'source_incomplete' } : { to, reason: 'source_coverage_unbounded' };
}

export async function readAntigravityHistory(
  options: AntigravityReadOptions,
): Promise<{ input: ProviderHistoryInput | undefined; incomplete: boolean }> {
  const today = toLocalDateKey(options.now);
  const oldest = new Date(`${shiftDateKey(today, -(HISTORY_HORIZON_DAYS - 1))}T00:00:00`).getTime();
  const files = await findAntigravityDatabases(options.homeDir, oldest, options.signal);
  const cachePath = join(options.cacheDir, 'antigravity.json');
  const checkpoints = await loadCheckpoints(cachePath);
  const live = new Set(files.map((file) => file.key));
  let changed = false;
  for (const key of Object.keys(checkpoints)) {
    if (!live.has(key)) { delete checkpoints[key]; changed = true; }
  }
  const context: ScanContext = {
    sqlitePath: options.sqlitePath ?? DEFAULT_SQLITE_PATH,
    oldest, now: options.now.getTime(), deadline: performance.now() + options.scanBudgetMs,
    hardDeadline: performance.now() + options.scanBudgetMs + Math.min(3_000, Math.max(500, options.scanBudgetMs)),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.onModel ? { onModel: options.onModel } : {}),
  };
  const gaps: CoverageGap[] = [];
  for (const file of files) {
    options.signal?.throwIfAborted();
    const previous = checkpoints[file.key];
    let unread: boolean;
    let deferred = false;
    if (previous?.complete && sameFingerprint(file, previous)) {
      unread = false;
    } else if (performance.now() > context.deadline) {
      // Out of budget: this database is not read now, so only its own dates lose completeness.
      unread = true;
    } else {
      try {
        const next = await scanDatabase(file, previous, context);
        checkpoints[file.key] = prune(next.checkpoint, oldest);
        changed = true;
        unread = next.pending;
        deferred = Boolean(next.deferred);
      } catch {
        options.signal?.throwIfAborted();
        unread = true;
      }
    }
    const checkpoint = checkpoints[file.key];
    if (unread || checkpoint?.undatedSkip) gaps.push(databaseGap(file, checkpoint));
    // While a future-dated row holds the cursor, nothing after it is counted: every day from the last
    // counted record (or the day the hold began) through today stays partial.
    else if (deferred && checkpoint) {
      const buckets = Object.keys(checkpoint.buckets).map(Number);
      const start = toLocalDateKey(buckets.length ? Math.max(...buckets) : checkpoint.deferredSince ?? options.now.getTime());
      gaps.push({ from: start <= today ? start : today, to: today, reason: 'source_incomplete' });
    }
    for (const at of checkpoint?.skipped ?? []) {
      const day = toLocalDateKey(at);
      gaps.push({ from: day, to: day, reason: 'source_incomplete' });
    }
  }
  if (changed) await writePrivateCache(cachePath, { version: CACHE_VERSION, databases: checkpoints });
  // The same conversation copied into two stores is counted once, from its most complete copy.
  const copies = new Map<string, DatabaseCheckpoint[]>();
  for (const file of files) {
    const checkpoint = checkpoints[file.key];
    if (!checkpoint) continue;
    copies.set(checkpoint.conversation, [...(copies.get(checkpoint.conversation) ?? []), checkpoint]);
  }
  const conversations = new Map<string, DatabaseCheckpoint>();
  for (const [conversation, group] of copies) {
    const chosen = group.reduce((best, item) => item.lastIndex > best.lastIndex ? item : best);
    conversations.set(conversation, chosen);
    for (const other of group) {
      if (other === chosen) continue;
      // A shorter copy is a prefix (every bucket at most the chosen one). Anything else forked: the other
      // copy's own usage after the fork is not counted, so its differing days are marked partial.
      const keys = new Set([...Object.keys(other.buckets), ...(other.lastIndex === chosen.lastIndex ? Object.keys(chosen.buckets) : [])]);
      for (const key of keys) {
        const mine = chosen.buckets[key] ?? 0;
        const theirs = other.buckets[key] ?? 0;
        if (theirs > mine || (other.lastIndex === chosen.lastIndex && theirs !== mine)) {
          const day = toLocalDateKey(Number(key));
          gaps.push({ from: day, to: day, reason: 'source_incomplete' });
        }
      }
    }
  }
  const observations = [...conversations.values()].flatMap((checkpoint) => Object.entries(checkpoint.buckets)
    .map(([at, tokens]) => ({ at: Number(at), tokens })))
    .filter((item) => item.at >= bucketOf(oldest) && item.tokens > 0);
  return {
    input: summarizeProviderHistory('antigravity', ANTIGRAVITY_HISTORY_REVISION, observations, today, options.collectorDeviceId, gaps),
    incomplete: gaps.length > 0,
  };
}
