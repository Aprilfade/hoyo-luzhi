import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import { ParallelFFmpegTask } from "../../src/task/parallelTask.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fakeFFmpeg = path.resolve(__dirname, "../fixtures/fake-ffmpeg.mjs");

async function makeWorkspace() {
  return fs.promises.mkdtemp(path.join(os.tmpdir(), "bililive-parallel-test-"));
}

function createTask(options: {
  tempDir: string;
  output: string;
  workers: { output: string; start: number; duration: number; fail?: boolean }[];
  callbacks?: { onStart?: () => void; onEnd?: (output: string) => void; onError?: (error: string) => void };
}) {
  return new ParallelFFmpegTask(
    {
      name: "测试并行压制",
      output: options.output,
      ffmpegPath: process.execPath,
      totalDuration: options.workers.reduce((sum, worker) => sum + worker.duration, 0),
      tempDir: options.tempDir,
      workers: options.workers.map((worker) => ({
        output: worker.output,
        start: worker.start,
        duration: worker.duration,
        args: [
          fakeFFmpeg,
          "worker",
          worker.output,
          String(worker.duration),
          ...(worker.fail ? ["fail"] : []),
        ],
      })),
      concatArgs: [fakeFFmpeg, "concat", options.output],
    },
    options.callbacks,
  );
}

describe("ParallelFFmpegTask", () => {
  it("并行执行分片、聚合进度，并在完成后拼接输出和清理临时目录", async () => {
    const root = await makeWorkspace();
    const tempDir = path.join(root, "work");
    const output = path.join(root, "final.mp4");
    const callbacks = {
      onStart: vi.fn(),
      onEnd: vi.fn(),
      onError: vi.fn(),
    };
    const progress: number[] = [];
    const task = createTask({
      tempDir,
      output,
      callbacks,
      workers: [
        { output: path.join(tempDir, "0.mp4"), start: 0, duration: 2 },
        { output: path.join(tempDir, "1.mp4"), start: 2, duration: 3 },
      ],
    });
    task.on("task-progress", () => progress.push(task.progress));
    const ended = new Promise<void>((resolve) => task.on("task-end", () => resolve()));

    task.exec();
    await ended;

    expect(task.status).toBe("completed");
    expect(task.progress).toBe(100);
    const phaseTimings = task.getPhaseTimings();
    expect(phaseTimings.map((item) => item.phase)).toEqual(["worker-batch", "concat"]);
    for (const timing of phaseTimings) {
      expect(timing.elapsedMs).toBeGreaterThan(0);
      expect(Number.isNaN(Date.parse(timing.startedAtIso))).toBe(false);
      expect(Number.isNaN(Date.parse(timing.finishedAtIso))).toBe(false);
    }
    const workerTimings = task.getWorkerTimings();
    expect(workerTimings).toHaveLength(2);
    expect(workerTimings.map((item) => item.workerIndex)).toEqual([0, 1]);
    for (const timing of workerTimings) {
      expect(timing.elapsedMs).toBeGreaterThan(0);
      expect(timing.frameCount).toBe(4);
      expect(Number.isNaN(Date.parse(timing.startedAtIso))).toBe(false);
      expect(Number.isNaN(Date.parse(timing.finishedAtIso))).toBe(false);
    }
    expect(callbacks.onStart).toHaveBeenCalledOnce();
    expect(callbacks.onEnd).toHaveBeenCalledWith(output);
    expect(callbacks.onError).not.toHaveBeenCalled();
    expect(progress.some((value) => value > 0 && value < 100)).toBe(true);
    expect(await fs.promises.readFile(output, "utf8")).toBe("2|3");
    expect(fs.existsSync(tempDir)).toBe(false);
    expect(task.custsomProgressMsg).toContain("并行 2 路");
  });

  it("多 Worker 交错更新进度时保持有效范围且最终完成", async () => {
    const root = await makeWorkspace();
    const tempDir = path.join(root, "work");
    const output = path.join(root, "final.mp4");
    const workerCount = 8;
    const workers = Array.from({ length: workerCount }, (_, index) => ({
      output: path.join(tempDir, `${index}.mp4`),
      start: index * 2,
      duration: 2,
    }));
    const task = createTask({ tempDir, output, workers });
    const progress: number[] = [];
    task.on("task-progress", () => progress.push(task.progress));
    const ended = new Promise<void>((resolve) => task.on("task-end", resolve));

    task.exec();
    await ended;

    expect(task.status).toBe("completed");
    expect(task.progress).toBe(100);
    expect(progress.length).toBeGreaterThan(0);
    expect(progress.every((value) => Number.isInteger(value) && value >= 0 && value <= 99)).toBe(true);
    expect(task.getWorkerTimings()).toHaveLength(workerCount);
    expect(await fs.promises.readFile(output, "utf8")).toBe("2|2|2|2|2|2|2|2");
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  it("任一分片失败时报告错误、触发回调并清理临时目录", async () => {
    const root = await makeWorkspace();
    const tempDir = path.join(root, "work");
    const output = path.join(root, "final.mp4");
    const callbacks = {
      onEnd: vi.fn(),
      onError: vi.fn(),
    };
    const task = createTask({
      tempDir,
      output,
      callbacks,
      workers: [
        { output: path.join(tempDir, "0.mp4"), start: 0, duration: 2 },
        { output: path.join(tempDir, "1.mp4"), start: 2, duration: 2, fail: true },
      ],
    });
    const failed = new Promise<string>((resolve) =>
      task.on("task-error", ({ error }) => resolve(String(error))),
    );

    task.exec();
    const error = await failed;

    expect(error).toMatch(/并行压制分片 [12]\/2 失败/);
    expect(error).toContain("fake worker failure");
    expect(task.status).toBe("error");
    expect(callbacks.onError).toHaveBeenCalledOnce();
    expect(callbacks.onEnd).not.toHaveBeenCalled();
    expect(fs.existsSync(output)).toBe(false);
    expect(fs.existsSync(tempDir)).toBe(false);
  });

  it("一个分片失败后会终止仍在运行的其他分片，再报告错误并清理", async () => {
    const root = await makeWorkspace();
    const tempDir = path.join(root, "work");
    const output = path.join(root, "final.mp4");
    await fs.promises.mkdir(tempDir, { recursive: true });
    const ready = path.join(root, "ready.txt");
    const task = new ParallelFFmpegTask(
      {
        name: "失败清理测试",
        output,
        ffmpegPath: process.execPath,
        totalDuration: 10,
        tempDir,
        workers: [
          {
            output: path.join(tempDir, "0.mp4"),
            start: 0,
            duration: 5,
            args: [fakeFFmpeg, "hang", ready],
          },
          {
            output: path.join(tempDir, "1.mp4"),
            start: 5,
            duration: 5,
            args: [fakeFFmpeg, "worker", path.join(tempDir, "1.mp4"), "5", "failfast"],
          },
        ],
        concatArgs: [fakeFFmpeg, "concat", output],
      },
      {},
    );
    const failed = new Promise<string>((resolve) =>
      task.on("task-error", ({ error }) => resolve(String(error))),
    );

    task.exec();
    const error = await failed;

    expect(error).toMatch(/并行压制分片 [12]\/2 失败/);
    expect(task.status).toBe("error");
    expect(fs.existsSync(tempDir)).toBe(false);
    expect(fs.existsSync(output)).toBe(false);
  });

  it("运行中取消任务会终止子进程并报告任务取消", async () => {
    const root = await makeWorkspace();
    const tempDir = path.join(root, "work");
    const output = path.join(root, "final.mp4");
    await fs.promises.mkdir(tempDir, { recursive: true });
    const ready = path.join(root, "ready.txt");
    const task = new ParallelFFmpegTask(
      {
        name: "取消测试",
        output,
        ffmpegPath: process.execPath,
        totalDuration: 10,
        tempDir,
        workers: [
          {
            output: path.join(tempDir, "0.mp4"),
            start: 0,
            duration: 10,
            args: [fakeFFmpeg, "hang", ready],
          },
        ],
        concatArgs: [fakeFFmpeg, "concat", output],
      },
      {},
    );
    const failed = new Promise<string>((resolve) =>
      task.on("task-error", ({ error }) => resolve(String(error))),
    );

    task.exec();
    await vi.waitFor(() => {
      expect(fs.existsSync(ready)).toBe(true);
    });
    expect(task.pause()).toBe(true);
    expect(task.status).toBe("paused");
    expect(task.resume()).toBe(true);
    expect(task.status).toBe("running");
    expect(task.kill()).toBe(true);

    await expect(failed).resolves.toBe("任务取消");
    expect(task.status).toBe("error");
    expect(fs.existsSync(tempDir)).toBe(false);
  });

  it("拼接阶段启动前取消时不会再启动 concat FFmpeg", async () => {
    const root = await makeWorkspace();
    const tempDir = path.join(root, "work");
    const output = path.join(root, "final.mp4");
    const task = createTask({
      tempDir,
      output,
      workers: [{ output: path.join(tempDir, "0.mp4"), start: 0, duration: 2 }],
    });
    const failed = new Promise<string>((resolve) =>
      task.on("task-error", ({ error }) => resolve(String(error))),
    );
    task.on("task-progress", () => {
      if (task.custsomProgressMsg.includes("正在拼接")) {
        task.kill();
      }
    });

    task.exec();

    await expect(failed).resolves.toBe("任务取消");
    expect(task.status).toBe("error");
    expect(fs.existsSync(output)).toBe(false);
    expect(fs.existsSync(tempDir)).toBe(false);
  });
  it("待执行任务取消后不会启动子进程", async () => {
    const root = await makeWorkspace();
    const tempDir = path.join(root, "work");
    const output = path.join(root, "final.mp4");
    const task = createTask({
      tempDir,
      output,
      workers: [{ output: path.join(tempDir, "0.mp4"), start: 0, duration: 2 }],
    });

    expect(task.kill()).toBe(true);
    expect(task.status).toBe("canceled");
    expect(fs.existsSync(output)).toBe(false);
  });
});
