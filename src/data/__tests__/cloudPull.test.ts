/**
 * 云端拉取：分页读完 + 增量拉取（2026-12-12）。
 * 起因：iPad 登录后一直看不到 Mac 勾掉的语文作业小项——Supabase 一次查询最多回 1000 行、超出的悄悄截掉，
 * 原来整表一次 select，表超过 1000 行后新改的行拉不到；整表拉也慢，手机 / iPad 打开要等几秒才变成最新。
 * Supabase 用内存表 mock：照实执行 eq / gte / in / order / range，并且一次最多回 maxRows 行（默认 1000）。
 */
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, any>;
const cloud = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  maxRows: 1000,
  requests: [] as { table: string; columns: string; gte?: string; inCount?: number; returned: number }[],
  failTable: "" as string,
}));

vi.mock("../../lib/supabase", () => {
  const query = (table: string, columns: string, options?: { count?: string }) => {
    const filters: ((row: Row) => boolean)[] = [];
    let range: [number, number] | null = null;
    let gte: string | undefined;
    let inCount: number | undefined;
    const run = () => {
      if (cloud.failTable === table) return { data: null, error: { message: `${table} 读取失败` }, count: null };
      const rows = (cloud.tables[table] ?? []).filter((row) => filters.every((f) => f(row))).sort((a, b) => String(a.id).localeCompare(String(b.id)));
      const [from, to] = range ?? [0, rows.length - 1];
      const page = rows.slice(from, Math.min(to + 1, from + cloud.maxRows));
      cloud.requests.push({ table, columns, gte, inCount, returned: page.length });
      return { data: page.map((row) => ({ ...row })), error: null, count: options?.count === "exact" ? rows.length : null };
    };
    const builder: Record<string, unknown> = {
      eq: (column: string, value: unknown) => { filters.push((row) => row[column] === value); return builder; },
      gte: (column: string, value: string) => { gte = value; filters.push((row) => Date.parse(row[column]) >= Date.parse(value)); return builder; },
      in: (column: string, values: unknown[]) => { inCount = values.length; filters.push((row) => values.includes(row[column])); return builder; },
      order: () => builder,
      range: (from: number, to: number) => { range = [from, to]; return builder; },
      maybeSingle: () => Promise.resolve({ data: null, error: null }),
      then: (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) => Promise.resolve(run()).then(resolve, reject),
    };
    return builder;
  };
  return {
    supabaseConfigured: true,
    supabase: { from: (table: string) => ({ select: (columns: string, options?: { count?: string }) => query(table, columns, options) }) },
  };
});

import { supabase } from "../../lib/supabase";
import { db } from "../db";
import { cloudRepository, latestUpdatedAt } from "../cloudRepository";
import { fetchAllPages } from "../../lib/cloudPaging";
import { previewLocalOccurrenceCleanup } from "../../lib/cloudCleanup";

// 每个用例都要往 fake-indexeddb 写一千多行，比一般用例慢
vi.setConfig({ testTimeout: 30_000 });

const FAMILY = "fam-test";
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const pad = (n: number) => String(n).padStart(5, "0");

const taskRow = (id: string, updatedAt: string, extra: Row = {}): Row => ({
  id, family_id: FAMILY, title: id, main_category: "school", sub_category: "chinese", time_type: "singleDate", date: "2026-12-12",
  status: "todo", rollover_mode: "keepOverdue", allow_rollover: false, calendar_visibility: "show", child_visible: true, sort_order: 0,
  important: false, created_at: "2026-09-01T00:00:00.000Z", updated_at: updatedAt, ...extra,
});
const itemRow = (id: string, taskId: string, sortOrder: number, done: boolean, updatedAt: string): Row => ({
  id, family_id: FAMILY, task_id: taskId, title: id, done, completed_date: done ? "2026-12-12" : null, sort_order: sortOrder, updated_at: updatedAt,
});
const occRow = (taskId: string, date: string, status: string, updatedAt: string): Row => ({
  id: `${taskId}:${date}`, family_id: FAMILY, task_id: taskId, occurrence_date: date, status, created_at: updatedAt, updated_at: updatedAt,
});

/** 1200 个老任务（各带 1 个小项）+ 1200 条单日记录，外加一项"语文家庭作业"（两个小项），id 排在最后 */
function seedBigFamily() {
  const old = ago(60 * 24 * 30);
  cloud.tables.tasks = Array.from({ length: 1200 }, (_, i) => taskRow(`t-${pad(i)}`, old));
  cloud.tables.task_checklist_items = Array.from({ length: 1200 }, (_, i) => itemRow(`i-${pad(i)}`, `t-${pad(i)}`, 0, false, old));
  cloud.tables.task_occurrence_statuses = Array.from({ length: 1200 }, (_, i) => occRow(`r-${pad(i)}`, "2026-11-01", "done", old));
  cloud.tables.tasks.push(taskRow("zz-chinese", ago(120)));
  cloud.tables.task_checklist_items.push(itemRow("zz-a", "zz-chinese", 0, false, ago(120)), itemRow("zz-b", "zz-chinese", 1, false, ago(120)));
}

/** Mac 勾掉"语文家庭作业"的第一项：云端任务行和小项行的 updated_at 都是服务器时间 */
function macTicksFirstItem(at = ago(1)) {
  cloud.tables.tasks = cloud.tables.tasks.map((row) => (row.id === "zz-chinese" ? { ...row, updated_at: at } : row));
  cloud.tables.task_checklist_items = cloud.tables.task_checklist_items.map((row) => (row.id === "zz-a" ? { ...row, done: true, completed_date: "2026-12-12", updated_at: at } : row));
}

const doneItems = async (taskId: string) => (await db.tasks.get(taskId))?.checklistItems?.filter((item) => item.done).map((item) => item.id);
const storage = new Map<string, string>();

beforeEach(async () => {
  cloud.tables = { plan_periods: [], courses: [] };
  cloud.maxRows = 1000;
  cloud.requests = [];
  cloud.failTable = "";
  storage.clear();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
  });
  await Promise.all([db.tasks.clear(), db.taskOccurrenceStatuses.clear()]);
  cloudRepository.setFamilyId(FAMILY);
});

describe("分页读完（一次最多 1000 行）", () => {
  it("1. fetchAllPages：2500 行分三页读完；服务器上限比 1000 小时靠 count 继续读，不提前收手", async () => {
    cloud.tables.tasks = Array.from({ length: 2500 }, (_, i) => taskRow(`t-${pad(i)}`, ago(5)));
    const page = (from: number, to: number) => supabase!.from("tasks").select("*", { count: "exact" }).eq("family_id", FAMILY).order("id").range(from, to) as any;
    expect((await fetchAllPages<Row>(page)).data).toHaveLength(2500);
    cloud.maxRows = 300;
    const all = await fetchAllPages<Row>(page);
    expect(all.data).toHaveLength(2500);
    expect(new Set(all.data.map((row) => row.id)).size).toBe(2500);
  });

  it("2. 复现：表超过 1000 行、Mac 勾的作业排在最后——iPad 第一次拉（全量）就能拿到", async () => {
    seedBigFamily();
    macTicksFirstItem();
    await cloudRepository.refreshTasksFromCloud();
    expect(await db.tasks.count()).toBe(1201);
    expect(await db.taskOccurrenceStatuses.count()).toBe(1200);
    expect(await doneItems("zz-chinese")).toEqual(["zz-a"]);
    expect((await db.tasks.get("zz-chinese"))!.checklistItems!.map((item) => item.id)).toEqual(["zz-a", "zz-b"]);
  });

  it("3. 维护面板「清理本地多余单日记录」：云端超过 1000 行时不把读不到的那部分当成多余的", async () => {
    seedBigFamily();
    await cloudRepository.refreshTasksFromCloud();
    const preview = await previewLocalOccurrenceCleanup(FAMILY);
    expect(preview.cloudTotal).toBe(1200);
    expect(preview.deletableIds).toEqual([]);
  });
});

describe("增量拉取：只拉变动", () => {
  it("4. 拉过一次后再拉只要变动的行：Mac 勾的小项过来了，请求里没有整表", async () => {
    seedBigFamily();
    await cloudRepository.refreshTasksFromCloud();
    expect(await doneItems("zz-chinese")).toEqual([]);
    macTicksFirstItem();
    cloud.requests = [];
    await cloudRepository.refreshTasksFromCloud();
    expect(await doneItems("zz-chinese")).toEqual(["zz-a"]);
    const bigTables = cloud.requests.filter((request) => ["tasks", "task_checklist_items", "task_occurrence_statuses"].includes(request.table));
    expect(bigTables.every((request) => request.gte || request.inCount)).toBe(true);
    expect(Math.max(...bigTables.map((request) => request.returned))).toBeLessThan(10);
  });

  it("5. 只有小项变了（任务行没动）：也会把这个任务和它的全部小项拉下来", async () => {
    seedBigFamily();
    await cloudRepository.refreshTasksFromCloud();
    cloud.tables.task_checklist_items = cloud.tables.task_checklist_items.map((row) => (row.id === "zz-b" ? { ...row, done: true, updated_at: ago(1) } : row));
    await cloudRepository.refreshTasksFromCloud();
    expect(await doneItems("zz-chinese")).toEqual(["zz-b"]);
  });

  it("6. 小项在云端被删掉（物理删除）：任务行一变，本地也去掉那一项", async () => {
    seedBigFamily();
    await cloudRepository.refreshTasksFromCloud();
    cloud.tables.task_checklist_items = cloud.tables.task_checklist_items.filter((row) => row.id !== "zz-b");
    cloud.tables.tasks = cloud.tables.tasks.map((row) => (row.id === "zz-chinese" ? { ...row, updated_at: ago(1) } : row));
    await cloudRepository.refreshTasksFromCloud();
    expect((await db.tasks.get("zz-chinese"))!.checklistItems!.map((item) => item.id)).toEqual(["zz-a"]);
  });

  it("7. 单日状态（重复任务的勾）也走增量", async () => {
    seedBigFamily();
    await cloudRepository.refreshTasksFromCloud();
    cloud.tables.task_occurrence_statuses.push(occRow("zz-chinese", "2026-12-12", "done", ago(1)));
    await cloudRepository.refreshTasksFromCloud();
    expect((await db.taskOccurrenceStatuses.get("zz-chinese:2026-12-12"))?.status).toBe("done");
  });

  it("8. 往前多拉 10 分钟：比记号早几分钟提交的改动不会漏", async () => {
    seedBigFamily();
    cloud.tables.tasks.push(taskRow("zz-newest", ago(1)));
    await cloudRepository.refreshTasksFromCloud(); // 记号 ≈ 1 分钟前
    // 另一台设备的改动带着 4 分钟前的时间戳才提交上来（比记号早）
    cloud.tables.tasks = cloud.tables.tasks.map((row) => (row.id === "zz-chinese" ? { ...row, title: "语文家庭作业（改）", updated_at: ago(4) } : row));
    await cloudRepository.refreshTasksFromCloud();
    expect((await db.tasks.get("zz-chinese"))!.title).toBe("语文家庭作业（改）");
  });

  it("9. 有一张表没拉成：记号不动，下次照旧补拉", async () => {
    seedBigFamily();
    await cloudRepository.refreshTasksFromCloud();
    const before = storage.get(`cloud_pull_cursor_v1:${FAMILY}`);
    macTicksFirstItem(ago(0.5));
    cloud.failTable = "task_occurrence_statuses";
    await cloudRepository.refreshTasksFromCloud();
    expect(storage.get(`cloud_pull_cursor_v1:${FAMILY}`)).toBe(before);
    cloud.failTable = "";
    await cloudRepository.refreshTasksFromCloud();
    expect(await doneItems("zz-chinese")).toEqual(["zz-a"]);
  });

  it("10. 记号不跑到未来（别的设备时钟快）；6 小时后该全量兜底", async () => {
    const now = Date.parse("2026-12-12T10:00:00.000Z");
    expect(latestUpdatedAt([{ updated_at: "2026-12-12T11:00:00.000Z" }, { updated_at: "2026-12-12T09:00:00.000+00:00" }], null, now)).toBe("2026-12-12T10:00:00.000Z");
    expect(latestUpdatedAt([], "2026-12-12T08:00:00.000Z", now)).toBe("2026-12-12T08:00:00.000Z");
    expect(latestUpdatedAt([], null, now)).toBeNull();

    expect(cloudRepository.isFullPullDue()).toBe(true); // 本机还没拉过
    seedBigFamily();
    await cloudRepository.refreshTasksFromCloud();
    expect(cloudRepository.isFullPullDue()).toBe(false);
    expect(cloudRepository.isFullPullDue(Date.now() + 6 * 60 * 60 * 1000 + 1000)).toBe(true);
    cloud.requests = [];
    await cloudRepository.refreshTasksFromCloud({ full: true });
    expect(cloud.requests.some((request) => request.table === "tasks" && !request.gte && !request.inCount && request.returned === 1000)).toBe(true);
  });
});
