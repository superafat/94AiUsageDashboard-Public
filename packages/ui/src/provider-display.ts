import {
  isKnownProviderFamily,
  providerFamilyOf,
  FAMILY_DISPLAY_NAMES,
  RESOURCE_DISPLAY_LABELS,
  type KnownProviderFamily,
  isSnapshotStale,
  type UsageSnapshot,
} from '@94ai/core';

export type ProviderFamily = KnownProviderFamily | 'other';

export { FAMILY_DISPLAY_NAMES };

const LABELS: Record<string, Record<string, string>> = RESOURCE_DISPLAY_LABELS;

const ORDER: Record<string, string[]> = {
  codex: ['session', 'weekly', 'spark', 'sparkWeekly', 'gpt-reserve', 'gptReserve', 'reserve', 'credits', 'creditValue'],
  antigravity: ['geminiSession', 'geminiWeekly', 'nonGeminiSession', 'nonGeminiWeekly'],
  claude: ['session', 'weekly', 'fable', 'sonnet', 'extraUsage'],
  opencode: ['session', 'weekly', 'monthly'],
};

const OPENUSAGE_ACCOUNT_KEY = /^([a-z][a-z0-9-]*)\.ou2\.[a-f0-9]{32}$/;

export function providerFamily(providerId: string): ProviderFamily {
  const base = OPENUSAGE_ACCOUNT_KEY.exec(providerId)?.[1] ?? providerFamilyOf(providerId);
  if (isKnownProviderFamily(base)) return base;
  return 'other';
}

export function providerName(snapshot: UsageSnapshot): string {
  const family = providerFamily(snapshot.providerId);
  if (family !== 'other') return FAMILY_DISPLAY_NAMES[family];
  return snapshot.providerId;
}

export function accountLabel(snapshot: UsageSnapshot, items: readonly UsageSnapshot[]): string | undefined {
  const family = providerFamily(snapshot.providerId);
  const accounts = items.filter((item) => providerFamily(item.providerId) === family && OPENUSAGE_ACCOUNT_KEY.test(item.providerId));
  if (accounts.length === 0) return undefined;
  if (!OPENUSAGE_ACCOUNT_KEY.test(snapshot.providerId)) return '舊版來源';

  accounts.sort((a, b) => a.deviceId.localeCompare(b.deviceId) || a.providerId.localeCompare(b.providerId));
  const index = accounts.findIndex((item) => item.deviceId === snapshot.deviceId && item.providerId === snapshot.providerId);
  return index < 0 ? undefined : `帳號 ${index + 1}`;
}

/**
 * A legacy (pre account-scoped) source that stopped updating after OpenUsage moved to
 * per-account ids: it is stale and its family already has a live account-scoped source.
 * Kept and viewable, but not shown as a current quota and not used for stale alerts.
 */
export function isRetiredLegacySource(snapshot: UsageSnapshot, items: readonly UsageSnapshot[], now: Date): boolean {
  if (OPENUSAGE_ACCOUNT_KEY.test(snapshot.providerId) || !isSnapshotStale(snapshot, now)) return false;
  const family = providerFamily(snapshot.providerId);
  return items.some((item) => OPENUSAGE_ACCOUNT_KEY.test(item.providerId)
    && providerFamily(item.providerId) === family && !isSnapshotStale(item, now));
}

export function activeSources<T extends UsageSnapshot>(items: readonly T[], now: Date): T[] {
  return items.filter((item) => !isRetiredLegacySource(item, items, now));
}

export function resourceEntries(snapshot: UsageSnapshot) {
  const family = providerFamily(snapshot.providerId);
  const labels = LABELS[family] ?? {};
  const preferred = ORDER[family] ?? [];
  const keys = [...preferred.filter((key) => key in snapshot.resources), ...Object.keys(snapshot.resources).filter((key) => !preferred.includes(key) && key !== 'rateLimitResets')];
  return keys.map((key) => ({ key, label: labels[key] ?? key, resource: snapshot.resources[key]! }));
}

export function providerSort(a: UsageSnapshot, b: UsageSnapshot): number {
  const order: ProviderFamily[] = ['codex', 'antigravity', 'claude', 'other'];
  return order.indexOf(providerFamily(a.providerId)) - order.indexOf(providerFamily(b.providerId));
}
