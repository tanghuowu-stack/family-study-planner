export type TaskStatus = "todo" | "doing" | "done" | "cancelled" | "overdue";
export type OccurrenceStatus = TaskStatus | "postponed";

export type MainCategory = "school" | "extraHomework" | "interestClass" | "readingPlan" | "temporary";

export type SchoolHomeworkType = "chinese" | "math" | "english" | "other";
export type ExtraHomeworkType = "chinese" | "math" | "english" | "other";
export type ExtraContentType = "class" | "homework" | "practice" | "dictation" | "recitation" | "other" | "reading";
export type InterestClassType =
  | "piano" | "swimming" | "rollerSkating" | "pianoPractice" | "otherInterest";
export type ReadingPlanType = "chineseReading" | "englishReading";
export type TemporaryType = "examCompetition" | "travel" | "leisure" | "other";
export type SubCategory = SchoolHomeworkType | ExtraHomeworkType | InterestClassType | ReadingPlanType | TemporaryType;

/**
 * weeklyTimes（2026-11-17）：每周几次——一周内（周一到周日）做够 weeklyQuota.targetCount 次就行，不排到哪一天。
 * 每次做了记在 weeklyLog；本体 status 只有 todo / cancelled（同重复类，完成情况按周看记录）。
 * weekGoal 是 7 月取消的旧"周任务池"，不再新建，旧数据不显示。
 */
export type TaskTimeType = "singleDate" | "dateRange" | "weekGoal" | "monthGoal" | "assignmentWindow" | "recurring" | "weeklyTimes";
export type RolloverMode = "autoNextDay" | "keepOverdue" | "skipIfMissed";
export type PlanPeriodType = "regular" | "holiday" | "custom";
export type ApplicablePeriodType = "all" | "regular" | "holiday";
export type SchedulePattern = "singleDate" | "dailyRecurring" | "weeklyRecurring" | "specificDates" | "dateRangeDaily" | "dateRangeWeekdays";

export interface WeeklyQuota {
  enabled: boolean;
  targetCount: number;
  unit: "本" | "页" | "分钟" | "次" | "篇" | "题";
  isWeeklyRecurring: boolean;
  allowAutoDistribute: boolean;
  allowRollover: boolean;
}

export interface PlanPeriod {
  id: string;
  name: string;
  type: PlanPeriodType;
  startDate: string;
  endDate: string;
  isActive: boolean;
  note?: string;
  createdAt: string;
  updatedAt: string;
}

export type CourseStatus = "active" | "ended" | "planned";

/** 课程固定上课规律（仅作默认带出，不做自动排课） */
export interface CourseSchedule {
  weekdays?: number[];
  startTime?: string;
  endTime?: string;
}

/**
 * 课程库：把会变动的“课程”从硬编码字符串变成可配置数据（TASK_02）。
 * 字段对齐 task 的分类字段，选课时 1:1 带出，无需翻译层。
 * 仅用于 extraHomework（课外）与 interestClass（兴趣班）两类。
 */
export interface Course {
  id: string;
  name: string;
  mainCategory: MainCategory;
  subCategory: string;
  extraContentType?: ExtraContentType;
  isClass: boolean;
  status: CourseStatus;
  startDate?: string;
  endDate?: string;
  schedule?: CourseSchedule;
  sortOrder?: number;
  createdAt: string;
  updatedAt: string;
}

export interface RecurrenceRule {
  frequency: "daily" | "weekly" | "monthly";
  weekdays?: number[];
  monthDay?: number;
  startDate: string;
  endDate?: string;
}

export interface AssignmentWindow {
  sourceClassDate?: string;
  startDate: string;
  endDate: string;
}

export interface ChecklistItem {
  id: string;
  title: string;
  done: boolean;
  /** 勾选完成的那一天（YYYY-MM-DD，本地时区）；取消勾选时清除。历史遗留小项可能没有。 */
  completedDate?: string;
  sortOrder?: number;
  estimatedMinutes?: number;
  actualMinutes?: number;
}

export interface Task {
  id: string;
  title: string;
  mainCategory: MainCategory;
  subCategory: string;
  extraContentType?: ExtraContentType;
  courseId?: string;
  timeType: TaskTimeType;
  date?: string;
  startDate?: string;
  endDate?: string;
  weekStart?: string;
  month?: string;
  recurrence?: RecurrenceRule;
  schedulePattern?: SchedulePattern;
  specificDates?: string[];
  rangeWeekdays?: number[];
  assignmentWindow?: AssignmentWindow;
  weeklyQuota?: WeeklyQuota;
  applicablePeriodType?: ApplicablePeriodType;
  planPeriodId?: string;
  status: TaskStatus;
  rolloverMode: RolloverMode;
  allowRollover: boolean;
  totalAmount?: number;
  amountUnit?: string;
  splitCount?: number;
  amountPerSession?: number;
  readingTargetCount?: number;
  readingTargetUnit?: "本" | "页" | "分钟";
  allowedWeekdays?: number[];
  allowWeekend?: boolean;
  sortOrder?: number;
  childVisible: boolean;
  note?: string;
  time?: string;
  startTime?: string;
  endTime?: string;
  /** 按截止日期升序。before 当天起用下一段时间，最后一段用本体的 startTime / endTime。 */
  timeHistory?: { before: string; startTime?: string; endTime?: string }[];
  estimatedMinutes?: number;
  actualMinutes?: number;
  location?: string;
  important?: boolean;
  calendarVisibility?: "show" | "hide";
  parentTaskId?: string;
  sessionIndex?: number;
  allocationWeekStart?: string;
  enableTimer?: boolean;
  enableStreak?: boolean;
  /** Recurring tasks can pause during travel; undefined uses the category default. */
  pauseDuringTravel?: boolean;
  /** 打卡生效起点（本地日 YYYY-MM-DD）：勾选"计入打卡"时自动写入，取消时清除；早于此日的排期日不算应做（历史欠账保护）。表单不暴露 */
  streakStartDate?: string;
  /**
   * 接上的打卡项目（2026-11-14）：值是那个项目的 key（项目里最早那个任务的 id）。
   * 间断后重新建的任务接上以前的项目，打卡矩阵里合成一行、历史连在一起。存 metadata jsonb，不加列
   */
  habitKey?: string;
  /**
   * 每日记录（2026-11-14）：{ "YYYY-MM-DD": "语用2篇" }，今日页标题后点一下就能写，记下当天具体做了什么。
   * 按查看的那天存；空文本即删除该天。存 metadata jsonb，不加列
   */
  dayNotes?: Record<string, string>;
  /** 每周几次的记录（2026-11-17）：{ "YYYY-MM-DD": 那天做了几次 }，0 次不存。存 metadata jsonb，不加列 */
  weeklyLog?: Record<string, number>;
  /** 每周练习积分（2026-11-24）：每次分值，不填按 1 分。存 metadata jsonb，不加列 */
  practicePoints?: number;
  /** 每周练习积分：超过目标的部分是否计分，不填按计分。存 metadata jsonb，不加列 */
  practiceExtraScores?: boolean;
  checklistItems?: ChecklistItem[];
  completedAt?: string;
  deletedAt?: string;
  deletedByDevice?: string;
  deletedByActor?: string;
  createdAt: string;
  updatedAt: string;
}

export interface TaskDisplay extends Task {
  occurrenceDate?: string;
  occurrenceStatus?: OccurrenceStatus;
  overrideDate?: string;
  overrideNote?: string;
  rolledFromDate?: string;
  /**
   * 只改这一次（TASK_11）：这一次改过日期或时间。展示副本上的 startTime / endTime 已换成改后的时间，
   * originalStartTime / originalEndTime 是系列原来的时间（“原 16:00”）。均为展示字段，永不落库（R3）。
   */
  rescheduled?: boolean;
  originalStartTime?: string;
  originalEndTime?: string;
}

/** 今日页原来那天的一行浅灰字“已挪到 12/4 周四 14:00”（TASK_11）：这一次挪去了别的日子 */
export interface MovedAwayOccurrence {
  task: Task;
  occurrenceDate: string;
  toDate: string;
  toStartTime?: string;
}

export interface TaskOccurrenceStatus {
  id: string;
  taskId: string;
  occurrenceDate: string;
  status: OccurrenceStatus;
  overrideDate?: string;
  overrideTitle?: string;
  overrideNote?: string;
  /** 只改这一次（TASK_11）：这一次改到几点（HH:mm）。不填 = 用系列的时间。挪到哪天用 overrideDate */
  overrideStartTime?: string;
  overrideEndTime?: string;
  /** 单日完成的实际时间戳（status=done 时写入），统计完成日归因用；历史行可能缺失 */
  completedAt?: string;
  createdAt: string;
  updatedAt: string;
}

/** 完成状态写入的结果：parentId 是否触发了父任务联动完成，synced 是否已确认同步到云端（本地模式下恒为 true） */
export interface SyncResult {
  parentId?: string;
  synced: boolean;
}

/** 新建/编辑任务的结果：task 落库后的任务，synced 是否已确认同步到云端（本地模式恒为 true） */
export interface TaskWriteResult {
  task: Task;
  synced: boolean;
}

export interface ReadingLog {
  id: string;
  taskId: string;
  weekStart: string;
  date: string;
  readingType: "中文阅读" | "英文阅读";
  amount: number;
  unit: WeeklyQuota["unit"];
  title?: string;
  note?: string;
  deviceLabel?: string;
  createdAt: string;
  updatedAt: string;
}

export type TaskDraft = Omit<Task, "id" | "createdAt" | "updatedAt">;

export type ActivityActionType =
  | "create" | "edit" | "complete" | "uncomplete" | "delete" | "batchDelete" | "restore"
  | "cancelOccurrence" | "postponeOccurrence" | "restoreOccurrence" | "createHoliday" | "editHoliday" | "deleteHoliday"
  | "createCourse" | "editCourse" | "deleteCourse"
  | "recordReading" | "undoReading" | "import" | "export";

export interface ActivityLog {
  id: string;
  actionType: ActivityActionType;
  entityType: "task" | "taskOccurrence" | "planPeriod" | "course" | "readingLog" | "backup";
  entityId?: string;
  entityTitle?: string;
  beforeSnapshot?: unknown;
  afterSnapshot?: unknown;
  actorName: string;
  deviceType: string;
  deviceLabel: string;
  browser: string;
  createdAt: string;
}

export interface BackupData {
  /** 8：2026-11 起备份包含课程库（courses） */
  version: 8;
  exportedAt: string;
  tasks: Task[];
  taskOccurrenceStatuses: TaskOccurrenceStatus[];
  planPeriods: PlanPeriod[];
  courses: Course[];
  activityLogs: ActivityLog[];
  readingLogs: ReadingLog[];
}
