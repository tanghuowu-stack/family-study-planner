import { BarChart3, CalendarDays, CalendarRange, Cloud, ClipboardList, Dumbbell, GraduationCap, Home, Plus, Settings, Table2, Ticket, Wallet } from "lucide-react";
import { addDays } from "date-fns";
import { lazy, Suspense, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { TaskForm } from "./components/TaskForm";
import { SidebarMemo } from "./components/SidebarMemo";
import { ExtendRecurringDialog } from "./components/ExtendRecurringDialog";
import { DatePickDialog, quickDatesFrom, type DateChoice } from "./components/DatePickDialog";
import { OccurrenceEditDialog, type OccurrenceChange } from "./components/OccurrenceEditDialog";
import { Sheet } from "./components/Sheet";
import { getCalendarAnnotation } from "./data/calendarAnnotations";
import { SCHOOL_HOURS, endOrDefault, isSchoolDay, movedAwayLabel, timesOverlap } from "./utils/occurrenceMove";
import { getRepository, isCloudMode, setCloudMode } from "./data/repositoryProvider";
import { cloudRepository, setCloudSyncErrorHandler } from "./data/cloudRepository";
import { taskRepository } from "./data/taskRepository";
import { loadAuthState, peekCachedFamilyId } from "./lib/cloudAuth";
import { startRealtimeSync, stopRealtimeSync } from "./lib/realtimeSync";
import { trackSync, useSyncing } from "./lib/syncStatus";
import type { StatsTab } from "./pages/StatsPage";
import { SegmentedTabs, type SegmentedTab } from "./components/SegmentedTabs";
import { DayPage } from "./pages/DayPage";
/*
 * 除今日页外的页面按需加载（2026-11-25 项目整理：原来所有页面打在一个 939 KB 的包里，iPad 第一次打开慢）；
 * 第一次点开某页时才下载那一页，之后有缓存。
 */
/** 应用一直开着、期间推了新版本：旧页面文件已经不在服务器上，按需加载会失败 → 整页刷新一次拿新版本（只试一次，免得死循环） */
const loadPage = <T,>(load: () => Promise<T>): Promise<T> => load().then((module) => { sessionStorage.removeItem("page-reload-once"); return module; }).catch((error) => {
  if (!sessionStorage.getItem("page-reload-once")) { sessionStorage.setItem("page-reload-once", "1"); window.location.reload(); }
  throw error;
});
const MonthPage = lazy(() => loadPage(() => import("./pages/MonthPage")).then((module) => ({ default: module.MonthPage })));
const TaskManagementPage = lazy(() => loadPage(() => import("./pages/TaskManagementPage")).then((module) => ({ default: module.TaskManagementPage })));
const TimetablePage = lazy(() => loadPage(() => import("./pages/TimetablePage")).then((module) => ({ default: module.TimetablePage })));
const LedgerPage = lazy(() => loadPage(() => import("./pages/LedgerPage")).then((module) => ({ default: module.LedgerPage })));
const StatsPage = lazy(() => loadPage(() => import("./pages/StatsPage")).then((module) => ({ default: module.StatsPage })));
const SettingsPage = lazy(() => loadPage(() => import("./pages/SettingsPage")).then((module) => ({ default: module.SettingsPage })));
// 今日页显示出来以后，趁空闲把其他页面的文件先下好（2026-11-25：课表、记账第一次点开要等下载）
if (typeof window !== "undefined") {
  const prefetch = () => { void import("./pages/TimetablePage"); void import("./pages/LedgerPage"); void import("./pages/MonthPage"); void import("./pages/StatsPage"); void import("./pages/TaskManagementPage"); void import("./pages/SettingsPage"); };
  window.addEventListener("load", () => { window.setTimeout(() => ("requestIdleCallback" in window ? window.requestIdleCallback(prefetch) : prefetch()), 1500); }, { once: true });
}
import type { Task, TaskDisplay, TaskDraft, TaskStatus } from "./types/task";
import { fromDateKey, shouldReturnToToday, todayKey, toDateKey } from "./utils/date";
import { isOccurrenceSchedule, itemSyncKey, taskShortName, taskSyncKey } from "./utils/taskMeta";
import { CelebrationLayer } from "./components/CelebrationLayer";
import { homeworkCelebrations, markPointsDataReady, practiceCelebrations, type Celebration } from "./data/pointsService";
import { supabase } from "./lib/supabase";
import { backfillLocked, isParentDevice } from "./utils/device";
import { showLessonPackages } from "./utils/lessonPackages";
import { archiveSidebarMemo, deleteSidebarMemoHistory, loadSidebarMemoState, restoreSidebarMemo, saveSidebarMemo, type MemoHistoryEntry, type SidebarMemoSetting } from "./data/appSettingsRepository";

/**
 * 2026-11-25 页面整理：菜单 6 项 → 5 项（今日 / 计划 / 课表 / 统计 / 记账），设置位置不变。
 * 计划 = 月历 / 全部任务（原月视图、任务管理），统计 = 练习 / 上课（原周计划及打卡；"本周"和今日页右栏重复去掉；"打卡"和每周练习重复，同日改成"练习"历史）。
 * 课表常看，单独一项（同日用户："得点好几下才能看到"）。
 * 每页记住上次看的标签（只记本机）。
 */
type Page = "today" | "plan" | "timetable" | "stats" | "ledger" | "settings";
type PlanTab = "month" | "tasks";
const navItems = [
  { page: "today" as const, label: "今日", icon: Home },
  { page: "plan" as const, label: "计划", icon: CalendarDays },
  { page: "timetable" as const, label: "课表", icon: Table2 },
  { page: "stats" as const, label: "统计", icon: BarChart3 },
  { page: "ledger" as const, label: "记账", icon: Wallet },
];
const PLAN_TABS: SegmentedTab<PlanTab>[] = [{ value: "month", label: "月历", icon: CalendarRange }, { value: "tasks", label: "全部任务", icon: ClipboardList }];
// 课时（预付课时包，TASK_12）只在 Mac 上有；iPad / 手机上没有这个标签
const STATS_TABS: SegmentedTab<StatsTab>[] = [{ value: "practice", label: "练习", icon: Dumbbell }, { value: "courses", label: "上课", icon: GraduationCap },
  ...(showLessonPackages() ? [{ value: "lessons" as const, label: "课时", icon: Ticket }] : [])];
const PLAN_TAB_KEY = "nav_plan_tab";
const STATS_TAB_KEY = "nav_stats_tab";
function useRememberedTab<T extends string>(key: string, tabs: SegmentedTab<T>[]): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(() => {
    const saved = localStorage.getItem(key);
    return tabs.some((tab) => tab.value === saved) ? saved as T : tabs[0].value;
  });
  return [value, (next: T) => { localStorage.setItem(key, next); setValue(next); }];
}

export default function App() {
  const [page, setPage] = useState<Page>("today");
  const [planTab, setPlanTab] = useRememberedTab(PLAN_TAB_KEY, PLAN_TABS);
  const [statsTab, setStatsTab] = useRememberedTab(STATS_TAB_KEY, STATS_TABS);
  const planTabs = <SegmentedTabs label="计划" tabs={PLAN_TABS} value={planTab} onChange={setPlanTab} />;
  const statsTabs = <SegmentedTabs label="统计" tabs={STATS_TABS} value={statsTab} onChange={setStatsTab} />;
  const [selectedDate, setSelectedDate] = useState(todayKey());
  // carry / justAdded / round：「保存，再加一个」时用上一张表单的分类与日期重新打开一张空白表单（round 变化即重新挂载）
  const [form, setForm] = useState<{ open: boolean; task?: Task; carry?: Partial<TaskDraft>; justAdded?: string[]; round?: number }>({ open: false });
  const [extendTarget, setExtendTarget] = useState<Task | null>(null);
  // 选日期弹窗（复制到日期 / 这一次改到别的日子），替代浏览器自带的手输日期框
  const [editChoice, setEditChoice] = useState<TaskDisplay | null>(null);
  const [occurrenceEdit, setOccurrenceEdit] = useState<{ task: TaskDisplay; future: boolean } | null>(null);
  const parentDevice = isParentDevice();
  const [datePick, setDatePick] = useState<{ title: string; description?: string; initialDate: string; choices: DateChoice[]; note?: { label: string; initial?: string; placeholder?: string }; confirmText: string; onConfirm: (date: string, note: string) => Promise<void> } | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [toast, setToast] = useState("");
  // 积分庆祝队列（中档，点一下关掉一个）
  const [celebrations, setCelebrations] = useState<Celebration[]>([]);
  const [syncErrorToast, setSyncErrorToast] = useState("");
  const [cloudMode, setCloudModeState] = useState(false);
  const [cloudInitializing, setCloudInitializing] = useState(true);
  /** 正在从云端拿最新数据（打开 / 回前台 / 实时推送触发的拉取），顶栏显示"同步中" */
  const syncing = useSyncing();
  const [unsyncedTasks, setUnsyncedTasks] = useState<Set<string>>(new Set());
  const [unsyncedItems, setUnsyncedItems] = useState<Set<string>>(new Set());
  const [memo, setMemo] = useState("");
  const [memoHistory, setMemoHistory] = useState<MemoHistoryEntry[]>([]);
  const [memoBusy, setMemoBusy] = useState(false);
  const memoBusyRef = useRef(false);
  const memoRef = useRef("");
  const memoEditingRef = useRef(false);
  const memoLoadRequestRef = useRef(0);
  const memoEditVersionRef = useRef(0);
  const memoSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const memoSaveQueueRef = useRef<Promise<unknown>>(Promise.resolve());

  const refresh = () => setRefreshKey((value) => value + 1);
  const celebrate = (items: Celebration[]) => { if (items.length) setCelebrations((current) => [...current, ...items.filter((item) => !current.some((existing) => existing.id === item.id))]); };
  const notify = (text: string) => { setToast(text); setTimeout(() => setToast(""), 2600); };
  // 失败提示独立于成功提示，展示更久，不会被后续操作的成功 toast 覆盖掉
  const notifyFailure = (text: string) => { setSyncErrorToast(text); setTimeout(() => setSyncErrorToast(""), 6000); };
  const markUnsynced = (set: Dispatch<SetStateAction<Set<string>>>, key: string) =>
    set((prev) => (prev.has(key) ? prev : new Set(prev).add(key)));
  const clearUnsynced = (set: Dispatch<SetStateAction<Set<string>>>, key: string) =>
    set((prev) => { if (!prev.has(key)) return prev; const next = new Set(prev); next.delete(key); return next; });

  const queueMemoOperation = <T,>(operation: () => Promise<T>): Promise<T> => {
    const save = memoSaveQueueRef.current.then(operation, operation);
    memoSaveQueueRef.current = save;
    return save;
  };
  const queueMemoSave = (value: string) => queueMemoOperation(() => saveSidebarMemo(value));
  const beginMemoEdit = () => { if (memoBusyRef.current) return; memoEditVersionRef.current += 1; memoEditingRef.current = true; };
  // 手机 / iPad 不显示备忘录（2026-11-21），备忘只在电脑左侧边栏里写
  const changeMemo = (value: string) => {
    if (memoBusyRef.current) return;
    memoEditingRef.current = true;
    memoRef.current = value;
    setMemo(value);
    if (memoSaveTimerRef.current) clearTimeout(memoSaveTimerRef.current);
    memoSaveTimerRef.current = setTimeout(() => {
      memoSaveTimerRef.current = null;
      void queueMemoSave(memoRef.current).catch(() => notifyFailure("备忘录保存失败，请重试"));
    }, 1000);
  };
  const finishMemoEdit = async () => {
    // 归档/恢复期间正文只读；此时的失焦不能再排入旧正文保存，避免把归档内容写回来。
    if (memoBusyRef.current) return;
    if (memoSaveTimerRef.current) { clearTimeout(memoSaveTimerRef.current); memoSaveTimerRef.current = null; }
    const editVersion = memoEditVersionRef.current;
    const save = queueMemoSave(memoRef.current);
    try { await save; }
    catch { notifyFailure("备忘录保存失败，当前文字仍保留在输入框中"); return; }
    // 点完成按钮时会先触发 textarea blur，再触发按钮 click。只有自己仍是最后一次操作时才结束编辑锁，
    // 避免“保存旧文字”的回声在“清空”请求完成前把旧内容短暂写回界面。
    if (editVersion === memoEditVersionRef.current && save === memoSaveQueueRef.current) memoEditingRef.current = false;
  };
  const updateMemoHistory = async (operation: () => Promise<SidebarMemoSetting>, message: string) => {
    if (memoBusyRef.current) return;
    memoBusyRef.current = true;
    setMemoBusy(true);
    if (memoSaveTimerRef.current) {
      clearTimeout(memoSaveTimerRef.current);
      memoSaveTimerRef.current = null;
      void queueMemoSave(memoRef.current).catch(() => notifyFailure("备忘录保存失败，请重试"));
    }
    const editVersion = ++memoEditVersionRef.current;
    memoEditingRef.current = true;
    const save = queueMemoOperation(operation);
    try {
      const setting = await save;
      memoRef.current = setting.text;
      setMemo(setting.text);
      setMemoHistory(setting.history);
      notify(message);
    } catch (reason) {
      notifyFailure(reason instanceof Error ? reason.message : "历史备忘保存失败，请重试");
    } finally {
      if (editVersion === memoEditVersionRef.current && save === memoSaveQueueRef.current) memoEditingRef.current = false;
      memoBusyRef.current = false;
      setMemoBusy(false);
    }
  };
  const completeMemo = () => {
    const text = memoRef.current;
    if (!text.trim()) return;
    return updateMemoHistory(() => archiveSidebarMemo(text), "已存入历史备忘");
  };

  // 云端拉取或 Realtime 触发刷新时重读备忘录；编辑期间忽略远端结果，避免旧内容冲掉正在输入的文字。
  useEffect(() => {
    const requestId = ++memoLoadRequestRef.current;
    void loadSidebarMemoState().then((value) => {
      if (memoEditingRef.current || requestId !== memoLoadRequestRef.current) return;
      memoRef.current = value.text;
      setMemo(value.text);
      setMemoHistory(value.history);
    });
  }, [refreshKey, cloudMode]);

  useEffect(() => {
    const flushMemo = () => { if (memoEditingRef.current && !memoBusyRef.current) void queueMemoSave(memoRef.current).catch(() => notifyFailure("备忘录保存失败，请重试")); };
    window.addEventListener("pagehide", flushMemo);
    return () => {
      window.removeEventListener("pagehide", flushMemo);
      if (memoSaveTimerRef.current) clearTimeout(memoSaveTimerRef.current);
    };
  }, []);

  // 今日页自动回到今天：跨零点（隔夜没关）或在后台放了很久再回来时触发，
  // 避免孩子早上打开看到的还是昨天/别的日期的清单并在那一页上勾选。
  useEffect(() => {
    let lastSeenToday = todayKey();
    let hiddenAt: number | null = null;
    const check = (hiddenMs = 0) => {
      const today = todayKey();
      if (shouldReturnToToday(lastSeenToday, today, hiddenMs)) {
        setSelectedDate(today);
        if (lastSeenToday !== today) refresh(); // 日期没变也要重渲染，让"是不是今天"的判断更新
      }
      lastSeenToday = today;
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") { hiddenAt = Date.now(); return; }
      check(hiddenAt === null ? 0 : Date.now() - hiddenAt);
      hiddenAt = null;
    };
    document.addEventListener("visibilitychange", onVisibility);
    const timer = setInterval(() => check(), 60_000);
    return () => { document.removeEventListener("visibilitychange", onVisibility); clearInterval(timer); };
  }, []);

  // ── 云同步启动/切换 ─────────────────────────────────────────────────────────
  // 挂载时跑一次，登录/登出后由 CloudLoginPanel 回调再跑一次。
  // 早期只在挂载时跑，导致"本次打开时才登录"的设备（新手机/iPad）停在本地模式、
  // 数据库空白，必须手动刷新页面才会拉数据（2026-08-18 修复）。
  const syncCloudSession = async () => {
    let earlyPull: Promise<boolean> | null = null;
    try {
      const enterCloud = (familyId: string) => {
        setCloudMode(familyId);
        setCloudModeState(true);
        setCloudSyncErrorHandler((msg) => notifyFailure(`⚠️ ${msg}，请检查网络`));
      };
      // 从云端拉取最新数据到本地缓存（默认只拉变动；本机第一次整表分页拉）
      const pull = () => trackSync(cloudRepository.refreshFromCloud()).then(() => true, (e) => {
        console.warn("[App] 云端同步失败，降级到本地模式", e);
        return false;
      });
      // 打开就开始拉（2026-12-12）：本机记得这个账号的家庭，就不等 profiles 查询，拉取和查询同时进行
      const cachedFamily = await peekCachedFamilyId().catch(() => null);
      if (cachedFamily) {
        enterCloud(cachedFamily);
        earlyPull = pull().then((ok) => { refresh(); return ok; }); // 拉到就刷新，不等 profiles 查询
      }
      const state = await trackSync(loadAuthState());
      if (state.familyId) {
        const pulled = state.familyId === cachedFamily && earlyPull ? await earlyPull : (enterCloud(state.familyId), await pull());
        // 积分：云端数据拉下来以后才结算上周、套用分值预设（没拉到时不做，免得拿不全的本地缓存结算）
        if (pulled) {
          markPointsDataReady();
        }
        refresh();
        // 进入云端模式后建立 Realtime 订阅，数据变更自动拉取并重渲染
        await startRealtimeSync(refresh);
      } else {
        // 登出：停订阅、退回本地模式，避免继续用失效的 familyId 读写
        stopRealtimeSync();
        // 没配置云端的纯本地使用：本地就是全部数据，可以结算；配置了云端但没登录时本地是空的，不结算
        if (!supabase) markPointsDataReady();
        setCloudMode(null);
        setCloudModeState(false);
        refresh();
      }
    } catch (e) {
      console.warn("[App] 云同步初始化失败，使用本地模式", e);
      // 本机记得的家庭已经进了云端模式（比如这会儿查 profiles 断网了）：照样建订阅，网络恢复后自动追上
      if (earlyPull) {
        if (await earlyPull) markPointsDataReady();
        await startRealtimeSync(refresh).catch(() => {});
      }
    } finally {
      setCloudInitializing(false);
    }
  };

  useEffect(() => {
    void syncCloudSession();
    return () => stopRealtimeSync();
  }, []);

  const repo = () => getRepository();
  /** 与表单"哪天做"按钮同名，用于"已改成……"提示 */
  const TIME_TYPE_LABEL: Partial<Record<TaskDraft["timeType"], string>> = { singleDate: "单日", dateRange: "时段", recurring: "重复" };

  const saveTask = async (draft: TaskDraft, force = false) => {
    const conflicts = force ? [] : await repo().findTimeConflicts(draft, form.task?.id);
    if (conflicts.length) throw new Error(`TIME_CONFLICT:${conflicts[0].title}`);
    const isEdit = !!form.task;
    // 重复任务改成每周几次：原任务今天起停、另建一条接上（历史和打卡都保留，见 convertToWeeklyTimes）
    // 反过来每周几次改成别的类型同理（convertFromWeeklyTimes）
    const toWeekly = isEdit && isOccurrenceSchedule(form.task!) && draft.timeType === "weeklyTimes";
    const fromWeekly = isEdit && form.task!.timeType === "weeklyTimes" && draft.timeType !== "weeklyTimes";
    const result = toWeekly ? await repo().convertToWeeklyTimes(form.task!.id, draft)
      : fromWeekly ? await repo().convertFromWeeklyTimes(form.task!.id, draft)
      : isEdit ? await repo().update(form.task!.id, draft) : await repo().create(draft);
    const { task, synced } = result;
    const ended = "ended" in result && !!result.ended;
    refresh();
    // 本地写入必成功，云端同步据实反馈：失败则挂黄标（复用打钩失败的重试入口），不再误报"已添加"
    const key = taskSyncKey(task);
    if (synced) { clearUnsynced(setUnsyncedTasks, key); notify(ended ? `已改成${toWeekly ? "每周几次" : TIME_TYPE_LABEL[draft.timeType] ?? "新的安排"}，原来的记录都保留` : isEdit ? "任务已更新" : "任务已添加"); }
    else { markUnsynced(setUnsyncedTasks, key); notifyFailure("⚠️ 已保存到本地，未同步云端，点任务旁的标记可重试"); }
  };
  // 过去日补勾：非重复任务记为查看日完成，提示用户记到了哪天（重复类的完成本来就记在它自己那天，不提示）
  const backdatedLabel = (task: TaskDisplay, asOfDate?: string) =>
    asOfDate && asOfDate < todayKey() && !isOccurrenceSchedule(task) ? `已记为 ${Number(asOfDate.slice(5, 7))}/${Number(asOfDate.slice(8, 10))} 完成` : null;
  const changeStatus = async (task: TaskDisplay, status: TaskStatus, asOfDate?: string) => {
    const key = taskSyncKey(task);
    const today = todayKey();
    if (backfillLocked(asOfDate, today)) { refresh(); return; }
    const cheer = status === "done" && (asOfDate ?? today) === today;
    const wasDone = task.status === "done";
    // 本地写完立刻刷新界面（进度条、还剩几项、行的位置都跟着变）；云端上传在后台继续，
    // 它的结果只影响"未同步"标记。勾选本身的反馈交给行内动画，成功不再弹提示，只有补记到过去日才说明记到了哪天。
    const backdated = status === "done" ? backdatedLabel(task, asOfDate) : null;
    try {
      const result = await repo().setDisplayStatus(task, status, asOfDate, () => {
        refresh();
        if (backdated) notify(backdated);
        if (cheer) void homeworkCelebrations(task.id, wasDone, today).then(celebrate).catch(() => {});
      });
      if (result.synced) clearUnsynced(setUnsyncedTasks, key);
      else { markUnsynced(setUnsyncedTasks, key); notifyFailure("⚠️ 未同步到云端，点击任务旁的标记可重试"); }
    } catch { refresh(); markUnsynced(setUnsyncedTasks, key); notifyFailure("⚠️ 保存失败，请检查网络"); }
  };
  const toggleChecklist = async (task: TaskDisplay, itemId: string, asOfDate?: string) => {
    const key = itemSyncKey(task.id, itemId);
    // 目标状态按"界面上看到的"取反：历史日回放会把之后才勾的小项显示为未勾，点它是要补记为那天完成，不是取消
    const done = !task.checklistItems?.find((item) => item.id === itemId)?.done;
    const backdated = done ? backdatedLabel(task, asOfDate) : null;
    const today = todayKey();
    if (backfillLocked(asOfDate, today)) { refresh(); return; }
    const cheer = done && (asOfDate ?? today) === today;
    const wasDone = task.status === "done";
    try {
      const result = await repo().toggleChecklistItem(task.id, itemId, task.occurrenceDate, { asOfDate, done }, () => {
        refresh();
        if (backdated) notify(backdated);
        if (cheer) void homeworkCelebrations(task.id, wasDone, today, true).then(celebrate).catch(() => {});
      });
      if (result.synced) clearUnsynced(setUnsyncedItems, key);
      else { markUnsynced(setUnsyncedItems, key); notifyFailure("⚠️ 未同步到云端，点击小项旁的标记可重试"); }
    } catch { refresh(); markUnsynced(setUnsyncedItems, key); notifyFailure("⚠️ 保存失败，请检查网络"); }
  };
  // 当天记录：本机写完即刷新；云端没传上去时挂"未同步"标记，点它重试会把整条任务（含记录）重新上传
  const saveDayNote = async (task: TaskDisplay, text: string, date: string) => {
    const key = taskSyncKey(task);
    try {
      const synced = await repo().setDayNote(task.id, date, text, refresh);
      if (!synced) { markUnsynced(setUnsyncedTasks, key); notifyFailure("⚠️ 记录未同步到云端，点击任务旁的标记可重试"); }
    } catch { refresh(); notifyFailure("⚠️ 记录保存失败，请重试"); }
  };
  // 每周几次：某天的数量加减（点哪天的圆点就记哪天，补记以前的日子同样走这里）；同步失败挂"未同步"标记，点它重试整条任务
  const logWeeklyTime = async (task: TaskDisplay, delta: number, date: string) => {
    const key = taskSyncKey(task);
    const today = todayKey();
    // 补记不放庆祝。当天记的：某项刚达标时庆祝
    if (backfillLocked(date, today)) { refresh(); return; }
    const cheer = delta > 0 && date === today;
    const priorLog = task.weeklyLog;
    try {
      const synced = await repo().logWeeklyTime(task.id, date, delta, () => {
        refresh();
        if (cheer) void practiceCelebrations(task.id, priorLog, today).then(celebrate).catch(() => {});
      });
      if (synced) clearUnsynced(setUnsyncedTasks, key);
      else { markUnsynced(setUnsyncedTasks, key); notifyFailure("⚠️ 未同步到云端，点击任务旁的标记可重试"); }
    } catch { refresh(); notifyFailure("⚠️ 记录保存失败，请重试"); }
  };
  const retryTaskSync = async (task: TaskDisplay) => {
    const key = taskSyncKey(task);
    const synced = await repo().resyncTask(task.id, task.occurrenceDate);
    if (synced) { clearUnsynced(setUnsyncedTasks, key); notify("已同步"); }
    else notifyFailure("⚠️ 仍未同步，请检查网络");
  };
  const retryItemSync = async (task: TaskDisplay, itemId: string) => {
    const key = itemSyncKey(task.id, itemId);
    const synced = await repo().resyncTask(task.id, task.occurrenceDate);
    if (synced) { clearUnsynced(setUnsyncedItems, key); notify("已同步"); }
    else notifyFailure("⚠️ 仍未同步，请检查网络");
  };
  // 编辑以库里的任务本体为基准：今日页传来的是按天展示的快照（小项勾选按那一天回放、状态按单日覆盖），
  // 直接拿它做草稿保存，会把展示值写回库里（比如重复任务别的日子勾过的小项被清掉）
  const openSeriesEdit = async (task: Task) => { const fresh = await taskRepository.getTask(task.id); setForm({ open: true, task: fresh ?? task }); };
  // Mac 上从具体的一次进入时先选修改范围（TASK_11）。
  const editTask = async (task: TaskDisplay) => {
    if (isOccurrenceSchedule(task) && task.occurrenceDate && isParentDevice()) { setEditChoice(task); return; }
    await openSeriesEdit(task);
  };
  const copyTask = (task: Task) => {
    const taskDate = task.date ?? task.startDate ?? selectedDate;
    const today = todayKey();
    setDatePick({
      title: "复制到哪一天", description: `复制“${task.title || "这项任务"}”为那天的单日任务，小项重新开始。`,
      initialDate: toDateKey(addDays(fromDateKey(taskDate), 1)),
      choices: [{ label: "今天", date: today }, ...quickDatesFrom(today).slice(0, 2)],
      confirmText: "复制",
      onConfirm: async (date) => { await repo().copyToDate(task.id, date); refresh(); notify(`已复制到 ${Number(date.slice(5, 7))}/${Number(date.slice(8))}`); },
    });
  };
  const deleteTask = async (task: Task) => { if (!confirm(`确定删除"${task.title}"吗？${task.timeType === "recurring" ? "这会删除整个重复任务。" : ""}`)) return; await repo().remove(task.id); refresh(); notify("任务已删除"); };
  // 结束长期重复任务：今天起不再排期，但任务本体保留、历史记录与统计月历卡片继续可见（区别于删除的软删）
  const endTask = async (task: Task) => { if (!confirm(`今天起不再安排"${task.title}"吗？历史记录和打卡月历都会保留，之后可以用"继续安排"恢复。`)) return; const { synced } = await repo().endRecurring(task.id); refresh(); if (synced) notify("今天起不再安排"); else notifyFailure("⚠️ 已保存到本地，未同步云端，请检查网络"); };
  // 延长周期：只改 recurrence.endDate，不建新任务——替代"到期后手动新建同名任务续期"
  const extendTask = async (task: Task) => {
    // 每周几次没有结束日可选：直接恢复成每周照常出现
    if (task.timeType !== "weeklyTimes") return setExtendTarget(task);
    const { synced } = await repo().extendRecurring(task.id, undefined);
    refresh();
    if (synced) notify("已继续安排，每周照常出现"); else notifyFailure("⚠️ 已保存到本地，未同步云端，请检查网络");
  };
  const confirmExtend = async (newEndDate: string | undefined) => {
    if (!extendTarget) return;
    const { synced } = await repo().extendRecurring(extendTarget.id, newEndDate);
    refresh();
    if (synced) notify(newEndDate ? `已继续安排到 ${newEndDate}` : "已改为长期安排");
    else notifyFailure("⚠️ 已保存到本地，未同步云端，请检查网络");
  };
  const cancelOccurrence = async (task: TaskDisplay) => { if (!task.occurrenceDate || !confirm("这一次跳过吗？只影响这一天，以后照常安排。")) return; await repo().setOccurrence(task.id, task.occurrenceDate, "cancelled"); refresh(); notify("这一次已跳过"); };
  // 只改这一次（TASK_11，以前的“这一次改到别的日子”并进来了）：只在 Mac 上有
  const postponeOccurrence = (task: TaskDisplay) => { if (task.occurrenceDate) setOccurrenceEdit({ task, future: false }); };
  const occurrenceConflicts = async (task: TaskDisplay, change: OccurrenceChange) => {
    if (!change.startTime || !task.occurrenceDate) return [];
    const others = await taskRepository.findOccurrenceConflicts(task.id, task.occurrenceDate, change.date, change.startTime, change.endTime);
    const lines = others.map((other) => `${taskShortName(other)} ${other.startTime ?? other.time}${other.endTime ? `–${other.endTime}` : ""}`);
    const end = endOrDefault(change.startTime, change.endTime);
    if (isSchoolDay(change.date, getCalendarAnnotation(change.date).holidayStatus) && timesOverlap(change.startTime, end, SCHOOL_HOURS.start, SCHOOL_HOURS.end)) lines.unshift(`学校上课时间 ${SCHOOL_HOURS.start.replace(/^0/, "")}–${SCHOOL_HOURS.end}`);
    return lines;
  };
  const saveOccurrence = async ({ task, future }: NonNullable<typeof occurrenceEdit>, change: OccurrenceChange) => {
    if (future) {
      const { synced } = await repo().changeSeriesTimeFrom(task.id, task.occurrenceDate!, change);
      refresh();
      if (synced) notify(`从这一次起改到 ${change.startTime}`);
      else notifyFailure("⚠️ 已保存到本地，未同步云端，请检查网络");
      return;
    }
    const { synced } = await repo().rescheduleOccurrence(task.id, task.occurrenceDate!, change);
    refresh();
    if (synced) notify(change.date === task.occurrenceDate ? `这一次改到 ${change.startTime ?? ""}`.trim() : `这一次${movedAwayLabel(change.date, change.startTime).replace("已挪到", "改到")}`);
    else notifyFailure("⚠️ 已保存到本地，未同步云端，请检查网络");
  };
  const restoreOccurrence = async (task: TaskDisplay) => {
    if (!task.occurrenceDate) return;
    const { synced } = await repo().restoreOccurrence(task.id, task.occurrenceDate);
    refresh();
    if (synced) notify("已恢复原时间");
    else notifyFailure("⚠️ 已保存到本地，未同步云端，请检查网络");
  };
  const openDay = (date: string) => { setSelectedDate(date); setPage("today"); window.scrollTo({ top: 0, behavior: "smooth" }); };
  const actions = { onStatusChange: changeStatus, onChecklistToggle: toggleChecklist, onDayNoteSave: saveDayNote, onWeeklyLog: logWeeklyTime, onCopy: copyTask, onEdit: editTask, onDelete: deleteTask, onEnd: endTask, onExtend: extendTask, onOccurrenceCancel: cancelOccurrence, onOccurrencePostpone: parentDevice ? postponeOccurrence : undefined, onOccurrenceRestore: parentDevice ? restoreOccurrence : undefined, unsyncedTasks, unsyncedItems, onRetrySync: retryTaskSync, onRetryItemSync: retryItemSync };
  return <div className="min-h-screen bg-paper text-ink">
    <aside className="fixed inset-y-0 left-0 z-50 hidden w-56 flex-col overflow-y-auto bg-ink px-3 py-5 text-white desk:flex">
      <button onClick={() => setPage("today")} className="flex items-center gap-3 px-2 text-left">
        <img src="/favicon.svg" alt="" className="h-10 w-10 rounded-lg" />
        <span><span className="block text-lg font-bold">小步计划</span><span className="block text-[10px] text-white/50">家庭执行台</span></span>
      </button>
      <button onClick={() => setForm({ open: true })} className="mt-6 flex w-full shrink-0 items-center justify-center gap-2 rounded-lg bg-alert px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#cf5b40]"><Plus className="h-4 w-4" />新建任务</button>
      <nav className="mt-6 space-y-1">{navItems.map(({ page: value, label, icon: Icon }) => <button key={value} onClick={() => setPage(value)} className={`flex w-full items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium ${page === value ? "bg-white text-ink" : "text-white/65 hover:bg-white/10 hover:text-white"}`}><Icon className="h-4 w-4" />{label}{page === value && <span className="ml-auto h-1.5 w-1.5 rounded-full bg-alert" />}</button>)}</nav>
      <SidebarMemo value={memo} variant="sidebar" busy={memoBusy} onFocus={beginMemoEdit} onChange={changeMemo} onBlur={() => void finishMemoEdit()} onComplete={() => void completeMemo()} />
      <div className="mt-auto shrink-0 border-t border-white/10 pt-4">
        {/* 设置入口与云同步状态合在一起：低频维护项（云同步、课程、假期、备份…）都在设置页 */}
        <button onClick={() => setPage("settings")} className={`flex w-full items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium ${page === "settings" ? "bg-white text-ink" : "text-white/65 hover:bg-white/10 hover:text-white"}`}><Settings className="h-4 w-4" />设置{syncing ? <span role="status" className={`ml-auto inline-flex items-center gap-1.5 text-xs ${page === "settings" ? "text-muted" : "text-white/55"}`}><span className="h-2 w-2 animate-pulse rounded-full bg-amber-400" />同步中</span> : !cloudInitializing && <span title={cloudMode ? "云端已连接" : "本地模式"} className={`ml-auto inline-flex items-center gap-1.5 text-xs ${page === "settings" ? "text-muted" : "text-white/55"}`}><span className={`h-2 w-2 rounded-full ${cloudMode ? "bg-emerald-400" : "bg-white/30"}`} /><Cloud className="h-3.5 w-3.5" /><span className="sr-only">{cloudMode ? "云端已连接" : "本地模式"}</span></span>}</button>
      </div>
    </aside>
    <header className="pt-safe sticky top-0 z-40 border-b border-ink/10 bg-paper/95 backdrop-blur-xl desk:hidden"><div className="flex h-12 items-center justify-between px-3 sm:px-4"><button onClick={() => setPage("today")} className="flex items-center gap-2"><img src="/favicon.svg" alt="" className="h-7 w-7 rounded-lg" /><span className="text-left text-[15px] font-bold">小步计划</span></button><div className="flex items-center gap-2">{syncing ? <span role="status" className="flex items-center gap-1 text-xs text-muted"><span className="h-2 w-2 animate-pulse rounded-full bg-amber-400" />同步中</span> : !cloudInitializing && <span title={cloudMode ? "云端已连接" : "本地模式"} className={`h-2 w-2 rounded-full ${cloudMode ? "bg-emerald-500" : "bg-stone-300"}`} />}<button type="button" aria-label="设置" title="设置" onClick={() => setPage("settings")} className={`flex h-9 w-9 items-center justify-center rounded-lg border ${page === "settings" ? "border-primary/30 bg-primary/10 text-primary" : "border-ink/10 bg-white text-muted hover:text-primary"}`}><Settings className="h-[18px] w-[18px]" /></button><button aria-label="添加任务" onClick={() => setForm({ open: true })} className="flex h-9 w-9 items-center justify-center rounded-lg bg-alert text-white"><Plus className="h-4 w-4" /></button></div></div></header>
    <div className="app-content">
      {page === "today" && <DayPage date={selectedDate} refreshKey={refreshKey} onCelebrate={celebrate} onOpenLedger={() => setPage("ledger")} onOpenTimetable={() => setPage("timetable")} onDateChange={setSelectedDate} onOpenMonth={() => { setPlanTab("month"); setPage("plan"); }} onAddTask={() => setForm({ open: true })} {...actions} />}
      <Suspense fallback={<div className="p-6 text-sm text-muted">加载中…</div>}>
      {page === "plan" && planTab === "month" && <MonthPage tabs={planTabs} date={selectedDate} refreshKey={refreshKey} onDateChange={setSelectedDate} onOpenDay={openDay} onAddTask={(date) => { setSelectedDate(date); setForm({ open: true }); }} />}
      {page === "plan" && planTab === "tasks" && <TaskManagementPage tabs={planTabs} refreshKey={refreshKey} onRefresh={refresh} notify={notify} onEdit={(task) => setForm({ open: true, task })} onDelete={deleteTask} onEnd={endTask} onExtend={extendTask} onCopy={copyTask} />}
      {page === "stats" && <StatsPage refreshKey={refreshKey} tab={statsTab} tabs={statsTabs} />}
      {page === "settings" && <SettingsPage refreshKey={refreshKey} onImported={refresh} notify={notify} cloudMode={cloudMode} onAuthChange={syncCloudSession} memoHistory={memoHistory} memoBusy={memoBusy} onRestoreMemo={(id) => updateMemoHistory(() => restoreSidebarMemo(id), "已恢复到当前备忘，有原内容时会追加")} onDeleteMemo={(id) => updateMemoHistory(() => deleteSidebarMemoHistory(id), "历史备忘已永久删除")} />}
      {page === "timetable" && <TimetablePage />}
      {page === "ledger" && <LedgerPage refreshKey={refreshKey} onChanged={refresh} notify={notify} />}
      </Suspense>
    </div>
    <nav className="bottom-nav-safe fixed inset-x-0 bottom-0 z-40 border-t border-ink/10 bg-white/95 backdrop-blur desk:hidden"><div className="mx-auto grid max-w-2xl grid-cols-5 px-1 pt-1">{navItems.map(({ page: value, label, icon: Icon }) => <button key={value} onClick={() => setPage(value)} className={`relative flex min-h-12 min-w-0 flex-col items-center justify-center gap-0.5 px-1 py-1.5 text-[12px] font-medium ${page === value ? "text-primary" : "text-muted"}`}>{page === value && <span className="absolute -top-1 h-0.5 w-8 bg-alert" />}<Icon className="h-5 w-5" /><span className="truncate">{label}</span></button>)}</div></nav>
    {form.open && <TaskForm key={form.round ?? 0} task={form.task} initialDate={selectedDate} carry={form.carry} justAdded={form.justAdded} onClose={() => setForm({ open: false })} onSave={saveTask} onContinue={(carry, savedTitle) => setForm((current) => ({ open: true, carry, justAdded: [...(current.justAdded ?? []), savedTitle], round: (current.round ?? 0) + 1 }))} />}
    {extendTarget && <ExtendRecurringDialog task={extendTarget} onClose={() => setExtendTarget(null)} onConfirm={confirmExtend} />}
    {datePick && <DatePickDialog {...datePick} onClose={() => setDatePick(null)} />}
    {editChoice && (
      <Sheet title={`编辑 · ${taskShortName(editChoice)}`} onClose={() => setEditChoice(null)}>
        <div className="grid gap-2">
          <button type="button" onClick={() => { setOccurrenceEdit({ task: editChoice, future: false }); setEditChoice(null); }} className="min-h-14 rounded-lg bg-primary px-4 py-2.5 text-left text-white">
            <span className="block text-sm font-semibold">只改这一次</span>
            <span className="block text-[13px] text-white/80">只改 {Number(editChoice.occurrenceDate!.slice(5, 7))}/{Number(editChoice.occurrenceDate!.slice(8, 10))} 这一次的日期和时间</span>
          </button>
          <button type="button" onClick={() => { setOccurrenceEdit({ task: editChoice, future: true }); setEditChoice(null); }} className="min-h-14 rounded-lg border border-primary/30 bg-mint/40 px-4 py-2.5 text-left text-ink hover:bg-mint">
            <span className="block text-sm font-semibold">从这一次起改时间</span>
            <span className="block text-[13px] text-muted">这次和以后的时间一起改，之前的时间保留</span>
          </button>
          <button type="button" onClick={() => { const task = editChoice; setEditChoice(null); void openSeriesEdit(task); }} className="min-h-14 rounded-lg border border-ink/10 bg-white px-4 py-2.5 text-left text-ink hover:bg-mint/40">
            <span className="block text-sm font-semibold">修改整个系列</span>
            <span className="block text-[13px] text-muted">包括以前的安排，单独改过的那几次不变</span>
          </button>
        </div>
      </Sheet>
    )}
    {occurrenceEdit && <OccurrenceEditDialog task={occurrenceEdit.task} future={occurrenceEdit.future} onClose={() => setOccurrenceEdit(null)}
      onSave={(change) => saveOccurrence(occurrenceEdit, change)} onRestore={() => restoreOccurrence(occurrenceEdit.task)}
      checkConflicts={(change) => occurrenceConflicts(occurrenceEdit.task, change)} />}
    <CelebrationLayer queue={celebrations} onDismiss={() => setCelebrations((current) => current.slice(1))} />
    {toast && <div className="toast-safe fixed bottom-24 left-1/2 z-[70] -translate-x-1/2 rounded-lg bg-ink px-5 py-2.5 text-sm text-white shadow-xl desk:bottom-8 desk:ml-[7.5rem]">{toast}</div>}
    {syncErrorToast && <div className="toast-safe-above fixed bottom-[8.5rem] left-1/2 z-[71] -translate-x-1/2 rounded-lg bg-sun px-5 py-2.5 text-sm font-medium text-ink shadow-xl desk:bottom-24 desk:ml-[7.5rem]">{syncErrorToast}</div>}
  </div>;
}
