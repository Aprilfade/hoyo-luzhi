import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

import { DanmakuFactory, getFontSize } from "../../src/danmu/danmakuFactory.js";
import { processDanmuOffset } from "../../src/task/danmu.js";

type ParityFixtures = {
  fontSize: Array<{
    name: string;
    heightMap: [number, number][];
    currentHeight: number;
    expected: number;
  }>;
  args: Array<{
    name: string;
    config: Record<string, any>;
    expected: string[];
    effectiveFontsize?: number;
    effectiveFontSizeResponsiveParams?: [number, number][];
  }>;
  offset: Array<{
    name: string;
    items: Record<string, any>[];
    videoDuration: number;
    startOffset: number;
    isP: boolean;
    expected: Record<string, any>[];
  }>;
};

const fixtures = JSON.parse(
  await readFile(new URL("../fixtures/danmu-engine-parity.json", import.meta.url), "utf8"),
) as ParityFixtures;

describe("TypeScript/Rust shared parity fixtures", () => {
  it.each(fixtures.fontSize)("font size: $name", ({ heightMap, currentHeight, expected }) => {
    expect(getFontSize(heightMap, currentHeight)).toBe(expected);
  });

  it.each(fixtures.args)("DanmakuFactory arguments: $name", ({ config, expected, effectiveFontsize, effectiveFontSizeResponsiveParams }) => {
    const input = structuredClone(config);
    const actual = new DanmakuFactory("unused").genDanmuArgs(input as any);
    expect(actual).toEqual(expected);
    if (effectiveFontsize !== undefined) {
      expect(input.fontsize).toBe(effectiveFontsize);
    }
    if (effectiveFontSizeResponsiveParams !== undefined) {
      expect(input.fontSizeResponsiveParams).toEqual(effectiveFontSizeResponsiveParams);
    }
  });

  it.each(fixtures.offset)("timestamp offset: $name", ({ items, videoDuration, startOffset, isP, expected }) => {
    expect(processDanmuOffset(items as any, videoDuration, startOffset, isP)).toEqual(expected);
  });
});
