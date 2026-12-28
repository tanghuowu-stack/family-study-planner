/**
 * 重复任务“只改这一次”（TASK_11，2026-12-02）。
 * 场景：英语课每周三 16:00–17:30，偶尔某一次改时间或挪到别的日子，其他周不变。
 * 这一次改到哪天几点存在这一次自己的单日记录上（task_occurrence_statuses，id = 任务id:原定日期），不另建任务。
 */
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../db";
import { taskRepository } from "../taskRepository";
import { lwwMerge } from "../cloudRepository";
import { undoActivityLog } from "../activityUndo";
import { occurrenceToRow, rowToOccurrence } from "../../lib/occurrenceRows";
import { followEndTime, movedAwayLabel, originalLabel } from "../../utils/occurrenceMove";
import type { ActivityLog, Task, TaskDisplay, TaskDraft, TaskOccurrenceStatus } from "../../types/task";

// 2026-11-25、12-02、12-09 是周三；11-26、12-03 是周四；11-30 是周一
const WED = "2026-11-25";
const THU = "2026-11-26";
const NEXT_MON = "2026-11-30";
const NEXT_WED = "2026-12-02";
const FRI = "2026-11-27";

const classDraft = (overrides: Partial<Task> = {}): TaskDraft => ({
  title: "英语课",
  mainCategory: "extraHomework",
  subCategory: "english",
  extraContentType: "class",
  timeType: "recurring",
  schedulePattern: "weeklyRecurring",
  recurrence: { frequency: "weekly", weekdays: [3], startDate: "2026-11-01" },
  startTime: "16:00",
  endTime: "17:30",
  status: "todo",
  rolloverMode: "skipIfMissed",
  allowRollover: false,
  childVisible: true,
  ...overrides,
} as TaskDraft);

const onDay = async (date: string, id: string) => (await taskRepository.getTasksForDate(date)).filter((task) => task.id === id);
const classCount = async (start: string, end: string) => (await taskRepository.getCourseStatistics(start, end)).total;

beforeEach(async () => {
  await Promise.all([db.tasks.clear(), db.taskOccurrenceStatuses.clear(), db.activityLogs.clear()]);
});

describe("旧 bug：挪过日期的那次勾完成后跑回原日期", () => {
  it("挪到周四后在周四勾完成：周四显示已完成，周三不显示，统计算在周四", async () => {
    const { task } = await createClass();
    await taskRepository.setOccurrence(task.id, WED, "postponed", THU);
    const [moved] = await onDay(THU, task.id);
    expect(moved).toBeDefined();
    await taskRepository.setDisplayStatus(moved, "done", THU);

    const thu = await onDay(THU, task.id);
    expect(thu.map((t) => t.status)).toEqual(["done"]);
    expect(await onDay(WED, task.id)).toEqual([]);
    expect(await classCount(THU, THU)).toBe(1);
    expect(await classCount(WED, WED)).toBe(0);
    // 完成记录只有一份，在原定日期那一行上
    expect(await db.taskOccurrenceStatuses.where("taskId").equals(task.id).count()).toBe(1);
  });
});

async function createClass(overrides: Partial<Task> = {}) {
  return taskRepository.create(classDraft(overrides));
}
const row = (taskId: string, date = WED) => db.taskOccurrenceStatuses.get(`${taskId}:${date}`);
// 同一毫秒内的几条操作记录按时间排不稳定，按操作类型取
const logOf = async (action: ActivityLog["actionType"]) => (await db.activityLogs.toArray()).find((log) => log.actionType === action) as ActivityLog;

describe("旧数据：以前“这一次改到别的日子”的记录合并后照样显示", () => {
  it("status=postponed 的旧记录：显示在挪后的那天、用系列时间，原来那天只留一行浅灰字，统计算挪后那天", async () => {
    const { task } = await createClass();
    await db.taskOccurrenceStatuses.put({ id: `${task.id}:${WED}`, taskId: task.id, occurrenceDate: WED, status: "postponed", overrideDate: THU, overrideNote: "老师调课", createdAt: "2026-11-20T00:00:00.000Z", updatedAt: "2026-11-20T00:00:00.000Z" });
    const [moved] = await onDay(THU, task.id);
    expect(moved).toMatchObject({ status: "todo", occurrenceDate: WED, overrideDate: THU, startTime: "16:00", endTime: "17:30", rescheduled: true, overrideNote: "老师调课" });
    expect(await onDay(WED, task.id)).toEqual([]);
    expect((await taskRepository.getMovedAwayForDate(WED)).map((m) => [m.task.id, m.toDate, m.toStartTime])).toEqual([[task.id, THU, "16:00"]]);
    expect(await classCount(WED, WED)).toBe(0);
    expect(await classCount(THU, THU)).toBe(1);
  });

  it("以前挪过又勾了完成的旧记录（status=done、改到的日子还在）：按挪后的日子显示已完成，数据不动", async () => {
    const { task } = await createClass();
    const legacy: TaskOccurrenceStatus = { id: `${task.id}:${WED}`, taskId: task.id, occurrenceDate: WED, status: "done", overrideDate: THU, completedAt: "2026-11-26T04:00:00.000Z", createdAt: "2026-11-20T00:00:00.000Z", updatedAt: "2026-11-26T04:00:00.000Z" };
    await db.taskOccurrenceStatuses.put(legacy);
    expect((await onDay(THU, task.id)).map((t) => t.status)).toEqual(["done"]);
    expect(await onDay(WED, task.id)).toEqual([]);
    expect(await row(task.id)).toEqual(legacy);
  });
});

describe("从这一次起改时间", () => {
  const change = (id: string, date: string, startTime = "09:30") =>
    taskRepository.changeSeriesTimeFrom(id, date, { date, startTime, endTime: followEndTime(startTime, "10:00", "11:30") });

  it("保留过去的时间和完成记录，同一系列从选中的课起生效，月历、冲突和节数一致", async () => {
    const { task } = await createClass({ startTime: "10:00", endTime: "11:30" });
    await taskRepository.setOccurrence(task.id, WED, "done");
    const before = await row(task.id);
    await change(task.id, NEXT_WED);
    expect((await onDay(WED, task.id))[0]).toMatchObject({ startTime: "10:00", time: "10:00", endTime: "11:30", status: "done" });
    for (const date of [NEXT_WED, "2026-12-09", "2028-01-05"]) {
      expect(await onDay(date, task.id)).toMatchObject([{ startTime: "09:30", endTime: "11:00", id: task.id }]);
    }
    expect((await taskRepository.getTasksForDate(WED, { forCalendar: true }))[0].startTime).toBe("10:00");
    expect((await taskRepository.getTasksForDate(NEXT_WED, { forCalendar: true }))[0].startTime).toBe("09:30");
    expect(await taskRepository.findOccurrenceConflicts("other", NEXT_WED, NEXT_WED, "09:30", "09:45")).toHaveLength(1);
    expect(await classCount(WED, NEXT_WED)).toBe(2);
    expect(await db.tasks.count()).toBe(1);
    expect(await db.taskOccurrenceStatuses.toArray()).toEqual([before]);
    await undoActivityLog(await logOf("edit"));
    expect((await onDay(NEXT_WED, task.id))[0].startTime).toBe("10:00");
  });

  it("指定日期多次调整，往前改时替换后面的时间，编辑备注、改整个系列和复制互不混淆", async () => {
    const { task } = await createClass({ schedulePattern: "specificDates", recurrence: undefined, specificDates: [WED, THU, FRI, NEXT_MON] });
    const times = () => Promise.all(task.specificDates!.map(async (date) => (await onDay(date, task.id))[0].startTime));
    await change(task.id, THU);
    await change(task.id, NEXT_MON, "12:00");
    await taskRepository.update(task.id, { note: "带书" });
    expect(await times()).toEqual(["16:00", "09:30", "09:30", "12:00"]);
    await change(task.id, FRI, "08:00");
    expect(await times()).toEqual(["16:00", "09:30", "08:00", "08:00"]);
    expect((await taskRepository.copyToDate(task.id, NEXT_WED)).timeHistory).toBeUndefined();
    await taskRepository.update(task.id, { startTime: "07:00" });
    expect(await times()).toEqual(["07:00", "07:00", "07:00", "07:00"]);
  });

  it("跳过和单独改过的以后仍保留，恢复时取那天的系列时间", async () => {
    const { task } = await createClass();
    await taskRepository.setOccurrence(task.id, "2026-12-09", "cancelled");
    await taskRepository.rescheduleOccurrence(task.id, NEXT_WED, { date: NEXT_WED, startTime: "14:00" });
    await change(task.id, WED);
    expect(await onDay("2026-12-09", task.id)).toEqual([]);
    expect((await onDay(NEXT_WED, task.id))[0]).toMatchObject({ startTime: "14:00", originalStartTime: "09:30" });
    await taskRepository.rescheduleOccurrence(task.id, NEXT_WED, { date: NEXT_WED, startTime: "09:30", endTime: "11:00" });
    expect((await onDay(NEXT_WED, task.id))[0].rescheduled).toBeUndefined();
    await taskRepository.rescheduleOccurrence(task.id, "2026-11-18", { date: "2026-11-18", startTime: "09:30", endTime: "11:00" });
    expect((await onDay("2026-11-18", task.id))[0]).toMatchObject({ startTime: "09:30", originalStartTime: "16:00" });
  });

  it("从已挪过的课开始时，保留这次的日期、说明和完成状态", async () => {
    const { task } = await createClass();
    await taskRepository.rescheduleOccurrence(task.id, WED, { date: THU, startTime: "12:00", note: "调课" });
    await taskRepository.setOccurrence(task.id, WED, "done");
    await taskRepository.changeSeriesTimeFrom(task.id, WED, { date: THU, startTime: "09:30" });
    expect(await onDay(WED, task.id)).toEqual([]);
    expect(await onDay(THU, task.id)).toMatchObject([{ startTime: "09:30", status: "done", overrideNote: "调课" }]);
    expect((await onDay(NEXT_WED, task.id))[0].startTime).toBe("09:30");
  });
});

describe("只改这一次：改时间", () => {
  it("同一天 16:00 改 14:00：这一天只出现一次、在 14:00，结束时间是传入的，带着原时间；别的周不变", async () => {
    const { task } = await createClass();
    await taskRepository.rescheduleOccurrence(task.id, WED, { date: WED, startTime: "14:00", endTime: "15:30" });
    const wed = await onDay(WED, task.id);
    expect(wed).toHaveLength(1);
    expect(wed[0]).toMatchObject({ startTime: "14:00", time: "14:00", endTime: "15:30", originalStartTime: "16:00", originalEndTime: "17:30", rescheduled: true, occurrenceDate: WED, overrideDate: WED });
    expect(await taskRepository.getMovedAwayForDate(WED)).toEqual([]);
    expect((await onDay(NEXT_WED, task.id))[0]).toMatchObject({ startTime: "16:00", endTime: "17:30" });
    expect((await onDay(NEXT_WED, task.id))[0].rescheduled).toBeUndefined();
    // 任务本体（系列）不动
    expect((await db.tasks.get(task.id))?.startTime).toBe("16:00");
    expect(originalLabel(WED, WED, "16:00")).toBe("原 16:00");
  });

  it("结束时间按原时长跟着变（界面用），原来没有结束时间就不填", () => {
    expect(followEndTime("14:00", "16:00", "17:30")).toBe("15:30");
    expect(followEndTime("14:00", "16:00", undefined)).toBeUndefined();
  });

  it("改得和原来一模一样等于恢复原时间", async () => {
    const { task } = await createClass();
    await taskRepository.rescheduleOccurrence(task.id, WED, { date: THU, startTime: "14:00", endTime: "15:30" });
    await taskRepository.rescheduleOccurrence(task.id, WED, { date: WED, startTime: "16:00", endTime: "17:30" });
    const occ = await row(task.id);
    expect(occ?.overrideDate).toBeUndefined();
    expect(occ?.overrideStartTime).toBeUndefined();
    expect((await onDay(WED, task.id))[0].rescheduled).toBeUndefined();
  });
});

describe("只改这一次：挪到别的日子", () => {
  it("周三 16:00 挪到周四 14:00：周四按新时间显示，周三不显示任务、只留浅灰字，不另建任务", async () => {
    const { task } = await createClass();
    await taskRepository.rescheduleOccurrence(task.id, WED, { date: THU, startTime: "14:00", endTime: "15:30", note: "老师调课" });
    const [thu] = await onDay(THU, task.id);
    expect(thu).toMatchObject({ startTime: "14:00", endTime: "15:30", occurrenceDate: WED, overrideDate: THU, overrideNote: "老师调课", status: "todo" });
    expect(originalLabel(WED, THU, thu.originalStartTime)).toBe("原周三 16:00");
    expect(await onDay(WED, task.id)).toEqual([]);
    const away = await taskRepository.getMovedAwayForDate(WED);
    expect(away.map((m) => movedAwayLabel(m.toDate, m.toStartTime))).toEqual(["已挪到 11/26 周四 14:00"]);
    expect(await db.tasks.count()).toBe(1);
    expect(await db.taskOccurrenceStatuses.count()).toBe(1);
    // 月历：挪后的那天按新时间出
    expect((await taskRepository.getTasksForDate(THU, { forCalendar: true })).map((t) => [t.id, t.startTime])).toEqual([[task.id, "14:00"]]);
    expect((await taskRepository.getTasksForDate(WED, { forCalendar: true })).map((t) => t.id)).toEqual([]);
  });

  it("恢复原时间：回到周三 16:00，周四不再有，浅灰字没了，改期字段清空", async () => {
    const { task } = await createClass();
    await taskRepository.rescheduleOccurrence(task.id, WED, { date: THU, startTime: "14:00", endTime: "15:30", note: "调课" });
    await taskRepository.restoreOccurrence(task.id, WED);
    expect((await onDay(WED, task.id))[0]).toMatchObject({ startTime: "16:00", status: "todo" });
    expect(await onDay(THU, task.id)).toEqual([]);
    expect(await taskRepository.getMovedAwayForDate(WED)).toEqual([]);
    const occ = await row(task.id);
    expect(occ).toMatchObject({ status: "todo" });
    expect([occ?.overrideDate, occ?.overrideStartTime, occ?.overrideEndTime, occ?.overrideNote]).toEqual([undefined, undefined, undefined, undefined]);
    expect(await logOf("restoreOccurrence")).toBeDefined();
  });

  it("跳过挪过的那一次：哪里都不显示", async () => {
    const { task } = await createClass();
    await taskRepository.rescheduleOccurrence(task.id, WED, { date: THU, startTime: "14:00", endTime: "15:30" });
    await taskRepository.setOccurrence(task.id, WED, "cancelled");
    expect(await onDay(THU, task.id)).toEqual([]);
    expect(await onDay(WED, task.id)).toEqual([]);
    expect(await taskRepository.getMovedAwayForDate(WED)).toEqual([]);
    expect(await classCount(WED, THU)).toBe(0);
  });
});

describe("完成记录只记一份", () => {
  it("挪到周四后勾完成 → 取消完成：始终一行，原日期和新日期不会都算；取消后仍在周四", async () => {
    const { task } = await createClass();
    await taskRepository.rescheduleOccurrence(task.id, WED, { date: THU, startTime: "14:00", endTime: "15:30" });
    const [moved] = await onDay(THU, task.id);
    await taskRepository.setDisplayStatus(moved, "done", THU);
    expect(await db.taskOccurrenceStatuses.count()).toBe(1);
    expect(await row(task.id)).toMatchObject({ status: "done", overrideDate: THU, overrideStartTime: "14:00" });
    expect((await onDay(THU, task.id)).map((t) => [t.status, t.startTime])).toEqual([["done", "14:00"]]);
    expect(await classCount(WED, THU)).toBe(1);

    const [done] = await onDay(THU, task.id);
    await taskRepository.setDisplayStatus(done, "todo", THU);
    expect((await row(task.id))?.status).toBe("postponed");
    expect((await onDay(THU, task.id)).map((t) => t.status)).toEqual(["todo"]);
    expect(await onDay(WED, task.id)).toEqual([]);
  });

  it("带小项的课：在周四把小项勾满 = 这一次完成，仍在周四；挪之前就做完的，挪了仍是完成", async () => {
    const { task } = await createClass({ checklistItems: [{ id: "c1", title: "带单词本", done: false }] });
    await taskRepository.rescheduleOccurrence(task.id, WED, { date: THU, startTime: "14:00", endTime: "15:30" });
    const [moved] = await onDay(THU, task.id);
    await taskRepository.toggleChecklistItem(task.id, "c1", moved.occurrenceDate, { asOfDate: THU });
    expect(await row(task.id)).toMatchObject({ status: "done", overrideDate: THU });
    expect((await onDay(THU, task.id)).map((t) => t.status)).toEqual(["done"]);
    await taskRepository.toggleChecklistItem(task.id, "c1", moved.occurrenceDate, { asOfDate: THU });
    expect((await row(task.id))?.status).toBe("postponed");

    const { task: other } = await createClass({ title: "钢琴课" });
    await taskRepository.setOccurrence(other.id, WED, "done");
    await taskRepository.rescheduleOccurrence(other.id, WED, { date: THU, startTime: "18:00", endTime: "19:00" });
    expect((await onDay(THU, other.id)).map((t) => t.status)).toEqual(["done"]);
  });
});

describe("跨周挪动", () => {
  it("周三挪到下周一：统计算在下周（原来那周少一次），下周一显示“原11/25 周三 16:00”", async () => {
    const { task } = await createClass();
    await taskRepository.rescheduleOccurrence(task.id, WED, { date: NEXT_MON, startTime: "16:00", endTime: "17:30" });
    expect(await classCount("2026-11-23", "2026-11-29")).toBe(0);
    expect(await classCount("2026-11-30", "2026-12-06")).toBe(2); // 挪来的这次 + 下周三照常那次
    const [mon] = await onDay(NEXT_MON, task.id);
    expect(originalLabel(mon.occurrenceDate!, NEXT_MON, mon.originalStartTime)).toBe("原11/25 周三 16:00");
  });
});

describe("“以后都改”：单独改过的那几次保持不变", () => {
  it("系列改时间：改过的那次仍是自己的时间，别的周跟着系列", async () => {
    const { task } = await createClass();
    await taskRepository.rescheduleOccurrence(task.id, WED, { date: THU, startTime: "14:00", endTime: "15:30" });
    await taskRepository.update(task.id, { startTime: "18:00", endTime: "19:30" });
    expect((await onDay(THU, task.id))[0]).toMatchObject({ startTime: "14:00", originalStartTime: "18:00" });
    expect((await onDay(NEXT_WED, task.id))[0]).toMatchObject({ startTime: "18:00" });
  });

  it("系列改星期几（周三→周四）：改过的那次照旧在周五；周三那行浅灰字不再出；挪到新上课日的会出现两条", async () => {
    const { task } = await createClass();
    await taskRepository.rescheduleOccurrence(task.id, WED, { date: FRI, startTime: "14:00", endTime: "15:30" });
    await taskRepository.update(task.id, { recurrence: { frequency: "weekly", weekdays: [4], startDate: "2026-11-01" } });
    expect((await onDay(FRI, task.id)).map((t) => t.startTime)).toEqual(["14:00"]);
    expect(await taskRepository.getMovedAwayForDate(WED)).toEqual([]);

    const { task: other } = await createClass({ title: "奥数课" });
    await taskRepository.rescheduleOccurrence(other.id, WED, { date: THU, startTime: "14:00", endTime: "15:30" });
    await taskRepository.update(other.id, { recurrence: { frequency: "weekly", weekdays: [4], startDate: "2026-11-01" } });
    expect((await onDay(THU, other.id)).map((t) => [t.occurrenceDate, t.startTime])).toEqual([[WED, "14:00"], [THU, "16:00"]]);
  });

  it("系列结束在原定日期之前（今天起不再安排）：改过的那次跟着不显示", async () => {
    const { task } = await createClass();
    await taskRepository.rescheduleOccurrence(task.id, WED, { date: THU, startTime: "14:00", endTime: "15:30" });
    await taskRepository.update(task.id, { recurrence: { frequency: "weekly", weekdays: [3], startDate: "2026-11-01", endDate: "2026-11-24" } });
    expect(await onDay(THU, task.id)).toEqual([]);
    expect(await classCount(WED, THU)).toBe(0);
  });

  it("展示字段不落库：把改过的那次的展示副本当草稿保存，rescheduled / originalStartTime 不进库", async () => {
    const { task } = await createClass();
    await taskRepository.rescheduleOccurrence(task.id, WED, { date: THU, startTime: "14:00", endTime: "15:30" });
    const [shown] = await onDay(THU, task.id);
    await taskRepository.update(task.id, { note: "改个备注", rescheduled: true, originalStartTime: "16:00" } as unknown as Partial<TaskDraft>);
    const body = (await db.tasks.get(task.id)) as unknown as Record<string, unknown>;
    expect(body.rescheduled).toBeUndefined();
    expect(body.originalStartTime).toBeUndefined();
    expect((shown as TaskDisplay).startTime).toBe("14:00");
    expect(body.startTime).toBe("16:00");
  });
});

describe("顺延和撤回", () => {
  it("会顺延的课：挪走的那次不算欠着，后面几天不出现", async () => {
    const { task } = await createClass({ rolloverMode: "autoNextDay", allowRollover: true });
    await taskRepository.rescheduleOccurrence(task.id, WED, { date: THU, startTime: "14:00", endTime: "15:30" });
    expect((await onDay(FRI, task.id)).map((t) => t.occurrenceDate)).not.toContain(WED);
  });

  it("撤回“只改这一次”：这一行恢复成改之前（改到的日期、时间都清掉）", async () => {
    const { task } = await createClass();
    await taskRepository.rescheduleOccurrence(task.id, WED, { date: THU, startTime: "14:00", endTime: "15:30" });
    await undoActivityLog(await logOf("postponeOccurrence"));
    const occ = await row(task.id);
    expect(occ).toMatchObject({ status: "todo" });
    expect([occ?.overrideDate, occ?.overrideStartTime]).toEqual([undefined, undefined]);
    expect((await onDay(WED, task.id))[0]).toMatchObject({ startTime: "16:00" });
  });

  it("撤回“恢复原时间”：回到改过的样子", async () => {
    const { task } = await createClass();
    await taskRepository.rescheduleOccurrence(task.id, WED, { date: THU, startTime: "14:00", endTime: "15:30" });
    await taskRepository.restoreOccurrence(task.id, WED);
    await undoActivityLog(await logOf("restoreOccurrence"));
    expect((await onDay(THU, task.id))[0]).toMatchObject({ startTime: "14:00" });
  });
});

describe("同步合并", () => {
  it("云端行 ↔ 本地记录：改期的五个字段往返不丢", () => {
    const occ: TaskOccurrenceStatus = { id: "t:2026-11-25", taskId: "t", occurrenceDate: WED, status: "postponed", overrideDate: THU, overrideTitle: "x", overrideNote: "调课", overrideStartTime: "14:00", overrideEndTime: "15:30", completedAt: "2026-11-26T06:00:00.000Z", createdAt: "2026-11-20T00:00:00.000Z", updatedAt: "2026-11-21T00:00:00.000Z" };
    expect(rowToOccurrence(occurrenceToRow(occ, "fam"))).toEqual(occ);
  });

  it("勾完成上传（completion）：本地没改期时不写改期那几列，不会把另一台设备刚挪的时间清掉；整行写（full）清掉的写 null", () => {
    const plain: TaskOccurrenceStatus = { id: "t:2026-11-25", taskId: "t", occurrenceDate: WED, status: "done", createdAt: "a", updatedAt: "b" };
    const completion = occurrenceToRow(plain, "fam", "completion");
    expect(Object.keys(completion)).not.toContain("override_start_time");
    expect(Object.keys(completion)).not.toContain("override_date");
    const full = occurrenceToRow(plain, "fam", "full");
    expect([full.override_date, full.override_start_time, full.override_end_time, full.override_note]).toEqual([null, null, null, null]);
    const moved = occurrenceToRow({ ...plain, overrideDate: THU, overrideStartTime: "14:00" }, "fam", "completion");
    expect([moved.override_date, moved.override_start_time]).toEqual([THU, "14:00"]);
  });

  it("拉取合并按 updatedAt：本地刚改的时间不被云端旧行盖掉；云端更新的（另一台设备改的）会覆盖本地", async () => {
    const { task } = await createClass();
    await taskRepository.rescheduleOccurrence(task.id, WED, { date: THU, startTime: "14:00", endTime: "15:30" });
    const local = (await row(task.id))!;
    const olderCloud: TaskOccurrenceStatus = { ...local, status: "todo", overrideDate: undefined, overrideStartTime: undefined, overrideEndTime: undefined, updatedAt: "2026-01-01T00:00:00.000Z" };
    await lwwMerge(db.taskOccurrenceStatuses, [olderCloud]);
    expect((await row(task.id))?.overrideStartTime).toBe("14:00");
    const newerCloud: TaskOccurrenceStatus = { ...local, overrideStartTime: "15:00", overrideEndTime: "16:30", updatedAt: "2099-01-01T00:00:00.000Z" };
    await lwwMerge(db.taskOccurrenceStatuses, [newerCloud]);
    expect((await onDay(THU, task.id))[0].startTime).toBe("15:00");
  });
});
