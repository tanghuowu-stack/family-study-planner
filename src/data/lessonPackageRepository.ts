/**
 * 预付课时包的存取（TASK_12）：课程、包、调整全部存 app_settings 的 `lesson_packages_v1`（不改数据库结构）。
 * 只有家长在 Mac 上写；iPad / 手机不显示、也不读写这个键。
 *
 * 两台设备合并（同记账 ledger_entries_v1 的做法）：每次读云端那份 → 和本机缓存按 id 逐条合并（同一条取较新的，
 * 删除是写 deletedAt）→ 存本机 → 合并结果和云端不一样就写回云端。每台设备都留着自己的全部记录，
 * 两台几乎同时写、一方暂时被对方整包盖掉，下次任何一台读或写时都会补回去。本机的读写排成一条队列。
 * 剩余节数不存，由完成记录算出（utils/lessonPackages.ts）。
 */
import { supabase } from "../lib/supabase";
import { isCloudMode } from "./repositoryProvider";
import { cloudRepository, notifySyncError } from "./cloudRepository";
import { mergeLessonPackageData, normalizeLessonPackageData, sameLessonPackageData, type LessonPackageData } from "../utils/lessonPackages";

export const LESSON_PACKAGES_KEY = "lesson_packages_v1";
const CACHE_KEY = `app_settings:${LESSON_PACKAGES_KEY}`;

function readCache(): LessonPackageData {
  try { return normalizeLessonPackageData(JSON.parse(localStorage.getItem(CACHE_KEY) ?? "null")); }
  catch { return normalizeLessonPackageData(null); }
}
const writeCache = (data: LessonPackageData) => localStorage.setItem(CACHE_KEY, JSON.stringify(data));

/** 本机缓存（不等网络），页面先显示用 */
export const peekLessonPackages = (): LessonPackageData => readCache();

class UploadError extends Error {}

/** 读云端、合并、存本机、需要时写回云端。本地模式只用本机缓存 */
async function syncOnce(): Promise<LessonPackageData> {
  if (!isCloudMode() || !supabase) return readCache();
  const familyId = cloudRepository.getFamilyId();
  const { data, error } = await supabase.from("app_settings").select("value").eq("family_id", familyId).eq("key", LESSON_PACKAGES_KEY).maybeSingle();
  if (error) throw error;
  const remote = normalizeLessonPackageData(data?.value);
  // 请求途中本机可能又写过，用现在的缓存合并
  const merged = mergeLessonPackageData(readCache(), remote);
  writeCache(merged);
  if (!sameLessonPackageData(merged, remote)) {
    const { error: saveError } = await supabase.from("app_settings").upsert(
      { family_id: familyId, key: LESSON_PACKAGES_KEY, value: merged, updated_at: new Date().toISOString() },
      { onConflict: "family_id,key" },
    );
    if (saveError) throw new UploadError(saveError.message);
  }
  return merged;
}

let chain: Promise<unknown> = Promise.resolve();
function enqueue<T>(job: () => Promise<T>): Promise<T> {
  const run = chain.then(job, job);
  chain = run.catch(() => {});
  return run;
}

/** 打开页面时和云端合并一次。读失败用本机缓存；把本机的补写回云端失败要提示（不静默） */
export function loadLessonPackages(): Promise<LessonPackageData> {
  return enqueue(async () => {
    try { return await syncOnce(); }
    catch (e) {
      console.error("[lessonPackages] load", e);
      if (e instanceof UploadError) notifySyncError("课时包云端同步失败", e);
      return readCache();
    }
  });
}

/**
 * 改一样东西（新建、修改、软删、撤回都走这里）：先和云端合并拿最新的，改完存本机，再合并上传。
 * 返回改后的数据和是否已同步到云端（失败已提示；数据在本机，下次读写会补传）。
 */
export function updateLessonPackages(update: (current: LessonPackageData) => LessonPackageData): Promise<{ data: LessonPackageData; synced: boolean }> {
  return enqueue(async () => {
    let base: LessonPackageData;
    try { base = await syncOnce(); } catch { base = readCache(); }
    writeCache(normalizeLessonPackageData(update(base)));
    try {
      return { data: await syncOnce(), synced: true };
    } catch (e) {
      console.error("[lessonPackages] save", e);
      notifySyncError("课时包云端同步失败", e);
      return { data: readCache(), synced: false };
    }
  });
}
