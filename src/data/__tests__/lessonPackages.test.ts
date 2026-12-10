/**
 * 预付课时包（TASK_12）：剩余节数由完成记录算出。
 * 场景：钢琴课每周三一次（11/4、11/11、11/18、11/25、12/2、12/9 都是周三），在今日页勾完成就扣课。
 * 完成记录走真实的 taskRepository（fake-indexeddb），扣课计算用 utils/lessonPackages。
 */
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../db";
import { taskRepository } from "../taskRepository";
import {
  addAdjustment, addCourse, addPackage, deleteCourse, deletePackage, editCourse, emptyLessonPackageData, mergeLessonPackageData, recordedSince, revokeAdjustment,
  sameLessonPackageData, seriesCandidates, showLessonPackages, summarizeCourse, validateAdjustment, validatePackage, visibleCourses,
  type LessonPackageData, type PackageInput,
} from "../../utils/lessonPackages";
import type { Task, TaskDraft } from "../../types/task";

const NOW = "2026-12-10T08:00:00.000Z";
const TODAY = "2026-12-10";

const pianoDraft = (overrides: Partial<Task> = {}): TaskDraft => ({
  title: "钢琴课",
  mainCategory: "interestClass",
  subCategory: "piano",
  timeType: "recurring",
  schedulePattern: "weeklyRecurring",
  recurrence: { frequency: "weekly", weekdays: [3], startDate: "2026-09-01" },
  startTime: "16:00",
  endTime: "17:00",
  status: "todo",
  rolloverMode: "skipIfMissed",
  allowRollover: false,
  childVisible: true,
  ...overrides,
} as TaskDraft);

const pkg = (overrides: Partial<PackageInput> = {}): PackageInput => ({ purchaseDate: "2026-11-01", lessons: 10, usedBefore: 0, ...overrides });

async function setup(options: { perLesson?: number; package?: Partial<PackageInput> } = {}) {
  const { task } = await taskRepository.create(pianoDraft());
  const data = addCourse(emptyLessonPackageData(), { name: "钢琴课", seriesIds: [task.id], perLesson: options.perLesson ?? 1 }, pkg(options.package), { course: "c1", pkg: "p1" }, NOW);
  return { task, data };
}

/** 在今日页那天勾完成（走真实的 setDisplayStatus） */
async function complete(taskId: string, date: string) {
  const shown = (await taskRepository.getTasksForDate(date)).find((item) => item.id === taskId);
  if (!shown) throw new Error(`${date} 没有这节课`);
  await taskRepository.setDisplayStatus(shown, "done", date);
}

async function summary(data: LessonPackageData, courseId = "c1") {
  const [tasks, rows] = await Promise.all([db.tasks.toArray(), db.taskOccurrenceStatuses.toArray()]);
  return summarizeCourse(data.courses.find((item) => item.id === courseId)!, data, tasks, rows, TODAY);
}

beforeEach(async () => {
  await Promise.all([db.tasks.clear(), db.taskOccurrenceStatuses.clear(), db.activityLogs.clear()]);
});

describe("扣课", () => {
  it("基本扣课：购买日当天及以后每勾完成一次扣 1 节，购买日以前的不扣", async () => {
    const { task, data } = await setup();
    await complete(task.id, "2026-10-28"); // 购买前
    await complete(task.id, "2026-11-04");
    await complete(task.id, "2026-11-11");
    const result = await summary(data);
    expect(result.lessonCount).toBe(2);
    expect(result.remaining).toBe(8);
    expect(result.total).toBe(10);
    expect(result.used).toBe(2);
    expect(result.events.map((event) => [event.date, event.change, event.packageIds])).toEqual([["2026-11-04", -1, ["p1"]], ["2026-11-11", -1, ["p1"]]]);
    expect(result.status).toBe("ok");
  });

  it("这一次跳过不扣；没勾的不扣", async () => {
    const { task, data } = await setup();
    await complete(task.id, "2026-11-04");
    await taskRepository.setOccurrence(task.id, "2026-11-11", "cancelled");
    expect((await summary(data)).remaining).toBe(9);
  });

  it("取消完成就退回", async () => {
    const { task, data } = await setup();
    await complete(task.id, "2026-11-04");
    expect((await summary(data)).remaining).toBe(9);
    const shown = (await taskRepository.getTasksForDate("2026-11-04")).find((item) => item.id === task.id)!;
    await taskRepository.setDisplayStatus(shown, "todo", "2026-11-04");
    expect((await summary(data)).remaining).toBe(10);
  });

  it("用“只改这一次”挪到周四再勾完成，只算一次，日期按实际上课那天", async () => {
    const { task, data } = await setup();
    await taskRepository.rescheduleOccurrence(task.id, "2026-11-04", { date: "2026-11-05", startTime: "14:00", endTime: "15:00" });
    await complete(task.id, "2026-11-05");
    expect(await taskRepository.getTasksForDate("2026-11-04").then((list) => list.filter((item) => item.id === task.id))).toEqual([]);
    const result = await summary(data);
    expect(result.lessonCount).toBe(1);
    expect(result.remaining).toBe(9);
    expect(result.events[0]).toMatchObject({ date: "2026-11-05", occurrenceDate: "2026-11-04" });
  });

  it("挪到购买日以前上的那一次不扣（按实际上课那天比）", async () => {
    const { task, data } = await setup({ package: { purchaseDate: "2026-11-04" } });
    await taskRepository.rescheduleOccurrence(task.id, "2026-11-04", { date: "2026-11-03" });
    await complete(task.id, "2026-11-03");
    expect((await summary(data)).remaining).toBe(10);
  });

  it("每次扣 2 节；改成 2 节以后以前的也按 2 节重新算", async () => {
    const { task, data } = await setup({ perLesson: 2 });
    await complete(task.id, "2026-11-04");
    await complete(task.id, "2026-11-11");
    expect((await summary(data)).remaining).toBe(6);
    const back = editCourse(data, "c1", { name: "钢琴课", seriesIds: [task.id], perLesson: 1 }, NOW);
    expect((await summary(back)).remaining).toBe(8);
  });

  it("手动调整：请假照扣 −1、补课不扣 +1，可以撤回", async () => {
    const { task, data } = await setup();
    await complete(task.id, "2026-11-04");
    let next = addAdjustment(data, "c1", { date: "2026-11-11", delta: -1, reason: "请假照扣" }, "a1", NOW);
    next = addAdjustment(next, "c1", { date: "2026-11-18", delta: 1, reason: "补课不扣" }, "a2", NOW);
    let result = await summary(next);
    expect(result.remaining).toBe(9); // 10 − 1 − 1 + 1
    expect(result.events.map((event) => [event.kind, event.change])).toEqual([["lesson", -1], ["adjustment", -1], ["adjustment", 1]]);
    next = revokeAdjustment(next, "a1", "2026-12-10T09:00:00.000Z");
    result = await summary(next);
    expect(result.remaining).toBe(10);
    expect(next.adjustments.find((item) => item.id === "a1")?.deletedAt).toBeTruthy(); // 撤回是软删
    expect(validateAdjustment({ date: TODAY, delta: -1, reason: " " })).toBe("请写原因");
  });

  it("旧包用完多出来的自动从新包扣（按购买日期先后）", async () => {
    const { task, data } = await setup({ package: { lessons: 3 } });
    const next = addPackage(data, "c1", pkg({ purchaseDate: "2026-11-20", lessons: 10 }), "p2", NOW);
    for (const date of ["2026-11-04", "2026-11-11", "2026-11-18", "2026-11-25", "2026-12-02"]) await complete(task.id, date);
    const result = await summary(next);
    expect(result.remaining).toBe(8);
    expect(result.packages.map((item) => [item.pkg.id, item.used, item.remaining, item.usedUp])).toEqual([["p1", 3, 0, true], ["p2", 2, 8, false]]);
    expect(result.events.map((event) => event.packageIds[0])).toEqual(["p1", "p1", "p1", "p2", "p2"]);
    expect([result.total, result.used]).toEqual([10, 2]); // 用完的旧包不算进“共”
  });

  it("没有新包时显示负数，续费后超出的自动从新包扣", async () => {
    const { task, data } = await setup({ package: { lessons: 2 } });
    for (const date of ["2026-11-04", "2026-11-11", "2026-11-18"]) await complete(task.id, date);
    let result = await summary(data);
    expect(result.remaining).toBe(-1);
    expect(result.status).toBe("over");
    expect(result.events.at(-1)?.over).toBe(true);
    expect([result.total, result.used]).toEqual([2, 3]);
    const renewed = addPackage(data, "c1", pkg({ purchaseDate: "2026-12-05", lessons: 10 }), "p2", NOW);
    result = await summary(renewed);
    expect(result.remaining).toBe(9);
    expect(result.events.at(-1)).toMatchObject({ over: false, packageIds: ["p2"] });
  });

  it("剩余 ≤ 3 节是“快用完了”，0 节是“已用完”", async () => {
    const { task, data } = await setup({ package: { lessons: 4 } });
    await complete(task.id, "2026-11-04");
    expect((await summary(data)).status).toBe("low");
    for (const date of ["2026-11-11", "2026-11-18", "2026-11-25"]) await complete(task.id, date);
    expect((await summary(data)).status).toBe("empty");
  });

  it("开始记录前已上的先扣掉；表单提示系统里从购买日起已经记了几次", async () => {
    const { task, data } = await setup({ package: { purchaseDate: "2026-11-01", lessons: 20, usedBefore: 5 } });
    await complete(task.id, "2026-11-04");
    const result = await summary(data);
    expect(result.remaining).toBe(14);
    expect(result.packages[0]).toMatchObject({ used: 6, remaining: 14 });
    const [tasks, rows] = await Promise.all([db.tasks.toArray(), db.taskOccurrenceStatuses.toArray()]);
    expect(recordedSince([task.id], "2026-11-01", tasks, rows)).toBe(1);
    expect(validatePackage(pkg({ lessons: 3, usedBefore: 4 }))).toBe("开始记录前已上的不能比节数多");
  });

  it("软删除：删掉的包不再算，删掉的课程不再显示；记录还在", async () => {
    const { task, data } = await setup({ package: { lessons: 5 } });
    let next = addPackage(data, "c1", pkg({ purchaseDate: "2026-11-20", lessons: 10 }), "p2", NOW);
    await complete(task.id, "2026-11-04");
    expect((await summary(next)).remaining).toBe(14);
    next = deletePackage(next, "p2", NOW);
    expect((await summary(next)).remaining).toBe(4);
    expect(next.packages).toHaveLength(2);
    next = deleteCourse(next, "c1", NOW);
    expect(visibleCourses(next)).toEqual([]);
    expect(next.courses[0].deletedAt).toBe(NOW);
  });

  it("关联多个系列：删掉重建的旧系列上过的照样扣", async () => {
    const { task: old, data } = await setup();
    await complete(old.id, "2026-11-04");
    await taskRepository.remove(old.id);
    const { task: rebuilt } = await taskRepository.create(pianoDraft({ recurrence: { frequency: "weekly", weekdays: [4], startDate: "2026-11-10" } }));
    await complete(rebuilt.id, "2026-11-12");
    const linked = editCourse(data, "c1", { name: "钢琴课", seriesIds: [old.id, rebuilt.id], perLesson: 1 }, NOW);
    const result = await summary(linked);
    expect(result.remaining).toBe(8);
    expect(result.events.map((event) => event.seriesDeleted)).toEqual([true, false]);
    // 选系列的列表里删掉的也列出来，排在后面
    const tasks = await db.tasks.toArray();
    expect(seriesCandidates(tasks, "钢琴").map((item) => item.id)).toEqual([rebuilt.id, old.id]);
  });

  it("估计上完的日子：按以后的排课一节一节往后数，跳过的不算", async () => {
    const { task, data } = await setup({ package: { lessons: 3 } });
    // 今天 12/10 周四；以后的周三：12/16、12/23、12/30
    expect((await summary(data)).finishDate).toBe("2026-12-30");
    await taskRepository.setOccurrence(task.id, "2026-12-23", "cancelled");
    expect((await summary(data)).finishDate).toBe("2027-01-06");
  });

  it("排的课不够上完（系列有结束日）：写最后一节排在哪天、到时还剩几节", async () => {
    const { task, data } = await setup({ package: { lessons: 10 } });
    await taskRepository.update(task.id, { recurrence: { frequency: "weekly", weekdays: [3], startDate: "2026-09-01", endDate: "2026-12-31" } });
    const result = await summary(data);
    expect(result.finishDate).toBeUndefined();
    expect(result.scheduleEnd).toEqual({ date: "2026-12-30", left: 7 });
  });
});

describe("只在 Mac 上有", () => {
  it("iPad / 手机（maxTouchPoints > 0）不显示，Mac 显示", () => {
    expect(showLessonPackages({ maxTouchPoints: 5 })).toBe(false);
    expect(showLessonPackages({ maxTouchPoints: 0 })).toBe(true);
  });
});

describe("两台设备合并", () => {
  it("各自新加的都保留，同一条取较新的，删掉的不会被旧数据复活", () => {
    const base = addCourse(emptyLessonPackageData(), { name: "奥数", seriesIds: ["t1"], perLesson: 1 }, pkg(), { course: "c1", pkg: "p1" }, NOW);
    const macA = addPackage(base, "c1", pkg({ purchaseDate: "2026-12-01" }), "p2", "2026-12-10T09:00:00.000Z");
    const macB = deletePackage(addAdjustment(base, "c1", { date: TODAY, delta: 1, reason: "赠送" }, "a1", "2026-12-10T09:00:01.000Z"), "p1", "2026-12-10T09:00:02.000Z");
    const merged = mergeLessonPackageData(macA, macB);
    expect(merged.packages.map((item) => [item.id, !!item.deletedAt]).sort()).toEqual([["p1", true], ["p2", false]]);
    expect(merged.adjustments.map((item) => item.id)).toEqual(["a1"]);
    expect(mergeLessonPackageData(merged, base).packages.find((item) => item.id === "p1")?.deletedAt).toBeTruthy();
    expect(sameLessonPackageData(mergeLessonPackageData(macA, macB), mergeLessonPackageData(macB, macA))).toBe(true);
    expect(sameLessonPackageData(merged, base)).toBe(false);
  });

  it("读入时丢掉格式不对的记录", () => {
    const merged = mergeLessonPackageData({ courses: [{ id: "x" }], packages: "bad" }, null);
    expect(merged).toEqual(emptyLessonPackageData());
  });
});
