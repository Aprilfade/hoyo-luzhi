import { describe, expect, it } from "vitest";
import { parseFFmpegBenchmarkStats } from "../../src/task/ffmpegBenchmark.js";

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
    expect(parseFFmpegBenchmarkStats("bench: utime=NaNs stime=0s rtime=1s\nbench: maxrss=-1kB")).toEqual({\n      cpuUserSeconds: null,\n      cpuSystemSeconds: 0,\n      realSeconds: 1,\n      maxRssKb: null,\n    });
  });
});
