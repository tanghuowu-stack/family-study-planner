/**
 * 记账记录同步（TASK_10）。2026-11-30 起全部记录存 app_settings 的 `ledger_entries_v1`，逐条合并（lib/ledgerRows.ts）。
 * Supabase 全程 mock：app_settings 按 key 存一份值。
 * - 日常写入：本地先写，再合并上传；
 * - 日常拉取：云端新的写进本地、本地新的不回滚、云端软删传到本地，本地独有 / 更新的写回云端；没有变化不重复上传；
 * - 维护面板上传 / 下载也走同一份数据。
 */
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const cloud = vi.hoisted(() => ({ settings: {} as Record<string, unknown>, settingWrites: [] as { key: string; value: unknown }[], failTables: [] as string[] }));

vi.mock("../supabase", () => {
  const query = (table: string) => {
    const filters: Record<string, unknown> = {};
    const builder: Record<string, unknown> = {
      eq: (column: string, value: unknown) => { filters[column] = value; return builder; },
      order: () => builder,
      gte: () => builder,
      in: () => builder,
      range: () => builder,
      maybeSingle: () => Promise.resolve({ data: table === "app_settings" && typeof filters.key === "string" && filters.key in cloud.settings ? { value: cloud.settings[filters.key as string] } : null, error: null }),
      then: (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) => (cloud.failTables.includes(table) ? Promise.reject(new Error(`${table} 断网`)) : Promise.resolve({ data: [], error: null })).then(resolve, reject),
    };
    return builder;
  };
  return {
    supabaseConfigured: true,
    supabase: {
      from: (table: string) => ({
        select: () => query(table),
        upsert: (rows: Record<string, unknown> | Record<string, unknown>[]) => {
          for (const row of Array.isArray(rows) ? rows : [rows]) {
            if (table === "app_settings") { cloud.settings[row.key as string] = JSON.parse(JSON.stringify(row.value)); cloud.settingWrites.push({ key: row.key as string, value: row.value }); }
          }
          return Promise.resolve({ error: null });
        },
        delete: () => ({ eq: () => Promise.resolve({ error: null }) }),
      }),
    },
  };
});

import { db } from "../../data/db";
import { cloudRepository } from "../../data/cloudRepository";
import { putLedgerEntry } from "../../data/ledgerRepository";
import { uploadLocalDataToCloud } from "../cloudUpload";
import { downloadCloudDataToLocal } from "../cloudDownload";
import { LEDGER_ENTRIES_KEY, ledgerEntriesValue, mergeLedgerEntries, normalizeLedgerEntries } from "../ledgerRows";
import type { LedgerEntry } from "../../utils/ledger";

const FAMILY = "fam-test";

const expense = (id: string, updatedAt: string, extra: Partial<LedgerEntry> = {}): LedgerEntry => ({
  id, date: "2026-11-30", type: "expense", amountCents: 500, content: "买文具", category: "文具", createdBy: "child",
  createdAt: "2026-11-30T02:00:00.000Z", updatedAt, ...extra,
});
const cloudEntries = () => normalizeLedgerEntries(cloud.settings[LEDGER_ENTRIES_KEY]);
const ledgerWrites = () => cloud.settingWrites.filter((write) => write.key === LEDGER_ENTRIES_KEY);

beforeEach(async () => {
  cloud.settings = {};
  cloud.settingWrites = [];
  cloud.failTables = [];
  await Promise.all([db.ledgerEntries.clear(), db.tasks.clear()]);
  cloudRepository.setFamilyId(FAMILY);
});

describe("日常写入与拉取", () => {
  it("写一条：本地先写，再合并进云端那一份（云端原有的保留）", async () => {
    cloud.settings[LEDGER_ENTRIES_KEY] = ledgerEntriesValue([expense("ipad", "2026-11-30T01:00:00.000Z")]);
    const entry = expense("w1", "2026-11-30T02:00:00.000Z", { type: "allowance", content: "兑现 64 分", category: undefined, createdBy: "parent", amountCents: 6400 });
    expect(await putLedgerEntry(entry)).toBe(true);
    expect(await db.ledgerEntries.get("w1")).toEqual(entry);
    expect(cloudEntries().map((e) => e.id)).toEqual(["ipad", "w1"]);
    expect(await db.ledgerEntries.get("ipad")).toBeTruthy();
  });

  it("拉取逐条合并：云端新的覆盖、本地新的不回滚、云端软删传到本地；本地独有的写回云端", async () => {
    await db.ledgerEntries.bulkPut([
      expense("older-local", "2026-11-30T02:00:00.000Z"),
      expense("newer-local", "2026-11-30T05:00:00.000Z", { amountCents: 700 }),
      expense("deleted-remotely", "2026-11-30T02:00:00.000Z"),
      expense("local-only", "2026-11-30T02:00:00.000Z"),
    ]);
    cloud.settings[LEDGER_ENTRIES_KEY] = ledgerEntriesValue([
      expense("older-local", "2026-11-30T04:00:00.000Z", { amountCents: 900 }),
      expense("newer-local", "2026-11-30T03:00:00.000Z", { amountCents: 100 }),
      expense("deleted-remotely", "2026-11-30T04:00:00.000Z", { deletedAt: "2026-11-30T04:00:00.000Z" }),
      expense("remote-only", "2026-11-30T04:00:00.000Z"),
    ]);
    await cloudRepository.refreshFromCloud();
    expect((await db.ledgerEntries.get("older-local"))?.amountCents).toBe(900);
    expect((await db.ledgerEntries.get("newer-local"))?.amountCents).toBe(700);
    expect((await db.ledgerEntries.get("deleted-remotely"))?.deletedAt).toBe("2026-11-30T04:00:00.000Z");
    expect(await db.ledgerEntries.get("remote-only")).toBeTruthy();
    const after = cloudEntries();
    expect(after.map((e) => e.id)).toEqual(["deleted-remotely", "local-only", "newer-local", "older-local", "remote-only"]);
    expect(after.find((e) => e.id === "newer-local")?.amountCents).toBe(700);
  });

  it("拉任务出错也照样同步记账（记账不排在最后、不被前面的步骤挡住）", async () => {
    await db.ledgerEntries.put(expense("mac-redeem", "2026-11-30T02:00:00.000Z", { type: "allowance", content: "兑现 64 分", category: undefined, createdBy: "parent", amountCents: 6400 }));
    cloud.failTables = ["tasks"];
    await expect(cloudRepository.refreshFromCloud()).rejects.toThrow("tasks 断网");
    expect(cloudEntries().map((e) => e.id)).toEqual(["mac-redeem"]);
  });

  it("两边一样时不重复上传（不会和 Realtime 来回触发）", async () => {
    const list = [expense("a", "2026-11-30T02:00:00.000Z")];
    await db.ledgerEntries.bulkPut(list);
    cloud.settings[LEDGER_ENTRIES_KEY] = ledgerEntriesValue(list);
    await cloudRepository.refreshFromCloud();
    expect(ledgerWrites()).toEqual([]);
  });
});

describe("维护面板上传 / 下载也带记账记录", () => {
  it("上传本地数据到云端：记账记录合并进 app_settings", async () => {
    await db.ledgerEntries.put(expense("up1", "2026-11-30T02:00:00.000Z"));
    const result = await uploadLocalDataToCloud(FAMILY);
    expect(result.ledgerEntries).toBe(1);
    expect(cloudEntries().map((e) => e.id)).toEqual(["up1"]);
  });

  it("从云端下载：记账记录写进本地", async () => {
    const entry = expense("d1", "2026-11-30T02:00:00.000Z", { deletedAt: "2026-11-30T03:00:00.000Z" });
    cloud.settings[LEDGER_ENTRIES_KEY] = ledgerEntriesValue([entry]);
    const result = await downloadCloudDataToLocal(FAMILY);
    expect(result.ledgerEntries).toBe(1);
    expect(await db.ledgerEntries.get("d1")).toEqual(entry);
  });
});

describe("记账存 app_settings：逐条合并（2026-11-30）", () => {
  const entry = (id: string, updatedAt: string, extra: Partial<LedgerEntry> = {}): LedgerEntry => ({
    id, date: "2026-11-29", type: "expense", amountCents: 500, content: "买文具", category: "文具", createdBy: "child", createdAt: "2026-11-29T10:00:00Z", updatedAt, ...extra,
  });

  it("两台设备各自新加的都保留；同一条取较新的", () => {
    const mac = [entry("a", "2026-11-29T10:00:00Z"), entry("redeem", "2026-11-29T12:00:00Z", { type: "allowance", amountCents: 6400, createdBy: "parent", content: "兑现 64 分", category: undefined })];
    const ipad = [entry("a", "2026-11-29T11:00:00Z", { amountCents: 600 }), entry("b", "2026-11-29T11:30:00Z")];
    const merged = mergeLedgerEntries(mac, ipad);
    expect(merged.map((e) => e.id)).toEqual(["a", "b", "redeem"]);
    expect(merged.find((e) => e.id === "a")!.amountCents).toBe(600);
  });

  it("软删（较新的 deletedAt）会合并过去，不会被旧的未删版本复活", () => {
    const deleted = entry("a", "2026-11-29T12:00:00Z", { deletedAt: "2026-11-29T12:00:00Z" });
    expect(mergeLedgerEntries([entry("a", "2026-11-29T10:00:00Z")], [deleted])[0].deletedAt).toBe("2026-11-29T12:00:00Z");
    expect(mergeLedgerEntries([deleted], [entry("a", "2026-11-29T10:00:00Z")])[0].deletedAt).toBe("2026-11-29T12:00:00Z");
  });

  it("写进去再读出来一模一样；格式不对的条目丢掉，空值、旧格式读成空列表", () => {
    const list = [entry("a", "2026-11-29T10:00:00Z"), entry("o", "2026-11-29T10:00:00Z", { type: "opening", account: "savings", content: undefined, category: undefined, createdBy: "parent" })];
    expect(normalizeLedgerEntries(JSON.parse(JSON.stringify(ledgerEntriesValue(list))))).toEqual(list);
    expect(normalizeLedgerEntries({ version: 1, entries: [{ id: "x", type: "坏的", date: "2026-11-29", amountCents: 1, updatedAt: "t" }, null, ...ledgerEntriesValue(list).entries] })).toEqual(list);
    expect(normalizeLedgerEntries(null)).toEqual([]);
    expect(normalizeLedgerEntries([1, 2])).toEqual([]);
  });

  it("同时写被盖掉的那条：先写的设备下次同步时本地还有，合并后补回", () => {
    const cloudAfterIpadWrote = [entry("b", "2026-11-29T11:30:00Z")]; // iPad 后写，盖掉了 Mac 刚传的 redeem
    const macLocal = [entry("redeem", "2026-11-29T11:29:00Z", { type: "allowance", amountCents: 6400, createdBy: "parent", category: undefined })];
    expect(mergeLedgerEntries(cloudAfterIpadWrote, macLocal).map((e) => e.id)).toEqual(["b", "redeem"]);
  });
});
