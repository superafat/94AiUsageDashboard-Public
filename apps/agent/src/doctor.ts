import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isLimitsEnvelope, normalizeOpenUsageLimits } from '@94ai/openusage';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadAgentAuthConfig, FIREBASE_REFRESH_TOKEN_ACCOUNT } from './auth';
import { inspectBackgroundSync, type BackgroundSyncHealth } from './background';
import { MacOSKeychainCredentialStore, type CredentialStore } from './credential-store';
import { AgentSetupError, readPreferredLimits } from './engine-select';
import { buildSetupReport, type SetupCheck, type SetupReport } from './setup-model';

export interface LastSyncStatus {
  providerCount: number;
  syncedAt: string;
  partialFailure?: boolean | undefined;
  providerErrorCode?: string | undefined;
  historyErrorCode?: string | undefined;
  failedProviders?: string[] | undefined;
}
export interface DoctorDependencies {
  platform: () => string;
  engineHealth: () => Promise<{ state: 'ready' | 'missing' | 'error'; detailCode: string }>;
  backendConfigReady: () => boolean;
  authReady: () => Promise<boolean>;
  backgroundReady: () => Promise<boolean | BackgroundSyncHealth>;
  lastSync: () => Promise<LastSyncStatus | undefined>;
  now?: () => Date;
}

const check = (state: SetupCheck['state'], code: string, label: string, nextAction: SetupCheck['nextAction'] = 'none'): SetupCheck => ({ state, code, label, nextAction });

function lastSyncPath(): string {
  return path.join(os.homedir(), '.config', '94ai-usage-dashboard', 'last-sync.json');
}

async function readLastSync(): Promise<LastSyncStatus | undefined> {
  try {
    const value = JSON.parse(await readFile(lastSyncPath(), 'utf8')) as Record<string, unknown>;
    return typeof value.providerCount === 'number' && typeof value.syncedAt === 'string'
      ? {
          providerCount: value.providerCount,
          syncedAt: value.syncedAt,
          ...(value.partialFailure === true ? { partialFailure: true } : {}),
          ...(typeof value.historyErrorCode === 'string' ? { historyErrorCode: value.historyErrorCode } : {}),
          ...(typeof value.providerErrorCode === 'string' ? { providerErrorCode: value.providerErrorCode } : {}),
          ...(Array.isArray(value.failedProviders) ? { failedProviders: value.failedProviders as string[] } : {}),
        }
      : undefined;
  } catch { return undefined; }
}

export async function runDoctorWithDependencies(deps: DoctorDependencies): Promise<SetupReport> {
  const now = (deps.now ?? (() => new Date()))();
  const platform = deps.platform() === 'darwin'
    ? check('ready', 'platform_ready', 'macOS 可用')
    : check('error', 'platform_unsupported', '目前只支援 macOS');

  const engineResult = await deps.engineHealth();
  const knownEngineChecks: Record<string, SetupCheck> = {
    engine_app_closed: check('warning', 'engine_app_closed', 'OpenUsage 未執行，目前只能讀取上次快取'),
    engine_no_cached_data: check('needs-action', 'engine_no_cached_data', 'OpenUsage 尚未取得額度，請開啟 OpenUsage，檢查是否已加入帳號並等待更新', 'refresh_provider_login'),
    engine_cache_stale: check('warning', 'engine_cache_stale', 'OpenUsage 資料已過期，請檢查帳號連線與更新狀態'),
    engine_cache_partial: check('warning', 'engine_cache_partial', '部分 OpenUsage 來源暫時無法讀取，其他來源仍可使用'),
    engine_cli_unavailable: check('needs-action', 'engine_cli_unavailable', 'OpenUsage 已安裝，但同步程式找不到 CLI'),
    cli_failed: check('error', 'cli_failed', 'OpenUsage CLI 執行失敗'),
    cli_timeout: check('error', 'cli_timeout', 'OpenUsage CLI 回應逾時'),
    cli_invalid_output: check('error', 'cli_invalid_output', 'OpenUsage CLI 回傳的資料有誤'),
    cli_unsupported_schema: check('error', 'cli_unsupported_schema', 'OpenUsage 格式已變更，請更新 Dashboard Companion'),
  };
  const engine = Object.hasOwn(knownEngineChecks, engineResult.detailCode) ? knownEngineChecks[engineResult.detailCode]! : (engineResult.state === 'ready'
    ? check('ready', 'engine_ready', '額度引擎可用')
    : engineResult.state === 'missing'
      ? check('needs-action', 'engine_missing', '尚未找到 OpenUsage 額度引擎', 'install_openusage')
      : check('error', 'engine_error', '額度引擎目前無法使用'));

  const backendConfig = deps.backendConfigReady()
    ? check('ready', 'backend_ready', '同步服務設定完成')
    : check('needs-action', 'backend_missing', '尚未完成同步服務設定', 'configure_firebase');
  const auth = await deps.authReady()
    ? check('ready', 'auth_ready', '帳號登入完成')
    : check('needs-action', 'auth_missing', '尚未登入同步帳號', 'login_firebase');
  const backgroundStatus = await deps.backgroundReady();
  const backgroundCode = typeof backgroundStatus === 'boolean'
    ? (backgroundStatus ? 'background_ready' : 'background_missing')
    : backgroundStatus.code;
  const backgroundChecks = {
    background_ready: check('ready', 'background_ready', '背景同步已載入'),
    background_missing: check('needs-action', 'background_missing', '尚未安裝背景同步', 'install_background_sync'),
    background_not_loaded: check('needs-action', 'background_not_loaded', '背景同步尚未載入', 'install_background_sync'),
    background_disabled: check('needs-action', 'background_disabled', '背景同步已停用', 'install_background_sync'),
    background_entry_missing: check('needs-action', 'background_entry_missing', '背景同步的程式入口無法使用', 'install_background_sync'),
    background_cli_path_missing: check('needs-action', 'background_cli_path_missing', '背景同步找不到 OpenUsage CLI', 'install_background_sync'),
    background_registration_mismatch: check('needs-action', 'background_registration_mismatch', '背景同步設定與已載入版本不同', 'install_background_sync'),
    background_last_exit_failed: check('warning', 'background_last_exit_failed', '背景同步上次執行失敗'),
    background_pending: check('warning', 'background_pending', '背景同步已載入，尚未完成第一次執行'),
    background_probe_unavailable: check('warning', 'background_probe_unavailable', '暫時無法確認背景同步狀態'),
  };
  const background = backgroundChecks[backgroundCode];

  const last = await deps.lastSync();
  let sync = check('warning', 'sync_never', '尚未完成第一次同步');
  if (last && Number.isFinite(Date.parse(last.syncedAt))) {
    const syncTime = Date.parse(last.syncedAt);
    const age = now.getTime() - syncTime;
    if (syncTime > now.getTime()) {
      sync = check('warning', 'sync_future_inconsistent', `最近同步時間異常（來自未來時間：${last.syncedAt}）`);
    } else if (last.providerCount <= 0 && last.providerErrorCode) {
      sync = check('warning', 'sync_write_failed', '已讀取額度，暫時無法寫入同步服務');
    } else if (last.providerCount <= 0) {
      sync = check('warning', 'sync_zero_providers', '最近同步未包含任何來源（0 個來源）', 'refresh_provider_login');
    } else if (last.partialFailure || (last.failedProviders && last.failedProviders.length > 0)) {
      sync = check('warning', 'sync_partial', `最近同步部分失敗（成功 ${last.providerCount} 個來源）`);
    } else if (age <= 12 * 60 * 1000 && last.historyErrorCode) {
      sync = check('warning', 'sync_history_unavailable', '即時額度可用，部分歷史統計暫時無法取得');
    } else if (age <= 12 * 60 * 1000) {
      sync = check('ready', 'sync_ready', `最近同步正常（${last.providerCount} 個來源）`);
    } else {
      sync = check('warning', 'sync_stale', `最近同步較舊（${last.providerCount} 個來源）`);
    }
  }
  return buildSetupReport({ platform, engine, backendConfig, auth, background, sync });
}

async function isOpenUsageAppClosed(): Promise<boolean> {
  if (process.platform !== 'darwin') return false;
  return new Promise((resolve) => {
    execFile('/usr/bin/pgrep', ['-x', 'OpenUsage'], { timeout: 1_000 }, (error) => {
      resolve(error?.code === 1);
    });
  });
}

export async function runDoctor(
  env: Record<string, string | undefined>,
  store: CredentialStore = new MacOSKeychainCredentialStore(),
): Promise<SetupReport> {
  return runDoctorWithDependencies({
    platform: () => process.platform,
    engineHealth: async () => {
      try {
        const limits = await readPreferredLimits();
        if (!isLimitsEnvelope(limits)) return { state: 'error', detailCode: 'cli_invalid_output' };
        if (limits.schema === 'openusage.limits.v2') {
          if (await isOpenUsageAppClosed()) return { state: 'ready', detailCode: 'engine_app_closed' };
          const total = Object.keys(limits.providers).length;
          if (total === 0) return { state: 'ready', detailCode: 'engine_no_cached_data' };
          const valid = normalizeOpenUsageLimits(limits, { userId: 'doctor', deviceId: 'doctor', syncedAt: new Date().toISOString() });
          const freshCount = valid.filter((snapshot) => !snapshot.stale).length;
          if (valid.length === 0) return { state: 'error', detailCode: 'cli_invalid_output' };
          if (freshCount === 0) return { state: 'ready', detailCode: 'engine_cache_stale' };
          if (freshCount < total) return { state: 'ready', detailCode: 'engine_cache_partial' };
        }
        return { state: 'ready', detailCode: 'engine_ready' };
      } catch (error) {
        const code = error instanceof AgentSetupError ? error.code : 'engine_error';
        if (code !== 'engine_missing') return { state: 'error', detailCode: code };
        const appInstalled = existsSync('/Applications/OpenUsage.app')
          || existsSync(path.join(os.homedir(), 'Applications', 'OpenUsage.app'));
        return { state: 'missing', detailCode: appInstalled ? 'engine_cli_unavailable' : code };
      }
    },
    backendConfigReady: () => { try { loadAgentAuthConfig(env); return true; } catch { return false; } },
    authReady: async () => Boolean(await store.get(FIREBASE_REFRESH_TOKEN_ACCOUNT)),
    backgroundReady: () => inspectBackgroundSync(),
    lastSync: () => readLastSync(),
  });
}

const ORDER: Array<[keyof SetupReport['checks'], string]> = [
  ['platform', 'Mac'], ['engine', '額度引擎'], ['backendConfig', '同步設定'],
  ['auth', '帳號'], ['background', '背景同步'], ['sync', '最近同步'],
];

export function formatDoctorHuman(report: SetupReport): string {
  return ORDER.map(([key, name]) => {
    const item = report.checks[key];
    const mark = item.state === 'ready' ? '✓' : item.state === 'warning' ? '!' : item.state === 'needs-action' ? '→' : '×';
    return `${mark} ${name}：${item.label}`;
  }).join('\n');
}

export function formatDoctorJson(report: SetupReport): string {
  return JSON.stringify(report, null, 2);
}
