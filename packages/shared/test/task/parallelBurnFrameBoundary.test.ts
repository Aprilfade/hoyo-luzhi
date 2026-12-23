import { describe, expect, it } from "vitest";

import { planParallelSegments } from "../../src/task/parallelBurn.js";
import { buildParallelBurnWorkerBoundaryArgs } from "../../src/task/video.js";

const EPSILON = 1e-6;

/**
 * Model the presentation frames that a worker is expected to keep after the
 * boundary arguments produced by buildParallelBurnWorkerBoundaryArgs are
 * applied. All starts are keyframes, so -noaccurate_seek includes the start
 * keyframe; non-last workers stop at their next keyframe (-t), while the last
 * worker runs to EOF (no -t).
 */
function selectFramesForSegment(
  framePts: number[],
  start: number,
  end: number,
  isLast: boolean,
): number[] {
  return framePts.filter(
    (pts) => pts >= start - EPSILON && (isLast || pts < end - EPSILON),
  );
}

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

describe("parallel burn worker frame boundaries", () => {
  it("retains the start keyframe with -noaccurate_seek for non-zero input start", () => {
    // FFmpeg's accurate input seek (default with -copyts -start_at_zero)
    // dropped the keyframe at 789.133 (worker 7: 3334 instead of 3335 frames).
    const args = buildParallelBurnWorkerBoundaryArgs(789.133, 111.164, true);
    expect(args).toEqual(["-noaccurate_seek", "-ss", "789.133500"]);
    expect(args).not.toContain("-t");

    // A non-last worker keeps its explicit -t boundary after retaining the start.
    expect(buildParallelBurnWorkerBoundaryArgs(0.133, 114, false)).toEqual([
      "-noaccurate_seek",
      "-ss",
      "0.133500",
      "-t",
      "114.000",
    ]);
  });

  it("does not add a seek when the timeline starts at zero", () => {
    expect(buildParallelBurnWorkerBoundaryArgs(0, 114, false)).toEqual(["-t", "114.000"]);
    expect(buildParallelBurnWorkerBoundaryArgs(0.0005, 114, true)).toEqual([]);
  });

  it("targets just after a fractional keyframe so rounding cannot select the previous GOP", () => {
    // 29.97fps / non-integer timebase keyframe: old toFixed(3) could round
    // before the real keyframe; with -noaccurate_seek that would seek to the
    // previous GOP. The 6-decimal target is strictly after the keyframe.
    const start = 789.133333;
    const args = buildParallelBurnWorkerBoundaryArgs(start, 1.5, false);
    expect(args.slice(0, 3)).toEqual(["-noaccurate_seek", "-ss", "789.133833"]);
    expect(Number(args[2])).toBeGreaterThan(start);
    expect(Number(args[2]) - start).toBeLessThan(0.001);
    expect(args).toContain("-t");
  });

  it("retains the boundary keyframe of a B-frame GOP where DTS and PTS order differ", () => {
    // In the RTX 4060 fixture the keyframe at presentation time 789.133 has a
    // reordered DTS near 789.0, and the next presentation frame is 789.166667.
    // The planned start is the presentation keyframe PTS; noaccurate seek keeps
    // that keyframe instead of discarding the frame at the input seek point.
    const frames = [
      { dts: 789.0, pts: 789.133333 },
      { dts: 789.033333, pts: 789.166667 },
      { dts: 789.066667, pts: 789.2 },
      { dts: 900.033333, pts: 900.633333 },
    ];
    const gopStart = frames[0].pts;
    const args = buildParallelBurnWorkerBoundaryArgs(gopStart, 111.164, true);
    expect(args).toContain("-noaccurate_seek");
    expect(Number(args[2])).toBeGreaterThan(gopStart);
    expect(args).not.toContain("-t");
    const selected = selectFramesForSegment(
      frames.map((frame) => frame.pts),
      gopStart,
      900.297,
      true,
    );
    expect(selected[0]).toBe(gopStart);
    expect(selected).toEqual(frames.map((frame) => frame.pts));
  });

  it("keeps the last segment EOF-terminated when container duration is earlier than the last frame", () => {
    // Container duration 900.297 is 369ms earlier than the last presentation
    // frame end (900.666313); the last segment (start 789.133, planned 111.164)
    // must not receive -t, otherwise the trailing frames are cut off.
    const lastStart = 789.133;
    const containerDuration = 900.297;
    const lastWords = buildParallelBurnWorkerBoundaryArgs(
      lastStart,
      containerDuration - lastStart,
      true,
    );
    expect(lastWords).toEqual(["-noaccurate_seek", "-ss", "789.133500"]);
    expect(lastWords).not.toContain("-t");

    const tailFrames = [789.133, 789.166667, 900.2, 900.266667, 900.4, 900.633];
    // Even though 900.2/900.266667/900.4/900.633 are beyond the planned
    // container end, the last segment still includes every tail frame.
    const selected = selectFramesForSegment(
      tailFrames,
      lastStart,
      containerDuration,
      true,
    );
    expect(selected).toEqual(tailFrames);
  });

  it("allows a last segment with complete frames but less than one frame of planned duration", () => {
    // The planned remaining duration can be tiny (or the container duration can
    // exclude the trailing presentation interval); EOF termination keeps the
    // complete frames in that final segment.
    const args = buildParallelBurnWorkerBoundaryArgs(900.0, 0.001, true);
    expect(args).not.toContain("-t");
    const framePts = [899.966667, 900.0, 900.033334];
    expect(selectFramesForSegment(framePts, 900.0, 900.001, true)).toEqual([
      900.0,
      900.033334,
    ]);
  });

  it("covers all B-frame/fractional-timebase frames exactly once across all workers", () => {
    // 30000/1001 fps timestamps, with the real clip's irregular keyframe
    // spacing. The final frame is beyond the container duration, like the
    // RTX 4060 fixture; B-frame DTS reorder does not change presentation PTS.
    const firstPts = 0.133333;
    const frameInterval = 1001 / 30000;
    const framePts = Array.from({ length: 400 }, (_, index) =>
      round6(firstPts + index * frameInterval),
    );
    const keyframeTimes = [0, 100, 200, 300].map((index) => framePts[index]);
    const containerDuration = 13.0; // earlier than the last frame at ~13.4466s
    const plan = planParallelSegments({
      duration: containerDuration,
      startTime: firstPts,
      keyframeTimes,
      maxSegments: 3,
      minSegmentDuration: 1,
    });
    expect(plan).not.toBeNull();
    expect(plan!.starts[0]).toBe(firstPts);
    expect(plan!.ends[plan!.ends.length - 1]).toBe(containerDuration);
    expect(plan!.durations.reduce((sum, value) => sum + value, 0)).toBeCloseTo(
      containerDuration - firstPts,
      6,
    );

    const selected: number[] = [];
    for (let index = 0; index < plan!.starts.length; index++) {
      const start = plan!.starts[index];
      const end = plan!.ends[index];
      const isLast = index === plan!.starts.length - 1;
      const args = buildParallelBurnWorkerBoundaryArgs(
        start,
        plan!.durations[index],
        isLast,
      );
      expect(args).toContain("-noaccurate_seek");
      expect(args).toContain("-ss");
      expect(args.includes("-t")).toBe(!isLast);
      selected.push(...selectFramesForSegment(framePts, start, end, isLast));
    }

    expect(selected).toEqual(framePts);
    expect(new Set(selected).size).toBe(framePts.length);
    expect(selected.length).toBe(framePts.length);
    expect(selected.at(-1)).toBe(framePts.at(-1));
    expect(selected.some((pts) => pts > containerDuration)).toBe(true);
  });
});
