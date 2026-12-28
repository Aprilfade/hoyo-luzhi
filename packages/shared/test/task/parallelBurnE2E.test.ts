import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

import { appConfig } from "../../src/config.js";
import { APP_DEFAULT_CONFIG } from "../../src/enum.js";
import {
  analyzeAssWorkloadWindows,
  parseKeyframeTimes,
  planParallelSegments,
  planParallelSegmentsByWorkload,
} from "../../src/task/parallelBurn.js";
import { ParallelFFmpegTask } from "../../src/task/parallelTask.js";
import { mergeAssMp4, promiseTask } from "../../src/task/video.js";
import {
  summarizeWorkerWorkloadBalance,
  summarizeWorkerWorkloadCorrelation,
} from "./workerWorkloadCorrelation.js";
import * as utils from "../../src/utils/index.js";

/**
 * 手动运行的真实 FFmpeg 端到端测试（默认跳过，CI 不依赖 GPU）。
 *
 * 例：
 * BILI_E2E=1 BILI_E2E_VIDEO=... BILI_E2E_ASS=... BILI_E2E_HOT=... BILI_E2E_OUTPUT=... \
 * BILI_E2E_FFMPEG=... BILI_E2E_FFPROBE=... vitest run test/task/parallelBurnE2E.test.ts
 */
const enabled = process.env.BILI_E2E === "1";
const video = process.env.BILI_E2E_VIDEO ?? "";
const ass = process.env.BILI_E2E_ASS ?? "";
const hot = process.env.BILI_E2E_HOT || undefined;
const cudaAss = process.env.BILI_E2E_CUDA_ASS === "1";
const configuredMaxWorkers = Number(process.env.BILI_E2E_MAX_WORKERS ?? "4");
const benchmarkMaxWorkers =
  Number.isInteger(configuredMaxWorkers) && configuredMaxWorkers >= 2 && configuredMaxWorkers <= 10
    ? configuredMaxWorkers
    : 4;
const output = process.env.BILI_E2E_OUTPUT ?? "";
const ffmpegPath = process.env.BILI_E2E_FFMPEG ?? "";
const ffprobePath = process.env.BILI_E2E_FFPROBE ?? "";

// A full benchmark creates large encoded MP4s. Keep only iteration-1 files
// until SSIM comparisons finish, then remove the unique temp root. The hook
// also cleans up if a benchmark assertion or FFmpeg invocation fails midway.
const benchmarkTempRoots = new Set<string>();
afterAll(async () => {
  await Promise.all(
    [...benchmarkTempRoots].map((root) =>
      fs.promises.rm(root, { recursive: true, force: true }),
    ),
  );
}, 60_000);
const configuredEncoderThreads = Number(process.env.BILI_E2E_ENCODER_THREADS ?? "6");
const benchmarkEncoderThreads =
  Number.isInteger(configuredEncoderThreads) && configuredEncoderThreads >= 1 && configuredEncoderThreads <= 16
    ? configuredEncoderThreads
    : 6;
const benchmarkHardwareDecode = process.env.BILI_E2E_HARDWARE_DECODE === "1";
const parallelHardwareDecode = cudaAss || benchmarkHardwareDecode;
const configuredFilterComplexThreads = Number(process.env.BILI_E2E_FILTER_COMPLEX_THREADS ?? "0");
const benchmarkFilterComplexThreads =
  Number.isInteger(configuredFilterComplexThreads) &&
  configuredFilterComplexThreads >= 0 &&
  configuredFilterComplexThreads <= 32
    ? configuredFilterComplexThreads
    : 0;
const configuredMinSegmentSeconds = Number(process.env.BILI_E2E_MIN_SEGMENT_SECONDS ?? "3");
const benchmarkMinSegmentSeconds =
  Number.isFinite(configuredMinSegmentSeconds) &&
  configuredMinSegmentSeconds >= 1 &&
  configuredMinSegmentSeconds <= 60
    ? configuredMinSegmentSeconds
    : 3;

type ProbeStream = {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  duration?: string;
  start_time?: string;
  nb_read_frames?: string;
};

type ProbeResult = {
  format?: { duration?: string };
  streams?: ProbeStream[];
};

function probeMedia(filePath: string): {
  durationSeconds: number;
  video: {
    codec: string;
    width: number;
    height: number;
    frameCount: number;
    startTime: number;
    durationSeconds: number;
  };
  audio: Array<{ codec: string; startTime: number; durationSeconds: number }>;
} {
  const raw = execFileSync(
    ffprobePath,
    [
      "-v", "error",
      // Benchmark-only: use all codec threads so decoded-frame validation
      // does not become the wall-clock bottleneck. Assertions remain unchanged.
      "-threads", "16",
      "-count_frames",
      "-show_entries",
      "format=duration:stream=codec_type,codec_name,width,height,nb_read_frames,start_time,duration",
      "-of", "json",
      filePath,
    ],
    { encoding: "utf8", maxBuffer: 1024 * 1024 },
  );
  const parsed = JSON.parse(raw) as ProbeResult;
  const video = parsed.streams?.find((stream) => stream.codec_type === "video");
  const frameCount = Number(video?.nb_read_frames);
  if (!video?.codec_name || !video.width || !video.height ||
      !Number.isSafeInteger(frameCount) || frameCount <= 0) {
    throw new Error(`ffprobe found no complete video stream metadata or valid frame count: ${filePath}`);
  }
  const durationSeconds = Number(parsed.format?.duration);
  const videoDurationSeconds = Number(video.duration);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error(`ffprobe found invalid media duration: ${filePath}`);
  }
  if (!Number.isFinite(videoDurationSeconds) || videoDurationSeconds <= 0) {
    throw new Error(`ffprobe found invalid video stream duration: ${filePath}`);
  }
  const audio = (parsed.streams ?? [])
    .filter((stream) => stream.codec_type === "audio")
    .map((stream) => ({
      codec: stream.codec_name ?? "unknown",
      startTime: Number(stream.start_time ?? 0),
      durationSeconds: Number(stream.duration),
    }));
  if (audio.some((stream) => !Number.isFinite(stream.durationSeconds) || stream.durationSeconds <= 0)) {
    throw new Error(`ffprobe found invalid per-stream audio duration: ${filePath}`);
  }
  return {
    durationSeconds,
    video: {
      codec: video.codec_name,
      width: video.width,
      height: video.height,
      frameCount,
      startTime: Number(video.start_time ?? 0),
      durationSeconds: videoDurationSeconds,
    },
    audio,
  };
}

function probeKeyframes(filePath: string): number[] {
  const raw = execFileSync(
    ffprobePath,
    [
      "-v", "error",
      "-select_streams", "v:0",
      "-skip_frame", "nokey",
      "-show_entries", "frame=best_effort_timestamp_time",
      "-of", "csv=p=0",
      filePath,
    ],
    { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );
  return parseKeyframeTimes(raw);
}

function probePacketTiming(
  filePath: string,
  selector: string,
  streamLabel: string,
): Array<{ dts: number; duration: number | null }> {
  const raw = execFileSync(
    ffprobePath,
    [
      "-v", "error",
      "-select_streams", selector,
      "-show_entries", "packet=pts_time,dts_time,duration_time",
      "-of", "csv=p=0",
      filePath,
    ],
    { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );
  const packets = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [rawPts, rawDts, rawDuration] = line.split(",");
      const pts = Number(rawPts);
      const dts = Number(rawDts);
      const duration = rawDuration === undefined || rawDuration === "N/A"
        ? null
        : Number(rawDuration);
      return {
        pts,
        dts,
        duration: duration !== null && Number.isFinite(duration) && duration > 0
          ? duration
          : null,
      };
    });
  if (packets.length === 0 || packets.some((packet) => !Number.isFinite(packet.pts) || !Number.isFinite(packet.dts))) {
    throw new Error(`ffprobe found missing or invalid ${streamLabel} packet timing values: ${filePath}`);
  }
  for (let index = 1; index < packets.length; index++) {
    if (packets[index].dts <= packets[index - 1].dts) {
      throw new Error(
        `${streamLabel} packet DTS is not strictly increasing at packet ${index}: ${filePath}`,
      );
    }
  }
  return packets;
}

function getPacketPresentationEndTime(
  packets: Array<{ pts: number; duration: number | null }>,
  streamLabel: string,
): number {
  if (packets.length === 0 || packets.some((packet) =>
    !Number.isFinite(packet.pts) || packet.duration === null ||
    !Number.isFinite(packet.duration) || packet.duration <= 0
  )) {
    throw new Error("ffprobe found missing or invalid " + streamLabel + " presentation timing values");
  }
  return packets.reduce(
    (end, packet) => Math.max(end, packet.pts + (packet.duration ?? 0)),
    Number.NEGATIVE_INFINITY,
  );
}

describe("packet presentation timing", () => {
  it("uses the maximum PTS plus packet duration rather than demux-order DTS", () => {
    const reorderedBFramePackets = [
      { pts: 0.08, duration: 0.04 },
      { pts: 0, duration: 0.04 },
      { pts: 0.04, duration: 0.04 },
    ];
    expect(getPacketPresentationEndTime(reorderedBFramePackets, "video")).toBeCloseTo(0.12, 6);
  });

  it("preserves a real tail PTS gap when calculating presentation end", () => {
    const packets = [
      { pts: 900.4, duration: 0.133 },
      { pts: 900.633, duration: 0.033313 },
    ];
    expect(getPacketPresentationEndTime(packets, "video")).toBeCloseTo(900.666313, 6);
  });

  it("compares source and output audio/video presentation offsets within the unchanged tolerance", () => {
    const sourceVideoEnd = getPacketPresentationEndTime(
      [{ pts: 900.633, duration: 0.033313 }],
      "source video",
    );
    const sourceAudioEnd = getPacketPresentationEndTime(
      [{ pts: 900.117, duration: 0.021333 }],
      "source audio",
    );
    const outputVideoEnd = getPacketPresentationEndTime(
      [{ pts: 900.633008, duration: 0.033333 }],
      "output video",
    );
    const outputAudioEnd = getPacketPresentationEndTime(
      [{ pts: 900.115, duration: 0.021333 }],
      "output audio",
    );
    const sourceOffset = sourceAudioEnd - sourceVideoEnd;
    const outputOffset = outputAudioEnd - outputVideoEnd;

    expect(Math.abs(outputOffset - sourceOffset)).toBeLessThanOrEqual(0.25);
    expect(Math.abs(outputOffset - sourceOffset)).toBeCloseTo(0.002028, 5);
  });

  it("rejects packet streams without presentation timestamps or durations", () => {
    expect(() => getPacketPresentationEndTime(
      [{ pts: 1, duration: null }],
      "audio",
    )).toThrow(/missing or invalid audio presentation timing/);
  });
});

function summarizeSegmentWork(
  starts: number[],
  ends: number[],
  windows: ReturnType<typeof analyzeAssWorkloadWindows>,
) {
  const loads = starts.map((start, index) =>
    windows.reduce((sum, window) => {
      const overlap = Math.max(0, Math.min(ends[index], window.end) - Math.max(start, window.start));
      return sum + overlap * window.workload.charSecPerSec;
    }, 0),
  );
  const mean = loads.reduce((sum, value) => sum + value, 0) / Math.max(1, loads.length);
  const variance = loads.reduce((sum, value) => sum + (value - mean) ** 2, 0) /
    Math.max(1, loads.length);
  const nonZero = loads.filter((value) => value > 0);
  return {
    segmentLoads: loads,
    meanLoad: mean,
    coefficientOfVariation: mean > 0 ? Math.sqrt(variance) / mean : 0,
    maxToMinRatio: nonZero.length > 0 ? Math.max(...nonZero) / Math.min(...nonZero) : 0,
  };
}

function measureSsim(referencePath: string, candidatePath: string): number {
  const result = spawnSync(
    ffmpegPath,
    [
      "-hide_banner",
      "-i", referencePath,
      "-i", candidatePath,
      "-filter_complex", "[0:v][1:v]ssim[out]",
      "-map", "[out]",
      "-f", "null",
      "-",
    ],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, windowsHide: true },
  );
  if (result.error || result.status !== 0) {
    throw new Error(
      `FFmpeg SSIM comparison failed: ${result.error?.message ?? result.stderr}`,
    );
  }
  const match = result.stderr.match(/SSIM Y:[0-9.]+ \([^)]*\).*?All:([0-9.]+)/);
  if (!match) {
    throw new Error(`Could not parse FFmpeg SSIM result: ${result.stderr.slice(-2000)}`);
  }
  return Number(match[1]);
}

function expectCompatibleOutput(
  source: ReturnType<typeof probeMedia>,
  output: ReturnType<typeof probeMedia>,
  sourceFilePath: string,
  filePath: string,
) {
  expect(output.video.width, `${filePath}: output width`).toBe(source.video.width);
  expect(output.video.height, `${filePath}: output height`).toBe(source.video.height);
  expect(output.video.codec, `${filePath}: encoded video codec`).toBe("h264");
  expect(
    Math.abs(output.video.frameCount - source.video.frameCount),
    `${filePath}: decoded video frame count drift`,
  ).toBe(0);
  expect(Math.abs(output.durationSeconds - source.durationSeconds), `${filePath}: duration drift`)
    .toBeLessThanOrEqual(1);
  expect(output.audio.map((stream) => stream.codec), `${filePath}: audio streams`)
    .toEqual(source.audio.map((stream) => stream.codec));
  const sourceVideoPackets = probePacketTiming(sourceFilePath, "v:0", "source video");
  const outputVideoPackets = probePacketTiming(filePath, "v:0", "output video");
  expect(outputVideoPackets.length, "output video packet count").toBeGreaterThan(0);
  const sourceVideoPresentationEnd = getPacketPresentationEndTime(
    sourceVideoPackets,
    "source video",
  );
  const outputVideoPresentationEnd = getPacketPresentationEndTime(
    outputVideoPackets,
    "output video",
  );
  const sourceAudioVideoOffsets = source.audio.map(
    (stream) => stream.startTime - source.video.startTime,
  );
  const outputAudioVideoOffsets = output.audio.map(
    (stream) => stream.startTime - output.video.startTime,
  );
  outputAudioVideoOffsets.forEach((offset, index) => {
    const sourceAudioPackets = probePacketTiming(
      sourceFilePath,
      `a:${index}`,
      `source audio stream ${index}`,
    );
    const outputAudioPackets = probePacketTiming(
      filePath,
      `a:${index}`,
      `output audio stream ${index}`,
    );
    expect(
      outputAudioPackets.length,
      `${filePath}: copied audio packet count for stream ${index}`,
    ).toBe(sourceAudioPackets.length);
    for (let packetIndex = 0; packetIndex < sourceAudioPackets.length; packetIndex++) {
      const sourcePacket = sourceAudioPackets[packetIndex];
      const outputPacket = outputAudioPackets[packetIndex];
      if (packetIndex > 0) {
        const sourcePacketDelta = sourcePacket.dts - sourceAudioPackets[packetIndex - 1].dts;
        const outputPacketDelta = outputPacket.dts - outputAudioPackets[packetIndex - 1].dts;
        expect(
          Math.abs(outputPacketDelta - sourcePacketDelta),
          `${filePath}: copied audio packet cadence drift at stream ${index}, packet ${packetIndex}`,
        ).toBeLessThanOrEqual(0.002);
      }
      if (source.audio[index].codec === "aac") {
        expect(sourcePacket.duration, `${sourceFilePath}: AAC source packet duration ${packetIndex}`)
          .not.toBeNull();
        expect(outputPacket.duration, `${filePath}: AAC output packet duration ${packetIndex}`)
          .not.toBeNull();
        expect(
          Math.abs((outputPacket.duration ?? 0) - (sourcePacket.duration ?? 0)),
          `${filePath}: copied AAC packet duration drift at stream ${index}, packet ${packetIndex}`,
        ).toBeLessThanOrEqual(0.002);
      }
    }
    expect(
      Math.abs(offset - sourceAudioVideoOffsets[index]),
      `${filePath}: audio/video start offset drift for audio stream ${index}`,
    ).toBeLessThanOrEqual(0.1);
    const sourceAudioPresentationEnd = getPacketPresentationEndTime(
      sourceAudioPackets,
      "source audio stream " + index,
    );
    const outputAudioPresentationEnd = getPacketPresentationEndTime(
      outputAudioPackets,
      "output audio stream " + index,
    );
    const sourceAudioEndOffset = sourceAudioPresentationEnd - sourceVideoPresentationEnd;
    const outputAudioEndOffset = outputAudioPresentationEnd - outputVideoPresentationEnd;
    expect(
      Math.abs(outputAudioEndOffset - sourceAudioEndOffset),
      `${filePath}: packet presentation end offset drift for audio stream ${index}`,
    ).toBeLessThanOrEqual(0.25);
  });
}

describe.skipIf(!enabled)("真实 FFmpeg 并行压制 E2E", () => {
  it(
    "dense 弹幕应走 ParallelFFmpegTask 并产出可播放 MP4",
    async () => {
      // A fixed temp directory reused stale config.json across modes (and thus
      // silently kept an earlier FFmpeg path). Use a fresh unique root per run.
      const tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "bililive-e2e-temp-"));
      appConfig.init(path.join(tempRoot, "config.json"), {
        ...APP_DEFAULT_CONFIG,
        customExecPath: true,
        ffmpegPath,
        ffprobePath,
        task: { ...APP_DEFAULT_CONFIG.task, ffmpegMaxNum: 100 },
      });
      vi.spyOn(utils, "getTempPath").mockReturnValue(tempRoot);
      if (fs.existsSync(output)) await fs.promises.unlink(output);
      // 压制成功/失败时应用会清理高能进度条临时文件，测试用副本避免删掉基准 fixture。
      let hotInput: string | undefined;
      if (hot) {
        hotInput = path.join(tempRoot, `hot-${Date.now()}.mp4`);
        await fs.promises.copyFile(hot, hotInput);
      }

      const task = await mergeAssMp4(
        {
          videoFilePath: video,
          assFilePath: ass,
          outputPath: output,
          hotProgressFilePath: hotInput,
        },
        {
          removeOrigin: false,
          override: true,
          autoRun: true,
          parallelBurnCudaAss: cudaAss,
          parallelBurnMaxWorkers: benchmarkMaxWorkers,
        },
        {
          encoder: "h264_nvenc",
          decode: benchmarkHardwareDecode,
          bitrateControl: "VBR",
          bitrate: 5000,
          preset: "p1",
          audioCodec: "copy",
          encoderThreads: 6,
        },
      );
      // eslint-disable-next-line no-console
      console.log("E2E task class:", task.constructor.name, "id:", task.taskId, "CUDA ASS:", cudaAss);
      expect(task).toBeInstanceOf(ParallelFFmpegTask);
      const progress: number[] = [];
      task.on("task-progress", () => progress.push(task.progress));
      await promiseTask(task);
      // eslint-disable-next-line no-console
      console.log("E2E progress samples:", progress.slice(0, 5), progress.slice(-5));
      expect(progress.some((value) => value > 0 && value < 100)).toBe(true);
      expect(task.status).toBe("completed");
      expect(fs.existsSync(output)).toBe(true);
      expect(fs.statSync(output).size).toBeGreaterThan(100_000);

      // Preserve per-worker frame totals in the log so a frame loss can be attributed
      // to segment encoding or the concat stage on the next real hardware run.
      const workerTimings = task.getWorkerTimings();
      // eslint-disable-next-line no-console
      console.log("E2E worker frame counts:", workerTimings.map((worker) => ({
        workerIndex: worker.workerIndex,
        sourceStartSeconds: worker.sourceStartSeconds,
        sourceDurationSeconds: worker.sourceDurationSeconds,
        frameCount: worker.frameCount,
      })));

      // The non-benchmark E2E must validate the actual media, not only task completion.
      // This exercises audio presence, decoded frame count, packet cadence and packet PTS end offsets.
      const sourceMedia = probeMedia(video);
      const outputMedia = probeMedia(output);
      expect(
        workerTimings.reduce((sum, worker) => sum + worker.frameCount, 0),
        "sum of parallel worker encoded frames",
      ).toBe(sourceMedia.video.frameCount);
      expectCompatibleOutput(sourceMedia, outputMedia, video, output);
    },
    // The full media compatibility pass decodes both 15-minute inputs and
    // scans packet timestamps multiple times; on the RTX 4060 laptop that
    // validation took longer than the old 180s budget. This is a harness
    // timeout only: frame/timing assertions and tolerances are unchanged.
    600_000,
  );
});

const benchmarkEnabled = enabled && process.env.BILI_E2E_BENCHMARK === "1";

describe.skipIf(!benchmarkEnabled)("真实 FFmpeg 压制性能对照", () => {
  it(
    "compares serial burn with multiple adaptive-parallel worker limits",
    async () => {
      if (!video || !ass || !output || !ffmpegPath || !ffprobePath) {
        throw new Error("BILI_E2E benchmark requires video, ASS, output, FFmpeg and FFprobe paths");
      }

      const configuredWorkerCounts = (process.env.BILI_E2E_WORKER_COUNTS ?? "2,4,6,8,10")
        .split(",")
        .map((value) => Number(value.trim()))
        .filter((value) => Number.isInteger(value) && value >= 2 && value <= 32);
      const workerCounts = [...new Set(configuredWorkerCounts)].sort((a, b) => a - b);
      if (workerCounts.length === 0) {
        throw new Error("BILI_E2E_WORKER_COUNTS must contain worker limits from 2 to 32");
      }

      const tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "bililive-burn-benchmark-"));
      benchmarkTempRoots.add(tempRoot);
      appConfig.init(path.join(tempRoot, "config.json"), {
        ...APP_DEFAULT_CONFIG,
        customExecPath: true,
        ffmpegPath,
        ffprobePath,
        task: { ...APP_DEFAULT_CONFIG.task, ffmpegMaxNum: 100 },
      });
      vi.spyOn(utils, "getTempPath").mockReturnValue(tempRoot);
      const sourceMedia = probeMedia(video);
      const assContent = await fs.promises.readFile(ass, "utf8");
      const assWindows = analyzeAssWorkloadWindows(assContent, sourceMedia.durationSeconds, 30);
      const sourceProbe = JSON.parse(execFileSync(
        ffprobePath,
        ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=start_time", "-of", "json", video],
        { encoding: "utf8", maxBuffer: 1024 * 1024 },
      )) as { streams?: Array<{ start_time?: string }> };
      const videoStartTime = Number(sourceProbe.streams?.[0]?.start_time ?? 0) || 0;
      const keyframeTimes = probeKeyframes(video);
      const alignedAssWindows = assWindows.map((window) => ({
        ...window,
        start: window.start + videoStartTime,
        end: window.end + videoStartTime,
      }));
      const segmentPlanningComparison = Object.fromEntries(
        workerCounts.map((workerLimit) => {
          const planOptions = {
            duration: sourceMedia.durationSeconds,
            startTime: videoStartTime,
            keyframeTimes,
            maxSegments: workerLimit,
            minSegmentDuration: 3,
          };
          const uniform = planParallelSegments(planOptions);
          const balanced = planParallelSegmentsByWorkload(planOptions, alignedAssWindows);
          return [
            String(workerLimit),
            {
              uniform: uniform
                ? summarizeSegmentWork(uniform.starts, uniform.ends, alignedAssWindows)
                : null,
              workloadBalanced: balanced
                ? summarizeSegmentWork(balanced.starts, balanced.ends, alignedAssWindows)
                : null,
              uniformBoundaries: uniform?.starts ?? null,
              workloadBalancedBoundaries: balanced?.starts ?? null,
              plannerChangedBoundaries: Boolean(
                uniform && balanced &&
                uniform.starts.some((value, index) => Math.abs(value - balanced.starts[index]) > 0.001),
              ),
            },
          ];
        }),
      );
      const assWindowSummary = {
        windowSeconds: 30,
        windowCount: assWindows.length,
        peakConcurrent: Math.max(0, ...assWindows.map((item) => item.workload.maxActive)),
        peakCharSecPerSec: Math.max(
          0,
          ...assWindows.map((item) => item.workload.charSecPerSec),
        ),
        busiestWindows: [...assWindows]
          .sort((a, b) => b.workload.charSecPerSec - a.workload.charSecPerSec)
          .slice(0, 10)
          .map(({ start, end, workload }) => ({
            start,
            end,
            eventCount: workload.eventCount,
            avgActive: workload.avgActive,
            maxActive: workload.maxActive,
            charSecPerSec: workload.charSecPerSec,
          })),
      };

      const baseOptions = {
        encoder: "h264_nvenc" as const,
        bitrateControl: "VBR" as const,
        bitrate: 5000,
        preset: "p1",
        audioCodec: "copy" as const,
        encoderThreads: benchmarkEncoderThreads,
        decode: benchmarkHardwareDecode,
      };

      const execute = async (
        mode: "video-only" | "serial" | "parallel" | "parallel-workload",
        iteration: number,
        workerLimit?: number,
      ) => {
        const isParallel = mode === "parallel" || mode === "parallel-workload";
        const runLabel = isParallel ? `${mode}-${workerLimit}` : mode;
        const target = path.join(tempRoot, `${runLabel}-${iteration}.mp4`);
        const hotInput = hot ? path.join(tempRoot, `hot-${runLabel}-${iteration}.mp4`) : undefined;
        await fs.promises.rm(target, { force: true });
        if (hot && hotInput) await fs.promises.copyFile(hot, hotInput);
        const startedAt = Date.now();
        const startedMonotonicNs = process.hrtime.bigint();
        const startedAtIso = new Date(startedAt).toISOString();
        const launchPreparationStartedNs = process.hrtime.bigint();
        const task = await mergeAssMp4(
          {
            videoFilePath: video,
            assFilePath: mode === "video-only" ? undefined : ass,
            outputPath: target,
            hotProgressFilePath: hotInput,
          },
          {
            removeOrigin: false,
            override: true,
            autoRun: true,
            disableParallelBurn: !isParallel,
            parallelBurnMaxWorkers: workerLimit,
            parallelBurnStrategy: mode === "parallel-workload" ? "workload" : "uniform",
            parallelBurnMinSegmentDuration: benchmarkMinSegmentSeconds,
            parallelBurnFilterComplexThreads:
              benchmarkFilterComplexThreads > 0 ? benchmarkFilterComplexThreads : undefined,
            parallelBurnCudaAss: cudaAss,
            collectParallelWorkerResourceStats: isParallel,
          },
          baseOptions,
        );
        // Time spent preparing and queueing the task before awaiting its completion.
        // This includes metadata/keyframe probing and ASS workload planning for parallel paths.
        const launchPreparationElapsedMs =
          Number(process.hrtime.bigint() - launchPreparationStartedNs) / 1_000_000;
        expect(launchPreparationElapsedMs).toBeGreaterThan(0);
        let actualWorkerCount: number | null = null;
        if (isParallel) {
          expect(task).toBeInstanceOf(ParallelFFmpegTask);
          if (task instanceof ParallelFFmpegTask) {
            actualWorkerCount = task.getWorkerCount();
          }
        } else {
          expect(task).not.toBeInstanceOf(ParallelFFmpegTask);
        }
        await promiseTask(task);
        const workerTimings =
          task instanceof ParallelFFmpegTask ? task.getWorkerTimings() : [];
        const phaseTimings =
          task instanceof ParallelFFmpegTask ? task.getPhaseTimings() : [];
        if (isParallel) {
          expect(phaseTimings.map((phase) => phase.phase)).toEqual(["worker-batch", "concat"]);
          for (const phase of phaseTimings) {
            expect(phase.elapsedMs).toBeGreaterThan(0);
            expect(Date.parse(phase.finishedAtIso)).toBeGreaterThanOrEqual(Date.parse(phase.startedAtIso));
          }
        }
        if (isParallel) {
          expect(workerTimings).toHaveLength(actualWorkerCount ?? 0);
        } else {
          expect(workerTimings).toHaveLength(0);
        }
        if (isParallel) {
          expect(new Set(workerTimings.map((worker) => worker.workerIndex)).size).toBe(workerTimings.length);
          for (const worker of workerTimings) {
            expect(worker.sourceStartSeconds).toBeGreaterThanOrEqual(0);
            expect(worker.sourceDurationSeconds).toBeGreaterThan(0);
            expect(worker.elapsedMs).toBeGreaterThan(0);
            expect(Date.parse(worker.finishedAtIso)).toBeGreaterThanOrEqual(Date.parse(worker.startedAtIso));
          }
        }
        const workerWorkloadEstimates = workerTimings.map((worker) => {
          const estimatedCharacterSeconds = alignedAssWindows.reduce((sum, window) => {
            const overlap = Math.max(
              0,
              Math.min(
                worker.sourceStartSeconds + worker.sourceDurationSeconds,
                window.end,
              ) - Math.max(worker.sourceStartSeconds, window.start),
            );
            return sum + overlap * window.workload.charSecPerSec;
          }, 0);
          return {
            workerIndex: worker.workerIndex,
            estimatedCharacterSeconds,
            estimatedCharSecPerSec:
              worker.sourceDurationSeconds > 0
                ? estimatedCharacterSeconds / worker.sourceDurationSeconds
                : 0,
          };
        });
        const workerElapsed = workerTimings.map((worker) => worker.elapsedMs);
        const workerElapsedMeanMs =
          workerElapsed.length > 0
            ? workerElapsed.reduce((sum, value) => sum + value, 0) / workerElapsed.length
            : null;
        const workerTimingSummary =
          workerElapsed.length > 0
            ? {
                minElapsedMs: Math.min(...workerElapsed),
                maxElapsedMs: Math.max(...workerElapsed),
                elapsedRangeMs: Math.max(...workerElapsed) - Math.min(...workerElapsed),
                meanElapsedMs: workerElapsedMeanMs,
                maxToMeanRatio:
                  workerElapsedMeanMs && workerElapsedMeanMs > 0
                    ? Math.max(...workerElapsed) / workerElapsedMeanMs
                    : null,
                startSkewMs:
                  Math.max(...workerTimings.map((worker) => Date.parse(worker.startedAtIso))) -
                  Math.min(...workerTimings.map((worker) => Date.parse(worker.startedAtIso))),
              }
            : null;
        if (workerTimingSummary) {
          expect(workerTimingSummary.maxElapsedMs).toBeGreaterThanOrEqual(workerTimingSummary.minElapsedMs);
          expect(workerTimingSummary.elapsedRangeMs).toBeGreaterThanOrEqual(0);
          expect(workerTimingSummary.maxToMeanRatio).toBeGreaterThanOrEqual(1);
          expect(workerTimingSummary.startSkewMs).toBeGreaterThanOrEqual(0);
        }
        const finishedAt = Date.now();
        const finishedAtIso = new Date(finishedAt).toISOString();
        // Wall-clock adjustments must not skew benchmark duration measurements.
        const elapsedMs = Number(process.hrtime.bigint() - startedMonotonicNs) / 1_000_000;
        const stat = await fs.promises.stat(target);
        expect(stat.size).toBeGreaterThan(100_000);
        const media = probeMedia(target);
        if (isParallel) {
          const encodedWorkerFrames = workerTimings.reduce((sum, worker) => sum + worker.frameCount, 0);
          expect(workerTimings.every((worker) => worker.frameCount > 0), `${runLabel}: every worker must report its final encoded frame count`).toBe(true);
          expect(encodedWorkerFrames, `${runLabel}: worker frame total must equal final output frames`).toBe(media.video.frameCount);
        }
        expectCompatibleOutput(sourceMedia, media, video, target);
        const sample = {
          mode,
          workerLimit: workerLimit ?? null,
          actualWorkerCount,
          workerTimings,
          phaseTimings,
          launchPreparationElapsedMs,
          workerWorkloadEstimates,
          workerTimingSummary,
          iteration,
          startedAtIso,
          finishedAtIso,
          elapsedMs,
          outputBytes: stat.size,
          media,
        };
        // Only iteration 1 outputs are needed later for SSIM. Warmups,
        // video-only samples, and iterations 2/3 can be deleted immediately;
        // otherwise the 15-minute fixture can leave tens of gigabytes behind.
        if (iteration !== 1 || mode === "video-only") {
          await fs.promises.rm(target, { force: true });
        }
        return sample;
      };

      // A video-only encode estimates decode + encode + audio-copy cost without libass.
      await execute("video-only", 0);
      await execute("serial", 0);
      for (const [workerIndex, workerLimit] of workerCounts.entries()) {
        const warmupModes: Array<"parallel" | "parallel-workload"> =
          workerIndex % 2 === 0
            ? ["parallel", "parallel-workload"]
            : ["parallel-workload", "parallel"];
        for (const mode of warmupModes) {
          await execute(mode, 0, workerLimit);
        }
      }

      const videoOnly = [];
      const serial = [];
      const parallelByWorkers: Record<string, Awaited<ReturnType<typeof execute>>[]> = {};
      const workloadBalancedByWorkers: Record<string, Awaited<ReturnType<typeof execute>>[]> = {};
      for (const workerLimit of workerCounts) {
        parallelByWorkers[String(workerLimit)] = [];
        workloadBalancedByWorkers[String(workerLimit)] = [];
      }

      for (let iteration = 1; iteration <= 3; iteration++) {
        // Alternate video-only / serial order and worker order to reduce thermal and clock bias.
        if (iteration % 2 === 1) videoOnly.push(await execute("video-only", iteration));
        if (iteration % 2 === 1) serial.push(await execute("serial", iteration));
        const iterationWorkerOrder =
          iteration % 2 === 1 ? workerCounts : [...workerCounts].reverse();
        for (const workerLimit of iterationWorkerOrder) {
          // Alternate strategy order per worker and iteration to reduce systematic thermal/clock bias.
          const workerIndex = workerCounts.indexOf(workerLimit);
          const strategyModes: Array<"parallel" | "parallel-workload"> =
            (iteration + workerIndex) % 2 === 0
              ? ["parallel", "parallel-workload"]
              : ["parallel-workload", "parallel"];
          for (const mode of strategyModes) {
            const sample = await execute(mode, iteration, workerLimit);
            if (mode === "parallel") {
              parallelByWorkers[String(workerLimit)].push(sample);
            } else {
              workloadBalancedByWorkers[String(workerLimit)].push(sample);
            }
          }
        }
        if (iteration % 2 === 0) {
          serial.push(await execute("serial", iteration));
          videoOnly.push(await execute("video-only", iteration));
        }
      }

      // Strategy timing is comparable only when both planners actually
      // launch the same number of workers for each measured repetition.
      for (const workerLimit of workerCounts) {
        const uniformSamples = parallelByWorkers[String(workerLimit)];
        const workloadSamples = workloadBalancedByWorkers[String(workerLimit)];
        expect(uniformSamples).toHaveLength(3);
        expect(workloadSamples).toHaveLength(3);
        for (let sampleIndex = 0; sampleIndex < 3; sampleIndex++) {
          const uniformCount = uniformSamples[sampleIndex].actualWorkerCount;
          const workloadCount = workloadSamples[sampleIndex].actualWorkerCount;
          expect(uniformCount, `uniform actual worker count for limit ${workerLimit}, sample ${sampleIndex + 1}`).not.toBeNull();
          expect(workloadCount, `workload actual worker count for limit ${workerLimit}, sample ${sampleIndex + 1}`).toBe(uniformCount);
        }
      }

      const summarizeWorkerWorkloadCorrelationForSamples = (
        samples: Array<Awaited<ReturnType<typeof execute>>>,
      ) =>
        summarizeWorkerWorkloadCorrelation(
          samples.flatMap((sample) =>
            sample.workerTimings.map((worker, index) => ({
              estimatedCharacterSeconds:
                sample.workerWorkloadEstimates[index]?.estimatedCharacterSeconds ?? 0,
              estimatedCharSecPerSec:
                sample.workerWorkloadEstimates[index]?.estimatedCharSecPerSec ?? 0,
              elapsedMs: worker.elapsedMs,
              sourceDurationSeconds: worker.sourceDurationSeconds,
            })),
          ),
        );
      const summarizeWorkerResourceStats = (
        samples: Array<Awaited<ReturnType<typeof execute>>>,
      ) => {
        const values = samples.flatMap((sample) =>
          sample.workerTimings.map((worker) => worker.benchmarkStats),
        ).filter((stats): stats is NonNullable<typeof stats> => stats !== null);
        const medianMetric = (metric: "cpuUserSeconds" | "cpuSystemSeconds" | "realSeconds" | "maxRssKb") => {
          const sorted = values
            .map((stats) => stats[metric])
            .filter((value): value is number => value !== null)
            .sort((left, right) => left - right);
          if (sorted.length === 0) return null;
          const middle = Math.floor(sorted.length / 2);
          return sorted.length % 2 === 0
            ? (sorted[middle - 1] + sorted[middle]) / 2
            : sorted[middle];
        };
        return {
          workerSampleCount: values.length,
          cpuUserSecondsMedian: medianMetric("cpuUserSeconds"),
          cpuSystemSecondsMedian: medianMetric("cpuSystemSeconds"),
          realSecondsMedian: medianMetric("realSeconds"),
          maxRssKbMedian: medianMetric("maxRssKb"),
          maxRssKbPeak: values.reduce<number | null>(
            (maximum, stats) => stats.maxRssKb === null
              ? maximum
              : maximum === null ? stats.maxRssKb : Math.max(maximum, stats.maxRssKb),
            null,
          ),
          note: "FFmpeg process-level -benchmark metrics; CPU times and peak RSS are per worker process, not GPU utilization or pure libass cost.",
        };
      };
      const summarizeWorkerWorkloadBalanceForSamples = (
        samples: Array<Awaited<ReturnType<typeof execute>>>,
      ) =>
        summarizeWorkerWorkloadBalance(
          samples.map((sample) =>
            sample.workerTimings.map((worker, index) => ({
              estimatedCharacterSeconds:
                sample.workerWorkloadEstimates[index]?.estimatedCharacterSeconds ?? 0,
              elapsedMs: worker.elapsedMs,
            })),
          ),
        );
      const median = (values: number[]) => {
        const sorted = [...values].sort((a, b) => a - b);
        return sorted[Math.floor(sorted.length / 2)];
      };
      const summarizeTiming = (values: number[]) => {
        const meanMs = values.reduce((sum, value) => sum + value, 0) / values.length;
        const variance =
          values.reduce((sum, value) => sum + (value - meanMs) ** 2, 0) / values.length;
        const standardDeviationMs = Math.sqrt(variance);
        return {
          sampleCount: values.length,
          minMs: Math.min(...values),
          maxMs: Math.max(...values),
          rangeMs: Math.max(...values) - Math.min(...values),
          meanMs,
          standardDeviationMs,
          coefficientOfVariationPercent:
            meanMs > 0 ? (standardDeviationMs / meanMs) * 100 : null,
        };
      };
      const summarizeParallelPhases = (samples: Array<Awaited<ReturnType<typeof execute>>>) => {
        const phases = ["worker-batch", "concat"] as const;
        return Object.fromEntries(
          phases.map((phaseName) => {
            const durations = samples.flatMap((sample) =>
              sample.phaseTimings
                .filter((phase) => phase.phase === phaseName)
                .map((phase) => phase.elapsedMs),
            );
            return [
              phaseName,
              durations.length > 0
                ? {
                    ...summarizeTiming(durations),
                    medianMs: median(durations),
                  }
                : null,
            ];
          }),
        );
      };
      const videoOnlyMedianMs = median(videoOnly.map((item) => item.elapsedMs));
      const serialMedianMs = median(serial.map((item) => item.elapsedMs));
      const workloadBalancedResults = Object.fromEntries(
        workerCounts.map((workerLimit) => {
          const samples = workloadBalancedByWorkers[String(workerLimit)];
          const medianMs = median(samples.map((item) => item.elapsedMs));
          const referencePath = path.join(tempRoot, "serial-1.mp4");
          const candidatePath = path.join(tempRoot, `parallel-workload-${workerLimit}-1.mp4`);
          const uniformCandidatePath = path.join(tempRoot, `parallel-${workerLimit}-1.mp4`);
          const ssim = measureSsim(referencePath, candidatePath);
          const uniformMedianMs = median(
            parallelByWorkers[String(workerLimit)].map((item) => item.elapsedMs),
          );
          const ssimVsUniform = measureSsim(uniformCandidatePath, candidatePath);
          return [
            String(workerLimit),
            {
              samples,
              medianMs,
              timingStability: summarizeTiming(samples.map((item) => item.elapsedMs)),
              phaseTimingSummary: summarizeParallelPhases(samples),
              launchPreparationTimingSummary: {
                ...summarizeTiming(samples.map((sample) => sample.launchPreparationElapsedMs)),
                medianMs: median(samples.map((sample) => sample.launchPreparationElapsedMs)),
              },
              workerWorkloadCorrelation: summarizeWorkerWorkloadCorrelationForSamples(samples),
              workerLoadBalanceDiagnostics: summarizeWorkerWorkloadBalanceForSamples(samples),
              workerResourceSummary: summarizeWorkerResourceStats(samples),
              speedupVsSerial: serialMedianMs / medianMs,
              speedupVsUniform: uniformMedianMs / medianMs,
              timeSavedVsUniformMs: uniformMedianMs - medianMs,
              qualityComparison: {
                reference: "serial iteration 1",
                candidate: "workload-balanced iteration 1",
                ssimAll: ssim,
                uniformReference: "uniform iteration 1",
                ssimVsUniformAll: ssimVsUniform,
              },
            },
          ];
        }),
      );

      const parallelResults = Object.fromEntries(
        workerCounts.map((workerLimit) => {
          const samples = parallelByWorkers[String(workerLimit)];
          const medianMs = median(samples.map((item) => item.elapsedMs));
          const referencePath = path.join(tempRoot, "serial-1.mp4");
          const candidatePath = path.join(tempRoot, `parallel-${workerLimit}-1.mp4`);
          const ssim = measureSsim(referencePath, candidatePath);
          return [
            String(workerLimit),
            {
              samples,
              medianMs,
              timingStability: summarizeTiming(samples.map((item) => item.elapsedMs)),
              phaseTimingSummary: summarizeParallelPhases(samples),
              launchPreparationTimingSummary: {
                ...summarizeTiming(samples.map((sample) => sample.launchPreparationElapsedMs)),
                medianMs: median(samples.map((sample) => sample.launchPreparationElapsedMs)),
              },
              workerWorkloadCorrelation: summarizeWorkerWorkloadCorrelationForSamples(samples),
              workerLoadBalanceDiagnostics: summarizeWorkerWorkloadBalanceForSamples(samples),
              workerResourceSummary: summarizeWorkerResourceStats(samples),
              speedupVsSerial: serialMedianMs / medianMs,
              qualityComparison: {
                reference: "serial iteration 1",
                candidate: "parallel iteration 1",
                ssimAll: ssim,
              },
            },
          ];
        }),
      );
      const report = {
        schemaVersion: 10,
        generatedAt: new Date().toISOString(),
        strategyExecutionOrder: "counterbalanced-per-worker-across-iterations",
        environment: {
          platform: process.platform,
          release: os.release(),
          architecture: process.arch,
          cpuModel: os.cpus()[0]?.model ?? "unknown",
          logicalCpuCount: os.cpus().length,
          totalMemoryBytes: os.totalmem(),
          gpu: process.env.BILI_E2E_GPU_INFO ?? null,
          system: process.env.BILI_E2E_SYSTEM_INFO
            ? JSON.parse(process.env.BILI_E2E_SYSTEM_INFO)
            : null,
        },
        sourceMedia,
        assWindowSummary,
        segmentPlanningComparison,
        videoBytes: (await fs.promises.stat(video)).size,
        assBytes: (await fs.promises.stat(ass)).size,
        hotProgress: Boolean(hot),
        encoder: { ...baseOptions, decode: parallelHardwareDecode },
        benchmarkTuning: {
          minSegmentDurationSeconds: benchmarkMinSegmentSeconds,
          requestedEncoderThreads: benchmarkEncoderThreads,
          hardwareDecode: parallelHardwareDecode,
          serialHardwareDecodeRequested: benchmarkHardwareDecode,
          cudaAss,
          filterComplexThreads: benchmarkFilterComplexThreads > 0 ? benchmarkFilterComplexThreads : null,
          collectWorkerResourceStats: true,
          note: "Benchmark-only overrides; production defaults and automatic strategy are unchanged.",
        },
        workerLimits: workerCounts,
        warmupRunsPerPath: 1,
        measuredRunsPerPath: 3,
        videoOnly,
        videoOnlyMedianMs,
        serial,
        serialMedianMs,
        serialTimingStability: summarizeTiming(serial.map((item) => item.elapsedMs)),
        videoOnlyTimingStability: summarizeTiming(videoOnly.map((item) => item.elapsedMs)),
        launchPreparationTimingSummary: {
          videoOnly: summarizeTiming(videoOnly.map((item) => item.launchPreparationElapsedMs)),
          serial: summarizeTiming(serial.map((item) => item.launchPreparationElapsedMs)),
        },
        estimatedSubtitleOverheadMs: Math.max(0, serialMedianMs - videoOnlyMedianMs),
        estimatedSubtitleOverheadPercent:
          serialMedianMs > 0
            ? Math.max(0, (serialMedianMs - videoOnlyMedianMs) / serialMedianMs) * 100
            : null,
        parallel: parallelResults,
        workloadBalanced: workloadBalancedResults,
      };
      const reportPath = process.env.BILI_E2E_REPORT_PATH;
      if (reportPath) {
        await fs.promises.writeFile(reportPath, JSON.stringify(report, null, 2), "utf8");
      }
      // eslint-disable-next-line no-console
      console.log("BILI_BURN_BENCHMARK", JSON.stringify(report));
      expect(serialMedianMs).toBeGreaterThan(0);
      await fs.promises.rm(tempRoot, { recursive: true, force: true });
      benchmarkTempRoots.delete(tempRoot);
    },
    8_400_000,
  );
});
