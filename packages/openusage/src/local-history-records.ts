import { createHash } from 'node:crypto';
import { isValidIsoCalendarDate } from '@94ai/core';

export interface UsageRecord {
  id: string;
  at: number;
  tokens: number;
  estimatedCostUsd?: number;
}

export interface CodexCursor {
  thread?: string;
  total?: number;
  exact: boolean;
  fork?: boolean;
}

export interface UsageRecordResult {
  record?: UsageRecord;
  invalid?: true;
  codexCursor?: CodexCursor;
  discardLegacy?: true;
}

export function historyHash(...parts: string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export function recordObject(input: unknown): Record<string, unknown> | undefined {
  return input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : undefined;
}

function identifier(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : undefined;
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function eventTime(event: Record<string, unknown>, now: number): number | undefined {
  const value = event.timestamp;
  if (typeof value !== 'string' || !isValidIsoCalendarDate(value)) return undefined;
  const at = Date.parse(value);
  return at <= now ? at : undefined;
}

function codexTotal(input: unknown): number | undefined {
  return tokenCount(recordObject(input)?.total_tokens);
}

export function readCodexRecord(
  event: Record<string, unknown>,
  previous: CodexCursor,
  now: number,
): UsageRecordResult {
  const payload = recordObject(event.payload);
  if (event.type === 'session_meta') {
    const id = identifier(payload?.id);
    return id ? {
      codexCursor: {
        ...previous,
        thread: historyHash('codex-thread', id),
        ...(typeof payload?.forked_from_id === 'string' || typeof payload?.parent_thread_id === 'string' ? { fork: true } : {}),
      },
    } : { invalid: true };
  }
  if (event.type === 'token_usage_record') {
    const at = eventTime(event, now);
    const responseId = identifier(payload?.response_id);
    const tokens = codexTotal(payload?.usage);
    if (at === undefined || !responseId || tokens === undefined) return { invalid: true };
    const runningTotal = codexTotal(payload?.thread_token_usage);
    const hasVerifiedPrefix = !previous.fork && runningTotal !== undefined
      && previous.total !== undefined && runningTotal - tokens === previous.total;
    return {
      record: { id: historyHash('codex-response', responseId), at, tokens },
      codexCursor: { ...previous, exact: true },
      ...(!previous.exact && !hasVerifiedPrefix ? { discardLegacy: true } : {}),
    };
  }
  if (event.type !== 'event_msg' || payload?.type !== 'token_count') return {};
  const info = recordObject(payload.info);
  if (payload.info == null || previous.exact) return {};
  if (previous.fork) return { invalid: true };
  const total = codexTotal(info?.total_token_usage);
  const last = codexTotal(info?.last_token_usage);
  if (total === undefined || last === undefined) return { invalid: true };
  if (total === previous.total) return {};
  const cursor = { ...previous, total };
  // An inherited baseline or reset cannot be assigned to this rollout. Only the
  // recorded last increment, or a matching cumulative delta, is attributable.
  const delta = previous.total === undefined || total < previous.total ? last : total - previous.total;
  if (delta === 0) return { codexCursor: cursor };
  const at = eventTime(event, now);
  if (at === undefined || !cursor.thread || delta !== last || delta > total) {
    return { invalid: true, codexCursor: cursor };
  }
  // Rollout and archived copies retain the same thread identity. Independent
  // threads can legitimately emit equal counters at the same timestamp.
  return {
    record: { id: historyHash('codex-counter', cursor.thread, String(at), String(total), String(delta)), at, tokens: delta },
    codexCursor: cursor,
  };
}

// Standard API rates per million tokens. Unknown model IDs or modes retain only token totals.
const CLAUDE_RATES = new Map<string, readonly [number, number, number]>([
  ['claude-opus-5-5', [4, 20, .20]],
  ['claude-opus-5', [5, 25, .50]],
  ['claude-opus-4-8', [5, 25, .50]],
  ['claude-opus-4-7', [5, 25, .50]],
  ['claude-opus-4-6', [5, 25, .50]],
  ['claude-opus-4-5-20251101', [5, 25, .50]],
  ['claude-sonnet-5-5', [2, 10, .10]],
  ['claude-sonnet-5', [2, 10, .20]],
  ['claude-sonnet-4-6', [3, 15, .30]],
  ['claude-sonnet-4-5-20250929', [3, 15, .30]],
  ['claude-haiku-4-5-20251001', [1, 5, .10]],
]);

function estimateClaudeCost(
  model: unknown,
  usage: Record<string, unknown>,
  input: number,
  output: number,
  cacheRead: number,
  cacheWrite: number,
): number | undefined {
  const rates = typeof model === 'string' ? CLAUDE_RATES.get(model) : undefined;
  if (!rates || usage.service_tier !== 'standard' || usage.speed !== 'standard'
    || (usage.inference_geo && usage.inference_geo !== 'global') || usage.fallback_credit) return undefined;
  const [inputRate, outputRate, cacheReadRate] = rates;
  const creation = recordObject(usage.cache_creation);
  const write5m = cacheWrite === 0 ? 0 : tokenCount(creation?.ephemeral_5m_input_tokens);
  const write1h = cacheWrite === 0 ? 0 : tokenCount(creation?.ephemeral_1h_input_tokens);
  if (write5m === undefined || write1h === undefined || write5m + write1h !== cacheWrite) return undefined;
  // Do not assume listed rates across a legacy long-context boundary.
  if (input + cacheRead + cacheWrite > 200_000) return undefined;
  return (input * inputRate + output * outputRate + cacheRead * cacheReadRate
    + write5m * 1.25 * inputRate + write1h * 2 * inputRate) / 1_000_000;
}

export function readClaudeRecord(event: Record<string, unknown>, now: number): UsageRecordResult {
  if (event.type !== 'assistant') return {};
  const message = recordObject(event.message);
  const usage = recordObject(message?.usage);
  if (!message || !usage) return {};
  if (message.model === '<synthetic>') return {};
  const messageId = identifier(message.id);
  const at = eventTime(event, now);
  const input = tokenCount(usage.input_tokens);
  const output = tokenCount(usage.output_tokens);
  const cacheRead = tokenCount(usage.cache_read_input_tokens);
  const cacheWrite = tokenCount(usage.cache_creation_input_tokens);
  if (!messageId || at === undefined || input === undefined || output === undefined
    || cacheRead === undefined || cacheWrite === undefined) return { invalid: true };
  const tokens = input + output + cacheRead + cacheWrite;
  if (!Number.isSafeInteger(tokens)) return { invalid: true };
  const estimatedCostUsd = estimateClaudeCost(message.model, usage, input, output, cacheRead, cacheWrite);
  return {
    record: {
      id: historyHash('claude-message', messageId),
      at,
      tokens,
      ...(estimatedCostUsd === undefined ? {} : { estimatedCostUsd }),
    },
  };
}
