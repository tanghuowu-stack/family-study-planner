import type { TaskOccurrenceStatus } from "../types/task";

/**
 * 单日记录（task_occurrence_statuses）的云端行格式：读写各一份，日常同步、维护面板上传 / 下载共用
 * （ARCHITECTURE_RULES §3.1：一份映射，几处共用；加字段时改这里 + cloudFieldParity 测试加一行）。
 *
 * 写入有两种：
 * - "full"：整行写（改期 / 恢复原时间 / 跳过 / 维护面板上传）。清掉的改期字段写 null，云端跟着清。
 * - "completion"：勾完成 / 取消完成。本地没有改期字段时不写这几列，免得另一台设备刚挪的时间被这次勾选清掉
 *   （TASK_11：Mac 刚改了时间、iPad 还没拉到就勾了完成，两样都要保住）。upsert 时没写的列云端保持原值。
 */
export type OccurrenceWriteMode = "full" | "completion";

const OVERRIDE_COLUMNS = ["override_date", "override_title", "override_note", "override_start_time", "override_end_time"] as const;

const dateOrNull = (value?: string) => (value && value.trim() ? value.trim().slice(0, 10) : null);
const textOrNull = (value?: string) => (value && value.trim() ? value : null);

export function occurrenceToRow(occ: TaskOccurrenceStatus, familyId: string, mode: OccurrenceWriteMode = "full"): Record<string, unknown> {
  const now = new Date().toISOString();
  const row: Record<string, unknown> = {
    id: occ.id,
    family_id: familyId,
    task_id: occ.taskId,
    occurrence_date: dateOrNull(occ.occurrenceDate),
    status: occ.status,
    override_date: dateOrNull(occ.overrideDate),
    override_title: textOrNull(occ.overrideTitle),
    override_note: textOrNull(occ.overrideNote),
    override_start_time: textOrNull(occ.overrideStartTime),
    override_end_time: textOrNull(occ.overrideEndTime),
    completed_at: textOrNull(occ.completedAt),
    created_at: textOrNull(occ.createdAt) ?? now,
    updated_at: textOrNull(occ.updatedAt) ?? now,
  };
  if (mode === "completion" && OVERRIDE_COLUMNS.every((column) => row[column] === null)) {
    for (const column of OVERRIDE_COLUMNS) delete row[column];
  }
  return row;
}

export function rowToOccurrence(row: any): TaskOccurrenceStatus {
  return {
    id: row.id,
    taskId: row.task_id,
    occurrenceDate: row.occurrence_date,
    status: row.status,
    overrideDate: row.override_date ?? undefined,
    overrideTitle: row.override_title ?? undefined,
    overrideNote: row.override_note ?? undefined,
    overrideStartTime: row.override_start_time ?? undefined,
    overrideEndTime: row.override_end_time ?? undefined,
    completedAt: row.completed_at ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
