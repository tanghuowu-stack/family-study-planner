/**
 * 记账记录的存取（TASK_10）。
 *
 * 孩子（iPad）和家长（Mac）会同时记账。原计划每条一行存 ledger_entries 表，但现网这张表一直建不出来（2026-11-30），
 * 改为全部记录存 app_settings 的 `ledger_entries_v1`，**逐条合并**（同一 id 取较新的，各自新加的都保留），
 * 不是整包覆盖：本地 Dexie 先写（页面只读本地），再走 cloudRepository.syncLedgerEntries 合并上传；
 * 拉取（refreshFromCloud）也走同一个合并。删除一律软删（deletedAt）。
 *
 * 月利率等设置很少改、只有家长改，存 app_settings 的 `ledger_settings_v1`。
 */
import { db } from "./db";
import { isCloudMode } from "./repositoryProvider";
import { notifySyncError, syncLedgerEntries } from "./cloudRepository";
import { loadJsonSetting, peekJsonSetting, saveJsonSetting } from "./appSettingsRepository";
import { defaultLedgerSettings, type LedgerEntry, type LedgerSettings, type RateChange } from "../utils/ledger";

export async function listLedgerEntries(): Promise<LedgerEntry[]> {
  return db.ledgerEntries.toArray();
}

/** 写一条（新建、修改、软删都走这里）。本地先写；云端失败返回 false（数据已在本地，下次同步会补传） */
export async function putLedgerEntry(entry: LedgerEntry): Promise<boolean> {
  await db.ledgerEntries.put(entry);
  if (!isCloudMode()) return true;
  try {
    await syncLedgerEntries();
    return true;
  } catch (e) {
    notifySyncError("记账云端同步失败", e);
    return false;
  }
}

/** 记账页“同步”按钮：马上和云端合并一次，返回给提示条的一句话（成功写笔数，失败写原因） */
export async function syncLedgerNow(): Promise<string> {
  if (!isCloudMode()) return "没有登录云端，记账只存在这台设备上";
  try {
    await syncLedgerEntries();
    const count = (await db.ledgerEntries.toArray()).filter((entry) => !entry.deletedAt).length;
    return `记账已同步（${count} 笔）`;
  } catch (e) {
    const message = e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e);
    return `记账同步失败：${message}`;
  }
}

// ── 设置（月利率）────────────────────────────────────────────────────────────

export const LEDGER_SETTINGS_KEY = "ledger_settings_v1";

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

export function normalizeLedgerSettings(value: unknown): LedgerSettings {
  if (!isObject(value) || !Array.isArray(value.rates)) return defaultLedgerSettings();
  const rates = value.rates.filter((item): item is RateChange => isObject(item) && typeof item.from === "string" && /^\d{4}-\d{2}$/.test(item.from)
    && typeof item.rate === "number" && item.rate >= 0 && item.rate <= 1 && typeof item.updatedAt === "string");
  return { version: 1, rates };
}

/** 两台设备的利率记录合并：同一个起始月份取较新的 */
export function mergeLedgerSettings(local: unknown, remote: unknown): LedgerSettings {
  const byMonth = new Map<string, RateChange>();
  [...normalizeLedgerSettings(local).rates, ...normalizeLedgerSettings(remote).rates].forEach((change) => {
    const existing = byMonth.get(change.from);
    if (!existing || change.updatedAt > existing.updatedAt) byMonth.set(change.from, change);
  });
  return { version: 1, rates: [...byMonth.values()].sort((a, b) => a.from.localeCompare(b.from)) };
}

/** 本机缓存里的月利率设置（不等网络） */
export const peekLedgerSettings = (): LedgerSettings => normalizeLedgerSettings(peekJsonSetting<unknown>(LEDGER_SETTINGS_KEY));

export async function loadLedgerSettings(): Promise<LedgerSettings> {
  return normalizeLedgerSettings(await loadJsonSetting<unknown>(LEDGER_SETTINGS_KEY, mergeLedgerSettings));
}

export async function saveLedgerSettings(settings: LedgerSettings): Promise<void> {
  const merged = mergeLedgerSettings(await loadLedgerSettings(), settings);
  await saveJsonSetting(LEDGER_SETTINGS_KEY, merged, "记账设置云端同步失败");
}
