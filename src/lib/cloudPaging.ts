/**
 * cloudPaging.ts — 分页读全表（2026-12-12）。
 *
 * Supabase（PostgREST）一次查询最多只回 1000 行（项目的 Max rows 设置），超出的部分**不报错、直接截掉**。
 * 原来所有"读全表"都是一次 select，任务 / 小项 / 单日状态超过 1000 行以后，排在后面的行
 * （刚改过的行在表里往往排在最后）永远拉不到：Mac 勾的小项 iPad 一直看不到，维护面板的
 * "本地多出的单日记录"还会把拉不到的那部分当成多余的。所以凡是读整张表都要走这里一页一页读完。
 *
 * 用法：传一个"按 from/to 造一条新查询"的函数（每页都要新造，查询对象不能复用），
 * 查询里自己加 .order("id") 保证分页稳定，再 .range(from, to)。
 */

import { supabase } from "./supabase";

export const PAGE_SIZE = 1000;
/** 防死循环：最多读这么多页（20 万行，远超这个家用得到的量） */
const MAX_PAGES = 200;

type PageResult<T> = { data: T[] | null; error: { message: string } | null; count?: number | null };

/**
 * 一页一页读完。每页要 1000 行；某页回来的行数不够 1000（或读到 count 那么多）就是最后一页。
 * 服务器的上限若比 1000 还小，回来的行数会不够——所以只要第一页带了 count，就以 count 为准继续读，不会提前收手。
 * 出错时返回 error（已读到的不返回，调用方按"这次没拉到"处理），不吞错误。
 */
export async function fetchAllPages<T>(page: (from: number, to: number) => PromiseLike<PageResult<T>>, pageSize = PAGE_SIZE): Promise<{ data: T[]; error: { message: string } | null }> {
  const rows: T[] = [];
  let total: number | null = null;
  for (let index = 0; index < MAX_PAGES; index++) {
    const from = rows.length;
    const { data, error, count } = await page(from, from + pageSize - 1);
    if (error) return { data: [], error };
    if (typeof count === "number") total = count;
    const got = data ?? [];
    rows.push(...got);
    if (got.length === 0) break;
    if (total !== null ? rows.length >= total : got.length < pageSize) break;
  }
  return { data: rows, error: null };
}

/** 把一组 id 切成小段（.in() 的 id 拼在网址里，一次不能太多） */
export function chunk<T>(items: T[], size = 100): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** 读这个家某张表的全部行（按 id 分页读完） */
export function familyRows(table: string, familyId: string, columns = "*"): Promise<{ data: Record<string, any>[]; error: { message: string } | null }> {
  return fetchAllPages<Record<string, any>>((from, to) =>
    supabase!.from(table).select(columns, { count: "exact" }).eq("family_id", familyId).order("id").range(from, to));
}

/** 小项按 sortOrder 排（分页按 id 读，读回来不是按顺序的） */
export function sortChecklist<T extends { checklistItems?: { sortOrder?: number }[] }>(tasks: T[]): T[] {
  for (const task of tasks) task.checklistItems?.sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
  return tasks;
}
