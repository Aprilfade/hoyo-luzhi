import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { parseXmlObj } from "../../src/danmu/index.js";

const fixture = JSON.parse(
  readFileSync(new URL("../fixtures/danmu-xml-stream.json", import.meta.url), "utf8"),
) as {
  xml: string;
  expected: Record<string, unknown[]>;
  expectedWithRaw: Record<string, unknown[]>;
};

describe("Rust streaming XML parser shared compatibility fixture", () => {
  it("matches fast-xml-parser event objects when raw attributes are omitted", async () => {
    const parsed = await parseXmlObj(fixture.xml, false);
    expect(parsed.danmuku).toEqual(fixture.expected.danmu);
    expect(parsed.sc).toEqual(fixture.expected.sc);
    expect(parsed.gift).toEqual(fixture.expected.gift);
    expect(parsed.guard).toEqual(fixture.expected.guard);
  });

  it("matches fast-xml-parser event objects when raw attributes are preserved", async () => {
    const parsed = await parseXmlObj(fixture.xml, true);
    expect(parsed.danmuku).toEqual(fixture.expectedWithRaw.danmu);
    expect(parsed.sc).toEqual(fixture.expectedWithRaw.sc);
    expect(parsed.gift).toEqual(fixture.expectedWithRaw.gift);
    expect(parsed.guard).toEqual(fixture.expectedWithRaw.guard);
  });
});
