import { supabase } from "./supabase";
import { db } from "../data/db";
import type { Task, TaskOccurrenceStatus, PlanPeriod } from "../types/task";
import { rowToChecklistItem, rowToTask } from "./cloudRead";
import { LEDGER_ENTRIES_KEY, normalizeLedgerEntries } from "./ledgerRows";

export interface DownloadResult {
  tasks: number;
  checklistItems: number;
  occurrenceStatuses: number;
  planPeriods: number;
  ledgerEntries: number;
}

export async function downloadCloudDataToLocal(familyId: string): Promise<DownloadResult> {
  if (!supabase) throw new Error("Supabase 未配置");

  // 1. 读取云端数据
  const [
    { data: tasksData, error: tasksError },
    { data: checklistData, error: checklistError },
    { data: occurrencesData, error: occurrencesError },
    { data: periodsData, error: periodsError },
    { data: ledgerData, error: ledgerError },
  ] = await Promise.all([
    supabase.from("tasks").select("*").eq("family_id", familyId),
    supabase.from("task_checklist_items").select("*").eq("family_id", familyId).order('sort_order', { ascending: true }),
    supabase.from("task_occurrence_statuses").select("*").eq("family_id", familyId),
    supabase.from("plan_periods").select("*").eq("family_id", familyId),
    supabase.from("app_settings").select("value").eq("family_id", familyId).eq("key", LEDGER_ENTRIES_KEY).maybeSingle(),
  ]);

  if (tasksError) throw new Error(`读取云端任务失败: ${tasksError.message}`);
  if (checklistError) throw new Error(`读取云端清单失败: ${checklistError.message}`);
  if (occurrencesError) throw new Error(`读取云端单次状态失败: ${occurrencesError.message}`);
  if (periodsError) throw new Error(`读取云端假期阶段失败: ${periodsError.message}`);
  // 记账（TASK_10，2026-11-30 起存 app_settings）读取失败不挡其他数据的下载
  if (ledgerError) console.warn("[cloudDownload] 读取云端记账记录失败", ledgerError.message);
  const ledgerEntries = normalizeLedgerEntries(ledgerData?.value);

  // 2. 映射 tasks 和 checklistItems
  const tasks = (tasksData || []).map(rowToTask);
  const taskMap = new Map<string, Task>();
  tasks.forEach(t => {
    // 覆盖本地时，如果本来没有就不赋值为 undefined，先设置空数组，后续统一处理
    t.checklistItems = [];
    taskMap.set(t.id, t);
  });

  const checklistItems = checklistData || [];
  checklistItems.forEach(row => {
    const task = taskMap.get(row.task_id);
    if (task) task.checklistItems!.push(rowToChecklistItem(row));
  });

  // 对于空 checklistItems，可以保留空数组，前端会适配

  // 3. 映射 occurrenceStatuses
  const occurrenceStatuses: TaskOccurrenceStatus[] = (occurrencesData || []).map(row => ({
    id: row.id,
    taskId: row.task_id,
    occurrenceDate: row.occurrence_date,
    status: row.status,
    overrideDate: row.override_date ?? undefined,
    overrideTitle: row.override_title ?? undefined,
    overrideNote: row.override_note ?? undefined,
    completedAt: row.completed_at ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));

  // 4. 映射 planPeriods
  const planPeriods: PlanPeriod[] = (periodsData || []).map(row => ({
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

  // 5. 强制覆盖写入 IndexedDB：云端有的记录一律以云端为准（不比较 updatedAt），
  //    本机还没同步上去的修改会被云端旧值覆盖——界面上点按钮前必须先确认（CloudLoginPanel.handleDownload）。
  //    日常同步走 cloudRepository.refreshFromCloud（按 LWW 合并），不走这里。
  await db.transaction("rw", [db.tasks, db.taskOccurrenceStatuses, db.planPeriods, db.ledgerEntries], async () => {
    if (tasks.length > 0) {
      await db.tasks.bulkPut(tasks);
    }
    if (occurrenceStatuses.length > 0) {
      await db.taskOccurrenceStatuses.bulkPut(occurrenceStatuses);
    }
    if (planPeriods.length > 0) {
      await db.planPeriods.bulkPut(planPeriods);
    }
    if (ledgerEntries.length > 0) {
      await db.ledgerEntries.bulkPut(ledgerEntries);
    }
  });

  return {
    tasks: tasks.length,
    checklistItems: checklistItems.length,
    occurrenceStatuses: occurrenceStatuses.length,
    planPeriods: planPeriods.length,
    ledgerEntries: ledgerEntries.length,
  };
}
