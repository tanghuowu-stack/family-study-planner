import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("../../data/pointsService", () => ({ addBonus: vi.fn(), revokeBonus: vi.fn() }));
vi.mock("../../utils/device", () => ({ isParentDevice: () => false }));

import { ParentBonusRow } from "../PointsPanel";
import type { PointsContext } from "../../data/pointsService";
import type { BonusEntry } from "../../utils/points";

const bonus = (id: string, points: number, reason: string, revokedAt?: string): BonusEntry =>
  ({ id, date: "2026-12-08", points, reason, createdAt: "2026-12-08T10:00:00Z", updatedAt: "2026-12-08T10:00:00Z", ...(revokedAt ? { revokedAt } : {}) }) as BonusEntry;
const ctxWith = (weekBonuses: BonusEntry[]) =>
  ({ summary: { weekBonus: weekBonuses.filter((b) => !b.revokedAt).reduce((s, b) => s + b.points, 0), weekEarly: 0, weekBonuses } }) as unknown as PointsContext;

/** 2026-12-09：今日页右下"家长奖励"有奖励就直接列出来，不折叠 */
describe("今日页家长奖励", () => {
  it("本周有家长奖励：每一笔的原因和分数直接显示，撤回的不列", () => {
    const html = renderToStaticMarkup(<ParentBonusRow ctx={ctxWith([bonus("a", 3, "主动收拾书包"), bonus("b", -1, "拖拉"), bonus("c", 2, "记错了", "2026-12-08T11:00:00Z")])} onChanged={() => {}} />);
    expect(html).toContain('data-testid="parent-bonus-list"');
    expect(html).toContain("主动收拾书包");
    expect(html).toContain("拖拉");
    expect(html).not.toContain("记错了");
  });
  it("没有家长奖励：只有那一行，不出空列表", () => {
    const html = renderToStaticMarkup(<ParentBonusRow ctx={ctxWith([])} onChanged={() => {}} />);
    expect(html).toContain('data-testid="parent-bonus-row"');
    expect(html).not.toContain("parent-bonus-list");
  });
});
