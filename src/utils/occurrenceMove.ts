import { addDays, parseISO } from "date-fns";
import type { OccurrenceStatus, Task, TaskOccurrenceStatus } from "../types/task";
import { getWeekStartKey, toDateKey } from "./date";

/**
 * 重复任务“只改这一次”（TASK_11，规则唯一依据 docs/TASK_11_single_occurrence.md）的纯函数。
 *
 * 这一次改到哪天几点存在这一次自己的单日记录上（id = 任务id:原定日期）：
 * overrideDate = 改到哪天，overrideStartTime / overrideEndTime = 改到几点。
 * “挪过没有”只看这几个字段，和完成状态（status）分开——以前用 status=postponed 当标记，
 * 一勾完成标记就没了，课跑回原日期（2026-12-02 修）。
 */
type Row = Pick<TaskOccurrenceStatus, "occurrenceDate" | "status" | "overrideDate" | "overrideStartTime">;

type SeriesTime = Pick<Task, "time" | "startTime" | "endTime" | "timeHistory">;

/** 按原排期日取系列时间，再叠加这一课单独改过的时间。 */
export function seriesTimeOn(task: SeriesTime, date: string) {
  const prior = task.timeHistory?.find((entry) => date < entry.before);
  const startTime = prior ? prior.startTime : task.startTime ?? task.time;
  return { startTime, time: startTime, endTime: prior ? prior.endTime : task.endTime };
}

/** 保留分界日前的全部时段。重复编辑同一分界日时沿用原来的历史，向前改则取代后续时段。 */
export function seriesTimeFrom(task: SeriesTime, date: string, startTime: string, endTime?: string): SeriesTime {
  const history = (task.timeHistory ?? []).filter((entry) => entry.before < date);
  const previous = task.timeHistory?.find((entry) => date <= entry.before);
  const oldStart = previous ? previous.startTime : task.startTime ?? task.time;
  const oldEnd = previous ? previous.endTime : task.endTime;
  if (oldStart !== startTime || oldEnd !== endTime) {
    history.push({ before: date, startTime: oldStart, endTime: oldEnd });
  }
  return { startTime, time: startTime, endTime, timeHistory: history.length ? history : undefined };
}

/**
 * 这一次改过日期或时间。跳过的（cancelled）不算：跳过 = 这一次不上，哪里都不显示。
 * 旧数据：status=postponed（以前的“这一次改到别的日子”）算；以前挪过又勾了完成的（status 变成 done、
 * 改到的日子还在），也算——按挪后的日子显示，数据不动。
 */
export function isRescheduled(row: Row | undefined): boolean {
  if (!row || row.status === "cancelled") return false;
  if (row.status === "postponed" || !!row.overrideStartTime) return true;
  return !!row.overrideDate && row.overrideDate !== row.occurrenceDate;
}

/** 这一次实际在哪天 */
export const actualDateOf = (row: Pick<TaskOccurrenceStatus, "occurrenceDate" | "overrideDate">) => row.overrideDate ?? row.occurrenceDate;

/** 挪过的那一次没做完记 postponed（旧版页面也能在挪后的那天看到它），其余照传入的 */
export const occurrenceWriteStatus = (status: OccurrenceStatus, rescheduled: boolean): OccurrenceStatus =>
  rescheduled && status === "todo" ? "postponed" : status;

/** 读出来的完成状态：postponed 就是还没做 */
export const occurrenceDoneStatus = (status: OccurrenceStatus | undefined) => (status === "postponed" || !status ? "todo" : status);

/**
 * 原定日期还在不在系列的起止日期内（不看星期几）。
 * 系列改了星期几、原来那天不再排课，单独改过的那次照旧显示；
 * 系列结束（今天起不再安排）或改了开始日期、原定日期落在范围外，那次跟着不显示。
 */
export function withinSeries(task: Task, date: string): boolean {
  const dates = task.schedulePattern === "specificDates" ? [...(task.specificDates ?? [])].sort() : [];
  const start = task.recurrence?.startDate ?? task.startDate ?? dates[0];
  const end = ["dailyRecurring", "weeklyRecurring"].includes(task.schedulePattern ?? "") ? task.recurrence?.endDate : task.endDate ?? dates.at(-1);
  return (!start || date >= start) && (!end || date <= end);
}

const toMinutes = (time: string) => {
  const [hour, minute] = time.split(":").map(Number);
  return hour * 60 + minute;
};
const fromMinutes = (total: number) => `${String(Math.floor(total / 60) % 24).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
/** "8:25" → "08:25"，便于比较 */
export const padTime = (time: string) => fromMinutes(toMinutes(time));

/** 改开始时间时结束时间按原时长跟着走；原来没有结束时间就不填 */
export function followEndTime(newStart: string, originalStart?: string, originalEnd?: string): string | undefined {
  if (!newStart || !originalStart || !originalEnd) return undefined;
  const duration = toMinutes(originalEnd) - toMinutes(originalStart);
  if (duration <= 0) return undefined;
  return fromMinutes(Math.min(toMinutes(newStart) + duration, 23 * 60 + 59));
}

export const timesOverlap = (aStart: string, aEnd: string, bStart: string, bEnd: string) =>
  toMinutes(aStart) < toMinutes(bEnd) && toMinutes(aEnd) > toMinutes(bStart);

/** 没有结束时间时按预计时长，再没有按 1 小时算占用 */
export const endOrDefault = (start: string, end?: string, minutes?: number) => end || fromMinutes(toMinutes(start) + (minutes && minutes > 0 ? minutes : 60));

/** 上学日在校时间：第一节到第六节后的课间（8:25–15:55），课后服务不算（课外班常在 16:00 前后，算上会天天提示） */
export const SCHOOL_HOURS = { start: "08:25", end: "15:55" };

/** 那一天是不是上学日：周一到周五且不是放假（日历标“休”），或者调休上班的周末（日历标“班”） */
export const isSchoolDay = (date: string, holidayStatus?: "休" | "班") => {
  if (holidayStatus) return holidayStatus === "班";
  const weekday = parseISO(date).getDay();
  return weekday >= 1 && weekday <= 5;
};

const WEEKDAY = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const shortDate = (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;
const weekdayOf = (date: string) => WEEKDAY[parseISO(date).getDay()];

/**
 * 改后的那一次旁边的小字：同一天改时间“原 16:00”，同一周里挪了日子“原周三 16:00”，
 * 跨周挪的带上日期“原11/25 周三 16:00”（没有时间就不写时间）
 */
export function originalLabel(occurrenceDate: string, shownDate: string, originalStart?: string): string {
  const day = occurrenceDate === shownDate ? ""
    : getWeekStartKey(occurrenceDate) === getWeekStartKey(shownDate) ? weekdayOf(occurrenceDate)
      : `${shortDate(occurrenceDate)} ${weekdayOf(occurrenceDate)}`;
  return `原${day}${originalStart ? ` ${originalStart}` : ""}`;
}

/** 原来那天的一行浅灰字：“已挪到 12/4 周四 14:00” */
export const movedAwayLabel = (toDate: string, toStartTime?: string) =>
  `已挪到 ${shortDate(toDate)} ${weekdayOf(toDate)}${toStartTime ? ` ${toStartTime}` : ""}`;

/** 快捷日期：原定日期的后一天、下周这天 */
export const dayAfter = (date: string, days: number) => toDateKey(addDays(parseISO(date), days));
