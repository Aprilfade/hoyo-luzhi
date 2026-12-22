import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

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
const output = process.env.BILI_E2E_OUTPUT ?? "";
const ffmpegPath = process.env.BILI_E2E_FFMPEG ?? "";
const ffprobePath = process.env.BILI_E2E_FFPROBE ?? "";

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
      "-show_entries", "packet=dts_time,duration_time",
      "-of", "csv=p=0",
      filePath,
    ],
    { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );
  const packets = raw
    .split(/\\r?\\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [rawDts, rawDuration] = line.split(",");
      const dts = Number(rawDts);
      const duration = rawDuration === undefined || rawDuration === "N/A"
        ? null
        : Number(rawDuration);
      return {
        dts,
        duration: duration !== null && Number.isFinite(duration) && duration > 0
          ? duration
          : null,
      };
    });
  if (packets.length === 0 || packets.some((packet) => !Number.isFinite(packet.dts))) {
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

function probePacketDts(filePath: string, selector: string, streamLabel: string): number[] {
  return probePacketTiming(filePath, selector, streamLabel).map((packet) => packet.dts);
}

function probeVideoPacketDts(filePath: string): number[] {
  return probePacketDts(filePath, "v:0", "video");
}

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
  ).toBeLessThanOrEqual(1);
  expect(Math.abs(output.durationSeconds - source.durationSeconds), `${filePath}: duration drift`)
    .toBeLessThanOrEqual(1);
  expect(output.audio.map((stream) => stream.codec), `${filePath}: audio streams`)
    .toEqual(source.audio.map((stream) => stream.codec));
  const videoPacketDts = probeVideoPacketDts(filePath);
  expect(videoPacketDts.length, `${filePath}: video packet count`).toBeGreaterThan(0);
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
    const sourceAudioEndOffset =
      source.audio[index].startTime + source.audio[index].durationSeconds -
      (source.video.startTime + source.video.durationSeconds);
    const outputAudioEndOffset =
      output.audio[index].startTime + output.audio[index].durationSeconds -
      (output.video.startTime + output.video.durationSeconds);
    expect(
      Math.abs(outputAudioEndOffset - sourceAudioEndOffset),
      `${filePath}: audio/video end offset drift for audio stream ${index}`,
    ).toBeLessThanOrEqual(0.25);
  });
}

describe.skipIf(!enabled)("真实 FFmpeg 并行压制 E2E", () => {
  it(
    "dense 弹幕应走 ParallelFFmpegTask 并产出可播放 MP4",
    async () => {
      const tempRoot = path.join(os.tmpdir(), "bililive-e2e-temp");
      await fs.promises.mkdir(tempRoot, { recursive: true });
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
        },
        {
          encoder: "h264_nvenc",
          bitrateControl: "VBR",
          bitrate: 5000,
          preset: "p1",
          audioCodec: "copy",
          encoderThreads: 6,
        },
      );
      // eslint-disable-next-line no-console
      console.log("E2E task class:", task.constructor.name, "id:", task.taskId);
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
    },
    180_000,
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
      const cudaDecodeWorkerLimit = Number(process.env.BILI_E2E_CUDA_DECODE_WORKER_LIMIT ?? "8");
      if (!Number.isInteger(cudaDecodeWorkerLimit) || !workerCounts.includes(cudaDecodeWorkerLimit)) {
        throw new Error("BILI_E2E_CUDA_DECODE_WORKER_LIMIT must match one configured worker limit");
      }
      const encoderThreadBudget = Number(process.env.BILI_E2E_ENCODER_THREAD_BUDGET ?? "6");
      if (!Number.isInteger(encoderThreadBudget) || encoderThreadBudget < 1 || encoderThreadBudget > 32) {
        throw new Error("BILI_E2E_ENCODER_THREAD_BUDGET must be an integer from 1 to 32");
      }

      const tempRoot = path.join(os.tmpdir(), "bililive-burn-benchmark");
      await fs.promises.mkdir(tempRoot, { recursive: true });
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
        encoderThreads: encoderThreadBudget,
      };

      const execute = async (
        mode: "video-only" | "serial" | "parallel" | "parallel-workload" | "parallel-cuda-decode",
        iteration: number,
        workerLimit?: number,
      ) => {
        const isParallel = mode === "parallel" || mode === "parallel-workload" || mode === "parallel-cuda-decode";
        const runLabel = isParallel ? `${mode}-${workerLimit}` : mode;
        const target = path.join(tempRoot, `${runLabel}-${iteration}.mp4`);
        const hotInput = hot ? path.join(tempRoot, `hot-${runLabel}-${iteration}.mp4`) : undefined;
        await fs.promises.rm(target, { force: true });
        if (hot && hotInput) await fs.promises.copyFile(hot, hotInput);
        const startedAt = Date.now();
        const startedAtIso = new Date(startedAt).toISOString();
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
          },
          { ...baseOptions, decode: mode === "parallel-cuda-decode" },
        );
        let actualWorkerCount: number | null = null;
        if (isParallel) {
          expect(task).toBeInstanceOf(ParallelFFmpegTask);
          // ParallelFFmpegTask keeps its planned worker specs on the instance; read-only benchmark telemetry.
          actualWorkerCount =
            (task as unknown as { workers?: unknown[] }).workers?.length ?? null;
          if (mode === "parallel-cuda-decode") {
            const workers = (task as unknown as { workers?: Array<{ args?: string[] }> }).workers ?? [];
            expect(workers).toHaveLength(actualWorkerCount ?? 0);
            for (const worker of workers) {
              expect(worker.args).toContain("-hwaccel");
              expect(worker.args).toContain("cuda");
            }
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
          expect(workerTimings).toHaveLength(actualWorkerCount ?? 0);
          expect(phaseTimings.map((item) => item.phase)).toEqual(["worker-batch", "concat"]);
          for (const timing of phaseTimings) expect(timing.elapsedMs).toBeGreaterThan(0);
          for (const timing of workerTimings) {
            expect(timing.elapsedMs).toBeGreaterThan(0);
            expect(timing.finishedAtIso >= timing.startedAtIso).toBe(true);
          }
        } else {
          expect(workerTimings).toHaveLength(0);
        }
        const finishedAt = Date.now();
        const finishedAtIso = new Date(finishedAt).toISOString();
        const elapsedMs = finishedAt - startedAt;
        const effectiveThreadsPerWorker = actualWorkerCount
          ? Math.max(1, Math.min(2, Math.floor(encoderThreadBudget / actualWorkerCount) || 1))
          : null;
        // Join each completed worker's measured wall time to the ASS workload
        // estimated for exactly the same source-video interval.
        const workerWorkload = workerTimings.map((worker) => {
          const workerEnd = worker.sourceStartSeconds + worker.sourceDurationSeconds;
          const estimatedCharacterSeconds = alignedAssWindows.reduce((sum, window) => {
            const overlap = Math.max(
              0,
              Math.min(workerEnd, window.end) - Math.max(worker.sourceStartSeconds, window.start),
            );
            return sum + overlap * window.workload.charSecPerSec;
          }, 0);
          return {
            workerIndex: worker.workerIndex,
            sourceStartSeconds: worker.sourceStartSeconds,
            sourceDurationSeconds: worker.sourceDurationSeconds,
            estimatedCharacterSeconds,
            estimatedCharSecPerSec: worker.sourceDurationSeconds > 0
              ? estimatedCharacterSeconds / worker.sourceDurationSeconds
              : 0,
            elapsedMs: worker.elapsedMs,
          };
        });
        if (isParallel) {
          expect(workerWorkload).toHaveLength(actualWorkerCount ?? 0);
          for (const workload of workerWorkload) {
            expect(Number.isFinite(workload.estimatedCharacterSeconds)).toBe(true);
            expect(workload.estimatedCharacterSeconds).toBeGreaterThanOrEqual(0);
            expect(Number.isFinite(workload.estimatedCharSecPerSec)).toBe(true);
            expect(workload.elapsedMs).toBeGreaterThan(0);
          }
        }
        const stat = await fs.promises.stat(target);
        expect(stat.size).toBeGreaterThan(100_000);
        const media = probeMedia(target);
        expectCompatibleOutput(sourceMedia, media, video, target);
        return {
          mode,
          workerLimit: workerLimit ?? null,
          actualWorkerCount,
          effectiveThreadsPerWorker,
          workerTimings,
          workerWorkload,
          phaseTimings,
          iteration,
          startedAtIso,
          finishedAtIso,
          elapsedMs,
          outputBytes: stat.size,
          media,
        };
      };

      // A video-only encode estimates decode + encode + audio-copy cost without libass.
      await execute("video-only", 0);
      await execute("serial", 0);
      await execute("parallel-cuda-decode", 0, cudaDecodeWorkerLimit);
      // Alternate warm-up order too, so one planner does not always receive the warmer GPU.
      for (const [index, workerLimit] of workerCounts.entries()) {
        if (index % 2 === 0) {
          await execute("parallel", 0, workerLimit);
          await execute("parallel-workload", 0, workerLimit);
        } else {
          await execute("parallel-workload", 0, workerLimit);
          await execute("parallel", 0, workerLimit);
        }
      }

      const videoOnly = [];
      const serial = [];
      const cudaDecodeSamples: Awaited<ReturnType<typeof execute>>[] = [];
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
          // Interleave CUDA decode with its same-worker uniform baseline so it
          // does not always run after the full matrix at a warmer/hotter GPU state.
          if (workerLimit === cudaDecodeWorkerLimit && iteration % 2 === 1) {
            cudaDecodeSamples.push(
              await execute("parallel-cuda-decode", iteration, cudaDecodeWorkerLimit),
            );
          }

          // Alternate planner order per measured pass to reduce GPU clock/thermal bias.
          if (iteration % 2 === 1) {
            parallelByWorkers[String(workerLimit)].push(
              await execute("parallel", iteration, workerLimit),
            );
            workloadBalancedByWorkers[String(workerLimit)].push(
              await execute("parallel-workload", iteration, workerLimit),
            );
          } else {
            workloadBalancedByWorkers[String(workerLimit)].push(
              await execute("parallel-workload", iteration, workerLimit),
            );
            parallelByWorkers[String(workerLimit)].push(
              await execute("parallel", iteration, workerLimit),
            );
          }

          if (workerLimit === cudaDecodeWorkerLimit && iteration % 2 === 0) {
            cudaDecodeSamples.push(
              await execute("parallel-cuda-decode", iteration, cudaDecodeWorkerLimit),
            );
          }
        }
        if (iteration % 2 === 0) {
          serial.push(await execute("serial", iteration));
          videoOnly.push(await execute("video-only", iteration));
        }
      }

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
      const summarizeWorkerTimings = (
        samples: Awaited<ReturnType<typeof execute>>[],
      ) => {
        const allWorkers = samples.flatMap((sample) => sample.workerTimings);
        const elapsed = allWorkers.map((worker) => worker.elapsedMs);
        const perSampleTail = samples.map((sample) =>
          Math.max(0, ...sample.workerTimings.map((worker) => worker.elapsedMs)),
        );
        return {
          workerCount: allWorkers.length,
          workerElapsed: summarizeTiming(elapsed),
          perRunSlowestWorker: summarizeTiming(perSampleTail),
        };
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
              workerTimingSummary: summarizeWorkerTimings(samples),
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
              workerTimingSummary: summarizeWorkerTimings(samples),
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
        schemaVersion: 8,
        generatedAt: new Date().toISOString(),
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
        encoder: baseOptions,
        workerLimits: workerCounts,
        warmupRunsPerPath: 1,
        measuredRunsPerPath: 3,
        videoOnly,
        videoOnlyMedianMs,
        serial,
        serialMedianMs,
        estimatedSubtitleOverheadMs: Math.max(0, serialMedianMs - videoOnlyMedianMs),
        estimatedSubtitleOverheadPercent:
          serialMedianMs > 0
            ? Math.max(0, (serialMedianMs - videoOnlyMedianMs) / serialMedianMs) * 100
            : null,
        parallel: parallelResults,
        workloadBalanced: workloadBalancedResults,
        cudaDecode: (() => {
          const samples = cudaDecodeSamples;
          const medianMs = median(samples.map((item) => item.elapsedMs));
          const uniformSamples = parallelByWorkers[String(cudaDecodeWorkerLimit)];
          const uniformMedianMs = median(uniformSamples.map((item) => item.elapsedMs));
          const referencePath = path.join(tempRoot, "serial-1.mp4");
          const candidatePath = path.join(tempRoot, `parallel-cuda-decode-${cudaDecodeWorkerLimit}-1.mp4`);
          return {
            workerLimit: cudaDecodeWorkerLimit,
            samples,
            medianMs,
            speedupVsSerial: serialMedianMs / medianMs,
            speedupVsUniform: uniformMedianMs / medianMs,
            timeSavedVsUniformMs: uniformMedianMs - medianMs,
            qualityComparison: {
              reference: "serial iteration 1",
              candidate: "parallel CUDA decode warmup",
              ssimAll: measureSsim(referencePath, candidatePath),
            },
          };
        })(),
      };
      const reportPath = process.env.BILI_E2E_REPORT_PATH;
      if (reportPath) {
        await fs.promises.writeFile(reportPath, JSON.stringify(report, null, 2), "utf8");
      }
      // eslint-disable-next-line no-console
      console.log("BILI_BURN_BENCHMARK", JSON.stringify(report));
      expect(serialMedianMs).toBeGreaterThan(0);
    },
    7_200_000,
  );
});
