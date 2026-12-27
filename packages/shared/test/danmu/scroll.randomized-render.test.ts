import { XMLParser } from "fast-xml-parser";
import { expect, it } from "vitest";
import { layoutScrollDanmu, renderScrollFrame } from "../../src/danmu/scroll.js";

const parser = new XMLParser({ parseTagValue: false });
const screen = { width: 960, height: 32, lineHeight: 32, scrollSeconds: 5, duration: 10 };
const alphabet = ["A", "中", "😀", "&", "<", ">", "W"];

const nextRandom = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
};

const escaped = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const bodies = (svg: string) =>
  Array.from(svg.matchAll(/<text [^>]*>([^<]*)<\/text>/g), (match) => match[1]);

it("keeps seeded long mixed text intact across escape blocks and render seeks", () => {
  const lengths = [1023, 1024, 1025, 4095, 4096, 4097, 8192, 16_385];
  for (const [sample, length] of lengths.entries()) {
    const random = nextRandom(sample + 37);
    const chars = Array.from({ length }, () => alphabet[Math.floor(random() * alphabet.length)]);
    for (const index of [1022, 1023, 1024, 4094, 4095, 4096].filter((i) => i < length)) {
      chars[index] = ["&", "<", ">", "中", "😀", "W"][index % 6];
    }
    const source = chars.join("");
    const plan = layoutScrollDanmu([{ ts: 0, text: source }], screen, () => 100);
    const expected = escaped(source);

    for (const time of [0, 1, 4.999999, 2, 1, 0]) {
      const svg = renderScrollFrame(plan, time);
      expect(bodies(svg), `sample=${sample} time=${time}`).toEqual([expected]);
      expect(parser.parse(svg).svg.svg.text, `sample=${sample} time=${time}`).toBe(source);
    }
    expect(renderScrollFrame(plan, 5)).not.toContain("<text");
  }
});
