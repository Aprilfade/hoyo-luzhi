import fs from "node:fs";
import path from "node:path";
import { range } from "lodash-es";

import type { SourceProfile, StreamProfile, StreamResult } from "./types.js";

/**
 * 从数组中按照特定算法提取一些值（允许同个索引重复提取）。
 * 算法的行为类似 flex 的 space-between。
 *
 * examples:
 * ```
 * console.log(getValuesFromArrayLikeFlexSpaceBetween([1, 2, 3, 4, 5, 6, 7], 1))
 * // [1]
 * console.log(getValuesFromArrayLikeFlexSpaceBetween([1, 2, 3, 4, 5, 6, 7], 3))
 * // [1, 4, 7]
 * console.log(getValuesFromArrayLikeFlexSpaceBetween([1, 2, 3, 4, 5, 6, 7], 4))
 * // [1, 3, 5, 7]
 * console.log(getValuesFromArrayLikeFlexSpaceBetween([1, 2, 3, 4, 5, 6, 7], 11))
 * // [1, 1, 2, 3, 3, 4, 5, 5, 6, 7, 7]
 * ```
 */
export function getValuesFromArrayLikeFlexSpaceBetween<T>(array: T[], columnCount: number): T[] {
  if (columnCount < 1) return [];
  if (columnCount === 1) return [array[0]];

  const spacingCount = columnCount - 1;
  const spacingLength = array.length / spacingCount;

  const columns = range(1, columnCount + 1);
  const columnValues = columns.map((column, idx, columns) => {
    // 首个和最后的列是特殊的，因为它们不在范围内，而是在两端
    if (idx === 0) {
      return array[0];
    } else if (idx === columns.length - 1) {
      return array[array.length - 1];
    }

    const beforeSpacingCount = column - 1;
    const colPos = beforeSpacingCount * spacingLength;

    return array[Math.floor(colPos)];
  });

  return columnValues;
}

export function ensureFolderExist(fileOrFolderPath: string): void {
  const folder = path.dirname(fileOrFolderPath);
  if (!fs.existsSync(folder)) {
    fs.mkdirSync(folder, { recursive: true });
  }
}

export function assert(assertion: unknown, msg?: string): asserts assertion {
  if (!assertion) {
    throw new Error(msg);
  }
}

export function assertStringType(data: unknown, msg?: string): asserts data is string {
  assert(typeof data === "string", msg);
}

export function assertNumberType(data: unknown, msg?: string): asserts data is number {
  assert(typeof data === "number", msg);
}

export function assertObjectType(data: unknown, msg?: string): asserts data is object {
  assert(typeof data === "object", msg);
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

// 仅判断名称中是否有可读文字，保留文字内部的组合字符。
export function normalizeDisplayName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return /[^\s\p{Control}\p{Default_Ignorable_Code_Point}]/u.test(value) ? value.trim() : undefined;
}

// 网页和移动端共用平台档位。只有网页接口会在有效列表后追加本地真原画。
export function parseStreamProfiles(
  list: { iBitRate: number; sDisplayName: string }[],
): StreamProfile[] {
  const streams: StreamProfile[] = [];
  for (const item of list) {
    const bitRate = item?.iBitRate;
    if (!Number.isSafeInteger(bitRate) || bitRate < 0) continue;

    const desc =
      normalizeDisplayName(item.sDisplayName) ??
      (bitRate === 0 ? "原画" : `未命名画质 ${streams.length + 1}`);
    streams.push({ desc, bitRate });
  }
  return streams;
}

// 根据formatPriorities获取最终的sources
// 如果formatPriorities为空或者undefined，则使用['flv','hls']
// 如果有参数，按照顺序进行匹配，如果匹配的值不存在或者为空，则使用下一个参数，最后返回的是流数组
export function getFormatSources(
  sources: StreamResult,
  formatPriorities: Array<"flv" | "hls"> = ["flv", "hls"],
): { sources: SourceProfile[]; formatName: "flv" | "hls" } | null {
  for (const format of formatPriorities) {
    if (sources[format] && sources[format].length > 0) {
      return {
        sources: sources[format],
        formatName: format,
      };
    }
  }

  // 如果没有匹配到任何格式,使用默认的flv格式
  return null;
}
