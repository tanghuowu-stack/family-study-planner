/**
 * 每周练习积分 → 零花钱（2026-11-24）。这里只放纯函数：分数一律由完成记录（task.weeklyLog）算出，
 * 不保存可修改的总分（R1 权威源）。需要单独保存的东西（家长奖励、已庆祝、每周结算快照……）
 * 存在 app_settings 的 `points_ledger_v1`，读写见 data/pointsLedger.ts。零花钱怎么入账见 utils/ledger.ts。
 *
 * 规则唯一依据是 docs/TASK_09_points.md（下面是摘要，不一致时以那个文件为准；写死在代码里，不做成设置）：
 * - 只有今日页右栏"每周练习"（timeType = weeklyTimes）计分；学校作业、本周作业、提醒、休闲、旅游都不计分。
 * - 积分从 2026-11-23（周一）这一周开始，之前的周不补算。
 * - 每项练习有两个设置（存在任务上，metadata jsonb）：每次分值 practicePoints（默认 1）、
 *   多做的部分是否计分 practiceExtraScores（默认计分）。
 * - 单位是"次"的（钢琴、背诗、听写）每天最多算一次；本 / 页 / 篇 / 题 / 分钟按记的数量算。
 * - 每完成一次得"每次分值"；本周达到目标再 +2（哪天达标都一样）；超过目标的部分，计分的照样按分值得分，
 *   不计分的（RAZ、FCE 语用）平时不得分（界面只提示"多读了 N 本"）；**本周所有练习都达标后，它们多做的部分也按分值计分**
 *   （2026-11-25，`unlockExtrasWhenAllReached`）；没达标做多少得多少，不扣分。
 * - 只看本周内的记录，不结转到下周。
 * - 家长奖励可加可减、必须写原因、可撤回（撤回的不算）。
 * - 1 分 = 1 元，**家长在 Mac 记账页手动兑现**（2026-11-26 起；原来每周日晚 8 点自动结算零花钱、"待转账"已取消）：
 *   待兑现 = 从 2026-11-23 起已挣积分总和 − 所有没删的"练习奖励"记录金额（pendingRedeemPoints）。不存总分、不存待兑现，
 *   兑现只是多一条练习奖励记录；补勾 / 撤勾让已挣积分变了，待兑现跟着变（可以变负数 = 多兑了，下次抵扣）。小红花、愿望已取消。
 * - 每周日晚上 8 点起（SETTLE_HOUR）给这一周拍快照，那周没打开过应用的，下次打开时补拍。快照只记下当时的分值、
 *   目标、多做设置；之后再改分值或目标，已拍快照的周不受影响。快照里旧的 allowance 字段留着不读。
 *   结算后家长在那周补勾 / 撤销某次打勾，仍按快照里的设置重算（分数跟着完成记录走）；
 *   任务被删掉的，那周按快照里记下的分数算。
 */
import { addDays } from "date-fns";
import type { Task } from "../types/task";
import { fromDateKey, getWeekStartKey, toDateKey, toLocalDateKey } from "./date";
import { weeklyTimesActiveIn } from "./weeklyTimes";
import { taskShortName } from "./taskMeta";

export const POINTS_START_WEEK = "2026-11-23";
/** 1 分 = 1 元 */
export const YUAN_PER_POINT = 1;
/** 周日几点起结算这一周（之前打开只显示，不结算） */
export const SETTLE_HOUR = 20;
export const REACH_BONUS = 2;
export const DEFAULT_PRACTICE_POINTS = 1;
export const DEFAULT_PRACTICE_EXTRA_SCORES = true;
export const PRACTICE_POINTS_MAX = 20;

/**
 * 各项练习的分值预设（docs/TASK_09_points.md §3）。
 *
 * 2026-11-24 第二版匹配：第一版要求标题去空格后完全相同，线上没套上——
 * 钢琴练习是"兴趣班·钢琴练习"、标题留空（界面显示的是分类名），小白欧的标题带页码"小白欧22页-23页"。
 * 现在按"显示名"（taskShortName：标题，空标题用分类名）找关键词；同时命中两项以上的不猜，列出来。
 * short 是提示里用的短名（"钢琴 +2　背诗 +1　听写 +1"）。
 */
export interface PracticePreset { title: string; short: string; points: number; extraScores: boolean; match: RegExp; exclude?: RegExp; showCount?: boolean }

export const PRACTICE_PRESETS: PracticePreset[] = [
  { title: "钢琴练习", short: "钢琴", points: 2, extraScores: true, match: /钢琴|练琴/ },
  { title: "我爱背诗", short: "背诗", points: 1, extraScores: true, match: /背诗/ },
  { title: "英语单词听写", short: "听写", points: 1, extraScores: true, match: /听写/, exclude: /语文|中文|汉字|生字/ },
  { title: "RAZ阅读", showCount: true, short: "RAZ", points: 1, extraScores: false, match: /RAZ/ },
  { title: "FCE语用", showCount: true, short: "FCE语用", points: 1, extraScores: false, match: /语用/ },
  { title: "FCE阅读", showCount: true, short: "FCE阅读", points: 2, extraScores: true, match: /FCE.*(阅读|READING)/ },
  { title: "FCE听力", showCount: true, short: "FCE听力", points: 1, extraScores: true, match: /FCE.*(听力|LISTENING)/ },
  // 2026-11-25 用户：小白鸥改成每页 3 分；标题写"小白鸥"或"小白欧"都认
  { title: "小白鸥", showCount: true, short: "小白鸥", points: 3, extraScores: true, match: /小白[欧鸥]/ },
];

export const normalizePresetTitle = (title: string) => title.replace(/\s+/g, "").toUpperCase();

type NamedTask = { title: string; mainCategory?: Task["mainCategory"]; subCategory?: string };

/** 练习的显示名：标题；空标题的兴趣班 / 课外阅读用分类名（与 taskShortName 一致） */
export function practiceDisplayName(task: NamedTask): string {
  const title = task.title.trim();
  if (title || !task.mainCategory) return title;
  return taskShortName({ mainCategory: task.mainCategory, subCategory: task.subCategory ?? "", title });
}

/** 显示名命中的所有预设（0 个 = 没匹配上，2 个以上 = 拿不准） */
export function matchPracticePresets(task: NamedTask | string): PracticePreset[] {
  const key = normalizePresetTitle(typeof task === "string" ? task : practiceDisplayName(task));
  if (!key) return [];
  return PRACTICE_PRESETS.filter((preset) => preset.match.test(key) && !preset.exclude?.test(key));
}

/** 唯一命中的预设；没命中或命中多项返回 undefined */
export function findPracticePreset(task: NamedTask | string): PracticePreset | undefined {
  const found = matchPracticePresets(task);
  return found.length === 1 ? found[0] : undefined;
}

/** 提示里用的短名："钢琴""背诗""小白鸥"；没匹配上预设的用显示名 */
export const practiceShortName = (task: NamedTask) => findPracticePreset(task)?.short ?? practiceDisplayName(task);

export interface PracticeSettings { points: number; extraScores: boolean }

export function practiceSettingsOf(task: Pick<Task, "practicePoints" | "practiceExtraScores">): PracticeSettings {
  const points = Number.isFinite(task.practicePoints) && (task.practicePoints ?? 0) >= 0 ? Math.round(task.practicePoints!) : DEFAULT_PRACTICE_POINTS;
  return { points, extraScores: task.practiceExtraScores ?? DEFAULT_PRACTICE_EXTRA_SCORES };
}

/**
 * 编辑 / 新建任务时显示和保存的分值：任务上设过的用设过的；没设过的按显示名套预设（例如新建一条"小白鸥24页-25页"
 * 自动是每页 3 分）；都没有就是默认的 1 分、多做计分。
 */
export function practiceSettingsForForm(task: NamedTask & Pick<Task, "practicePoints" | "practiceExtraScores">): PracticeSettings {
  if (task.practicePoints !== undefined || task.practiceExtraScores !== undefined) return practiceSettingsOf(task);
  const preset = findPracticePreset(task);
  return preset ? { points: preset.points, extraScores: preset.extraScores } : practiceSettingsOf(task);
}

type PracticeTask = Pick<Task, "id" | "title" | "weeklyQuota" | "weeklyLog"> & Partial<Pick<Task, "mainCategory" | "subCategory">>;

/** 一项练习一周的得分明细 */
export interface PracticeWeekScore {
  taskId: string;
  title: string;
  unit: string;
  target: number;
  points: number;
  extraScores: boolean;
  /** 本周算分的数量（"次"每天最多 1） */
  count: number;
  reached: boolean;
  /** 完成分：目标以内的部分 × 分值 */
  completionPoints: number;
  /** 达标奖励 */
  reachBonus: number;
  /** 超过目标的数量（不管计不计分） */
  extraCount: number;
  /** 多做分：计分的才有 */
  extraPoints: number;
  total: number;
}

export const weekDays = (weekStart: string) => Array.from({ length: 7 }, (_, index) => toDateKey(addDays(fromDateKey(weekStart), index)));

/** 某天算分的数量：单位"次"每天最多 1 */
export const countedOnDay = (count: number, unit: string) => (unit === "次" ? Math.min(1, Math.max(0, count)) : Math.max(0, count));

/** 按给定的数量、目标、设置算分（纯算术，供"再做一次能得几分"复用） */
export function scoreFromCount(count: number, target: number, settings: PracticeSettings) {
  const reached = count >= target;
  const completionPoints = Math.min(count, target) * settings.points;
  const reachBonus = reached ? REACH_BONUS : 0;
  const extraCount = Math.max(0, count - target);
  const extraPoints = settings.extraScores ? extraCount * settings.points : 0;
  return { reached, completionPoints, reachBonus, extraCount, extraPoints, total: completionPoints + reachBonus + extraPoints };
}

/** 一项练习某一周的得分。frozen：已结算周用快照里记下的目标、单位、分值设置 */
export function scorePracticeWeek(task: PracticeTask & Partial<Pick<Task, "practicePoints" | "practiceExtraScores">>, weekStart: string, frozen?: { target: number; unit: string; points: number; extraScores: boolean }): PracticeWeekScore {
  const unit = frozen?.unit ?? task.weeklyQuota?.unit ?? "次";
  const target = frozen?.target ?? Math.max(1, task.weeklyQuota?.targetCount ?? 1);
  const settings = frozen ? { points: frozen.points, extraScores: frozen.extraScores } : practiceSettingsOf(task);
  const count = weekDays(weekStart).reduce((sum, day) => sum + countedOnDay(task.weeklyLog?.[day] ?? 0, unit), 0);
  return { taskId: task.id, title: practiceDisplayName(task), unit, target, ...settings, count, ...scoreFromCount(count, target, settings) };
}

/**
 * 本周所有练习都达标了 → 多做不计分的项目（RAZ、FCE 语用）多出来的部分也按分值计分（2026-11-25 用户新增）。
 * 任何一项没达标，就仍然不计。对已经算过的结果再算一次结果不变。
 */
export function unlockExtrasWhenAllReached(items: PracticeWeekScore[]): PracticeWeekScore[] {
  const allReached = items.length > 0 && items.every((item) => item.reached);
  return items.map((item) => {
    if (item.extraScores) return item;
    const extraPoints = allReached ? item.extraCount * item.points : 0;
    return { ...item, extraPoints, total: item.completionPoints + item.reachBonus + extraPoints };
  });
}

const hasLogIn = (task: PracticeTask, weekStart: string) => weekDays(weekStart).some((day) => (task.weeklyLog?.[day] ?? 0) > 0);

/** 参与某周计分的练习：每周几次、没删、没取消、不是旧阅读计划；那周在有效期内，或那周有记录 */
export function practiceTasksForWeek(tasks: Task[], weekStart: string): Task[] {
  return tasks.filter((task) => task.timeType === "weeklyTimes" && !task.deletedAt && task.status !== "cancelled" && task.mainCategory !== "readingPlan"
    && (weeklyTimesActiveIn(task, weekStart) || hasLogIn(task, weekStart)));
}

// ── 每周结算快照 ───────────────────────────────────────────────────────────

export interface WeekSnapshot {
  weekStart: string;
  settledAt: string;
  /** 结算时每项的设置和得分；之后按这里的目标 / 单位 / 分值重算 */
  items: PracticeWeekScore[];
  /** 练习分合计 */
  total: number;
  reachedCount: number;
  /** 结算时这周的家长奖励合计（可负） */
  bonus?: number;
  /** 结算时这周的提前完成加分合计 */
  early?: number;
  /** 旧版（2026-11-26 之前）固定下来的那周零花钱，已不再读写，只为兼容旧数据保留类型 */
  allowance?: number;
}

export function buildWeekSnapshot(tasks: Task[], weekStart: string, settledAt: string, bonus = 0, early = 0): WeekSnapshot {
  const items = unlockExtrasWhenAllReached(practiceTasksForWeek(tasks, weekStart).map((task) => scorePracticeWeek(task, weekStart)));
  const total = items.reduce((sum, item) => sum + item.total, 0);
  return { weekStart, settledAt, items, total, reachedCount: items.filter((item) => item.reached).length, bonus, early };
}

/** 周日晚上 8 点以后：这一周可以结算了 */
export const isSettleTime = (now: Date) => now.getDay() === 0 && now.getHours() >= SETTLE_HOUR;

/** 某周每项的得分：没结算的按现在的设置算；结算过的按快照设置重算，任务已删的用快照里的分数 */
export function weekPracticeScores(tasks: Task[], weekStart: string, snapshot?: WeekSnapshot): PracticeWeekScore[] {
  const live = practiceTasksForWeek(tasks, weekStart);
  if (!snapshot) return unlockExtrasWhenAllReached(live.map((task) => scorePracticeWeek(task, weekStart)));
  const byId = new Map(tasks.filter((task) => !task.deletedAt).map((task) => [task.id, task]));
  const frozen = snapshot.items.map((item) => {
    const task = byId.get(item.taskId);
    return task ? scorePracticeWeek(task, weekStart, item) : item;
  });
  const known = new Set(snapshot.items.map((item) => item.taskId));
  // 结算时还没有、之后才补记到那周的练习（少见）：按现在的设置算
  const added = live.filter((task) => !known.has(task.id) && hasLogIn(task, weekStart)).map((task) => scorePracticeWeek(task, weekStart));
  return unlockExtrasWhenAllReached([...frozen, ...added]);
}

/** 从 POINTS_START_WEEK 到 untilWeekStart（含）的每个周一 */
export function weekStartsFrom(startWeek: string, untilWeekStart: string): string[] {
  const result: string[] = [];
  let cursor = startWeek;
  while (cursor <= untilWeekStart) {
    result.push(cursor);
    cursor = toDateKey(addDays(fromDateKey(cursor), 7));
  }
  return result;
}

/** 该结算还没有快照的周：已经过完的周，加上（周日晚 8 点后的）这一周。下次打开时补算 */
export function weeksNeedingSnapshot(today: string, snapshots: Record<string, WeekSnapshot>, includeCurrentWeek = false): string[] {
  const thisWeek = getWeekStartKey(today);
  const lastSettled = includeCurrentWeek ? thisWeek : toDateKey(addDays(fromDateKey(thisWeek), -7));
  return weekStartsFrom(POINTS_START_WEEK, lastSettled).filter((week) => !snapshots[week]);
}

// ── 家长奖励、提前完成 ─────────────────────────────────────────────────────

export interface BonusEntry {
  id: string;
  /** 给奖励的那天（YYYY-MM-DD），决定算在哪一周 */
  date: string;
  /** 可正可负的整数 */
  points: number;
  reason: string;
  /** 来自"本周作业提前完成"的待处理项 */
  earlyTaskId?: string;
  createdAt: string;
  updatedAt: string;
  revokedAt?: string;
}

export interface EarlyDecision {
  decision: "award" | "skip";
  bonusId?: string;
  decidedAt: string;
  updatedAt: string;
}

export interface PointsLedger {
  version: 1;
  bonuses: BonusEntry[];
  /** 键是作业任务 id */
  earlyDecisions: Record<string, EarlyDecision>;
  /** 已庆祝过的事：reach:周一:任务id / early:任务id / school:日期 → 时间 */
  celebrated: Record<string, string>;
  snapshots: Record<string, WeekSnapshot>;
  /**
   * 代码已经不用、但不能丢的旧字段（例如已取消的愿望 wishes），读进来原样带着，写回时原样写回，
   * 这样 app_settings 里已有的数据不动（2026-11-24 取消小红花和愿望）。
   */
  legacy?: Record<string, unknown>;
}

export const emptyLedger = (): PointsLedger => ({ version: 1, bonuses: [], earlyDecisions: {}, celebrated: {}, snapshots: {} });

export const activeBonuses = (ledger: PointsLedger) => ledger.bonuses.filter((bonus) => !bonus.revokedAt);

/** 本周作业（时段作业，"其他安排"除外）在截止日之前（不含截止日当天）做完；积分开始之前做完的不算 */
export function isEarlyCompleted(task: Task): boolean {
  // 学校作业（周末家庭作业等时段作业）不算提前完成、不加分，和单日家庭作业一样（2026-11-27）
  if (task.deletedAt || task.timeType !== "dateRange" || task.mainCategory === "temporary" || task.mainCategory === "readingPlan" || task.mainCategory === "school") return false;
  if (task.status !== "done" || !task.completedAt || !task.endDate) return false;
  const completed = toLocalDateKey(task.completedAt);
  return completed < task.endDate && completed >= POINTS_START_WEEK;
}

/** 本周课外作业提前完成（截止日之前做完）每项自动加的分（2026-11-25 用户：“提前完成加 3”，每次提前完成直接加 3） */
export const EARLY_POINTS = 3;

export interface EarlyItem { taskId: string; title: string; completedDate: string; endDate: string; points: number }

/**
 * 某一周的提前完成加分：那周做完、截止日之前做完的本周课外作业，每项 +3，算在做完的那一周。
 * 按任务现在的状态算（取消完成就不加了）。改规则之前家长已经手动给过分或选了"不加"的（earlyDecisions 里有记录）不再自动加，免得重复。
 */
export function earlyItemsForWeek(tasks: Task[], ledger: PointsLedger, weekStart: string): EarlyItem[] {
  return tasks.filter(isEarlyCompleted).filter((task) => !ledger.earlyDecisions[task.id])
    .map((task) => ({ taskId: task.id, title: task.title, completedDate: toLocalDateKey(task.completedAt!), endDate: task.endDate!, points: EARLY_POINTS }))
    .filter((item) => getWeekStartKey(item.completedDate) === weekStart)
    .sort((a, b) => a.completedDate.localeCompare(b.completedDate));
}

// ── 汇总 ──────────────────────────────────────────────────────────────────

export interface WeekHistory {
  weekStart: string;
  practice: number;
  bonus: number;
  /** 提前完成加分（每项 +3） */
  early: number;
  total: number;
  reachedCount: number;
  settled: boolean;
}

export interface PointsSummary {
  weekStart: string;
  weekScores: PracticeWeekScore[];
  weekPractice: number;
  weekBonus: number;
  /** 本周提前完成加分合计 / 明细 */
  weekEarly: number;
  weekEarlyItems: EarlyItem[];
  weekTotal: number;
  weekBonuses: BonusEntry[];
  history: WeekHistory[];
}

export function computePointsSummary(tasks: Task[], ledger: PointsLedger, today: string): PointsSummary {
  const weekStart = getWeekStartKey(today);
  const bonusesByWeek = new Map<string, BonusEntry[]>();
  activeBonuses(ledger).forEach((bonus) => {
    const week = getWeekStartKey(bonus.date);
    bonusesByWeek.set(week, [...(bonusesByWeek.get(week) ?? []), bonus]);
  });
  const weeks = weekStart >= POINTS_START_WEEK ? weekStartsFrom(POINTS_START_WEEK, weekStart) : [];
  let weekScores: PracticeWeekScore[] = [];
  let weekEarlyItems: EarlyItem[] = [];
  const history: WeekHistory[] = weeks.map((week) => {
    // 这一周在周日晚上拍了快照以后，本周的分数仍按现在的设置实时算
    const snapshot = week < weekStart ? ledger.snapshots[week] : undefined;
    const scores = weekPracticeScores(tasks, week, snapshot);
    if (week === weekStart) weekScores = scores;
    const practice = scores.reduce((sum, item) => sum + item.total, 0);
    const bonus = (bonusesByWeek.get(week) ?? []).reduce((sum, item) => sum + item.points, 0);
    const earlyItems = earlyItemsForWeek(tasks, ledger, week);
    if (week === weekStart) weekEarlyItems = earlyItems;
    const early = earlyItems.reduce((sum, item) => sum + item.points, 0);
    return { weekStart: week, practice, bonus, early, total: practice + bonus + early, reachedCount: scores.filter((item) => item.reached).length, settled: !!ledger.snapshots[week] };
  });
  const current = history[history.length - 1];
  return {
    weekStart,
    weekScores,
    weekPractice: current?.practice ?? 0,
    weekBonus: current?.bonus ?? 0,
    weekEarly: current?.early ?? 0,
    weekEarlyItems,
    weekTotal: current?.total ?? 0,
    weekBonuses: ledger.bonuses.filter((bonus) => getWeekStartKey(bonus.date) === weekStart).sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    history,
  };
}

// ── 今天还可以再做什么 ───────────────────────────────────────────────────

export interface MoreToDo { taskId: string; title: string; name: string; gain: number; reachesTarget: boolean; unit: string }

type MoreToDoTask = Pick<Task, "id" | "title" | "weeklyQuota" | "weeklyLog" | "practicePoints" | "practiceExtraScores" | "endDate"> & Partial<Pick<Task, "mainCategory" | "subCategory">>;

/**
 * 今天还能做、且本周还没达标的练习，以及再做一次能得几分（离达标只差一次的含 +2）。
 * "次"的练习今天已经记过就不算"还能做"。
 */
export function moreToDoToday(tasks: MoreToDoTask[], today: string): MoreToDo[] {
  const weekStart = getWeekStartKey(today);
  return tasks.flatMap((task) => {
    if (task.endDate && task.endDate < today) return [];
    const score = scorePracticeWeek(task, weekStart);
    if (score.reached) return [];
    if (score.unit === "次" && (task.weeklyLog?.[today] ?? 0) > 0) return [];
    const next = scoreFromCount(score.count + 1, score.target, score);
    return [{ taskId: task.id, title: task.title, name: practiceShortName(task), gain: next.total - score.total, reachesTarget: next.reached, unit: score.unit }];
  });
}

/** "钢琴 +2　背诗 +1　听写 +1"；差一次达标的写"钢琴再练 1 次 +4"（docs/TASK_09_points.md §9.4、§10） */
export function formatMoreToDo(items: MoreToDo[]): string {
  return items.map((item) => item.reachesTarget ? `${item.name}再${practiceVerb(item.name)} 1 ${item.unit} +${item.gain}` : `${item.name} +${item.gain}`).join("　");
}

/** 达标提示里的动词：钢琴"练"、阅读"读"，其余"做" */
export function practiceVerb(title: string): string {
  if (/钢琴|琴/.test(title)) return "练";
  if (/读|阅读|RAZ/i.test(title)) return "读";
  if (/背/.test(title)) return "背";
  if (/听写/.test(title)) return "写";
  return "做";
}

/**
 * 记一次后本周多得几分（可能为 0：已达标且多做不计分；"次"当天已记过）。
 * 传入本周所有练习，因为最后一项达标时，RAZ、FCE 语用多做的部分会一起开始计分（unlockExtrasWhenAllReached）。
 */
export function gainForLog(tasks: Task[], taskId: string, date: string, delta: number): number {
  const weekStart = getWeekStartKey(date);
  const weekTotal = (list: Task[]) => weekPracticeScores(list, weekStart).reduce((sum, item) => sum + item.total, 0);
  const after = tasks.map((task) => {
    if (task.id !== taskId) return task;
    const log = { ...(task.weeklyLog ?? {}) };
    log[date] = Math.max(0, (log[date] ?? 0) + delta);
    return { ...task, weeklyLog: log };
  });
  return weekTotal(after) - weekTotal(tasks);
}

// ── 兑现（2026-11-26，docs/TASK_09_points.md §5）─────────────────────────────

/** 兑现记录：记账里类型为“练习奖励”（allowance）的记录，只用到这几个字段 */
export interface RedeemEntry { id: string; type: string; date: string; amountCents: number; content?: string; deletedAt?: string; createdAt?: string }

/** 已挣积分总和：从 POINTS_START_WEEK 起每周得分（练习 + 提前完成 + 家长奖励）相加，每周不托底（扣成负数的周也照减） */
export const earnedPointsTotal = (history: WeekHistory[]) => history.reduce((sum, week) => sum + week.total, 0);

/** 没删的兑现记录，新的在前 */
export function redemptionsOf(entries: RedeemEntry[]): RedeemEntry[] {
  return entries.filter((entry) => entry.type === "allowance" && !entry.deletedAt)
    .sort((a, b) => b.date.localeCompare(a.date) || (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
}

/**
 * 待兑现积分 = 已挣积分总和 − 所有没删的练习奖励记录金额（1 分 = 1 元）。负数 = 多兑了，下次抵扣，不自动追回。
 * 不改任何得分计算，只是扣减；删掉一条兑现记录，这部分积分就回来。
 */
export function pendingRedeemPoints(history: WeekHistory[], entries: RedeemEntry[]): number {
  const redeemedCents = redemptionsOf(entries).reduce((sum, entry) => sum + entry.amountCents, 0);
  return Math.round(earnedPointsTotal(history) * 100 - redeemedCents / YUAN_PER_POINT) / 100;
}
