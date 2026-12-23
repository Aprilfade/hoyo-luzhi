import { describe, expect, it } from "vitest";
import { summarizeWorkerWorkloadCorrelation } from "./workerWorkloadCorrelation.js";
import {
  analyzeAssWorkload,
  analyzeAssWorkloadAndWindows,
  analyzeAssWorkloadWindows,
  parseKeyframeTimes,
  planParallelSegments,
  planParallelSegmentsByWorkload,
} from "../../src/task/parallelBurn.js";
import type {
  AssWorkload,
  ParallelSegments,
  PlanParallelSegmentsOptions,
} from "../../src/task/parallelBurn.js";

const ZERO_WORKLOAD: AssWorkload = {
  eventCount: 0,
  avgActive: 0,
  maxActive: 0,
  charSecPerSec: 0,
  characterSeconds: 0,
};

const ASS_FORMAT =
  "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text";

/**
 * 综合样例（CRLF + BOM + 注释行 + 标签内逗号 + 文本内逗号 + 转义 + emoji + 空文本事件）：
 * - E1 [0.00, 2.00] "{\pos(960,50)\fs40}Hello, world!"      -> 13 字符，2.0s
 * - E2 [1.00, 3.00] "{\c&HFFFFFF&}你好世界"                  -> 4 字符，2.0s
 * - Comment 行不计入
 * - E3 [3.00, 5.00] "Hello\NWorld\h!"                        -> 11 字符，2.0s
 * - E4 [6.00, 7.00] "{\pos(1,1)}"                            -> 0 字符，1.0s
 * - E5 [0.00, 1.50] "😀好 a\n!"                               -> 5 字符（按码点），1.5s
 * 时间窗 [0, 7]：Σ时长 = 8.5，avgActive = 8.5/7，maxActive = 3，
 * characterSeconds = 13*2 + 4*2 + 11*2 + 0 + 5*1.5 = 63.5。
 */
const SAMPLE_ASS = [
  "\uFEFF[Script Info]",
  "ScriptType: v4.00+",
  "",
  "[V4+ Styles]",
  "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
  "Style: Default,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,10,1",
  "",
  "[Events]",
  ASS_FORMAT,
  "Dialogue: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,{\\pos(960,50)\\fs40}Hello, world!",
  "Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,{\\c&HFFFFFF&}你好世界",
  "Comment: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,,这是注释不算",
  "Dialogue: 0,0:00:03.00,0:00:05.00,Default,,0,0,0,,Hello\\NWorld\\h!",
  "Dialogue: 0,0:00:06.00,0:00:07.00,Default,,0,0,0,,{\\pos(1,1)}",
  "Dialogue: 1,0:00:00.00,0:00:01.50,Default,,0,0,0,,😀好 a\\n!",
  "",
].join("\r\n");

describe("analyzeAssWorkload", () => {
  it("剥离 ASS 标签与换行转义后统计可见字符，并计算并发与字符密度", () => {
    const workload = analyzeAssWorkload(SAMPLE_ASS);

    expect(workload.eventCount).toBe(5);
    expect(workload.maxActive).toBe(3);
    expect(workload.characterSeconds).toBe(63.5);
    // 未传 duration 时时间窗取最后一个事件的结束时间（7s）
    expect(workload.avgActive).toBeCloseTo(8.5 / 7, 10);
    expect(workload.charSecPerSec).toBeCloseTo(63.5 / 7, 10);
  });

  it("传入比所有弹幕都长的 duration 时按 duration 归一化（不按最后事件结束时间）", () => {
    const workload = analyzeAssWorkload(SAMPLE_ASS, 14);

    expect(workload.eventCount).toBe(5);
    expect(workload.maxActive).toBe(3);
    expect(workload.characterSeconds).toBe(63.5);
    expect(workload.avgActive).toBeCloseTo(8.5 / 14, 10);
    expect(workload.charSecPerSec).toBeCloseTo(63.5 / 14, 10);
  });

  it("传入 duration 时裁剪跨越结尾的事件，并忽略完全落在窗口外的事件", () => {
    // 时间窗 [0, 6]：
    // A [1,5] "AB"     -> 裁剪后 [1,5]，2 字符，4s -> 8 字符·秒
    // B [4,9] "CDEF"   -> 裁剪后 [4,6]，4 字符，2s -> 8 字符·秒
    // C [12,15] "XYZ"  -> 完全在窗口外，忽略
    // D [5,8] "QQ"     -> 裁剪后 [5,6]，2 字符，1s -> 2 字符·秒
    // E [0,6] "R"      -> 完整保留 [0,6]，1 字符，6s -> 6 字符·秒
    const clipAss = [
      "[Events]",
      ASS_FORMAT,
      "Dialogue: 0,0:00:01.00,0:00:05.00,Default,,0,0,0,,AB",
      "Dialogue: 0,0:00:04.00,0:00:09.00,Default,,0,0,0,,CDEF",
      "Dialogue: 0,0:00:12.00,0:00:15.00,Default,,0,0,0,,XYZ",
      "Dialogue: 0,0:00:05.00,0:00:08.00,Default,,0,0,0,,QQ",
      "Dialogue: 0,0:00:00.00,0:00:06.00,Default,,0,0,0,,R",
    ].join("\n");

    const workload = analyzeAssWorkload(clipAss, 6);

    expect(workload.eventCount).toBe(4);
    // 活跃时长合计 6 + 4 + 2 + 1 = 13
    expect(workload.avgActive).toBeCloseTo(13 / 6, 10);
    // 峰值出现在 [4,5] 与 [5,6]：E+A+B / E+B+D 同时活跃，均为 3
    expect(workload.maxActive).toBe(3);
    expect(workload.characterSeconds).toBe(24);
    expect(workload.charSecPerSec).toBe(4);
  });

  it("跳过大量非事件 ASS 行时仍只统计 Dialogue", () => {
    const lines = [
      "[Script Info]",
      "Title: Dense fixture metadata",
      "ScriptType: v4.00+",
      "WrapStyle: 2",
      "[V4+ Styles]",
      "Format: Name, Fontname, Fontsize, PrimaryColour, Bold",
      "Style: Default,Arial,24,&H00FFFFFF,0",
      "[Events]",
      ASS_FORMAT,
    ];
    for (let index = 0; index < 5_000; index += 1) {
      lines.push("Comment: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,ignored");
    }
    lines.push("Dialogue: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,visible");

    expect(analyzeAssWorkload(lines.join("\n"))).toEqual({
      eventCount: 1,
      avgActive: 1,
      maxActive: 1,
      charSecPerSec: 3.5,
      characterSeconds: 7,
    });
  });
  it("ASS 时间戳扫描保留 1–3 位小数语义并拒绝超长小数", () => {
    const ass = [
      "[Events]",
      ASS_FORMAT,
      "Dialogue: 0, 0:00:00.1 ,0:00:00.2,Default,,0,0,0,,A",
      "Dialogue: 0,0:00:00.12,0:00:00.123,Default,,0,0,0,,B",
      "Dialogue: 0,0:00:00.123,0:00:00.223,Default,,0,0,0,,C",
      "Dialogue: 0,0:00:00.0001,0:00:00.5000,Default,,0,0,0,,INVALID",
    ].join("\n");

    const workload = analyzeAssWorkload(ass, 1);
    expect(workload.eventCount).toBe(3);
    expect(workload.maxActive).toBe(2);
    expect(workload.characterSeconds).toBeCloseTo(0.203, 10);
    expect(workload.avgActive).toBeCloseTo(0.203, 10);
  });
  it("恰好结束于 duration 的事件保留，恰好从 duration 开始的事件忽略", () => {
    const boundaryAss = [
      "[Events]",
      ASS_FORMAT,
      "Dialogue: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,,A",
      "Dialogue: 0,0:00:05.00,0:00:10.00,Default,,0,0,0,,BB",
    ].join("\n");

    const clipped = analyzeAssWorkload(boundaryAss, 5);
    expect(clipped).toEqual({
      eventCount: 1,
      avgActive: 1,
      maxActive: 1,
      charSecPerSec: 1,
      characterSeconds: 5,
    });

    // 不传 duration：两个事件都保留；在 t=5 处首尾相接，不算并发重叠
    const full = analyzeAssWorkload(boundaryAss);
    expect(full.eventCount).toBe(2);
    expect(full.maxActive).toBe(1);
    expect(full.avgActive).toBe(1);
    expect(full.characterSeconds).toBe(15);
    expect(full.charSecPerSec).toBe(1.5);
  });

  it("大量首尾相接的事件不会因扫描线优化产生虚假并发", () => {
    const lines = ["[Events]", ASS_FORMAT];
    const eventCount = 2_000;
    const formatTime = (seconds: number) =>
      "0:" + String(Math.floor(seconds / 60)).padStart(2, "0") + ":" +
      String(seconds % 60).padStart(2, "0") + ".00";
    for (let index = 0; index < eventCount; index += 1) {
      lines.push(
        "Dialogue: 0," + formatTime(index) + "," + formatTime(index + 1) + ",Default,,0,0,0,,A",
      );
    }

    expect(analyzeAssWorkload(lines.join("\n"))).toEqual({
      eventCount,
      avgActive: 1,
      maxActive: 1,
      charSecPerSec: 1,
      characterSeconds: eventCount,
    });
  });
  it("活跃并发用扫描线计算：同一时刻先结束后开始，同时开始的事件正确累加", () => {
    // A [0,2]、B [1,3]、C [2,4] 各 1 字符；D [0,4] 1 字符。
    // A 在 t=2 结束、C 在 t=2 开始，二者不算重叠；D 全程存在。
    // 0-1: A,D = 2；1-2: A,B,D = 3；2-3: B,C,D = 3；3-4: C,D = 2 -> 峰值 3。
    const concurrentAss = [
      "[Events]",
      ASS_FORMAT,
      "Dialogue: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,A",
      "Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,B",
      "Dialogue: 0,0:00:02.00,0:00:04.00,Default,,0,0,0,,C",
      "Dialogue: 0,0:00:00.00,0:00:04.00,Default,,0,0,0,,D",
    ].join("\n");

    const workload = analyzeAssWorkload(concurrentAss);

    expect(workload.eventCount).toBe(4);
    // Σ时长 = 2 + 2 + 2 + 4 = 10，时间窗 4s
    expect(workload.avgActive).toBeCloseTo(10 / 4, 10);
    expect(workload.maxActive).toBe(3);
    expect(workload.characterSeconds).toBe(10);
    expect(workload.charSecPerSec).toBeCloseTo(10 / 4, 10);
  });

  it("兼容自定义 Format 列顺序、文本内逗号、小写 dialogue 与空文本行", () => {
    const customAss = [
      "[Events]",
      "Format: Layer, End, Start, Style, Text",
      "Dialogue: 0,0:00:04.00,0:00:01.00,Default,{\\pos(1,2)}A,B{C}D",
      "dialogue: 0,0:00:08.00,0:00:05.00,Default,EF",
    ].join("\n");

    // E1: [1,4] 文本 "A,B{C}D" -> 去标签后 "A,BD" 共 4 字符，3s -> 12 字符·秒
    // E2: [5,8] "EF" -> 2 字符，3s -> 6 字符·秒
    const workload = analyzeAssWorkload(customAss);

    expect(workload.eventCount).toBe(2);
    expect(workload.maxActive).toBe(1);
    expect(workload.avgActive).toBeCloseTo(6 / 8, 10);
    expect(workload.characterSeconds).toBe(18);
    expect(workload.charSecPerSec).toBeCloseTo(18 / 8, 10);
  });

  it("标签剥离与字符统计：\\N/\\n/\\h 不计、emoji 记 1 个码点、坏行与零时长/倒置事件被跳过", () => {
    const mixedAss = [
      "[Events]",
      ASS_FORMAT,
      // 去标签与 \N 后为 "第一行第二行！" = 7 字符，4s -> 28
      "Dialogue: 0,0:00:00.00,0:00:04.00,Default,,0,0,0,,{\\an8\\pos(100,200)}第一行\\N第二行{\\c&HFF0000&}！",
      "Dialogue: 0,0:00:00.00,0:00:00.00,Default,,0,0,0,,零时长应忽略",
      "Dialogue: 0,0:00:05.00,0:00:04.00,Default,,0,0,0,,倒置应忽略",
      "Dialogue: 0,bad-time,0:00:06.00,Default,,0,0,0,,坏时间应忽略",
      // 缺少 Text 列（末尾没有内容）：按空文本事件计入，4s + 6s 并发
      "Dialogue: 0,0:00:00.00,0:00:06.00,Default,,0,0,0,",
      // 去标签、\n 后为 "Hi 😀!" = 5 个码点（空格计入），6s -> 30
      "Dialogue: 0,0:00:00.00,0:00:06.00,Default,,0,0,0,,{\\pos(1,2)}Hi 😀!",
      "Comment: 0,0:00:00.00,0:00:06.00,Default,,0,0,0,,注释忽略",
    ].join("\n");

    const workload = analyzeAssWorkload(mixedAss);

    expect(workload.eventCount).toBe(3);
    // Σ时长 = 4 + 6 + 6 = 16，时间窗 6s；0-4 三条并发，4-6 两条 -> 峰值 3
    expect(workload.avgActive).toBeCloseTo(16 / 6, 10);
    expect(workload.maxActive).toBe(3);
    expect(workload.characterSeconds).toBe(58);
    expect(workload.charSecPerSec).toBeCloseTo(58 / 6, 10);
  });

  it("单次扫描字符时保持标签、转义、emoji 和未闭合标签的原有计数语义", () => {
    const ass = [
      "[Events]",
      ASS_FORMAT,
      "Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,A{tag}B\\N C\\nD\\hE\\x😀",
      "Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,A{unfinished",
    ].join("\n");

    const workload = analyzeAssWorkload(ass, 2);
    // First event: "AB CDE\\x😀" = 9 code points.
    // Second event: the unmatched opening brace is retained = 12 code points.
    expect(workload.eventCount).toBe(2);
    expect(workload.characterSeconds).toBe(21);
  });

  it("无效输入或无有效事件时返回全 0 的空统计", () => {
    expect(analyzeAssWorkload("")).toEqual(ZERO_WORKLOAD);
    expect(analyzeAssWorkload("   \r\n\r\n")).toEqual(ZERO_WORKLOAD);
    expect(analyzeAssWorkload(null as unknown as string)).toEqual(ZERO_WORKLOAD);
    expect(analyzeAssWorkload(undefined as unknown as string)).toEqual(ZERO_WORKLOAD);
    expect(
      analyzeAssWorkload("[Events]\nComment: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,,仅注释"),
    ).toEqual(ZERO_WORKLOAD);
    expect(
      analyzeAssWorkload("[Events]\nDialogue: 0,not-a-time,0:00:05.00,Default,,0,0,0,,坏数据"),
    ).toEqual(ZERO_WORKLOAD);

    // 显式传入非法 duration 时返回空统计
    expect(analyzeAssWorkload(SAMPLE_ASS, 0)).toEqual(ZERO_WORKLOAD);
    expect(analyzeAssWorkload(SAMPLE_ASS, -3)).toEqual(ZERO_WORKLOAD);
    expect(analyzeAssWorkload(SAMPLE_ASS, Number.NaN)).toEqual(ZERO_WORKLOAD);
    expect(analyzeAssWorkload(SAMPLE_ASS, Number.POSITIVE_INFINITY)).toEqual(ZERO_WORKLOAD);
  });
});

describe("analyzeAssWorkloadWindows", () => {
  it("computes whole-file and window summaries from the same parsed ASS events", () => {
    const ass = [
      "[Events]",
      ASS_FORMAT,
      "Dialogue: 0,0:00:00.00,0:00:12.00,Default,,0,0,0,,ABCD",
      "Dialogue: 0,0:00:08.00,0:00:20.00,Default,,0,0,0,,XYZ",
      "Dialogue: 0,0:00:18.00,0:00:25.00,Default,,0,0,0,,12345",
    ].join("\n");

    const combined = analyzeAssWorkloadAndWindows(ass, 25, 10);
    expect(combined.workload).toEqual(analyzeAssWorkload(ass, 25));
    expect(combined.windows).toEqual(analyzeAssWorkloadWindows(ass, 25, 10));
  });

  it("识别短时高峰，并正确计算末尾不足一个完整窗口的负载", () => {
    const ass = [
      "[Events]",
      ASS_FORMAT,
      "Dialogue: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,,AAAA",
      "Dialogue: 0,0:00:08.00,0:00:18.00,Default,,0,0,0,,BB",
      "Dialogue: 0,0:00:15.00,0:00:25.00,Default,,0,0,0,,C",
    ].join("\n");

    const windows = analyzeAssWorkloadWindows(ass, 25, 10);
    expect(windows).toHaveLength(3);
    expect(windows.map(({ start, end }) => [start, end])).toEqual([
      [0, 10],
      [10, 20],
      [20, 25],
    ]);

    expect(windows[0].workload).toEqual({
      eventCount: 2,
      avgActive: 0.7,
      maxActive: 1,
      charSecPerSec: 2.4,
      characterSeconds: 24,
    });
    expect(windows[1].workload).toEqual({
      eventCount: 2,
      avgActive: 1.3,
      maxActive: 2,
      charSecPerSec: 2.1,
      characterSeconds: 21,
    });
    expect(windows[2].workload).toEqual({
      eventCount: 1,
      avgActive: 1,
      maxActive: 1,
      charSecPerSec: 1,
      characterSeconds: 5,
    });
  });

  it("跨越切片边界的 ASS Dialogue 会完整计入边界两侧且不重复计时", () => {
    const ass = [
      "[Events]",
      ASS_FORMAT,
      "Dialogue: 0,0:00:09.00,0:00:11.00,Default,,0,0,0,,AB",
    ].join("\n");

    const windows = analyzeAssWorkloadWindows(ass, 20, 10);
    expect(windows).toHaveLength(2);
    expect(windows[0].workload).toEqual({
      eventCount: 1,
      avgActive: 0.1,
      maxActive: 1,
      charSecPerSec: 0.2,
      characterSeconds: 2,
    });
    expect(windows[1].workload).toEqual({
      eventCount: 1,
      avgActive: 0.1,
      maxActive: 1,
      charSecPerSec: 0.2,
      characterSeconds: 2,
    });
    expect(
      windows.reduce((sum, window) => sum + window.workload.characterSeconds, 0),
    ).toBe(4);
  });

  it("window sweep processes simultaneous ends before starts at equal timestamps", () => {
    const ass = [
      "[Events]",
      ASS_FORMAT,
      "Dialogue: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,,A",
      "Dialogue: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,,B",
      "Dialogue: 0,0:00:05.00,0:00:10.00,Default,,0,0,0,,C",
      "Dialogue: 0,0:00:05.00,0:00:10.00,Default,,0,0,0,,D",
      "Dialogue: 0,0:00:10.00,0:00:15.00,Default,,0,0,0,,E",
      "Dialogue: 0,0:00:10.00,0:00:15.00,Default,,0,0,0,,F",
    ].join("\n");

    const windows = analyzeAssWorkloadWindows(ass, 20, 10);
    expect(windows.map((window) => window.workload.maxActive)).toEqual([2, 2]);
    expect(windows.map((window) => window.workload.eventCount)).toEqual([4, 2]);
    expect(windows.map((window) => window.workload.characterSeconds)).toEqual([20, 10]);
  });

  it("空事件保留零负载窗口，并拒绝非法时间窗参数", () => {
    expect(analyzeAssWorkloadWindows("[Events]", 21, 10)).toEqual([
      { start: 0, end: 10, workload: ZERO_WORKLOAD },
      { start: 10, end: 20, workload: ZERO_WORKLOAD },
      { start: 20, end: 21, workload: ZERO_WORKLOAD },
    ]);
    expect(analyzeAssWorkloadWindows(SAMPLE_ASS, 0, 10)).toEqual([]);
    expect(analyzeAssWorkloadWindows(SAMPLE_ASS, 10, 0)).toEqual([]);
    expect(analyzeAssWorkloadWindows(SAMPLE_ASS, 10, Number.NaN)).toEqual([]);
  });
});

describe("parseKeyframeTimes", () => {
  it("解析标准 CSV 输出为升序、去重的秒数，兼容逗号、空行、CRLF、首尾空白与 N/A", () => {
    const stdout = [
      "",
      " 2.002000 ",
      "0.000000,",
      "",
      "frame,4.004000",
      "N/A",
      "1.001000",
      "2.002000",
      ",6.006000,side_data",
      "bogus",
      "\t",
      "10.010000\r",
    ].join("\r\n");

    expect(parseKeyframeTimes(stdout)).toEqual([0, 1.001, 2.002, 4.004, 6.006, 10.01]);
  });

  it("标准单列输出按数值升序排序（不按字符串字典序）", () => {
    const stdout = ["10.000000", "2.000000", "0.000000", "100.000000", "20.500000"].join("\n");
    expect(parseKeyframeTimes(stdout)).toEqual([0, 2, 10, 20.5, 100]);
  });

  it("兼容科学计数法与负数，过滤非有限值", () => {
    const stdout = ["-0.040000", "0.000000", "1e-3", "Infinity", "NaN", "inf", "0.024000"].join("\n");
    expect(parseKeyframeTimes(stdout)).toEqual([-0.04, 0, 0.001, 0.024]);
  });

  it("空输入或非法输入返回空数组", () => {
    expect(parseKeyframeTimes("")).toEqual([]);
    expect(parseKeyframeTimes("  \r\n\r\n\t")).toEqual([]);
    expect(parseKeyframeTimes("N/A\nbogus\n,\n")).toEqual([]);
    expect(parseKeyframeTimes(null as unknown as string)).toEqual([]);
    expect(parseKeyframeTimes(undefined as unknown as string)).toEqual([]);
  });
});

describe("planParallelSegmentsByWorkload", () => {
  it("moves keyframe boundaries toward dense ASS regions to balance estimated character work", () => {
    const options = {
      duration: 120,
      startTime: 0,
      keyframeTimes: Array.from({ length: 25 }, (_, index) => index * 5),
      maxSegments: 3,
      minSegmentDuration: 10,
    };
    const windows = [
      {
        start: 0,
        end: 30,
        workload: { ...ZERO_WORKLOAD, charSecPerSec: 10 },
      },
      {
        start: 30,
        end: 60,
        workload: { ...ZERO_WORKLOAD, charSecPerSec: 1 },
      },
      {
        start: 60,
        end: 120,
        workload: { ...ZERO_WORKLOAD, charSecPerSec: 1 },
      },
    ];

    const uniform = planParallelSegments(options);
    const balanced = planParallelSegmentsByWorkload(options, windows);

    expect(uniform?.starts).toEqual([0, 40, 80]);
    expect(balanced).toEqual({
      starts: [0, 15, 25],
      ends: [15, 25, 120],
      durations: [15, 10, 95],
    });
  });

  it("plans uniform segments over a large keyframe set with stable nearest-boundary selection", () => {
    const plan = planParallelSegments({
      duration: 10_000,
      startTime: 0,
      keyframeTimes: Array.from({ length: 20_001 }, (_, index) => index * 0.5),
      maxSegments: 8,
      minSegmentDuration: 10,
    });

    expect(plan).toEqual({
      starts: [0, 1_250, 2_500, 3_750, 5_000, 6_250, 7_500, 8_750],
      ends: [1_250, 2_500, 3_750, 5_000, 6_250, 7_500, 8_750, 10_000],
      durations: [1_250, 1_250, 1_250, 1_250, 1_250, 1_250, 1_250, 1_250],
    });
  });

  it("balances a large keyframe set without scanning every candidate for each boundary", () => {
    const options = {
      duration: 10_000,
      startTime: 0,
      keyframeTimes: Array.from({ length: 20_001 }, (_, index) => index * 0.5),
      maxSegments: 8,
      minSegmentDuration: 10,
    };
    const windows = [
      { start: 0, end: 2_000, workload: { ...ZERO_WORKLOAD, charSecPerSec: 10 } },
      { start: 2_000, end: 10_000, workload: { ...ZERO_WORKLOAD, charSecPerSec: 1 } },
    ];

    expect(planParallelSegmentsByWorkload(options, windows)).toEqual({
      starts: [0, 350, 700, 1_050, 1_400, 1_750, 3_000, 6_500],
      ends: [350, 700, 1_050, 1_400, 1_750, 3_000, 6_500, 10_000],
      durations: [350, 350, 350, 350, 350, 1_250, 3_500, 3_500],
    });
  });

  it("minimizes the slowest segment globally instead of committing to greedy quantile cuts", () => {
    const weights = [1, 10, 20, 20, 5, 0, 1, 20, 5, 1];
    const options = {
      duration: 50,
      startTime: 0,
      keyframeTimes: Array.from({ length: 11 }, (_, index) => index * 5),
      maxSegments: 4,
      minSegmentDuration: 5,
    };
    const windows = weights.map((weight, index) => ({
      start: index * 5,
      end: (index + 1) * 5,
      workload: { ...ZERO_WORKLOAD, charSecPerSec: weight / 5 },
    }));

    const balanced = planParallelSegmentsByWorkload(options, windows);
    expect(balanced).toEqual({
      starts: [0, 10, 15, 35],
      ends: [10, 15, 35, 50],
      durations: [10, 5, 20, 15],
    });

    const loads = balanced!.starts.map((start, index) => {
      const end = balanced!.ends[index];
      return windows
        .filter((window) => window.start < end && window.end > start)
        .reduce((sum, window) => {
          const overlap = Math.max(0, Math.min(end, window.end) - Math.max(start, window.start));
          return sum + overlap * window.workload.charSecPerSec;
        }, 0);
    });
    expect(Math.max(...loads)).toBeCloseTo(26, 8);
  });

  it("matches an exhaustive minimax oracle across irregular workload profiles", () => {
    const profiles = [
      { weights: [0, 9, 0, 12, 4, 1, 7, 0, 3], segmentCounts: [3, 4] },
      { weights: [4, 0, 0, 15, 1, 1, 0, 8, 0], segmentCounts: [2, 3, 4] },
      { weights: [1, 10, 20, 20, 5, 0, 1, 20, 5, 1], segmentCounts: [3, 4, 5] },
    ];

    for (const { weights, segmentCounts } of profiles) {
      const duration = weights.length;
      const windows = weights.map((weight, index) => ({
        start: index,
        end: index + 1,
        workload: { ...ZERO_WORKLOAD, charSecPerSec: weight },
      }));

      for (const segmentCount of segmentCounts) {
        const options = {
          duration,
          startTime: 0,
          keyframeTimes: Array.from({ length: duration + 1 }, (_, index) => index),
          maxSegments: segmentCount,
          minSegmentDuration: 1,
        };
        const plan = planParallelSegmentsByWorkload(options, windows);
        expect(plan).not.toBeNull();

        const actualLoads = plan!.starts.map((start, index) =>
          windows.reduce((sum, window) => {
            const overlap = Math.max(
              0,
              Math.min(plan!.ends[index], window.end) - Math.max(start, window.start),
            );
            return sum + overlap * window.workload.charSecPerSec;
          }, 0),
        );

        let optimalMaximum = Number.POSITIVE_INFINITY;
        const visit = (previousCut: number, cutsRemaining: number, cuts: number[]) => {
          if (cutsRemaining === 0) {
            const starts = [0, ...cuts];
            const ends = [...cuts, duration];
            const maximum = Math.max(
              ...starts.map((start, index) =>
                weights.slice(start, ends[index]).reduce((sum, weight) => sum + weight, 0),
              ),
            );
            optimalMaximum = Math.min(optimalMaximum, maximum);
            return;
          }
          for (let cut = previousCut + 1; cut <= duration - cutsRemaining; cut++) {
            visit(cut, cutsRemaining - 1, [...cuts, cut]);
          }
        };
        visit(0, segmentCount - 1, []);

        expect(plan!.starts).toHaveLength(segmentCount);
        expect(Math.max(...actualLoads)).toBeCloseTo(optimalMaximum, 8);
      }
    }
  });
  it("falls back to uniform planning when workload windows overlap", () => {
    const options = {
      duration: 120,
      startTime: 0,
      keyframeTimes: Array.from({ length: 25 }, (_, index) => index * 5),
      maxSegments: 3,
      minSegmentDuration: 10,
    };
    const uniform = planParallelSegments(options);
    const overlappingWindows = [
      { start: 0, end: 50, workload: { ...ZERO_WORKLOAD, charSecPerSec: 10 } },
      { start: 40, end: 80, workload: { ...ZERO_WORKLOAD, charSecPerSec: 1 } },
      { start: 80, end: 120, workload: { ...ZERO_WORKLOAD, charSecPerSec: 1 } },
    ];

    expect(planParallelSegmentsByWorkload(options, overlappingWindows)).toEqual(uniform);
  });

  it("falls back to uniform planning when workload is empty or zero", () => {
    const options = {
      duration: 120,
      startTime: 0,
      keyframeTimes: Array.from({ length: 25 }, (_, index) => index * 5),
      maxSegments: 3,
      minSegmentDuration: 10,
    };
    const uniform = planParallelSegments(options);
    expect(planParallelSegmentsByWorkload(options, [])).toEqual(uniform);
    expect(
      planParallelSegmentsByWorkload(options, [
        { start: 0, end: 120, workload: ZERO_WORKLOAD },
      ]),
    ).toEqual(uniform);
  });
});

describe("planParallelSegments", () => {
  const baseKeyframes = [0, 2, 4, 6, 8, 10, 12];

  it("在关键帧上均匀切段（3 段 / 2 段 / 长 GOP）", () => {
    const threeSegments = planParallelSegments({
      duration: 12,
      startTime: 0,
      keyframeTimes: baseKeyframes,
      maxSegments: 3,
      minSegmentDuration: 3,
    });
    expect(threeSegments).toEqual({
      starts: [0, 4, 8],
      ends: [4, 8, 12],
      durations: [4, 4, 4],
    });

    const twoSegments = planParallelSegments({
      duration: 12,
      startTime: 0,
      keyframeTimes: baseKeyframes,
      maxSegments: 2,
    });
    expect(twoSegments).toEqual({
      starts: [0, 6],
      ends: [6, 12],
      durations: [6, 6],
    });

    const longGop = planParallelSegments({
      duration: 100,
      startTime: 0,
      keyframeTimes: Array.from({ length: 11 }, (_, i) => i * 10),
      maxSegments: 5,
      minSegmentDuration: 3,
    });
    expect(longGop).toEqual({
      starts: [0, 20, 40, 60, 80],
      ends: [20, 40, 60, 80, 100],
      durations: [20, 20, 20, 20, 20],
    });
  });

  it("段数同时受 maxSegments 与“关键帧数 - 1”限制", () => {
    // 7 个关键帧：即便 maxSegments=10，也最多 6 段（关键帧数 - 1）
    const upToKeyframes = planParallelSegments({
      duration: 12,
      startTime: 0,
      keyframeTimes: baseKeyframes,
      maxSegments: 10,
      minSegmentDuration: 0,
    });
    expect(upToKeyframes).toEqual({
      starts: [0, 2, 4, 6, 8, 10],
      ends: [2, 4, 6, 8, 10, 12],
      durations: [2, 2, 2, 2, 2, 2],
    });

    const capped = planParallelSegments({
      duration: 12,
      startTime: 0,
      keyframeTimes: baseKeyframes,
      maxSegments: 4,
      minSegmentDuration: 0,
    });
    expect(capped).toEqual({
      starts: [0, 2, 6, 8],
      ends: [2, 6, 8, 12],
      durations: [2, 4, 2, 4],
    });
    expect(capped!.starts.length).toBe(4);
  });

  it("没有终点关键帧时最后一段延伸到 duration，并忽略 duration 之后的关键帧", () => {
    // 关键帧到 18s，但 duration=19s：最后一段 14s -> 19s
    const noEndKeyframe = planParallelSegments({
      duration: 19,
      startTime: 0,
      keyframeTimes: Array.from({ length: 10 }, (_, i) => i * 2),
      maxSegments: 4,
      minSegmentDuration: 3,
    });
    expect(noEndKeyframe).toEqual({
      starts: [0, 4, 8, 14],
      ends: [4, 8, 14, 19],
      durations: [4, 4, 6, 5],
    });

    // 12s、14s 处的关键帧超出 duration=10s，不参与规划
    const withExtraKeyframes = planParallelSegments({
      duration: 10,
      startTime: 0,
      keyframeTimes: [0, 2, 4, 6, 8, 10, 12, 14],
      maxSegments: 3,
      minSegmentDuration: 1,
    });
    expect(withExtraKeyframes).toEqual({
      starts: [0, 4, 6],
      ends: [4, 6, 10],
      durations: [4, 2, 4],
    });
  });

  it("关键帧不足或 maxSegments < 2 时返回 null", () => {
    expect(
      planParallelSegments({ duration: 10, startTime: 0, keyframeTimes: [], maxSegments: 4 }),
    ).toBeNull();
    expect(
      planParallelSegments({ duration: 10, startTime: 0, keyframeTimes: [0], maxSegments: 4 }),
    ).toBeNull();
    // 2 个关键帧最多只能形成 1 段，不构成并行计划
    expect(
      planParallelSegments({ duration: 10, startTime: 0, keyframeTimes: [0, 10], maxSegments: 4 }),
    ).toBeNull();
    expect(
      planParallelSegments({ duration: 10, startTime: 0, keyframeTimes: [0, 5], maxSegments: 4 }),
    ).toBeNull();
    expect(
      planParallelSegments({ duration: 20, startTime: 0, keyframeTimes: [20, 25], maxSegments: 4 }),
    ).toBeNull();

    expect(
      planParallelSegments({ duration: 20, startTime: 0, keyframeTimes: [0, 10, 20], maxSegments: 1 }),
    ).toBeNull();
    expect(
      planParallelSegments({ duration: 20, startTime: 0, keyframeTimes: [0, 10, 20], maxSegments: 0 }),
    ).toBeNull();
    expect(
      planParallelSegments({ duration: 20, startTime: 0, keyframeTimes: [0, 10, 20], maxSegments: -2 }),
    ).toBeNull();
    expect(
      planParallelSegments({
        duration: 20,
        startTime: 0,
        keyframeTimes: [0, 10, 20],
        maxSegments: Number.NaN,
      }),
    ).toBeNull();

    // 3 个等距关键帧且 maxSegments=2 是可行的最小情形
    expect(
      planParallelSegments({ duration: 20, startTime: 0, keyframeTimes: [0, 10, 20], maxSegments: 2 }),
    ).toEqual({ starts: [0, 10], ends: [10, 20], durations: [10, 10] });
  });

  it("首关键帧与 startTime 偏差超过 0.25s 返回 null；偏差恰为 0.25s 可用", () => {
    expect(
      planParallelSegments({
        duration: 20,
        startTime: 0,
        keyframeTimes: [0.26, 4, 8, 12, 16, 20],
        maxSegments: 4,
      }),
    ).toBeNull();
    expect(
      planParallelSegments({
        duration: 20,
        startTime: 0,
        keyframeTimes: [0.5, 5, 10, 15, 20],
        maxSegments: 4,
      }),
    ).toBeNull();
    // 0 号关键帧在 startTime 前 1s，超出容差；其后首个关键帧 5s 也离 1s 太远
    expect(
      planParallelSegments({
        duration: 20,
        startTime: 1,
        keyframeTimes: [0, 5, 10, 15, 20],
        maxSegments: 4,
      }),
    ).toBeNull();

    // 偏差恰好 0.25s：可用，starts[0] 就是该关键帧
    expect(
      planParallelSegments({
        duration: 20,
        startTime: 0,
        keyframeTimes: [0.25, 5, 10, 15, 20],
        maxSegments: 4,
        minSegmentDuration: 3,
      }),
    ).toEqual({
      starts: [0.25, 5, 10, 15],
      ends: [5, 10, 15, 20],
      durations: [4.75, 5, 5, 5],
    });

    // startTime 之前的关键帧被忽略，从 startTime 附近的关键帧开始
    expect(
      planParallelSegments({
        duration: 20,
        startTime: 10,
        keyframeTimes: [0, 5, 10, 15, 20],
        maxSegments: 2,
      }),
    ).toEqual({ starts: [10, 15], ends: [15, 20], durations: [5, 5] });

    // 锚点可略早于 startTime（差值 <= 0.25s）：startTime=0.2 时以 0s 关键帧为锚点
    expect(
      planParallelSegments({
        duration: 20,
        startTime: 0.2,
        keyframeTimes: [0, 4, 8, 12, 16, 20],
        maxSegments: 3,
        minSegmentDuration: 3,
      }),
    ).toEqual({
      starts: [0, 8, 12],
      ends: [8, 12, 20],
      durations: [8, 4, 8],
    });
  });

  it("段时长小于 minSegmentDuration 时减少段数重试，无法满足则返回 null", () => {
    // 4 段时最均匀也只能切成 2/4/2/4，2s < 默认 3s，自动降为 3 段 4/4/4
    const defaultMin = planParallelSegments({
      duration: 12,
      startTime: 0,
      keyframeTimes: baseKeyframes,
      maxSegments: 4,
    });
    expect(defaultMin).toEqual({
      starts: [0, 4, 8],
      ends: [4, 8, 12],
      durations: [4, 4, 4],
    });

    // 显式 minSegmentDuration=4：6 段、5 段、4 段均不满足，降为 3 段 4/4/4
    const largerMin = planParallelSegments({
      duration: 12,
      startTime: 0,
      keyframeTimes: baseKeyframes,
      maxSegments: 6,
      minSegmentDuration: 4,
    });
    expect(largerMin).toEqual({
      starts: [0, 4, 8],
      ends: [4, 8, 12],
      durations: [4, 4, 4],
    });

    // 首段过短（切成 1/3/3/3 不满足 3s）：从 4 段降到 3 段，得到 4/3/3
    const sparseHead = planParallelSegments({
      duration: 10,
      startTime: 0,
      keyframeTimes: [0, 1, 4, 7, 10],
      maxSegments: 4,
    });
    expect(sparseHead).toEqual({
      starts: [0, 4, 7],
      ends: [4, 7, 10],
      durations: [4, 3, 3],
    });

    // 关键帧太稀（只有 5/5）或 min 过大（最佳 6/6 < 7）：减到 2 段仍不满足则返回 null
    expect(
      planParallelSegments({
        duration: 10,
        startTime: 0,
        keyframeTimes: [0, 5, 10],
        maxSegments: 2,
        minSegmentDuration: 6,
      }),
    ).toBeNull();
    expect(
      planParallelSegments({
        duration: 12,
        startTime: 0,
        keyframeTimes: baseKeyframes,
        maxSegments: 4,
        minSegmentDuration: 7,
      }),
    ).toBeNull();

    // 最小值为 0 时允许任意正时长，6 段全部保留
    expect(
      planParallelSegments({
        duration: 12,
        startTime: 0,
        keyframeTimes: baseKeyframes,
        maxSegments: 6,
        minSegmentDuration: 0,
      }),
    ).toEqual({
      starts: [0, 2, 4, 6, 8, 10],
      ends: [2, 4, 6, 8, 10, 12],
      durations: [2, 2, 2, 2, 2, 2],
    });
  });

  it("忽略乱序、重复以及非有限的关键帧，且不修改入参数组", () => {
    const input = [12, 6, 0, 10, 2, 8, 4, 6, 0, Number.NaN, Number.POSITIVE_INFINITY];
    const snapshot = [...input];

    const plan = planParallelSegments({
      duration: 12,
      startTime: 0,
      keyframeTimes: input,
      maxSegments: 3,
    });

    expect(plan).toEqual({
      starts: [0, 4, 8],
      ends: [4, 8, 12],
      durations: [4, 4, 4],
    });
    expect(input).toEqual(snapshot);
  });

  it("非法入参返回 null；非法 minSegmentDuration 回退默认 3s，maxSegments 向下取整", () => {
    const valid: PlanParallelSegmentsOptions = {
      duration: 20,
      startTime: 0,
      keyframeTimes: [0, 5, 10, 15, 20],
      maxSegments: 3,
    };
    expect(planParallelSegments(valid)).toEqual({
      starts: [0, 5, 10],
      ends: [5, 10, 20],
      durations: [5, 5, 10],
    });

    expect(planParallelSegments(null as unknown as PlanParallelSegmentsOptions)).toBeNull();
    expect(planParallelSegments(undefined as unknown as PlanParallelSegmentsOptions)).toBeNull();
    expect(planParallelSegments({ ...valid, duration: 0 })).toBeNull();
    expect(planParallelSegments({ ...valid, duration: -1 })).toBeNull();
    expect(planParallelSegments({ ...valid, duration: Number.NaN })).toBeNull();
    expect(planParallelSegments({ ...valid, duration: Number.POSITIVE_INFINITY })).toBeNull();
    expect(planParallelSegments({ ...valid, startTime: -1 })).toBeNull();
    expect(planParallelSegments({ ...valid, startTime: Number.NaN })).toBeNull();
    expect(planParallelSegments({ ...valid, startTime: 20 })).toBeNull();
    expect(planParallelSegments({ ...valid, startTime: 30 })).toBeNull();
    expect(
      planParallelSegments({ ...valid, keyframeTimes: null as unknown as number[] }),
    ).toBeNull();

    const base12 = {
      duration: 12,
      startTime: 0,
      keyframeTimes: baseKeyframes,
      maxSegments: 4,
    };
    // 负数和 NaN 的 minSegmentDuration 回退到默认 3s -> 3 段
    expect(planParallelSegments({ ...base12, minSegmentDuration: -5 })).toEqual({
      starts: [0, 4, 8],
      ends: [4, 8, 12],
      durations: [4, 4, 4],
    });
    expect(planParallelSegments({ ...base12, minSegmentDuration: Number.NaN })).toEqual({
      starts: [0, 4, 8],
      ends: [4, 8, 12],
      durations: [4, 4, 4],
    });
    // maxSegments 向下取整：3.9 -> 最多 3 段
    expect(
      planParallelSegments({ ...base12, maxSegments: 3.9, minSegmentDuration: 0 }),
    ).toEqual({
      starts: [0, 4, 8],
      ends: [4, 8, 12],
      durations: [4, 4, 4],
    });
  });

  it("计划结构不变量：连续、关键帧对齐、最后一段到 duration、每段满足最小时长", () => {
    const cases: PlanParallelSegmentsOptions[] = [
      {
        duration: 12,
        startTime: 0,
        keyframeTimes: baseKeyframes,
        maxSegments: 4,
        minSegmentDuration: 3,
      },
      {
        duration: 19,
        startTime: 0,
        keyframeTimes: Array.from({ length: 10 }, (_, i) => i * 2),
        maxSegments: 5,
        minSegmentDuration: 3,
      },
      {
        duration: 100,
        startTime: 2,
        keyframeTimes: [2, 10, 20, 30, 45, 60, 80, 100],
        maxSegments: 4,
        minSegmentDuration: 5,
      },
      {
        duration: 30,
        startTime: 0,
        keyframeTimes: [0, 0.9, 2, 3.1, 5.5, 7, 10, 11.2, 15, 18, 20.5, 25, 30],
        maxSegments: 6,
        minSegmentDuration: 3,
      },
      {
        duration: 47.5,
        startTime: 0.1,
        keyframeTimes: [0.1, 3.2, 6.8, 11.4, 15.9, 21.7, 27.3, 33.8, 39.1, 44.6, 47.5],
        maxSegments: 7,
        minSegmentDuration: 2.5,
      },
    ];

    for (const options of cases) {
      const minSegmentDuration = options.minSegmentDuration!;
      const plan = planParallelSegments(options);
      expect(plan).not.toBeNull();
      const result = plan as ParallelSegments;
      const count = result.starts.length;

      expect(result.ends.length).toBe(count);
      expect(result.durations.length).toBe(count);

      const keyframes = [...new Set(options.keyframeTimes.filter((t) => Number.isFinite(t)))].sort(
        (a, b) => a - b,
      );
      const anchor = keyframes.find((t) => t >= Math.max(0, options.startTime - 0.25))!;
      expect(anchor).toBeDefined();
      expect(Math.abs(anchor - options.startTime)).toBeLessThanOrEqual(0.25 + 1e-9);

      const relevant = keyframes.filter((t) => t >= anchor && t <= options.duration);
      expect(result.starts[0]).toBe(anchor);
      expect(count).toBeGreaterThanOrEqual(2);
      expect(count).toBeLessThanOrEqual(options.maxSegments);
      expect(count).toBeLessThanOrEqual(relevant.length - 1);

      for (let i = 0; i < count; i++) {
        expect(keyframes).toContain(result.starts[i]);
        if (i > 0) expect(result.starts[i]).toBeGreaterThan(result.starts[i - 1]);
        expect(result.durations[i]).toBeCloseTo(result.ends[i] - result.starts[i], 9);
        expect(result.durations[i]).toBeGreaterThanOrEqual(minSegmentDuration - 1e-9);
        if (i < count - 1) expect(result.ends[i]).toBe(result.starts[i + 1]);
      }
      expect(result.ends[count - 1]).toBe(options.duration);

      const totalDuration = result.durations.reduce((sum, value) => sum + value, 0);
      expect(totalDuration).toBeCloseTo(options.duration - result.starts[0], 9);
    }
  });
});


describe("summarizeWorkerWorkloadCorrelation", () => {
  it("reports perfect positive correlation for aligned workload and elapsed observations", () => {
    const result = summarizeWorkerWorkloadCorrelation([
      { estimatedCharacterSeconds: 10, estimatedCharSecPerSec: 2, elapsedMs: 100, sourceDurationSeconds: 5 },
      { estimatedCharacterSeconds: 20, estimatedCharSecPerSec: 4, elapsedMs: 200, sourceDurationSeconds: 5 },
      { estimatedCharacterSeconds: 30, estimatedCharSecPerSec: 6, elapsedMs: 300, sourceDurationSeconds: 5 },
    ]);
    expect(result.sampleCount).toBe(3);
    expect(result.estimatedCharacterSecondsVsElapsedMs).toBe(1);
    expect(result.estimatedCharSecPerSecVsElapsedMsPerSourceSecond).toBe(1);
  });

  it("returns null when the sample is too small or either variable has no variance", () => {
    const tooSmall = summarizeWorkerWorkloadCorrelation([
      { estimatedCharacterSeconds: 10, estimatedCharSecPerSec: 2, elapsedMs: 100, sourceDurationSeconds: 5 },
    ]);
    expect(tooSmall.sampleCount).toBe(1);
    expect(tooSmall.estimatedCharacterSecondsVsElapsedMs).toBeNull();

    const noVariance = summarizeWorkerWorkloadCorrelation([
      { estimatedCharacterSeconds: 10, estimatedCharSecPerSec: 2, elapsedMs: 100, sourceDurationSeconds: 5 },
      { estimatedCharacterSeconds: 10, estimatedCharSecPerSec: 2, elapsedMs: 200, sourceDurationSeconds: 5 },
    ]);
    expect(noVariance.estimatedCharacterSecondsVsElapsedMs).toBeNull();
  });

  it("excludes invalid and non-positive timing observations", () => {
    const result = summarizeWorkerWorkloadCorrelation([
      { estimatedCharacterSeconds: 10, estimatedCharSecPerSec: 2, elapsedMs: 100, sourceDurationSeconds: 5 },
      { estimatedCharacterSeconds: 20, estimatedCharSecPerSec: 4, elapsedMs: 0, sourceDurationSeconds: 5 },
      { estimatedCharacterSeconds: Number.NaN, estimatedCharSecPerSec: 6, elapsedMs: 300, sourceDurationSeconds: 5 },
      { estimatedCharacterSeconds: 40, estimatedCharSecPerSec: 8, elapsedMs: 400, sourceDurationSeconds: 0 },
    ]);
    expect(result.sampleCount).toBe(1);
    expect(result.estimatedCharacterSecondsVsElapsedMs).toBeNull();
  });
});
