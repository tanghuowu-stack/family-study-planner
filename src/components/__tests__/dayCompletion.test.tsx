import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskDisplay, WeeklyQuota } from "../../types/task";
import { weeklyTimesProgress } from "../../utils/weeklyTimes";
import { TaskItem } from "../TaskItem";

const task: TaskDisplay = {
  id: "t", title: "英语作业", mainCategory: "school", subCategory: "english",
  timeType: "singleDate", status: "todo", rolloverMode: "keepOverdue",
  allowRollover: false, childVisible: true, createdAt: "", updatedAt: "",
};

function practice(title: string, unit: WeeklyQuota["unit"], date: string, count = 1, endDate?: string) {
  const item: TaskDisplay = {
    ...task, title, timeType: "weeklyTimes", endDate, weeklyLog: { [date]: count },
    weeklyQuota: { enabled: true, targetCount: 5, unit, isWeeklyRecurring: true, allowAutoDistribute: false, allowRollover: false },
  };
  return renderToStaticMarkup(<TaskItem task={item} viewDate={date}
    weekly={{ progress: weeklyTimesProgress(item, date), onLog: vi.fn() }} />);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 0, 1, 0, 5)); // 周四，补记跨年
  vi.stubGlobal("navigator", { maxTouchPoints: 5 });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("今日页补勾", () => {
  it.each([
    [1, "2025-12-31", false], [5, "2025-12-31", false],
    [5, "2025-12-30", true], [0, "2025-12-30", false],
  ] as const)("触点 %i，查看 %s，任务和小项禁用为 %s", (touch, date, locked) => {
    vi.stubGlobal("navigator", { maxTouchPoints: touch });
    const simple = renderToStaticMarkup(<TaskItem task={task} viewDate={date} />);
    const checklist = renderToStaticMarkup(<TaskItem task={{ ...task, checklistItems: [{ id: "1", title: "单词", done: true, completedDate: date }] }} viewDate={date} />);
    expect(simple.match(/<button[^>]*aria-label="标记为完成"[^>]*>/)?.[0].includes("disabled=")).toBe(locked);
    expect(checklist.match(/<button[^>]*role="checkbox"[^>]*>/)?.[0].includes("disabled=")).toBe(locked);
  });

  it("周一翻回上周，可以给周日补记", () => {
    vi.setSystemTime(new Date(2026, 0, 5, 8));
    const html = practice("RAZ 阅读", "本", "2026-01-04", 0);
    expect(html.match(/<button[^>]*aria-label="周日没做"[^>]*>/)?.[0].includes("disabled=")).toBe(false);
  });

  it("触屏练习逐日判断，前天、未来、结束后都不能记", () => {
    const buttons = (endDate?: string) => practice("阅读", "本", "2025-12-31", 1, endDate)
      .match(/<button[^>]*aria-label="周.[^>]*>/g)?.map(tag => !tag.includes("disabled="));
    expect(buttons()).toEqual([false, false, true, true, false, false, false]);
    expect(buttons("2025-12-30")).toEqual(Array(7).fill(false));
  });
});

describe("每周练习圆点", () => {
  it.each([
    ["小白鸥", "页"], ["RAZ 阅读", "本"], ["FCE 阅读", "篇"], ["FCE 语用", "篇"],
    ["FCE 听力", "次"], ["计算", "题"], ["朗读", "分钟"],
  ] as const)("%s 做一份也显示 1", (title, unit) => {
    expect(practice(title, unit, "2025-12-31")).toMatch(/aria-label="周三做了 1 [^"]+"[^>]*>1<\/button>/);
  });
  it.each(["单词听写", "钢琴练习", "我爱背诗"])("%s 完成后显示勾", title => {
    expect(practice(title, "次", "2025-12-31")).toMatch(/aria-label="周三做了 1 次"[^>]*><svg/);
  });
  it("多本保留实际数量", () => {
    expect(practice("RAZ 阅读", "本", "2025-12-31", 3)).toContain(">3</button>");
  });
});
