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
import { LEDGER_ENTRIES_KEY, ledgerEntriesValue, mergeLedgerEntries, normalizeLedgerEntries } from "../lib/ledgerRows";
import type {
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

/** 勾选类写入的云端阶段：任务本体（含小项）→ 单日状态 → 联动的父任务。返回是否全部同步成功 */
async function pushCompletionToCloud(familyId: string, taskId: string, occurrenceDate?: string, parentId?: string): Promise<boolean> {
  let synced = true;
  const updated = await db.tasks.get(taskId);
  if (updated) {
    await withRetry(() => upsertTask(updated, familyId)).catch((e) => {
      notifySyncError("任务云端同步失败", e);
      synced = false;
    });
  }
  if (occurrenceDate) {
    const occ = await db.taskOccurrenceStatuses.get(`${taskId}:${occurrenceDate}`);
    if (occ) {
      await withRetry(() => upsertOccurrence(occ, familyId)).catch((e) => {
        notifySyncError("单日状态云端同步失败", e);
        synced = false;
      });
    }
  }
  if (parentId) {
    const parent = await db.tasks.get(parentId);
    if (parent) {
      await withRetry(() => upsertTask(parent, familyId)).catch((e) =>
        notifySyncError("父任务云端同步失败", e)
      );
    }
  }
  return synced;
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

/** Load all tasks from Supabase and cache to IndexedDB */
async function fetchAndCacheTasks(familyId: string): Promise<Task[]> {
  if (!supabase) return db.tasks.toArray();

  const beingWritten = createPullGuard(); // 必须在发请求之前取，才能覆盖"拉取途中写完"的记录
  const [{ data: tasksData, error: tasksError }, { data: checklistData }] = await Promise.all([
    supabase.from("tasks").select("*").eq("family_id", familyId),
    supabase.from("task_checklist_items").select("*").eq("family_id", familyId).order("sort_order"),
  ]);

  if (tasksError) {
    console.warn("[cloudRepository] 读取云端任务失败，降级到本地", tasksError.message);
    return db.tasks.toArray();
  }

  const tasks = (tasksData || []).map(rowToTask);
  const taskMap = new Map<string, Task>();
  tasks.forEach((t) => {
    t.checklistItems = [];
    taskMap.set(t.id, t);
  });

  (checklistData || []).forEach((row) => {
    const task = taskMap.get(row.task_id);
    if (task) task.checklistItems!.push(rowToChecklistItem(row));
  });

  // cache to local IndexedDB（LWW：本地更新的记录不被云端旧值覆盖）
  await lwwMerge(db.tasks, tasks, beingWritten).catch((e) =>
    console.warn("[cloudRepository] 缓存到本地失败", e)
  );

  return tasks;
}

/** Load all occurrence statuses from Supabase */
async function fetchOccurrences(familyId: string): Promise<TaskOccurrenceStatus[]> {
  if (!supabase) return db.taskOccurrenceStatuses.toArray();
  const beingWritten = createPullGuard();
  const { data, error } = await supabase
    .from("task_occurrence_statuses")
    .select("*")
    .eq("family_id", familyId);
  if (error) {
    console.warn("[cloudRepository] 读取云端单次状态失败，降级到本地", error.message);
    return db.taskOccurrenceStatuses.toArray();
  }
  const statuses: TaskOccurrenceStatus[] = (data || []).map(rowToOccurrence);
  // LWW：本地更新的单日状态不被云端旧值覆盖
  await lwwMerge(db.taskOccurrenceStatuses, statuses, beingWritten).catch(() => {});
  return statuses;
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
    if (_familyId) await fetchAndCacheTasks(_familyId);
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

  async refreshFromCloud(): Promise<void> {
    if (!_familyId) return;
    // 记账同步一开始就单独跑、和任务拉取并行（2026-11-30：原来排在最后，前面任何一步出错或卡住，
    // 记账就被跳过——Mac 兑现的记录一直没自动传上去，手机也不自动更新）。出错单独提示，不挡其他数据
    const ledger = syncLedgerEntries().catch((e) => notifySyncError("记账云端同步失败", e));
    try { await cloudRepository.refreshTasksFromCloud(); } finally { await ledger; }
  },

  async refreshTasksFromCloud(): Promise<void> {
    if (!_familyId) return;
    // fetchAndCacheTasks / fetchOccurrences 内部已按 LWW 写入本地缓存，此处不再重复 bulkPut
    // （否则会用云端旧值无条件覆盖，绕过 LWW 保护）
    await Promise.all([
      fetchAndCacheTasks(_familyId),
      fetchOccurrences(_familyId),
    ]);
    // also fetch planPeriods
    if (supabase) {
      const { data } = await supabase
        .from("plan_periods")
        .select("*")
        .eq("family_id", _familyId);
      if (data) {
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
        // 假期是硬删除：全量覆盖本地缓存，否则另一端删掉的假期会残留。
        // 仅在 fetch 成功（data 非 null）时清空，避免请求失败时误删本地缓存。
        await db.planPeriods.clear().catch(() => {});
        if (periods.length > 0) await db.planPeriods.bulkPut(periods).catch(() => {});
      }

      // 课程库（TASK_02）
      const { data: courseData } = await supabase
        .from("courses")
        .select("*")
        .eq("family_id", _familyId);
      if (courseData) {
        const courses: Course[] = courseData.map(rowToCourse);
        // 全量覆盖本地缓存：先清空避免云端已删的课程残留在本地下拉里
        await db.courses.clear().catch(() => {});
        if (courses.length > 0) await db.courses.bulkPut(courses).catch(() => {});
      }
    }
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
    const { parentId } = await taskRepository.setDisplayStatus(task, status, asOfDate);
    onLocalWrite?.();
    if (!_familyId) return { parentId, synced: true };
    const familyId = _familyId;
    const synced = await enqueueCompletionSync(task.id, completionGuardKeys(task.id, task.occurrenceDate, parentId), () =>
      pushCompletionToCloud(familyId, task.id, task.occurrenceDate, parentId));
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
    const synced = await enqueueCompletionSync(taskId, completionGuardKeys(taskId, occurrenceDate, parentId), () =>
      pushCompletionToCloud(familyId, taskId, occurrenceDate, parentId));
    return { parentId, synced };
  },

  /** 手动重试：不触发本地状态变化，重新原样读取本地当前数据推一遍云端 */
  async resyncTask(taskId: string, occurrenceDate?: string): Promise<boolean> {
    if (!_familyId) return true;
    const familyId = _familyId;
    return enqueueCompletionSync(taskId, completionGuardKeys(taskId, occurrenceDate), () =>
      pushCompletionToCloud(familyId, taskId, occurrenceDate));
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
