import { subDays } from "date-fns";
import { fromDateKey, toDateKey } from "./date";

/**
 * 家长设备判断（docs/TASK_09_points.md §7）：家长操作只在 Mac（非触摸设备）上提供，iPad、手机上没有。
 *
 * 用 navigator.maxTouchPoints 判断，不看 User-Agent：iPadOS 的 Safari 默认把自己标识成 Mac（"桌面版网站"），
 * 只看 UA 会把 iPad 当成 Mac。Mac 的 maxTouchPoints 是 0，iPad / 手机大于 0。
 * 不用"长按 2 秒"区分家长——孩子同样可以长按。
 */
export function isTouchDevice(nav: { maxTouchPoints?: number } | undefined = typeof navigator === "undefined" ? undefined : navigator): boolean {
  return (nav?.maxTouchPoints ?? 0) > 0;
}

/** 这台设备能不能做家长操作（补记前天及更早日期、家长奖励、改练习分值、记账里的确认转账 / 期初余额 / 对账调整 / 改利率） */
export const isParentDevice = () => !isTouchDevice();

/** 今日页勾选与撤销共用：触屏可补昨天，Mac 可补更早。未来日期的规则由各入口单独判断。 */
export function backfillLocked(date: string | undefined, today: string): boolean {
  return !!date && date < today && !isParentDevice() && date < toDateKey(subDays(fromDateKey(today), 1));
}
