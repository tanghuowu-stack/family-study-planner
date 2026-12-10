/**
 * 课时包存 app_settings `lesson_packages_v1`（TASK_12 §5）：读写都和云端逐条合并，被另一台整包盖掉的下次补回。
 * Supabase 全 mock，不碰真实云端。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  remote: null as unknown,
  fail: false,
  upserts: [] as Array<{ family_id: string; key: string; value: unknown }>,
  notify: vi.fn(),
}));

vi.mock("../repositoryProvider", () => ({ isCloudMode: () => true }));
vi.mock("../cloudRepository", () => ({ cloudRepository: { getFamilyId: () => "family-test" }, notifySyncError: mock.notify }));
vi.mock("../../lib/supabase", () => ({
  supabase: { from: () => ({
    select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => ({ data: mock.remote ? { value: structuredClone(mock.remote) } : null, error: null }) }) }) }),
    upsert: async (row: { family_id: string; key: string; value: unknown }) => {
      mock.upserts.push(structuredClone(row));
      if (mock.fail) return { error: new Error("offline") };
      mock.remote = structuredClone(row.value);
      return { error: null };
    },
  }) },
}));

import { loadLessonPackages, updateLessonPackages } from "../lessonPackageRepository";
import { addAdjustment, addCourse, emptyLessonPackageData, normalizeLessonPackageData } from "../../utils/lessonPackages";

const memory = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (key: string) => memory.get(key) ?? null,
  setItem: (key: string, value: string) => void memory.set(key, String(value)),
  removeItem: (key: string) => void memory.delete(key),
};

const NOW = "2026-12-10T08:00:00.000Z";
const course = (id: string) => addCourse(emptyLessonPackageData(), { name: id, seriesIds: ["t1"], perLesson: 1 }, { purchaseDate: "2026-12-01", lessons: 10, usedBefore: 0 }, { course: id, pkg: `${id}-p` }, NOW);

beforeEach(() => {
  memory.clear();
  mock.remote = null;
  mock.fail = false;
  mock.upserts = [];
  mock.notify.mockClear();
});

describe("课时包云端同步", () => {
  it("写入是一次家庭范围的 jsonb upsert，另一台设备读得到", async () => {
    await updateLessonPackages((current) => addAdjustment({ ...current, ...course("c1") }, "c1", { date: "2026-12-10", delta: -1, reason: "请假照扣" }, "a1", NOW));
    expect(mock.upserts).toHaveLength(1);
    expect(mock.upserts[0]).toMatchObject({ family_id: "family-test", key: "lesson_packages_v1" });
    memory.clear(); // 另一台设备没有本地缓存
    const loaded = await loadLessonPackages();
    expect(loaded.courses.map((item) => item.id)).toEqual(["c1"]);
    expect(loaded.adjustments.map((item) => item.reason)).toEqual(["请假照扣"]);
    expect(mock.upserts).toHaveLength(1); // 两边一样，读的时候不重复上传
  });

  it("被另一台整包盖掉的，下次读时合并后补写回云端", async () => {
    await updateLessonPackages(() => course("mine"));
    mock.remote = course("other"); // 另一台几乎同时写，把云端整包盖成只有它的
    const loaded = await loadLessonPackages();
    expect(loaded.courses.map((item) => item.id).sort()).toEqual(["mine", "other"]);
    expect(normalizeLessonPackageData(mock.remote).courses.map((item) => item.id).sort()).toEqual(["mine", "other"]);
  });

  it("上传失败要提示（不静默），数据留在本机，联网后补传", async () => {
    mock.fail = true;
    const result = await updateLessonPackages(() => course("c1"));
    expect(result.synced).toBe(false);
    expect(mock.notify).toHaveBeenCalledWith("课时包云端同步失败", expect.anything());
    expect(result.data.courses).toHaveLength(1);
    mock.fail = false;
    await loadLessonPackages();
    expect(normalizeLessonPackageData(mock.remote).courses.map((item) => item.id)).toEqual(["c1"]);
  });
});
