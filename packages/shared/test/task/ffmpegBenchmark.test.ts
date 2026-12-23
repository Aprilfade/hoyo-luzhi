import { describe, expect, it } from "vitest";
import {
  parseFFmpegBenchmarkStats,
  withFFmpegBenchmarkEnabled,
} from "../../src/task/ffmpegBenchmark.js";

describe("parseFFmpegBenchmarkStats", () => {
  it("parses CPU, wall-clock and peak RSS metrics", () => {
    expect(parseFFmpegBenchmarkStats(
      "frame=120\nbench: utime=1.250s stime=0.125s rtime=1.400s\nbench: maxrss=98304kB\n",
    )).toEqual({
      cpuUserSeconds: 1.25,
      cpuSystemSeconds: 0.125,
      realSeconds: 1.4,
      maxRssKb: 98304,
    });
  });

  it("parses Windows FFmpeg maxrss values reported in KiB", () => {
    expect(parseFFmpegBenchmarkStats("bench: maxrss=98304KiB")).toEqual({
      cpuUserSeconds: null,
      cpuSystemSeconds: null,
      realSeconds: null,
      maxRssKb: 98304,
    });
  });

  it("accepts partial benchmark summaries without inventing missing metrics", () => {
    expect(parseFFmpegBenchmarkStats("bench: utime=0.5s stime=0s rtime=0.6s")).toEqual({
      cpuUserSeconds: 0.5,
      cpuSystemSeconds: 0,
      realSeconds: 0.6,
      maxRssKb: null,
    });
  });

  it("returns null when FFmpeg benchmark output is absent", () => {
    expect(parseFFmpegBenchmarkStats("frame=120 fps=60 speed=2x")).toBeNull();
  });

  it("rejects malformed and non-finite metric values", () => {
    expect(parseFFmpegBenchmarkStats("bench: utime=NaNs stime=0s rtime=1s\nbench: maxrss=-1kB")).toEqual({
      cpuUserSeconds: null,
      cpuSystemSeconds: 0,
      realSeconds: 1,
      maxRssKb: null,
    });
  });
});


describe("withFFmpegBenchmarkEnabled", () => {
  it("raises -loglevel error to info so FFmpeg emits benchmark summaries", () => {
    expect(withFFmpegBenchmarkEnabled([
      "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:1",
    ])).toEqual([
      "-benchmark", "-hide_banner", "-loglevel", "info", "-nostats", "-progress", "pipe:1",
    ]);
  });

  it("preserves other log levels", () => {
    expect(withFFmpegBenchmarkEnabled(["-loglevel", "warning"])).toEqual([
      "-benchmark", "-loglevel", "warning",
    ]);
  });
});
