import { ArrowDown, ArrowUp, ChevronDown, Plus, Trash2, X } from "lucide-react";
import { addDays, addMonths, eachDayOfInterval, endOfMonth, endOfWeek, format, isSameMonth, startOfMonth, startOfWeek } from "date-fns";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { taskRepository } from "../data/taskRepository";
import { getRepository } from "../data/repositoryProvider";
import { getCalendarAnnotation } from "../data/calendarAnnotations";
import { courseHomeworkTitle, regularSchoolHomeworkTitle, schoolHomeworkTitle } from "../utils/taskMeta";
import { COURSE_HOMEWORK_CHIP, WEEKLY_TIMES_DEFAULT, getTaskDefaults, mergeTaskDefaults, type TouchedField } from "../utils/taskDefaults";
import { loadCustomTaskCategories, saveCustomTaskCategories, type CustomTaskCategories } from "../data/appSettingsRepository";
import type { Course, ExtraContentType, MainCategory, PlanPeriod, SchedulePattern, Task, TaskDisplay, TaskDraft, TaskStatus, TaskTimeType, WeeklyQuota } from "../types/task";
import { formatCompactDate, fromDateKey, getWeekStartKey, todayKey, toDateKey } from "../utils/date";
import { isTravelPauseEnabled } from "../utils/travelPause";
import { PRACTICE_POINTS_MAX, practiceSettingsForForm } from "../utils/points";
import { isParentDevice } from "../utils/device";
import { EXTRA_CONTENT_OPTIONS_SIMPLE, MAIN_CATEGORY_META, STATUS_META, SUB_CATEGORY_OPTIONS, TIME_TYPE_META, WEEKDAY_LABELS, courseOptionLabel, customSubCategoryValue, defaultSortOrder, interestContentType, isCourseTask, isCustomSubCategory, isOccurrenceSchedule, isValidSubCategory, subCategoryLabel } from "../utils/taskMeta";

// "事项"分类或"上课"内容类型默认在月计划中显示，不受上次使用偏好影响
const forceCalendarVisible = (draft: Pick<TaskDraft, "mainCategory" | "subCategory" | "extraContentType">) =>
  draft.mainCategory === "temporary" || isCourseTask(draft);

interface Props {
  task?: Task; initialDate?: string; onClose: () => void; onSave: (draft: TaskDraft, force?: boolean) => Promise<void>;
  /** 「保存并继续添加」：保存成功后由父组件用 carry 重新打开一张空白表单 */
  onContinue?: (carry: Partial<TaskDraft>, savedTitle: string) => void;
  /** 上一张表单带过来的分类和日期安排（连续添加时） */
  carry?: Partial<TaskDraft>;
  /** 这一轮连续添加里已经保存的任务名，显示在表头下 */
  justAdded?: string[];
}

/** 连续添加时带到下一张表单的字段：一级分类和整套日期安排；二级类型、标题、小项清空重选 */
const carryFrom = (draft: TaskDraft): Partial<TaskDraft> => ({
  mainCategory: draft.mainCategory, timeType: draft.timeType, schedulePattern: draft.schedulePattern,
  date: draft.date, startDate: draft.startDate, endDate: draft.endDate, recurrence: draft.recurrence, specificDates: draft.specificDates,
  rangeWeekdays: draft.rangeWeekdays, rolloverMode: draft.rolloverMode, allowRollover: draft.allowRollover,
  planPeriodId: draft.planPeriodId, applicablePeriodType: draft.applicablePeriodType,
});

/** 未完成处理（rolloverMode）的界面说法（2026-11-18 统一用语）；存储值不变 */
const ROLLOVER_CHOICES = [
  ["autoNextDay", "顺延至次日"],
  ["keepOverdue", "保留在逾期区"],
  ["skipIfMissed", "到期结束"],
] as const;
const rolloverText = (mode?: string) => ROLLOVER_CHOICES.find(([value]) => value === mode)?.[1] ?? "保留在逾期区";
/** 安排方式的界面说法：单日 / 时段（填开始和截止日期）/ 每周几次 / 重复 */
const TIME_TYPE_CHOICES: [TaskTimeType, string][] = [["singleDate", "单日"], ["dateRange", "时段"], ["weeklyTimes", "每周几次"], ["recurring", "重复"]];

/**
 * 新建任务的初始草稿（2026-11-18）：不沿用"上次的选择"，固定从最常用的 学校作业 / 语文 开始，
 * 安排和未完成处理按 getTaskDefaults 填好（所选日期周五就是周五至周日的时段）；
 * 标题"语文家庭作业"由下方的自动标题逻辑带出（假期里不带）。点开"添加任务"不用再先选分类。
 */
const newTaskDraft = (date: string): TaskDraft => mergeTaskDefaults({
  title: "", mainCategory: "school", subCategory: "chinese", timeType: "singleDate", schedulePattern: "singleDate", date, calendarVisibility: "show",
  status: "todo", rolloverMode: "autoNextDay", allowRollover: true, childVisible: true, sortOrder: defaultSortOrder("school", "chinese"), applicablePeriodType: "all",
}, getTaskDefaults("school", "chinese", date), new Set());

// R3：编辑入口可能传入 TaskDisplay（今日清单里的行），它的 status 已被覆盖成当天单日状态，
// 且带着 occurrenceDate 等运行时展示字段——这些一律不得进入保存的草稿（数据层写入口还有一道兜底清洗）。
/** 每周目标上限：RAZ 一周 10 本、练习册一周几十页都要放得下 */
const WEEKLY_TIMES_MAX = 50;
const WEEKLY_UNITS: WeeklyQuota["unit"][] = ["次", "本", "篇", "页", "题", "分钟"];

const strip = (task: Task): TaskDraft => { const { id: _id, createdAt: _createdAt, updatedAt: _updatedAt, occurrenceDate: _od, occurrenceStatus: _os, overrideDate: _ovd, overrideNote: _ovn, rolledFromDate: _rf, dayNotes: _dn, weeklyLog: _wl, ...draft } = task as Task & Partial<TaskDisplay>; return { ...draft, date: normalizeDate(draft.date), startDate: normalizeDate(draft.startDate), endDate: normalizeDate(draft.endDate), weekStart: normalizeDate(draft.weekStart), recurrence: draft.recurrence ? { ...draft.recurrence, startDate: normalizeDate(draft.recurrence.startDate)!, endDate: normalizeDate(draft.recurrence.endDate) } : undefined, specificDates: draft.specificDates?.map((date) => normalizeDate(date)!).filter(Boolean) }; };

export function TaskForm({ task, initialDate = todayKey(), onClose, onSave, onContinue, carry, justAdded = [] }: Props) {
  const [draft, setDraft] = useState<TaskDraft>(() => {
    if (task) return strip(task);
    const fresh = newTaskDraft(carry?.date ?? initialDate);
    if (!carry) return fresh;
    const mainCategory = carry.mainCategory ?? fresh.mainCategory;
    return { ...fresh, ...carry, mainCategory, subCategory: "", title: "", checklistItems: undefined, courseId: undefined,
      extraContentType: mainCategory === "extraHomework" ? "homework" : undefined, sortOrder: defaultSortOrder(mainCategory, "") };
  });
  // 手动改过的字段：默认值只填没改过的。连续添加带过来的日期安排和未完成处理视为手动设置
  const touched = useRef(new Set<TouchedField>(task ? ["timeType", "endDate", "rollover", "time"] : carry ? ["timeType", "endDate", "rollover"] : []));
  // 默认值按"所选日期"算（学校作业周一到周四 / 周五），不按录入当天
  const anchorDate = useRef(carry?.date ?? carry?.startDate ?? initialDate);
  const [periods, setPeriods] = useState<PlanPeriod[]>([]);
  const [periodsLoaded, setPeriodsLoaded] = useState(false);
  const checklistInputs = useRef<Record<string, HTMLInputElement | null>>({});
  const titleInput = useRef<HTMLInputElement>(null);
  const [checklistFocusId, setChecklistFocusId] = useState<string>();
  const [courses, setCourses] = useState<Course[]>([]);
  const [titleTouched, setTitleTouched] = useState(!!task?.title);
  const [periodTouched, setPeriodTouched] = useState(!!task?.id || !!carry);
  const [calendarVisibilityTouched, setCalendarVisibilityTouched] = useState(!!task);
  const [autoBoundHint, setAutoBoundHint] = useState("");
  const [customCategories, setCustomCategories] = useState<CustomTaskCategories>({});
  const [addingCategory, setAddingCategory] = useState(false);
  const [customCategoryName, setCustomCategoryName] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [pendingConflict, setPendingConflict] = useState<TaskDraft>();
  const [conflictTitle, setConflictTitle] = useState("");
  const [showMore, setShowMore] = useState(false);
  const continueAfterConflict = useRef(false);
  /**
   * 套用新建默认值（getTaskDefaults），只改没被手动改过的字段；编辑已有任务时不套用。
   * 在选分类、二级类型、上课 / 作业、课程以及改日期（单日的日期、时段的开始日期）时调用。
   */
  const applyDefaults = (current: TaskDraft, anchor = anchorDate.current, course?: Course): TaskDraft => task ? current
    : mergeTaskDefaults(current, getTaskDefaults(current.mainCategory, current.subCategory, anchor, { extraContentType: current.extraContentType, courses, course }), touched.current);
  const set = <K extends keyof TaskDraft>(key: K, value: TaskDraft[K]) => {
    if (key === "endDate") touched.current.add("endDate");
    if (key === "startTime" || key === "endTime") touched.current.add("time");
    if (key === "recurrence" || key === "specificDates") touched.current.add("timeType");
    // 改单日的日期 / 时段的开始日期：按新日期重新套默认（学校作业选到周五变成周五至周日）
    if ((key === "date" || (key === "startDate" && draft.timeType === "dateRange")) && typeof value === "string" && value) {
      anchorDate.current = value;
      setDraft((current) => applyDefaults({ ...current, [key]: value }, value));
      return;
    }
    setDraft((current) => ({ ...current, [key]: value }));
  };
  const input = "mt-1.5 w-full rounded-lg border border-ink/15 bg-white px-3.5 py-2.5 text-sm text-ink outline-none focus:border-primary focus:ring-2 focus:ring-primary/10";
  const detailInput = "mt-1 w-full rounded-md border border-ink/15 bg-white px-3 py-1.5 text-sm text-ink outline-none focus:border-primary focus:ring-2 focus:ring-primary/10";
  const label = "text-[13px] font-semibold text-muted";

  useEffect(() => { taskRepository.listPlanPeriods().then((value) => { setPeriods(value); setPeriodsLoaded(true); }).catch(() => setError("读取假期设置失败，请手动填写标题")); getRepository().listCourses().then(setCourses); loadCustomTaskCategories().then(setCustomCategories); const handler = (event: KeyboardEvent) => event.key === "Escape" && onClose(); window.addEventListener("keydown", handler); return () => window.removeEventListener("keydown", handler); }, [onClose]);
  const referenceDate = draft.date ?? draft.startDate ?? initialDate;
  const regularSchoolTitle = regularSchoolHomeworkTitle(draft, periods, getCalendarAnnotation(referenceDate).holidayStatus === "休");
  const courseTitle = courseHomeworkTitle(draft);
  const automaticTitle = draft.mainCategory === "school" ? regularSchoolTitle : courseTitle;
  useEffect(() => {
    if (task || titleTouched || !periodsLoaded || (draft.mainCategory !== "school" && !courseTitle)) return;
    const firstItemId = crypto.randomUUID();
    setDraft((current) => ({ ...current, title: automaticTitle,
      checklistItems: automaticTitle && !current.checklistItems?.length
        ? [{ id: firstItemId, title: "", done: false, sortOrder: 0 }] : current.checklistItems,
    }));
    if (automaticTitle && !draft.checklistItems?.length) setChecklistFocusId(firstItemId);
  }, [task, titleTouched, periodsLoaded, draft.mainCategory, automaticTitle, courseTitle]);
  useEffect(() => { if (checklistFocusId) checklistInputs.current[checklistFocusId]?.focus(); }, [checklistFocusId]);
  useEffect(() => { if (!calendarVisibilityTouched && forceCalendarVisible(draft) && draft.calendarVisibility !== "show") set("calendarVisibility", "show"); }, [draft.mainCategory, draft.subCategory, draft.extraContentType, calendarVisibilityTouched]);

  // 可选课程：进行中且在有效期内；编辑时始终保留已绑定的课程，避免结课后选项消失
  const selectableCourses = courses.filter((course) => {
    if (course.id === draft.courseId) return true;
    if (course.status !== "active") return false;
    const today = todayKey();
    if (course.startDate && course.startDate > today) return false;
    if (course.endDate && course.endDate < today) return false;
    return true;
  });
  // 选课后带出分类/上课/时间，并记录 courseId；选"不关联"则清除绑定
  const selectCourse = (courseId: string) => {
    if (!courseId) return set("courseId", undefined);
    const course = courses.find((item) => item.id === courseId);
    if (!course) return;
    setTitleTouched(true);
    setDraft((current) => applyDefaults({
      ...current,
      courseId,
      mainCategory: course.mainCategory,
      subCategory: course.subCategory,
      // 兴趣班课程：课程勾了"算作上课"，绑定的任务就记为上课（钢琴/游泳/轮滑不依赖这个标记也算上课）
      extraContentType: course.mainCategory === "extraHomework" ? (course.isClass ? "class" : (["class", "homework"].includes(course.extraContentType ?? "") ? course.extraContentType : "homework"))
        : course.mainCategory === "interestClass" ? interestContentType(course.isClass) : undefined,
      title: current.title.trim() ? current.title : course.name,
      sortOrder: defaultSortOrder(course.mainCategory, course.subCategory),
      startTime: course.schedule?.startTime ?? current.startTime,
      endTime: course.schedule?.endTime ?? current.endTime,
    }, anchorDate.current, course));
  };

  useEffect(() => {
    if (periodTouched || !periods.length) return;
    const holidays = periods.filter((p) => p.type === "holiday");
    if (!holidays.length) return;

    let targetHolidayId: string | undefined = undefined;
    let valid = false;
    let hint = "";

    if (draft.timeType === "singleDate" && draft.date) {
      const holiday = holidays.find((p) => draft.date! >= p.startDate && draft.date! <= p.endDate);
      if (holiday) { targetHolidayId = holiday.id; valid = true; hint = `已根据日期自动归属：${holiday.name}`; }
      else { valid = true; hint = ""; }
    } else if (draft.timeType === "recurring" && draft.schedulePattern === "specificDates" && draft.specificDates?.length) {
      const matchedHolidays = draft.specificDates.map((date) => holidays.find((p) => date >= p.startDate && date <= p.endDate));
      const first = matchedHolidays[0];
      const allSame = matchedHolidays.every((h) => h?.id === first?.id);
      if (allSame && first) { targetHolidayId = first.id; valid = true; hint = `已根据日期自动归属：${first.name}`; }
      else if (!allSame) { hint = "日期跨越平时和假期，请手动选择阶段"; }
      else { valid = true; hint = ""; }
    } else if ((draft.timeType === "dateRange" || (draft.timeType === "recurring" && ["dateRangeDaily", "dateRangeWeekdays"].includes(draft.schedulePattern ?? ""))) && draft.startDate && draft.endDate) {
      const startHoliday = holidays.find((p) => draft.startDate! >= p.startDate && draft.startDate! <= p.endDate);
      const endHoliday = holidays.find((p) => draft.endDate! >= p.startDate && draft.endDate! <= p.endDate);
      if (startHoliday && startHoliday.id === endHoliday?.id) { targetHolidayId = startHoliday.id; valid = true; hint = `已根据日期自动归属：${startHoliday.name}`; }
      else {
        const spansHoliday = holidays.some(h => draft.startDate! <= h.endDate && draft.endDate! >= h.startDate);
        if (startHoliday || endHoliday || spansHoliday) {
          hint = "日期跨越平时和假期，请手动选择阶段";
        } else {
          valid = true; hint = "";
        }
      }
    } else if (draft.timeType === "recurring" && ["dailyRecurring", "weeklyRecurring"].includes(draft.schedulePattern ?? "") && draft.recurrence?.startDate && draft.recurrence?.endDate) {
      const startHoliday = holidays.find((p) => draft.recurrence!.startDate! >= p.startDate && draft.recurrence!.startDate! <= p.endDate);
      const endHoliday = holidays.find((p) => draft.recurrence!.endDate! >= p.startDate && draft.recurrence!.endDate! <= p.endDate);
      if (startHoliday && startHoliday.id === endHoliday?.id) { targetHolidayId = startHoliday.id; valid = true; hint = `已根据日期自动归属：${startHoliday.name}`; }
      else {
        const spansHoliday = holidays.some(h => draft.recurrence!.startDate! <= h.endDate && draft.recurrence!.endDate! >= h.startDate);
        if (startHoliday || endHoliday || spansHoliday) {
          hint = "日期跨越平时和假期，请手动选择阶段";
        } else {
          valid = true; hint = "";
        }
      }
    } else if (draft.timeType === "weekGoal" && draft.weekStart) {
      const wStart = draft.weekStart;
      const wEnd = toDateKey(endOfWeek(fromDateKey(wStart), { weekStartsOn: 1 }));
      const startHoliday = holidays.find((p) => wStart >= p.startDate && wStart <= p.endDate);
      const endHoliday = holidays.find((p) => wEnd >= p.startDate && wEnd <= p.endDate);
      if (startHoliday && startHoliday.id === endHoliday?.id) { targetHolidayId = startHoliday.id; valid = true; hint = `已根据日期自动归属：${startHoliday.name}`; }
      else if (startHoliday || endHoliday) { hint = "日期跨越平时和假期，请手动选择阶段"; }
      else { valid = true; hint = ""; }
    } else if (draft.timeType === "assignmentWindow" && draft.assignmentWindow?.startDate && draft.assignmentWindow?.endDate) {
      const wStart = draft.assignmentWindow.startDate;
      const wEnd = draft.assignmentWindow.endDate;
      const startHoliday = holidays.find((p) => wStart >= p.startDate && wStart <= p.endDate);
      const endHoliday = holidays.find((p) => wEnd >= p.startDate && wEnd <= p.endDate);
      if (startHoliday && startHoliday.id === endHoliday?.id) { targetHolidayId = startHoliday.id; valid = true; hint = `已根据日期自动归属：${startHoliday.name}`; }
      else if (startHoliday || endHoliday) { hint = "日期跨越平时和假期，请手动选择阶段"; }
      else { valid = true; hint = ""; }
    }

    setAutoBoundHint(hint);
    if (valid) {
      setDraft((current) => {
        const nextPeriodId = targetHolidayId ?? undefined;
        let nextType = current.applicablePeriodType;
        if (targetHolidayId) nextType = "holiday";
        else if (current.applicablePeriodType === "holiday") nextType = "regular";
        if (current.planPeriodId === nextPeriodId && current.applicablePeriodType === nextType) return current;
        return { ...current, planPeriodId: nextPeriodId, applicablePeriodType: nextType };
      });
    }
  }, [draft.timeType, draft.schedulePattern, draft.date, draft.startDate, draft.endDate, draft.specificDates, draft.weekStart, draft.assignmentWindow, draft.recurrence, periods, periodTouched]);

  const changeMain = (mainCategory: MainCategory) => {
    // 切换分类后二级类型置空、必须手动选择，不静默落到第一项（选中后由 changeSub 补齐标题 / 默认安排）
    const subCategory = "";
    const extraContentType: ExtraContentType | undefined = mainCategory === "extraHomework" ? "homework" : undefined;
    setAddingCategory(false);
    setCustomCategoryName("");
    setDraft((current) => applyDefaults({
      ...current, mainCategory, subCategory, courseId: undefined, title: titleTouched ? current.title : "",
      weeklyQuota: undefined, extraContentType, sortOrder: defaultSortOrder(mainCategory, subCategory),
    }));
  };
  const changeSub = (subCategory: string) => {
    const isReading = draft.mainCategory === "extraHomework" && subCategory === "reading";
    setDraft((current) => {
      // 兴趣班：只有"其他兴趣班"用任务级"算作上课"标记（默认勾上）；换到其他二级类型必须清掉，
      // 否则钢琴练习会带着残留的 class 标记被算成上课
      const extraContentType = isReading ? undefined
        : draft.mainCategory === "extraHomework" ? (current.extraContentType ?? "homework")
        : draft.mainCategory === "interestClass" ? (["otherInterest"].includes(subCategory) || isCustomSubCategory(subCategory) ? interestContentType(true) : undefined)
        : current.extraContentType;
      return {
      ...current, subCategory, courseId: undefined,
      extraContentType,
      title: isReading ? "" : (titleTouched ? current.title : current.mainCategory === "school"
        ? regularSchoolHomeworkTitle({ ...current, subCategory }, periods, getCalendarAnnotation(current.date ?? current.startDate ?? initialDate).holidayStatus === "休")
        : defaultTitle(current.mainCategory, subCategory, current.extraContentType)),
      sortOrder: defaultSortOrder(current.mainCategory, subCategory),
    }; });
    setDraft((current) => applyDefaults(current));
    if (isReading) setTitleTouched(false);
  };
  const changeExtraContent = (extraContentType: ExtraContentType) => {
    setDraft((current) => applyDefaults({ ...current, extraContentType,
      title: titleTouched ? current.title : defaultTitle(current.mainCategory, current.subCategory, extraContentType),
    }));
  };
  const addCustomCategory = async () => {
    const label = customCategoryName.trim();
    if (!label || draft.mainCategory === "readingPlan") return;
    const existing = customCategories[draft.mainCategory] ?? [];
    const staticDuplicate = SUB_CATEGORY_OPTIONS[draft.mainCategory].some((item) => item.label === label);
    if (staticDuplicate || existing.some((item) => item.label === label)) return setError("这个分类已经存在");
    const item = { value: customSubCategoryValue(label), label };
    const next = { ...customCategories, [draft.mainCategory]: [...existing, item] };
    setCustomCategories(next);
    setCustomCategoryName("");
    setAddingCategory(false);
    changeSub(item.value);
    try { await saveCustomTaskCategories(next); } catch (reason) { setError(reason instanceof Error ? reason.message : "保存自定义分类失败"); }
  };
  const changeTimeType = (timeType: TaskTimeType) => { touched.current.add("timeType"); setDraft((current) => ({
    ...current, timeType,
    schedulePattern: timeType === "recurring" ? current.schedulePattern === "singleDate" ? "weeklyRecurring" : current.schedulePattern : "singleDate",
    date: timeType === "singleDate" ? current.date ?? initialDate : undefined,
    // 已有的重复任务改成每周几次：从今天开始（以前的日子留在原任务里，见 convertToWeeklyTimes）
    startDate: timeType === "weeklyTimes" && task && isOccurrenceSchedule(task) ? todayKey()
      : ["dateRange", "recurring", "weeklyTimes"].includes(timeType) ? current.startDate ?? initialDate : undefined,
    // 每周几次默认不设结束日（长期做），需要时再填
    endDate: ["dateRange", "recurring"].includes(timeType) ? current.endDate ?? initialDate : undefined,
    weeklyQuota: timeType === "weeklyTimes" ? current.weeklyQuota ?? WEEKLY_TIMES_DEFAULT : current.mainCategory === "readingPlan" ? current.weeklyQuota : undefined,
    weekStart: timeType === "weekGoal" ? current.weekStart ?? getWeekStartKey(initialDate) : undefined,
    assignmentWindow: timeType === "assignmentWindow" ? current.assignmentWindow ?? { startDate: initialDate, endDate: initialDate } : undefined,
    recurrence: timeType === "recurring" ? current.recurrence ?? { frequency: "weekly", weekdays: [new Date(`${initialDate}T00:00:00`).getDay()], startDate: initialDate } : undefined,
  })); };
  const changePattern = (schedulePattern: SchedulePattern) => { touched.current.add("timeType"); setDraft((current) => ({
    ...current, schedulePattern,
    recurrence: schedulePattern === "weeklyRecurring" ? current.recurrence ?? { frequency: "weekly", weekdays: [1], startDate: initialDate } : schedulePattern === "dailyRecurring" ? { frequency: "daily", startDate: current.recurrence?.startDate ?? initialDate, endDate: current.recurrence?.endDate } : undefined,
    specificDates: schedulePattern === "specificDates" ? current.specificDates ?? [initialDate] : undefined,
    startDate: ["dateRangeDaily", "dateRangeWeekdays"].includes(schedulePattern) ? current.startDate ?? initialDate : current.startDate,
    endDate: ["dateRangeDaily", "dateRangeWeekdays"].includes(schedulePattern) ? current.endDate ?? initialDate : current.endDate,
  })); };
  const toggleDays = (day: number, field: "allowedWeekdays" | "recurrence" | "rangeWeekdays") => {
    const values = field === "recurrence" ? draft.recurrence?.weekdays ?? [] : field === "rangeWeekdays" ? draft.rangeWeekdays ?? [] : draft.allowedWeekdays ?? [];
    const next = values.includes(day) ? values.filter((item) => item !== day) : [...values, day];
    if (field === "recurrence") set("recurrence", { ...draft.recurrence!, weekdays: next }); else set(field, next);
  };
  const updateQuota = (changes: Partial<WeeklyQuota>) => set("weeklyQuota", { enabled: true, targetCount: 1, unit: "本", isWeeklyRecurring: true, allowAutoDistribute: true, allowRollover: true, ...draft.weeklyQuota, ...changes });
  const addChecklist = () => {
    const id = crypto.randomUUID();
    setDraft((current) => ({ ...current, checklistItems: [...(current.checklistItems ?? []), { id, title: "", done: false, sortOrder: current.checklistItems?.length ?? 0 }] }));
    setChecklistFocusId(id);
  };
  const moveChecklist = (index: number, direction: -1 | 1) => { const items = [...(draft.checklistItems ?? [])]; const target = index + direction; if (target < 0 || target >= items.length) return; [items[index], items[target]] = [items[target], items[index]]; set("checklistItems", items.map((item, order) => ({ ...item, sortOrder: order }))); };

  const submit = async (event: FormEvent, mode: "close" | "continue" = "close") => {
    event.preventDefault(); setError("");
    // 切换分类后未选二级类型（空值）一律拦下；编辑历史任务时放行旧版遗留的二级类型值，避免连改都改不了
    if (!draft.subCategory || (!task && !isValidSubCategory(draft.mainCategory, draft.subCategory))) return setError("请选择二级类型");
    if (!draft.title.trim() && draft.mainCategory !== "interestClass" && !(draft.mainCategory === "extraHomework" && draft.subCategory === "reading")) return setError("请填写任务标题");
    if (draft.endTime && (!draft.startTime || draft.endTime <= draft.startTime)) return setError("结束时间必须晚于开始时间");
    if ((draft.timeType === "dateRange" || (draft.timeType === "recurring" && ["dateRangeDaily", "dateRangeWeekdays"].includes(draft.schedulePattern ?? ""))) && (!draft.startDate || !draft.endDate || draft.startDate > draft.endDate)) return setError("开始和截止日期不正确");
    if (draft.timeType === "recurring" && draft.schedulePattern === "specificDates" && !draft.specificDates?.length) return setError("请至少填写一个指定日期");
    if (draft.timeType === "weeklyTimes" && (!draft.startDate || !(draft.weeklyQuota?.targetCount && draft.weeklyQuota.targetCount >= 1))) return setError("请填写每周几次和从哪天开始");
    if (draft.timeType === "recurring" && draft.schedulePattern === "weeklyRecurring" && !draft.recurrence?.weekdays?.length) return setError("请至少选择一个重复星期");
    if (draft.timeType === "assignmentWindow" && (!draft.assignmentWindow?.startDate || !draft.assignmentWindow.endDate || draft.assignmentWindow.startDate > draft.assignmentWindow.endDate)) return setError("作业周期不正确");
    setSaving(true);
    const normalizedWeek = normalizeDate(draft.weekStart);
    // 每周练习积分（docs/TASK_09_points.md §3）：设过的照存；没设过的按显示名套预设（新建"小白欧24页-25页"自动每页 2 分），
    // 都没有就默认每次 1 分、多做计分。iPad 上不显示这两项，保存时原样保留。不是每周几次的不带这两项
    const practiceSettings = practiceSettingsForForm(draft);
    const practice = draft.timeType === "weeklyTimes"
      ? { practicePoints: practiceSettings.points, practiceExtraScores: practiceSettings.extraScores }
      : { practicePoints: undefined, practiceExtraScores: undefined };
    // 每周几次保存时去掉结束日（每周照常出现）；已经“不再安排”的保留，恢复用“继续安排”
    const weeklyEnd = draft.timeType === "weeklyTimes" ? { endDate: task?.timeType === "weeklyTimes" && task.endDate && task.endDate < todayKey() ? task.endDate : undefined } : {};
    const cleaned = { ...draft, ...practice, ...weeklyEnd, title: draft.title.trim(), checklistItems: draft.timeType === "weeklyTimes" ? undefined : draft.checklistItems?.filter((item) => item.title.trim()).map((item, index) => ({ ...item, title: item.title.trim(), sortOrder: index })), weekStart: normalizedWeek ? getWeekStartKey(normalizedWeek) : undefined };
    try {
      await onSave(cleaned);
      if (mode === "continue" && !task && onContinue) onContinue(carryFrom(cleaned), cleaned.title || subCategoryLabel(cleaned.mainCategory, cleaned.subCategory));
      else onClose();
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "保存失败";
      if (message.startsWith("TIME_CONFLICT:")) { continueAfterConflict.current = mode === "continue"; setPendingConflict(cleaned); setConflictTitle(message.slice("TIME_CONFLICT:".length)); setError(""); }
      else setError(message);
      setSaving(false);
    }
  };

  const reading = draft.mainCategory === "readingPlan";
  const homework = draft.mainCategory === "school" || draft.mainCategory === "extraHomework";
  const recurring = draft.timeType === "recurring";
  const customSubCategories = draft.mainCategory === "readingPlan" ? [] : customCategories[draft.mainCategory] ?? [];
  const subCategoryOptions = [...SUB_CATEGORY_OPTIONS[draft.mainCategory], ...customSubCategories];
  if (draft.subCategory && !subCategoryOptions.some((item) => item.value === draft.subCategory)) {
    subCategoryOptions.push({ value: draft.subCategory, label: subCategoryLabel(draft.mainCategory, draft.subCategory) });
  }
  const showTimeInline = isCourseTask(draft) || !!draft.startTime;
  const segment = (active: boolean) => `min-h-10 rounded-lg border px-2 text-sm font-semibold transition-colors ${active ? "border-primary bg-primary text-white" : "border-ink/10 bg-white text-muted hover:border-primary/30 hover:text-ink"}`;
  const chip = (active: boolean) => `min-h-9 rounded-lg px-3 text-sm font-semibold transition-colors ${active ? "bg-primary text-white" : "bg-white text-muted ring-1 ring-inset ring-ink/10 hover:text-ink"}`;
  const sectionTitle = "text-base font-bold text-ink";
  const moreSummary = [draft.timeType === "weeklyTimes" ? "" : `未完成：${rolloverText(draft.rolloverMode)}`, !showTimeInline && draft.startTime ? `${draft.startTime}${draft.endTime ? `–${draft.endTime}` : ""}` : "", draft.note ? "有备注" : ""].filter(Boolean).join(" · ");
  const timeFields = <div className="grid grid-cols-[auto_minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-x-2 gap-y-1.5"><label htmlFor="task-start-time" className={label}>开始</label><div className="flex items-center gap-1"><input id="task-start-time" aria-label="开始时间" type="time" value={draft.startTime ?? ""} onChange={(event) => set("startTime", event.target.value || undefined)} className="w-full min-w-0 rounded-lg border border-ink/15 bg-white px-2.5 py-2 text-sm text-ink outline-none focus:border-primary" />{draft.startTime && <button type="button" aria-label="清除开始时间" title="清除开始时间" onClick={() => set("startTime", undefined)} className="rounded p-1 text-muted hover:bg-white hover:text-ink"><X className="h-3.5 w-3.5" /></button>}</div><label htmlFor="task-end-time" className={label}>结束</label><div className="flex items-center gap-1"><input id="task-end-time" aria-label="结束时间" type="time" value={draft.endTime ?? ""} onChange={(event) => set("endTime", event.target.value || undefined)} className="w-full min-w-0 rounded-lg border border-ink/15 bg-white px-2.5 py-2 text-sm text-ink outline-none focus:border-primary" />{draft.endTime && <button type="button" aria-label="清除结束时间" title="清除结束时间" onClick={() => set("endTime", undefined)} className="rounded p-1 text-muted hover:bg-white hover:text-ink"><X className="h-3.5 w-3.5" /></button>}</div></div>;

  return <div className="fixed inset-0 z-50 flex items-end justify-center bg-ink/45 backdrop-blur-sm sm:items-center sm:p-5" onMouseDown={(event) => event.target === event.currentTarget && onClose()}><form onSubmit={(event) => submit(event)} className="max-h-[96vh] w-full max-w-2xl overflow-y-auto rounded-t-lg bg-paper shadow-2xl sm:rounded-lg">
    <header className="sticky top-0 z-10 border-b border-white/10 bg-ink px-5 py-4 text-white sm:px-7"><div className="flex items-center justify-between"><h2 className="text-xl font-bold">{task ? "编辑任务" : justAdded.length ? "继续添加" : "添加任务"}</h2><button type="button" aria-label="关闭" onClick={onClose} className="rounded-lg bg-white/10 p-2 text-white/70 hover:bg-white/15 hover:text-white"><X className="h-5 w-5" /></button></div>{justAdded.length > 0 && <p className="mt-1 truncate text-[13px] text-white/70">已添加 {justAdded.length} 项：{justAdded.join("、")}</p>}</header>
    <div className="space-y-6 px-5 py-6 sm:px-7">

      {/* ── 1. 做什么 ── */}
      <section className="space-y-4">
        <h3 className={sectionTitle}>做什么</h3>
        {selectableCourses.length > 0 && <label className={label}>从课程带出（可选）<select value={draft.courseId ?? ""} onChange={(e) => selectCourse(e.target.value)} className={input}><option value="">不关联课程</option>{selectableCourses.map((course) => <option key={course.id} value={course.id}>{courseOptionLabel(course, selectableCourses)}</option>)}</select></label>}

        <div><p className={label}>分类</p><div className="mt-1.5 grid grid-cols-4 gap-1.5">{Object.entries(MAIN_CATEGORY_META).filter(([value]) => value !== "readingPlan").map(([value, meta]) => <button key={value} type="button" onClick={() => changeMain(value as MainCategory)} className={segment(draft.mainCategory === value)}>{meta.label}</button>)}</div>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">{subCategoryOptions.map((item) => <button key={item.value} type="button" onClick={() => changeSub(item.value)} className={chip(draft.subCategory === item.value)}>{item.label}</button>)}{draft.mainCategory !== "readingPlan" && <button type="button" aria-label="添加自定义分类" title="添加自定义分类" onClick={() => { setAddingCategory(true); setError(""); }} className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-dashed border-primary/40 bg-white text-primary hover:bg-primary/5"><Plus className="h-4 w-4" /></button>}</div>
          {!draft.subCategory && <p className="mt-1.5 text-[13px] text-alert">请选一个{draft.mainCategory === "school" || draft.mainCategory === "extraHomework" ? "学科" : "类型"}</p>}
          {addingCategory && <div className="mt-2 flex max-w-sm items-center gap-1.5"><input autoFocus value={customCategoryName} onChange={(event) => setCustomCategoryName(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void addCustomCategory(); } }} placeholder="例如：跳绳课" className="min-w-0 flex-1 rounded-lg border border-primary/30 bg-white px-3 py-2 text-sm outline-none focus:border-primary" /><button type="button" onClick={() => void addCustomCategory()} className="rounded-lg bg-primary px-3 py-2 text-sm font-semibold text-white">添加</button><button type="button" aria-label="取消添加分类" onClick={() => { setAddingCategory(false); setCustomCategoryName(""); }} className="rounded p-1.5 text-muted hover:bg-white"><X className="h-4 w-4" /></button></div>}
        </div>

        {draft.mainCategory === "interestClass" && (draft.subCategory === "otherInterest" || isCustomSubCategory(draft.subCategory)) && <label className="flex items-center gap-2 text-sm text-stone-600"><input type="checkbox" checked={draft.extraContentType === "class"} onChange={(e) => setDraft((current) => applyDefaults({ ...current, extraContentType: interestContentType(e.target.checked) }))} className="h-4 w-4 rounded" />算作上课</label>}

        {draft.mainCategory === "extraHomework" && draft.subCategory !== "reading" && <div><p className={label}>是上课还是作业</p><div className="mt-1.5 grid max-w-xs grid-cols-2 gap-1.5">{EXTRA_CONTENT_OPTIONS_SIMPLE.map((item) => <button key={item.value} type="button" onClick={() => changeExtraContent(item.value)} className={segment(draft.extraContentType === item.value)}>{item.label}</button>)}</div></div>}

        <div>
          {courseTitle && <div className="mb-2 flex gap-1.5">
            <button type="button" onClick={() => { setTitleTouched(false); set("title", courseTitle); if (!draft.checklistItems?.length) addChecklist(); else checklistInputs.current[draft.checklistItems[0].id]?.focus(); }} className={chip(draft.title === courseTitle)}>{COURSE_HOMEWORK_CHIP[draft.subCategory] ?? courseTitle}</button>
            <button type="button" onClick={() => { setTitleTouched(true); set("title", ""); titleInput.current?.focus(); }} className={chip(titleTouched && draft.title !== courseTitle)}>自定义标题</button>
          </div>}
          {draft.mainCategory === "school" && schoolHomeworkTitle(draft.subCategory) && <div className="mb-2 flex gap-1.5">
            <button type="button" onClick={() => { setTitleTouched(!regularSchoolTitle || !!task); set("title", schoolHomeworkTitle(draft.subCategory)); if (!draft.checklistItems?.length) addChecklist(); else checklistInputs.current[draft.checklistItems[0].id]?.focus(); }} className={chip(draft.title === schoolHomeworkTitle(draft.subCategory))}>家庭作业</button>
            <button type="button" onClick={() => { setTitleTouched(true); set("title", ""); titleInput.current?.focus(); }} className={chip(titleTouched && draft.title !== schoolHomeworkTitle(draft.subCategory))}>自定义标题</button>
          </div>}
          <label className={label}>标题{draft.mainCategory === "interestClass" || (draft.mainCategory === "extraHomework" && draft.subCategory === "reading") ? "（可不填）" : ""}<input ref={titleInput} autoFocus value={draft.title} onChange={(e) => { setTitleTouched(true); setDraft((current) => ({ ...current, title: e.target.value })); }} className={input} placeholder={draft.mainCategory === "interestClass" || (draft.mainCategory === "extraHomework" && draft.subCategory === "reading") ? "不填就显示分类名" : "要做的事，例如：数学练习册第 12 页"} /></label>
        </div>

        {homework && draft.timeType !== "weeklyTimes" && (!isCourseTask(draft) || !!draft.checklistItems?.length) && <div><div className="flex items-center justify-between"><p className={label}>小项（孩子逐项打勾）</p><button type="button" onClick={addChecklist} className="inline-flex min-h-9 items-center gap-1 rounded-lg px-2.5 text-sm font-semibold text-primary hover:bg-primary/5"><Plus className="h-4 w-4" />加一项</button></div>{!!draft.checklistItems?.length && <div className="mt-1.5 space-y-1.5">{draft.checklistItems.map((item, index) => <div key={item.id} className="flex items-center gap-1.5"><input ref={(node) => { checklistInputs.current[item.id] = node; }} aria-label={`小项 ${index + 1}`} value={item.title} onChange={(e) => set("checklistItems", draft.checklistItems?.map((value) => value.id === item.id ? { ...value, title: e.target.value } : value))} onKeyDown={(event) => { if (event.key !== "Enter" || event.nativeEvent.isComposing) return; event.preventDefault(); if (!item.title.trim()) return; const next = draft.checklistItems?.[index + 1]; if (next) checklistInputs.current[next.id]?.focus(); else addChecklist(); }} className="min-w-0 flex-1 rounded-lg border border-ink/15 bg-white px-3 py-2 text-sm" placeholder="回车再加一项" /><button type="button" aria-label="上移" title="上移" onClick={() => moveChecklist(index, -1)} className="p-1 text-muted"><ArrowUp className="h-4 w-4" /></button><button type="button" aria-label="下移" title="下移" onClick={() => moveChecklist(index, 1)} className="p-1 text-muted"><ArrowDown className="h-4 w-4" /></button><button type="button" aria-label="删除小项" title="删除小项" onClick={() => set("checklistItems", draft.checklistItems?.filter((value) => value.id !== item.id))} className="p-1"><Trash2 className="h-4 w-4 text-rose-400" /></button></div>)}</div>}</div>}
      </section>

      {/* ── 2. 哪天做（按分类给默认安排，见 utils/taskDefaults） ── */}
      <section className="space-y-3 border-t border-ink/10 pt-5">
        <h3 className={sectionTitle}>哪天做</h3>
        {!reading && ["singleDate", "dateRange", "weeklyTimes", "recurring"].includes(draft.timeType) && <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">{TIME_TYPE_CHOICES.map(([value, text]) => <button key={value} type="button" onClick={() => changeTimeType(value)} className={segment(draft.timeType === value)}>{text}</button>)}</div>}
        {draft.timeType === "weeklyTimes" && <WeeklyTimesFields draft={draft} set={set} input={input} label={label} chip={chip} />}
        {task?.timeType === "weeklyTimes" && draft.timeType !== "weeklyTimes" && !!task.weeklyLog && Object.keys(task.weeklyLog).length > 0 && <p className="text-[13px] text-muted">原任务今天结束，已记录的次数保留。</p>}
        {task && isOccurrenceSchedule(task) && draft.timeType === "weeklyTimes" && <p className="text-[13px] text-muted">原任务今天结束，历史记录保留。</p>}

        {draft.timeType === "singleDate" && <DayPicker value={draft.date} onChange={(value) => set("date", value)} chip={chip} input={input} />}
        {draft.timeType === "dateRange" && <DateRange draft={draft} set={set} input={input} label={label} />}
        {recurring && <div className="space-y-2"><div className={`grid gap-2 ${["dailyRecurring", "weeklyRecurring"].includes(draft.schedulePattern ?? "") ? "sm:grid-cols-3" : ""}`}><label className={label}>怎么重复<select value={draft.schedulePattern ?? "weeklyRecurring"} onChange={(e) => changePattern(e.target.value as SchedulePattern)} className={input}><option value="dailyRecurring">每天</option><option value="weeklyRecurring">每周固定几天</option><option value="specificDates">挑几个日子</option><option value="dateRangeDaily">一段时间内每天都做</option><option value="dateRangeWeekdays">一段时间内每周固定几天</option></select></label>{["dailyRecurring", "weeklyRecurring"].includes(draft.schedulePattern ?? "") && <><DateField title="从哪天开始" value={draft.recurrence?.startDate} onChange={(value) => set("recurrence", { ...draft.recurrence!, startDate: value })} input={input} label={label} /><DateField title="到哪天结束（可空）" value={draft.recurrence?.endDate} onChange={(value) => set("recurrence", { ...draft.recurrence!, endDate: value || undefined })} input={input} label={label} /></>}</div>{draft.schedulePattern === "weeklyRecurring" && <WeekdayPicker values={draft.recurrence?.weekdays ?? []} onToggle={(day) => toggleDays(day, "recurrence")} title="每周哪几天" />}{draft.schedulePattern === "specificDates" && <MultiDatePicker values={draft.specificDates ?? []} onChange={(values) => set("specificDates", values)} initialDate={initialDate} />}{["dateRangeDaily", "dateRangeWeekdays"].includes(draft.schedulePattern ?? "") && <DateRange draft={draft} set={set} input={input} label={label} />}{draft.schedulePattern === "dateRangeWeekdays" && <WeekdayPicker values={draft.rangeWeekdays ?? []} onToggle={(day) => toggleDays(day, "rangeWeekdays")} title="每周哪几天" />}<Check label="旅游期间暂停" checked={isTravelPauseEnabled(draft)} onChange={(value) => set("pauseDuringTravel", value)} /></div>}

        {showTimeInline && <div><p className={label}>上课时间</p><div className="mt-1.5">{timeFields}</div></div>}
        {recurring && !!task?.timeHistory?.length && <p className="text-[13px] text-amber-800">这里显示的是 {task.timeHistory.at(-1)?.before} 起的时间。修改时间会统一整个系列，包括以前的安排。想保留之前的时间，请在电脑端今日清单的「…」菜单选「改今日及以后」。</p>}
      </section>

      {/* 每天记下的"做了什么"（今日页标题后的小本子写的），这里只回看；表单保存不改动这些记录 */}
      {task?.dayNotes && Object.keys(task.dayNotes).length > 0 && <DayNotesHistory notes={task.dayNotes} />}

      {/* ── 3. 更多设置（默认收起，摘要里能看到当前选择） ── */}
      <section className="border-t border-ink/10 pt-2">
        <button type="button" onClick={() => setShowMore((v) => !v)} aria-expanded={showMore} className="flex min-h-11 w-full items-center justify-between gap-3 text-left"><span className="min-w-0"><span className="block text-base font-bold text-ink">更多设置</span>{!showMore && <span className="block truncate text-[13px] text-muted">{moreSummary}</span>}</span><ChevronDown className={`h-4 w-4 shrink-0 text-muted transition-transform ${showMore ? "rotate-180" : ""}`} /></button>

        {showMore && <div className="mt-2 space-y-4">
          {draft.timeType !== "weeklyTimes" && <div><p className={label}>未完成处理</p><div className="mt-1.5 grid grid-cols-3 gap-1.5">{ROLLOVER_CHOICES.map(([value, text]) => <button key={value} type="button" onClick={() => { touched.current.add("rollover"); set("rolloverMode", value); set("allowRollover", value === "autoNextDay"); }} className={segment(draft.rolloverMode === value)}>{text}</button>)}</div><p className="mt-1.5 text-[13px] text-muted">{draft.rolloverMode === "autoNextDay" ? "没完成就出现在第二天，直到做完。" : draft.rolloverMode === "skipIfMissed" ? "到期没完成就结束，不进逾期区。" : "留在原日期，之后每天在“逾期未完成”里提醒。"}</p></div>}

          {!showTimeInline && <div><p className={label}>时间（可选）</p><div className="mt-1.5">{timeFields}</div></div>}

          {!reading && task && ["weekGoal", "assignmentWindow"].includes(task.timeType) && <label className={label}>任务类型<select value={draft.timeType} onChange={(e) => changeTimeType(e.target.value as TaskTimeType)} className={input}>{(["singleDate", "dateRange", "recurring", task.timeType] as TaskTimeType[]).filter((value, index, values) => values.indexOf(value) === index).map((value) => <option key={value} value={value}>{value === "recurring" ? "重复" : TIME_TYPE_META[value]}</option>)}</select></label>}
          {reading && <div className="rounded-lg bg-cyan-50 px-4 py-3 text-sm font-medium text-cyan-800">每周目标（周一到周日任意完成，不绑定固定星期）</div>}
          {draft.timeType === "weekGoal" && <DateField title="首次执行周" value={draft.weekStart} onChange={(value) => set("weekStart", value)} input={detailInput} label={label} required />}
          {draft.timeType === "assignmentWindow" && <div className="rounded-lg border border-emerald-100 bg-emerald-50/40 p-2.5"><p className="mb-1.5 text-sm font-semibold">课后作业周期</p><div className="grid gap-2 sm:grid-cols-3"><DateField title="来源课程" value={draft.assignmentWindow?.sourceClassDate} onChange={(value) => set("assignmentWindow", { ...draft.assignmentWindow!, sourceClassDate: value })} input={detailInput} label={label} /><DateField title="开始" value={draft.assignmentWindow?.startDate} onChange={(value) => set("assignmentWindow", { ...draft.assignmentWindow!, startDate: value })} input={detailInput} label={label} /><DateField title="截止" value={draft.assignmentWindow?.endDate} onChange={(value) => set("assignmentWindow", { ...draft.assignmentWindow!, endDate: value })} input={detailInput} label={label} /></div></div>}
          {reading && <div className="rounded-lg border border-cyan-100 bg-cyan-50/40 p-3"><div className="grid grid-cols-2 gap-2"><label className={label}>每周目标<input type="number" min="1" value={draft.weeklyQuota?.targetCount ?? 1} onChange={(e) => updateQuota({ targetCount: Number(e.target.value) || 1 })} className={input} /></label><label className={label}>单位<select value={draft.weeklyQuota?.unit ?? "本"} onChange={(e) => updateQuota({ unit: e.target.value as WeeklyQuota["unit"] })} className={input}>{["本", "页", "分钟", "次", "篇"].map((unit) => <option key={unit}>{unit}</option>)}</select></label></div><div className="mt-2 flex flex-wrap gap-x-4 gap-y-2 text-sm"><Check label="每周执行" checked={draft.weeklyQuota?.isWeeklyRecurring ?? true} onChange={(value) => updateQuota({ isWeeklyRecurring: value })} /><Check label="允许下发到每天" checked={draft.weeklyQuota?.allowAutoDistribute ?? true} onChange={(value) => updateQuota({ allowAutoDistribute: value })} /><Check label="当周可顺延" checked={draft.weeklyQuota?.allowRollover ?? true} onChange={(value) => { updateQuota({ allowRollover: value }); set("allowRollover", value); }} /></div></div>}
          {!reading && ["weekGoal", "assignmentWindow"].includes(draft.timeType) && <div className="rounded-lg border bg-white p-3"><p className="mb-2 text-sm font-semibold">自动分配设置</p><div className="grid grid-cols-2 gap-2 sm:grid-cols-4"><NumberField label="总量" value={draft.totalAmount} onChange={(value) => set("totalAmount", value)} input={input} /><label className={label}>单位<input value={draft.amountUnit ?? ""} onChange={(e) => set("amountUnit", e.target.value)} className={input} /></label><NumberField label="分几次" value={draft.splitCount} onChange={(value) => set("splitCount", value)} input={input} /><NumberField label="每次数量" value={draft.amountPerSession} onChange={(value) => set("amountPerSession", value)} input={input} /></div><WeekdayPicker values={draft.allowedWeekdays ?? []} onToggle={(day) => toggleDays(day, "allowedWeekdays")} title="可安排星期（不选表示每天）" /></div>}

          <label className={label}>适用阶段<select value={draft.applicablePeriodType === "regular" ? "regular" : draft.planPeriodId ?? "all"} onChange={(e) => { const value = e.target.value; setPeriodTouched(true); setAutoBoundHint(""); setDraft((current) => ({ ...current, applicablePeriodType: value === "all" ? "all" : value === "regular" ? "regular" : "holiday", planPeriodId: value === "all" || value === "regular" ? undefined : value })); }} className={input}><option value="all">平时和假期都适用</option><option value="regular">只在平时（假期外）</option>{periods.filter((period) => period.type === "holiday").map((period) => <option key={period.id} value={period.id}>{period.name}</option>)}</select>{autoBoundHint && <div className="mt-1 text-[13px] font-normal text-sage-600">{autoBoundHint}</div>}</label>
          <label className={label}>备注<textarea rows={1} value={draft.note ?? ""} onChange={(e) => set("note", e.target.value)} className="mt-1.5 min-h-11 w-full resize-y rounded-lg border border-ink/15 bg-white px-3 py-2 text-sm font-normal text-ink outline-none focus:border-primary" /></label>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-ink/10 pt-3"><Check label="显示在今日清单" checked={draft.childVisible} onChange={(value) => set("childVisible", value)} /><Check label="在月历中显示" checked={draft.calendarVisibility !== "hide"} onChange={(value) => { setCalendarVisibilityTouched(true); setDraft((current) => ({ ...current, calendarVisibility: value ? "show" : "hide", ...(!value ? { rolloverMode: "skipIfMissed" as const, allowRollover: false } : {}) })); }} />{!isOccurrenceSchedule(draft) && <label className={label}>状态<select value={draft.status} onChange={(e) => set("status", e.target.value as TaskStatus)} className="ml-2 rounded-md border px-2 py-1 text-sm font-normal">{Object.entries(STATUS_META).filter(([value]) => value !== "overdue").map(([value, meta]) => <option key={value} value={value}>{meta.label}</option>)}</select></label>}</div>
        </div>}
      </section>

      {pendingConflict && <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900"><p>该时间与已有任务"{conflictTitle}"重叠，是否仍然添加？</p><div className="mt-3 flex gap-2"><button type="button" onClick={() => setPendingConflict(undefined)} className="rounded-lg border border-amber-300 bg-white px-3 py-1.5">返回修改</button><button type="button" onClick={async () => { setSaving(true); try { await onSave(pendingConflict, true); if (continueAfterConflict.current && !task && onContinue) onContinue(carryFrom(pendingConflict), pendingConflict.title || subCategoryLabel(pendingConflict.mainCategory, pendingConflict.subCategory)); else onClose(); } catch (reason) { setError(reason instanceof Error ? reason.message : "保存失败"); setSaving(false); } }} className="rounded-lg bg-primary px-3 py-1.5 font-semibold text-white">仍然添加</button></div></div>}
      {error && <p role="alert" className="rounded-lg bg-rose-50 px-4 py-3 text-sm text-rose-700">{error}</p>}
    </div>
    <footer className="sticky bottom-0 flex flex-wrap items-center justify-end gap-2 border-t border-ink/10 bg-paper/95 px-5 py-3 backdrop-blur sm:gap-3"><button type="button" onClick={onClose} className="min-h-11 rounded-lg px-4 text-sm text-muted">取消</button>{!task && onContinue && <button type="button" disabled={saving} onClick={(event) => submit(event, "continue")} className="min-h-11 rounded-lg border border-primary/40 bg-white px-4 text-sm font-semibold text-primary disabled:opacity-50">保存，再加一个</button>}<button disabled={saving} className="min-h-11 rounded-lg bg-alert px-6 text-sm font-semibold text-white disabled:opacity-50">{saving ? "保存中…" : task ? "保存修改" : "保存"}</button></footer>
  </form></div>;
}

/** 某一天：今天 / 明天 / 后天 快捷选择 + 日期框 */
function DayPicker({ value, onChange, chip, input }: { value?: string; onChange: (value: string) => void; chip: (active: boolean) => string; input: string }) {
  const today = todayKey();
  const options = [["今天", today], ["明天", toDateKey(addDays(fromDateKey(today), 1))], ["后天", toDateKey(addDays(fromDateKey(today), 2))]] as const;
  return <div className="flex flex-wrap items-center gap-1.5">{options.map(([text, date]) => <button key={text} type="button" onClick={() => onChange(date)} className={chip(value === date)}>{text}</button>)}<input aria-label="日期" required type="date" value={value ?? ""} onChange={(event) => onChange(event.target.value)} className={`${input} mt-0 w-auto min-w-[10.5rem] flex-1 sm:flex-none`} /></div>;
}

function DateRange({ draft, set, input, label }: { draft: TaskDraft; set: <K extends keyof TaskDraft>(key: K, value: TaskDraft[K]) => void; input: string; label: string }) { return <div className="grid grid-cols-2 gap-2"><DateField title="开始日期" value={draft.startDate} onChange={(value) => set("startDate", value)} input={input} label={label} /><DateField title="截止日期" value={draft.endDate} onChange={(value) => set("endDate", value)} input={input} label={label} /></div>; }
function MultiDatePicker({ values, onChange, initialDate }: { values: string[]; onChange: (values: string[]) => void; initialDate: string }) {
  const [month, setMonth] = useState(fromDateKey(values[0] ?? initialDate));
  const [cursor, setCursor] = useState(values.at(-1) ?? initialDate);
  const [advanced, setAdvanced] = useState("");
  const days = eachDayOfInterval({ start: startOfWeek(startOfMonth(month), { weekStartsOn: 1 }), end: endOfWeek(endOfMonth(month), { weekStartsOn: 1 }) });
  const toggle = (key: string) => { setCursor(key); onChange(values.includes(key) ? values.filter((value) => value !== key) : [...values, key].sort()); };
  const moveCursor = (days: number) => { const next = toDateKey(addDays(fromDateKey(cursor), days)); const nextValues = values.includes(cursor) ? [...values.filter((value) => value !== cursor), next].sort() : values; setCursor(next); setMonth(fromDateKey(next)); onChange([...new Set(nextValues)]); };
  const parseAdvanced = () => { const parsed = advanced.split(/[\s,，;；]+/).map((value) => value.trim().replaceAll("/", "-")).filter((value) => /^\d{4}-\d{2}-\d{2}$/.test(value)); onChange([...new Set([...values, ...parsed])].sort()); setAdvanced(""); };
  return <div className="mt-2 rounded-lg border border-violet-100 bg-white p-3"><div className="flex items-center justify-between"><button type="button" onClick={() => setMonth(addMonths(month, -1))} className="rounded-lg px-3 py-1 text-sm">‹</button><span className="text-sm font-semibold">{format(month, "yyyy年M月")}</span><button type="button" onClick={() => setMonth(addMonths(month, 1))} className="rounded-lg px-3 py-1 text-sm">›</button></div><div className="mt-2 grid grid-cols-7 gap-1">{["一", "二", "三", "四", "五", "六", "日"].map((day) => <span key={day} className="py-1 text-center text-[10px] text-stone-400">{day}</span>)}{days.map((day) => { const key = toDateKey(day); const selected = values.includes(key); return <button type="button" key={key} aria-label={`选择日期 ${key}`} onClick={() => toggle(key)} className={`rounded-lg py-1.5 text-xs ${selected ? "bg-violet-600 text-white" : key === cursor ? "ring-1 ring-violet-400" : isSameMonth(day, month) ? "hover:bg-violet-50" : "text-stone-300"}`}>{day.getDate()}</button>; })}</div><div className="mt-2 flex items-center justify-between rounded-lg bg-violet-50/60 p-1.5 text-xs"><button type="button" onClick={() => moveCursor(-1)} className="rounded-md bg-white px-3 py-1.5">前一天</button><span className="text-violet-700">{cursor}</span><button type="button" onClick={() => moveCursor(1)} className="rounded-md bg-white px-3 py-1.5">后一天</button></div>{values.length > 0 && <div className="mt-2 flex flex-wrap gap-1.5">{values.map((value) => <button type="button" key={value} onClick={() => toggle(value)} className="rounded-full bg-violet-50 px-2 py-1 text-[11px] text-violet-700">{value} ×</button>)}</div>}<details className="mt-2"><summary className="cursor-pointer text-xs text-stone-400">粘贴输入 / 高级输入</summary><div className="mt-2 flex gap-2"><textarea value={advanced} onChange={(e) => setAdvanced(e.target.value)} placeholder="支持逗号、分号、空格或换行" className="min-w-0 flex-1 rounded-lg border px-2 py-1.5 text-xs" /><button type="button" onClick={parseAdvanced} className="rounded-lg bg-stone-100 px-3 text-xs">添加</button></div></details></div>;
}
function DateField({ title, value, onChange, input, label, required, quick = false }: { title: string; value?: string; onChange: (value: string) => void; input: string; label: string; required?: boolean; quick?: boolean }) { return <label className={label}>{title}<input required={required} type="date" value={value ?? ""} onChange={(event) => onChange(event.target.value)} className={input} />{quick && <span className="mt-1.5 flex gap-1.5"><button type="button" onClick={() => onChange(todayKey())} className="rounded-md bg-stone-100 px-3 py-1.5 text-xs text-stone-600">今天</button><button type="button" onClick={() => onChange(toDateKey(addDays(fromDateKey(todayKey()), 1)))} className="rounded-md bg-stone-100 px-3 py-1.5 text-xs text-stone-600">明天</button></span>}</label>; }
function WeekdayPicker({ values, onToggle, title = "重复星期" }: { values: number[]; onToggle: (day: number) => void; title?: string }) { return <div className="mt-2"><p className="mb-1.5 text-xs text-stone-500">{title}</p><div className="flex flex-wrap gap-1.5">{[1, 2, 3, 4, 5, 6, 0].map((day) => <button type="button" key={day} onClick={() => onToggle(day)} className={`rounded-md px-2.5 py-1.5 text-xs ${values.includes(day) ? "bg-primary text-white" : "bg-stone-100 text-stone-500"}`}>{WEEKDAY_LABELS[day].replace("周", "")}</button>)}</div></div>; }
function Check({ label, checked, onChange }: { label: string; checked: boolean; onChange: (value: boolean) => void }) { return <label className="flex cursor-pointer items-center gap-2 text-sm text-stone-600"><input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="h-4 w-4 rounded" />{label}</label>; }
function NumberField({ label, value, onChange, input }: { label: string; value?: number; onChange: (value?: number) => void; input: string }) { return <label className="text-sm font-medium text-stone-600">{label}<input type="number" min="1" value={value ?? ""} onChange={(e) => onChange(Number(e.target.value) || undefined)} className={input} /></label>; }
function defaultTitle(main: MainCategory, sub: string, extraContentType?: ExtraContentType) {
  if (main !== "extraHomework") return "";
  const homeworkTitle = courseHomeworkTitle({ mainCategory: main, subCategory: sub, extraContentType });
  if (homeworkTitle) return homeworkTitle;
  if (extraContentType === "class") return ({ chinese: "大增语文课", math: "奥数课", english: "FCE精讲" } as Record<string, string>)[sub] ?? "";
  if (sub === "english" && extraContentType === "dictation") return "英语听写";
  if (sub === "chinese" && extraContentType === "recitation") return "语文背诵";
  return "";
}
const normalizeDate = (value?: string) => value?.replaceAll("/", "-");

function DayNotesHistory({ notes }: { notes: Record<string, string> }) {
  const [showAll, setShowAll] = useState(false);
  const entries = Object.entries(notes).sort(([a], [b]) => b.localeCompare(a));
  const visible = showAll ? entries : entries.slice(0, 5);
  return <section className="space-y-2 border-t border-ink/10 pt-5">
    <h3 className="flex items-baseline gap-2 text-base font-bold text-ink">完成记录<span className="text-[13px] font-normal text-muted">共 {entries.length} 天 · 在今日页标题后的小本子里写</span></h3>
    <ul className="divide-y divide-ink/[0.06] rounded-lg border border-ink/10 bg-white">
      {visible.map(([date, text]) => <li key={date} className="flex gap-3 px-3 py-2 text-sm"><span className="w-20 shrink-0 tabular-nums text-muted">{formatCompactDate(date)}</span><span className="min-w-0 break-words text-ink">{text}</span></li>)}
    </ul>
    {entries.length > 5 && <button type="button" onClick={() => setShowAll((value) => !value)} className="min-h-9 text-[13px] font-medium text-primary">{showAll ? "收起" : `查看全部 ${entries.length} 天`}</button>}
  </section>;
}

/** 每周几次：一周（周一到周日）做够几次 + 单位，从哪天开始，可选结束日 */
function WeeklyTimesFields({ draft, set, input, label, chip }: { draft: TaskDraft; set: <K extends keyof TaskDraft>(key: K, value: TaskDraft[K]) => void; input: string; label: string; chip: (active: boolean) => string }) {
  const quota = draft.weeklyQuota ?? WEEKLY_TIMES_DEFAULT;
  const update = (changes: Partial<WeeklyQuota>) => set("weeklyQuota", { ...WEEKLY_TIMES_DEFAULT, ...quota, ...changes });
  const count = quota.targetCount;
  return <div className="space-y-3">
    <div>
      <p className={label}>每周目标</p>
      <div className="mt-1.5 flex flex-wrap items-center gap-2">
        <div className="inline-flex items-center rounded-lg ring-1 ring-inset ring-ink/10">
          <button type="button" aria-label="少一次" disabled={count <= 1} onClick={() => update({ targetCount: Math.max(1, count - 1) })} className="flex h-10 w-10 items-center justify-center text-lg font-semibold text-muted disabled:opacity-30">−</button>
          <span className="w-8 text-center text-base font-bold tabular-nums text-ink" aria-live="polite">{count}</span>
          <button type="button" aria-label="多一次" disabled={count >= WEEKLY_TIMES_MAX} onClick={() => update({ targetCount: Math.min(WEEKLY_TIMES_MAX, count + 1) })} className="flex h-10 w-10 items-center justify-center text-lg font-semibold text-muted disabled:opacity-30">+</button>
        </div>
        <div className="flex flex-wrap gap-1.5">{WEEKLY_UNITS.map((unit) => <button key={unit} type="button" onClick={() => update({ unit })} className={chip(quota.unit === unit)}>{unit}</button>)}</div>
      </div>
    </div>
    {/* 每周几次不设结束日（2026-11-30 用户：没做完也每周重新开始），要停用任务菜单里的“今天起不再安排” */}
    <div className="grid grid-cols-2 gap-2">
      <label className={label}>从哪天开始<input type="date" required value={draft.startDate ?? ""} onChange={(e) => set("startDate", e.target.value || undefined)} className={input} /></label>
    </div>
    {/* 修改每次分值、多做设置只在 Mac 上（§7） */}
    {isParentDevice() && <PracticePointsFields draft={draft} set={set} label={label} chip={chip} />}
  </div>;
}

/** 每周练习积分：每次几分、超过目标的部分算不算分（新建默认 1 分、计分；标题像预设里的练习时按预设） */
function PracticePointsFields({ draft, set, label, chip }: { draft: TaskDraft; set: <K extends keyof TaskDraft>(key: K, value: TaskDraft[K]) => void; label: string; chip: (active: boolean) => string }) {
  const { points, extraScores } = practiceSettingsForForm(draft);
  // 两项一起写：只改一项时另一项也固定下来，不会从"按预设"退回默认值
  const save = (next: { points?: number; extraScores?: boolean }) => { set("practicePoints", next.points ?? points); set("practiceExtraScores", next.extraScores ?? extraScores); };
  const unit = draft.weeklyQuota?.unit ?? "次";
  return <div className="grid gap-3 sm:grid-cols-2">
    <div>
      <p className={label}>每{unit === "次" ? "次" : unit}几分</p>
      <div className="mt-1.5 inline-flex items-center rounded-lg ring-1 ring-inset ring-ink/10">
        <button type="button" aria-label="少 1 分" disabled={points <= 0} onClick={() => save({ points: Math.max(0, points - 1) })} className="flex h-10 w-10 items-center justify-center text-lg font-semibold text-muted disabled:opacity-30">−</button>
        <span className="w-8 text-center text-base font-bold tabular-nums text-ink" aria-live="polite">{points}</span>
        <button type="button" aria-label="多 1 分" disabled={points >= PRACTICE_POINTS_MAX} onClick={() => save({ points: Math.min(PRACTICE_POINTS_MAX, points + 1) })} className="flex h-10 w-10 items-center justify-center text-lg font-semibold text-muted disabled:opacity-30">+</button>
      </div>
    </div>
    <div>
      <p className={label}>超过目标的部分</p>
      <div className="mt-1.5 flex gap-1.5"><button type="button" onClick={() => save({ extraScores: true })} className={chip(extraScores)}>也计分</button><button type="button" onClick={() => save({ extraScores: false })} className={chip(!extraScores)}>全部达标后计分</button></div>
    </div>
  </div>;
}
