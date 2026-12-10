import { addDays, parseISO } from "date-fns";
import type { Task, TaskOccurrenceStatus } from "../types/task";
import { toDateKey } from "./date";
import { isTouchDevice } from "./device";
import { actualDateOf, isRescheduled, withinSeries } from "./occurrenceMove";
import { scheduleOccursOn } from "./recurrence";
import { isCourseTask, isOccurrenceSchedule } from "./taskMeta";
import { createTravelPauseCheck } from "./travelPause";

/**
 * 预付课时包（TASK_12，规则唯一依据 docs/TASK_12_lesson_packages.md）的纯计算。
 *
 * - 只记课时，不记金额、不记有效期。只在 Mac（非触摸设备）上有。
 * - 剩余节数不保存，每次由记录算出（R1）：
 *   剩余 = Σ(包节数 − 开始记录前已上) − 首个包购买日起已完成次数 × 每次扣几节 + Σ调整
 * - 已完成次数 = 关联的重复任务系列里 status = done 的单日记录（一次只有一行，挪过日期也只算一次），
 *   按实际上课那天（actualDateOf）算日期；跳过（cancelled）、没做（todo / postponed）不算。
 * - 多个包：按购买日期先后扣，旧包用完的部分自动接着从新包扣（续费前超出的也会从新包扣）。
 */

export interface LessonCourse {
  id: string;
  name: string;
  /** 关联的重复任务系列 id（可以多个，以防重建过任务）。不按标题匹配 */
  seriesIds: string[];
  /** 每上一次扣几节，默认 1 */
  perLesson: number;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
}

export interface LessonPackage {
  id: string;
  courseId: string;
  purchaseDate: string;
  lessons: number;
  /** 开始记录前已上了几节（录入以前买的包用；系统里已有完成记录的不要再算进来） */
  usedBefore: number;
  note?: string;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
}

export interface LessonAdjustment {
  id: string;
  courseId: string;
  date: string;
  /** 对剩余节数的影响：+1 = 多出一节（补课不扣、赠送），−1 = 少一节（请假照扣） */
  delta: number;
  reason: string;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
}

export interface LessonPackageData {
  version: 1;
  courses: LessonCourse[];
  packages: LessonPackage[];
  adjustments: LessonAdjustment[];
}

export const emptyLessonPackageData = (): LessonPackageData => ({ version: 1, courses: [], packages: [], adjustments: [] });

/** 课时包只在 Mac 上显示（判断同家长设备：maxTouchPoints > 0 = iPad / 手机） */
export const showLessonPackages = (nav?: { maxTouchPoints?: number }) => !isTouchDevice(nav);

// ── 读入、合并 ────────────────────────────────────────────────────────────────

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const isDate = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
const isInt = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value);
const str = (value: unknown) => typeof value === "string";

export function normalizeLessonPackageData(value: unknown): LessonPackageData {
  if (!isObject(value)) return emptyLessonPackageData();
  const list = <T,>(raw: unknown, ok: (item: Record<string, unknown>) => boolean) => (Array.isArray(raw) ? raw.filter((item): item is T => isObject(item) && ok(item)) : []);
  const base = (item: Record<string, unknown>) => str(item.id) && str(item.createdAt) && str(item.updatedAt) && (item.deletedAt === undefined || str(item.deletedAt));
  return {
    version: 1,
    courses: list<LessonCourse>(value.courses, (c) => base(c) && str(c.name) && Array.isArray(c.seriesIds) && c.seriesIds.every(str) && isInt(c.perLesson) && (c.perLesson as number) > 0),
    packages: list<LessonPackage>(value.packages, (p) => base(p) && str(p.courseId) && isDate(p.purchaseDate) && isInt(p.lessons) && (p.lessons as number) > 0 && isInt(p.usedBefore) && (p.usedBefore as number) >= 0),
    adjustments: list<LessonAdjustment>(value.adjustments, (a) => base(a) && str(a.courseId) && isDate(a.date) && isInt(a.delta) && a.delta !== 0 && str(a.reason)),
  };
}

/** 同一条取 updatedAt 较新的；一样新时取删掉了的那份（软删不会被旧数据复活） */
function newer<T extends { updatedAt: string; deletedAt?: string }>(a: T, b: T): T {
  if (a.updatedAt !== b.updatedAt) return b.updatedAt > a.updatedAt ? b : a;
  return a.deletedAt ? a : b.deletedAt ? b : a;
}

function mergeById<T extends { id: string; updatedAt: string; deletedAt?: string }>(a: T[], b: T[]): T[] {
  const map = new Map<string, T>();
  [...a, ...b].forEach((item) => { const existing = map.get(item.id); map.set(item.id, existing ? newer(existing, item) : item); });
  return [...map.values()];
}

/**
 * 两台设备合并：课程、包、调整各自按 id 取并集，同一条取较新的（删除是写 deletedAt，也是一次更新）。
 * 不是整包覆盖：一台加了包、另一台同时加了调整，两样都保留。
 */
export function mergeLessonPackageData(localValue: unknown, remoteValue: unknown): LessonPackageData {
  const local = normalizeLessonPackageData(localValue);
  const remote = normalizeLessonPackageData(remoteValue);
  return {
    version: 1,
    courses: mergeById(remote.courses, local.courses),
    packages: mergeById(remote.packages, local.packages),
    adjustments: mergeById(remote.adjustments, local.adjustments),
  };
}

/** 合并后的结果和云端那份是不是一样（不一样就要写回云端，把被盖掉的补回去） */
export function sameLessonPackageData(a: LessonPackageData, b: LessonPackageData): boolean {
  const sig = (data: LessonPackageData) => [data.courses, data.packages, data.adjustments]
    .map((items) => items.map((item) => `${item.id}@${item.updatedAt}`).sort().join(",")).join("|");
  return sig(a) === sig(b);
}

// ── 扣课 ─────────────────────────────────────────────────────────────────────

export interface LessonEvent {
  kind: "lesson" | "adjustment";
  /** 上课：实际上课那天；调整：调整记的日期 */
  date: string;
  /** 对剩余节数的影响（上课是 −每次扣几节，调整是它的 ±N） */
  change: number;
  taskId?: string;
  /** 上课：原定日期（和实际日期不同 = 挪过） */
  occurrenceDate?: string;
  seriesDeleted?: boolean;
  adjustment?: LessonAdjustment;
  /** 扣在哪个包（按购买日期先后扣）；超出了还没续费的是 "over" */
  packageIds: string[];
  over: boolean;
}

export interface PackageUsage {
  pkg: LessonPackage;
  /** 这个包已用（含开始记录前已上） */
  used: number;
  remaining: number;
  usedUp: boolean;
}

export interface CourseSummary {
  course: LessonCourse;
  packages: PackageUsage[];
  /** 剩余节数，负数 = 超出 */
  remaining: number;
  /** 共 M：还没用完的包（含正在用的）节数合计；全部用完时是最后一个包 */
  total: number;
  /** 已上 K = 共 M − 剩余 */
  used: number;
  /** 首个包购买日起已完成几次 */
  lessonCount: number;
  events: LessonEvent[];
  /** 估计哪天上完（按关联系列以后的排课一节一节往后数）；剩余 ≤ 0 或没有排课时为空 */
  finishDate?: string;
  /** 排的课不够把剩余上完（系列有结束日）：最后一节排在哪天、到时还剩几节 */
  scheduleEnd?: { date: string; left: number };
  status: "ok" | "low" | "empty" | "over" | "none";
}

export const LOW_REMAINING = 3;

const activePackages = (data: LessonPackageData, courseId: string) => data.packages
  .filter((pkg) => pkg.courseId === courseId && !pkg.deletedAt)
  .sort((a, b) => a.purchaseDate.localeCompare(b.purchaseDate) || a.createdAt.localeCompare(b.createdAt));

/**
 * 一门课在关联系列里已完成的那几次（不看购买日期）。一次只有一行（id = 任务id:原定日期），挪过日期也是这一行；
 * 原定日期不在系列起止范围内的不算（同今日页、统计，TASK_11 §6）。删掉的系列照样算——课真的上过。
 */
export function completedLessons(seriesIds: string[], tasks: Task[], occurrences: TaskOccurrenceStatus[]) {
  const ids = new Set(seriesIds);
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const seen = new Set<string>();
  const result: { taskId: string; occurrenceDate: string; date: string; seriesDeleted: boolean }[] = [];
  for (const row of occurrences) {
    if (!ids.has(row.taskId) || row.status !== "done") continue;
    const key = `${row.taskId}:${row.occurrenceDate}`;
    if (seen.has(key)) continue;
    const task = byId.get(row.taskId);
    if (task && (!isOccurrenceSchedule(task) || !withinSeries(task, row.occurrenceDate))) continue;
    seen.add(key);
    result.push({ taskId: row.taskId, occurrenceDate: row.occurrenceDate, date: actualDateOf(row), seriesDeleted: !task || !!task.deletedAt });
  }
  return result;
}

export function summarizeCourse(course: LessonCourse, data: LessonPackageData, tasks: Task[], occurrences: TaskOccurrenceStatus[], today: string): CourseSummary {
  const packages = activePackages(data, course.id);
  const perLesson = Math.max(1, course.perLesson || 1);
  const start = packages[0]?.purchaseDate;
  const lessons = start ? completedLessons(course.seriesIds, tasks, occurrences).filter((item) => item.date >= start) : [];
  const adjustments = data.adjustments.filter((item) => item.courseId === course.id && !item.deletedAt);
  const events: LessonEvent[] = [
    ...lessons.map((item): LessonEvent => ({ kind: "lesson", date: item.date, change: -perLesson, taskId: item.taskId, occurrenceDate: item.occurrenceDate, seriesDeleted: item.seriesDeleted, packageIds: [], over: false })),
    ...adjustments.map((item): LessonEvent => ({ kind: "adjustment", date: item.date, change: item.delta, adjustment: item, packageIds: [], over: false })),
  ].sort((a, b) => a.date.localeCompare(b.date)
    || (a.kind === b.kind ? (a.occurrenceDate ?? a.adjustment?.createdAt ?? "").localeCompare(b.occurrenceDate ?? b.adjustment?.createdAt ?? "") : a.kind === "lesson" ? -1 : 1));

  // 多出来的节数（调整 +N）加到那天正在用的包上：调整日期当天及以前买的最后一个包，比所有包都早就加到第一个包
  const bonus = packages.map(() => 0);
  events.filter((event) => event.change > 0).forEach((event) => {
    const index = Math.max(0, packages.reduce((found, pkg, i) => (pkg.purchaseDate <= event.date ? i : found), 0));
    bonus[index] += event.change;
    if (packages[index]) event.packageIds.push(packages[index].id);
  });
  // 每个包占一段可用节数（节数 + 多出来的 − 开始记录前已上），按购买日期先后首尾相接；
  // 扣课（上课、调整 −N）累计到哪儿，落在哪段就扣哪个包，超过最后一段就是超出（续费后新包接在后面，自动扣）
  const size = packages.map((pkg, index) => pkg.lessons + bonus[index]);
  const capacity = packages.map((pkg, index) => Math.max(0, size[index] - pkg.usedBefore));
  const ends = capacity.map((_, index) => capacity.slice(0, index + 1).reduce((sum, value) => sum + value, 0));
  const totalCapacity = ends.at(-1) ?? 0;
  let consumed = 0;
  for (const event of events) {
    if (event.change >= 0) continue;
    const before = consumed;
    consumed += -event.change;
    packages.forEach((pkg, index) => {
      const lo = index === 0 ? 0 : ends[index - 1];
      if (capacity[index] > 0 && consumed > lo && before < ends[index]) event.packageIds.push(pkg.id);
    });
    event.over = consumed > totalCapacity;
  }
  const usage: PackageUsage[] = packages.map((pkg, index) => {
    const lo = index === 0 ? 0 : ends[index - 1];
    const allocated = Math.min(Math.max(consumed - lo, 0), capacity[index]);
    const used = pkg.usedBefore + allocated;
    return { pkg, used, remaining: size[index] - used, usedUp: allocated >= capacity[index] };
  });
  const remaining = totalCapacity - consumed;
  const currentIndexes = usage.map((item, index) => (item.usedUp ? -1 : index)).filter((index) => index >= 0);
  const shown = currentIndexes.length ? currentIndexes : usage.length ? [usage.length - 1] : [];
  const total = shown.reduce((sum, index) => sum + size[index], 0);
  const status: CourseSummary["status"] = !packages.length ? "none" : remaining < 0 ? "over" : remaining === 0 ? "empty" : remaining <= LOW_REMAINING ? "low" : "ok";
  return {
    course,
    packages: usage,
    remaining,
    total,
    used: total - remaining,
    lessonCount: lessons.length,
    events,
    ...(remaining > 0 ? estimateFinish(course, remaining, tasks, occurrences, today) : {}),
    status,
  };
}

/**
 * 估计哪天上完（排的课不够上完时给出最后一节的日子和到时还剩几节）：从今天起按关联系列以后的排课一次一次往后数（今天的课已经做完的不再算），
 * 跳过已经跳过的、挪走的那一次按挪到的那天算，旅游暂停的那几天不算。最多往后看两年；没有排课返回空。
 */
export function estimateFinish(course: LessonCourse, remaining: number, tasks: Task[], occurrences: TaskOccurrenceStatus[], today: string, horizonDays = 730): { finishDate?: string; scheduleEnd?: { date: string; left: number } } {
  const ids = new Set(course.seriesIds);
  const series = new Map(tasks.filter((task) => ids.has(task.id) && !task.deletedAt && task.status !== "cancelled" && isOccurrenceSchedule(task)).map((task) => [task.id, task]));
  if (!series.size) return {};
  const perLesson = Math.max(1, course.perLesson || 1);
  const rows = new Map(occurrences.map((row) => [`${row.taskId}:${row.occurrenceDate}`, row]));
  const movedTo = new Map<string, TaskOccurrenceStatus[]>();
  occurrences.forEach((row) => {
    const task = series.get(row.taskId);
    if (!task || !isRescheduled(row) || row.status === "done" || !withinSeries(task, row.occurrenceDate)) return;
    movedTo.set(actualDateOf(row), [...(movedTo.get(actualDateOf(row)) ?? []), row]);
  });
  const paused = createTravelPauseCheck(tasks.filter((task) => !task.deletedAt), occurrences);
  let left = remaining;
  let lastDate: string | undefined;
  let day = parseISO(today);
  for (let i = 0; i <= horizonDays; i += 1, day = addDays(day, 1)) {
    const date = toDateKey(day);
    let count = 0;
    series.forEach((task) => {
      if (!scheduleOccursOn(task, date) || paused(task, date)) return;
      const row = rows.get(`${task.id}:${date}`);
      if (row?.status === "cancelled" || row?.status === "done" || isRescheduled(row)) return;
      count += 1;
    });
    (movedTo.get(date) ?? []).forEach((row) => { if (!paused(series.get(row.taskId)!, date)) count += 1; });
    if (count) lastDate = date;
    left -= count * perLesson;
    if (left <= 0) return { finishDate: date };
  }
  return lastDate ? { scheduleEnd: { date: lastDate, left } } : {};
}

/** 选系列的列表：所有重复的上课任务（含删掉的，灰色），按 没删 → 名字和这门课一样 → 最近更新 排 */
export function seriesCandidates(tasks: Task[], courseName = "") {
  const name = courseName.trim();
  return tasks
    .filter((task) => isOccurrenceSchedule(task) && isCourseTask(task))
    .sort((a, b) => Number(!!a.deletedAt) - Number(!!b.deletedAt)
      || Number(!!name && !b.title.includes(name)) - Number(!!name && !a.title.includes(name))
      || b.updatedAt.localeCompare(a.updatedAt));
}

/** 系列在关联期间最后一次上课（已完成）的日子，选系列时给删掉的那几个写“最后一次 x/x” */
export function lastLessonDate(taskId: string, occurrences: TaskOccurrenceStatus[]): string | undefined {
  return occurrences.filter((row) => row.taskId === taskId && row.status === "done").map(actualDateOf).sort().at(-1);
}

/** 表单里提示：从购买日起系统里已记到几次（这些会自动扣，“开始记录前已上”里不要再算） */
export function recordedSince(seriesIds: string[], purchaseDate: string, tasks: Task[], occurrences: TaskOccurrenceStatus[]): number {
  return completedLessons(seriesIds, tasks, occurrences).filter((item) => item.date >= purchaseDate).length;
}

// ── 改数据（纯函数：传入现在的数据，返回改后的；删除、撤回一律软删 deletedAt） ─────────────────────

export interface CourseInput { name: string; seriesIds: string[]; perLesson: number }
export interface PackageInput { purchaseDate: string; lessons: number; usedBefore: number; note?: string }
export interface AdjustmentInput { date: string; delta: number; reason: string }

/** 校验，返回给表单的一句话；没问题返回空 */
export function validateCourse(input: CourseInput): string {
  if (!input.name.trim()) return "请填写课程名称";
  if (!input.seriesIds.length) return "请至少关联一个重复任务";
  if (!Number.isInteger(input.perLesson) || input.perLesson < 1 || input.perLesson > 10) return "每次扣的节数要是 1–10 的整数";
  return "";
}

export function validatePackage(input: PackageInput): string {
  if (!isDate(input.purchaseDate)) return "请选择购买日期";
  if (!Number.isInteger(input.lessons) || input.lessons < 1 || input.lessons > 999) return "节数要是 1–999 的整数";
  if (!Number.isInteger(input.usedBefore) || input.usedBefore < 0) return "开始记录前已上要是 0 或正整数";
  if (input.usedBefore > input.lessons) return "开始记录前已上的不能比节数多";
  return "";
}

export function validateAdjustment(input: AdjustmentInput): string {
  if (!isDate(input.date)) return "请选择日期";
  if (!Number.isInteger(input.delta) || input.delta === 0 || Math.abs(input.delta) > 99) return "调整的节数要是 1–99 的整数";
  if (!input.reason.trim()) return "请写原因";
  return "";
}

const cleanNote = (note?: string) => (note?.trim() ? note.trim() : undefined);

export function addCourse(data: LessonPackageData, input: CourseInput, pkg: PackageInput, ids: { course: string; pkg: string }, now: string): LessonPackageData {
  const course: LessonCourse = { id: ids.course, name: input.name.trim(), seriesIds: [...new Set(input.seriesIds)], perLesson: input.perLesson, createdAt: now, updatedAt: now };
  return { ...data, courses: [...data.courses, course], packages: [...data.packages, { id: ids.pkg, courseId: ids.course, ...pkg, note: cleanNote(pkg.note), createdAt: now, updatedAt: now }] };
}

export function editCourse(data: LessonPackageData, id: string, input: CourseInput, now: string): LessonPackageData {
  return { ...data, courses: data.courses.map((item) => (item.id === id ? { ...item, name: input.name.trim(), seriesIds: [...new Set(input.seriesIds)], perLesson: input.perLesson, updatedAt: now } : item)) };
}

/** 删整门课：课程软删；它的包和调整不动（课程删了就都不显示，恢复课程时原样回来） */
export function deleteCourse(data: LessonPackageData, id: string, now: string): LessonPackageData {
  return { ...data, courses: data.courses.map((item) => (item.id === id ? { ...item, deletedAt: now, updatedAt: now } : item)) };
}

export function addPackage(data: LessonPackageData, courseId: string, input: PackageInput, id: string, now: string): LessonPackageData {
  return { ...data, packages: [...data.packages, { id, courseId, ...input, note: cleanNote(input.note), createdAt: now, updatedAt: now }] };
}

export function editPackage(data: LessonPackageData, id: string, input: PackageInput, now: string): LessonPackageData {
  return { ...data, packages: data.packages.map((item) => (item.id === id ? { ...item, ...input, note: cleanNote(input.note), updatedAt: now } : item)) };
}

export function deletePackage(data: LessonPackageData, id: string, now: string): LessonPackageData {
  return { ...data, packages: data.packages.map((item) => (item.id === id ? { ...item, deletedAt: now, updatedAt: now } : item)) };
}

export function addAdjustment(data: LessonPackageData, courseId: string, input: AdjustmentInput, id: string, now: string): LessonPackageData {
  return { ...data, adjustments: [...data.adjustments, { id, courseId, date: input.date, delta: input.delta, reason: input.reason.trim(), createdAt: now, updatedAt: now }] };
}

export function editAdjustment(data: LessonPackageData, id: string, input: AdjustmentInput, now: string): LessonPackageData {
  return { ...data, adjustments: data.adjustments.map((item) => (item.id === id ? { ...item, date: input.date, delta: input.delta, reason: input.reason.trim(), updatedAt: now } : item)) };
}

/** 撤回 / 删除一条调整（软删） */
export function revokeAdjustment(data: LessonPackageData, id: string, now: string): LessonPackageData {
  return { ...data, adjustments: data.adjustments.map((item) => (item.id === id ? { ...item, deletedAt: now, updatedAt: now } : item)) };
}

/** 页面上显示的课程（没删的），按名字排 */
export const visibleCourses = (data: LessonPackageData) => data.courses.filter((item) => !item.deletedAt).sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
