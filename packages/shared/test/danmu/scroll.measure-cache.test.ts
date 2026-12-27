import { expect, it } from "vitest";
import { layoutScrollDanmu, renderScrollFrame } from "../../src/danmu/scroll.js";

const bodies = (svg: string) =>
  Array.from(svg.matchAll(/<text [^>]*>([^<]*)<\/text>/g), (match) => match[1]);

it("reuses measured widths for repeated normalized text within one layout", () => {
  const calls: string[] = [];
  const input = [
    { ts: 0, text: "hot\r\n" },
    { ts: 0, text: "hot  " },
    { ts: 1, text: "other" },
    { ts: 2, text: "hot\t" },
    { ts: 3, text: "hot\r\n" },
  ];
  const plan = layoutScrollDanmu(
    input,
    { width: 600, height: 32 * input.length, lineHeight: 32, duration: 8, scrollSeconds: 2 },
    (text) => {
      calls.push(text);
      return text.length * 10;
    },
  );
  expect(calls).toEqual(["hot  ", "other", "hot "]);
  expect(plan.items).toHaveLength(input.length);
  expect(bodies(renderScrollFrame(plan, 1))).toEqual(["hot  ", "hot  ", "other"]);
});

it("keeps the measured width cache bounded and evicts the oldest key", () => {
  const hot = "hot";
  const unique = Array.from({ length: 256 }, (_, index) => `unique-${index}`);
  const input = [
    { ts: 0, text: hot },
    ...unique.map((text, index) => ({ ts: index + 1, text })),
    { ts: 257, text: hot },
  ];
  let calls = 0;
  const plan = layoutScrollDanmu(
    input,
    { width: 600, height: 32 * input.length, lineHeight: 32, duration: 260, scrollSeconds: 1 },
    (text) => {
      calls++;
      return text.length * 10;
    },
  );
  expect(plan.items).toHaveLength(input.length);
  expect(calls).toBe(258);
  expect(bodies(renderScrollFrame(plan, 257))).toContain(hot);
});
