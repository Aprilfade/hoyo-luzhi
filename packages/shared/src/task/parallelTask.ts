import { spawn } from "node:child_process";
import { createRequire } from "node:module";

import fs from "fs-extra";

import { TaskType } from "../enum.js";
import { isWin32 } from "../utils/index.js";
import log from "../utils/log.js";
import { AbstractTask } from "./core/index.js";
import { createFFmpegProgress } from "./ffmpegProgress.js";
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
  /** 排队和分片期间目标文件可能变化，在拼接写入前再次检查。 */
  beforeConcat?: () => Promise<void>;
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
  done: boolean;
  startedAtIso?: string;
  startedMonotonicNs?: bigint;
  timing?: ParallelWorkerTiming;
};

function hasProgressPipe(args: string[]): boolean {
  const index = args.indexOf("-progress");
  return index >= 0 && args[index + 1] === "pipe:1";
}

function trackProgress(child: ReturnType<typeof spawn>, onTime?: (seconds: number) => void) {
  const progress = createFFmpegProgress(onTime);
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", progress.push);
  return progress.finish;
}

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
  /** 只有分片和拼接都请求进度的命令才核对帧数。每个分片关闭时只累计一次。 */
  private expectedFrames?: number;
  private cancelling = false;
  private cancelMessage = "";
  private workerFailure?: { error: Error; index: number };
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
    if (
      hasProgressPipe(this.concatArgs) &&
      options.workers.every(({ args }) => hasProgressPipe(args))
    ) {
      this.expectedFrames = 0;
    }
    this.collectWorkerResourceStats = options.collectWorkerResourceStats ?? false;
    this.callbacks = callbacks;
    this.workers = options.workers.map((spec, index) => ({
      spec,
      index,
      progressSeconds: 0,
      done: false,
    }));
    this.progress = 0;
    this.action = ["kill", "pause"];
    this.limitTime = options.limitTime;
    if (options.name) this.name = options.name;

    // 参数、滤镜和任务名都可能包含文件名。日志只记录任务标识、阶段和数量。
    log.info(`parallel task ${this.taskId} queued, workers: ${this.workers.length}`);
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
      // 建目录期间取消时还没有子进程可终止，不能再启动分片。
      if (this.cancelling) throw new Error(this.cancelMessage || "任务取消");
      const results = await this.measurePhase("worker-batch", () => {
        const running: Promise<void>[] = [];
        for (const worker of this.workers) {
          // spawn 可能同步抛错。停止启动新分片，仍需等待已启动的进程关闭。
          if (this.workerFailure || this.cancelling) break;
          log.info(`task ${this.taskId} worker #${worker.index + 1} start`);
          running.push(this.runWorker(worker));
        }
        return Promise.allSettled(running);
      });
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
      await this.cleanupTemp();
      // 清理期间仍可取消。成功回调可能回收原片，必须在最后一次等待后判断，且不重复清理。
      if (this.cancelling) {
        this.finishError(this.cancelMessage || "任务取消");
        return;
      }
      this.finishSuccess();
    } catch (error) {
      // 任一分片失败或任务被取消时，先终止仍在运行的其他分片，避免孤儿 ffmpeg 进程。
      this.killActiveChildren();
      await this.cleanupTemp();
      this.finishError(this.cancelling ? this.cancelMessage || "任务取消" : String(error));
    }
  }

  private failWorker(worker: WorkerState, error: unknown): Error {
    // 只终止一次，避免被连带终止的分片覆盖首个错误或反复发送终止信号。
    if (!this.workerFailure) {
      this.workerFailure = {
        error: error instanceof Error ? error : new Error(String(error)),
        index: worker.index,
      };
      this.killActiveChildren();
    }
    return this.workerFailure.error;
  }

  private checkWorkerOutput(
    worker: WorkerState,
    code: number | null,
    frames: number | undefined,
    stderrTail: string,
  ) {
    if (this.workerFailure || this.cancelling) return;
    const segment = `${worker.index + 1}/${this.workers.length}`;
    if (code !== 0 || frames === 0) {
      const reason = frames === 0 ? "，未输出视频帧，已停止拼接" : "";
      const details = code === 0 ? "" : ` (exit ${code}): ${stderrTail.trim().slice(-1600)}`;
      this.failWorker(worker, new Error(`并行压制分片 ${segment} 失败` + reason + details));
      return;
    }
    if (this.expectedFrames === undefined) return;
    if (frames === undefined || !Number.isSafeInteger(this.expectedFrames + frames)) {
      this.failWorker(
        worker,
        new Error(`无法确认分片 ${segment} 的视频帧数，已停止拼接，请检查 FFmpeg 进度输出`),
      );
      return;
    }
    this.expectedFrames += frames;
  }

  private runWorker(worker: WorkerState): Promise<void> {
    return new Promise((resolve, reject) => {
      worker.startedAtIso = new Date().toISOString();
      worker.startedMonotonicNs = process.hrtime.bigint();
      const workerArgs = this.collectWorkerResourceStats
        ? withFFmpegBenchmarkEnabled(worker.spec.args)
        : worker.spec.args;
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(this.ffmpegPath, workerArgs, {
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        reject(this.failWorker(worker, error));
        return;
      }
      worker.child = child;
      this.activeChildren.add(child);
      const finishProgress = trackProgress(child, (seconds) => this.updateWorkerTime(worker, seconds));
      let stderrTail = "";
      // error 不代表进程及其管道已经关闭。先通知其他分片停止，等 close 再清理。
      child.on("error", (error) => {
        if (!this.cancelling) this.failWorker(worker, error);
      });
      child.once("close", (code) => {
        this.activeChildren.delete(child);
        const { frameCount, finalFrameCount } = finishProgress();
        this.checkWorkerOutput(worker, code, finalFrameCount, stderrTail);
        if (code === 0 && !this.workerFailure) {
          this.setWorkerProgress(worker, worker.spec.duration);
        }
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
            frameCount,
            benchmarkStats: this.collectWorkerResourceStats
              ? parseFFmpegBenchmarkStats(stderrTail)
              : null,
          };
        }
        if (this.workerFailure) reject(this.workerFailure.error);
        else resolve();
      });

      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        stderrTail = (stderrTail + chunk).slice(-8000);
      });
    });
  }

  private updateWorkerTime(worker: WorkerState, rawSeconds: number) {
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

  private async runConcat(): Promise<void> {
    if (this.cancelling) {
      throw new Error(this.cancelMessage || "任务取消");
    }
    const verifyEnd = hasProgressPipe(this.concatArgs);
    const expectedFrames = this.expectedFrames;
    const listPath = `${this.tempDir}/concat-list.txt`;
    const listContent = this.workers.map((worker) => `file '${worker.index}.mp4'`).join("\n");
    await fs.writeFile(listPath, listContent, "utf8");
    if (!this.cancelling && this.callbacks.beforeConcat) await this.callbacks.beforeConcat();
    // 写清单或检查输出期间都可能取消，启动拼接前再确认。
    if (this.cancelling) {
      throw new Error(this.cancelMessage || "任务取消");
    }

    log.info(`task ${this.taskId} concat start after ${this.workers.length} segments`);
    return new Promise((resolve, reject) => {
      const child = spawn(this.ffmpegPath, this.concatArgs, {
        cwd: this.tempDir,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      this.activeChildren.add(child);

      const finishProgress = verifyEnd ? trackProgress(child) : undefined;
      if (!verifyEnd) child.stdout?.resume();
      let stderrTail = "";
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        stderrTail = (stderrTail + chunk).slice(-8000);
      });
      let concatFailure: Error | undefined;
      child.on("error", (error) => {
        concatFailure ??= error;
      });
      child.once("close", (code) => {
        this.activeChildren.delete(child);
        const report = finishProgress?.();
        if (concatFailure) {
          reject(concatFailure);
        } else if (code !== 0) {
          reject(new Error(`并行压制拼接失败 (exit ${code}): ${stderrTail.trim().slice(-1600)}`));
        } else if (report && !report.ended) {
          // -n 拒写时可能返回 0 且没有进度。
          reject(new Error("并行压制未确认拼接完成，请检查输出文件是否已存在或可写"));
        } else if (expectedFrames !== undefined && report?.finalFrameCount === undefined) {
          reject(new Error("无法确认拼接后的视频帧数，请检查 FFmpeg 进度输出和成品完整性"));
        } else if (expectedFrames !== undefined && report?.finalFrameCount !== expectedFrames) {
          reject(
            new Error(
              `并行压制拼接帧数不符，分片共 ${expectedFrames} 帧，拼接后 ${report?.finalFrameCount} 帧，请检查成品完整性`,
            ),
          );
        } else {
          resolve();
        }
      });
    });
  }

  private async cleanupTemp() {
    try {
      await fs.remove(this.tempDir);
    } catch {
      log.warn(`parallel task ${this.taskId} cleanup temp failed`);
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
    // 进程 stderr 和文件系统异常可能带路径。保留任务详情，日志只定位首个失败阶段。
    const stage = this.workerFailure
      ? `worker #${this.workerFailure.index + 1}/${this.workers.length}`
      : this.phaseTimings.at(-1)?.phase ?? "prepare";
    const outcome = this.cancelling ? "cancelled" : `failed during ${stage}`;
    log.error(`parallel task ${this.taskId} ${outcome}`);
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
      } catch {
        log.warn(`parallel task ${this.taskId} pause failed`);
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
      } catch {
        log.warn(`parallel task ${this.taskId} resume failed`);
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
