import { spawn } from "node:child_process";
import { createRequire } from "node:module";

import fs from "fs-extra";

import { TaskType } from "../enum.js";
import { isWin32 } from "../utils/index.js";
import log from "../utils/log.js";
import { AbstractTask } from "./core/index.js";
import {
  parseFFmpegBenchmarkStats,
  withFFmpegBenchmarkEnabled,
  type FFmpegBenchmarkStats,
} from "./ffmpegBenchmark.js";

interface NtSuspend {
  suspend(pid: number): void;
  resume(pid: number): void;
}

let ntsuspend: NtSuspend | undefined;

function getNtSuspend(): NtSuspend {
  ntsuspend ??= createRequire(import.meta.url)("ntsuspend") as NtSuspend;
  return ntsuspend;
}

export interface ParallelWorkerSpec {
  /** 已组装好的 ffmpeg 参数（不含可执行文件路径） */
  args: string[];
  /** 当前分片的输出文件 */
  output: string;
  /** 分片在源视频中的起始时间（秒） */
  start: number;
  /** 分片时长（秒），用于进度聚合 */
  duration: number;
}

export interface ParallelFFmpegTaskOptions {
  name: string;
  output: string;
  limitTime?: [] | [string, string];
  ffmpegPath: string;
  /** 源视频总时长（秒） */
  totalDuration: number;
  workers: ParallelWorkerSpec[];
  /** 分片与 list.txt 所在的临时目录，任务结束后清理 */
  tempDir: string;
  /** 最终拼接 / 合入原始音轨的 ffmpeg 参数，工作目录为 tempDir */
  concatArgs: string[];
  /** Benchmark-only: ask FFmpeg to report per-process CPU time and peak RSS. */
  collectWorkerResourceStats?: boolean;
}

export interface ParallelFFmpegTaskCallbacks {
  onStart?: () => void;
  onEnd?: (output: string) => void;
  onError?: (err: string) => void;
}

export interface ParallelTaskPhaseTiming {
  phase: "worker-batch" | "concat";
  startedAtIso: string;
  finishedAtIso: string;
  elapsedMs: number;
}

export interface ParallelWorkerTiming {
  workerIndex: number;
  sourceStartSeconds: number;
  sourceDurationSeconds: number;
  startedAtIso: string;
  finishedAtIso: string;
  elapsedMs: number;
  /** Final encoded frame count reported by FFmpeg's progress protocol. */
  frameCount: number;
  /** Present only when benchmark-only FFmpeg -benchmark collection is enabled. */
  benchmarkStats: FFmpegBenchmarkStats | null;
}

type WorkerState = {
  spec: ParallelWorkerSpec;
  index: number;
  child?: ReturnType<typeof spawn>;
  progressSeconds: number;
  frameCount: number;
  done: boolean;
  startedAtIso?: string;
  startedMonotonicNs?: bigint;
  timing?: ParallelWorkerTiming;
};

/**
 * 把一条长时间线的字幕渲染拆成多个独立 ffmpeg 进程并行执行，最后无损拼接视频并复用原始音轨。
 *
 * libass 的字幕渲染和滤镜图主要是单线程的，而硬件编码器并非总是瓶颈；当视频较长、弹幕较密时，
 * 用关键帧切段后并行渲染可以显著缩短单条压制任务的耗时。
 */
export class ParallelFFmpegTask extends AbstractTask {
  type = TaskType.ffmpeg;
  private readonly ffmpegPath: string;
  private readonly totalDuration: number;
  private readonly workers: WorkerState[];
  private readonly phaseTimings: ParallelTaskPhaseTiming[] = [];
  private readonly tempDir: string;
  private readonly concatArgs: string[];
  private readonly callbacks: ParallelFFmpegTaskCallbacks;
  private readonly collectWorkerResourceStats: boolean;
  private readonly activeChildren = new Set<ReturnType<typeof spawn>>();
  /** Cached aggregate avoids scanning every worker for each FFmpeg progress update. */
  private processedSeconds = 0;
  private cancelling = false;
  private cancelMessage = "";
  private workerFailure?: Error;
  private finalized = false;

  constructor(
    options: ParallelFFmpegTaskOptions,
    callbacks: ParallelFFmpegTaskCallbacks = {},
  ) {
    super();
    this.ffmpegPath = options.ffmpegPath;
    this.output = options.output;
    this.totalDuration = Math.max(0.001, options.totalDuration);
    this.tempDir = options.tempDir;
    this.concatArgs = options.concatArgs;
    this.collectWorkerResourceStats = options.collectWorkerResourceStats ?? false;
    this.callbacks = callbacks;
    this.workers = options.workers.map((spec, index) => ({
      spec,
      index,
      progressSeconds: 0,
      frameCount: 0,
      done: false,
    }));
    this.progress = 0;
    this.action = ["kill", "pause"];
    this.limitTime = options.limitTime;
    if (options.name) this.name = options.name;

    for (const worker of this.workers) {
      log.info(
        `ffmpeg parallel worker ${this.taskId} #${worker.index + 1}/${this.workers.length} has been added, command: ${worker.spec.args.join(" ")}`,
      );
    }
    log.info(
      `ffmpeg parallel task ${this.taskId} has been added, workers: ${this.workers.length}, concat: ${this.concatArgs.join(" ")}`,
    );
  }

  /** Return phase timings separating FFmpeg worker execution from final concat. */
  getPhaseTimings(): ParallelTaskPhaseTiming[] {
    return [...this.phaseTimings];
  }

  private async measurePhase<T>(phase: ParallelTaskPhaseTiming["phase"], operation: () => Promise<T>): Promise<T> {
    const startedAtIso = new Date().toISOString();
    const startedAtNs = process.hrtime.bigint();
    try {
      return await operation();
    } finally {
      this.phaseTimings.push({
        phase,
        startedAtIso,
        finishedAtIso: new Date().toISOString(),
        elapsedMs: Number(process.hrtime.bigint() - startedAtNs) / 1_000_000,
      });
    }
  }

  /** Return the planned number of FFmpeg workers, including before completion. */
  getWorkerCount(): number {
    return this.workers.length;
  }

  /** Return completed per-worker wall-clock timings for diagnostics and benchmarks. */
  getWorkerTimings(): ParallelWorkerTiming[] {
    return this.workers
      .map((worker) => worker.timing)
      .filter((timing): timing is ParallelWorkerTiming => timing !== undefined);
  }

  exec() {
    if (this.status !== "pending") {
      log.warn("parallel ffmpeg task is not pending when exec");
      return;
    }
    this.status = "running";
    this.progress = 0;
    this.startTime = Date.now();
    log.info(`parallel task ${this.taskId} start, workers: ${this.workers.length}`);
    this.callbacks.onStart && this.callbacks.onStart();
    this.emitter.emit("task-start", { taskId: this.taskId });
    void this.run();
  }

  private async run() {
    try {
      await fs.ensureDir(this.tempDir);
      for (const worker of this.workers) {
        log.info(
          `task ${this.taskId} worker #${worker.index + 1} start: ${this.ffmpegPath} ${worker.spec.args.join(" ")}`,
        );
      }
      const results = await this.measurePhase("worker-batch", () =>
        Promise.allSettled(this.workers.map((worker) => this.runWorker(worker))),
      );
      const firstFailure = results.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      if (firstFailure) throw firstFailure.reason;
      if (this.cancelling) {
        throw new Error(this.cancelMessage || "任务取消");
      }
      this.progress = 99;
      this.emitProgress(`并行 ${this.workers.length} 路 · 正在拼接并合入原始音轨`);
      await this.measurePhase("concat", () => this.runConcat());
      if (this.cancelling) {
        throw new Error(this.cancelMessage || "任务取消");
      }
      await this.cleanupTemp();
      this.finishSuccess();
    } catch (error) {
      // 任一分片失败或任务被取消时，先终止仍在运行的其他分片，避免孤儿 ffmpeg 进程。
      this.killActiveChildren();
      await this.cleanupTemp();
      this.finishError(this.cancelling ? this.cancelMessage || "任务取消" : String(error));
    }
  }

  private runWorker(worker: WorkerState): Promise<void> {
    return new Promise((resolve, reject) => {
      worker.startedAtIso = new Date().toISOString();
      worker.startedMonotonicNs = process.hrtime.bigint();
      const workerArgs = this.collectWorkerResourceStats
        ? withFFmpegBenchmarkEnabled(worker.spec.args)
        : worker.spec.args;
      const child = spawn(this.ffmpegPath, workerArgs, {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      worker.child = child;
      this.activeChildren.add(child);
      let stdoutBuffer = "";
      let stderrTail = "";
      let settled = false;

      const settle = (error?: Error) => {
        if (settled) return;
        settled = true;
        this.activeChildren.delete(child);
        worker.done = true;
        worker.child = undefined;
        if (worker.startedAtIso && worker.startedMonotonicNs !== undefined) {
          worker.timing = {
            workerIndex: worker.index,
            sourceStartSeconds: worker.spec.start,
            sourceDurationSeconds: worker.spec.duration,
            startedAtIso: worker.startedAtIso,
            finishedAtIso: new Date().toISOString(),
            elapsedMs: Number(process.hrtime.bigint() - worker.startedMonotonicNs) / 1_000_000,
            frameCount: worker.frameCount,
            benchmarkStats: this.collectWorkerResourceStats
              ? parseFFmpegBenchmarkStats(stderrTail)
              : null,
          };
        }
        if (error) reject(error);
        else resolve();
      };

      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        stdoutBuffer += chunk;
        const lines = stdoutBuffer.split(/\r?\n/);
        stdoutBuffer = lines.pop() ?? "";
        for (const line of lines) this.handleProgressLine(worker, line);
        if (stdoutBuffer.length > 8192) stdoutBuffer = stdoutBuffer.slice(-8192);
      });
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        stderrTail = (stderrTail + chunk).slice(-8000);
      });
      child.on("error", (error) => {
        // 保留最先触发的 worker 原始错误，避免被随后终止的兄弟进程覆盖。
        this.workerFailure ??= error instanceof Error ? error : new Error(String(error));
        this.killActiveChildren();
        settle(this.workerFailure);
      });
      child.on("close", (code) => {
        if (code === 0) {
          this.setWorkerProgress(worker, worker.spec.duration);
          settle();
        } else {
          // 其他 worker 可能因首个失败而被 SIGKILL，exit=null 且没有 stderr。
          // 此时所有被连带终止的 worker 都返回首个真实失败原因。
          this.workerFailure ??= new Error(
            `并行压制分片 ${worker.index + 1}/${this.workers.length} 失败 (exit ${code}): ${stderrTail.trim().slice(-1600)}`,
          );
          this.killActiveChildren();
          settle(this.workerFailure);
        }
      });
    });
  }

  private handleProgressLine(worker: WorkerState, line: string) {
    const separator = line.indexOf("=");
    if (separator === -1) return;
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    if (key === "frame") {
      const frames = Number(value);
      if (Number.isSafeInteger(frames) && frames >= 0) worker.frameCount = frames;
      return;
    }
    if (key !== "out_time_us" && key !== "out_time_ms") return;
    const rawMicroseconds = Number(value);
    if (!Number.isFinite(rawMicroseconds)) return;
    const rawSeconds = rawMicroseconds / 1_000_000;
    // 分片使用 -copyts 时 out_time 是源时间线上的绝对时间；兼容 ffmpeg 回报相对时间的版本。
    const seconds =
      rawSeconds >= Math.max(0, worker.spec.start - 0.25) ? rawSeconds - worker.spec.start : rawSeconds;
    this.setWorkerProgress(worker, seconds);
  }

  private setWorkerProgress(worker: WorkerState, seconds: number) {
    const next = Math.min(Math.max(seconds, 0), worker.spec.duration);
    this.processedSeconds += next - worker.progressSeconds;
    worker.progressSeconds = next;
    this.refreshProgress();
  }

  private refreshProgress() {
    if (this.cancelling || this.status === "completed" || this.status === "error") return;
    const processed = this.processedSeconds;
    const percentage = Math.min(99, Math.max(0, Math.round((processed / this.totalDuration) * 100)));
    if (percentage !== this.progress) {
      this.progress = percentage;
      this.emitter.emit("task-progress", { taskId: this.taskId });
    }
    const elapsed = Math.max(0.001, (Date.now() - this.startTime) / 1000);
    const speed = processed / elapsed;
    this.custsomProgressMsg = `并行 ${this.workers.length} 路 · 已处理 ${processed.toFixed(1)}s · 速率: ${speed.toFixed(2)}x`;
  }

  private emitProgress(message: string) {
    this.custsomProgressMsg = message;
    this.emitter.emit("task-progress", { taskId: this.taskId });
  }

  private runConcat(): Promise<void> {
    if (this.cancelling) {
      return Promise.reject(new Error(this.cancelMessage || "任务取消"));
    }
    return new Promise((resolve, reject) => {
      const listName = "concat-list.txt";
      const listPath = `${this.tempDir}/${listName}`;
      const listContent = this.workers.map((worker) => `file '${worker.index}.mp4'`).join("\n");
      log.info(`task ${this.taskId} concat start after ${this.workers.length} segments`);
      void fs
        .writeFile(listPath, listContent, "utf8")
        .then(() => {
          // Cancellation can arrive while the concat list is being written.
          // Do not launch a new FFmpeg process after the user has cancelled.
          if (this.cancelling) {
            throw new Error(this.cancelMessage || "任务取消");
          }
          const child = spawn(this.ffmpegPath, this.concatArgs, {
            cwd: this.tempDir,
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
          });
          this.activeChildren.add(child);
          let stderrTail = "";
          child.stdout?.resume();
          child.stderr?.setEncoding("utf8");
          child.stderr?.on("data", (chunk: string) => {
            stderrTail = (stderrTail + chunk).slice(-8000);
          });
          let settled = false;
          const settle = (error?: Error) => {
            if (settled) return;
            settled = true;
            this.activeChildren.delete(child);
            if (error) reject(error);
            else resolve();
          };
          child.on("error", (error) => {
            settle(error instanceof Error ? error : new Error(String(error)));
          });
          child.on("close", (code) => {
            if (code === 0) settle();
            else
              settle(
                new Error(
                  `并行压制拼接失败 (exit ${code}): ${stderrTail.trim().slice(-1600)}`,
                ),
              );
          });
        })
        .catch(reject);
    });
  }

  private async cleanupTemp() {
    try {
      await fs.remove(this.tempDir);
    } catch (error) {
      log.warn(`parallel task ${this.taskId} cleanup temp failed: ${error}`);
    }
  }

  private finishSuccess() {
    if (this.finalized) return;
    this.finalized = true;
    this.endTime = Date.now();
    this.status = "completed";
    this.progress = 100;
    log.info(`task ${this.taskId} end`);
    this.callbacks.onEnd && this.callbacks.onEnd(this.output as string);
    this.emitter.emit("task-end", { taskId: this.taskId });
  }

  private finishError(error: string) {
    if (this.finalized) return;
    this.finalized = true;
    this.endTime = Date.now();
    this.status = "error";
    this.error = error;
    log.error(`task ${this.taskId} error: ${error}`);
    this.callbacks.onError && this.callbacks.onError(error);
    this.emitter.emit("task-error", { taskId: this.taskId, error });
  }

  private terminateChildren(message: string) {
    this.cancelling = true;
    this.cancelMessage = message;
    this.killActiveChildren(true);
  }

  private killActiveChildren(resumeFirst = false) {
    for (const child of this.activeChildren) {
      const pid = child.pid;
      if (!pid) continue;
      try {
        if (this.status === "paused" || resumeFirst) {
          if (isWin32) getNtSuspend().resume(pid);
          else child.kill("SIGCONT");
        }
      } catch {
        // 进程可能已经退出
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // 进程可能已经退出
      }
    }
  }

  pause() {
    if (this.status !== "running" || this.cancelling) return false;
    for (const child of this.activeChildren) {
      const pid = child.pid;
      if (!pid) continue;
      try {
        if (isWin32) getNtSuspend().suspend(pid);
        else child.kill("SIGSTOP");
      } catch (error) {
        log.warn(`parallel task ${this.taskId} pause failed: ${error}`);
      }
    }
    this.status = "paused";
    log.warn(`task ${this.taskId} paused`);
    this.emitter.emit("task-pause", { taskId: this.taskId });
    return true;
  }

  resume() {
    if (this.status !== "paused") return false;
    for (const child of this.activeChildren) {
      const pid = child.pid;
      if (!pid) continue;
      try {
        if (isWin32) getNtSuspend().resume(pid);
        else child.kill("SIGCONT");
      } catch (error) {
        log.warn(`parallel task ${this.taskId} resume failed: ${error}`);
      }
    }
    this.status = "running";
    log.warn(`task ${this.taskId} resumed`);
    this.emitter.emit("task-resume", { taskId: this.taskId });
    return true;
  }

  kill() {
    if (this.status === "completed" || this.status === "error" || this.status === "canceled") return;
    if (this.status === "pending") {
      this.status = "canceled";
      this.finalized = true;
      this.endTime = Date.now();
      void this.cleanupTemp();
      return true;
    }
    if (this.cancelling) return true;
    this.terminateChildren("任务取消");
    log.warn(`task ${this.taskId} killed`);
    return true;
  }
}
