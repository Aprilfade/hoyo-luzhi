import { expect, it } from "vitest";
import { layoutScrollDanmu, renderScrollFrame } from "../../src/danmu/scroll.js";

type Rect = { x: number; y: number; width: number; height: number };
type Group = { width: number; total: number; kept: number; maxGap: number };

const screen = {
  width: 960,
  height: 256,
  lineHeight: 32,
  scrollSeconds: 5,
  duration: 20,
  gap: 8,
  wideLaneCount: 2,
};
const phrases = ["A".repeat(40), "B".repeat(44), "short"];
const input = Array.from({ length: 800 }, (_, index) => ({
  ts: index / 40,
  text: phrases[index % phrases.length],
}));
const measure = (text: string) => text.length * 12;

const rectangles = (svg: string): Rect[] =>
  Array.from(
    svg.matchAll(/<svg x="([^\"]+)" y="([^\"]+)" width="([^\"]+)" height="([^\"]+)"/g),
    (match) => ({
      x: Number(match[1]),
      y: Number(match[2]),
      width: Number(match[3]),
      height: Number(match[4]),
    }),
  );

const hasOverlap = (rects: readonly Rect[]) =>
  rects.some((first, firstIndex) =>
    rects.some(
      (second, secondIndex) =>
        secondIndex > firstIndex &&
        Math.min(first.y + first.height, second.y + second.height) >
          Math.max(first.y, second.y) &&
        Math.min(first.x + first.width, second.x + second.width, screen.width) -
          Math.max(first.x, second.x, 0) >
          1e-7,
    ),
  );

function summarize(plan: ReturnType<typeof layoutScrollDanmu>): Group[] {
  const groups = new Map<number, { total: number; kept: number[] }>();
  for (const item of input) {
    const width = measure(item.text);
    if (width < screen.width / 2) continue;
    const group = groups.get(width) ?? { total: 0, kept: [] };
    group.total++;
    groups.set(width, group);
  }
  for (const item of plan.items) {
    if (item.width < screen.width / 2) continue;
    groups.get(item.width)?.kept.push(item.ts);
  }
  return [...groups.entries()].map(([width, group]) => {
    let last = 0;
    let maxGap = 0;
    for (const ts of group.kept) {
      maxGap = Math.max(maxGap, ts - last);
      last = ts;
    }
    return { width, total: group.total, kept: group.kept.length, maxGap: Math.max(maxGap, screen.duration - last) };
  });
}

function overlapFrames(plan: ReturnType<typeof layoutScrollDanmu>) {
  let activeFrames = 0;
  let overlappingFrames = 0;
  for (let frame = 0; frame < screen.duration * 240; frame++) {
    const visible = rectangles(renderScrollFrame(plan, frame / 240)).filter(
      (rect) => rect.x < screen.width && rect.x + rect.width > 0,
    );
    if (!visible.length) continue;
    activeFrames++;
    if (hasOverlap(visible)) overlappingFrames++;
  }
  return { activeFrames, overlappingFrames };
}

it("balances priority-wide groups without changing capacity or introducing collisions", () => {
  const original = layoutScrollDanmu(input, screen, measure);
  const balanced = layoutScrollDanmu(input, { ...screen, balanceWideGaps: true }, measure);
  const before = summarize(original);
  const after = summarize(balanced);
  const beforeGapRange = Math.max(...before.map((group) => group.maxGap)) - Math.min(...before.map((group) => group.maxGap));
  const afterGapRange = Math.max(...after.map((group) => group.maxGap)) - Math.min(...after.map((group) => group.maxGap));
  const beforeKeepRange = Math.max(...before.map((group) => group.kept)) - Math.min(...before.map((group) => group.kept));
  const afterKeepRange = Math.max(...after.map((group) => group.kept)) - Math.min(...after.map((group) => group.kept));

  expect(original.items.length + original.dropped.capacity).toBe(input.length);
  expect(balanced.items.length + balanced.dropped.capacity).toBe(input.length);
  expect(balanced.dropped).toEqual(original.dropped);
  expect(original.dropped.capacity / input.length).toBeCloseTo(0.6425, 4);
  expect(before.map((group) => group.total)).toEqual([267, 267]);
  expect(after.map((group) => group.total)).toEqual([267, 267]);
  expect(before.map((group) => group.kept)).toEqual([38, 4]);
  expect(after.map((group) => group.kept)).toEqual([34, 8]);
  expect(after.map((group) => group.maxGap.toFixed(3))).toEqual(["1.650", "5.325"]);
  expect(after[1].kept).toBeGreaterThan(before[1].kept);
  expect(after[1].maxGap).toBeLessThan(before[1].maxGap);
  expect(afterGapRange).toBeLessThan(beforeGapRange);
  expect(afterKeepRange).toBeLessThan(beforeKeepRange);
  expect(after[1].maxGap).toBeLessThanOrEqual(5.325);
  expect(overlapFrames(balanced)).toEqual({ activeFrames: 4799, overlappingFrames: 0 });
});
