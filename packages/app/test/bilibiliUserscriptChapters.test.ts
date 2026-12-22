import { describe, expect, it } from "vitest";
import {
  excludeExistingBilibiliChapters,
  parseBilibiliUserscriptChapters,
} from "../src/renderer/src/pages/Tools/pages/VideoCut/importers/bilibiliUserscriptChapters";

const sample = {
  exported_at: "2026-12-22T10:00:00.000Z",
  bvid: "BV1xx411c7mD",
  aid: 123,
  cid: 456,
  title: "测试直播回放",
  page_no: 2,
  page_count: 3,
  part_title: "第二 P",
  source: "player-view-points",
  chapter_count: 2,
  chapters: [
    {
      index: 1,
      title: "精彩开场",
      from: 12.5,
      to: 35.25,
      start_time: "00:12",
      end_time: "00:35",
      duration_seconds: 22.75,
      image_url: "",
      type: 0,
      raw: { content: "精彩开场", from: 12.5, to: 35.25 },
    },
    {
      index: 2,
      title: "高能时刻",
      from: 90,
      to: 121,
      start_time: "01:30",
      end_time: "02:01",
      duration_seconds: 31,
    },
  ],
};

describe("parseBilibiliUserscriptChapters", () => {
  it("imports the userscript chapter-export envelope from JSON text", () => {
    expect(parseBilibiliUserscriptChapters(JSON.stringify(sample), 180)).toEqual({
      bvid: "BV1xx411c7mD",
      cid: 456,
      title: "测试直播回放",
      pageNo: 2,
      chapters: [
        { start: 12.5, end: 35.25, name: "精彩开场", checked: true },
        { start: 90, end: 121, name: "高能时刻", checked: true },
      ],
    });
  });

  it("ignores optional display metadata and allows empty chapter titles", () => {
    const input = {
      ...sample,
      chapters: [{ from: "1.25", to: "2.5", title: "  " }],
    };
    expect(parseBilibiliUserscriptChapters(input).chapters).toEqual([
      { start: 1.25, end: 2.5, name: "", checked: true },
    ]);
  });

  it("rejects malformed JSON and unrelated userscript exports", () => {
    expect(() => parseBilibiliUserscriptChapters("{")).toThrow("JSON 文件格式无效");
    expect(() => parseBilibiliUserscriptChapters({ bvid: sample.bvid, parts: [] })).toThrow(
      "不是受支持的 B 站章节导出 JSON",
    );
  });

  it("rejects fractional or unsafe CIDs and invalid page numbers", () => {
    expect(() => parseBilibiliUserscriptChapters({ ...sample, cid: 456.5 })).toThrow(
      "缺少有效的 BV 号或 CID",
    );
    expect(() =>
      parseBilibiliUserscriptChapters({ ...sample, cid: Number.MAX_SAFE_INTEGER + 1 }),
    ).toThrow("缺少有效的 BV 号或 CID");
    expect(() => parseBilibiliUserscriptChapters({ ...sample, page_no: 0 })).toThrow(
      "分 P 编号无效",
    );
    expect(() => parseBilibiliUserscriptChapters({ ...sample, page_no: 1.5 })).toThrow(
      "分 P 编号无效",
    );
    expect(() => parseBilibiliUserscriptChapters({ ...sample, page_no: "not-a-number" })).toThrow(
      "分 P 编号无效",
    );
    expect(() => parseBilibiliUserscriptChapters({ ...sample, page_no: "" })).toThrow(
      "分 P 编号无效",
    );
    expect(parseBilibiliUserscriptChapters({ ...sample, page_no: null }).pageNo).toBeNull();
  });
  it("requires valid video identity and at least one chapter", () => {
    expect(() =>
      parseBilibiliUserscriptChapters({ ...sample, bvid: "not-a-bvid" }),
    ).toThrow("缺少有效的 BV 号或 CID");
    expect(() =>
      parseBilibiliUserscriptChapters({ ...sample, chapters: [] }),
    ).toThrow("没有可导入的片段");
  });

  it.each([
    { from: -1, to: 2, title: "负起点" },
    { from: 2, to: 2, title: "零时长" },
    { from: 3, to: 2, title: "反向区间" },
    { from: "NaN", to: 5, title: "非数字" },
  ])("rejects invalid chapter boundaries: $title", (chapter) => {
    expect(() =>
      parseBilibiliUserscriptChapters({ ...sample, chapters: [chapter] }),
    ).toThrow("起止时间无效");
  });

  it("rejects chapters extending beyond the loaded video's duration", () => {
    expect(() => parseBilibiliUserscriptChapters(sample, 100)).toThrow(
      "超出当前视频时长",
    );
  });

  it("clamps tiny timestamp rounding overflow to the exact media duration", () => {
    const input = {
      ...sample,
      chapters: [{ from: 90, to: 100.04, title: "尾部章节" }],
    };
    expect(parseBilibiliUserscriptChapters(input, 100).chapters).toEqual([
      { start: 90, end: 100, name: "尾部章节", checked: true },
    ]);
  });

  it("rejects a tolerated rounding overflow when clamping would make the chapter empty", () => {
    const input = {
      ...sample,
      chapters: [{ from: 100.01, to: 100.04, title: "尾部空片段" }],
    };
    expect(() => parseBilibiliUserscriptChapters(input, 100)).toThrow(
      "起止时间无效",
    );
  });
  it("rejects the whole import when a later chapter is invalid instead of returning a partial batch", () => {
    const input = {
      ...sample,
      chapters: [
        { from: 1, to: 2, title: "valid first chapter" },
        { from: 3, to: 3, title: "invalid second chapter" },
        { from: 4, to: 5, title: "valid third chapter" },
      ],
    };

    expect(() => parseBilibiliUserscriptChapters(input, 180)).toThrow(
      "第 2 个章节的起止时间无效",
    );
  });


  it("rejects an invalid video duration used for boundary checks", () => {
    expect(() => parseBilibiliUserscriptChapters(sample, 0)).toThrow(
      "当前视频时长无效",
    );
  });
});

describe("excludeExistingBilibiliChapters", () => {
  const chapters = [
    { start: 10, end: 20, name: "第一段", checked: true as const },
    { start: 20, end: 30, name: "第二段", checked: true as const },
    { start: 30, end: 40, name: "第三段", checked: true as const },
  ];

  it("imports every valid chapter into an empty project", () => {
    const result = excludeExistingBilibiliChapters(chapters, []);
    expect(result.chapters).toEqual(chapters);
    expect(result.duplicateCount).toBe(0);
  });

  it("makes a repeated import of the same file a no-op after the first import", () => {
    const firstImport = excludeExistingBilibiliChapters(chapters, []);
    const secondImport = excludeExistingBilibiliChapters(chapters, firstImport.chapters);
    expect(firstImport.chapters).toHaveLength(3);
    expect(secondImport.chapters).toHaveLength(0);
    expect(secondImport.duplicateCount).toBe(3);
  });

  it("skips chapters already present in the current project", () => {
    const result = excludeExistingBilibiliChapters(chapters, [
      { start: 10, end: 20, name: "第一段" },
    ]);
    expect(result.chapters.map((item) => item.name)).toEqual(["第二段", "第三段"]);
    expect(result.duplicateCount).toBe(1);
  });

  it("deduplicates repeated entries inside the same imported file", () => {
    const result = excludeExistingBilibiliChapters([...chapters, chapters[0]], []);
    expect(result.chapters).toHaveLength(3);
    expect(result.duplicateCount).toBe(1);
  });

  it("keeps chapters when their time range or title differs", () => {
    const result = excludeExistingBilibiliChapters(chapters, [
      { start: 10, end: 20, name: "其他标题" },
      { start: 20, end: 29, name: "第二段" },
    ]);
    expect(result.chapters).toHaveLength(3);
    expect(result.duplicateCount).toBe(0);
  });
});
