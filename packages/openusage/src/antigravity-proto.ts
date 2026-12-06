// Decodes the generation-accounting fields of Antigravity's undocumented conversation protobufs.
// Field layout ported from OpenUsage v0.7.14 `AntigravityProtoDecoder.swift` (MIT License,
// Copyright (c) 2026 Robin Ebers), based on FelixIsaac's work in openusage#1058 and #1120.
// See THIRD_PARTY_NOTICES.md.
//
// Only numeric usage fields, the model id and the label are extracted. Nothing else in the blob
// (which may contain conversation content) is decoded, returned, stored or logged.

type WireValue = { type: 'varint'; value: number; safe: boolean } | { type: 'bytes'; value: Uint8Array };

interface Varint { value: number; safe: boolean; next: number }

function readVarint(bytes: Uint8Array, offset: number): Varint | undefined {
  let value = 0;
  let scale = 1;
  for (let index = 0; index < 10; index += 1) {
    const position = offset + index;
    if (position >= bytes.length) return undefined;
    const byte = bytes[position]!;
    const payload = byte & 0x7f;
    // The tenth byte may only carry the 64th bit.
    if (index === 9 && payload > 1) return undefined;
    value += payload * scale;
    scale *= 128;
    if ((byte & 0x80) === 0) return { value, safe: Number.isSafeInteger(value), next: position + 1 };
  }
  return undefined;
}

/**
 * Walks every top-level field of one message. Returns the first occurrence of each field number,
 * or undefined when the message is not well-formed protobuf (truncated, bad tag or wire type).
 */
function parseFields(bytes: Uint8Array): Map<number, WireValue> | undefined {
  const fields = new Map<number, WireValue>();
  let offset = 0;
  while (offset < bytes.length) {
    const tag = readVarint(bytes, offset);
    if (!tag || !tag.safe) return undefined;
    const number = Math.floor(tag.value / 8);
    const wire = tag.value % 8;
    if (number === 0 || number > 536_870_911) return undefined;
    if (wire === 0) {
      const value = readVarint(bytes, tag.next);
      if (!value) return undefined;
      if (!fields.has(number)) fields.set(number, { type: 'varint', value: value.value, safe: value.safe });
      offset = value.next;
    } else if (wire === 2) {
      const length = readVarint(bytes, tag.next);
      if (!length || !length.safe || length.value > bytes.length - length.next) return undefined;
      const end = length.next + length.value;
      if (!fields.has(number)) fields.set(number, { type: 'bytes', value: bytes.subarray(length.next, end) });
      offset = end;
    } else if (wire === 1 || wire === 5) {
      const width = wire === 1 ? 8 : 4;
      if (bytes.length - tag.next < width) return undefined;
      offset = tag.next + width;
    } else {
      return undefined;
    }
  }
  return fields;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

function text(field: WireValue | undefined): string | undefined | null {
  if (!field) return undefined;
  if (field.type !== 'bytes') return null;
  try {
    const value = utf8.decode(field.value).trim();
    return value.length > 0 && value.length <= 256 ? value : undefined;
  } catch {
    return null;
  }
}

/** Optional varint count: absent is 0, a non-varint or unsafe value is malformed (null). */
function count(field: WireValue | undefined): number | null {
  if (!field) return 0;
  return field.type === 'varint' && field.safe ? field.value : null;
}

/** Seconds of a `google.protobuf.Timestamp` (field 1), rejecting zero and malformed input. */
function timestampSeconds(message: Uint8Array | undefined): number | undefined {
  if (!message) return undefined;
  const seconds = parseFields(message)?.get(1);
  return seconds?.type === 'varint' && seconds.safe && seconds.value > 0 ? seconds.value : undefined;
}

function bytesOf(field: WireValue | undefined): Uint8Array | undefined {
  return field?.type === 'bytes' ? field.value : undefined;
}

/** The step's wall-clock seconds from `steps.metadata`, whose field 1 is a Timestamp message. */
export function stepTimestampSeconds(stepMetadata: Uint8Array | undefined): number | undefined {
  if (!stepMetadata) return undefined;
  return timestampSeconds(bytesOf(parseFields(stepMetadata)?.get(1)));
}

export interface AntigravityGeneration {
  kind: 'generation';
  modelId?: string;
  /** Milliseconds since the epoch. */
  at: number;
  /** System prompt + non-cached input + output (which already includes thinking) + cache read. */
  tokens: number;
}

export type AntigravityDecodeResult =
  | AntigravityGeneration
  /** Well-formed but not a generation (no usage message, or a system-prompt bookkeeping row). */
  | { kind: 'ignored' }
  /** A generation without any timestamp: it cannot be assigned to a day. */
  | { kind: 'undated' }
  | { kind: 'malformed' };

export interface UsageCounts { systemPrompt: number; input: number; output: number; cacheRead: number }

function usageCounts(bytes: Uint8Array): UsageCounts | undefined {
  const usage = parseFields(bytes);
  if (!usage) return undefined;
  const systemPrompt = count(usage.get(1));
  const input = count(usage.get(2));
  const output = count(usage.get(3));
  const cacheRead = count(usage.get(5));
  if (systemPrompt === null || input === null || output === null || cacheRead === null) return undefined;
  return { systemPrompt, input, output, cacheRead };
}

function classify(
  usage: UsageCounts,
  named: boolean,
  modelId: string | undefined,
  embeddedSeconds: number | undefined,
  stepMetadata: Uint8Array | undefined,
): AntigravityDecodeResult {
  const { systemPrompt, input, output, cacheRead } = usage;
  const generated = input !== 0 || output !== 0 || cacheRead !== 0;
  // Rows naming no model that carry only a system-prompt count are prompt-context bookkeeping.
  if (!generated && (systemPrompt === 0 || !named)) return { kind: 'ignored' };
  const tokens = systemPrompt + input + output + cacheRead;
  if (!Number.isSafeInteger(tokens)) return { kind: 'malformed' };
  const seconds = embeddedSeconds ?? stepTimestampSeconds(stepMetadata);
  if (seconds === undefined || !Number.isSafeInteger(seconds * 1000)) return { kind: 'undated' };
  return { kind: 'generation', ...(modelId ? { modelId } : {}), at: seconds * 1000, tokens };
}

/**
 * `gen_metadata.data` wraps its event in field 1: model id 19, label 21, usage 4 and optional timing 9
 * (whose field 4 is a Timestamp). Usage varints: 1 system prompt, 2 non-cached input, 3 output,
 * 5 cache read. Fields 9 and 10 split output into thinking and visible text and are already inside
 * field 3, so they are never added again. Timing falls back to the correlated `steps.metadata`.
 */
export function decodeAntigravityGeneration(
  blob: Uint8Array,
  stepMetadata?: Uint8Array,
): AntigravityDecodeResult {
  const outer = parseFields(blob);
  if (!outer) return { kind: 'malformed' };
  const wrapperField = outer.get(1);
  if (!wrapperField) return { kind: 'ignored' };
  if (wrapperField.type !== 'bytes') return { kind: 'malformed' };
  const wrapper = parseFields(wrapperField.value);
  if (!wrapper) return { kind: 'malformed' };
  const modelId = text(wrapper.get(19));
  const label = text(wrapper.get(21));
  if (modelId === null || label === null) return { kind: 'malformed' };
  const usageField = wrapper.get(4);
  if (!usageField) return { kind: 'ignored' };
  if (usageField.type !== 'bytes') return { kind: 'malformed' };
  const usage = usageCounts(usageField.value);
  if (!usage) return { kind: 'malformed' };
  const embedded = timestampSeconds(bytesOf(parseFields(bytesOf(wrapper.get(9)) ?? new Uint8Array())?.get(4)));
  return classify(usage, modelId !== undefined || label !== undefined, modelId, embedded, stepMetadata);
}


/** Largest small field kept while streaming (usage, model id, label, timing); larger ones are skipped. */
const MAX_CAPTURE_BYTES = 64 * 1024;

class ByteQueue {
  private chunks: Uint8Array[] = [];
  private head = 0;
  consumed = 0;
  ended = false;
  push(chunk: Uint8Array) { if (chunk.length) this.chunks.push(chunk); }
  available(): boolean {
    while (this.chunks.length && this.head >= this.chunks[0]!.length) { this.chunks.shift(); this.head = 0; }
    return this.chunks.length > 0;
  }
  byte(): number {
    const value = this.chunks[0]![this.head]!;
    this.head += 1;
    this.consumed += 1;
    return value;
  }
  /** Consumes up to `count` bytes from the current chunk, returning them (a view, not a copy). */
  take(count: number): Uint8Array {
    const chunk = this.chunks[0]!;
    const part = chunk.subarray(this.head, Math.min(chunk.length, this.head + count));
    this.head += part.length;
    this.consumed += part.length;
    return part;
  }
}

type Pull<T> = Generator<void, T, void>;

function* pullVarint(queue: ByteQueue): Pull<Varint | undefined> {
  let value = 0;
  let scale = 1;
  for (let index = 0; index < 10; index += 1) {
    while (!queue.available()) { if (queue.ended) return undefined; yield; }
    const byte = queue.byte();
    const payload = byte & 0x7f;
    if (index === 9 && payload > 1) return undefined;
    value += payload * scale;
    scale *= 128;
    if ((byte & 0x80) === 0) return { value, safe: Number.isSafeInteger(value), next: queue.consumed };
  }
  return undefined;
}

/** Skips (keep = false) or collects (keep = true) exactly `count` bytes; undefined when the stream ends first. */
function* pullBytes(queue: ByteQueue, count: number, keep: boolean): Pull<Uint8Array | undefined> {
  const parts: Uint8Array[] = [];
  let rest = count;
  while (rest > 0) {
    while (!queue.available()) { if (queue.ended) return undefined; yield; }
    const part = queue.take(rest);
    rest -= part.length;
    if (keep) parts.push(Uint8Array.from(part));
  }
  return keep ? Buffer.concat(parts) : new Uint8Array();
}

type Captured = Map<number, WireValue>;

/**
 * Walks one message of `length` bytes with the same rules as `parseFields`, keeping the first occurrence
 * of the wanted fields and skipping everything else without retaining it. `descend` names a field whose
 * contents are walked in turn (first occurrence only). Returns undefined when malformed or cut short.
 */
function* walkMessage(
  queue: ByteQueue,
  length: number,
  wanted: ReadonlySet<number>,
  descend?: { number: number; wanted: ReadonlySet<number>; into: Captured },
): Pull<Captured | undefined> {
  const fields: Captured = new Map();
  const end = queue.consumed + length;
  let descended = false;
  while (queue.consumed < end) {
    const tag = yield* pullVarint(queue);
    if (!tag || !tag.safe || queue.consumed > end) return undefined;
    const number = Math.floor(tag.value / 8);
    const wire = tag.value % 8;
    if (number === 0 || number > 536_870_911) return undefined;
    if (wire === 0) {
      const value = yield* pullVarint(queue);
      if (!value || queue.consumed > end) return undefined;
      if (wanted.has(number) && !fields.has(number)) fields.set(number, { type: 'varint', value: value.value, safe: value.safe });
    } else if (wire === 2) {
      const size = yield* pullVarint(queue);
      if (!size || !size.safe || size.value > end - queue.consumed) return undefined;
      if (descend && number === descend.number && !descended) {
        descended = true;
        const inner = yield* walkMessage(queue, size.value, descend.wanted);
        if (!inner) return undefined;
        for (const [key, value] of inner) descend.into.set(key, value);
        fields.set(number, { type: 'bytes', value: new Uint8Array() });
      } else {
        const keep = wanted.has(number) && !fields.has(number) && size.value <= MAX_CAPTURE_BYTES;
        const value = yield* pullBytes(queue, size.value, keep);
        if (!value) return undefined;
        if (keep) fields.set(number, { type: 'bytes', value });
        else if (wanted.has(number) && !fields.has(number)) fields.set(number, { type: 'bytes', value: OVERSIZED_FIELD });
      }
    } else if (wire === 1 || wire === 5) {
      const width = wire === 1 ? 8 : 4;
      if (width > end - queue.consumed || !(yield* pullBytes(queue, width, false))) return undefined;
    } else {
      return undefined;
    }
  }
  return queue.consumed === end ? fields : undefined;
}

/** Marks a wanted field too large to keep; it is treated as unreadable. */
const OVERSIZED_FIELD = new Uint8Array(0);

/**
 * Decodes a blob too large to hold in memory from its bytes as they stream in, with the same result as
 * `decodeAntigravityGeneration` on the whole blob. Large content fields are skipped as they pass; only the
 * usage message, model id, label and timing (each at most 64 KiB) are kept.
 */
export class AntigravityStreamDecoder {
  private readonly queue = new ByteQueue();
  private readonly wrapper: Captured = new Map();
  private readonly walk: Pull<Captured | undefined>;
  private outcome: Captured | undefined | null = null;

  constructor(private readonly totalLength: number) {
    this.walk = walkMessage(this.queue, totalLength, new Set([1]), { number: 1, wanted: new Set([4, 9, 19, 21]), into: this.wrapper });
    this.advance();
  }

  private advance() {
    if (this.outcome !== null) return;
    const step = this.walk.next();
    if (step.done) this.outcome = step.value;
  }

  push(chunk: Uint8Array) {
    if (this.outcome !== null) return;
    this.queue.push(chunk);
    this.advance();
  }

  finish(stepMetadata?: Uint8Array): AntigravityDecodeResult {
    this.queue.ended = true;
    this.advance();
    if (!this.outcome || this.queue.consumed !== this.totalLength || this.queue.available()) return { kind: 'malformed' };
    const wrapperField = this.outcome.get(1);
    if (!wrapperField) return { kind: 'ignored' };
    if (wrapperField.type !== 'bytes') return { kind: 'malformed' };
    const wrapper = this.wrapper;
    if ([4, 9, 19, 21].some((number) => wrapper.get(number)?.type === 'bytes' && wrapper.get(number)!.value === OVERSIZED_FIELD)) {
      // A usage, timing or name field beyond 64 KiB is not something Antigravity writes; stay unreadable.
      return { kind: 'malformed' };
    }
    const modelId = text(wrapper.get(19));
    const label = text(wrapper.get(21));
    if (modelId === null || label === null) return { kind: 'malformed' };
    const usageField = wrapper.get(4);
    if (!usageField) return { kind: 'ignored' };
    if (usageField.type !== 'bytes') return { kind: 'malformed' };
    const usage = usageCounts(usageField.value);
    if (!usage) return { kind: 'malformed' };
    const embedded = timestampSeconds(bytesOf(parseFields(bytesOf(wrapper.get(9)) ?? new Uint8Array())?.get(4)));
    return classify(usage, modelId !== undefined || label !== undefined, modelId, embedded, stepMetadata);
  }
}
