import { addDays, eachDayOfInterval, parseISO } from "date-fns";
import { db } from "./db";
import type {
  ActivityActionType, ActivityLog, BackupData, ChecklistItem, Course, MainCategory, MovedAwayOccurrence, OccurrenceStatus, PlanPeriod, ReadingLog, RolloverMode, SyncResult, Task, TaskDisplay,
  TaskDraft, TaskOccurrenceStatus, TaskStatus, TaskWriteResult,
} from "../types/task";
import { getWeekEndKey, todayKey, toDateKey, toLocalDateKey } from "../utils/date";
import { scheduleOccursOn } from "../utils/recurrence";
import { createTravelPauseCheck } from "../utils/travelPause";
export { scheduleOccursOn } from "../utils/recurrence";
import { defaultSortOrder, isCourseTask, isOccurrenceSchedule, subCategoryLabel, checklistOnDay } from "../utils/taskMeta";
import { TASK_SUBJECT_GROUPS, taskSubjectGroup } from "../utils/taskGrouping";
import { applyWeeklyLog, isWeeklyTimes, weeklyTimesActiveIn } from "../utils/weeklyTimes";
import { actualDateOf, endOrDefault, isRescheduled, occurrenceDoneStatus, occurrenceWriteStatus, seriesTimeFrom, seriesTimeOn, timesOverlap, withinSeries } from "../utils/occurrenceMove";

const makeId = () => crypto.randomUUID();
const isActiveTask = (task: Task) => !task.deletedAt;
const unfinished = (status: TaskStatus | OccurrenceStatus) => !["done", "cancelled"].includes(status);
// 无时间任务两级排序：学科（taskSubjectGroup）→ sortOrder → createdAt。getTasksForDate 的返回顺序，
// 月历格子、逾期列表直接用它。
// 今日页主清单（2026-09-25 起按"上课 / 作业"分组）不依赖这里的学科级：它在 groupDayTasks 里
// 按自己的桶重排（utils/taskGrouping.ts dayBucketSort）——上课组混着各学科，若沿用学科级，
// 跨学科拖拽会被压回学科默认序。sortOrder 仍是今日页与管理页共用的同一个字段（两处拖拽都写 0..n-1）。
const subjectRank = (task: Task) => TASK_SUBJECT_GROUPS.findIndex((group) => group.key === taskSubjectGroup(task));
const taskSort = (a: Task, b: Task) => {
  const aTime = a.startTime ?? a.time;
  const bTime = b.startTime ?? b.time;
  if (aTime && bTime) return aTime.localeCompare(bTime);
  if (aTime) return -1;
  if (bTime) return 1;
  return subjectRank(a) - subjectRank(b)
    || (a.sortOrder ?? 999) - (b.sortOrder ?? 999)
    || a.createdAt.localeCompare(b.createdAt);
};

const deviceInfo = () => {
  const userAgent = typeof navigator === "undefined" ? "" : navigator.userAgent;
  const browser = /Edg\//.test(userAgent) ? "Edge" : /Chrome\//.test(userAgent) ? "Chrome" : /Safari\//.test(userAgent) ? "Safari" : /Firefox\//.test(userAgent) ? "Firefox" : "未知浏览器";
  const deviceType = /iPad/.test(userAgent) || (/Macintosh/.test(userAgent) && typeof navigator !== "undefined" && navigator.maxTouchPoints > 1) ? "iPad" : /iPhone/.test(userAgent) ? "iPhone" : /Android/.test(userAgent) ? "Android" : /Windows/.test(userAgent) ? "Windows" : /Macintosh|Mac OS X/.test(userAgent) ? "Mac" : "Unknown";
  const savedLabel = typeof localStorage === "undefined" ? "" : localStorage.getItem("familyPlanner.deviceLabel")?.trim() || "";
  const deviceLabel = savedLabel || `${deviceType} ${browser}`;
  return { browser, deviceType, deviceLabel, actorName: "本地用户" };
};

// 操作日志跨设备可见（2026-08-12）：taskRepository 不知道云端/familyId 的存在（依赖方向是
// cloudRepository → taskRepository，不能反过来 import），所以用注册回调的方式让 cloudRepository
// 挂钩每一条新写入的日志，逐条上传云端；taskRepository 自身完全不感知云端逻辑。
let onActivityLogWritten: ((log: ActivityLog) => void) | null = null;
export function setActivityLogHook(fn: ((log: ActivityLog) => void) | null): void {
  onActivityLogWritten = fn;
}

async function writeLog(actionType: ActivityActionType, entityType: ActivityLog["entityType"], details: Partial<ActivityLog> = {}) {
  const log: ActivityLog = { id: makeId(), actionType, entityType, createdAt: new Date().toISOString(), ...deviceInfo(), ...details };
  await db.activityLogs.add(log);
  onActivityLogWritten?.(log);
}

function defaultRollover(main: MainCategory, sub: string): { rolloverMode: RolloverMode; allowRollover: boolean } {
  const auto = main === "extraHomework" || (main === "interestClass" && sub === "pianoPractice") || main === "readingPlan";
  return { rolloverMode: auto ? "autoNextDay" : "keepOverdue", allowRollover: auto };
}

function normalizeDraft(draft: TaskDraft): TaskDraft {
  const fallback = defaultRollover(draft.mainCategory, draft.subCategory);
  const calendarVisibility = draft.calendarVisibility ?? inferCalendarVisibility(draft);
  const schedulePattern = draft.timeType === "recurring"
    ? (draft.schedulePattern === "singleDate" ? "weeklyRecurring" : draft.schedulePattern ?? "weeklyRecurring")
    : "singleDate";
  return {
    ...draft,
    schedulePattern,
    calendarVisibility,
    rolloverMode: calendarVisibility === "hide" ? "skipIfMissed" : draft.rolloverMode ?? fallback.rolloverMode,
    allowRollover: calendarVisibility === "hide" ? false : draft.allowRollover ?? fallback.allowRollover,
    sortOrder: draft.sortOrder ?? defaultSortOrder(draft.mainCategory, draft.subCategory),
  };
}

const mappedReadingSub = (raw: Record<string, unknown>) => {
  const text = `${String(raw.title ?? "")} ${String(raw.subCategory ?? raw.subType ?? "")}`.toLowerCase();
  return text.includes("中文") || text.includes("chinese") ? "chineseReading" : "englishReading";
};

function normalizeImported(raw: Record<string, unknown>): Task {
  const oldCategory = String(raw.category ?? "");
  let normalizedTitle = String(raw.title ?? "");
  let mainCategory = raw.mainCategory as MainCategory | undefined;
  let subCategory = String(raw.subCategory ?? raw.subType ?? "other");
  const visibleMain = String(raw.mainCategory ?? "");
  if (["校内", "校内作业", "学校作业"].includes(visibleMain)) mainCategory = "school";
  if (["校外", "校外作业", "课外作业", "课外", "课外班"].includes(visibleMain)) mainCategory = "extraHomework";
  if (["临时事项", "事项", "其他安排"].includes(visibleMain)) mainCategory = "temporary";
  if (mainCategory === ("schoolHomework" as MainCategory)) mainCategory = "school";
  if (mainCategory === "interestClass") {
    subCategory = ({ jumpRopeClass: "other", aoshuClass: "aoshu", chineseClass: "dazeng", englishClass: "cambridge", pianoClass: "piano", swimmingClass: "swimming", rollerSkatingClass: "rollerSkating" } as Record<string, string>)[subCategory] ?? subCategory;
  }
  if (mainCategory === "readingPlan") subCategory = mappedReadingSub(raw);
  if (!mainCategory) {
    if (oldCategory === "schoolHomework") mainCategory = "school";
    else if (oldCategory === "reading") {
      mainCategory = "readingPlan";
      subCategory = mappedReadingSub(raw);
    } else if (["examPractice", "extraClass"].includes(oldCategory)) {
      mainCategory = "extraHomework";
      subCategory = raw.courseType === "aoshu" ? "math" : raw.courseType === "chinese" ? "chinese" : "english";
    } else if (oldCategory === "sportsArt") {
      mainCategory = "interestClass";
      subCategory = raw.courseType === "swimming" ? "swimmingClass" : raw.courseType === "piano" ? "pianoPractice" : "other";
    } else {
      mainCategory = "temporary";
      subCategory = oldCategory === "specialDate" ? "examCompetition" : oldCategory === "familyActivity" ? "leisure" : "other";
    }
  }
  let extraContentType = raw.extraContentType as Task["extraContentType"];
  if (mainCategory === "interestClass") {
    subCategory = ({ pianoClass: "piano", swimmingClass: "swimming", rollerSkatingClass: "rollerSkating" } as Record<string, string>)[subCategory] ?? subCategory;
  }
  if (mainCategory === "interestClass" && ["aoshu", "dazeng", "cambridge"].includes(subCategory)) {
    const map: Record<string, string> = { aoshu: "math", dazeng: "chinese", cambridge: "english" };
    const titleMap: Record<string, string> = { aoshu: "奥数课", dazeng: "语文课", cambridge: "FCE 课" };
    if (!normalizedTitle.trim()) normalizedTitle = titleMap[subCategory];
    mainCategory = "extraHomework"; subCategory = map[subCategory]; extraContentType = "class";
  } else if (mainCategory === "interestClass" && subCategory === "other") {
    mainCategory = "extraHomework"; subCategory = "other"; extraContentType = "other";
  }
  if (mainCategory === "extraHomework") {
    if (subCategory === "chineseRecitation") { subCategory = "chinese"; extraContentType = "recitation"; if (!normalizedTitle.trim()) normalizedTitle = "语文背诵"; }
    if (subCategory === "englishDictation") { subCategory = "english"; extraContentType = "dictation"; if (!normalizedTitle.trim()) normalizedTitle = "英语听写"; }
    extraContentType ??= inferExtraContent(normalizedTitle);
  }
  const fallback = defaultRollover(mainCategory, subCategory);
  const readingTarget = Number(raw.readingTargetCount ?? raw.totalAmount ?? 1);
  return {
    ...(raw as unknown as Task), title: normalizedTitle, mainCategory, subCategory, extraContentType,
    timeType: mainCategory === "readingPlan" ? "weekGoal" : raw.timeType as Task["timeType"],
    rolloverMode: raw.rolloverMode as RolloverMode ?? fallback.rolloverMode,
    allowRollover: typeof raw.allowRollover === "boolean" ? raw.allowRollover : fallback.allowRollover,
    sortOrder: typeof raw.sortOrder === "number" ? raw.sortOrder : defaultSortOrder(mainCategory, subCategory),
    schedulePattern: raw.timeType === "recurring" ? (raw.schedulePattern as Task["schedulePattern"] ?? "weeklyRecurring") : "singleDate",
    startTime: String(raw.startTime ?? raw.time ?? "") || undefined,
    weeklyQuota: mainCategory === "readingPlan" ? (raw.weeklyQuota as Task["weeklyQuota"] ?? { enabled: true, targetCount: readingTarget, unit: (raw.readingTargetUnit ?? raw.amountUnit ?? "本") as "本", isWeeklyRecurring: true, allowAutoDistribute: true, allowRollover: true }) : raw.weeklyQuota as Task["weeklyQuota"],
    calendarVisibility: (raw.calendarVisibility as Task["calendarVisibility"]) ?? inferCalendarVisibility({ ...raw, mainCategory, subCategory, extraContentType }),
  };
}

const inferExtraContent = (title: string): NonNullable<Task["extraContentType"]> => /听写/.test(title) ? "dictation" : /背诵/.test(title) ? "recitation" : /课$|上课|课程/.test(title) ? "class" : /练习|计算|口算/.test(title) ? "practice" : /作业/.test(title) ? "homework" : "other";
const inferCalendarVisibility = (task: Partial<Task>) => {
  const daily = task.schedulePattern === "dailyRecurring" || task.recurrence?.frequency === "daily";
  const title = task.title ?? "";
  return task.mainCategory === "extraHomework" && (task.extraContentType === "dictation" || (task.extraContentType === "practice" && /每日|计算|口算/.test(title)) || (task.extraContentType === "recitation" && daily)) ? "hide" : "show";
};

// 兴趣班：钢琴练习不上月计划；"其他兴趣班"跟随"算作上课"（与 isCourseTask 同口径）；其余二级类型维持原样上月计划
const isCalendarPlanTask = (task: Task) =>
  (task.mainCategory === "extraHomework" && task.extraContentType === "class")
  || (task.mainCategory === "interestClass" && (task.subCategory === "otherInterest" ? isCourseTask(task) : task.subCategory !== "pianoPractice"))
  || task.mainCategory === "temporary";

// R1/R3 写入口防线（PROJECT_GUIDE 6.5）：剔除 TaskDisplay 的运行时展示字段；
// occurrence 类任务本体 status 只允许 todo/cancelled，completedAt 恒为空。
function sanitizeTaskWrite(task: Task, previousStatus?: TaskStatus): Task {
  const clean = { ...task } as Task & Partial<TaskDisplay>;
  delete clean.occurrenceDate; delete clean.occurrenceStatus; delete clean.overrideDate; delete clean.overrideNote; delete clean.rolledFromDate;
  delete clean.rescheduled; delete clean.originalStartTime; delete clean.originalEndTime;
  if (isOccurrenceSchedule(clean)) {
    if (!["todo", "cancelled"].includes(clean.status)) clean.status = previousStatus && ["todo", "cancelled"].includes(previousStatus) ? previousStatus : "todo";
    clean.completedAt = undefined;
  } else {
    delete clean.timeHistory;
  }
  // 每周几次：完成情况按周看 weeklyLog，本体不记"整体完成"（否则做完一周就永远显示完成）
  if (isWeeklyTimes(clean)) {
    if (!["todo", "cancelled"].includes(clean.status)) clean.status = previousStatus === "cancelled" ? "cancelled" : "todo";
    clean.completedAt = undefined;
  }
  // dailyRecurring/weeklyRecurring 排期只读 recurrence.endDate，本体 endDate 无独立消费者，
  // 写入时强制镜像（含清空），否则两字段渐行渐远、无从校验（2026-07-19 收口 4b8110e8/16baeb12 类不一致）
  if (clean.timeType === "recurring" && ["dailyRecurring", "weeklyRecurring"].includes(clean.schedulePattern ?? "") && clean.recurrence) {
    clean.endDate = clean.recurrence.endDate;
  }
  // `time` 是 startTime 上线前的遗留字段，展示/排序多处仍读 `startTime ?? time` 兜底。
  // 表单只编辑 startTime，从不碰 time——若不镜像，编辑旧任务清空开始时间时 time 字段原样留存，
  // 显示层的 ?? 兜底会把旧时间复活，"清空保存后今日页仍显示旧时间"（2026-07-20 修复）。
  // 强制 time 恒等于 startTime，令 time 彻底降级为纯镜像，不再可能独立发散。
  clean.time = clean.startTime;
  return clean;
}

// carryOver（autoNextDay）的重复类任务：往前找最早一个已排期但未完成/未取消/未延期的日子，
// 当作"欠着"的那一天顶替今天的名额展示；不欠账时才回落到今天本身的正常排期。
function findPendingOccurrenceDate(task: Task, date: string, byTaskAndDate: Map<string, TaskOccurrenceStatus>, paused: ReturnType<typeof createTravelPauseCheck>): string | undefined {
  if (!task.allowRollover || task.rolloverMode !== "autoNextDay" || date > todayKey()) return undefined;
  const start = task.recurrence?.startDate ?? task.startDate ?? (task.specificDates?.length ? [...task.specificDates].sort()[0] : undefined);
  if (!start) return undefined;
  let cursor = parseISO(start);
  let key = toDateKey(cursor);
  while (key < date) {
    if (scheduleOccursOn(task, key) && !paused(task, key)) {
      const row = byTaskAndDate.get(`${task.id}:${key}`);
      const status = row?.status ?? "todo";
      // 挪过的那一次（只改这一次，TASK_11）不算欠着：它在挪后的那天显示，不顺延
      if (status !== "done" && status !== "cancelled" && !isRescheduled(row)) return key;
    }
    cursor = addDays(cursor, 1);
    key = toDateKey(cursor);
  }
  return undefined;
}

// autoNextDay 的 singleDate 任务顺延多日后才做完：本体只有一个 status/completedAt，不产生逐日
// occurrence，而"原定日之后的日子能显示"唯一依赖顺延分支。一旦置 done，顺延分支的 unfinished 前提
// 失效，任务会从原定日之后的每一天同时消失——连完成当天都找不到，只剩原定日显示已完成
// （2026-08-16 修复，真实数据 ea0ba064 复现）。所以完成日归属必须在展示层按日推导。
// 单日任务晚于原定日才完成：不论是顺延中做完，还是逾期保留、在逾期区补完（2026-09-28 扩展到后者——
// 此前只认顺延，逾期保留任务补完后完成当天从今日页彻底消失：主清单、逾期区、已完成区都没有）
/** 到期日：单日任务是那一天；几天内做完（dateRange）是最后一天 */
const dueDateOf = (task: Task) => task.timeType === "singleDate" ? task.date : task.timeType === "dateRange" ? task.endDate : undefined;
/** 晚于到期日才完成（顺延中做完、或在逾期区补完）。2026-11-13 起几天内做完的任务也适用 */
const completedAfterDate = (task: Task) => {
  const due = dueDateOf(task);
  return (task.timeType === "singleDate" || task.timeType === "dateRange") && task.status === "done" && !!task.completedAt && !!due
    && toLocalDateKey(task.completedAt) > due;
};
/** 顺延（每天挪到第二天）的单日任务晚于原定日做完；几天内做完的任务过期不走顺延，进逾期区 */
const rolledOverCompletedLate = (task: Task) =>
  task.timeType === "singleDate" && completedAfterDate(task) && !!task.allowRollover && task.rolloverMode === "autoNextDay";

// 过去日补勾（2026-09-28）：在哪天的页面上勾，就记为哪天完成——页面日期是用户明确选的上下文，
// 若记今天，回放按查看日过滤会立刻把它判成"那天还没勾"，表现为勾上又自己回退。
// 不晚于今天：未来日期页面上勾仍记今天（不可能提前完成）。
const recordDateFor = (asOfDate?: string) => {
  const today = todayKey();
  return asOfDate && asOfDate < today ? asOfDate : today;
};
// 某天完成的时间戳：今天用真实时刻；过去日取当天本地 12:00——toLocalDateKey 换算回来必须落在同一天，
// 取零点附近的时刻在时区换算时有跨日风险
const completionStampFor = (dateKey: string, nowIso: string) =>
  dateKey === toLocalDateKey(nowIso) ? nowIso : new Date(`${dateKey}T12:00:00`).toISOString();

// "那天还欠着"的展示副本：status 覆盖为 todo，checklist 按 completedDate 回放到那一天。
// 演进：08-16 只覆盖 status → 历史日"未勾选但 5/5"自相矛盾；09-12 改成 checklist 一刀切未勾选 →
// 历史日全是 0/N，用户要的是"哪天勾的哪天起显示完成"。现在小项带 completedDate（09-19），
// 看某天时 completedDate <= 当天 的显示已勾，之后才勾的显示未勾。
// 老数据兜底：没有 completedDate 的小项（历史遗留，真实完成日拿不到）按未勾处理，不回填假日期。
// 完成当天不走这条，显示真实状态。纯展示层，不写库（R3）。
const checklistAsOf = (items: ChecklistItem[] | undefined, date: string) =>
  items?.map((item) => ({ ...item, done: item.done && !!item.completedDate && item.completedDate <= date }));

/** 重复类整体勾完成/取消时，同步这一天的小项（只动这一天的，别的日子勾的不动） */
async function stampOccurrenceChecklist(taskId: string, day: string, done: boolean): Promise<void> {
  await db.transaction("rw", db.tasks, async () => {
    const task = await db.tasks.get(taskId);
    if (!task?.checklistItems?.length) return;
    let changed = false;
    const items = task.checklistItems.map((item) => {
      if (done) {
        if (item.done && item.completedDate === day) return item;
        changed = true;
        return { ...item, done: true, completedDate: day };
      }
      if (item.completedDate !== day) return item;
      changed = true;
      return { ...item, done: false, completedDate: undefined };
    });
    if (changed) await db.tasks.update(taskId, { checklistItems: items, updatedAt: new Date().toISOString() });
  });
}

/**
 * 只改这一次（TASK_11）：挪过 / 改过时间的那一次的展示副本。时间换成改后的（没改时间就用系列的），
 * originalStartTime 留着显示“原 16:00”。小项按原定日期那一次记（勾选写在同一行上）。纯展示，不写库（R3）。
 */
function rescheduledDisplay(task: Task, row: TaskOccurrenceStatus): TaskDisplay {
  const { startTime: originalStartTime, endTime: originalEndTime } = seriesTimeOn(task, row.occurrenceDate);
  const startTime = row.overrideStartTime ?? originalStartTime;
  const endTime = row.overrideStartTime ? row.overrideEndTime : originalEndTime;
  return {
    ...task, startTime, time: startTime, endTime,
    checklistItems: checklistOnDay(task.checklistItems, row.occurrenceDate),
    status: occurrenceDoneStatus(row.status) as TaskStatus,
    occurrenceDate: row.occurrenceDate, occurrenceStatus: row.status, overrideDate: actualDateOf(row), overrideNote: row.overrideNote,
    rescheduled: true, originalStartTime, originalEndTime,
  };
}

const asStillOwed = (task: Task, date: string): TaskDisplay => ({
  ...task,
  status: "todo",
  checklistItems: checklistAsOf(task.checklistItems, date),
});

async function dateLimitFor(task: Task, allTasks: Task[]) {
  if (!task.parentTaskId) return undefined;
  const parent = allTasks.find((item) => item.id === task.parentTaskId);
  if (!parent) return undefined;
  if (parent.assignmentWindow) return parent.assignmentWindow.endDate;
  if (task.allocationWeekStart) return getWeekEndKey(task.allocationWeekStart);
  if (parent.weekStart) return getWeekEndKey(parent.weekStart);
  return undefined;
}

// 子任务全部完成即父任务完成，与父任务自身的时间窗口（周目标/作业周期）是否到期无关；
// 子任务只要有一个被取消勾选，父任务也跟着退回未完成，避免"显示已完成但子任务其实没做完"的假象。
async function syncParentCompletion(childTaskId: string): Promise<string | undefined> {
  const child = await db.tasks.get(childTaskId);
  if (!child?.parentTaskId) return undefined;
  const parent = await db.tasks.get(child.parentTaskId);
  // R1：occurrence 类任务本体不写完成状态，即使未来它有子任务也不能在这里联动置 done
  if (!parent || parent.deletedAt || isOccurrenceSchedule(parent)) return undefined;
  const siblings = (await db.tasks.where("parentTaskId").equals(parent.id).toArray()).filter(isActiveTask);
  if (!siblings.length) return undefined;
  const allDone = siblings.every((sibling) => sibling.status === "done");
  if (allDone === (parent.status === "done")) return undefined;
  const now = new Date().toISOString();
  // 父任务完成日 = 最后一个子任务的完成日（子任务可能是在过去某天的页面上补勾的，不用实际点的时刻）
  const latestChild = siblings.map((sibling) => sibling.completedAt).filter((value): value is string => !!value).sort().at(-1);
  await db.tasks.update(parent.id, { status: allDone ? "done" : "todo", completedAt: allDone ? latestChild ?? now : undefined, updatedAt: now });
  return parent.id;
}

async function recomputeStatusFromChecklist(taskId: string, beforeSnapshot?: Task): Promise<{ task?: Task; parentId?: string }> {
  const task = await db.tasks.get(taskId);
  if (!task || task.deletedAt || isOccurrenceSchedule(task)) return { task };
  const items = task.checklistItems ?? [];
  if (!items.length) return { task, parentId: await syncParentCompletion(taskId) };
  const allDone = items.every((item) => item.done);
  const status: TaskStatus = allDone ? "done" : task.status === "done" ? "todo" : task.status;
  const now = new Date().toISOString();
  // 小项驱动的整体完成：完成日 = 最后一个小项的完成日。过去日补勾时它早于今天，
  // 若仍记 now，回放会出现"小项全勾、整体却未完成"。即使 status 没变（已完成的任务在更早的
  // 那天页面上被重新补勾），完成日也要跟着挪；已对齐则保留原时间戳不改动。
  // 老数据小项都没有 completedDate：沿用原规则（变 done 时记 now，已 done 保持原值）。
  let completedAt = status === "done" ? task.completedAt : undefined;
  if (status === "done") {
    const latest = items.map((item) => item.completedDate).filter((d): d is string => !!d).sort().at(-1);
    if (latest) {
      if (task.status !== "done" || !task.completedAt || toLocalDateKey(task.completedAt) !== latest) completedAt = completionStampFor(latest, now);
    } else if (task.status !== "done") completedAt = now;
  }
  if (status !== task.status || completedAt !== task.completedAt) {
    await db.tasks.update(taskId, { status, completedAt, updatedAt: now });
    if (status !== task.status) await writeLog(status === "done" ? "complete" : "uncomplete", "task", { entityId: task.id, entityTitle: task.title, beforeSnapshot: beforeSnapshot ?? task, afterSnapshot: { status, checklistItems: items } });
  }
  const parentId = await syncParentCompletion(taskId);
  return { task: await db.tasks.get(taskId), parentId };
}

export const taskRepository = {
  /** 读取库里的任务本体（不含任何按天展示的覆盖），编辑表单用它做基准 */
  async getTask(id: string): Promise<Task | undefined> { return db.tasks.get(id); },

  async listAll() { return (await db.tasks.toArray()).filter((task) => isActiveTask(task) && task.mainCategory !== "readingPlan").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)); },

  async getTasksForDate(date: string, options?: { forCalendar?: boolean }): Promise<TaskDisplay[]> {
    const [allTasks, occurrences] = await Promise.all([db.tasks.toArray(), db.taskOccurrenceStatuses.toArray()]);
    const tasks = allTasks.filter(isActiveTask);
    const byTaskAndDate = new Map(occurrences.map((item) => [`${item.taskId}:${item.occurrenceDate}`, item]));
    const paused = createTravelPauseCheck(tasks, occurrences);
    const result: TaskDisplay[] = [];

    for (const task of tasks) {
      if (task.mainCategory === "readingPlan" || !task.childVisible || (options?.forCalendar && (task.calendarVisibility === "hide" || task.status === "cancelled" || !isCalendarPlanTask(task))) || task.timeType === "weekGoal" || task.timeType === "monthGoal" || task.timeType === "assignmentWindow") continue;
      // 今日页：dateRange 任务完成后，完成日之后不再出现；月历例外——旅游等跨天安排要显示完整区间
      if (!options?.forCalendar && task.status === "done" && task.timeType === "dateRange" && task.completedAt && date > toLocalDateKey(task.completedAt)) continue;
      if (isOccurrenceSchedule(task)) {
        const pendingDate = findPendingOccurrenceDate(task, date, byTaskAndDate, paused);
        if (pendingDate) {
          const occurrence = byTaskAndDate.get(`${task.id}:${pendingDate}`);
          result.push({ ...task, checklistItems: checklistOnDay(task.checklistItems, pendingDate), status: occurrence?.status as TaskStatus ?? "todo", occurrenceDate: pendingDate, occurrenceStatus: occurrence?.status ?? "todo", overrideDate: occurrence?.overrideDate, overrideNote: occurrence?.overrideNote, rolledFromDate: pendingDate });
        } else if (scheduleOccursOn(task, date)) {
          const occurrence = byTaskAndDate.get(`${task.id}:${date}`);
          // 挪过的那一次（含同一天改时间）不在这里出，由下面按实际日期统一给出
          if (occurrence?.status !== "cancelled" && !isRescheduled(occurrence)) {
            result.push({ ...task, checklistItems: checklistOnDay(task.checklistItems, date), status: occurrence?.status as TaskStatus ?? "todo", occurrenceDate: date, occurrenceStatus: occurrence?.status ?? "todo", overrideDate: occurrence?.overrideDate, overrideNote: occurrence?.overrideNote });
          }
        } else if (!options?.forCalendar && task.allowRollover && task.rolloverMode === "autoNextDay") {
          // 顺延来的那一次在今天做完了，而今天既没有自己的排期、也没有别的欠账：
          // findPendingOccurrenceDate 只找未完成的、scheduleOccursOn 只认排期日，两条路都不命中，
          // 任务会从今日页整条消失。已完成的事实必须能在完成那天找到——与 singleDate 的
          // rolledOverCompletedLate 同一原则（2026-09-12）。
          const settled = occurrences.find((o) => o.taskId === task.id && o.status === "done" && !isRescheduled(o) && o.occurrenceDate < date && !!o.completedAt && toLocalDateKey(o.completedAt) === date);
          if (settled) result.push({ ...task, checklistItems: checklistOnDay(task.checklistItems, settled.occurrenceDate), status: "done", occurrenceDate: settled.occurrenceDate, occurrenceStatus: "done", overrideDate: settled.overrideDate, overrideNote: settled.overrideNote, rolledFromDate: settled.occurrenceDate });
        }
      } else if (scheduleOccursOn(task, date)) {
        // dateRange 整体任务只有一个 status 字段（R6：不产生逐日 occurrence），完成后窗口内
        // 早于实际完成日的那些天不该跟着显示"已完成"——展示层按日覆盖，不写库（R3）。
        // 月历例外（forCalendar）：旅游等跨天安排要整块高亮，维持原有"整体完成"视觉不变。
        if (!options?.forCalendar && task.timeType === "dateRange" && task.status === "done" && task.completedAt && date < toLocalDateKey(task.completedAt)) {
          result.push(asStillOwed(task, date));
        } else if (!options?.forCalendar && completedAfterDate(task)) {
          // 原定日当天并没做完（完成日更晚——顺延中做完或逾期区补完），显示未完成；已完成归到 completedAt 那天
          result.push(asStillOwed(task, date));
        } else if (!options?.forCalendar && unfinished(task.status) && date < todayKey()) {
          // 还没整体做完的任务翻历史日：小项也按当天回放（今天看的是实时状态，不过滤——
          // 老数据小项没有 completedDate，过滤会把今天的真实勾选也抹掉）
          result.push({ ...task, checklistItems: checklistAsOf(task.checklistItems, date) });
        } else {
          result.push(task);
        }
      }

      if (task.timeType === "singleDate" && task.date && task.date < date && date <= todayKey() && task.allowRollover && task.rolloverMode === "autoNextDay") {
        const completedKey = !options?.forCalendar && rolledOverCompletedLate(task) ? toLocalDateKey(task.completedAt!) : undefined;
        if (completedKey) {
          // 完成当天照实显示已完成（不受 dateLimitFor 限制——已完成的事实必须能在完成那天找到）；
          // 完成日之前的顺延日仍显示未完成（展示层覆盖，不写库，R3）；完成日之后不再出现。
          if (date === completedKey) result.push({ ...task, rolledFromDate: task.date });
          else if (date < completedKey) {
            const limit = await dateLimitFor(task, tasks);
            if (!limit || date <= limit) result.push({ ...asStillOwed(task, date), rolledFromDate: task.date });
          }
        } else if (unfinished(task.status)) {
          const limit = await dateLimitFor(task, tasks);
          // 进行中的顺延任务翻历史日同样按天回放小项；今天看实时状态
          const replay = !options?.forCalendar && date < todayKey();
          if (!limit || date <= limit) result.push({ ...task, checklistItems: replay ? checklistAsOf(task.checklistItems, date) : task.checklistItems, rolledFromDate: task.date });
        }
      }

      // 非顺延的单日任务（逾期保留等）晚于原定日才补完：完成当天照实显示在已完成里。
      // 顺延任务上面那段已处理；这里补的是"在逾期区补完后，完成当天整条消失"的缺口（2026-09-28）
      if (!options?.forCalendar && completedAfterDate(task) && !rolledOverCompletedLate(task) && date === toLocalDateKey(task.completedAt!)) {
        result.push(task);
      }
    }

    // 只改这一次（TASK_11）：改过日期或时间的那一次，按实际日期、改后的时间出；完成状态照这一行的 status
    // （以前用 status=postponed 当标记，一勾完成就跑回原日期，2026-12-02 修）。
    // 原定日期不在系列起止范围内了（系列结束、改了开始日期）就不出；只是改了星期几的照旧出。
    for (const occurrence of occurrences) {
      if (!isRescheduled(occurrence) || actualDateOf(occurrence) !== date) continue;
      const task = tasks.find((item) => item.id === occurrence.taskId);
      if (!task || task.mainCategory === "readingPlan" || !task.childVisible || !isOccurrenceSchedule(task) || !withinSeries(task, occurrence.occurrenceDate)) continue;
      if (options?.forCalendar && (task.calendarVisibility === "hide" || task.status === "cancelled" || !isCalendarPlanTask(task))) continue;
      result.push(rescheduledDisplay(task, occurrence));
    }

    const unique = new Map<string, TaskDisplay>();
    result.forEach((task) => {
      const shown = task.timeHistory?.length && task.occurrenceDate && !task.rescheduled
        ? { ...task, ...seriesTimeOn(task, task.occurrenceDate) } : task;
      unique.set(`${task.id}:${task.occurrenceDate ?? task.date ?? date}`, shown);
    });
    return [...unique.values()].filter((task) => task.status === "done" || !paused(task, date)).sort(taskSort);
  },

  /**
   * 只改这一次（TASK_11）：原定在这一天、挪去了别的日子的那几次。今日页原来那天只留一行浅灰字
   * “已挪到 12/4 周四 14:00”，不进任务列表、不计数、不能勾。系列改了星期几、这一天不再排课的不出。
   */
  async getMovedAwayForDate(date: string): Promise<MovedAwayOccurrence[]> {
    const [allTasks, occurrences] = await Promise.all([db.tasks.toArray(), db.taskOccurrenceStatuses.where("occurrenceDate").equals(date).toArray()]);
    const tasks = new Map(allTasks.filter(isActiveTask).map((task) => [task.id, task]));
    return occurrences.flatMap((row) => {
      if (!isRescheduled(row) || actualDateOf(row) === date) return [];
      const task = tasks.get(row.taskId);
      if (!task || task.mainCategory === "readingPlan" || !task.childVisible || !isOccurrenceSchedule(task) || !scheduleOccursOn(task, date)) return [];
      return [{ task, occurrenceDate: date, toDate: actualDateOf(row), toStartTime: row.overrideStartTime ?? seriesTimeOn(task, date).startTime }];
    }).sort((a, b) => taskSort(a.task, b.task));
  },

  /**
   * 今日页"本周计划"区里已经做完的（2026-11-17）：几天内做完的作业在这一天之前就做完了、这一天仍在它的日期范围内。
   * getTasksForDate 只在完成那天显示已完成，之后几天不再出现；本周计划要让孩子看到"这周的作业哪些已经做完"。
   * 完成当天的那条仍由 getTasksForDate 给出，这里不重复。规则与 isWeekPlanTask 一致（不含"其他安排"、学校作业）。
   */
  async getWeekPlanDone(date: string): Promise<TaskDisplay[]> {
    const tasks = (await db.tasks.toArray()).filter(isActiveTask);
    return tasks.filter((task) => task.mainCategory !== "readingPlan" && task.mainCategory !== "temporary" && task.mainCategory !== "school" && task.childVisible
      && task.timeType === "dateRange" && task.status === "done" && !!task.completedAt && !!task.startDate && !!task.endDate
      && task.startDate <= date && date <= task.endDate && toLocalDateKey(task.completedAt) < date)
      .sort(taskSort);
  },

  /** 今日页"本周计划"里的每周几次：这一周在有效期内、没取消、在今日清单显示的 */
  async getWeeklyTimes(date: string): Promise<TaskDisplay[]> {
    const tasks = (await db.tasks.toArray()).filter(isActiveTask);
    // 这一天之前就结束了的不取（改成别的类型后被停掉的那条，同一周里后几天不再出现；按周一取时仍在，本周条照算它的记录）
    return tasks.filter((task) => isWeeklyTimes(task) && task.mainCategory !== "readingPlan" && task.childVisible && task.status !== "cancelled" && weeklyTimesActiveIn(task, date)
      && (!task.endDate || task.endDate >= date))
      .sort(taskSort);
  },

  async getOverdueTasks(date: string): Promise<TaskDisplay[]> {
    const allTasks = await db.tasks.toArray();
    const tasks = allTasks.filter(isActiveTask);
    const parents = new Map(tasks.map((task) => [task.id, task]));
    return tasks.filter((task) => {
      if (task.mainCategory === "readingPlan" || !task.childVisible || !unfinished(task.status)) return false;
      // 几天内做完（dateRange）过了最后一天还没做完：进逾期区，直到做完（2026-11-13）。
      // 以前它既不顺延也不进逾期，过了截止日就从今日页消失。选了"当天没做就算了"的照旧不提醒；
      // "其他安排"（旅游、休闲、考试比赛等）是一段时间的安排而不是要做完的作业，过了就过了，不进逾期。
      if (task.timeType === "dateRange") return task.mainCategory !== "temporary" && !!task.endDate && task.endDate < date && task.rolloverMode !== "skipIfMissed";
      if (task.timeType !== "singleDate" || !task.date || task.date >= date) return false;
      if (task.rolloverMode === "keepOverdue") return true;
      const parent = task.parentTaskId ? parents.get(task.parentTaskId) : undefined;
      return task.rolloverMode === "autoNextDay" && !!parent?.assignmentWindow && parent.assignmentWindow.endDate < date;
    })
      .map((task) => ({ ...task, status: "overdue" as const, rolledFromDate: dueDateOf(task) }))
      .sort(taskSort);
  },

  async getCourseStatistics(startDate: string, endDate: string) {
    const [allTasks, occurrences] = await Promise.all([db.tasks.toArray(), db.taskOccurrenceStatuses.toArray()]);
    const tasks = allTasks.filter((task) => isActiveTask(task) && isCourseTask(task) && task.status !== "cancelled");
    const days = eachDayOfInterval({ start: parseISO(startDate), end: parseISO(endDate) }).map(toDateKey);
    const occurrenceMap = new Map(occurrences.map((item) => [`${item.taskId}:${item.occurrenceDate}`, item]));
    const counts = new Map<string, { group: string; label: string; count: number }>();
    const addCourse = (task: Task) => {
      const group = task.mainCategory === "interestClass" ? "兴趣班" : task.subCategory === "chinese" ? "语文" : task.subCategory === "math" ? "数学" : task.subCategory === "english" ? "英语" : "其他";
      const label = task.title.trim() || subCategoryLabel(task.mainCategory, task.subCategory);
      const key = `${group}:${label}`;
      const current = counts.get(key) ?? { group, label, count: 0 };
      current.count += 1;
      counts.set(key, current);
    };
    tasks.forEach((task) => days.forEach((day) => {
      if (!scheduleOccursOn(task, day)) return;
      const occurrence = isOccurrenceSchedule(task) ? occurrenceMap.get(`${task.id}:${day}`) : undefined;
      if (occurrence?.status === "cancelled" || isRescheduled(occurrence)) return;
      addCourse(task);
    }));
    // 挪过的那一次按实际上课那天算（跨周、跨月挪的算在挪到的那一周 / 月），做没做完都算一次，和排课一样
    occurrences.filter((item) => isRescheduled(item) && actualDateOf(item) >= startDate && actualDateOf(item) <= endDate).forEach((item) => {
      const task = tasks.find((value) => value.id === item.taskId);
      if (task && isOccurrenceSchedule(task) && withinSeries(task, item.occurrenceDate)) addCourse(task);
    });
    const groupOrder = ["语文", "数学", "英语", "兴趣班", "其他"];
    const items = [...counts.values()].sort((a, b) => groupOrder.indexOf(a.group) - groupOrder.indexOf(b.group) || a.label.localeCompare(b.label, "zh-CN"));
    return { startDate, endDate, items, total: items.reduce((sum, item) => sum + item.count, 0) };
  },

  async create(draft: TaskDraft): Promise<TaskWriteResult> {
    const now = new Date().toISOString();
    const normalized = normalizeDraft(draft);
    // 表单可直接以 done 状态新建：与 update 同规则联动 completedAt，避免 done 无 completedAt 的脏数据
    if (normalized.status === "done" && !normalized.completedAt) normalized.completedAt = now;
    // 打卡生效起点：新建即勾选"计入打卡"时记当天（本地日），历史欠账保护
    if (normalized.enableStreak === true && !normalized.streakStartDate) normalized.streakStartDate = todayKey();
    const task: Task = sanitizeTaskWrite({ ...normalized, id: makeId(), createdAt: now, updatedAt: now });
    await db.transaction("rw", db.tasks, db.activityLogs, async () => {
      await db.tasks.add(task);
      await writeLog("create", "task", { entityId: task.id, entityTitle: task.title, afterSnapshot: task });
    });
    // 本地写入即视为已同步（本地模式无云端概念）；云端模式由 cloudRepository 覆盖 synced
    return { task, synced: true };
  },

  async update(id: string, changes: Partial<TaskDraft>): Promise<TaskWriteResult> {
    const existing = await db.tasks.get(id);
    if (!existing) throw new Error("找不到要更新的任务");
    const now = new Date().toISOString();
    const merged = { ...existing, ...changes, id, updatedAt: now };
    // 整个系列只有在改了时间时才统一历史。改备注、续期等保留库里的分段。
    merged.timeHistory = merged.startTime !== existing.startTime || merged.endTime !== existing.endTime
      ? undefined : existing.timeHistory;
    // R1 一致性：status 变化时联动 completedAt——变 done 补齐、从 done 退出清除，
    // 否则表单改状态会产出 done 无 completedAt / todo 带残留 completedAt 的脏数据
    if (changes.status && changes.status !== existing.status) {
      if (changes.status === "done") merged.completedAt = now;
      else if (existing.status === "done") merged.completedAt = undefined;
    }
    // 打卡生效起点：勾上"计入打卡"记当天（本地日），重勾更新为新起点；
    // 取消时保留起点（历史月历可回看，2026-07-18 重构）。用户不手填、表单不暴露。
    if (Object.prototype.hasOwnProperty.call(changes, "enableStreak") && changes.enableStreak === true && existing.enableStreak !== true) {
      merged.streakStartDate = todayKey();
    }
    const task = sanitizeTaskWrite(merged, existing.status);
    const checklistChanged = Object.prototype.hasOwnProperty.call(changes, "checklistItems");
    let result = task;
    await db.transaction("rw", db.tasks, db.activityLogs, async () => {
      await db.tasks.put(task);
      await writeLog("edit", "task", { entityId: id, entityTitle: task.title, beforeSnapshot: existing, afterSnapshot: task });
      if (checklistChanged) result = (await recomputeStatusFromChecklist(id, existing)).task ?? task;
    });
    return { task: result, synced: true };
  },

  /**
   * 撤回专用：把任务整体覆盖为给定快照（通常是某条操作记录的 beforeSnapshot），精确复原。
   * 不走 update() 的"改 status 顺带联动 completedAt"智能推断——那是给表单编辑用的默认规则，
   * 撤回要的是恢复到当时的真实字段值（含 completedAt），两者语义冲突，必须分开一条路径。
   */
  async restoreSnapshot(id: string, snapshot: Task): Promise<TaskWriteResult> {
    const existing = await db.tasks.get(id);
    if (!existing) throw new Error("找不到要恢复的任务");
    const now = new Date().toISOString();
    const task = sanitizeTaskWrite({ ...snapshot, id, createdAt: snapshot.createdAt ?? existing.createdAt, updatedAt: now }, existing.status);
    await db.transaction("rw", db.tasks, db.activityLogs, async () => {
      await db.tasks.put(task);
      await writeLog("edit", "task", { entityId: id, entityTitle: task.title, beforeSnapshot: existing, afterSnapshot: task });
    });
    return { task, synced: true };
  },

  // 「结束」长期重复任务：把 recurrence.endDate 设为结束当天的前一天，使当天起不再排期，
  // 但任务本体不删、历史 occurrence 完整保留、统计月历卡片继续可见（区别于 remove 的软删）。
  // 走 update 入口，自动继承 endDate 镜像（sanitizeTaskWrite 把 task.endDate 一并同步）与云端上传。
  async endRecurring(id: string, today: string = todayKey()): Promise<TaskWriteResult> {
    const task = await db.tasks.get(id);
    if (!task) throw new Error("找不到要结束的任务");
    const yesterday = toDateKey(addDays(parseISO(today), -1));
    // 每周几次：结束日记到昨天，今天起不再出现；以前记的次数、积分都保留（2026-11-30）
    if (isWeeklyTimes(task)) return this.update(id, { endDate: task.endDate && task.endDate < yesterday ? task.endDate : yesterday });
    if (!task.recurrence) throw new Error("该任务不是重复任务，无法结束");
    return this.update(id, { recurrence: { ...task.recurrence, endDate: yesterday } });
  },

  /**
   * 把重复任务改成每周几次（2026-11-17）。不在原任务上改类型：原任务的排期和单日完成记录是今日页历史、
   * 打卡月历的依据，原地改成 weeklyTimes 后这些都读不到了（数据还在，但今日页往回翻和打卡历史都没了）。
   * 做法：原任务今天起不再安排（排期截到昨天，历史全部保留）；另建一条每周几次从今天开始——
   * 原任务打过卡的，新任务接上同一个打卡项目（habitKey）；今天已经勾过的那一次记进新任务今天的次数。
   * 原任务还没开始过（起点在今天及以后、也没有任何单日记录）时直接原地改。
   * 返回新的（或原地改好的）任务，ended 是被停掉的原任务。
   */
  async convertToWeeklyTimes(id: string, draft: TaskDraft, today: string = todayKey()): Promise<TaskWriteResult & { ended?: Task }> {
    const old = await db.tasks.get(id);
    if (!old || !isOccurrenceSchedule(old) || draft.timeType !== "weeklyTimes") return this.update(id, draft);
    const occurrences = await db.taskOccurrenceStatuses.where("taskId").equals(id).toArray();
    const start = old.recurrence?.startDate ?? old.startDate ?? (old.specificDates?.length ? [...old.specificDates].sort()[0] : undefined);
    if (!(start && start < today) && occurrences.length === 0) return this.update(id, draft);

    const yesterday = toDateKey(addDays(parseISO(today), -1));
    const cut = (date?: string) => (date && date < yesterday ? date : yesterday);
    const endChanges: Partial<TaskDraft> = ["dailyRecurring", "weeklyRecurring"].includes(old.schedulePattern ?? "") && old.recurrence
      ? { recurrence: { ...old.recurrence, endDate: cut(old.recurrence.endDate) } }
      : old.schedulePattern === "specificDates"
        ? { specificDates: (old.specificDates ?? []).filter((date) => date <= yesterday) }
        : { endDate: cut(old.endDate) };
    const { task: ended } = await this.update(id, endChanges);

    const doneToday = occurrences.some((o) => o.occurrenceDate === today && o.status === "done");
    const tracked = old.enableStreak === true || !!old.streakStartDate;
    const { task } = await this.create({
      ...draft,
      recurrence: undefined, schedulePattern: "singleDate", specificDates: undefined, rangeWeekdays: undefined, date: undefined,
      startDate: draft.startDate && draft.startDate > today ? draft.startDate : today,
      weeklyLog: doneToday ? { [today]: 1 } : undefined,
      habitKey: tracked ? old.habitKey ?? old.id : undefined,
      enableStreak: old.enableStreak === true ? true : undefined,
      streakStartDate: old.enableStreak === true ? today : undefined,
      status: "todo", completedAt: undefined,
    });
    return { task, ended, synced: true };
  },

  /**
   * 反方向：每周几次改成别的类型（2026-11-17）。原地改类型的话以前记的次数（weeklyLog）就读不到了，
   * 本周条和打卡里的历史跟着消失。有记录时：原任务结束日记到昨天（记录全部保留，本周条和打卡照算），
   * 另建一条新类型的任务；打过卡的接上同一个打卡项目。重复类的新任务从今天开始。没有任何记录时直接原地改。
   */
  async convertFromWeeklyTimes(id: string, draft: TaskDraft, today: string = todayKey()): Promise<TaskWriteResult & { ended?: Task }> {
    const old = await db.tasks.get(id);
    if (!old || !isWeeklyTimes(old) || draft.timeType === "weeklyTimes" || !old.weeklyLog || Object.keys(old.weeklyLog).length === 0) return this.update(id, draft);
    const yesterday = toDateKey(addDays(parseISO(today), -1));
    const { task: ended } = await this.update(id, { endDate: old.endDate && old.endDate < yesterday ? old.endDate : yesterday });
    const tracked = old.enableStreak === true || !!old.streakStartDate;
    const { task } = await this.create({
      ...draft,
      weeklyQuota: undefined, weeklyLog: undefined, practicePoints: undefined, practiceExtraScores: undefined,
      recurrence: draft.recurrence ? { ...draft.recurrence, startDate: draft.recurrence.startDate > today ? draft.recurrence.startDate : today } : draft.recurrence,
      habitKey: tracked ? old.habitKey ?? old.id : undefined,
      enableStreak: old.enableStreak === true ? true : undefined,
      streakStartDate: old.enableStreak === true ? today : undefined,
    });
    return { task, ended, synced: true };
  },

  // 「延长周期」：只改 recurrence.endDate（连带镜像的 task.endDate），任务本体、
  // streakStartDate、历史 occurrence 完全不动，排期自然延续——不创建任何新任务，
  // 从根上替代"到期后手动新建同名任务续期"这种会产生打卡孤儿数据的做法。
  // newEndDate 为空表示改成不限期；非空必须 >= today，否则等价于误操作"结束"。
  async extendRecurring(id: string, newEndDate: string | undefined, today: string = todayKey()): Promise<TaskWriteResult> {
    const task = await db.tasks.get(id);
    if (!task) throw new Error("找不到要延长的任务");
    // 每周几次：去掉结束日，每周照常出现（不设结束日）
    if (isWeeklyTimes(task)) return this.update(id, { endDate: undefined });
    if (!task.recurrence) throw new Error("该任务不是重复任务，无法延长");
    if (newEndDate && newEndDate < today) throw new Error("延长的结束日期不能早于今天");
    return this.update(id, { recurrence: { ...task.recurrence, endDate: newEndDate } });
  },

  async copyToDate(id: string, date: string) {
    const source = await db.tasks.get(id);
    if (!source) throw new Error("找不到要复制的任务");
    const now = new Date().toISOString();
    const copy: Task = sanitizeTaskWrite({
      ...source, id: makeId(), timeType: "singleDate", schedulePattern: "singleDate", date,
      ...seriesTimeOn(source, date),
      startDate: undefined, endDate: undefined, weekStart: undefined, month: undefined, recurrence: undefined,
      specificDates: undefined, rangeWeekdays: undefined, assignmentWindow: undefined, weeklyQuota: undefined,
      parentTaskId: undefined, allocationWeekStart: undefined, sessionIndex: undefined, status: "todo",
      completedAt: undefined, actualMinutes: undefined,
      // 复制出的任务不继承打卡身份：源任务若是打卡项目，副本被强制成 singleDate 后
      // 不再是 recurring，enableStreak 残留会变成"月历有卡但管理弹窗看不到"的孤儿
      enableStreak: undefined, streakStartDate: undefined, habitKey: undefined, dayNotes: undefined, weeklyLog: undefined, practicePoints: undefined, practiceExtraScores: undefined,
      checklistItems: source.checklistItems?.map((item, index) => ({ ...item, id: makeId(), done: false, completedDate: undefined, sortOrder: index, actualMinutes: undefined })),
      createdAt: now, updatedAt: now,
    });
    await db.transaction("rw", db.tasks, db.activityLogs, async () => {
      await db.tasks.add(copy);
      await writeLog("create", "task", { entityId: copy.id, entityTitle: copy.title, afterSnapshot: copy });
    });
    return copy;
  },

  async listPlanPeriods() { return db.planPeriods.orderBy("startDate").toArray(); },

  async createPlanPeriod(input: Omit<PlanPeriod, "id" | "createdAt" | "updatedAt">) {
    const now = new Date().toISOString();
    const period: PlanPeriod = { ...input, id: makeId(), createdAt: now, updatedAt: now };
    await db.transaction("rw", db.planPeriods, db.activityLogs, async () => {
      await db.planPeriods.add(period);
      await writeLog("createHoliday", "planPeriod", { entityId: period.id, entityTitle: period.name, afterSnapshot: period });
    });
    return period;
  },

  async updatePlanPeriod(id: string, changes: Partial<Omit<PlanPeriod, "id" | "createdAt" | "updatedAt">>) {
    const before = await db.planPeriods.get(id);
    const after = before ? { ...before, ...changes, updatedAt: new Date().toISOString() } : undefined;
    if (!after) return;
    await db.transaction("rw", db.planPeriods, db.activityLogs, async () => {
      await db.planPeriods.put(after);
      await writeLog("editHoliday", "planPeriod", { entityId: id, entityTitle: after.name, beforeSnapshot: before, afterSnapshot: after });
    });
  },

  /**
   * 删除假期：绑定它的任务改为"全部阶段"。返回被解绑的任务 id——云端包装层要把它们上传，
   * 且解绑必须刷新 updatedAt（R5 推论），否则下次拉取会被云端旧值（仍指向已删假期）覆盖回去。
   */
  async removePlanPeriod(id: string): Promise<string[]> {
    const before = await db.planPeriods.get(id);
    const now = new Date().toISOString();
    let affected: string[] = [];
    await db.transaction("rw", db.planPeriods, db.tasks, db.activityLogs, async () => {
      await db.planPeriods.delete(id);
      affected = (await db.tasks.where("planPeriodId").equals(id).primaryKeys()) as string[];
      await db.tasks.where("planPeriodId").equals(id).modify({ planPeriodId: undefined, applicablePeriodType: "all", updatedAt: now });
      await writeLog("deleteHoliday", "planPeriod", { entityId: id, entityTitle: before?.name, beforeSnapshot: before });
    });
    return affected;
  },

  // ── 课程库（TASK_02）。仿假期阶段，本地 CRUD + 操作日志。 ────────────────────
  async listCourses() { return db.courses.orderBy("sortOrder").toArray(); },

  async createCourse(input: Omit<Course, "id" | "createdAt" | "updatedAt">) {
    const now = new Date().toISOString();
    const course: Course = { ...input, id: makeId(), createdAt: now, updatedAt: now };
    await db.transaction("rw", db.courses, db.activityLogs, async () => {
      await db.courses.add(course);
      await writeLog("createCourse", "course", { entityId: course.id, entityTitle: course.name, afterSnapshot: course });
    });
    return course;
  },

  async updateCourse(id: string, changes: Partial<Omit<Course, "id" | "createdAt" | "updatedAt">>) {
    const before = await db.courses.get(id);
    const after = before ? { ...before, ...changes, updatedAt: new Date().toISOString() } : undefined;
    if (!after) return;
    await db.transaction("rw", db.courses, db.activityLogs, async () => {
      await db.courses.put(after);
      await writeLog("editCourse", "course", { entityId: id, entityTitle: after.name, beforeSnapshot: before, afterSnapshot: after });
    });
  },

  /** 删除课程：只清掉任务上的 courseId 绑定，保留任务本身。返回被解绑的任务 id（理由同 removePlanPeriod） */
  async removeCourse(id: string): Promise<string[]> {
    const before = await db.courses.get(id);
    const now = new Date().toISOString();
    let affected: string[] = [];
    await db.transaction("rw", db.courses, db.tasks, db.activityLogs, async () => {
      await db.courses.delete(id);
      affected = (await db.tasks.where("courseId").equals(id).primaryKeys()) as string[];
      await db.tasks.where("courseId").equals(id).modify({ courseId: undefined, updatedAt: now });
      await writeLog("deleteCourse", "course", { entityId: id, entityTitle: before?.name, beforeSnapshot: before });
    });
    return affected;
  },

  async remove(id: string) {
    const task = await db.tasks.get(id);
    if (!task || task.deletedAt) return;
    const now = new Date().toISOString();
    const info = deviceInfo();
    await db.transaction("rw", db.tasks, db.activityLogs, async () => {
      await db.tasks.update(id, { deletedAt: now, deletedByDevice: info.deviceLabel, deletedByActor: info.actorName, updatedAt: now });
      await db.tasks.where("parentTaskId").equals(id).modify({ deletedAt: now, deletedByDevice: info.deviceLabel, deletedByActor: info.actorName, updatedAt: now });
      await writeLog("delete", "task", { entityId: id, entityTitle: task.title, beforeSnapshot: task, afterSnapshot: { deletedAt: now } });
    });
  },

  async batchRemove(ids: string[]) {
    const uniqueIds = [...new Set(ids)];
    const tasks = (await db.tasks.bulkGet(uniqueIds)).filter((task): task is Task => !!task && !task.deletedAt);
    if (!tasks.length) return 0;
    const now = new Date().toISOString();
    const info = deviceInfo();
    await db.transaction("rw", db.tasks, db.activityLogs, async () => {
      await Promise.all(tasks.map((task) => db.tasks.update(task.id, { deletedAt: now, deletedByDevice: info.deviceLabel, deletedByActor: info.actorName, updatedAt: now })));
      await db.tasks.where("parentTaskId").anyOf(tasks.map((task) => task.id)).modify({ deletedAt: now, deletedByDevice: info.deviceLabel, deletedByActor: info.actorName, updatedAt: now });
      await writeLog("batchDelete", "task", { entityTitle: `批量删除 ${tasks.length} 项`, beforeSnapshot: tasks, afterSnapshot: { taskIds: tasks.map((task) => task.id), deletedAt: now } });
    });
    return tasks.length;
  },

  // 管理页拖拽排序：按数组顺序写 sortOrder=0..n-1。必须刷新 updatedAt（R5：
  // 不刷新会被下次 pull 按 LWW 相等覆盖回滚），云端上传由 cloudRepository 包装层负责
  async reorderTasks(ids: string[]): Promise<Task[]> {
    const existing = (await db.tasks.bulkGet(ids)).filter((task): task is Task => !!task && !task.deletedAt);
    if (!existing.length) return [];
    const now = new Date().toISOString();
    await db.transaction("rw", db.tasks, db.activityLogs, async () => {
      await Promise.all(ids.map((id, index) => db.tasks.update(id, { sortOrder: index, updatedAt: now })));
      await writeLog("edit", "task", { entityTitle: `拖拽排序 ${existing.length} 项`, beforeSnapshot: existing.map(({ id, sortOrder }) => ({ id, sortOrder })), afterSnapshot: { taskIds: ids } });
    });
    return (await db.tasks.bulkGet(ids)).filter((task): task is Task => !!task);
  },

  async restore(id: string) {
    const task = await db.tasks.get(id);
    if (!task?.deletedAt) return;
    await db.transaction("rw", db.tasks, db.activityLogs, async () => {
      await db.tasks.update(id, { deletedAt: undefined, deletedByDevice: undefined, deletedByActor: undefined, updatedAt: new Date().toISOString() });
      await writeLog("restore", "task", { entityId: id, entityTitle: task.title, beforeSnapshot: task });
    });
  },

  /**
   * asOfDate：今日页当前查看的日期——整体标记完成时记为那天完成（不晚于今天）。不传则记今天。
   * 重复类任务：完成记在被勾的那一次的 occurrence 行上；completedAt 也按 asOfDate 记（2026-11-21 用户定：今日页翻到哪天，勾的就算哪天做的，
   * 不按实际点的时刻）。否则顺延来的那一次会按点的那天出现在那天的"已完成"里。
   */
  async setDisplayStatus(task: TaskDisplay, status: TaskStatus, asOfDate?: string, onLocalWrite?: () => void): Promise<SyncResult> {
    // onLocalWrite：本地写入落库后调用一次，界面据此立刻刷新（云端包装层在这之后才开始上传）。
    // R1：按排期类型（而非展示字段）决定权威源——occurrence 类写单日状态表，其余写任务本体。
    // 被历史 bug 污染了 occurrenceDate 的非重复任务因此也能正确回到本体写入路径。
    if (isOccurrenceSchedule(task)) {
      if (!task.occurrenceDate) throw new Error("重复类任务缺少单日日期，无法记录完成状态");
      const result = await this.setOccurrence(task.id, task.occurrenceDate, status, undefined, undefined, asOfDate);
      // 整体勾完成 → 这一天的小项全部记为这天勾的；整体取消完成 → 清掉这一天勾的小项（别的日子勾的不动）。
      // 否则会出现"整体已完成、小项 0/2"。小项按天显示，见 checklistOnDay。
      if (status === "done" || status === "todo") await stampOccurrenceChecklist(task.id, task.occurrenceDate, status === "done");
      onLocalWrite?.();
      return result;
    }
    const before = await db.tasks.get(task.id);
    const now = new Date().toISOString();
    const recordDate = recordDateFor(asOfDate);
    let parentId: string | undefined;
    await db.transaction("rw", db.tasks, db.activityLogs, async () => {
      // checklistItems 必须以 before（刚查询的最新库内数据）为准，不能用调用方传入的 task 快照——
      // 否则计时器/手填实际用时落库后紧接着点整体完成，会被这里的旧快照覆盖回去，实际用时静默丢失（2026-07-19 修复回归）
      // 整体勾完成：已在记录日当天或更早勾过的小项保留原日期；还没勾的、之后才勾的一律记为记录日
      // （在那天页面上点整体完成＝声明"那天全做完了"）；老数据已勾无日期的不动，不编造日期。
      // 整体退回 todo：全部清空
      const stampedItems = before?.checklistItems?.map((item) => {
        if (status === "done") {
          if (item.done && (!item.completedDate || item.completedDate <= recordDate)) return item;
          return { ...item, done: true, completedDate: recordDate };
        }
        if (status === "todo") return { ...item, done: false, completedDate: undefined };
        return item;
      });
      await db.tasks.update(task.id, { status, completedAt: status === "done" ? completionStampFor(recordDate, now) : undefined, checklistItems: stampedItems, updatedAt: now });
      await writeLog(status === "done" ? "complete" : "uncomplete", "task", { entityId: task.id, entityTitle: task.title, beforeSnapshot: before, afterSnapshot: { status } });
      parentId = await syncParentCompletion(task.id);
    });
    onLocalWrite?.();
    return { parentId, synced: true };
  },

  /** 写某一天的记录（标题后的"记录"）。text 去首尾空格后为空即删除这天；返回写入后的任务 */
  async writeDayNote(taskId: string, date: string, text: string): Promise<Task | undefined> {
    const task = await db.tasks.get(taskId);
    if (!task) return undefined;
    const value = text.trim().slice(0, 200);
    const notes = { ...(task.dayNotes ?? {}) };
    if ((notes[date] ?? "") === value) return task;
    if (value) notes[date] = value;
    else delete notes[date];
    const changes = { dayNotes: Object.keys(notes).length > 0 ? notes : undefined, updatedAt: new Date().toISOString() };
    await db.tasks.update(taskId, changes);
    return { ...task, ...changes };
  },

  /** 每周几次：某天的数量加减 delta（记一次 +1、减一份 -1、取消那天 -那天数量）。不能记到今天之后；返回写入后的任务，没变化时返回 undefined。
   *  读改写放在一个事务里：连点加号时几次写入排队执行，不会互相覆盖少记 */
  async writeWeeklyLog(taskId: string, date: string, delta: number): Promise<Task | undefined> {
    return db.transaction("rw", db.tasks, async () => {
      const task = await db.tasks.get(taskId);
      if (!task || !isWeeklyTimes(task) || date > todayKey()) return undefined;
      const weeklyLog = applyWeeklyLog(task.weeklyLog, date, delta);
      if ((weeklyLog?.[date] ?? 0) === (task.weeklyLog?.[date] ?? 0)) return undefined;
      const changes = { weeklyLog, updatedAt: new Date().toISOString() };
      await db.tasks.update(taskId, changes);
      return { ...task, ...changes };
    });
  },

  async logWeeklyTime(taskId: string, date: string, delta: number, onLocalWrite?: () => void): Promise<boolean> {
    await this.writeWeeklyLog(taskId, date, delta);
    onLocalWrite?.();
    return true;
  },

  /** 本地模式：写完即同步完成。返回值与云端版一致（是否已同步） */
  async setDayNote(taskId: string, date: string, text: string, onLocalWrite?: () => void): Promise<boolean> {
    await this.writeDayNote(taskId, date, text);
    onLocalWrite?.();
    return true;
  },

  async saveActualMinutes(taskId: string, itemId: string | null, additionalMinutes: number): Promise<void> {
    const now = new Date().toISOString();
    const task = await db.tasks.get(taskId);
    if (!task) return;
    if (itemId) {
      const items = (task.checklistItems ?? []).map((item) =>
        item.id === itemId
          ? { ...item, actualMinutes: (item.actualMinutes ?? 0) + additionalMinutes }
          : item
      );
      await db.tasks.update(taskId, { checklistItems: items, updatedAt: now });
    } else {
      await db.tasks.update(taskId, {
        actualMinutes: (task.actualMinutes ?? 0) + additionalMinutes,
        updatedAt: now,
      });
    }
  },

  /**
   * opts.asOfDate：今日页当前查看的日期——勾上时记为那天完成（不晚于今天）。不传则记今天。
   * opts.done：用户想要的目标状态（界面上看到的状态取反）。不传则翻转库内状态。
   * 必须以"看到的"为准：历史日回放会把之后才勾的小项显示成未勾，用户在那天页面上点它是想"补记为那天完成"，
   * 若按库内状态（已勾）翻转，反而会把它取消掉。
   */
  async toggleChecklistItem(taskId: string, itemId: string, occurrenceDate?: string, opts?: { asOfDate?: string; done?: boolean }, onLocalWrite?: () => void): Promise<SyncResult> {
    // 这次读取只用来判断任务是否存在、走哪条分支（排期类型不会被勾选改变）。
    // 真正要改的小项数组必须在下面的读写事务里重新读（§3.4：基准用库内最新值）：
    // 两个小项几乎同时勾选时，若都拿事务外读到的同一份旧数组去改，后写的会把先写的那一勾覆盖掉。
    const snapshot = await db.tasks.get(taskId);
    if (!snapshot?.checklistItems) return { synced: true };
    const now = new Date().toISOString();
    const recordDate = recordDateFor(opts?.asOfDate);
    // completedDate 记"哪天勾的"（本地日期）：历史日展示按它过滤，取消勾选即清空
    const applyToggle = (current: ChecklistItem[]) => current.map((item) => {
      if (item.id !== itemId) return item;
      const target = opts?.done ?? !item.done;
      if (!target) return { ...item, done: false, completedDate: undefined };
      // 已在更早（或同一天）勾过的保持原样；之后才勾的、或老数据没日期的，改记为这一天
      if (item.done && item.completedDate && item.completedDate <= recordDate) return item;
      return { ...item, done: true, completedDate: recordDate };
    });
    let parentId: string | undefined;

    if (isOccurrenceSchedule(snapshot)) {
      // R1：重复类任务本体 status/completedAt 不动，完成状态只写 occurrence 表。
      // 小项按"这一次"的日期记：勾上记 completedDate = 单日日期，界面只把这一天勾的显示为已勾（checklistOnDay）。
      const day = occurrenceDate ?? recordDate;
      const toggleOnDay = (current: ChecklistItem[]) => current.map((item) => {
        if (item.id !== itemId) return item;
        const shownDone = item.done && item.completedDate === day;
        const target = opts?.done ?? !shownDone;
        if (target) return { ...item, done: true, completedDate: day };
        // 取消只清这一天勾的；别的日子勾的这一天本来就显示未勾，不动它
        return item.completedDate === day ? { ...item, done: false, completedDate: undefined } : item;
      });
      await db.transaction("rw", db.tasks, db.taskOccurrenceStatuses, db.activityLogs, async () => {
        const task = await db.tasks.get(taskId);
        if (!task?.checklistItems) return;
        const items = toggleOnDay(task.checklistItems);
        const allDone = items.every((item) => item.done && item.completedDate === day);
        await db.tasks.update(taskId, { checklistItems: items, updatedAt: now });
        if (occurrenceDate) {
          const id = `${taskId}:${occurrenceDate}`;
          const existing = await db.taskOccurrenceStatuses.get(id);
          // 挪过的那一次取消完成后记回 postponed（TASK_11：挪过的标记在 override 字段上，不随完成状态丢）
          const status: OccurrenceStatus = occurrenceWriteStatus(allDone ? "done" : existing?.status === "done" ? "todo" : existing?.status ?? "todo", isRescheduled(existing));
          // R2：patch 语义，保留 override 字段；completedAt 随 done 状态维护（统计完成日归因依赖）
          // 完成时刻按今日页查看的那天记（不晚于今天），不按实际点的时刻
          const completedAt = status === "done" ? (existing?.status === "done" ? existing.completedAt : completionStampFor(recordDate, now)) : undefined;
          await db.taskOccurrenceStatuses.put({ ...existing, id, taskId, occurrenceDate, status, completedAt, createdAt: existing?.createdAt ?? now, updatedAt: now });
          if (status !== (existing?.status ?? "todo")) await writeLog(status === "done" ? "complete" : "uncomplete", "taskOccurrence", { entityId: id, entityTitle: task.title, beforeSnapshot: existing, afterSnapshot: { status, checklistItems: items } });
        }
      });
      onLocalWrite?.();
      return { synced: true };
    }

    await db.transaction("rw", db.tasks, db.activityLogs, async () => {
      const task = await db.tasks.get(taskId);
      if (!task?.checklistItems) return;
      await db.tasks.update(taskId, { checklistItems: applyToggle(task.checklistItems), updatedAt: now });
      parentId = (await recomputeStatusFromChecklist(taskId, task)).parentId;
    });
    onLocalWrite?.();
    return { parentId, synced: true };
  },

  /**
   * 勾选上传后对齐云端小项（2026-12-12，云端包装层调用）：勾一项只上传那一项，再把云端这个任务的
   * 全部小项读回来写进本地——别的设备勾的、删的、加的都对上。keepLocal 里的小项（本机还有没传完的勾选）
   * 保留本地值。小项变了就按合并后的小项重算完成状态：普通任务算本体，重复任务算 occurrenceDate 那一次。
   * 返回合并后的任务和需要跟着上传的父任务 id；小项没变化时不写库。
   */
  async mergeCloudChecklist(taskId: string, cloudItems: ChecklistItem[], keepLocal: Set<string>, occurrenceDate?: string): Promise<{ task?: Task; parentId?: string; changed: boolean }> {
    let parentId: string | undefined;
    let changed = false;
    await db.transaction("rw", db.tasks, db.taskOccurrenceStatuses, db.activityLogs, async () => {
      const task = await db.tasks.get(taskId);
      if (!task || task.deletedAt) return;
      const local = task.checklistItems ?? [];
      const localById = new Map(local.map((item) => [item.id, item]));
      const cloudIds = new Set(cloudItems.map((item) => item.id));
      const merged = [
        ...cloudItems.map((item) => (keepLocal.has(item.id) && localById.has(item.id) ? localById.get(item.id)! : item)),
        ...local.filter((item) => !cloudIds.has(item.id) && keepLocal.has(item.id)),
      ].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
      const signature = (items: ChecklistItem[]) => JSON.stringify(items.map((item) => [item.id, item.title, !!item.done, item.completedDate ?? null, item.sortOrder ?? 0, item.estimatedMinutes ?? null, item.actualMinutes ?? null]));
      if (signature(merged) === signature(local)) return;
      changed = true;
      const now = new Date().toISOString();
      await db.tasks.update(taskId, { checklistItems: merged, updatedAt: now });
      if (!isOccurrenceSchedule(task)) {
        parentId = (await recomputeStatusFromChecklist(taskId, task)).parentId;
        return;
      }
      if (!occurrenceDate || merged.length === 0) return;
      const id = `${taskId}:${occurrenceDate}`;
      const existing = await db.taskOccurrenceStatuses.get(id);
      const allDone = merged.every((item) => item.done && item.completedDate === occurrenceDate);
      if (allDone === (existing?.status === "done")) return;
      const status: OccurrenceStatus = occurrenceWriteStatus(allDone ? "done" : existing?.status === "done" ? "todo" : existing?.status ?? "todo", isRescheduled(existing));
      const completedAt = status === "done" ? completionStampFor(occurrenceDate, now) : undefined;
      await db.taskOccurrenceStatuses.put({ ...existing, id, taskId, occurrenceDate, status, completedAt, createdAt: existing?.createdAt ?? now, updatedAt: now });
      await writeLog(status === "done" ? "complete" : "uncomplete", "taskOccurrence", { entityId: id, entityTitle: task.title, beforeSnapshot: existing, afterSnapshot: { status, checklistItems: merged } });
    });
    return { task: await db.tasks.get(taskId), parentId, changed };
  },

  /** asOfDate：今日页查看的那天，转为 done 时完成时刻记为那天（不晚于今天）；不传记现在 */
  async setOccurrence(taskId: string, occurrenceDate: string, status: OccurrenceStatus, overrideDate?: string, overrideNote?: string, asOfDate?: string): Promise<SyncResult> {
    const id = `${taskId}:${occurrenceDate}`;
    const existing = await db.taskOccurrenceStatuses.get(id);
    const now = new Date().toISOString();
    const task = await db.tasks.get(taskId);
    await db.transaction("rw", db.taskOccurrenceStatuses, db.activityLogs, async () => {
      // R2：patch 语义——未显式传入的 override 字段保留原值，完成/取消一个已延期的任务不会抹掉延期记录
      // completedAt 随 done 状态维护：转为 done 记 now，保持 done 保留原值，退出 done 清除（统计完成日归因依赖）
      const stamp = completionStampFor(recordDateFor(asOfDate), now);
      const completedAt = status === "done" ? (existing?.status === "done" ? existing.completedAt ?? stamp : stamp) : undefined;
      const nextOverrideDate = overrideDate ?? existing?.overrideDate;
      // 挪过的那一次（TASK_11）：改回未完成时记 postponed，挪过的标记不丢
      const rescheduled = status !== "cancelled" && isRescheduled({ occurrenceDate, status, overrideDate: nextOverrideDate, overrideStartTime: existing?.overrideStartTime });
      const after = { ...existing, id, taskId, occurrenceDate, status: occurrenceWriteStatus(status, rescheduled), completedAt, overrideDate: nextOverrideDate, overrideNote: overrideNote ?? existing?.overrideNote, createdAt: existing?.createdAt ?? now, updatedAt: now };
      await db.taskOccurrenceStatuses.put(after);
      const action = status === "cancelled" ? "cancelOccurrence" : status === "postponed" ? "postponeOccurrence" : status === "done" ? "complete" : "uncomplete";
      await writeLog(action, "taskOccurrence", { entityId: id, entityTitle: task?.title, beforeSnapshot: existing, afterSnapshot: after });
    });
    return { synced: true };
  },

  /** 同一个系列只改变时间，排期、课时包关联、单日完成和跳过记录都沿用。 */
  async changeSeriesTimeFrom(taskId: string, occurrenceDate: string, change: { date: string; startTime?: string; endTime?: string }) {
    const { startTime, endTime } = change;
    const validTime = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
    if (!startTime || !validTime.test(startTime)) throw new Error("请填写开始时间");
    if (endTime && (!validTime.test(endTime) || endTime <= startTime)) throw new Error("结束时间要晚于开始时间");
    return db.transaction("rw", db.tasks, db.taskOccurrenceStatuses, db.activityLogs, async () => {
      const task = await db.tasks.get(taskId);
      if (!task || task.deletedAt || task.status === "cancelled" || !isOccurrenceSchedule(task)) throw new Error("找不到这项重复安排");
      const id = `${taskId}:${occurrenceDate}`;
      const row = await db.taskOccurrenceStatuses.get(id);
      const moved = isRescheduled(row);
      if (row?.status === "cancelled" || (moved ? !withinSeries(task, occurrenceDate) : !scheduleOccursOn(task, occurrenceDate))
        || change.date !== (row?.overrideDate ?? occurrenceDate)) throw new Error("这次安排已变动，请重新打开后再修改");
      const now = new Date().toISOString();
      const times = seriesTimeFrom(task, occurrenceDate, startTime, endTime);
      await db.tasks.update(taskId, { ...times, updatedAt: now });
      await writeLog("edit", "task", { entityId: taskId, entityTitle: task.title, beforeSnapshot: task, afterSnapshot: { ...task, ...times, updatedAt: now } });
      // 起点本身曾经单独改过：保留挪后的日期，清掉旧的单次时间，以后跟随系列。
      if (moved && row) {
        const sameDay = change.date === occurrenceDate;
        const after = { ...row, overrideStartTime: undefined, overrideEndTime: undefined,
          overrideDate: sameDay ? undefined : change.date, status: sameDay ? occurrenceDoneStatus(row.status) : row.status, updatedAt: now };
        await db.taskOccurrenceStatuses.put(after);
        await writeLog("restoreOccurrence", "taskOccurrence", { entityId: id, entityTitle: task.title, beforeSnapshot: row, afterSnapshot: after });
      }
      return { synced: true, occurrenceChanged: moved };
    });
  },

  /**
   * 只改这一次（TASK_11）：把原定 occurrenceDate 的这一次改到 change.date 的 startTime–endTime，其他日子不变。
   * 写在这一次自己的单日记录上（不另建任务）：已完成的保持完成，没做完（含跳过过的）记 postponed。
   * 改后的日期和时间都写明，以后系列改时间、改星期几都不影响它。改得和原来一模一样等于恢复原时间。
   */
  async rescheduleOccurrence(taskId: string, occurrenceDate: string, change: { date: string; startTime?: string; endTime?: string; note?: string }): Promise<SyncResult> {
    const task = await db.tasks.get(taskId);
    if (!task || !isOccurrenceSchedule(task)) throw new Error("只有重复任务能单独改某一次");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(change.date)) throw new Error("请选一个日期");
    const startTime = change.startTime || undefined;
    const endTime = startTime ? change.endTime || undefined : undefined;
    if (startTime && endTime && endTime <= startTime) throw new Error("结束时间要晚于开始时间");
    const { startTime: seriesStart, endTime: seriesEnd } = seriesTimeOn(task, occurrenceDate);
    if (change.date === occurrenceDate && (startTime ?? "") === (seriesStart ?? "") && (endTime ?? "") === (startTime ? seriesEnd ?? "" : "")) {
      return this.restoreOccurrence(taskId, occurrenceDate);
    }
    const id = `${taskId}:${occurrenceDate}`;
    const now = new Date().toISOString();
    await db.transaction("rw", db.taskOccurrenceStatuses, db.activityLogs, async () => {
      const existing = await db.taskOccurrenceStatuses.get(id);
      const done = existing?.status === "done";
      const after: TaskOccurrenceStatus = {
        ...existing, id, taskId, occurrenceDate,
        status: done ? "done" : "postponed", completedAt: done ? existing?.completedAt : undefined,
        overrideDate: change.date, overrideStartTime: startTime, overrideEndTime: endTime, overrideNote: change.note?.trim() || undefined,
        createdAt: existing?.createdAt ?? now, updatedAt: now,
      };
      await db.taskOccurrenceStatuses.put(after);
      await writeLog("postponeOccurrence", "taskOccurrence", { entityId: id, entityTitle: task.title, beforeSnapshot: existing, afterSnapshot: after });
    });
    return { synced: true };
  },

  /** 恢复原时间（TASK_11）：清掉这一次改到的日期、时间和说明，回到系列的安排；做完的仍是做完 */
  async restoreOccurrence(taskId: string, occurrenceDate: string): Promise<SyncResult> {
    const id = `${taskId}:${occurrenceDate}`;
    const task = await db.tasks.get(taskId);
    const now = new Date().toISOString();
    await db.transaction("rw", db.taskOccurrenceStatuses, db.activityLogs, async () => {
      const existing = await db.taskOccurrenceStatuses.get(id);
      if (!existing) return;
      const after: TaskOccurrenceStatus = {
        ...existing, status: occurrenceDoneStatus(existing.status),
        overrideDate: undefined, overrideStartTime: undefined, overrideEndTime: undefined, overrideNote: undefined, updatedAt: now,
      };
      await db.taskOccurrenceStatuses.put(after);
      await writeLog("restoreOccurrence", "taskOccurrence", { entityId: id, entityTitle: task?.title, beforeSnapshot: existing, afterSnapshot: after });
    });
    return { synced: true };
  },

  /**
   * 撤回单日记录的一次操作：把这一行精确恢复成操作前的样子（含改到的日期、时间、说明；操作前没有这一行就回到“没记录”的未完成）。
   * 不走 setOccurrence 的 patch 语义——撤回“改期”时 patch 会留下改到的日期（2026-12-02 修）。
   */
  async restoreOccurrenceSnapshot(taskId: string, occurrenceDate: string, before?: TaskOccurrenceStatus): Promise<SyncResult> {
    const id = `${taskId}:${occurrenceDate}`;
    const task = await db.tasks.get(taskId);
    const now = new Date().toISOString();
    await db.transaction("rw", db.taskOccurrenceStatuses, db.activityLogs, async () => {
      const existing = await db.taskOccurrenceStatuses.get(id);
      const after: TaskOccurrenceStatus = before
        ? { ...before, id, taskId, occurrenceDate, createdAt: before.createdAt ?? existing?.createdAt ?? now, updatedAt: now }
        : { id, taskId, occurrenceDate, status: "todo", createdAt: existing?.createdAt ?? now, updatedAt: now };
      await db.taskOccurrenceStatuses.put(after);
      const action: ActivityActionType = after.status === "cancelled" ? "cancelOccurrence" : after.status === "done" ? "complete" : isRescheduled(after) ? "postponeOccurrence" : "uncomplete";
      await writeLog(action, "taskOccurrence", { entityId: id, entityTitle: task?.title, beforeSnapshot: existing, afterSnapshot: after });
    });
    return { synced: true };
  },

  /** 手动重试：把本地当前状态原样重新同步到云端，不触发任何本地状态变化（本地模式无需处理，直接视为已同步） */
  async resyncTask(_taskId: string, _occurrenceDate?: string): Promise<boolean> {
    return true;
  },

  async exportBackup(): Promise<BackupData> {
    const backup: BackupData = { version: 8, exportedAt: new Date().toISOString(), tasks: await db.tasks.toArray(), taskOccurrenceStatuses: await db.taskOccurrenceStatuses.toArray(), planPeriods: await db.planPeriods.toArray(), courses: await db.courses.toArray(), activityLogs: await db.activityLogs.toArray(), readingLogs: await db.readingLogs.toArray() };
    await writeLog("export", "backup", { entityTitle: "JSON 备份", afterSnapshot: { exportedAt: backup.exportedAt, taskCount: backup.tasks.length } });
    return backup;
  },

  /**
   * 导入备份（2026-11 补防线）：
   * - 任务逐条过 sanitizeTaskWrite：重复类本体 status 只留 todo/cancelled、completedAt 清空（R1），
   *   展示字段不落库（R3），endDate 镜像（§3.2）——旧备份里的脏数据不再原样灌回；
   * - 单日状态只保留属于重复类任务的（R1：非重复任务不得有单日状态）；
   * - 导入的任务、单日状态、假期一律把 updatedAt 记为现在：导入是一次写入，云端模式下随后整体上传，
   *   上传完成前若有一次拉取，LWW 也不会用云端旧值把刚导入的覆盖回去（R5）；
   * - 备份里有课程（version 8 起）就一并恢复；旧备份没有课程时保留现有课程。
   * 返回导入了多少任务。
   */
  async importBackup(input: unknown): Promise<{ tasks: number; droppedOccurrences: number }> {
    if (!input || typeof input !== "object") throw new Error("这不是有效的备份文件");
    const data = input as { version?: number; tasks?: unknown[]; taskOccurrenceStatuses?: unknown[]; planPeriods?: unknown[]; courses?: Course[]; activityLogs?: ActivityLog[]; readingLogs?: ReadingLog[] };
    if (![1, 2, 3, 4, 5, 6, 7, 8].includes(data.version ?? 0) || !Array.isArray(data.tasks) || !Array.isArray(data.taskOccurrenceStatuses)) throw new Error("备份格式不正确或版本不受支持");
    if (data.tasks.some((task) => !task || typeof task !== "object" || typeof (task as Record<string, unknown>).id !== "string" || typeof (task as Record<string, unknown>).title !== "string")) throw new Error("备份中的任务数据不完整");
    const tasks = data.tasks.map((task) => normalizeImported(task as Record<string, unknown>));
    const importedPeriods = Array.isArray(data.planPeriods) ? data.planPeriods as PlanPeriod[] : [];
    const regularIds = new Set(importedPeriods.filter((period) => period.type === "regular").map((period) => period.id));
    tasks.forEach((task) => { if (task.planPeriodId && regularIds.has(task.planPeriodId)) { task.applicablePeriodType = "regular"; task.planPeriodId = undefined; } else task.applicablePeriodType ??= task.planPeriodId ? "holiday" : "all"; });
    const now = new Date().toISOString();
    const cleanTasks = tasks.map((task) => sanitizeTaskWrite({ ...task, updatedAt: now }));
    const occurrenceTaskIds = new Set(cleanTasks.filter((task) => isOccurrenceSchedule(task)).map((task) => task.id));
    const rawOccurrences = data.taskOccurrenceStatuses as TaskOccurrenceStatus[];
    const occurrences = rawOccurrences.filter((row) => occurrenceTaskIds.has(row.taskId)).map((row) => ({ ...row, updatedAt: now }));
    const periods = importedPeriods.map((period) => ({ ...period, updatedAt: now }));
    const courses = Array.isArray(data.courses) ? data.courses : null;
    await db.transaction("rw", [db.tasks, db.taskOccurrenceStatuses, db.planPeriods, db.courses, db.activityLogs, db.readingLogs], async () => {
      await db.tasks.clear(); await db.taskOccurrenceStatuses.clear(); await db.planPeriods.clear(); await db.activityLogs.clear(); await db.readingLogs.clear();
      await db.tasks.bulkPut(cleanTasks); await db.taskOccurrenceStatuses.bulkPut(occurrences);
      if (periods.length) await db.planPeriods.bulkPut(periods);
      if (courses) { await db.courses.clear(); if (courses.length) await db.courses.bulkPut(courses); }
      if (Array.isArray(data.activityLogs)) await db.activityLogs.bulkPut(data.activityLogs);
      if (Array.isArray(data.readingLogs)) await db.readingLogs.bulkPut(data.readingLogs);
      await writeLog("import", "backup", { entityTitle: "JSON 备份", afterSnapshot: { version: data.version, taskCount: cleanTasks.length, droppedOccurrences: rawOccurrences.length - occurrences.length } });
    });
    return { tasks: cleanTasks.length, droppedOccurrences: rawOccurrences.length - occurrences.length };
  },

  async listActivityLogs(limit = 100) { return (await db.activityLogs.orderBy("createdAt").reverse().toArray()).filter((log) => { const before = log.beforeSnapshot as { mainCategory?: string } | undefined; const after = log.afterSnapshot as { mainCategory?: string } | undefined; return log.entityType !== "readingLog" && !["recordReading", "undoReading"].includes(log.actionType) && before?.mainCategory !== "readingPlan" && after?.mainCategory !== "readingPlan"; }).slice(0, limit); },

  /**
   * 只改这一次（TASK_11）的冲突提示：改到的那天、那段时间里还有哪些没做完的安排（其他课外班、作业、其他安排），
   * 不含这一次自己。只用来提示，不阻止保存。学校作息另在界面上判断（utils/occurrenceMove SCHOOL_HOURS）。
   */
  async findOccurrenceConflicts(taskId: string, occurrenceDate: string, date: string, startTime: string, endTime?: string): Promise<TaskDisplay[]> {
    const end = endOrDefault(startTime, endTime);
    return (await this.getTasksForDate(date)).filter((task) => {
      if (task.id === taskId && (task.occurrenceDate ?? date) === occurrenceDate) return false;
      if (task.status === "done" || task.status === "cancelled" || !task.childVisible) return false;
      const otherStart = task.startTime ?? task.time;
      return !!otherStart && timesOverlap(startTime, end, otherStart, endOrDefault(otherStart, task.endTime, task.estimatedMinutes));
    });
  },

  async findTimeConflicts(draft: TaskDraft, excludeId?: string) {
    const start = draft.startTime ?? draft.time;
    const end = draft.endTime ?? (start && draft.estimatedMinutes ? addMinutesToTime(start, draft.estimatedMinutes) : undefined);
    if (!start || !end) return [] as TaskDisplay[];
    const dates = candidateDates(draft).slice(0, 120);
    const conflicts: TaskDisplay[] = [];
    for (const date of dates) {
      const tasks = await this.getTasksForDate(date);
      for (const task of tasks) {
        if (task.id === excludeId || task.status === "done" || task.status === "cancelled" || !task.childVisible) continue;
        const otherStart = task.startTime ?? task.time;
        const otherEnd = task.endTime ?? (otherStart && task.estimatedMinutes ? addMinutesToTime(otherStart, task.estimatedMinutes) : undefined);
        if (otherStart && otherEnd && start < otherEnd && end > otherStart) conflicts.push({ ...task, occurrenceDate: task.occurrenceDate ?? date });
      }
    }
    return conflicts;
  },
};

function addMinutesToTime(time: string, minutes: number) {
  const [hour, minute] = time.split(":").map(Number);
  const total = hour * 60 + minute + minutes;
  return `${String(Math.floor(total / 60) % 24).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

function candidateDates(task: Partial<Task>) {
  if (task.schedulePattern === "specificDates") return task.specificDates ?? [];
  if (task.timeType === "singleDate" && task.date) return [task.date];
  const start = task.recurrence?.startDate ?? task.startDate;
  const rawEnd = task.recurrence?.endDate ?? task.endDate ?? (start ? toDateKey(addDays(parseISO(start), 90)) : undefined);
  if (!start || !rawEnd) return [];
  return eachDayOfInterval({ start: parseISO(start), end: parseISO(rawEnd) }).map(toDateKey).filter((date) => scheduleOccursOn(task as Task, date));
}
