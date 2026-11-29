/**
 * 每周几次每周重新开始（2026-11-30 用户：小白鸥上周没做完，这周不出现了）。
 * 原因是表单里填了“到哪天结束”。现在每周几次不设结束日；只有“今天起不再安排”（结束日记到昨天）才停，
 * “继续安排”去掉结束日。上周没做完的就是没积分，新的一周照常出现。
 */
declare const process: { env: Record<string, string | undefined> };
process.env.TZ = "Asia/Shanghai";
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../db";
import { taskRepository } from "../taskRepository";
import type { TaskDraft } from "../../types/task";
import { canEndRecurring, canExtendRecurring } from "../../utils/taskMeta";

const weekly = (overrides: Partial<TaskDraft> = {}): TaskDraft => ({
  title: "小白鸥", mainCategory: "extraHomework", subCategory: "chinese", timeType: "weeklyTimes",
  startDate: "2026-11-23", status: "todo", rolloverMode: "keepOverdue", allowRollover: false, childVisible: true,
  weeklyQuota: { enabled: true, targetCount: 2, unit: "页", isWeeklyRecurring: true, allowAutoDistribute: false, allowRollover: false },
  weeklyLog: { "2026-11-25": 1 }, ...overrides,
} as TaskDraft);

beforeEach(async () => { await db.tasks.clear(); });

describe("每周几次每周重新开始", () => {
  it("1. 上周没做完、没设结束日：新的一周照常出现，本周从 0 开始", async () => {
    const { task } = await taskRepository.create(weekly());
    const ids = (await taskRepository.getWeeklyTimes("2026-11-30")).map((t) => t.id);
    expect(ids).toContain(task.id);
  });

  it("2. 今天起不再安排：结束日记到昨天，今天起不出现，以前的次数保留；继续安排后又出现", async () => {
    const { task } = await taskRepository.create(weekly());
    expect(canEndRecurring(task, "2026-11-30")).toBe(true);
    expect(canExtendRecurring(task, "2026-11-30")).toBe(false);
    const { task: ended } = await taskRepository.endRecurring(task.id, "2026-11-30");
    expect(ended.endDate).toBe("2026-11-29");
    expect(ended.weeklyLog).toEqual({ "2026-11-25": 1 });
    expect((await taskRepository.getWeeklyTimes("2026-11-30")).map((t) => t.id)).not.toContain(task.id);
    expect(canEndRecurring(ended, "2026-11-30")).toBe(false);
    expect(canExtendRecurring(ended, "2026-11-30")).toBe(true);
    const { task: back } = await taskRepository.extendRecurring(task.id, undefined, "2026-11-30");
    expect(back.endDate).toBeUndefined();
    expect((await taskRepository.getWeeklyTimes("2026-11-30")).map((t) => t.id)).toContain(task.id);
  });
});
