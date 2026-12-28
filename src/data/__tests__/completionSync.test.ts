/**
 * 勾选链路回归测试（2026-11 界面审查第 2 批）：
 * 1. 本地写完立刻回调（界面即时刷新），不等云端上传；
 * 2. 同一任务的云端上传排队串行，最后推上去的是本地最新状态；
 * 3. 拉取合并时跳过"正在上传 / 拉取期间上传过"的记录，刚勾的小项不被旧的云端数据弹回去。
 * Supabase 全程 mock，上传和拉取都可以用闸门卡住，用来摆出竞态的先后顺序。
 */
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
const ctl = vi.hoisted(() => ({
  log: [] as string[],
  upserts: [] as { table: string; rows: Record<string, unknown>[] }[],
  updates: [] as { table: string; values: Record<string, unknown>; ids: unknown[] }[],
  upsertGates: {} as Record<string, Promise<void> | undefined>,
  fetchGate: undefined as Promise<void> | undefined,
  cloud: {} as Record<string, Record<string, unknown>[]>,
}));

/**
 * 内存里的云端：upsert / update / delete 真的改 ctl.cloud，select 按 eq / in 过滤。
 * 写入（upsert、update）记日志 `表:start` / `表:end`，可用 upsertGates[表] 卡住。
 * fetchGate 只卡同步拉取（带 count 的分页查询），勾选上传途中读云端小项不受影响。
 */
vi.mock("../../lib/supabase", () => {
  type Filter = (row: Record<string, unknown>) => boolean;
  const chain = (run: (filters: Filter[]) => Promise<unknown>) => {
    const filters: Filter[] = [];
    const builder: Record<string, unknown> = {
      eq: (column: string, value: unknown) => { filters.push((row) => row[column] === value); return builder; },
      in: (column: string, values: unknown[]) => { filters.push((row) => values.includes(row[column])); return builder; },
      gte: () => builder, order: () => builder, range: () => builder, limit: () => builder, select: () => builder,
      maybeSingle: () => Promise.resolve({ data: null, error: null }),
      then: (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) => run(filters).then(resolve, reject),
    };
    return builder;
  };
  const rowsOf = (table: string) => (ctl.cloud[table] ??= []);
  const write = async (table: string, apply: () => unknown) => {
    ctl.log.push(`${table}:start`);
    if (ctl.upsertGates[table]) await ctl.upsertGates[table];
    const result = apply();
    ctl.log.push(`${table}:end`);
    return result;
  };
  return {
    supabaseConfigured: true,
    supabase: {
      from: (table: string) => ({
        upsert: async (input: Record<string, unknown> | Record<string, unknown>[]) => {
          if (table === "activity_logs") return { error: null }; // 操作日志另走一路上传，与勾选链路无关，不计入
          const rows = Array.isArray(input) ? input : [input];
          return write(table, () => {
            ctl.upserts.push({ table, rows });
            for (const row of rows) {
              const list = rowsOf(table);
              const index = list.findIndex((existing) => existing.id === row.id);
              if (index >= 0) list[index] = { ...list[index], ...row }; else list.push({ ...row });
            }
            return { error: null };
          });
        },
        update: (values: Record<string, unknown>) => chain((filters) => write(table, () => {
          const hit = rowsOf(table).filter((row) => filters.every((f) => f(row)));
          for (const row of hit) Object.assign(row, values, { updated_at: "2099-06-01T00:00:00.000Z" });
          ctl.updates.push({ table, values, ids: hit.map((row) => row.id) });
          return { data: hit.map((row) => ({ id: row.id })), error: null };
        })),
        delete: () => chain(async (filters) => {
          ctl.cloud[table] = rowsOf(table).filter((row) => !filters.every((f) => f(row)));
          return { error: null };
        }),
        select: (_columns: string, options?: { count?: string }) => chain(async (filters) => {
          const data = rowsOf(table).filter((row) => filters.every((f) => f(row))).map((row) => ({ ...row })); // 先定格"此刻的云端"
          if (options?.count && ctl.fetchGate) await ctl.fetchGate;                                            // 再过闸门：模拟请求已发出、响应晚到
          return { data, error: null, count: options?.count ? data.length : null };
        }),
      }),
    },
  };
});

import { db } from "../db";
import { taskRepository } from "../taskRepository";
import { checklistItemRows, cloudRepository, taskToRow } from "../cloudRepository";
import type { Task, TaskDraft } from "../../types/task";

const FAMILY = "fam-test";
const DATE = "2026-11-13";
const FUTURE = "2099-01-01T00:00:00.000Z"; // 模拟云端触发器写的服务器时间：比本地任何时间都新，LWW 会放行

const baseDraft = (overrides: Partial<TaskDraft> = {}): TaskDraft => ({
  title: "语文家庭作业", mainCategory: "school", subCategory: "chinese", timeType: "singleDate", date: DATE,
  status: "todo", rolloverMode: "keepOverdue", allowRollover: false, childVisible: true,
  checklistItems: [
    { id: "i1", title: "抄写", done: false, sortOrder: 0 },
    { id: "i2", title: "背诵", done: false, sortOrder: 1 },
    { id: "i3", title: "预习", done: false, sortOrder: 2 },
  ],
  ...overrides,
} as TaskDraft);

const gate = () => { let open!: () => void; const promise = new Promise<void>((resolve) => { open = resolve; }); return { promise, open }; };
const doneIds = async (taskId: string) => (await db.tasks.get(taskId))!.checklistItems!.filter((item) => item.done).map((item) => item.id);
/** 把一份任务快照摆成"云端现状"：任务行的 updated_at 是服务器时间 */
const putCloudTask = (task: Task, updatedAt = FUTURE) => {
  ctl.cloud["tasks"] = [{ ...taskToRow(task, FAMILY), updated_at: updatedAt } as Row];
  ctl.cloud["task_checklist_items"] = checklistItemRows(task, FAMILY) as Row[];
};

beforeEach(async () => {
  ctl.log = []; ctl.upserts = []; ctl.updates = []; ctl.upsertGates = {}; ctl.fetchGate = undefined; ctl.cloud = {};
  await Promise.all([db.tasks.clear(), db.taskOccurrenceStatuses.clear(), db.activityLogs.clear()]);
  cloudRepository.setFamilyId(FAMILY);
});

it("从这一次起改时间：保留另一台设备刚写的单日备注和小项", async () => {
  const { task } = await taskRepository.create(baseDraft({
    mainCategory: "extraHomework", subCategory: "math", extraContentType: "class", title: "奥数课",
    timeType: "recurring", schedulePattern: "specificDates", specificDates: ["2026-11-06", DATE, "2026-11-20"],
    startTime: "10:00", endTime: "11:30",
  }));
  putCloudTask({ ...task, dayNotes: { [DATE]: "课堂笔记" }, checklistItems: [{ id: "new", title: "带书", done: true, sortOrder: 0 }] });
  const { synced } = await cloudRepository.changeSeriesTimeFrom(task.id, DATE, { date: DATE, startTime: "09:30", endTime: "11:00" });
  expect(synced).toBe(true);
  expect(ctl.cloud.tasks[0]).toMatchObject({
    start_time: "09:30", end_time: "11:00",
    metadata: { dayNotes: { [DATE]: "课堂笔记" }, timeHistory: [{ before: DATE, startTime: "10:00", endTime: "11:30" }] },
  });
  expect(ctl.cloud.task_checklist_items).toMatchObject([{ title: "带书", done: true }]);
  expect(ctl.upserts).toEqual([]);
});

describe("本地写完立刻回调，不等云端", () => {
  it("1. 勾小项：回调触发时本地已落库，而云端上传还卡着、方法尚未返回", async () => {
    const { task } = await taskRepository.create(baseDraft());
    putCloudTask(task, "2026-11-01T00:00:00.000Z");
    const hold = gate();
    ctl.upsertGates["task_checklist_items"] = hold.promise;
    const onLocalWrite = vi.fn();
    let returned = false;
    const pending = cloudRepository.toggleChecklistItem(task.id, "i1", undefined, { done: true }, onLocalWrite).then((result) => { returned = true; return result; });

    await vi.waitFor(() => expect(onLocalWrite).toHaveBeenCalledTimes(1));
    expect(await doneIds(task.id)).toEqual(["i1"]);
    await vi.waitFor(() => expect(ctl.log).toContain("task_checklist_items:start"));
    expect(returned).toBe(false);

    hold.open();
    expect((await pending).synced).toBe(true);
    expect(onLocalWrite).toHaveBeenCalledTimes(1);
  });

  it("2. 整体勾完成：同样先回调再上传", async () => {
    const { task } = await taskRepository.create(baseDraft({ checklistItems: undefined }));
    putCloudTask(task, "2026-11-01T00:00:00.000Z");
    const hold = gate();
    ctl.upsertGates["tasks"] = hold.promise;
    const onLocalWrite = vi.fn();
    const pending = cloudRepository.setDisplayStatus({ ...task }, "done", DATE, onLocalWrite);

    await vi.waitFor(() => expect(onLocalWrite).toHaveBeenCalledTimes(1));
    expect((await db.tasks.get(task.id))!.status).toBe("done");
    expect(ctl.cloud["tasks"][0].status).toBe("todo");

    hold.open();
    expect((await pending).synced).toBe(true);
    expect(ctl.cloud["tasks"][0].status).toBe("done");
  });

  it("3. 本地模式（未登录）与 taskRepository 直接调用：回调各触发一次，不产生上传", async () => {
    const { task } = await taskRepository.create(baseDraft());
    cloudRepository.setFamilyId("");
    const viaCloudWrapper = vi.fn();
    expect((await cloudRepository.toggleChecklistItem(task.id, "i1", undefined, { done: true }, viaCloudWrapper)).synced).toBe(true);
    expect(viaCloudWrapper).toHaveBeenCalledTimes(1);

    const direct = vi.fn();
    await taskRepository.toggleChecklistItem(task.id, "i2", undefined, { done: true }, direct);
    await taskRepository.setDisplayStatus({ ...(await db.tasks.get(task.id))! }, "done", DATE, direct);
    expect(direct).toHaveBeenCalledTimes(2);
    expect(ctl.upserts).toEqual([]);
  });
});

describe("本地并发勾选不丢勾（小项数组在事务内读取）", () => {
  it("3b. 同一任务的三个小项同时勾选：三个勾都保留，全部勾完后任务自动完成", async () => {
    const { task } = await taskRepository.create(baseDraft());
    await Promise.all(["i1", "i2", "i3"].map((id) => taskRepository.toggleChecklistItem(task.id, id, undefined, { done: true })));
    expect(await doneIds(task.id)).toEqual(["i1", "i2", "i3"]);
    expect((await db.tasks.get(task.id))!.status).toBe("done");
  });

  it("3c. 重复类任务同样不丢勾，当天的单日状态随之记为完成", async () => {
    const { task } = await taskRepository.create(baseDraft({ timeType: "recurring", schedulePattern: "dailyRecurring", date: undefined, recurrence: { frequency: "daily", startDate: "2026-11-01" } }));
    await Promise.all(["i1", "i2", "i3"].map((id) => taskRepository.toggleChecklistItem(task.id, id, DATE, { done: true })));
    expect(await doneIds(task.id)).toEqual(["i1", "i2", "i3"]);
    expect((await db.taskOccurrenceStatuses.get(`${task.id}:${DATE}`))!.status).toBe("done");
    expect((await db.tasks.get(task.id))!.status).toBe("todo"); // R1：本体状态不动
  });
});

describe("同一任务的云端上传排队串行", () => {
  it("4. 连点两个小项：第二次上传等第一次整组请求结束才开始；第一次读回云端小项时不把还没传的第二勾弹掉", async () => {
    const { task } = await taskRepository.create(baseDraft());
    putCloudTask(task, "2026-11-01T00:00:00.000Z");
    const hold = gate();
    ctl.upsertGates["tasks"] = hold.promise; // 第一次：小项已传、云端小项已读回合并，卡在任务行

    const first = cloudRepository.toggleChecklistItem(task.id, "i1", undefined, { done: true });
    const second = cloudRepository.toggleChecklistItem(task.id, "i2", undefined, { done: true });
    await vi.waitFor(() => expect(ctl.log).toContain("tasks:start"));
    // 第一次读回的云端小项里 i2 还没勾，但 i2 还在排队，本地保持已勾
    expect(await doneIds(task.id)).toEqual(["i1", "i2"]);
    // 第一次上传卡着时，第二次一个请求都不该发出去
    expect(ctl.log.filter((entry) => entry === "task_checklist_items:start")).toHaveLength(1);

    hold.open();
    await Promise.all([first, second]);
    // 两组请求首尾相接，没有交错；每次只改一项小项 + 任务行的完成状态
    expect(ctl.log).toEqual([
      "task_checklist_items:start", "task_checklist_items:end", "tasks:start", "tasks:end",
      "task_checklist_items:start", "task_checklist_items:end", "tasks:start", "tasks:end",
    ]);
    expect(ctl.updates.filter((entry) => entry.table === "task_checklist_items").map((entry) => entry.ids)).toEqual([["i1"], ["i2"]]);
    expect(ctl.upserts).toEqual([]);
    expect(ctl.cloud["task_checklist_items"].filter((row) => row.done).map((row) => row.id)).toEqual(["i1", "i2"]);
    expect(await doneIds(task.id)).toEqual(["i1", "i2"]);
  });
});

describe("拉取不把正在上传的记录弹回去", () => {
  it("5. 上传途中来了一次拉取，读到「新任务行 + 旧小项行」：本地刚勾的小项保持已勾；上传结束后，别的设备的新改动照常合并", async () => {
    const { task } = await taskRepository.create(baseDraft());
    putCloudTask(task); // 云端小项全是未勾，任务行时间戳却比本地新
    const hold = gate();
    ctl.upsertGates["task_checklist_items"] = hold.promise; // 任务行已上传，小项行卡在路上

    const pending = cloudRepository.toggleChecklistItem(task.id, "i1", undefined, { done: true });
    await vi.waitFor(() => expect(ctl.log).toContain("task_checklist_items:start"));
    await cloudRepository.refreshFromCloud();
    expect(await doneIds(task.id)).toEqual(["i1"]);

    hold.open();
    await pending;
    // 保护已释放：另一台设备把 i3 也勾了（云端更新），下一次拉取正常合并
    const local = (await db.tasks.get(task.id))!;
    putCloudTask({ ...local, checklistItems: local.checklistItems!.map((item) => (item.id === "i3" ? { ...item, done: true, completedDate: DATE } : item)) });
    await cloudRepository.refreshFromCloud();
    expect(await doneIds(task.id)).toEqual(["i1", "i3"]);
  });

  it("6. 拉取先发出、响应晚到，期间一次勾选已经整个上传完：晚到的旧数据不覆盖本地", async () => {
    const { task } = await taskRepository.create(baseDraft());
    putCloudTask(task);
    const hold = gate();
    ctl.fetchGate = hold.promise;
    const pull = cloudRepository.refreshFromCloud(); // 请求发出时云端还是旧状态

    await cloudRepository.toggleChecklistItem(task.id, "i2", undefined, { done: true }); // 整个上传已结束
    hold.open();
    await pull;
    expect(await doneIds(task.id)).toEqual(["i2"]);
  });

  it("7. 重复类任务：单日状态上传途中的拉取读到旧的「未完成」，本地当天保持已完成", async () => {
    const { task } = await taskRepository.create(baseDraft({
      title: "钢琴练习", mainCategory: "interestClass", subCategory: "pianoPractice", checklistItems: undefined,
      timeType: "recurring", schedulePattern: "dailyRecurring", date: undefined, recurrence: { frequency: "daily", startDate: "2026-11-01" },
    }));
    const occurrenceId = `${task.id}:${DATE}`;
    ctl.cloud["task_occurrence_statuses"] = [{ id: occurrenceId, task_id: task.id, occurrence_date: DATE, status: "todo", created_at: FUTURE, updated_at: FUTURE }];
    const hold = gate();
    ctl.upsertGates["task_occurrence_statuses"] = hold.promise;

    const pending = cloudRepository.setDisplayStatus({ ...task, occurrenceDate: DATE }, "done");
    await vi.waitFor(() => expect(ctl.log).toContain("task_occurrence_statuses:start"));
    await cloudRepository.refreshFromCloud();
    expect((await db.taskOccurrenceStatuses.get(occurrenceId))!.status).toBe("done");

    hold.open();
    expect((await pending).synced).toBe(true);
  });

  it("8. 对照：没有任何在途上传时，云端较新的记录照常覆盖本地（保护不影响正常同步）", async () => {
    const { task } = await taskRepository.create(baseDraft());
    putCloudTask({ ...task, checklistItems: task.checklistItems!.map((item) => ({ ...item, done: true, completedDate: DATE })) });
    await cloudRepository.refreshFromCloud();
    expect(await doneIds(task.id)).toEqual(["i1", "i2", "i3"]);
  });
});

describe("本机数据旧的时候勾选，不盖掉别的设备的改动（2026-12-12）", () => {
  const OLD = "2026-11-01T00:00:00.000Z";
  /** iPad 上还是旧数据：本地 = 刚建好的样子；云端 = Mac 改过之后的样子 */
  async function staleIpad(macChanges: (task: Task) => Task) {
    const { task } = await taskRepository.create(baseDraft());
    putCloudTask(macChanges(task), OLD);
    return task;
  }
  const cloudDone = () => ctl.cloud["task_checklist_items"].filter((row) => row.done).map((row) => row.id);

  it("9. Mac 勾了「抄写」，iPad 没同步就勾「背诵」：云端两项都勾着，iPad 也对上了", async () => {
    const task = await staleIpad((t) => ({ ...t, checklistItems: t.checklistItems!.map((item) => (item.id === "i1" ? { ...item, done: true, completedDate: DATE } : item)) }));
    const { synced } = await cloudRepository.toggleChecklistItem(task.id, "i2", undefined, { done: true });
    expect(synced).toBe(true);
    expect(cloudDone()).toEqual(["i1", "i2"]);
    expect(await doneIds(task.id)).toEqual(["i1", "i2"]);
    expect((await db.tasks.get(task.id))!.status).toBe("todo");
    expect(ctl.cloud["tasks"][0].status).toBe("todo");
  });

  it("10. 两边各勾了最后剩的一项：按云端最新的小项算，任务算完成，云端也记完成", async () => {
    const task = await staleIpad((t) => ({ ...t, checklistItems: t.checklistItems!.map((item) => (item.id !== "i3" ? { ...item, done: true, completedDate: DATE } : item)) }));
    await cloudRepository.toggleChecklistItem(task.id, "i3", undefined, { done: true });
    expect(cloudDone()).toEqual(["i1", "i2", "i3"]);
    expect((await db.tasks.get(task.id))!.status).toBe("done");
    expect(ctl.cloud["tasks"][0].status).toBe("done");
    expect(ctl.cloud["tasks"][0].completed_at).toBeTruthy();
  });

  it("11. Mac 改了标题、删了一项、加了一项：iPad 勾选不改回标题、不把删掉的加回来、不删新加的", async () => {
    const task = await staleIpad((t) => ({
      ...t, title: "语文家庭作业（改）",
      checklistItems: [...t.checklistItems!.filter((item) => item.id !== "i3"), { id: "i4", title: "听写", done: false, sortOrder: 3 }],
    }));
    await cloudRepository.toggleChecklistItem(task.id, "i1", undefined, { done: true });
    expect(ctl.cloud["tasks"][0].title).toBe("语文家庭作业（改）");
    expect(ctl.cloud["task_checklist_items"].map((row) => row.id)).toEqual(["i1", "i2", "i4"]);
    expect(cloudDone()).toEqual(["i1"]);
    expect((await db.tasks.get(task.id))!.checklistItems!.map((item) => item.id)).toEqual(["i1", "i2", "i4"]);
    expect(ctl.upserts).toEqual([]);
  });

  it("12. iPad 勾的那一项 Mac 已经删了：不加回去，本地也去掉", async () => {
    const task = await staleIpad((t) => ({ ...t, checklistItems: t.checklistItems!.filter((item) => item.id !== "i2") }));
    expect((await cloudRepository.toggleChecklistItem(task.id, "i2", undefined, { done: true })).synced).toBe(true);
    expect(ctl.cloud["task_checklist_items"].map((row) => row.id)).toEqual(["i1", "i3"]);
    expect((await db.tasks.get(task.id))!.checklistItems!.map((item) => item.id)).toEqual(["i1", "i3"]);
  });

  it("13. 整体勾完成：只改这次变了的小项和完成状态，Mac 改的标题保留", async () => {
    const task = await staleIpad((t) => ({ ...t, title: "语文家庭作业（改）", checklistItems: t.checklistItems!.map((item) => (item.id === "i1" ? { ...item, done: true, completedDate: DATE } : item)) }));
    await cloudRepository.setDisplayStatus({ ...task }, "done", DATE);
    expect(ctl.cloud["tasks"][0]).toMatchObject({ title: "语文家庭作业（改）", status: "done" });
    expect(cloudDone()).toEqual(["i1", "i2", "i3"]);
    expect(ctl.upserts).toEqual([]);
  });

  it("14. 重复类任务：Mac 勾了今天的「抄写」，iPad 勾其余两项——这一次按云端最新的算完成", async () => {
    const recurring = { timeType: "recurring", schedulePattern: "dailyRecurring", date: undefined, recurrence: { frequency: "daily", startDate: "2026-11-01" } } as Partial<TaskDraft>;
    const { task } = await taskRepository.create(baseDraft(recurring));
    putCloudTask({ ...task, checklistItems: task.checklistItems!.map((item) => (item.id === "i1" ? { ...item, done: true, completedDate: DATE } : item)) }, OLD);
    await cloudRepository.toggleChecklistItem(task.id, "i2", DATE, { done: true });
    expect((await db.taskOccurrenceStatuses.get(`${task.id}:${DATE}`))?.status ?? "todo").toBe("todo");
    await cloudRepository.toggleChecklistItem(task.id, "i3", DATE, { done: true });
    expect(cloudDone()).toEqual(["i1", "i2", "i3"]);
    expect((await db.taskOccurrenceStatuses.get(`${task.id}:${DATE}`))!.status).toBe("done");
    expect(ctl.cloud["task_occurrence_statuses"].find((row) => row.id === `${task.id}:${DATE}`)?.status).toBe("done");
  });

  it("15. 云端还没有这个任务（新建时断网没传上去）：勾选时整份传上去", async () => {
    const { task } = await taskRepository.create(baseDraft());
    await cloudRepository.toggleChecklistItem(task.id, "i1", undefined, { done: true });
    expect(ctl.cloud["tasks"].map((row) => row.id)).toEqual([task.id]);
    expect(cloudDone()).toEqual(["i1"]);
  });
});
