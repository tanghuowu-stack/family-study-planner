/**
 * 记账记录 ↔ 云端存储（TASK_10）。
 *
 * ARCHITECTURE_RULES §3.1 的教训是"同一份映射散在几个地方，漏一处就静默丢字段"。
 * 记账只有这一份：日常同步（cloudRepository.syncLedgerEntries）、维护面板上传（cloudUpload）、
 * 下载（cloudDownload）都调这里；对照测试见 lib/__tests__/ledgerRows.test.ts。
 */
import { EXPENSE_CATEGORIES, type ExpenseCategory, type LedgerEntry, type LedgerType } from "../utils/ledger";

// ── 记账记录存在 app_settings（2026-11-30）────────────────────────────────────
// 现网的 ledger_entries 表一直建不出来（执行迁移后接口仍报 PGRST205），用户选了“改用设置同步”：
// 全部记账记录存在 app_settings 的一个 key 里，但**逐条合并**而不是整包覆盖——
// 同一 id 取 updatedAt 较新的那条，两边各自新加的都保留；删除是软删（deletedAt + 新的 updatedAt），也跟着合并。
// 两台设备几乎同时写时，后写的一方可能暂时盖掉先写的那条，但先写的设备本地还留着，下次同步发现云端没有会再补上去。

export const LEDGER_ENTRIES_KEY = "ledger_entries_v1";

const LEDGER_TYPES = ["allowance", "expense", "deposit", "withdraw", "interest", "opening", "adjust"];
const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;

/** app_settings 里存的值 → 记账记录（格式不对的条目丢掉，不让一条坏数据拖垮整个记账页） */
export function normalizeLedgerEntries(value: unknown): LedgerEntry[] {
  const list = value && typeof value === "object" && Array.isArray((value as { entries?: unknown }).entries) ? (value as { entries: unknown[] }).entries : [];
  return list.flatMap((raw): LedgerEntry[] => {
    if (!raw || typeof raw !== "object") return [];
    const item = raw as Record<string, unknown>;
    if (!isText(item.id) || !isText(item.date) || !LEDGER_TYPES.includes(item.type as string) || typeof item.amountCents !== "number" || !Number.isFinite(item.amountCents) || !isText(item.updatedAt)) return [];
    const category = EXPENSE_CATEGORIES.includes(item.category as ExpenseCategory) ? (item.category as ExpenseCategory) : undefined;
    return [{
      id: item.id,
      date: item.date.slice(0, 10),
      type: item.type as LedgerType,
      account: item.account === "cash" || item.account === "savings" ? item.account : undefined,
      amountCents: Math.round(item.amountCents),
      content: isText(item.content) ? item.content : undefined,
      category,
      refKey: isText(item.refKey) ? item.refKey : undefined,
      createdBy: item.createdBy === "parent" ? "parent" : "child",
      createdAt: isText(item.createdAt) ? item.createdAt : item.updatedAt,
      updatedAt: item.updatedAt,
      deletedAt: isText(item.deletedAt) ? item.deletedAt : undefined,
    }];
  });
}

/** 逐条合并：同一 id 取 updatedAt 较新的（一样新时取前面那份），各自独有的都保留 */
export function mergeLedgerEntries(...lists: LedgerEntry[][]): LedgerEntry[] {
  const byId = new Map<string, LedgerEntry>();
  for (const list of lists) for (const entry of list) {
    const existing = byId.get(entry.id);
    if (!existing || (entry.updatedAt ?? "") > (existing.updatedAt ?? "")) byId.set(entry.id, entry);
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** 写进 app_settings 的值（去掉 undefined 字段，jsonb 里干净） */
export const ledgerEntriesValue = (entries: LedgerEntry[]) => ({
  version: 1,
  entries: entries.map((entry) => Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined))),
});
