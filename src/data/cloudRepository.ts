/**
 * cloudRepository.ts
 *
 * 云端优先数据层：读写 Supabase，同步缓存到本地 IndexedDB。
 * 提供和 taskRepository 尽量一致的方法签名。
 * 不删除本地数据，不做 Realtime，不做复杂冲突合并。
 */
import { supabase } from "../lib/supabase";
import { db } from "./db";
import { rowToChecklistItem, rowToTask } from "../lib/cloudRead";
import { occurrenceToRow, rowToOccurrence, type OccurrenceWriteMode } from "../lib/occurrenceRows";
import { uploadLocalDataToCloud } from "../lib/cloudUpload";
import { chunk, fetchAllPages } from "../lib/cloudPaging";
import { LEDGER_ENTRIES_KEY, ledgerEntriesValue, mergeLedgerEntries, normalizeLedgerEntries } from "../lib/ledgerRows";
import type {
  ChecklistItem,
  Task,
  TaskDraft,
  TaskDisplay,
  TaskStatus,
  OccurrenceStatus,
  TaskOccurrenceStatus,
  PlanPeriod,
  Course,
  BackupData,
  SyncResult,
  TaskWriteResult,
  ActivityLog,
} from "../types/task";
import { taskRepository, setActivityLogHook } from "./taskRepository";
import { isOccurrenceSchedule } from "../utils/taskMeta";

// ─── 云端同步失败回调（由 App.tsx 注册，写失败时提示用户） ──────────────────────

let _onSyncError: ((msg: string) => void) | null = null;
export function setCloudSyncErrorHandler(cb: (msg: string) => void): void {
  _onSyncError = cb;
}
export function notifySyncError(label: string, e: unknown): void {
  console.error(`[cloudRepository] ${label}`, e);
  _onSyncError?.(`${label}，数据已保存到本地`);
}

/** 完成状态类写入抗偶发网络抖动：失败后按固定间隔重试，重试次数用完仍失败才真正抛出 */
async function withRetry<T>(fn: () => Promise<T>, retries = 2, delayMs = 1500): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (e) {
      lastError = e;
      if (attempt < retries) await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastError;
}

// ─── 勾选类写入的在途保护（2026-11） ────────────────────────────────────────────
//
// 勾选一次要串行发 3~4 个请求（任务行 → 小项行 → 查旧小项 → 单日状态）。这期间有两类竞态：
// 1. 同一任务连点两下：两组请求并发，后发的小项行可能先到，云端最终停在较旧的状态；
// 2. 第一个请求的 Realtime 回声触发拉取，读到"新任务行 + 旧小项行"，而任务行的 updated_at
//    被云端触发器改成服务器时间、不比本地旧，LWW 放行 → 刚勾的小项在界面上弹回去。
// 对策：同一任务的云端写入排队串行，并且每次都推"执行时本地最新"的数据；
//       拉取合并时跳过"正在写、或拉取期间写过"的记录，等写完后的下一次拉取再对齐。

let writeSeq = 0;
const inflightWrites = new Map<string, number>();
const lastWriteSeq = new Map<string, number>();
const syncChains = new Map<string, Promise<unknown>>();

function beginCloudWrite(keys: string[]): void {
  for (const key of keys) {
    inflightWrites.set(key, (inflightWrites.get(key) ?? 0) + 1);
    lastWriteSeq.set(key, ++writeSeq);
  }
}

function endCloudWrite(keys: string[]): void {
  for (const key of keys) {
    const left = (inflightWrites.get(key) ?? 1) - 1;
    if (left > 0) inflightWrites.set(key, left); else inflightWrites.delete(key);
    lastWriteSeq.set(key, ++writeSeq);
  }
}

/**
 * 拉取开始前调用，返回的判定在合并时使用：某条记录（任务 id / 单日状态 id）
 * 此刻正在上传，或在这次拉取发起之后上传过，就不要用拉到的数据覆盖本地。
 */
export function createPullGuard(): (id: string) => boolean {
  const seqAtFetchStart = writeSeq;
  return (id) => inflightWrites.has(id) || (lastWriteSeq.get(id) ?? 0) > seqAtFetchStart;
}

/**
 * 把一次勾选的云端上传排进该任务的串行队列。guardKeys 从入队起到上传结束都受拉取保护。
 * job 内必须读取执行时刻的本地数据，不要闭包入队时的快照。
 */
function enqueueCompletionSync<T>(taskId: string, guardKeys: string[], job: () => Promise<T>): Promise<T> {
  beginCloudWrite(guardKeys);
  const previous = syncChains.get(taskId) ?? Promise.resolve();
  const run = previous.then(job, job).finally(() => {
    endCloudWrite(guardKeys);
    if (syncChains.get(taskId) === run) syncChains.delete(taskId);
  });
  syncChains.set(taskId, run);
  return run;
}

/** 单日记录整行上传（改期类写入），排进该任务的勾选队列 */
async function pushOccurrenceFull(taskId: string, occurrenceDate: string): Promise<boolean> {
  if (!_familyId) return true;
  const familyId = _familyId;
  return enqueueCompletionSync(taskId, completionGuardKeys(taskId, occurrenceDate), async () => {
    const occ = await db.taskOccurrenceStatuses.get(`${taskId}:${occurrenceDate}`);
    if (!occ) return true;
    return withRetry(() => upsertOccurrence(occ, familyId, "full")).then(() => true, (e) => {
      notifySyncError("单日记录云端同步失败", e);
      return false;
    });
  });
}

// ─── 勾选只传改动的那几列（2026-12-12） ─────────────────────────────────────────
//
// 原来勾一下就把整个任务（任务行所有列 + 全部小项，再删掉云端多出来的小项）用本机数据整份覆盖上去。
// 本机数据要是旧的（手机 / iPad 刚打开、还没同步完就勾），就会把另一台设备刚勾的小项改回未勾、
// 刚改的标题改回去、刚加的小项删掉。现在：
// - 勾一个小项：云端只改这一项的 done / completed_date；再把云端这个任务的全部小项读回来合并进本地
//   （本机还有没传完的勾选的小项保留本地值），按合并后的小项重算完成状态，任务行只改 status / completed_at。
// - 整体勾完成 / 取消：只上传这次真正变了的小项（同样只改那两列），任务行只改完成相关的两列。
// - 云端还没有这个任务（从没传上去过，比如新建时断网）：才整份上传。
// - 只改、不新增、不删除小项；别的设备删掉的小项，这边勾了也不会被加回去。

/** 本机还没传完的小项勾选：taskId → itemId → 排队中的次数。读回云端小项时这些保留本地值 */
const pendingItemToggles = new Map<string, Map<string, number>>();

function markItemPending(taskId: string, itemId: string, delta: 1 | -1): void {
  const items = pendingItemToggles.get(taskId) ?? new Map<string, number>();
  const left = (items.get(itemId) ?? 0) + delta;
  if (left > 0) items.set(itemId, left); else items.delete(itemId);
  if (items.size > 0) pendingItemToggles.set(taskId, items); else pendingItemToggles.delete(taskId);
}

/** 还在排队的小项；正在上传的这一项本身不算（除非之后又点过它） */
function pendingItems(taskId: string, uploading: string): Set<string> {
  const items = pendingItemToggles.get(taskId);
  return new Set([...(items?.entries() ?? [])].filter(([id, count]) => id !== uploading || count > 1).map(([id]) => id));
}

/** 小项在云端的 id（老数据没有 id 时和 checklistItemRows 用同一个兜底规则） */
const cloudItemId = (task: Task, item: ChecklistItem, index: number) => item.id ?? `${task.id}:ci:${index}`;

/** 任务行只改完成相关的两列；返回云端有没有这一行（没有＝从没传上去过） */
async function updateTaskCompletion(task: Task, familyId: string): Promise<boolean> {
  if (!supabase) return true;
  const { data, error } = await supabase.from("tasks")
    .update({ status: task.status ?? "todo", completed_at: toTimestampOrNull(task.completedAt) })
    .eq("id", task.id).eq("family_id", familyId).select("id");
  if (error) throw new Error(`云端保存完成状态失败: ${error.message}`);
  return (data?.length ?? 0) > 0;
}

/** 小项只改 done / completed_date 两列（值一样的合成一次请求），不新增、不删除；返回云端找到的小项 id */
async function updateItemCompletion(task: Task, itemIds: Set<string> | null, familyId: string): Promise<Set<string>> {
  const found = new Set<string>();
  if (!supabase) return found;
  const groups = new Map<string, { done: boolean; completed_date: string | null; ids: string[] }>();
  (task.checklistItems ?? []).forEach((item, index) => {
    const id = cloudItemId(task, item, index);
    if (itemIds && !itemIds.has(id)) return;
    const done = item.done ?? false;
    const completedDate = toDateOrNull(item.completedDate);
    const key = `${done}|${completedDate ?? ""}`;
    const group = groups.get(key) ?? { done, completed_date: completedDate, ids: [] };
    group.ids.push(id);
    groups.set(key, group);
  });
  for (const { done, completed_date, ids } of groups.values()) {
    const { data, error } = await supabase.from("task_checklist_items")
      .update({ done, completed_date })
      .in("id", ids).eq("family_id", familyId).select("id");
    if (error) throw new Error(`云端更新小项失败: ${error.message}`);
    for (const row of data ?? []) found.add(row.id as string);
  }
  return found;
}

async function cloudTaskExists(taskId: string, familyId: string): Promise<boolean> {
  if (!supabase) return true;
  const { data, error } = await supabase.from("tasks").select("id").eq("id", taskId).eq("family_id", familyId).limit(1);
  if (error) throw new Error(`云端读取任务失败: ${error.message}`);
  return (data?.length ?? 0) > 0;
}

async function fetchCloudChecklist(taskId: string, familyId: string): Promise<ChecklistItem[]> {
  if (!supabase) return [];
  const { data, error } = await supabase.from("task_checklist_items").select("*").eq("task_id", taskId).eq("family_id", familyId);
  if (error) throw new Error(`云端读取小项失败: ${error.message}`);
  return (data ?? []).map(rowToChecklistItem).sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
}

/** 单日状态 + 父任务的完成状态跟着上传 */
async function pushOccurrenceAndParent(familyId: string, taskId: string, occurrenceDate: string | undefined, parentIds: (string | undefined)[]): Promise<void> {
  if (occurrenceDate) {
    const occ = await db.taskOccurrenceStatuses.get(`${taskId}:${occurrenceDate}`);
    if (occ) await withRetry(() => upsertOccurrence(occ, familyId));
  }
  for (const parentId of new Set(parentIds.filter((id): id is string => !!id))) {
    const parent = await db.tasks.get(parentId);
    if (parent) await withRetry(() => updateTaskCompletion(parent, familyId)).catch((e) => notifySyncError("父任务云端同步失败", e));
  }
}

/** 勾一个小项的云端阶段（见上方说明）。返回是否全部同步成功 */
async function pushChecklistToggle(familyId: string, taskId: string, itemId: string, occurrenceDate: string | undefined, parentId: string | undefined): Promise<boolean> {
  try {
    const local = await db.tasks.get(taskId);
    if (!local) return true;
    const index = (local.checklistItems ?? []).findIndex((item) => item.id === itemId);
    if (index < 0) return true;
    const found = await withRetry(() => updateItemCompletion(local, new Set([cloudItemId(local, local.checklistItems![index], index)]), familyId));
    if (found.size === 0 && !(await withRetry(() => cloudTaskExists(taskId, familyId)))) {
      // 云端还没有这个任务：整份传上去
      await withRetry(() => upsertTask(local, familyId));
      await pushOccurrenceAndParent(familyId, taskId, occurrenceDate, [parentId]);
      return true;
    }
    // 云端有任务、没这一项＝别的设备删掉了：不加回去，读回云端小项后本地也会去掉
    const cloudItems = await withRetry(() => fetchCloudChecklist(taskId, familyId));
    const merged = await taskRepository.mergeCloudChecklist(taskId, cloudItems, pendingItems(taskId, itemId), occurrenceDate);
    const latest = merged.task ?? (await db.tasks.get(taskId));
    if (latest && !isOccurrenceSchedule(latest)) await withRetry(() => updateTaskCompletion(latest, familyId));
    await pushOccurrenceAndParent(familyId, taskId, occurrenceDate, [parentId, merged.parentId]);
    return true;
  } catch (e) {
    notifySyncError("勾选云端同步失败", e);
    return false;
  }
}

/** 整体勾完成 / 取消的云端阶段：changedItemIds 为 null 时传全部小项。返回是否全部同步成功 */
async function pushStatusChange(familyId: string, taskId: string, occurrenceDate: string | undefined, parentId: string | undefined, changedItemIds: Set<string> | null): Promise<boolean> {
  try {
    const local = await db.tasks.get(taskId);
    if (!local) return true;
    const exists = isOccurrenceSchedule(local) ? await withRetry(() => cloudTaskExists(taskId, familyId)) : await withRetry(() => updateTaskCompletion(local, familyId));
    if (!exists) {
      await withRetry(() => upsertTask(local, familyId));
    } else if (local.checklistItems?.length && (changedItemIds === null || changedItemIds.size > 0)) {
      await withRetry(() => updateItemCompletion(local, changedItemIds, familyId));
    }
    await pushOccurrenceAndParent(familyId, taskId, occurrenceDate, [parentId]);
    return true;
  } catch (e) {
    notifySyncError("完成状态云端同步失败", e);
    return false;
  }
}

/**
 * 手动重试（任务旁的黄标）：整份上传本机的任务和这一天的单日状态。黄标也用于新建 / 编辑 / 记录 / 每周记录
 * 上传失败，这些都要整份传，所以重试保持整份；这是失败后用户主动点的，不是平时勾选的路径。
 */
async function pushWholeTask(familyId: string, taskId: string, occurrenceDate: string | undefined): Promise<boolean> {
  try {
    const local = await db.tasks.get(taskId);
    if (local) await withRetry(() => upsertTask(local, familyId));
    await pushOccurrenceAndParent(familyId, taskId, occurrenceDate, []);
    return true;
  } catch (e) {
    notifySyncError("任务云端同步失败", e);
    return false;
  }
}

/** 本地写入前后小项的差别：done 或 completedDate 变了的那些（云端 id） */
function changedItems(before: Task | undefined, after: Task | undefined): Set<string> {
  const previous = new Map((before?.checklistItems ?? []).map((item, index) => [cloudItemId(before!, item, index), item]));
  const changed = new Set<string>();
  (after?.checklistItems ?? []).forEach((item, index) => {
    const id = cloudItemId(after!, item, index);
    const old = previous.get(id);
    if (!old || !!old.done !== !!item.done || (old.completedDate ?? null) !== (item.completedDate ?? null)) changed.add(id);
  });
  return changed;
}

const completionGuardKeys = (taskId: string, occurrenceDate?: string, parentId?: string) =>
  [taskId, ...(occurrenceDate ? [`${taskId}:${occurrenceDate}`] : []), ...(parentId ? [parentId] : [])];

/** 按 id 把本地任务逐条上传（含小项）；失败提示，不静默 */
async function uploadTasksById(ids: string[], familyId: string): Promise<void> {
  for (const id of ids) {
    const task = await db.tasks.get(id);
    if (!task) continue;
    await withRetry(() => upsertTask(task, familyId)).catch((e) => notifySyncError("任务云端同步失败", e));
  }
}

// ─── helpers (reuse from cloudUpload logic) ─────────────────────────────────

function stripUndefined<T extends object>(obj: T): T {
  return Object.fromEntries(
    Object.entries(obj).filter(([, v]) => v !== undefined)
  ) as T;
}

function toDateOrNull(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 10);
}

function toTimestampOrNull(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed;
}

function buildMetadata(task: Task): Record<string, unknown> | null {
  const meta: Record<string, unknown> = {};
  if (task.totalAmount !== undefined) meta.totalAmount = task.totalAmount;
  if (task.amountUnit !== undefined) meta.amountUnit = task.amountUnit;
  if (task.splitCount !== undefined) meta.splitCount = task.splitCount;
  if (task.amountPerSession !== undefined) meta.amountPerSession = task.amountPerSession;
  if (task.readingTargetCount !== undefined) meta.readingTargetCount = task.readingTargetCount;
  if (task.readingTargetUnit !== undefined) meta.readingTargetUnit = task.readingTargetUnit;
  if (task.allowedWeekdays !== undefined) meta.allowedWeekdays = task.allowedWeekdays;
  if (task.allowWeekend !== undefined) meta.allowWeekend = task.allowWeekend;
  if (task.enableTimer !== undefined) meta.enableTimer = task.enableTimer;
  if (task.pauseDuringTravel !== undefined) meta.pauseDuringTravel = task.pauseDuringTravel;
  if (task.habitKey !== undefined) meta.habitKey = task.habitKey;
  if (task.dayNotes !== undefined && Object.keys(task.dayNotes).length > 0) meta.dayNotes = task.dayNotes;
  if (task.weeklyLog !== undefined && Object.keys(task.weeklyLog).length > 0) meta.weeklyLog = task.weeklyLog;
  if (task.practicePoints !== undefined) meta.practicePoints = task.practicePoints;
  if (task.practiceExtraScores !== undefined) meta.practiceExtraScores = task.practiceExtraScores;
  if (task.timeHistory?.length) meta.timeHistory = task.timeHistory;
  return Object.keys(meta).length > 0 ? meta : null;
}

// 导出供测试用：checklistItemRows ↔ rowToChecklistItem 的字段逐一对照（§3.1 四个映射面之一）
export function checklistItemRows(task: Task, familyId: string): Record<string, unknown>[] {
  if (!Array.isArray(task.checklistItems) || task.checklistItems.length === 0) return [];
  return task.checklistItems.map((item, idx) =>
    stripUndefined({
      id: item.id ?? `${task.id}:ci:${idx}`,
      family_id: familyId,
      task_id: task.id,
      title: item.title ?? "",
      done: item.done ?? false,
      // 取消勾选时 completedDate 为 undefined → 这里写 null，才能把云端已有的日期清掉（铁律二：date 只传 YYYY-MM-DD 或 null）
      completed_date: toDateOrNull(item.completedDate),
      sort_order: item.sortOrder ?? idx,
      estimated_minutes: item.estimatedMinutes ?? null,
      actual_minutes: item.actualMinutes ?? null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
  );
}

// 导出供测试用：taskToRow/rowToTask 的字段逐一对照（防止再出现 actualMinutes 那类单向漏映射）
export function taskToRow(task: Task, familyId: string): Record<string, unknown> {
  return stripUndefined({
    id: task.id,
    family_id: familyId,
    title: task.title ?? "",
    main_category: task.mainCategory ?? "temporary",
    sub_category: task.subCategory ?? "other",
    extra_content_type: task.extraContentType ?? null,
    course_id: task.courseId ?? null,
    time_type: task.timeType ?? "singleDate",
    schedule_pattern: task.schedulePattern ?? null,
    date: toDateOrNull(task.date),
    start_date: toDateOrNull(task.startDate),
    end_date: toDateOrNull(task.endDate),
    week_start: toDateOrNull(task.weekStart),
    specific_dates: Array.isArray(task.specificDates) ? task.specificDates.filter(Boolean) : null,
    range_weekdays: task.rangeWeekdays ?? null,
    assignment_window: task.assignmentWindow ?? null,
    recurrence: task.recurrence ?? null,
    weekly_quota: task.weeklyQuota ?? null,
    applicable_period_type: task.applicablePeriodType ?? null,
    plan_period_id: task.planPeriodId ?? null,
    status: task.status ?? "todo",
    rollover_mode: task.rolloverMode ?? "keepOverdue",
    allow_rollover: task.allowRollover ?? false,
    calendar_visibility: task.calendarVisibility ?? "show",
    child_visible: task.childVisible ?? true,
    sort_order: task.sortOrder ?? 0,
    start_time: task.startTime ?? task.time ?? null,
    end_time: task.endTime ?? null,
    estimated_minutes: task.estimatedMinutes ?? null,
    actual_minutes: task.actualMinutes ?? null,
    location: task.location ?? null,
    note: task.note ?? null,
    important: task.important ?? false,
    parent_task_id: task.parentTaskId ?? null,
    session_index: task.sessionIndex ?? null,
    allocation_week_start: toDateOrNull(task.allocationWeekStart),
    completed_at: toTimestampOrNull(task.completedAt),
    deleted_at: toTimestampOrNull(task.deletedAt),
    deleted_by_device: task.deletedByDevice ?? null,
    deleted_by_actor: task.deletedByActor ?? null,
    // enableStreak/streakStartDate 走独立列；enableStreak 为 undefined 时两列均被剔除，
    // 云端未跑迁移前不会触碰；streak_start_date 在取消勾选时需写 null 清除
    enable_streak: task.enableStreak,
    streak_start_date: task.enableStreak === undefined ? undefined : task.streakStartDate ?? null,
    metadata: buildMetadata(task),
    created_at: toTimestampOrNull(task.createdAt) ?? new Date().toISOString(),
    updated_at: toTimestampOrNull(task.updatedAt) ?? new Date().toISOString(),
  });
}

/** upsert task to Supabase and sync checklist items */
async function upsertTask(task: Task, familyId: string): Promise<void> {
  if (!supabase) return;
  const row = taskToRow(task, familyId);
  const { error: taskErr } = await supabase.from("tasks").upsert(row, { onConflict: "id" });
  if (taskErr) throw new Error(`云端保存任务失败: ${taskErr.message}`);

  // upsert 现有小项（按 id），再按 id 差集删除不再存在的旧小项，避免先删后插的原子性问题
  const items = checklistItemRows(task, familyId);
  if (items.length > 0) {
    const { error: upsertErr } = await supabase
      .from("task_checklist_items")
      .upsert(items, { onConflict: "id" });
    if (upsertErr) throw new Error(`云端更新清单失败: ${upsertErr.message}`);
  }

  const { data: existingRows, error: fetchErr } = await supabase
    .from("task_checklist_items")
    .select("id")
    .eq("task_id", task.id)
    .eq("family_id", familyId);
  if (fetchErr) throw new Error(`云端读取清单失败: ${fetchErr.message}`);

  const currentIds = new Set(items.map((item) => item.id as string));
  const staleIds = (existingRows ?? []).map((row) => row.id as string).filter((id) => !currentIds.has(id));
  if (staleIds.length > 0) {
    const { error: delErr } = await supabase
      .from("task_checklist_items")
      .delete()
      .in("id", staleIds);
    if (delErr) throw new Error(`云端清理旧清单失败: ${delErr.message}`);
  }
}

/** upsert occurrence status to Supabase（行格式见 lib/occurrenceRows；mode 说明见那里） */
async function upsertOccurrence(
  occ: TaskOccurrenceStatus,
  familyId: string,
  mode: OccurrenceWriteMode = "completion"
): Promise<void> {
  if (!supabase) return;
  const { error } = await supabase
    .from("task_occurrence_statuses")
    .upsert(occurrenceToRow(occ, familyId, mode), { onConflict: "id" });
  if (error) throw new Error(`云端保存单次状态失败: ${error.message}`);
}

/**
 * 操作日志逐条上传（2026-08-12）：`ignoreDuplicates: true` 对应 Postgres 的
 * ON CONFLICT DO NOTHING——冲突时直接跳过、不触发实际 UPDATE，不需要 UPDATE 权限
 * （RLS 只对 activity_logs 授予了 insert/select，早期版本试过 upsert 触发过权限报错）。
 */
async function uploadActivityLog(log: ActivityLog, familyId: string): Promise<void> {
  if (!supabase) return;
  const row = stripUndefined({
    id: log.id,
    family_id: familyId,
    action_type: log.actionType,
    entity_type: log.entityType ?? null,
    entity_id: log.entityId ?? null,
    entity_title: log.entityTitle ?? null,
    before_snapshot: log.beforeSnapshot ?? null,
    after_snapshot: log.afterSnapshot ?? null,
    actor_name: log.actorName ?? null,
    device_type: log.deviceType ?? null,
    device_label: log.deviceLabel ?? null,
    browser: log.browser ?? null,
    created_at: log.createdAt,
  });
  const { error } = await supabase.from("activity_logs").upsert(row, { onConflict: "id", ignoreDuplicates: true });
  if (error) throw new Error(`云端同步操作记录失败: ${error.message}`);
}

/** Supabase 行 → ActivityLog */
function rowToActivityLog(row: any): ActivityLog {
  return {
    id: row.id,
    actionType: row.action_type,
    entityType: row.entity_type ?? undefined,
    entityId: row.entity_id ?? undefined,
    entityTitle: row.entity_title ?? undefined,
    beforeSnapshot: row.before_snapshot ?? undefined,
    afterSnapshot: row.after_snapshot ?? undefined,
    actorName: row.actor_name ?? "",
    deviceType: row.device_type ?? "",
    deviceLabel: row.device_label ?? "",
    browser: row.browser ?? "",
    createdAt: row.created_at,
  };
}

/** Supabase courses 行 → Course */
function rowToCourse(row: any): Course {
  return {
    id: row.id,
    name: row.name ?? "",
    mainCategory: row.main_category,
    subCategory: row.sub_category,
    extraContentType: row.extra_content_type ?? undefined,
    isClass: row.is_class ?? true,
    status: row.status ?? "active",
    startDate: row.start_date ?? undefined,
    endDate: row.end_date ?? undefined,
    schedule: row.schedule ?? undefined,
    sortOrder: row.sort_order ?? 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Course → Supabase courses 行 */
function courseToRow(course: Course, familyId: string): Record<string, unknown> {
  return stripUndefined({
    id: course.id,
    family_id: familyId,
    name: course.name ?? "",
    main_category: course.mainCategory,
    sub_category: course.subCategory,
    extra_content_type: course.extraContentType ?? null,
    is_class: course.isClass ?? true,
    status: course.status ?? "active",
    start_date: toDateOrNull(course.startDate),
    end_date: toDateOrNull(course.endDate),
    schedule: course.schedule ?? null,
    sort_order: course.sortOrder ?? 0,
    created_at: toTimestampOrNull(course.createdAt) ?? new Date().toISOString(),
    updated_at: toTimestampOrNull(course.updatedAt) ?? new Date().toISOString(),
  });
}

/**
 * Last-write-wins 合并（PROJECT_GUIDE 6.5 铁律 R5）：把云端记录写入本地缓存，
 * 但跳过本地 updatedAt 更新的记录，避免本地刚改、尚未同步成功的数据被云端旧值覆盖回滚
 * （"任务已完成又弹回未完成"的根因）。只用于自动同步路径（realtime / 回前台拉取）；
 * 手动「从云端下载数据到本地」是强制覆盖，不走这里。
 */
// table 传入的是 Dexie 表实例；其 bulkGet/bulkPut 重载类型与结构化约束难以对齐，
// 故放宽为 any，类型安全由泛型 incoming: T[] 保证（写入项与目标表同源）。
export async function lwwMerge<T extends { id: string; updatedAt: string }>(table: { bulkGet(keys: string[]): Promise<(T | undefined)[]>; bulkPut(items: T[]): Promise<unknown> } | any, incoming: T[], shouldSkip?: (id: string) => boolean): Promise<void> {
  // shouldSkip：本机正在上传（或拉取期间上传过）的记录不参与合并，见 createPullGuard
  if (shouldSkip) incoming = incoming.filter((r) => !shouldSkip(r.id));
  if (incoming.length === 0) return;
  const locals: (T | undefined)[] = await table.bulkGet(incoming.map((r) => r.id));
  const localUpdatedAt = new Map<string, string | undefined>();
  locals.forEach((l) => { if (l) localUpdatedAt.set(l.id, l.updatedAt); });
  const toWrite = incoming.filter((r) => {
    if (!localUpdatedAt.has(r.id)) return true;           // 本地不存在 → 新增
    const local = localUpdatedAt.get(r.id);
    return !local || r.updatedAt >= local;                // 本地 updatedAt 缺失，或云端不更旧 → 覆盖
  });
  if (toWrite.length > 0) await table.bulkPut(toWrite);
}

// ─── 拉取：全量 / 增量（2026-12-12） ──────────────────────────────────────────
//
// 原来每次都整表拉三张大表，而且一次查询最多只回 1000 行（见 lib/cloudPaging）：表超过 1000 行以后
// 新改的行拉不到（iPad 一直看不到 Mac 勾的小项），整表拉也慢（手机 / iPad 打开要等几秒才变成最新）。现在：
// - 全量：三张表分页读完。本机第一次拉（还没有拉取记号）和之后每隔 6 小时做一次，兜底一切漏网的行。
// - 增量：只拉 updated_at 在"上次拉到的最新时间 − 10 分钟"之后的行。云端 update 触发器把 updated_at 写成
//   服务器时间，改过的行一定排在后面；往前多拉 10 分钟，盖住提交先后、设备时钟差和上传途中的半截状态。
//   小项会被物理删除（删掉的行没有 updated_at 可查），所以一个任务只要任务行或任何一个小项变了，
//   就把它的小项整份重拉，拼成完整的 checklistItems 再按 LWW 合并——和全量拉的结果一样。

/** 增量拉取往前多拉的时间 */
const PULL_OVERLAP_MS = 10 * 60 * 1000;
/** 隔多久做一次全量兜底 */
export const FULL_PULL_INTERVAL_MS = 6 * 60 * 60 * 1000;

interface PullCursor { since: string; fullAt: number }
const pullCursorKey = (familyId: string) => `cloud_pull_cursor_v1:${familyId}`;

function readPullCursor(familyId: string): PullCursor | null {
  try {
    const raw = globalThis.localStorage?.getItem(pullCursorKey(familyId));
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<PullCursor>;
    return typeof value.since === "string" && Number.isFinite(Date.parse(value.since)) && typeof value.fullAt === "number" ? { since: value.since, fullAt: value.fullAt } : null;
  } catch { return null; }
}

function writePullCursor(familyId: string, cursor: PullCursor): void {
  try { globalThis.localStorage?.setItem(pullCursorKey(familyId), JSON.stringify(cursor)); } catch { /* 存不下就下次全量拉，不影响正确性 */ }
}

/** 这批行里最新的 updated_at，但不超过本机此刻（别的设备时钟快、插入时带了未来时间，也不让记号跑到未来） */
export function latestUpdatedAt(rows: { updated_at?: unknown }[], previous: string | null, now: number): string | null {
  let max = previous ? Date.parse(previous) : -Infinity;
  for (const row of rows) {
    const time = typeof row.updated_at === "string" ? Date.parse(row.updated_at) : NaN;
    if (Number.isFinite(time) && time > max) max = time;
  }
  return Number.isFinite(max) ? new Date(Math.min(max, now)).toISOString() : null;
}

type CloudRow = Record<string, any>;
type RowsResult = { data: CloudRow[]; error: { message: string } | null };

/** 任务行 + 小项行 → 带完整 checklistItems 的任务（小项按 sortOrder 排，同序按 id） */
function assembleTasks(taskRows: CloudRow[], checklistRows: CloudRow[]): Task[] {
  const tasks = taskRows.map(rowToTask);
  const byId = new Map<string, Task>();
  for (const task of tasks) { task.checklistItems = []; byId.set(task.id, task); }
  for (const row of checklistRows) byId.get(row.task_id)?.checklistItems!.push(rowToChecklistItem(row));
  for (const task of tasks) task.checklistItems!.sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
  return tasks;
}

function tableRows(familyId: string, table: string, columns = "*", since?: string): Promise<RowsResult> {
  return fetchAllPages<CloudRow>((from, to) => {
    let query = supabase!.from(table).select(columns, { count: "exact" }).eq("family_id", familyId);
    if (since) query = query.gte("updated_at", since);
    return query.order("id").range(from, to);
  });
}

/** 按一组 id 读行（column 可以是 id 或 task_id）；id 多时分段并行读 */
async function rowsByIds(familyId: string, table: string, column: string, ids: string[]): Promise<RowsResult> {
  const parts = await Promise.all(chunk(ids).map((part) => fetchAllPages<CloudRow>((from, to) =>
    supabase!.from(table).select("*", { count: "exact" }).eq("family_id", familyId).in(column, part).order("id").range(from, to))));
  const failed = parts.find((part) => part.error);
  return failed ? { data: [], error: failed.error } : { data: parts.flatMap((part) => part.data), error: null };
}

interface PulledRows {
  /** 拼好小项的任务；undefined = 这次没拉成，不合并 */
  tasks?: Task[];
  occurrences?: TaskOccurrenceStatus[];
  /** 用来推进拉取记号的原始行（只在三张表都拉成功时推进） */
  cursorRows: CloudRow[];
  ok: boolean;
}

async function pullAllRows(familyId: string): Promise<PulledRows> {
  const [tasks, checklist, occurrences] = await Promise.all([
    tableRows(familyId, "tasks"),
    tableRows(familyId, "task_checklist_items"),
    tableRows(familyId, "task_occurrence_statuses"),
  ]);
  if (tasks.error || checklist.error) console.warn("[cloudRepository] 读取云端任务失败，这次先用本地", (tasks.error ?? checklist.error)!.message);
  if (occurrences.error) console.warn("[cloudRepository] 读取云端单次状态失败，这次先用本地", occurrences.error.message);
  return {
    tasks: tasks.error || checklist.error ? undefined : assembleTasks(tasks.data, checklist.data),
    occurrences: occurrences.error ? undefined : occurrences.data.map(rowToOccurrence),
    cursorRows: [...tasks.data, ...checklist.data, ...occurrences.data],
    ok: !tasks.error && !checklist.error && !occurrences.error,
  };
}

async function pullChangedRows(familyId: string, since: string): Promise<PulledRows> {
  const after = new Date(Date.parse(since) - PULL_OVERLAP_MS).toISOString();
  const [tasks, touched, occurrences] = await Promise.all([
    tableRows(familyId, "tasks", "*", after),
    tableRows(familyId, "task_checklist_items", "id, task_id, updated_at", after),
    tableRows(familyId, "task_occurrence_statuses", "*", after),
  ]);
  if (occurrences.error) console.warn("[cloudRepository] 读取云端单次状态失败，这次先用本地", occurrences.error.message);
  let assembled: Task[] | undefined;
  if (tasks.error || touched.error) {
    console.warn("[cloudRepository] 读取云端任务失败，这次先用本地", (tasks.error ?? touched.error)!.message);
  } else {
    const changed = new Set(tasks.data.map((row) => row.id as string));
    const onlyItemsChanged = [...new Set(touched.data.map((row) => row.task_id as string))].filter((id) => !changed.has(id));
    const [moreTasks, checklist] = await Promise.all([
      rowsByIds(familyId, "tasks", "id", onlyItemsChanged),
      rowsByIds(familyId, "task_checklist_items", "task_id", [...changed, ...onlyItemsChanged]),
    ]);
    if (moreTasks.error || checklist.error) console.warn("[cloudRepository] 读取云端小项失败，这次先用本地", (moreTasks.error ?? checklist.error)!.message);
    else assembled = assembleTasks([...tasks.data, ...moreTasks.data], checklist.data);
  }
  return {
    tasks: assembled,
    occurrences: occurrences.error ? undefined : occurrences.data.map(rowToOccurrence),
    cursorRows: [...tasks.data, ...touched.data, ...occurrences.data],
    ok: !!assembled && !occurrences.error,
  };
}

/** 拉一次任务 / 小项 / 单日状态并按 LWW 写进本地；full 或本机还没拉过时整表拉，否则只拉变动 */
async function pullTaskData(familyId: string, full: boolean): Promise<void> {
  const cursor = readPullCursor(familyId);
  const isFull = full || !cursor;
  const startedAt = Date.now();
  const beingWritten = createPullGuard(); // 必须在发请求之前取，才能覆盖"拉取途中写完"的记录
  const pulled = isFull ? await pullAllRows(familyId) : await pullChangedRows(familyId, cursor!.since);
  // LWW：本地更新的记录不被云端旧值覆盖；正在上传的记录跳过
  if (pulled.tasks) await lwwMerge(db.tasks, pulled.tasks, beingWritten).catch((e) => console.warn("[cloudRepository] 缓存到本地失败", e));
  if (pulled.occurrences) await lwwMerge(db.taskOccurrenceStatuses, pulled.occurrences, beingWritten).catch(() => {});
  if (!pulled.ok) return; // 有一张表没拉成：记号不动，下次照旧从这里拉
  const since = latestUpdatedAt(pulled.cursorRows, isFull ? null : cursor!.since, startedAt) ?? cursor?.since;
  if (!since) return;
  // 写之前再读一次：全量和增量可能同时在跑，记号只往前走，"上次全量"取较新的
  const current = readPullCursor(familyId);
  writePullCursor(familyId, {
    since: current && Date.parse(current.since) > Date.parse(since) ? current.since : since,
    fullAt: Math.max(isFull ? startedAt : cursor!.fullAt, current?.fullAt ?? 0),
  });
}

/**
 * 记账记录同步（TASK_10，2026-11-30 起存在 app_settings 的 `ledger_entries_v1`，见 lib/ledgerRows.ts）。
 * 每次：读云端那份 → 和本地逐条合并 → 本地缺的 / 旧的写进本地 → 本地有而云端没有（或更新）的写回云端。
 * 每台设备都留着自己的全部记录，所以就算两台同时写、一方暂时被盖掉，下一次同步也会补回去。
 * 所有同步串成一条队列（记一笔、拉取都走这里），不会自己和自己抢。
 */
let ledgerSyncChain: Promise<unknown> = Promise.resolve();

async function runLedgerSync(): Promise<void> {
  const familyId = _familyId;
  if (!supabase || !familyId) return;
  const { data, error } = await supabase.from("app_settings").select("value").eq("family_id", familyId).eq("key", LEDGER_ENTRIES_KEY).maybeSingle();
  if (error) throw error;
  const remote = normalizeLedgerEntries(data?.value);
  const local = await db.ledgerEntries.toArray();
  const merged = mergeLedgerEntries(remote, local);
  // 写本地：在事务里再读一次，只写比本地当前更新的（同步途中又记了一笔不会被旧值盖掉）
  await db.transaction("rw", db.ledgerEntries, async () => {
    const current = new Map((await db.ledgerEntries.toArray()).map((entry) => [entry.id, entry]));
    const fresher = remote.filter((entry) => { const mine = current.get(entry.id); return !mine || (entry.updatedAt ?? "") > (mine.updatedAt ?? ""); });
    if (fresher.length > 0) await db.ledgerEntries.bulkPut(fresher);
  });
  const remoteById = new Map(remote.map((entry) => [entry.id, entry.updatedAt]));
  if (merged.every((entry) => remoteById.get(entry.id) === entry.updatedAt)) return;
  const { error: saveError } = await supabase.from("app_settings").upsert(
    { family_id: familyId, key: LEDGER_ENTRIES_KEY, value: ledgerEntriesValue(merged), updated_at: new Date().toISOString() },
    { onConflict: "family_id,key" },
  );
  if (saveError) throw saveError;
}

export function syncLedgerEntries(): Promise<void> {
  const run = ledgerSyncChain.then(runLedgerSync, runLedgerSync);
  ledgerSyncChain = run.catch(() => {});
  return run;
}

/** 假期是硬删除：拉成功就全量覆盖本地缓存，否则另一端删掉的假期会残留；拉失败不动本地 */
async function pullPlanPeriods(familyId: string): Promise<void> {
  const { data } = await supabase!.from("plan_periods").select("*").eq("family_id", familyId);
  if (!data) return;
  const periods: PlanPeriod[] = data.map((row) => ({
    id: row.id,
    name: row.name,
    type: row.type,
    startDate: row.start_date,
    endDate: row.end_date,
    isActive: row.is_active,
    note: row.note ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
  await db.planPeriods.clear().catch(() => {});
  if (periods.length > 0) await db.planPeriods.bulkPut(periods).catch(() => {});
}

/** 课程库（TASK_02）：拉成功就全量覆盖本地缓存，避免云端已删的课程残留在本地下拉里 */
async function pullCourses(familyId: string): Promise<void> {
  const { data } = await supabase!.from("courses").select("*").eq("family_id", familyId);
  if (!data) return;
  const courses: Course[] = data.map(rowToCourse);
  await db.courses.clear().catch(() => {});
  if (courses.length > 0) await db.courses.bulkPut(courses).catch(() => {});
}

// ─── cloudRepository object ──────────────────────────────────────────────────

let _familyId: string | null = null;

export const cloudRepository = {
  /** Must be called once after login with the resolved familyId */
  setFamilyId(id: string) {
    _familyId = id;
  },

  getFamilyId(): string | null {
    return _familyId;
  },

  // ── Read methods: delegate to taskRepository but using cloud-cached data
  // Because taskRepository reads from IndexedDB, and we keep IndexedDB in sync,
  // we can use taskRepository for all complex query logic after a fetch.

  async listAll() {
    if (_familyId && supabase) await pullTaskData(_familyId, false);
    return taskRepository.listAll();
  },

  async getTasksForDate(date: string, options?: { forCalendar?: boolean }) {
    // Use cached IndexedDB data — caller is responsible for refreshing
    return taskRepository.getTasksForDate(date, options);
  },

  async getOverdueTasks(date: string) {
    return taskRepository.getOverdueTasks(date);
  },

  async getWeekPlanDone(date: string) {
    return taskRepository.getWeekPlanDone(date);
  },

  async getCourseStatistics(startDate: string, endDate: string) {
    return taskRepository.getCourseStatistics(startDate, endDate);
  },

  // ── Refresh from cloud (call before rendering a page) ────────────────────

  /**
   * 拉云端最新数据到本地。默认只拉变动（快）；本机还没拉过、或传 full 时整表分页拉（见上方"全量 / 增量"）。
   * 任务和假期、课程库并行拉，记账同步也单独并行跑。
   */
  async refreshFromCloud(options: { full?: boolean } = {}): Promise<void> {
    if (!_familyId) return;
    // 记账同步一开始就单独跑、和任务拉取并行（2026-11-30：原来排在最后，前面任何一步出错或卡住，
    // 记账就被跳过——Mac 兑现的记录一直没自动传上去，手机也不自动更新）。出错单独提示，不挡其他数据
    const ledger = syncLedgerEntries().catch((e) => notifySyncError("记账云端同步失败", e));
    try { await cloudRepository.refreshTasksFromCloud(options); } finally { await ledger; }
  },

  /** 距上次整表拉取超过 6 小时（或本机还没拉过）：该做一次全量兜底了 */
  isFullPullDue(now = Date.now()): boolean {
    if (!_familyId) return false;
    const cursor = readPullCursor(_familyId);
    return !cursor || now - cursor.fullAt > FULL_PULL_INTERVAL_MS;
  },

  async refreshTasksFromCloud(options: { full?: boolean } = {}): Promise<void> {
    if (!_familyId || !supabase) return;
    const familyId = _familyId;
    await Promise.all([pullTaskData(familyId, !!options.full), pullPlanPeriods(familyId), pullCourses(familyId)]);
  },

  // ── Write methods ─────────────────────────────────────────────────────────

  async create(draft: TaskDraft): Promise<TaskWriteResult> {
    const { task } = await taskRepository.create(draft);
    let synced = true;
    if (_familyId) {
      await upsertTask(task, _familyId).catch((e) => {
        notifySyncError("任务云端同步失败", e);
        synced = false;
      });
    }
    return { task, synced };
  },

  async update(id: string, changes: Partial<TaskDraft>): Promise<TaskWriteResult> {
    const checklistChanged = Object.prototype.hasOwnProperty.call(changes, "checklistItems");
    const { task } = await taskRepository.update(id, changes);
    let synced = true;
    if (_familyId) {
      await upsertTask(task, _familyId).catch((e) => {
        notifySyncError("任务云端同步失败", e);
        synced = false;
      });
      if (checklistChanged && task.parentTaskId) {
        const parent = await db.tasks.get(task.parentTaskId);
        if (parent) {
          await upsertTask(parent, _familyId).catch((e) => {
            notifySyncError("父任务云端同步失败", e);
            synced = false;
          });
        }
      }
    }
    return { task, synced };
  },

  async restoreSnapshot(id: string, snapshot: Task): Promise<TaskWriteResult> {
    const { task } = await taskRepository.restoreSnapshot(id, snapshot);
    let synced = true;
    if (_familyId) {
      await upsertTask(task, _familyId).catch((e) => {
        notifySyncError("任务云端同步失败", e);
        synced = false;
      });
    }
    return { task, synced };
  },

  /** 重复任务改成每周几次：本地停掉原任务、另建新任务（见 taskRepository），再把两条都上传 */
  async convertToWeeklyTimes(id: string, draft: TaskDraft, today?: string): Promise<TaskWriteResult & { ended?: Task }> {
    const result = await taskRepository.convertToWeeklyTimes(id, draft, today);
    let synced = true;
    if (_familyId) {
      for (const task of [result.ended, result.task]) {
        if (!task) continue;
        await upsertTask(task, _familyId).catch((e) => { notifySyncError("任务云端同步失败", e); synced = false; });
      }
    }
    return { ...result, synced };
  },

  /** 每周几次改成别的类型：本地停掉原任务、另建新任务（见 taskRepository），再把两条都上传 */
  async convertFromWeeklyTimes(id: string, draft: TaskDraft, today?: string): Promise<TaskWriteResult & { ended?: Task }> {
    const result = await taskRepository.convertFromWeeklyTimes(id, draft, today);
    let synced = true;
    if (_familyId) {
      for (const task of [result.ended, result.task]) {
        if (!task) continue;
        await upsertTask(task, _familyId).catch((e) => { notifySyncError("任务云端同步失败", e); synced = false; });
      }
    }
    return { ...result, synced };
  },

  async endRecurring(id: string, today?: string): Promise<TaskWriteResult> {
    const { task } = await taskRepository.endRecurring(id, today);
    let synced = true;
    if (_familyId) {
      await upsertTask(task, _familyId).catch((e) => {
        notifySyncError("任务云端同步失败", e);
        synced = false;
      });
    }
    return { task, synced };
  },

  async extendRecurring(id: string, newEndDate: string | undefined, today?: string): Promise<TaskWriteResult> {
    const { task } = await taskRepository.extendRecurring(id, newEndDate, today);
    let synced = true;
    if (_familyId) {
      await upsertTask(task, _familyId).catch((e) => {
        notifySyncError("任务云端同步失败", e);
        synced = false;
      });
    }
    return { task, synced };
  },

  async remove(id: string) {
    await taskRepository.remove(id);
    if (_familyId) {
      // Fetch the soft-deleted task and its cascaded children, upsert both to cloud with deleted_at
      const task = await db.tasks.get(id);
      if (task) {
        await upsertTask(task, _familyId).catch((e) =>
          notifySyncError("任务云端同步失败", e)
        );
      }
      const children = await db.tasks.where("parentTaskId").equals(id).toArray();
      for (const child of children) {
        await upsertTask(child, _familyId).catch((e) =>
          notifySyncError("任务云端同步失败", e)
        );
      }
    }
  },

  async batchRemove(ids: string[]) {
    const count = await taskRepository.batchRemove(ids);
    if (_familyId) {
      const tasks = await db.tasks.bulkGet(ids);
      for (const task of tasks) {
        if (task) {
          await upsertTask(task, _familyId).catch((e) =>
            notifySyncError("任务云端同步失败", e)
          );
        }
      }
      const children = await db.tasks.where("parentTaskId").anyOf(ids).toArray();
      for (const child of children) {
        await upsertTask(child, _familyId).catch((e) =>
          notifySyncError("任务云端同步失败", e)
        );
      }
    }
    return count;
  },

  async reorderTasks(ids: string[]): Promise<Task[]> {
    const tasks = await taskRepository.reorderTasks(ids);
    if (_familyId) {
      for (const task of tasks) {
        await upsertTask(task, _familyId).catch((e) =>
          notifySyncError("排序云端同步失败", e)
        );
      }
    }
    return tasks;
  },

  async restore(id: string) {
    await taskRepository.restore(id);
    if (_familyId) {
      const task = await db.tasks.get(id);
      if (task) {
        await upsertTask(task, _familyId).catch((e) =>
          notifySyncError("任务云端同步失败", e)
        );
      }
    }
  },

  async copyToDate(id: string, date: string) {
    const copy = await taskRepository.copyToDate(id, date);
    if (_familyId) {
      await upsertTask(copy, _familyId).catch((e) =>
        notifySyncError("任务云端同步失败", e)
      );
    }
    return copy;
  },

  /**
   * onLocalWrite：本地写入落库后立刻调用（界面据此刷新），云端上传在这之后才开始；
   * 返回的 Promise 仍等上传结束，synced 表示是否已确认同步到云端。
   */
  async setDisplayStatus(task: TaskDisplay, status: TaskStatus, asOfDate?: string, onLocalWrite?: () => void): Promise<SyncResult> {
    const before = await db.tasks.get(task.id);
    const { parentId } = await taskRepository.setDisplayStatus(task, status, asOfDate);
    onLocalWrite?.();
    if (!_familyId) return { parentId, synced: true };
    const familyId = _familyId;
    const changed = changedItems(before, await db.tasks.get(task.id));
    const synced = await enqueueCompletionSync(task.id, completionGuardKeys(task.id, task.occurrenceDate, parentId), () =>
      pushStatusChange(familyId, task.id, task.occurrenceDate, parentId, changed));
    return { parentId, synced };
  },

  /** 每周几次记一次/撤销一次：先写本机（onLocalWrite 后界面刷新），再排进该任务的上传队列；返回是否已同步到云端 */
  async logWeeklyTime(taskId: string, date: string, delta: number, onLocalWrite?: () => void): Promise<boolean> {
    const after = await taskRepository.writeWeeklyLog(taskId, date, delta);
    onLocalWrite?.();
    if (!_familyId || !after) return true;
    const familyId = _familyId;
    return enqueueCompletionSync(taskId, [taskId], async () => {
      const latest = await db.tasks.get(taskId);
      if (!latest) return true;
      return withRetry(() => upsertTask(latest, familyId)).then(() => true, (e) => { notifySyncError("每周记录云端同步失败", e); return false; });
    });
  },

  async getWeeklyTimes(date: string) {
    return taskRepository.getWeeklyTimes(date);
  },

  /** 写某一天的记录：先写本机（onLocalWrite 后界面刷新），再排进该任务的上传队列；返回是否已同步到云端 */
  async setDayNote(taskId: string, date: string, text: string, onLocalWrite?: () => void): Promise<boolean> {
    const before = await db.tasks.get(taskId);
    const after = await taskRepository.writeDayNote(taskId, date, text);
    onLocalWrite?.();
    if (!_familyId || !after || (before?.dayNotes?.[date] ?? "") === (after.dayNotes?.[date] ?? "")) return true;
    const familyId = _familyId;
    return enqueueCompletionSync(taskId, [taskId], async () => {
      const latest = await db.tasks.get(taskId);
      if (!latest) return true;
      return withRetry(() => upsertTask(latest, familyId)).then(() => true, (e) => { notifySyncError("记录云端同步失败", e); return false; });
    });
  },

  async saveActualMinutes(taskId: string, itemId: string | null, additionalMinutes: number): Promise<void> {
    await taskRepository.saveActualMinutes(taskId, itemId, additionalMinutes);
    if (_familyId) {
      const updated = await db.tasks.get(taskId);
      if (updated) {
        await upsertTask(updated, _familyId).catch((e) =>
          notifySyncError("计时数据同步失败", e)
        );
      }
    }
  },

  /** onLocalWrite 含义同 setDisplayStatus */
  async toggleChecklistItem(taskId: string, itemId: string, occurrenceDate?: string, opts?: { asOfDate?: string; done?: boolean }, onLocalWrite?: () => void): Promise<SyncResult> {
    const { parentId } = await taskRepository.toggleChecklistItem(taskId, itemId, occurrenceDate, opts);
    onLocalWrite?.();
    if (!_familyId) return { parentId, synced: true };
    const familyId = _familyId;
    markItemPending(taskId, itemId, 1);
    const synced = await enqueueCompletionSync(taskId, completionGuardKeys(taskId, occurrenceDate, parentId), () =>
      pushChecklistToggle(familyId, taskId, itemId, occurrenceDate, parentId)).finally(() => markItemPending(taskId, itemId, -1));
    return { parentId, synced };
  },

  /** 手动重试：不触发本地状态变化，重新原样读取本地当前数据推一遍云端 */
  async resyncTask(taskId: string, occurrenceDate?: string): Promise<boolean> {
    if (!_familyId) return true;
    const familyId = _familyId;
    return enqueueCompletionSync(taskId, completionGuardKeys(taskId, occurrenceDate), () =>
      pushWholeTask(familyId, taskId, occurrenceDate));
  },

  async setOccurrence(
    taskId: string,
    occurrenceDate: string,
    status: OccurrenceStatus,
    overrideDate?: string,
    overrideNote?: string
  ): Promise<SyncResult> {
    await taskRepository.setOccurrence(taskId, occurrenceDate, status, overrideDate, overrideNote);
    let synced = true;
    if (_familyId) {
      const id = `${taskId}:${occurrenceDate}`;
      const occ = await db.taskOccurrenceStatuses.get(id);
      if (occ) {
        await withRetry(() => upsertOccurrence(occ, _familyId!)).catch((e) => {
          notifySyncError("任务云端同步失败", e);
          synced = false;
        });
      }
    }
    return { synced };
  },

  async changeSeriesTimeFrom(taskId: string, occurrenceDate: string, change: { date: string; startTime?: string; endTime?: string }) {
    const familyId = _familyId;
    const result = await taskRepository.changeSeriesTimeFrom(taskId, occurrenceDate, change);
    if (!familyId || !supabase) return result;
    const client = supabase;
    const synced = await enqueueCompletionSync(taskId, completionGuardKeys(taskId, occurrenceDate), async () => {
      try {
        const task = await db.tasks.get(taskId);
        if (!task) throw new Error("找不到要调时的任务");
        // 已有课程只写时间和分段记录，不上传小项或覆盖完成状态。
        await withRetry(async () => {
          // metadata 也存单日笔记等。只替换时间段，读写之间被其他设备改过就重新合并。
          const { data: rows, error: readError } = await client.from("tasks").select("metadata,updated_at")
            .eq("id", taskId).eq("family_id", familyId).limit(1);
          if (readError) throw readError;
          const current = rows?.[0];
          if (!current) return upsertTask(task, familyId);
          const metadata = { ...current.metadata };
          if (task.timeHistory?.length) metadata.timeHistory = task.timeHistory;
          else delete metadata.timeHistory;
          const { data, error } = await client.from("tasks")
            .update({ start_time: task.startTime ?? null, end_time: task.endTime ?? null, metadata })
            .eq("id", taskId).eq("family_id", familyId).eq("updated_at", current.updated_at).select("id");
          if (error) throw error;
          if (!data?.length) throw new Error("课程已在其他设备更新，请重试");
        });
        if (result.occurrenceChanged) {
          const row = await db.taskOccurrenceStatuses.get(`${taskId}:${occurrenceDate}`);
          if (row) await withRetry(() => upsertOccurrence(row, familyId, "full"));
        }
        return true;
      } catch (error) {
        notifySyncError("上课时间同步失败", error);
        return false;
      }
    });
    return { ...result, synced };
  },

  /**
   * 只改这一次 / 恢复原时间 / 撤回单日记录（TASK_11）：先写本地，再整行上传（清掉的改期字段写 null）。
   * 和勾选排同一条队（同一任务串行），上传期间的拉取不覆盖这一行。
   */
  async rescheduleOccurrence(taskId: string, occurrenceDate: string, change: { date: string; startTime?: string; endTime?: string; note?: string }): Promise<SyncResult> {
    await taskRepository.rescheduleOccurrence(taskId, occurrenceDate, change);
    return { synced: await pushOccurrenceFull(taskId, occurrenceDate) };
  },

  async restoreOccurrence(taskId: string, occurrenceDate: string): Promise<SyncResult> {
    await taskRepository.restoreOccurrence(taskId, occurrenceDate);
    return { synced: await pushOccurrenceFull(taskId, occurrenceDate) };
  },

  async restoreOccurrenceSnapshot(taskId: string, occurrenceDate: string, before?: TaskOccurrenceStatus): Promise<SyncResult> {
    await taskRepository.restoreOccurrenceSnapshot(taskId, occurrenceDate, before);
    return { synced: await pushOccurrenceFull(taskId, occurrenceDate) };
  },

  // ── Plan periods ──────────────────────────────────────────────────────────

  async listPlanPeriods() {
    return taskRepository.listPlanPeriods();
  },

  async createPlanPeriod(input: Omit<PlanPeriod, "id" | "createdAt" | "updatedAt">) {
    const period = await taskRepository.createPlanPeriod(input);
    if (_familyId && supabase) {
      const row = stripUndefined({
        id: period.id,
        family_id: _familyId,
        name: period.name,
        type: period.type ?? "holiday",
        start_date: toDateOrNull(period.startDate),
        end_date: toDateOrNull(period.endDate),
        is_active: period.isActive ?? true,
        note: period.note ?? null,
        created_at: toTimestampOrNull(period.createdAt) ?? new Date().toISOString(),
        updated_at: toTimestampOrNull(period.updatedAt) ?? new Date().toISOString(),
      });
      await supabase.from("plan_periods").upsert(row, { onConflict: "id" }).then(({ error }) => {
        if (error) notifySyncError("假期设置云端同步失败", error);
      });
    }
    return period;
  },

  async updatePlanPeriod(id: string, changes: Partial<Omit<PlanPeriod, "id" | "createdAt" | "updatedAt">>) {
    await taskRepository.updatePlanPeriod(id, changes);
    if (_familyId && supabase) {
      const period = await db.planPeriods.get(id);
      if (period) {
        const row = stripUndefined({
          id: period.id,
          family_id: _familyId,
          name: period.name,
          type: period.type ?? "holiday",
          start_date: toDateOrNull(period.startDate),
          end_date: toDateOrNull(period.endDate),
          is_active: period.isActive ?? true,
          note: period.note ?? null,
          created_at: toTimestampOrNull(period.createdAt) ?? new Date().toISOString(),
          updated_at: toTimestampOrNull(period.updatedAt) ?? new Date().toISOString(),
        });
        await supabase.from("plan_periods").upsert(row, { onConflict: "id" }).then(({ error }) => {
          if (error) notifySyncError("假期设置云端同步失败", error);
        });
      }
    }
  },

  async removePlanPeriod(id: string) {
    const affected = await taskRepository.removePlanPeriod(id);
    if (_familyId && supabase) {
      await supabase.from("plan_periods").delete().eq("id", id).then(({ error }) => {
        if (error) notifySyncError("假期设置云端同步失败", error);
      });
      // 被解绑的任务也要上传，否则下次拉取会把它们改回指向已删除的假期
      await uploadTasksById(affected, _familyId);
    }
    return affected;
  },

  // ── 课程库（TASK_02） ───────────────────────────────────────────────────────

  async listCourses() {
    return taskRepository.listCourses();
  },

  async createCourse(input: Omit<Course, "id" | "createdAt" | "updatedAt">) {
    const course = await taskRepository.createCourse(input);
    if (_familyId && supabase) {
      await supabase.from("courses").upsert(courseToRow(course, _familyId), { onConflict: "id" }).then(({ error }) => {
        if (error) notifySyncError("课程云端同步失败", error);
      });
    }
    return course;
  },

  async updateCourse(id: string, changes: Partial<Omit<Course, "id" | "createdAt" | "updatedAt">>) {
    await taskRepository.updateCourse(id, changes);
    if (_familyId && supabase) {
      const course = await db.courses.get(id);
      if (course) {
        await supabase.from("courses").upsert(courseToRow(course, _familyId), { onConflict: "id" }).then(({ error }) => {
          if (error) notifySyncError("课程云端同步失败", error);
        });
      }
    }
  },

  async removeCourse(id: string) {
    const affected = await taskRepository.removeCourse(id);
    if (_familyId && supabase) {
      await supabase.from("courses").delete().eq("id", id).then(({ error }) => {
        if (error) notifySyncError("课程云端同步失败", error);
      });
      await uploadTasksById(affected, _familyId);
    }
    return affected;
  },

  // ── Reading logs (delegate to local only for now) ─────────────────────────

  // ── Backup (delegate to local for now) ───────────────────────────────────

  async exportBackup(): Promise<BackupData> {
    return taskRepository.exportBackup();
  },

  /**
   * 云端模式导入备份：先写本地（已清洗、updatedAt 记为现在），再把本地整体上传云端。
   * 以前只写本地，下次拉取就被云端旧数据按 LWW 覆盖回去，等于没导入。
   * 不删除云端已有、备份里没有的记录（它们下次拉取会回到本地）——导入只覆盖备份里有的。
   */
  async importBackup(input: unknown) {
    const result = await taskRepository.importBackup(input);
    if (_familyId) {
      try {
        await uploadLocalDataToCloud(_familyId);
      } catch (e) {
        notifySyncError("备份已导入本地，上传云端失败", e);
        throw new Error("备份已导入本机，但上传云端失败。请检查网络后在“云同步与账号”里点“上传本地数据到云端”，否则其他设备看不到，下次同步也可能被云端覆盖。");
      }
    }
    return result;
  },

  async findTimeConflicts(draft: TaskDraft, excludeId?: string) {
    return taskRepository.findTimeConflicts(draft, excludeId);
  },

  /**
   * 操作记录跨设备可见（2026-08-12）：本地日志 + 云端日志按 id 去重合并，按时间倒序取前 limit 条。
   * 云端拉取失败时静默降级为纯本地结果，不影响页面正常显示。
   */
  async listActivityLogs(limit = 100): Promise<ActivityLog[]> {
    const local = await taskRepository.listActivityLogs(limit);
    if (!_familyId || !supabase) return local;
    try {
      const { data, error } = await supabase
        .from("activity_logs")
        .select("*")
        .eq("family_id", _familyId)
        .order("created_at", { ascending: false })
        .limit(limit);
      if (error) throw error;
      const merged = new Map<string, ActivityLog>();
      for (const row of data ?? []) {
        const log = rowToActivityLog(row);
        // 与本地同一份过滤口径：阅读计划相关记录不展示
        const before = log.beforeSnapshot as { mainCategory?: string } | undefined;
        const after = log.afterSnapshot as { mainCategory?: string } | undefined;
        if (log.entityType === "readingLog" || ["recordReading", "undoReading"].includes(log.actionType)) continue;
        if (before?.mainCategory === "readingPlan" || after?.mainCategory === "readingPlan") continue;
        merged.set(log.id, log);
      }
      for (const log of local) merged.set(log.id, log);
      return [...merged.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
    } catch (e) {
      console.warn("[cloudRepository] 拉取云端操作记录失败，降级为本地记录", e);
      return local;
    }
  },
};

// 每条新写入的操作日志自动上传云端（不阻塞、不弹错误提示——这是审计辅助信息，不是关键数据，
// 上传失败只打印控制台警告，不打扰用户）。
setActivityLogHook((log) => {
  if (!_familyId) return;
  void uploadActivityLog(log, _familyId).catch((e) => console.warn("[cloudRepository] 操作记录上传失败", e));
});
