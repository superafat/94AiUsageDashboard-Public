import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isSnapshotStale, parseProviderPreference, parseUsageSnapshot, providerFamilyOf, resolveFamilyEnabled, validateResetIdentifier, type DeviceHealthSnapshot, type ProviderPreference, type UsageHistorySnapshot, type UsageSnapshot } from '@94ai/core';
import {
  deleteResetInventoryRest,
  readProviderPreferencesRest,
  readResetCommandRequestRest,
  readUsageHistoryRest,
  writeDeviceHealthRest,
  writeResetExecutingResultRest,
  writeResetInventoryRest,
  writeResetTerminalResultRest,
  writeUsageHistoryRest,
} from '@94ai/firebase';
import { LOCAL_HISTORY_PROVIDER_IDS, isLimitsEnvelope, normalizeOpenUsageLimits, readAgyStatusLineQuota, readLegacyUsageHistory, readLocalUsageHistory, type LocalHistoryProviderId, type LocalUsageHistoryResult, type ProviderHistoryInput } from '@94ai/openusage';
import { createAuthenticatedFirebaseContext, type AgentAuthConfig, type AuthenticatedFirebaseContext } from './auth';
import { MacOSKeychainCredentialStore, type CredentialStore } from './credential-store';
import { getDeviceLineage, getOrCreateDeviceId, type DeviceLineageResult } from './device-id';
import { buildHistorySnapshot, mergeHistory } from './history-sync';
import { backgroundSyncInstalled } from './background';
import { AgentSetupError, readPreferredLimits, type AgentSetupErrorCode } from './engine-select';
import { runPushNotificationSync } from './push-runtime';
import { getOrCreateLocalPushKeys } from './local-push-keys';
import { ResetCommandJournal } from './reset-command-journal';
import { CodexResetAdapter } from './codex-reset-adapter';
import { runResetCommandSync } from './reset-command-runtime';

import { createHistorySchedule, type HistoryAttempt, type HistorySchedule } from './history-schedule';
import { createQuotaSnapshotWriter, type QuotaSnapshotWriteResult } from './quota-watermarks';
import { createFirestoreQuotaTransport, isHistoryUnchanged, withCompanionSyncLock } from './sync-reliability';
import { writeSyncState } from './sync-state';

import { SENSITIVE_PATTERN } from '@94ai/core';

const SENSITIVE_KEY = /^(?:access[_-]?token|refresh[_-]?token|api[_-]?key|cookie|prompt|response|sessions|raw[_-]?session|session[_-]?(?:log|data))$/i;
const SENSITIVE_TEXT = SENSITIVE_PATTERN;

function assertNoSensitiveMaterial(value: unknown, trail = 'snapshot'): void {
  if (typeof value === 'string') {
    if (SENSITIVE_TEXT.test(value)) throw new Error(`sensitive material detected at ${trail}`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoSensitiveMaterial(item, `${trail}[${index}]`));
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY.test(key)) throw new Error(`sensitive field detected: ${key}`);
    assertNoSensitiveMaterial(item, `${trail}.${key}`);
  }
}

export function serializeSafeSnapshot(input: unknown): string {
  assertNoSensitiveMaterial(input);
  return JSON.stringify(parseUsageSnapshot(input));
}

export function formatSafeError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\/(?:Users|home|var|tmp|etc|opt|private)\/[^\s"']+/g, '[local-path]')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[a-zA-Z0-9]{20,}\b|\bgithub_pat_[a-zA-Z0-9_]{30,}\b/g, '[redacted-token]')
    .replace(/\b(?:sk-(?:ant-|proj-)?[a-zA-Z0-9_-]{10,}|AIza[0-9A-Za-z-_]{35})\b/g, '[redacted-key]')
    .replace(/((?:access|refresh)[_-]?token\s*[=:]\s*)\S+/gi, '$1[redacted]')
    .replace(/((?:api[_-]?key)\s*[=:]\s*)\S+/gi, '$1[redacted]')
    .slice(0, 300);
}


const DEFAULT_TIMEOUT_MS = 15_000;

class SyncDeadlineError extends Error {}

async function withTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new SyncDeadlineError(`${label} timed out after ${ms}ms`);
      controller.abort(error);
      reject(error);
    }, ms);
  });
  try {
    return await Promise.race([operation(controller.signal), timeoutPromise]);
  } catch (error) {
    controller.abort(error);
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface SyncDependencies {
  now: () => Date;
  getDeviceId: (signal?: AbortSignal) => Promise<string>;
  getAuthContext: (signal?: AbortSignal) => Promise<AuthenticatedFirebaseContext>;
  fetchLimits: (signal?: AbortSignal) => Promise<unknown>;
  fetchAgyStatusLine?: (auth: AuthenticatedFirebaseContext, deviceId: string, syncedAt: string, signal?: AbortSignal) => Promise<UsageSnapshot | undefined>;
  writeSnapshot: (auth: AuthenticatedFirebaseContext, snapshot: UsageSnapshot, signal?: AbortSignal) => Promise<void | QuotaSnapshotWriteResult>;
  fetchPreferences?: (auth: AuthenticatedFirebaseContext, signal?: AbortSignal) => Promise<ProviderPreference[]>;
  fetchHistory?: (signal?: AbortSignal, deviceId?: string, sourceVersion?: string, userId?: string, enabled?: readonly LocalHistoryProviderId[]) => Promise<ProviderHistoryInput[] | LocalUsageHistoryResult>;
  historySchedule?: (userId: string, deviceId: string) => HistorySchedule;
  readHistory?: (auth: AuthenticatedFirebaseContext, providerId: string, deviceId: string, signal?: AbortSignal) => Promise<UsageHistorySnapshot | undefined>;
  writeHistory?: (auth: AuthenticatedFirebaseContext, snapshot: UsageHistorySnapshot, signal?: AbortSignal) => Promise<void>;
  getLineage?: (signal?: AbortSignal) => Promise<DeviceLineageResult>;
  backgroundReady?: (signal?: AbortSignal) => Promise<boolean>;
  writeHealth?: (auth: AuthenticatedFirebaseContext, snapshot: DeviceHealthSnapshot, signal?: AbortSignal) => Promise<void>;
  syncPushNotifications?: (
    auth: AuthenticatedFirebaseContext,
    deviceId: string,
    snapshots: UsageSnapshot[],
    preferences: ProviderPreference[],
    signal?: AbortSignal,
  ) => Promise<void>;
  syncResetCommands?: (
    auth: AuthenticatedFirebaseContext,
    deviceId: string,
    signal?: AbortSignal,
  ) => Promise<void>;
  timeoutMs?: number;
}

export interface SyncResult {
  providerCount: number;
  historyProviderCount: number;
  writtenProviderCount?: number;
  syncedAt: string;
  historyErrorCode?: 'history_source_unavailable' | 'history_write_failed';
  providerErrorCode?: 'provider_write_failed';
  limitsErrorCode?: AgentSetupErrorCode | 'limits_no_fresh_data' | 'limits_partial';
  preferenceErrorCode?: 'preferences_read_failed';
  pushErrorCode?: 'push_dispatch_failed' | 'push_keys_failed';
  resetCommandErrorCode?: 'reset_command_failed';
  failedProviders?: string[];
  partialFailure?: boolean;
}

export function hasNoUsableQuota(result: SyncResult): boolean {
  return result.providerCount === 0 || result.limitsErrorCode === 'limits_no_fresh_data';
}

export function formatSyncStatus(result: SyncResult): string {
  if (result.preferenceErrorCode) return '未同步：資料來源設定讀取失敗；保留既有資料，待下次重試。';
  const summary = `${result.providerCount} 個額度來源，${result.historyProviderCount} 個歷史來源，${result.syncedAt}`;
  if (result.providerErrorCode && result.providerCount === 0) return '已讀取額度，暫時無法寫入同步服務。';
  if (hasNoUsableQuota(result)) return `沒有可同步的新額度，保留上次成功同步的資料（${summary}）。`;
  if (result.partialFailure || result.providerErrorCode || result.historyErrorCode) return `同步部分完成：${summary}`;
  return `同步完成：${summary}`;
}

export async function runSyncWithDependencies(deps: SyncDependencies): Promise<SyncResult> {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const auth = await withTimeout((signal) => deps.getAuthContext(signal), timeoutMs, 'getAuthContext');
  try {
    const deviceId = await withTimeout((signal) => deps.getDeviceId(signal), timeoutMs, 'getDeviceId');
    let syncedAt = deps.now().toISOString();

    let activePreferences: ProviderPreference[] | undefined;
    let preferenceErrorCode: SyncResult['preferenceErrorCode'];

    if (deps.fetchPreferences) {
      try {
        const fetched = await withTimeout((signal) => deps.fetchPreferences!(auth, signal), timeoutMs, 'fetchPreferences');
        if (!Array.isArray(fetched)) {
          throw new Error('fetchPreferences must return an array');
        }
        for (const p of fetched) {
          const parsed = parseProviderPreference(p);
          if (parsed.userId !== auth.uid) {
            throw new Error(`preference UID mismatch: ${parsed.userId} !== ${auth.uid}`);
          }
        }
        activePreferences = fetched;
      } catch {
        preferenceErrorCode = 'preferences_read_failed';
      }
    } else {
      activePreferences = [];
    }

    if (preferenceErrorCode) {
      return {
        providerCount: 0,
        historyProviderCount: 0,
        syncedAt,
        preferenceErrorCode,
        partialFailure: true,
      };
    }

    const preferencesMap: Record<string, boolean> = {};
    for (const p of activePreferences ?? []) {
      const parsed = parseProviderPreference(p);
      if (parsed.userId !== auth.uid) {
        return {
          providerCount: 0,
          historyProviderCount: 0,
          syncedAt,
          preferenceErrorCode: 'preferences_read_failed',
          partialFailure: true,
        };
      }
      preferencesMap[parsed.family] = parsed.enabled;
    }

    let sourceVersion: string | undefined;
    let snapshots: UsageSnapshot[] = [];
    let limitsErrorCode: SyncResult['limitsErrorCode'];
    try {
      const raw = await withTimeout((signal) => deps.fetchLimits(signal), timeoutMs, 'fetchLimits');
      syncedAt = deps.now().toISOString();
      if (!isLimitsEnvelope(raw)) throw new AgentSetupError('cli_invalid_output');
      sourceVersion = raw.schema;
      snapshots = normalizeOpenUsageLimits(raw, { userId: auth.uid, deviceId, syncedAt })
        .filter((item) => !(
          providerFamilyOf(item.providerId) === 'antigravity'
          && (item.sourceVersion?.startsWith('openusage.limits.') ?? false)
        ));
      const nonAgRawProviderCount = Object.keys(raw.providers)
        .filter((key) => providerFamilyOf(key) !== 'antigravity')
        .length;
      if (sourceVersion === 'openusage.limits.v2' && (snapshots.some((item) => item.stale)
        || snapshots.length < nonAgRawProviderCount)) {
        limitsErrorCode = 'limits_partial';
      }
    } catch (error) {
      // Quota-only callers retain the original failure contract. Full Companion runs
      // still collect independent history and publish bounded health diagnostics.
      if (!deps.fetchHistory && !deps.writeHealth) throw error;
      limitsErrorCode = error instanceof AgentSetupError ? error.code
        : error instanceof SyncDeadlineError ? 'cli_timeout' : 'engine_error';
    }
    const antigravityEnabled = !deps.fetchPreferences || resolveFamilyEnabled('antigravity', preferencesMap);
    if (deps.fetchAgyStatusLine && antigravityEnabled) {
      try {
        const officialSnapshot = await withTimeout(
          (signal) => deps.fetchAgyStatusLine!(auth, deviceId, syncedAt, signal),
          timeoutMs,
          'fetchAgyStatusLine',
        );
        if (officialSnapshot) {
          snapshots.push(officialSnapshot);
          sourceVersion ??= officialSnapshot.sourceVersion;
        }
      } catch {
        // Missing or unreadable official statusLine input keeps quota unknown without breaking healthy providers.
      }
    }
    const eligibleSnapshots = deps.fetchPreferences
      ? snapshots.filter((snapshot) => {
          const family = providerFamilyOf(snapshot.providerId);
          return resolveFamilyEnabled(family, preferencesMap);
        })
      : snapshots;

    let providerSuccessCount = 0;
    let writtenProviderCount = 0;
    const failedProviders: string[] = [];
    const successfulSnapshots: UsageSnapshot[] = [];

    for (const snapshot of eligibleSnapshots) {
      if (isSnapshotStale(snapshot, deps.now())) {
        limitsErrorCode ??= 'limits_partial';
        continue;
      }
      try {
        const safe = parseUsageSnapshot(JSON.parse(serializeSafeSnapshot(snapshot)) as unknown);
        const outcome = await withTimeout((signal) => deps.writeSnapshot(auth, safe, signal), timeoutMs, `writeSnapshot(${snapshot.providerId})`);
        if (outcome === 'superseded') {
          limitsErrorCode ??= 'limits_partial';
          continue;
        }
        if (outcome !== 'unchanged') writtenProviderCount += 1;
        providerSuccessCount += 1;
        successfulSnapshots.push(safe);
      } catch {
        failedProviders.push(snapshot.providerId);
      }
    }

    const providerReadyCount = successfulSnapshots.filter((snapshot) =>
      !snapshot.errorSummary && Object.keys(snapshot.resources).length > 0).length;
    if (providerReadyCount === 0 && !limitsErrorCode) limitsErrorCode = 'limits_no_fresh_data';
    let historyProviderCount = 0;
    let historyErrorCode: SyncResult['historyErrorCode'];
    if (deps.fetchHistory && deps.readHistory && deps.writeHistory) {
      let schedule: HistorySchedule | undefined;
      let attempt: HistoryAttempt | undefined;
      try {
        schedule = deps.historySchedule?.(auth.uid, deviceId);
        const claim = schedule ? await schedule.claim(deps.now().getTime()) : undefined;
        if (claim?.due === false) {
          historyErrorCode = claim.attempt.errorCode;
        } else {
          attempt = claim?.attempt;
          const enabled = LOCAL_HISTORY_PROVIDER_IDS.filter((family) => resolveFamilyEnabled(family, preferencesMap));
          const batch = await withTimeout((signal) => deps.fetchHistory!(signal, deviceId, sourceVersion, auth.uid, enabled), timeoutMs, 'fetchHistory');
          const incoming = Array.isArray(batch) ? batch : batch.providers;
          const confirmedHistory = incoming.filter((source) => !source.sourceRevision?.endsWith('-partial'));
          if ((!Array.isArray(batch) && batch.incomplete) || confirmedHistory.length < incoming.length) {
            historyErrorCode = 'history_source_unavailable';
          }
          const eligibleHistory = deps.fetchPreferences
            ? confirmedHistory.filter((provider) => {
                const family = providerFamilyOf(provider.providerId);
                return resolveFamilyEnabled(family, preferencesMap);
              })
            : confirmedHistory;
          const lineage = deps.getLineage ? await deps.getLineage() : await getDeviceLineage();
          for (const provider of eligibleHistory) {
            try {
              const rawNext = buildHistorySnapshot(provider, { userId: auth.uid, deviceId, syncedAt });
              let next = rawNext;
              if (lineage.verified && lineage.replacedDeviceId) {
                next = {
                  ...rawNext,
                  replacedDeviceId: lineage.replacedDeviceId,
                  lineage: {
                    replacedDeviceId: lineage.replacedDeviceId,
                    ...(lineage.predecessorDeviceIds ? { predecessorDeviceIds: lineage.predecessorDeviceIds } : {}),
                  },
                };
              } else if (lineage.unverifiedPredecessors && lineage.unverifiedPredecessors.length > 0) {
                next = {
                  ...rawNext,
                  lineage: {
                    predecessorDeviceIds: lineage.unverifiedPredecessors,
                    unverified: true,
                  },
                };
              }
              const previous = await withTimeout((signal) => deps.readHistory!(auth, provider.providerId, deviceId, signal), timeoutMs, `readHistory(${provider.providerId})`);
              const merged = mergeHistory(previous, next, undefined, provider.incompleteRanges ? { incompleteRanges: provider.incompleteRanges } : {});
              if (merged.sourceRevision?.endsWith('-partial')) {
                historyErrorCode ??= 'history_source_unavailable';
                continue;
              }
              if (!isHistoryUnchanged(previous, merged)) {
                await withTimeout((signal) => deps.writeHistory!(auth, merged, signal), timeoutMs, `writeHistory(${provider.providerId})`);
              }
              historyProviderCount += 1;
            } catch {
              historyErrorCode = 'history_write_failed';
            }
          }
        }
      } catch {
        historyErrorCode = 'history_source_unavailable';
      } finally {
        if (schedule && attempt) {
          try { await schedule.finish(attempt, historyErrorCode); }
          catch { historyErrorCode ??= 'history_write_failed'; }
        }
      }
    }
    if (deps.writeHealth) {
      try {
        const background = deps.backgroundReady ? await withTimeout((signal) => deps.backgroundReady!(signal), timeoutMs, 'backgroundReady') : false;
        const providerWarningCount = successfulSnapshots.filter((snapshot) => Boolean(snapshot.errorSummary)).length;
        const healthSyncState: DeviceHealthSnapshot['sync'] = providerReadyCount === 0 ? 'error'
          : failedProviders.length > 0 || limitsErrorCode || historyErrorCode ? 'warning' : 'ready';
        const health: DeviceHealthSnapshot = {
          schemaVersion: 1,
          userId: auth.uid,
          deviceId,
          updatedAt: syncedAt,
          engine: !sourceVersion ? (limitsErrorCode === 'engine_missing' ? 'missing' : 'error') : 'ready',
          background: background ? 'ready' : 'missing',
          sync: healthSyncState,
          providerReadyCount,
          providerWarningCount,
        };
        await withTimeout((signal) => deps.writeHealth!(auth, health, signal), timeoutMs, 'writeHealth');
      } catch {
        // Health is advisory. Never make a successful quota sync fail because health reporting failed.
      }
    }
    let pushErrorCode: SyncResult['pushErrorCode'];
    if (deps.syncPushNotifications) {
      try {
        await withTimeout(
          (signal) => deps.syncPushNotifications!(auth, deviceId, successfulSnapshots, activePreferences ?? [], signal),
          timeoutMs,
          'syncPushNotifications',
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        pushErrorCode = msg.includes('keys') ? 'push_keys_failed' : 'push_dispatch_failed';
      }
    }
    let resetCommandErrorCode: SyncResult['resetCommandErrorCode'];
    if (deps.syncResetCommands) {
      try {
        await withTimeout(
          (signal) => deps.syncResetCommands!(auth, deviceId, signal),
          timeoutMs,
          'syncResetCommands',
        );
      } catch {
        resetCommandErrorCode = 'reset_command_failed';
      }
    }
    const hasProviderFailures = failedProviders.length > 0;
    return {
      providerCount: providerSuccessCount,
      historyProviderCount,
      writtenProviderCount,
      syncedAt,
      ...(hasProviderFailures ? { providerErrorCode: 'provider_write_failed' as const, failedProviders } : {}),
      ...(hasProviderFailures && providerSuccessCount > 0 ? { partialFailure: true } : {}),
      ...(limitsErrorCode ? { limitsErrorCode, partialFailure: true } : {}),
      ...(historyErrorCode ? { historyErrorCode } : {}),
      ...(pushErrorCode ? { pushErrorCode } : {}),
      ...(resetCommandErrorCode ? { resetCommandErrorCode } : {}),
    };
  } finally {
    await auth.close();
  }
}

export function isR3ResetConsumeAuthorized(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AI_USAGE_RESET_REAL_CONSUME_ENABLED === '1';
}

export async function hasUnresolvedResetJournalsForDevice(input: {
  journalDir: string;
  backendId: string;
  userId: string;
  deviceId: string;
}): Promise<boolean> {
  if (!fs.existsSync(input.journalDir)) return false;
  const rootStat = fs.lstatSync(input.journalDir);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('invalid_journal_root');
  for (const entry of fs.readdirSync(input.journalDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error('invalid_account_journal_path');
    if (!entry.isDirectory()) continue;
    const accountDir = resolveResetJournalAccountDir(input.journalDir, entry.name);
    const journal = new ResetCommandJournal({
      rootDir: accountDir,
      backendId: input.backendId,
      userId: input.userId,
      deviceId: input.deviceId,
      accountId: entry.name,
    });
    if (await journal.hasUnresolvedReconciliation()) return true;
  }
  return false;
}

export function resolveResetJournalAccountDir(journalDir: string, accountId: string): string {
  const safeAccountId = validateResetIdentifier(accountId, 'account_id');
  if (safeAccountId === '.' || safeAccountId === '..') throw new Error('invalid_account_journal_path');
  const root = path.resolve(journalDir);
  const candidate = path.resolve(root, safeAccountId);
  if (candidate === root || !candidate.startsWith(`${root}${path.sep}`)) throw new Error('invalid_account_journal_path');
  return candidate;
}

function statusPath(): string {
  return path.join(os.homedir(), '.config', '94ai-usage-dashboard', 'last-sync.json');
}

async function writeLastSync(result: SyncResult): Promise<void> {
  const file = statusPath();
  await writeSyncState(file, result);
}

export function nativeHistoryScope(backendId: string, userId: string, deviceId: string): string {
  return createHash('sha256').update(JSON.stringify(['native-history-v1', backendId, userId, deviceId])).digest('hex');
}

export function isNativeHistoryAuthorized(scope: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return /^[a-f0-9]{64}$/.test(scope) && env.AI_USAGE_NATIVE_HISTORY_SCOPE === scope;
}

export async function runSync(
  config: AgentAuthConfig,
  store: CredentialStore = new MacOSKeychainCredentialStore(),
): Promise<SyncResult> {
  return withCompanionSyncLock(() => runConfiguredSync(config, store));
}

async function runConfiguredSync(config: AgentAuthConfig, store: CredentialStore): Promise<SyncResult> {
  const backendId = config.firebase.projectId;
  const transport = createFirestoreQuotaTransport(backendId);
  const result = await runSyncWithDependencies({
    now: () => new Date(),
    getDeviceId: () => getOrCreateDeviceId(),
    getAuthContext: () => createAuthenticatedFirebaseContext(config, store),
    fetchLimits: (signal) => readPreferredLimits(undefined, signal),
    fetchAgyStatusLine: (auth, deviceId, syncedAt, signal) => readAgyStatusLineQuota({
      userId: auth.uid,
      deviceId,
      syncedAt,
      ...(signal ? { signal } : {}),
    }),
    fetchPreferences: (auth, signal) => readProviderPreferencesRest(backendId, auth.idToken, auth.uid, transport, signal),
    writeSnapshot: createQuotaSnapshotWriter(backendId, { fetch: transport }),
    historySchedule: (userId, deviceId) => createHistorySchedule({ backendId, userId, deviceId }),
    fetchHistory: async (signal, deviceId, sourceVersion, userId, enabled) => {
      if (!deviceId || !userId) throw new Error('history_identity_missing');
      if (sourceVersion === 'openusage.limits.v1') {
        try {
          const legacy = await readLegacyUsageHistory((input, init) => {
            if (!signal) return fetch(input, init);
            const combined = init?.signal ? AbortSignal.any([init.signal, signal]) : signal;
            return fetch(input, { ...init, signal: combined });
          }, undefined, deviceId);
          if (legacy.length > 0) return legacy;
        } catch {
          signal?.throwIfAborted();
        }
      }
      const scope = nativeHistoryScope(backendId, userId, deviceId);
      if (!isNativeHistoryAuthorized(scope)) throw new Error('native_history_scope_unconfirmed');
      const cacheDir = path.join(os.homedir(), '.config', '94ai-usage-dashboard', 'history-cache', scope);
      return readLocalUsageHistory({ collectorDeviceId: deviceId, cacheDir, ...(enabled ? { providerIds: enabled } : {}), ...(signal ? { signal } : {}) });
    },
    readHistory: (auth, providerId, deviceId, signal) => readUsageHistoryRest(backendId, auth.idToken, auth.uid, deviceId, providerId, transport, signal),
    writeHistory: (auth, snapshot, signal) => writeUsageHistoryRest(backendId, auth.idToken, snapshot, transport, signal),
    backgroundReady: () => backgroundSyncInstalled(),
    writeHealth: (auth, snapshot, signal) => writeDeviceHealthRest(backendId, auth.idToken, snapshot, transport, signal),
    syncPushNotifications: async (auth, deviceId, snapshots, preferences, signal) => {
      const pushRes = await runPushNotificationSync({
        backendId: config.firebase.projectId,
        userId: auth.uid,
        deviceId,
        projectId: config.firebase.projectId,
        idToken: auth.idToken,
        snapshots,
        preferences,
        firestoreFetch: transport,
        ...(signal ? {signal} : {}),
      });
      if (pushRes.status === 'keys_failed') {
        throw new Error('keys_failed');
      }
      if (pushRes.status === 'error') {
        throw new Error('push_dispatch_failed');
      }
    },
    syncResetCommands: async (auth, deviceId, signal) => {
      const journalDir = path.join(os.homedir(), '.config', '94ai-usage-dashboard', 'journals');
      await runResetCommandSync({
        env: process.env,
        backendId: config.firebase.projectId,
        userId: auth.uid,
        deviceId,
        getLocalKeys: async () => {
          const res = await getOrCreateLocalPushKeys({
            backendId: config.firebase.projectId,
            userId: auth.uid,
            deviceId,
          });
          if (res.status !== 'ready' || !res.keys) {
            throw new Error('local_keys_unavailable');
          }
          return res.keys;
        },
        readRequest: (uid, devId, sig) =>
          readResetCommandRequestRest(config.firebase.projectId, auth.idToken, uid, devId, fetch, sig),
        writeInventory: (envelope, sig) =>
          writeResetInventoryRest(config.firebase.projectId, auth.idToken, envelope, fetch, sig, auth.uid),
        deleteInventory: (uid, devId, sig) =>
          deleteResetInventoryRest(config.firebase.projectId, auth.idToken, uid, devId, fetch, sig),
        writeExecutingResult: (receipt, sig) =>
          writeResetExecutingResultRest(config.firebase.projectId, auth.idToken, receipt, fetch, sig, auth.uid),
        writeTerminalResult: (receipt, sig) =>
          writeResetTerminalResultRest(config.firebase.projectId, auth.idToken, receipt, fetch, sig, auth.uid),
        hasGlobalUnresolved: () => hasUnresolvedResetJournalsForDevice({
          journalDir,
          backendId: config.firebase.projectId,
          userId: auth.uid,
          deviceId,
        }),
        allowProviderMutation: isR3ResetConsumeAuthorized(process.env),
        journal: (accountId: string) => {
          const accountDir = resolveResetJournalAccountDir(journalDir, accountId);
          if (!fs.existsSync(accountDir)) {
            fs.mkdirSync(accountDir, { recursive: true, mode: 0o700 });
          }
          return new ResetCommandJournal({
            rootDir: accountDir,
            backendId: config.firebase.projectId,
            userId: auth.uid,
            deviceId,
            accountId,
          });
        },
        adapter: new CodexResetAdapter(),
        signal,
      });
    },
  });
  await writeLastSync(result);
  return result;
}
