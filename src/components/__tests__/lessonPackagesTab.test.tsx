import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("../../data/lessonPackageRepository", () => ({
  peekLessonPackages: () => ({ version: 1, courses: [], packages: [], adjustments: [] }),
  loadLessonPackages: vi.fn(async () => ({ version: 1, courses: [], packages: [], adjustments: [] })),
  updateLessonPackages: vi.fn(),
}));

import { StatsPage } from "../../pages/StatsPage";

afterEach(() => vi.unstubAllGlobals());

/** TASK_12：课时包只在 Mac 上有；iPad / 手机（maxTouchPoints > 0）上统计页里没有这一块 */
describe("统计 › 课时只在 Mac 上显示", () => {
  it("iPad 上不显示（就算本机记住的标签是“课时”）", () => {
    vi.stubGlobal("navigator", { maxTouchPoints: 5 });
    const html = renderToStaticMarkup(<StatsPage refreshKey={0} tab="lessons" tabs={null} />);
    expect(html).not.toContain("lessons-tab");
  });
  it("Mac 上显示", () => {
    vi.stubGlobal("navigator", { maxTouchPoints: 0 });
    const html = renderToStaticMarkup(<StatsPage refreshKey={0} tab="lessons" tabs={null} />);
    expect(html).toContain("lessons-tab");
  });
});
