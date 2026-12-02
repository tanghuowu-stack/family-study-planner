-- ============================================================
-- 迁移：单日记录加“这一次改到几点” task_occurrence_statuses.override_start_time / override_end_time
-- 在已存在的 family-study-cloud 库上增量执行。
-- 执行方式：复制到 Supabase SQL Editor 全选运行一次。
--
-- 背景（2026-12-02，TASK_11）：
-- 重复任务（英语课、游泳……）偶尔某一次要改时间或挪到别的日子，其他日子不变。
-- 这一次改到哪天已经有列（override_date），改到几点没有地方存，加两列，
-- 格式同 tasks.start_time / end_time（text，"HH:mm"）。不另建任务、不新建表。
--
-- 前端映射（ARCHITECTURE_RULES §3.1 四个映射面）：
--   写：cloudRepository.occurrenceToRow（日常） / cloudUpload（维护面板上传）
--   读：cloudRead.rowToOccurrence（日常拉取、维护面板下载共用）
--   对照测试：cloudFieldParity.test.ts
--
-- 幂等：add column if not exists，现网重复执行无副作用；全新库上执行可正确建出。
-- 不改动任何现有数据——历史单日记录这两列为 null，前端按“没改时间”处理。
-- 末尾刷新接口的表结构缓存，并自查两列已建成。
-- ============================================================

alter table public.task_occurrence_statuses
  add column if not exists override_start_time text;

alter table public.task_occurrence_statuses
  add column if not exists override_end_time text;

notify pgrst, 'reload schema';

-- 自查：应返回两行（override_end_time、override_start_time，类型 text）
select column_name, data_type
from information_schema.columns
where table_schema = 'public'
  and table_name = 'task_occurrence_statuses'
  and column_name in ('override_start_time', 'override_end_time')
order by column_name;
