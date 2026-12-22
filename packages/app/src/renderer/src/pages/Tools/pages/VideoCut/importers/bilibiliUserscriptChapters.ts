export interface ImportedBilibiliChapter {
  start: number;
  end: number;
  name: string;
  checked: true;
}

export interface BilibiliChapterImport {
  bvid: string;
  cid: number;
  title: string;
  pageNo: number | null;
  chapters: ImportedBilibiliChapter[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const finiteNumber = (value: unknown): number | null => {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

/**
 * Parse the chapter JSON exported by the "Bilibili 投稿与视频章节导出"
 * userscript. It intentionally accepts only its chapter-export envelope;
 * upload lists, part lists, subtitles and arbitrary JSON are not treated as
 * chapter projects.
 */
export function parseBilibiliUserscriptChapters(
  input: string | unknown,
  videoDuration?: number,
): BilibiliChapterImport {
  let value: unknown = input;
  if (typeof input === "string") {
    try {
      value = JSON.parse(input);
    } catch {
      throw new Error("JSON 文件格式无效");
    }
  }

  if (!isRecord(value) || !Array.isArray(value.chapters)) {
    throw new Error("不是受支持的 B 站章节导出 JSON");
  }

  const bvid = typeof value.bvid === "string" ? value.bvid.trim() : "";
  const cid = finiteNumber(value.cid);
  if (
    !/^BV[0-9A-Za-z]{10}$/.test(bvid) ||
    cid === null ||
    !Number.isSafeInteger(cid) ||
    cid <= 0
  ) {
    throw new Error("章节文件缺少有效的 BV 号或 CID");
  }

  const hasPageNo = value.page_no !== undefined && value.page_no !== null;
  const pageNo = hasPageNo ? finiteNumber(value.page_no) : null;
  if (hasPageNo && (pageNo === null || !Number.isSafeInteger(pageNo) || pageNo <= 0)) {
    throw new Error("章节文件的分 P 编号无效");
  }

  if (value.chapters.length === 0) {
    throw new Error("章节文件中没有可导入的片段");
  }

  if (
    videoDuration !== undefined &&
    (!Number.isFinite(videoDuration) || videoDuration <= 0)
  ) {
    throw new Error("当前视频时长无效，无法校验章节边界");
  }

  const chapters = value.chapters.map((item, index): ImportedBilibiliChapter => {
    if (!isRecord(item)) {
      throw new Error(`第 ${index + 1} 个章节不是有效对象`);
    }

    const start = finiteNumber(item.from);
    const end = finiteNumber(item.to);
    const name = typeof item.title === "string" ? item.title.trim() : "";

    if (start === null || end === null || start < 0 || end <= start) {
      throw new Error(`第 ${index + 1} 个章节的起止时间无效`);
    }
    if (videoDuration !== undefined && end > videoDuration + 0.05) {
      throw new Error(`第 ${index + 1} 个章节超出当前视频时长`);
    }

    // Bilibili chapter timestamps can differ from the probed media duration
    // by a few frames due to rounding. Accept the documented 50 ms tolerance,
    // but clamp the imported endpoint so the project never contains an
    // out-of-range segment.
    const normalizedEnd =
      videoDuration !== undefined ? Math.min(end, videoDuration) : end;
    if (normalizedEnd <= start) {
      throw new Error(`第 ${index + 1} 个章节的起止时间无效`);
    }

    return {
      start,
      end: normalizedEnd,
      name,
      checked: true,
    };
  });

  return {
    bvid,
    cid,
    title: typeof value.title === "string" ? value.title.trim() : "",
    pageNo,
    chapters,
  };
}

export function excludeExistingBilibiliChapters<T extends { start: number; end?: number; name: string }>(
  chapters: ImportedBilibiliChapter[],
  existing: T[],
): { chapters: ImportedBilibiliChapter[]; duplicateCount: number } {
  const existingKeys = new Set(
    existing.map((item) => JSON.stringify([item.start, item.end, item.name.trim()])),
  );
  const unique: ImportedBilibiliChapter[] = [];
  const seen = new Set<string>();

  for (const chapter of chapters) {
    const key = JSON.stringify([chapter.start, chapter.end, chapter.name.trim()]);
    if (existingKeys.has(key) || seen.has(key)) continue;
    seen.add(key);
    unique.push(chapter);
  }

  return { chapters: unique, duplicateCount: chapters.length - unique.length };
}
