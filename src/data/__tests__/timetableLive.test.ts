import { describe, expect, it } from "vitest";
import { currentCourseCell } from "../schoolSchedule";

/** 2026-12-09：课表按当前时刻高亮正在上的那一节；课间、午休、周末不亮 */
const at = (date: string, time: string) => new Date(`${date}T${time}:00`);
// 2026-12-09 是周三
describe("课表当前这一节", () => {
  it("周三 10:40 是第三节", () => {
    expect(currentCourseCell(at("2026-12-09", "10:40"))).toEqual({ day: "wednesday", slotId: "am-3" });
  });
  it("课间、大课间、午餐、午休不亮", () => {
    for (const time of ["09:10", "10:15", "11:12", "12:30", "13:20", "15:45"]) expect(currentCourseCell(at("2026-12-09", time))).toBeNull();
  });
  it("下午第五节、课后服务（周一延时 2、周三云脑班、周五文学社）", () => {
    expect(currentCourseCell(at("2026-12-09", "14:05"))).toEqual({ day: "wednesday", slotId: "pm-1" });
    expect(currentCourseCell(at("2026-12-07", "17:00"))).toEqual({ day: "monday", slotId: "extended-2" });
    expect(currentCourseCell(at("2026-12-09", "17:20"))).toEqual({ day: "wednesday", slotId: "extended-1" });
    expect(currentCourseCell(at("2026-12-11", "17:10"))).toEqual({ day: "friday", slotId: "extended-3" });
  });
  it("周末、放学后不亮", () => {
    expect(currentCourseCell(at("2026-12-12", "10:40"))).toBeNull();
    expect(currentCourseCell(at("2026-12-09", "18:10"))).toBeNull();
  });
});
