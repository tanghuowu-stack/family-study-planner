/**
 * 只改这一次（TASK_11）的云端写入：Supabase 全程 mock，只断言 upsert 的行，不碰真实云端。
 */
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const captured = vi.hoisted(() => ({ upserts: {} as Record<string, Record<string, unknown>[]> }));

vi.mock("../../lib/supabase", () => {
  const emptyChain = (): Record<string, unknown> => {
    const chain: Record<string, unknown> = {
      eq: () => chain, in: () => chain, limit: () => chain, order: () => chain, select: () => chain,
      then: (resolve: (value: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(resolve),
    };
    return chain;
  };
  return {
    supabaseConfigured: true,
    supabase: {
      from: (table: string) => ({
        upsert: (rows: Record<string, unknown> | Record<string, unknown>[]) => {
          (captured.upserts[table] ??= []).push(...(Array.isArray(rows) ? rows : [rows]));
          return Promise.resolve({ error: null });
        },
        insert: () => Promise.resolve({ error: null }),
        delete: () => ({ in: () => Promise.resolve({ error: null }), eq: () => Promise.resolve({ error: null }) }),
        // 读：一律空（云端没有这个任务 → 勾选走整份上传）；改：一律没改到行
        select: () => emptyChain(),
        update: () => emptyChain(),
      }),
    },
  };
});

import { db } from "../db";
import { taskRepository } from "../taskRepository";
import { cloudRepository } from "../cloudRepository";
import type { TaskDraft } from "../../types/task";

const WED = "2026-11-25";
const THU = "2026-11-26";
const occRows = () => captured.upserts["task_occurrence_statuses"] ?? [];

beforeEach(async () => {
  captured.upserts = {};
  await Promise.all([db.tasks.clear(), db.taskOccurrenceStatuses.clear(), db.activityLogs.clear()]);
  cloudRepository.setFamilyId("fam-test");
});

async function createClass() {
  return taskRepository.create({ title: "英语课", mainCategory: "extraHomework", subCategory: "english", extraContentType: "class", timeType: "recurring", schedulePattern: "weeklyRecurring", recurrence: { frequency: "weekly", weekdays: [3], startDate: "2026-11-01" }, startTime: "16:00", endTime: "17:30", status: "todo", rolloverMode: "skipIfMissed", allowRollover: false, childVisible: true } as TaskDraft);
}

describe("cloudRepository 只改这一次 / 恢复原时间", () => {
  it("从这一次起保留之前的时间，没挪过的课不写单日记录", async () => {
    const { task } = await createClass();
    const { synced } = await cloudRepository.changeSeriesTimeFrom(task.id, WED, { date: WED, startTime: "09:30", endTime: "11:00" });
    expect(synced).toBe(true);
    expect(captured.upserts.tasks.at(-1)).toMatchObject({ id: task.id, start_time: "09:30", end_time: "11:00",
      metadata: { timeHistory: [{ before: WED, startTime: "16:00", endTime: "17:30" }] } });
    expect(occRows()).toEqual([]);
  });

  it("以挪过的那次为起点，云端也清掉该次旧时间，保留改到的日期", async () => {
    const { task } = await createClass();
    await taskRepository.rescheduleOccurrence(task.id, WED, { date: THU, startTime: "14:00" });
    await cloudRepository.changeSeriesTimeFrom(task.id, WED, { date: THU, startTime: "09:30" });
    expect(occRows().at(-1)).toMatchObject({ override_date: THU, override_start_time: null, override_end_time: null });
  });

  it("只改这一次：整行上传，带改到的日期和时间", async () => {
    const { task } = await createClass();
    const { synced } = await cloudRepository.rescheduleOccurrence(task.id, WED, { date: THU, startTime: "14:00", endTime: "15:30" });
    expect(synced).toBe(true);
    expect(occRows().at(-1)).toMatchObject({ id: `${task.id}:${WED}`, family_id: "fam-test", status: "postponed", override_date: THU, override_start_time: "14:00", override_end_time: "15:30" });
  });

  it("恢复原时间：改期那几列写 null，云端跟着清掉", async () => {
    const { task } = await createClass();
    await cloudRepository.rescheduleOccurrence(task.id, WED, { date: THU, startTime: "14:00", endTime: "15:30" });
    await cloudRepository.restoreOccurrence(task.id, WED);
    expect(occRows().at(-1)).toMatchObject({ status: "todo", override_date: null, override_start_time: null, override_end_time: null, override_note: null });
  });

  it("没改过的那一次勾完成：不带改期那几列（不会把另一台设备刚挪的时间清掉）", async () => {
    const { task } = await createClass();
    const [shown] = (await taskRepository.getTasksForDate(WED)).filter((t) => t.id === task.id);
    await cloudRepository.setDisplayStatus(shown, "done", WED);
    const last = occRows().at(-1)!;
    expect(last.status).toBe("done");
    expect(Object.keys(last)).not.toContain("override_start_time");
    expect(Object.keys(last)).not.toContain("override_date");
  });
});
