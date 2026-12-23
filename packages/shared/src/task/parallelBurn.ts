/**
 * 弹幕压制并行化的纯函数规划工具。
 *
 * 本模块不依赖运行时状态或第三方库，只负责三件事：
 * 1. 估算 ASS 弹幕的渲染负载（活跃并发事件数、字符密度）；
 * 2. 解析 ffprobe 输出的关键帧时间戳；
 * 3. 根据关键帧时间把视频时间线切成尽量均匀的并行渲染分段。
 *
 * 分段约定：
 * - 每段从关键帧开始（`starts[i]` 为关键帧时间），相邻段首尾相接；
 * - 最后一段延伸到 `duration`（`ends[last] === duration`）；
 * - 段数为 min(maxSegments, 可用关键帧数 - 1)，且至少为 2，否则返回 null；
 * - 首关键帧必须落在 `startTime` 前后 0.25s 的容差内，否则返回 null；
 * - 每段时长都必须不小于 `minSegmentDuration`，否则减少段数重试，减到 1 段仍不满足则返回 null。
 */

/** 首关键帧与 `startTime` 允许的最大偏差（秒） */
const KEYFRAME_TOLERANCE = 0.25;
/** 默认最小分段时长（秒） */
const DEFAULT_MIN_SEGMENT_DURATION = 3;
/** 浮点比较容差 */
const EPSILON = 1e-6;

/** ASS 弹幕负载统计 */
export interface AssWorkload {
  /** 与统计时间窗有正长度交集的有效 Dialogue 事件数 */
  eventCount: number;
  /** 时间窗内平均同时活跃的事件数（Σ事件时长 / 时间窗长度） */
  avgActive: number;
  /** 时间窗内同时活跃事件数的峰值 */
  maxActive: number;
  /** 时间窗内平均同时显示在屏幕上的可见字符数（characterSeconds / 时间窗长度） */
  charSecPerSec: number;
  /** 字符·秒总量：Σ（事件时长 × 可见字符数），即对屏幕上字符数随时间的积分 */
  characterSeconds: number;
}

/** 并行分段计划，`starts` / `ends` / `durations` 等长，依次对应每一段 */
export interface ParallelSegments {
  /** 每段起始时间（秒），均为关键帧时间 */
  starts: number[];
  /** 每段结束时间（秒），最后一段为 `duration` */
  ends: number[];
  /** 每段时长（秒），等于 `ends[i] - starts[i]` */
  durations: number[];
}

/** `planParallelSegments` 的入参 */
export interface PlanParallelSegmentsOptions {
  /** 视频总时长（秒），最后一段延伸到该时间 */
  duration: number;
  /** 时间线起点（秒），通常为视频流的 `start_time` */
  startTime: number;
  /** 关键帧时间戳（秒），可乱序，含非法值会被忽略 */
  keyframeTimes: number[];
  /** 期望的最大分段数（并行 worker 上限） */
  maxSegments: number;
  /** 每段最小时长（秒），默认 3 */
  minSegmentDuration?: number;
}

interface AssDialogueEvent {
  start: number;
  end: number;
  characters: number;
}

const DEFAULT_EVENT_COLUMNS = [
  "layer",
  "start",
  "end",
  "style",
  "name",
  "marginl",
  "marginr",
  "marginv",
  "effect",
  "text",
];

function emptyAssWorkload(): AssWorkload {
  return {
    eventCount: 0,
    avgActive: 0,
    maxActive: 0,
    charSecPerSec: 0,
    characterSeconds: 0,
  };
}

/**
 * 解析 ASS 时间戳（`H:MM:SS.cc`，也兼容 1~3 位小数），返回秒；非法返回 null。
 */
function parseAssTime(raw: string): number | null {
  // Keep trim() compatibility, but scan digits directly instead of creating a
  // RegExp match array and padded fraction string for every Dialogue timestamp.
  const value = raw.trim();
  let index = 0;

  const readDigits = (maxDigits: number): number | null => {
    const start = index;
    let result = 0;
    while (index < value.length && index - start < maxDigits) {
      const code = value.charCodeAt(index);
      if (code < 0x30 || code > 0x39) break;
      result = result * 10 + code - 0x30;
      index += 1;
    }
    return index === start ? null : result;
  };

  const hours = readDigits(Number.MAX_SAFE_INTEGER);
  if (hours === null || value.charCodeAt(index) !== 0x3a) return null;
  index += 1;

  const minutes = readDigits(2);
  if (minutes === null || value.charCodeAt(index) !== 0x3a) return null;
  index += 1;

  const seconds = readDigits(2);
  if (seconds === null || minutes > 59 || seconds > 59) return null;

  let fraction = 0;
  if (value.charCodeAt(index) === 0x2e) {
    index += 1;
    const fractionStart = index;
    const fractionDigits = readDigits(3);
    if (fractionDigits === null) return null;
    const digitCount = index - fractionStart;
    fraction =
      (digitCount === 1
        ? fractionDigits * 100
        : digitCount === 2
          ? fractionDigits * 10
          : fractionDigits) / 1000;
  }
  if (index !== value.length) return null;

  const time = hours * 3600 + minutes * 60 + seconds + fraction;
  return Number.isFinite(time) ? time : null;
}

/**
 * 统计一段 ASS 文本的可见字符数：
 * - 去掉 `{...}` 覆盖标签（含 `\pos`、`\fs`、`\c` 等所有样式控制）；
 * - 去掉不显示为字形的 `\N` / `\n`（换行）与 `\h`（硬空格）转义；
 * - 其余字符（包括普通空格）按 Unicode 码点计数，emoji 等代理对记 1 个字符。
 */
function countVisibleCharacters(text: string): number {
  // Count in one pass: avoid allocating two intermediate strings and an Array.from
  // array for every Dialogue line in large ASS files.
  let count = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code === 0x7b) {
      const closingBrace = text.indexOf("}", index + 1);
      if (closingBrace !== -1) {
        index = closingBrace;
        continue;
      }
    }
    if (
      code === 0x5c &&
      index + 1 < text.length &&
      (text[index + 1] === "N" || text[index + 1] === "n" || text[index + 1] === "h")
    ) {
      index += 1;
      continue;
    }
    // Array.from(string).length counts a valid UTF-16 surrogate pair as one
    // code point and an unmatched surrogate as one; preserve that behavior.
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) index += 1;
    }
    count += 1;
  }
  return count;
}

/**
 * 解析 ASS 中的 `Dialogue` 事件。
 * 支持自定义 `[Events]` 的 `Format:` 列顺序与文本列中的逗号；`Comment:` 行会被忽略。
 */
function parseAssDialogues(assContent: string): AssDialogueEvent[] {
  const events: AssDialogueEvent[] = [];
  if (typeof assContent !== "string" || assContent.length === 0) return events;

  let columns = DEFAULT_EVENT_COLUMNS;
  let startIndex = columns.indexOf("start");
  let endIndex = columns.indexOf("end");
  let textIndex = columns.indexOf("text");

  // Walk line boundaries in the original string instead of creating a full
  // normalized copy and an array containing every line.
  let lineStart = assContent.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (lineStart <= assContent.length) {
    let lineEnd = assContent.indexOf("\n", lineStart);
    if (lineEnd === -1) lineEnd = assContent.length;
    let contentEnd = lineEnd;
    if (contentEnd > lineStart && assContent.charCodeAt(contentEnd - 1) === 0x0d) {
      contentEnd -= 1;
    }

    let trimmedStart = lineStart;
    while (trimmedStart < contentEnd && /\s/.test(assContent[trimmedStart])) {
      trimmedStart += 1;
    }
    // Most ASS lines are section headers, styles, script metadata, or blanks.
    // Avoid allocating a substring for those lines; only materialize lines
    // beginning with the two event keywords that can affect this parser.
    const firstCode = assContent.charCodeAt(trimmedStart) | 0x20;
    if (trimmedStart < contentEnd && (firstCode === 0x66 || firstCode === 0x64)) {
      const line = assContent.slice(trimmedStart, contentEnd);
      const formatMatch = /^format\s*:(.*)$/i.exec(line);
      if (formatMatch) {
        const names = formatMatch[1].split(",").map((part) => part.trim().toLowerCase());
        const nextStart = names.indexOf("start");
        const nextEnd = names.indexOf("end");
        const nextText = names.indexOf("text");
        // 只采纳真正包含 Start/End/Text 的事件格式行，忽略样式区的 Format。
        if (nextStart !== -1 && nextEnd !== -1 && nextText !== -1) {
          columns = names;
          startIndex = nextStart;
          endIndex = nextEnd;
          textIndex = nextText;
        }
      } else {
        const dialogueMatch = /^dialogue\s*:/i.exec(line);
        if (dialogueMatch) {
          let payloadStart = dialogueMatch[0].length;
          while (payloadStart < line.length && /\s/.test(line[payloadStart])) {
            payloadStart += 1;
          }

          // Extract only the fields needed by the estimator. Avoid split(',')
          // allocating an array/string for every column of every Dialogue.
          let fieldIndex = 0;
          let fieldStart = payloadStart;
          let startRaw = "";
          let endRaw = "";
          let text = "";
          let hasStart = false;
          let hasEnd = false;
          let hasText = false;

          for (let cursor = payloadStart; cursor <= line.length; cursor += 1) {
            if (cursor !== line.length && line.charCodeAt(cursor) !== 0x2c) continue;

            if (fieldIndex === startIndex) {
              startRaw = line.slice(fieldStart, cursor);
              hasStart = true;
            } else if (fieldIndex === endIndex) {
              endRaw = line.slice(fieldStart, cursor);
              hasEnd = true;
            } else if (fieldIndex === textIndex) {
              // Text is normally the last column and may contain commas.
              // For non-standard formats retain the old single-field behavior.
              const textEnd = textIndex === columns.length - 1 ? line.length : cursor;
              text = line.slice(fieldStart, textEnd);
              hasText = true;
              if (textIndex === columns.length - 1) break;
            }

            if (cursor === line.length) break;
            fieldIndex += 1;
            fieldStart = cursor + 1;
          }

          if (hasStart && hasEnd) {
            const start = parseAssTime(startRaw);
            const end = parseAssTime(endRaw);
            if (start !== null && end !== null && start >= 0 && end > start) {
              events.push({
                start,
                end,
                characters: hasText ? countVisibleCharacters(text) : 0,
              });
            }
          }
        }
      }
    }

    if (lineEnd === assContent.length) break;
    lineStart = lineEnd + 1;
  }
  return events;
}

/**
 * 分析 ASS 弹幕负载。
 *
 * @param assContent ASS 文件内容
 * @param duration 用于统计的视频时长（秒）。传入时所有事件都会裁剪到 `[0, duration]`，
 *   完全落在窗口外的事件不计入 `eventCount`；不传时时间窗取最后一个事件的结束时间。
 * @returns 负载统计；非法输入或无有效事件时返回全 0 的统计。
 */
function analyzeAssWorkloadFromEvents(
  events: AssDialogueEvent[],
  duration?: number,
): AssWorkload {
  if (events.length === 0) return emptyAssWorkload();

  let windowEnd = 0;
  if (typeof duration === "number") {
    if (!Number.isFinite(duration) || duration <= 0) return emptyAssWorkload();
    windowEnd = duration;
  } else {
    for (const event of events) {
      if (event.end > windowEnd) windowEnd = event.end;
    }
  }
  if (!Number.isFinite(windowEnd) || windowEnd <= 0) return emptyAssWorkload();

  // Keep primitive timestamps in separate arrays instead of allocating two
  // { time, delta } objects per Dialogue. End timestamps are processed before
  // starts at equal times, preserving the half-open interval semantics.
  const starts: number[] = [];
  const ends: number[] = [];
  let eventCount = 0;
  let activeSeconds = 0;
  let characterSeconds = 0;

  for (const event of events) {
    const start = Math.max(0, event.start);
    const end = Math.min(windowEnd, event.end);
    if (end <= start) continue;
    eventCount += 1;
    activeSeconds += end - start;
    characterSeconds += (end - start) * event.characters;
    starts.push(start);
    ends.push(end);
  }

  if (eventCount === 0) return emptyAssWorkload();

  starts.sort((a, b) => a - b);
  ends.sort((a, b) => a - b);
  let startIndex = 0;
  let endIndex = 0;
  let active = 0;
  let maxActive = 0;
  while (startIndex < starts.length || endIndex < ends.length) {
    if (
      endIndex < ends.length &&
      (startIndex >= starts.length || ends[endIndex] <= starts[startIndex])
    ) {
      active -= 1;
      endIndex += 1;
    } else {
      active += 1;
      startIndex += 1;
    }
    if (active > maxActive) maxActive = active;
  }

  return {
    eventCount,
    avgActive: activeSeconds / windowEnd,
    maxActive,
    charSecPerSec: characterSeconds / windowEnd,
    characterSeconds,
  };
}

/** 分析整份 ASS 的总体渲染负载。 */
export function analyzeAssWorkload(assContent: string, duration?: number): AssWorkload {
  return analyzeAssWorkloadFromEvents(parseAssDialogues(assContent), duration);
}

/** ASS 固定时间窗的负载快照，用于识别短时弹幕峰值。 */
export interface AssWorkloadWindow {
  start: number;
  end: number;
  workload: AssWorkload;
}

function analyzeAssWorkloadWindowsFromEvents(
  events: AssDialogueEvent[],
  duration: number,
  windowSeconds: number,
): AssWorkloadWindow[] {
  if (
    typeof duration !== "number" ||
    !Number.isFinite(duration) ||
    duration <= 0 ||
    typeof windowSeconds !== "number" ||
    !Number.isFinite(windowSeconds) ||
    windowSeconds <= 0
  ) {
    return [];
  }

  const windowCount = Math.ceil(duration / windowSeconds);
  const buckets = Array.from({ length: windowCount }, (_, index) => ({
    start: index * windowSeconds,
    end: Math.min(duration, (index + 1) * windowSeconds),
    eventCount: 0,
    activeSeconds: 0,
    characterSeconds: 0,
    starts: [] as number[],
    ends: [] as number[],
  }));

  for (const event of events) {
    const clippedStart = Math.max(0, event.start);
    const clippedEnd = Math.min(duration, event.end);
    if (clippedEnd <= clippedStart) continue;

    const firstIndex = Math.floor(clippedStart / windowSeconds);
    const lastIndex = Math.min(
      windowCount - 1,
      Math.ceil(clippedEnd / windowSeconds) - 1,
    );
    for (let index = firstIndex; index <= lastIndex; index++) {
      const bucket = buckets[index];
      const start = Math.max(clippedStart, bucket.start);
      const end = Math.min(clippedEnd, bucket.end);
      if (end <= start) continue;
      bucket.eventCount += 1;
      bucket.activeSeconds += end - start;
      bucket.characterSeconds += (end - start) * event.characters;
      bucket.starts.push(start);
      bucket.ends.push(end);
    }
  }

  return buckets.map((bucket) => {
    // Sort primitive timestamps separately to avoid allocating two event
    // objects per event/window overlap. Merge them with end timestamps first
    // on ties, preserving the half-open interval concurrency semantics.
    bucket.starts.sort((a, b) => a - b);
    bucket.ends.sort((a, b) => a - b);
    let startIndex = 0;
    let endIndex = 0;
    let active = 0;
    let maxActive = 0;
    while (startIndex < bucket.starts.length || endIndex < bucket.ends.length) {
      if (
        endIndex < bucket.ends.length &&
        (startIndex >= bucket.starts.length ||
          bucket.ends[endIndex] <= bucket.starts[startIndex])
      ) {
        active -= 1;
        endIndex += 1;
      } else {
        active += 1;
        startIndex += 1;
      }
      if (active > maxActive) maxActive = active;
    }

    const windowDuration = bucket.end - bucket.start;
    return {
      start: bucket.start,
      end: bucket.end,
      workload: {
        eventCount: bucket.eventCount,
        avgActive: bucket.activeSeconds / windowDuration,
        maxActive,
        charSecPerSec: bucket.characterSeconds / windowDuration,
        characterSeconds: bucket.characterSeconds,
      },
    };
  });
}

/**
 * 按固定时间窗统计 ASS 负载。最后一个窗口允许短于 windowSeconds。
 * 与全片平均值不同，该结果可暴露局部弹幕峰值；只用于分析/调度评估。
 */
export function analyzeAssWorkloadWindows(
  assContent: string,
  duration: number,
  windowSeconds = 30,
): AssWorkloadWindow[] {
  return analyzeAssWorkloadWindowsFromEvents(
    parseAssDialogues(assContent),
    duration,
    windowSeconds,
  );
}

/**
 * 同时计算总体负载与固定窗口负载，共用一次 ASS Dialogue 解析。
 * 适用于需要两种统计结果的调度准备阶段，避免重复解析大型 ASS 文件。
 */
export function analyzeAssWorkloadAndWindows(
  assContent: string,
  duration: number,
  windowSeconds = 30,
): { workload: AssWorkload; windows: AssWorkloadWindow[] } {
  const events = parseAssDialogues(assContent);
  return {
    workload: analyzeAssWorkloadFromEvents(events, duration),
    windows: analyzeAssWorkloadWindowsFromEvents(events, duration, windowSeconds),
  };
}

/**
 * 解析 `ffprobe ... -show_entries frame=best_effort_timestamp_time -of csv=p=0` 的输出。
 *
 * 兼容：
 * - LF / CRLF 换行、空行、首尾空白；
 * - 带逗号的 CSV 行（如 `0.000000,` 或 `frame,0.000000`）：取该行第一个有限数值；
 * - `N/A` 等非数值行直接跳过。
 *
 * @returns 升序且去重后的关键帧时间（秒）；非法输入返回空数组。
 */
export function parseKeyframeTimes(ffprobeStdout: string): number[] {
  if (typeof ffprobeStdout !== "string" || ffprobeStdout.length === 0) return [];

  const times: number[] = [];
  for (const rawLine of ffprobeStdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let value: number | null = null;
    for (const token of line.split(",")) {
      const trimmed = token.trim();
      if (!trimmed) continue;
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed)) {
        value = parsed;
        break;
      }
    }
    if (value !== null) times.push(value);
  }

  times.sort((a, b) => a - b);
  const unique: number[] = [];
  for (const time of times) {
    if (unique.length === 0 || time !== unique[unique.length - 1]) unique.push(time);
  }
  return unique;
}

/**
 * 根据关键帧时间规划并行渲染分段。
 *
 * 规则：
 * - 只考虑时间线范围内（不早于 0、不晚于 `duration`）的关键帧；`startTime` 之前更早的关键帧被忽略；
 * - 取第一个不早于 `startTime - 0.25s` 的关键帧作为锚点（首关键帧），它与 `startTime` 的绝对差
 *   必须 `<= 0.25s`，否则返回 null；
 * - 段数从 `min(maxSegments, 关键帧数 - 1)` 开始尝试；内部边界按“当前起点 + 剩余时长 / 剩余段数”
 *   取最近的关键帧（距离相同时取更早的），使各段尽量均匀；最后一段的结束时间恒为 `duration`；
 * - 任一段时长小于 `minSegmentDuration` 时减少段数重新规划；不足 2 段时返回 null。
 *
 * @returns 分段计划；输入非法、关键帧不足、首关键帧偏差过大或无法满足最小时长时返回 null。
 */
export function planParallelSegments(
  options: PlanParallelSegmentsOptions,
): ParallelSegments | null {
  if (!options || typeof options !== "object") return null;
  const { duration, startTime, keyframeTimes, maxSegments } = options;

  if (typeof duration !== "number" || !Number.isFinite(duration) || duration <= 0) return null;
  if (typeof startTime !== "number" || !Number.isFinite(startTime) || startTime < 0) return null;
  if (startTime >= duration) return null;
  if (typeof maxSegments !== "number" || !Number.isFinite(maxSegments)) return null;
  const segmentLimit = Math.floor(maxSegments);
  if (segmentLimit < 2) return null;
  if (!Array.isArray(keyframeTimes)) return null;

  const minSegmentDuration =
    typeof options.minSegmentDuration === "number" &&
    Number.isFinite(options.minSegmentDuration) &&
    options.minSegmentDuration >= 0
      ? options.minSegmentDuration
      : DEFAULT_MIN_SEGMENT_DURATION;

  // 清洗关键帧：只保留有限数值，升序并去除重复（含浮点噪声级别的重复）。
  const sorted = keyframeTimes
    .filter((time): time is number => typeof time === "number" && Number.isFinite(time))
    .sort((a, b) => a - b);
  const unique: number[] = [];
  for (const time of sorted) {
    if (unique.length === 0 || time - unique[unique.length - 1] > EPSILON) unique.push(time);
  }

  // 锚点：第一个落在 [max(0, startTime - 0.25), ...] 内的关键帧。
  const earliest = Math.max(0, startTime - KEYFRAME_TOLERANCE);
  const anchorIndex = unique.findIndex((time) => time >= earliest);
  if (anchorIndex === -1) return null;
  const anchor = unique[anchorIndex];
  if (Math.abs(anchor - startTime) > KEYFRAME_TOLERANCE + EPSILON) return null;
  if (anchor >= duration) return null;

  // 参与规划的关键帧（含恰好在 duration 处的关键帧）与可用作段起点的关键帧。
  const relevant = unique.filter((time) => time >= anchor && time <= duration);
  const candidates = relevant.filter((time) => time < duration);
  if (candidates.length === 0 || candidates[0] !== anchor) return null;

  // 段数上限：maxSegments、关键帧数 - 1、可用起点数三者的最小值。
  const maxSegmentCount = Math.min(
    segmentLimit,
    relevant.length - 1,
    candidates.length,
  );
  if (maxSegmentCount < 2) return null;

  // 从最多段数开始尝试，不满足最小时长就减少段数。
  for (let segmentCount = maxSegmentCount; segmentCount >= 2; segmentCount--) {
    const starts: number[] = [anchor];
    let previousIndex = 0;

    // 选取 segmentCount - 1 个内部起点（关键帧），使各段尽量均匀：
    // 每次以“当前起点 + 剩余时长 / 剩余段数”为目标时间，取最近的关键帧。
    for (let k = 1; k < segmentCount; k++) {
      const previousStart = starts[k - 1];
      const target = previousStart + (duration - previousStart) / (segmentCount - k + 1);
      // 给剩余的边界预留足够的关键帧。
      const maxIndex = candidates.length - (segmentCount - k);
      // candidates is sorted: locate the first keyframe at/after target,
      // then compare it with its predecessor. The bounded search preserves
      // the original earliest-keyframe tie break without scanning the range.
      let low = previousIndex + 1;
      let high = maxIndex + 1;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (candidates[middle] < target) low = middle + 1;
        else high = middle;
      }

      let bestIndex = low <= maxIndex ? low : maxIndex;
      const previousCandidateIndex = low - 1;
      if (previousCandidateIndex > previousIndex) {
        const bestDistance = Math.abs(candidates[bestIndex] - target);
        const previousDistance = Math.abs(candidates[previousCandidateIndex] - target);
        // Strictly closer replaces; ties (including EPSILON ties) keep the earlier keyframe.
        if (previousDistance <= bestDistance + EPSILON) {
          bestIndex = previousCandidateIndex;
        }
      }
      starts.push(candidates[bestIndex]);
      previousIndex = bestIndex;
    }

    const ends: number[] = [];
    const durations: number[] = [];
    for (let i = 0; i < segmentCount; i++) {
      const end = i === segmentCount - 1 ? duration : starts[i + 1];
      ends.push(end);
      durations.push(end - starts[i]);
    }

    if (durations.every((value) => value > 0 && value + EPSILON >= minSegmentDuration)) {
      return { starts, ends, durations };
    }
  }

  return null;
}


/**
 * 在保留关键帧边界的前提下，按 ASS 字符·秒负载分布规划分片。
 * 这是实验性规划器：调用方需显式选择；生产压制路径暂不启用。
 */
export function planParallelSegmentsByWorkload(
  options: PlanParallelSegmentsOptions,
  workloadWindows: AssWorkloadWindow[],
): ParallelSegments | null {
  const uniformPlan = planParallelSegments(options);
  if (!uniformPlan) return null;
  if (!Array.isArray(workloadWindows) || workloadWindows.length === 0) return uniformPlan;

  const duration = options.duration;
  const startTime = options.startTime;
  const segmentCount = uniformPlan.starts.length;
  const minSegmentDuration =
    typeof options.minSegmentDuration === "number" &&
    Number.isFinite(options.minSegmentDuration) &&
    options.minSegmentDuration >= 0
      ? options.minSegmentDuration
      : DEFAULT_MIN_SEGMENT_DURATION;

  const windows = workloadWindows
    .filter(
      (item) =>
        item &&
        Number.isFinite(item.start) &&
        Number.isFinite(item.end) &&
        item.end > item.start &&
        item.workload &&
        Number.isFinite(item.workload.charSecPerSec) &&
        item.workload.charSecPerSec >= 0,
    )
    .map((item) => ({
      start: Math.max(startTime, item.start),
      end: Math.min(duration, item.end),
      rate: item.workload.charSecPerSec,
    }))
    .filter((item) => item.end > item.start)
    .sort((a, b) => a.start - b.start);

  // Cumulative work assumes disjoint windows. Overlap is ambiguous, so retain
  // the deterministic uniform plan rather than silently double-counting.
  for (let index = 1; index < windows.length; index++) {
    if (windows[index].start < windows[index - 1].end - EPSILON) return uniformPlan;
  }

  const prefixWork: number[] = [];
  let totalWork = 0;
  for (const window of windows) {
    prefixWork.push(totalWork);
    totalWork += (window.end - window.start) * window.rate;
  }
  if (!Number.isFinite(totalWork) || totalWork <= EPSILON) return uniformPlan;

  const workAt = (time: number): number => {
    let low = 0;
    let high = windows.length - 1;
    let found = -1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      if (windows[middle].start <= time) {
        found = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    if (found < 0) return 0;
    const window = windows[found];
    const elapsed = Math.max(0, Math.min(time, window.end) - window.start);
    return prefixWork[found] + elapsed * window.rate;
  };

  const keyframes = options.keyframeTimes
    .filter(
      (time): time is number =>
        typeof time === "number" &&
        Number.isFinite(time) &&
        time >= startTime - KEYFRAME_TOLERANCE &&
        time < duration,
    )
    .sort((a, b) => a - b)
    .filter((time, index, values) => index === 0 || time - values[index - 1] > EPSILON);
  const anchorIndex = keyframes.findIndex(
    (time) => Math.abs(time - startTime) <= KEYFRAME_TOLERANCE + EPSILON,
  );
  if (anchorIndex < 0) return uniformPlan;
  const candidates = keyframes.slice(anchorIndex);
  if (candidates.length < segmentCount) return uniformPlan;

  const workValues = candidates.map(workAt);
  const lastCandidate = candidates.length - 1;

  // For a proposed maximum segment workload, determine whether exactly
  // segmentCount keyframe-aligned segments can be formed. Both lower bounds
  // move monotonically with candidate time/work, making each pass O(N).
  const partition = (maxWork: number, keepPredecessors = false) => {
    let reachable = new Uint8Array(candidates.length);
    reachable[0] = 1;
    const predecessorLayers: Int32Array[] = [];

    for (let layer = 1; layer < segmentCount; layer++) {
      const next = new Uint8Array(candidates.length);
      const predecessors = keepPredecessors ? new Int32Array(candidates.length) : null;
      if (predecessors) predecessors.fill(-1);
      const reachablePrefix = new Int32Array(candidates.length + 1);
      const reachableIndices: number[] = [];
      for (let index = 0; index < candidates.length; index++) {
        reachablePrefix[index + 1] = reachablePrefix[index] + reachable[index];
        if (reachable[index]) reachableIndices.push(index);
      }

      let minWorkIndex = 0;
      let maxTimeExclusive = 0;
      for (let endIndex = 1; endIndex <= lastCandidate; endIndex++) {
        while (
          minWorkIndex < endIndex &&
          workValues[endIndex] - workValues[minWorkIndex] > maxWork + EPSILON
        ) {
          minWorkIndex++;
        }
        const earliestStart = candidates[endIndex] - minSegmentDuration + EPSILON;
        while (
          maxTimeExclusive < endIndex &&
          candidates[maxTimeExclusive] <= earliestStart
        ) {
          maxTimeExclusive++;
        }
        const upperIndex = Math.min(endIndex - 1, maxTimeExclusive - 1);
        if (
          minWorkIndex > upperIndex ||
          reachablePrefix[upperIndex + 1] === reachablePrefix[minWorkIndex]
        ) {
          continue;
        }
        next[endIndex] = 1;
        if (predecessors) {
          const targetWork = (totalWork * (layer - 1)) / segmentCount;
          // Search the sorted reachable indices instead of scanning every
          // possible predecessor for every end keyframe (avoids O(N²) rebuild).
          let rangeStart = 0;
          let rangeEnd = reachableIndices.length;
          while (rangeStart < rangeEnd) {
            const middle = (rangeStart + rangeEnd) >>> 1;
            if (reachableIndices[middle] < minWorkIndex) rangeStart = middle + 1;
            else rangeEnd = middle;
          }
          let rangeStop = rangeStart;
          while (
            rangeStop < reachableIndices.length &&
            reachableIndices[rangeStop] <= upperIndex
          ) {
            rangeStop++;
          }
          let lower = rangeStart;
          let upper = rangeStop;
          while (lower < upper) {
            const middle = (lower + upper) >>> 1;
            if (workValues[reachableIndices[middle]] < targetWork) lower = middle + 1;
            else upper = middle;
          }
          let selected = -1;
          let selectedDistance = Number.POSITIVE_INFINITY;
          for (const position of [lower - 1, lower]) {
            if (position < rangeStart || position >= rangeStop) continue;
            const index = reachableIndices[position];
            const distance = Math.abs(workValues[index] - targetWork);
            if (distance < selectedDistance - EPSILON) {
              selected = index;
              selectedDistance = distance;
            }
          }
          predecessors[endIndex] = selected;
        }
      }
      reachable = next;
      if (predecessors) predecessorLayers.push(predecessors);
    }

    let minFinalStart = 0;
    while (
      minFinalStart <= lastCandidate &&
      totalWork - workValues[minFinalStart] > maxWork + EPSILON
    ) {
      minFinalStart++;
    }
    let maxFinalStartExclusive = 0;
    const latestFinalStart = duration - minSegmentDuration + EPSILON;
    while (
      maxFinalStartExclusive <= lastCandidate &&
      candidates[maxFinalStartExclusive] <= latestFinalStart
    ) {
      maxFinalStartExclusive++;
    }
    const upperFinalStart = Math.min(lastCandidate, maxFinalStartExclusive - 1);
    if (minFinalStart > upperFinalStart) {
      return { feasible: false, predecessorLayers, finalIndex: -1 };
    }

    const targetFinalWork = (totalWork * (segmentCount - 1)) / segmentCount;
    let finalIndex = -1;
    let finalDistance = Number.POSITIVE_INFINITY;
    for (let index = minFinalStart; index <= upperFinalStart; index++) {
      if (!reachable[index]) continue;
      const distance = Math.abs(workValues[index] - targetFinalWork);
      if (distance < finalDistance - EPSILON) {
        finalIndex = index;
        finalDistance = distance;
      }
    }
    return { feasible: finalIndex >= 0, predecessorLayers, finalIndex };
  };

  // Minimize the slowest estimated segment, rather than greedily placing each
  // boundary near an independent equal-work quantile. A locally nearest cut
  // can consume the only useful keyframe and leave a much heavier final segment.
  let low = 0;
  let high = totalWork;
  if (!partition(high).feasible) return uniformPlan;
  for (let iteration = 0; iteration < 42; iteration++) {
    const middle = (low + high) / 2;
    if (partition(middle).feasible) high = middle;
    else low = middle;
  }

  const result = partition(high + EPSILON * 4, true);
  if (!result.feasible || result.finalIndex < 0) return uniformPlan;
  const selectedBoundaries = [result.finalIndex];
  let currentIndex = result.finalIndex;
  // The initial candidate (index 0) is the fixed timeline origin, not an
  // additional cut. Reconstruct only the segment boundaries after it.
  for (let layer = segmentCount - 1; layer >= 2; layer--) {
    currentIndex = result.predecessorLayers[layer - 1][currentIndex];
    if (currentIndex <= 0) return uniformPlan;
    selectedBoundaries.push(currentIndex);
  }
  selectedBoundaries.reverse();
  const starts = [candidates[0], ...selectedBoundaries.map((index) => candidates[index])];
  const ends = starts.map((_, index) =>
    index === segmentCount - 1 ? duration : starts[index + 1],
  );
  const durations = ends.map((end, index) => end - starts[index]);
  if (
    durations.length !== segmentCount ||
    durations.some((value) => value <= 0 || value + EPSILON < minSegmentDuration)
  ) {
    return uniformPlan;
  }
  return { starts, ends, durations };
}
