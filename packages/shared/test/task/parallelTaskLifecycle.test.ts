import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { inspect } from "node:util";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { ParallelFFmpegTask } from "../../src/task/parallelTask.js";
import log from "../../src/utils/log.js";

const { spawn, ensureDir, writeFile, remove } = vi.hoisted(() => ({
  spawn: vi.fn(),
  ensureDir: vi.fn(async () => {}),
  writeFile: vi.fn(async () => {}),
  remove: vi.fn(async () => {}),
}));

vi.mock("node:child_process", () => ({ spawn }));
vi.mock("fs-extra", () => ({ default: { ensureDir, writeFile, remove } }));
vi.mock("../../src/enum.js", () => ({ TaskType: { ffmpeg: "ffmpeg" } }));
vi.mock("../../src/utils/log.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../src/utils/index.js", () => ({ uuid: () => "test", isWin32: false }));
vi.mock("../../src/task/core/index.js", () => import("../../src/task/core/AbstractTask.js"));
vi.mock("tiny-typed-emitter", async () => ({
  TypedEmitter: (await import("node:events")).EventEmitter,
}));

// Only the test decides when a child closes, independently of kill() and error events.
function childProcess() {
  return Object.assign(new EventEmitter(), {
    pid: 1 as number | undefined,
    kill: vi.fn(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
}

function makeTask(
  count: number,
  beforeConcat?: () => Promise<void>,
  concatArgs = ["concat"],
  workerArgs: string[] = [],
) {
  const onEnd = vi.fn();
  const onError = vi.fn();
  const task = new ParallelFFmpegTask(
    {
      name: "test",
      output: "final.mp4",
      ffmpegPath: "mock-ffmpeg",
      tempDir: "work",
      totalDuration: count,
      workers: Array.from({ length: count }, (_, index) => ({
        start: index,
        duration: 1,
        output: `work/${index}.mp4`,
        args: [...workerArgs, String(index)],
      })),
      concatArgs,
    },
    { beforeConcat, onEnd, onError },
  );
  const errorEvent = vi.fn();
  task.on("task-error", errorEvent);
  return { task, onEnd, onError, errorEvent };
}

beforeEach(() => {
  vi.clearAllMocks();
  spawn.mockReset().mockImplementation(childProcess);
});

describe("burn log privacy", () => {
  function checkLogs() {
    const calls = [log.info, log.warn, log.error].flatMap((fn) => vi.mocked(fn).mock.calls);
    const text = inspect(calls, { depth: null, maxArrayLength: null, maxStringLength: null });
    expect(text.includes("demo9")).toBe(false);
    expect(text).toContain("test");
  }

  it("queues one summary without serializing commands and still passes the original arguments", async () => {
    const args = ["-i", "demo9 片段.mp4", "-filter_complex", "subtitles=demo9 字幕.ass"];
    const concatArgs = ["-i", "demo9-list.txt", "demo9-result.mp4"];
    const { task, onEnd } = makeTask(2, undefined, concatArgs, args);
    const queued = vi.mocked(log.info).mock.calls.slice();
    task.exec();
    await setImmediate();
    for (const index of [0, 1]) {
      expect(spawn.mock.calls[index][1]).toEqual([...args, String(index)]);
      spawn.mock.results[index].value.emit("close", 0);
    }
    await setImmediate();
    expect(spawn.mock.calls[2][1]).toEqual(concatArgs);
    spawn.mock.results[2].value.emit("close", 0);
    await setImmediate();
    expect(onEnd).toHaveBeenCalledExactlyOnceWith("final.mp4");
    checkLogs();
    expect(queued).toEqual([[expect.stringContaining("workers: 2")]]);
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining("worker #2"));
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining("concat start"));
  });

  it.each(["prepare", "worker", "concat", "validation"] as const)(
    "keeps the %s failure in the task but omits raw details from diagnostics",
    async (stage) => {
      const detail = "demo9-media.mp4\nsecond line";
      if (stage === "prepare") ensureDir.mockRejectedValueOnce(new Error(detail));
      const { task, onError, errorEvent } = makeTask(1, async () => {
        if (stage === "validation") throw new Error(detail);
      });
      task.exec();
      await setImmediate();
      if (stage !== "prepare") {
        const worker = spawn.mock.results[0].value;
        if (stage === "worker") worker.stderr.write(detail);
        worker.emit("close", stage === "worker" ? 1 : 0);
        await setImmediate();
      }
      if (stage === "concat") {
        const concat = spawn.mock.results[1].value;
        concat.stderr.write(detail);
        concat.emit("close", 1);
        await setImmediate();
      }
      expect(task.error).toContain(detail);
      expect(onError).toHaveBeenCalledExactlyOnceWith(task.error);
      expect(errorEvent).toHaveBeenCalledExactlyOnceWith({ taskId: task.taskId, error: task.error });
      expect(remove).toHaveBeenCalledOnce();
      checkLogs();
      const phase = stage === "validation" ? "concat" : stage;
      expect(log.error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(phase));
    },
  );

  it("identifies the first failed worker even if another worker closes later", async () => {
    const { task, onError } = makeTask(2);
    task.exec();
    await setImmediate();
    const [first, second] = spawn.mock.results.map(({ value }) => value);
    second.emit("error", new Error("demo9-executable"));
    second.emit("close", -1);
    expect(remove).not.toHaveBeenCalled();
    first.emit("close", null);
    await setImmediate();
    expect(onError).toHaveBeenCalledExactlyOnceWith("Error: demo9-executable");
    expect(remove).toHaveBeenCalledOnce();
    checkLogs();
    expect(log.error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("worker #2/2"));
  });

  it("keeps control and cleanup warnings useful without exposing exception text", async () => {
    const { task, onError } = makeTask(1);
    task.exec();
    await setImmediate();
    const child = spawn.mock.results[0].value;
    child.kill.mockImplementation(() => {
      throw new Error("demo9-control");
    });
    expect(task.pause()).toBe(true);
    expect(task.resume()).toBe(true);
    remove.mockRejectedValueOnce(new Error("demo9-directory"));
    task.kill();
    child.emit("close", null);
    await setImmediate();
    expect(onError).toHaveBeenCalledExactlyOnceWith("任务取消");
    checkLogs();
    for (const reason of ["pause failed", "resume failed", "cleanup temp failed"]) {
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining(reason));
    }
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining("cancelled"));
  });
});

describe("parallel burn empty output", () => {
  it.each([0, 1, 2])("rejects empty worker %i even on a clean exit", async (index) => {
    const workers = [childProcess(), childProcess(), childProcess()];
    for (const worker of workers) spawn.mockReturnValueOnce(worker);
    const { task, onEnd, onError, errorEvent } = makeTask(3);
    task.exec();
    await setImmediate();

    for (const finished of workers.slice(0, index)) {
      finished.stdout.write("frame=2\nprogress=end\n");
      finished.emit("close", 0);
    }
    const empty = workers[index];
    empty.stdout.write("fra");
    empty.stdout.write("me=   0\r\nout_time_us=N/A\r\nprogr");
    empty.stdout.write("ess=end\r\n");
    expect(onError).not.toHaveBeenCalled();
    empty.emit("close", 0);
    expect(empty.kill).not.toHaveBeenCalled();
    for (const finished of workers.slice(0, index)) expect(finished.kill).not.toHaveBeenCalled();
    for (const sibling of workers.slice(index + 1)) {
      expect(sibling.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
      await setImmediate();
      expect(onError).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
      sibling.emit("close", null);
    }
    await setImmediate();

    expect(task.status).toBe("error");
    expect(task.progress).toBe(Math.round((index / workers.length) * 100));
    expect(task.getWorkerTimings()).toHaveLength(workers.length);
    expect(spawn).toHaveBeenCalledTimes(3);
    expect(writeFile).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledExactlyOnceWith("work");
    expect(onEnd).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      `Error: 并行压制分片 ${index + 1}/3 失败，未输出视频帧，已停止拼接`,
    );
    expect(errorEvent).toHaveBeenCalledOnce();
    expect(task.getPhaseTimings().map(({ phase }) => phase)).toEqual(["worker-batch"]);
  });

  it.each([0, 1])("handles a final zero without a trailing newline on exit %i", async (code) => {
    const worker = childProcess();
    spawn.mockReturnValueOnce(worker);
    const { task, onEnd, onError } = makeTask(1);
    task.exec();
    await setImmediate();
    worker.stdout.write("frame=0\nprogress=end");
    if (code) worker.stderr.write("mux failed");
    worker.emit("close", code);
    await setImmediate();

    expect(writeFile).not.toHaveBeenCalled();
    expect(onEnd).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("未输出视频帧"));
    if (code) expect(onError.mock.calls[0][0]).toContain("mux failed");
    expect(remove).toHaveBeenCalledOnce();
  });

  it.each([
    ["one frame after encoder startup", "frame=0\nprogress=continue\nframe=1\nprogress=end\n", 1],
    ["no progress output", "", 0],
    ["missing final frame count", "frame=0\nprogress=continue\nprogress=end\n", 0],
    ["blank frame count", "frame= \nprogress=end\n", 0],
    ["unknown frame count", "frame=N/A\nprogress=end\n", 0],
    ["incomplete report", "frame=0\n", 0],
  ] as const)("does not treat %s as a confirmed empty segment", async (_, report, count) => {
    const worker = childProcess();
    const concat = childProcess();
    spawn.mockReturnValueOnce(worker).mockReturnValueOnce(concat);
    const { task, onEnd, onError } = makeTask(1);
    task.exec();
    await setImmediate();
    worker.stdout.write(report);
    worker.emit("close", 0);
    await setImmediate();
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(task.progress).toBe(99);
    concat.emit("close", 0);
    await setImmediate();
    expect(task.getWorkerTimings()[0].frameCount).toBe(count);
    expect(task.status).toBe("completed");
    expect(task.progress).toBe(100);
    expect(onError).not.toHaveBeenCalled();
    expect(onEnd).toHaveBeenCalledOnce();
  });

  it("preserves cancellation when the stopped worker reports zero frames", async () => {
    const worker = childProcess();
    spawn.mockReturnValueOnce(worker);
    const { task, onEnd, onError } = makeTask(1);
    task.exec();
    await setImmediate();
    task.kill();
    worker.stdout.write("frame=0\nprogress=end\n");
    worker.emit("close", 0);
    await setImmediate();
    expect(onError).toHaveBeenCalledExactlyOnceWith("任务取消");
    expect(onEnd).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledOnce();
  });

  it("keeps the original failure if another worker reports zero during shutdown", async () => {
    const first = childProcess();
    const second = childProcess();
    spawn.mockReturnValueOnce(first).mockReturnValueOnce(second);
    const { task, onEnd, onError } = makeTask(2);
    task.exec();
    await setImmediate();
    second.stderr.write("encoder failed");
    second.emit("close", 1);
    first.stdout.write("frame=0\nprogress=end\n");
    first.emit("close", 0);
    await setImmediate();
    expect(first.kill).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      "Error: 并行压制分片 2/2 失败 (exit 1): encoder failed",
    );
    expect(onEnd).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledOnce();
  });
});

describe("parallel concat output validation", () => {
  it.each([
    ["refused overwrite", [], 0, false],
    ["intermediate report", ["frame=2\nprogress=continue\n"], 0, false],
    ["unrelated field", ["other_progress=end\n"], 0, false],
    ["incomplete report", ["progress=en"], 0, false],
    ["early FFmpeg error", [], 1, false],
    ["nonzero exit", ["frame=2\nprogress=end\n"], 1, false],
    ["split report", ["frame=2\r\npro", "gress=end\r", "\n"], 0, true],
    ["no final newline", ["frame=2\nprogress=end"], 0, true],
  ] as const)("checks completion on no-overwrite concat with %s", async (_, chunks, code, ok) => {
    const worker = childProcess();
    const concat = childProcess();
    spawn.mockReturnValueOnce(worker).mockReturnValueOnce(concat);
    const { task, onEnd, onError } = makeTask(1, undefined, ["-n", "-progress", "pipe:1"]);
    task.exec();
    await setImmediate();
    worker.emit("close", 0);
    await setImmediate();
    for (const chunk of chunks) concat.stdout.write(chunk);
    if (code) concat.stderr.write("audio stream unavailable");
    else if (!chunks.length) concat.stderr.write("private-name.mp4 already exists. Exiting.");
    expect(remove).not.toHaveBeenCalled();
    expect(onEnd).not.toHaveBeenCalled();
    concat.emit("close", code);
    await setImmediate();

    expect(remove).toHaveBeenCalledExactlyOnceWith("work");
    if (ok) {
      expect(onEnd).toHaveBeenCalledExactlyOnceWith("final.mp4");
      expect(onError).not.toHaveBeenCalled();
    } else {
      expect(onEnd).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining(code ? "exit 1" : "未确认拼接完成"),
      );
      expect(task.error).not.toContain("private-name");
      if (code) expect(task.error).toContain("audio stream unavailable");
      expect(task.status).toBe("error");
    }
  });

  it("cleans once without starting concat or success callbacks on a late conflict", async () => {
    const worker = childProcess();
    spawn.mockReturnValueOnce(worker);
    const beforeConcat = vi.fn(async () => {
      expect(writeFile).toHaveBeenCalledOnce();
      throw new Error("output conflict");
    });
    const { task, onEnd, onError, errorEvent } = makeTask(1, beforeConcat);
    task.exec();
    await setImmediate();
    expect(beforeConcat).not.toHaveBeenCalled();
    worker.emit("close", 0);
    await setImmediate();

    expect(beforeConcat).toHaveBeenCalledOnce();
    expect(spawn).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledExactlyOnceWith("work");
    expect(onError).toHaveBeenCalledExactlyOnceWith("Error: output conflict");
    expect(errorEvent).toHaveBeenCalledOnce();
    expect(onEnd).not.toHaveBeenCalled();
    expect(task.status).toBe("error");
    expect(task.progress).toBeLessThan(100);
  });

  it.each(["list write", "concat spawn"])("preserves a failure during %s", async (stage) => {
    const worker = childProcess();
    spawn.mockReturnValueOnce(worker);
    const failure = new Error(stage);
    if (stage === "list write") {
      writeFile.mockRejectedValueOnce(failure);
    } else {
      spawn.mockImplementationOnce(() => {
        throw failure;
      });
    }
    const beforeConcat = vi.fn(async () => {});
    const { task, onEnd, onError } = makeTask(1, beforeConcat);
    task.exec();
    await setImmediate();
    worker.emit("close", 0);
    await setImmediate();

    expect(beforeConcat).toHaveBeenCalledTimes(stage === "list write" ? 0 : 1);
    expect(spawn).toHaveBeenCalledTimes(stage === "list write" ? 1 : 2);
    expect(remove).toHaveBeenCalledExactlyOnceWith("work");
    expect(onError).toHaveBeenCalledExactlyOnceWith(String(failure));
    expect(onEnd).not.toHaveBeenCalled();
  });

  it.each(["success", "cancel", "cancel and fail"])(
    "waits for validation and honors cancellation on %s",
    async (outcome) => {
      const worker = childProcess();
      const concat = childProcess();
      spawn.mockReturnValueOnce(worker).mockReturnValueOnce(concat);
      let finish!: () => void;
      const validation = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const { task, onEnd, onError } = makeTask(1, async () => {
        await validation;
        if (outcome === "cancel and fail") throw new Error("output conflict");
      });
      task.exec();
      await setImmediate();
      worker.emit("close", 0);
      await setImmediate();
      expect(spawn).toHaveBeenCalledOnce();
      expect(remove).not.toHaveBeenCalled();
      if (outcome !== "success") task.kill();
      finish();
      await setImmediate();
      if (outcome === "success") {
        expect(spawn).toHaveBeenCalledTimes(2);
        expect(remove).not.toHaveBeenCalled();
        concat.emit("close", 0);
        await setImmediate();
        expect(onEnd).toHaveBeenCalledExactlyOnceWith("final.mp4");
        expect(onError).not.toHaveBeenCalled();
      } else {
        expect(spawn).toHaveBeenCalledOnce();
        expect(onError).toHaveBeenCalledExactlyOnceWith("任务取消");
        expect(onEnd).not.toHaveBeenCalled();
      }
      expect(remove).toHaveBeenCalledExactlyOnceWith("work");
    },
  );
});

describe("parallel concat integrity", () => {
  const progress = ["-progress", "pipe:1"];

  async function startConcat(mode = "-y") {
    const first = childProcess();
    const second = childProcess();
    const concat = childProcess();
    spawn.mockReturnValueOnce(first).mockReturnValueOnce(second).mockReturnValueOnce(concat);
    const result = makeTask(2, undefined, [mode, ...progress], progress);
    result.task.exec();
    await setImmediate();
    second.stdout.write("frame=0\nprogress=continue\nframe=3\nprogress=end");
    second.emit("close", 0);
    first.stdout.write("frame=  2\r\npro");
    first.stdout.write("gress=end\r\n");
    first.emit("close", 0);
    await setImmediate();
    expect(spawn).toHaveBeenCalledTimes(3);
    return { ...result, concat };
  }

  it.each([
    ["-y", 2],
    ["-n", 4],
    ["-y", 0],
    ["-n", 6],
  ] as const)("blocks success with %s when concat writes %i of 5 frames", async (mode, count) => {
    const { task, concat, onEnd, onError, errorEvent } = await startConcat(mode);
    const endEvent = vi.fn();
    task.on("task-end", endEvent);
    concat.stdout.write(`frame=${count}\nprogress=end\n`);
    concat.stderr.write("private-name.mp4");
    expect(remove).not.toHaveBeenCalled();
    concat.emit("close", 0);
    await setImmediate();

    expect(onEnd).not.toHaveBeenCalled();
    expect(endEvent).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(`分片共 5 帧，拼接后 ${count} 帧`),
    );
    expect(task.error).not.toContain("private-name");
    expect(task.status).toBe("error");
    expect(task.progress).toBe(99);
    expect(errorEvent).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledExactlyOnceWith("work");
    expect(task.getPhaseTimings().map(({ phase }) => phase)).toEqual(["worker-batch", "concat"]);
  });

  it.each([
    "frame=5\nprogress=continue\nprogress=end\n",
    "other_frame=5\nprogress=end\n",
    "frame=2\nframe=5\nprogress=end\n",
    "frame=5.0\nprogress=end\n",
    "frame=N/A\nprogress=end\n",
    "frame=9007199254740992\nprogress=end\n",
  ])("requires a valid count in the final concat block (%#)", async (report) => {
    const { concat, onEnd, onError } = await startConcat();
    concat.stdout.write(report);
    concat.emit("close", 0);
    await setImmediate();
    expect(onEnd).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("无法确认拼接后的视频帧数"));
    expect(remove).toHaveBeenCalledOnce();
  });

  it("does not accept the suffix of an oversized line as a frame count", async () => {
    const { concat, onEnd, onError } = await startConcat();
    concat.stdout.write("x".repeat(8193));
    concat.stdout.write("frame=5\nprogress=end\n");
    concat.emit("close", 0);
    await setImmediate();
    expect(onEnd).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("无法确认拼接后的视频帧数"));
  });

  it.each(["-y", "-n"])("uses only final counts across chunks with %s", async (mode) => {
    const { task, concat, onEnd, onError } = await startConcat(mode);
    concat.stdout.write("frame=2\r\nprogress=continue\r\nfra");
    concat.stdout.write("me=   5\r\nout_time_us=500000\r\nprogress=e");
    concat.stdout.write("nd");
    concat.emit("close", 0);
    await setImmediate();
    expect(onEnd).toHaveBeenCalledExactlyOnceWith("final.mp4");
    expect(onError).not.toHaveBeenCalled();
    expect(task.progress).toBe(100);
    expect(task.getWorkerTimings().map((worker) => worker.frameCount)).toEqual([2, 3]);
    expect(remove).toHaveBeenCalledOnce();
  });

  it.each(["", "frame=2\n", "frame=2\nprogress=continue\nprogress=end\n"])(
    "stops before concat if a requested final worker count is missing (%#)",
    async (report) => {
      const worker = childProcess();
      spawn.mockReturnValueOnce(worker);
      const { task, onEnd, onError } = makeTask(1, undefined, ["-n", ...progress], progress);
      task.exec();
      await setImmediate();
      worker.stdout.write(report);
      worker.emit("close", 0);
      await setImmediate();
      expect(spawn).toHaveBeenCalledOnce();
      expect(writeFile).not.toHaveBeenCalled();
      expect(remove).toHaveBeenCalledOnce();
      expect(onEnd).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("无法确认分片"));
    },
  );

  it("stops other workers on an unverifiable segment and waits for close before cleanup", async () => {
    const first = childProcess();
    const second = childProcess();
    spawn.mockReturnValueOnce(first).mockReturnValueOnce(second);
    const { task, onEnd, onError } = makeTask(2, undefined, ["-y", ...progress], progress);
    task.exec();
    await setImmediate();
    second.stdout.write("frame=3\nprogress=continue\nframe=N/A\nprogress=end\n");
    second.emit("close", 0);
    await setImmediate();
    expect(first.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
    expect(remove).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    first.emit("close", null);
    await setImmediate();
    expect(remove).toHaveBeenCalledExactlyOnceWith("work");
    expect(writeFile).not.toHaveBeenCalled();
    expect(onEnd).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("无法确认分片 2/2"));
    expect(task.getPhaseTimings().map(({ phase }) => phase)).toEqual(["worker-batch"]);
    expect(task.getWorkerTimings()[1].frameCount).toBe(3);
  });

  it.each(["cancel", "nonzero exit"])("preserves %s on a short concat", async (cause) => {
    const { task, concat, onEnd, onError } = await startConcat();
    concat.stdout.write("frame=2\nprogress=end\n");
    concat.stderr.write("demux failed");
    if (cause === "cancel") task.kill();
    concat.emit("close", cause === "cancel" ? 0 : 1);
    await setImmediate();
    expect(onEnd).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(cause === "cancel" ? "任务取消" : "demux failed"),
    );
    expect(remove).toHaveBeenCalledOnce();
  });
});

describe("parallel burn final cleanup", () => {
  it.each([
    ["at concat close", "close", false],
    ["during cleanup", "cleanup", false],
    ["during failed cleanup", "cleanup", true],
    ["after removal but before the next microtask", "settled", false],
  ] as const)("honors cancellation %s without completing or cleaning twice", async (_, when, fail) => {
    const worker = childProcess();
    const concat = childProcess();
    spawn.mockReturnValueOnce(worker).mockReturnValueOnce(concat);
    let release!: () => void;
    const pending = new Promise<void>((resolve, reject) => {
      release = fail ? () => reject(new Error("directory busy")) : resolve;
    });
    remove.mockReturnValueOnce(pending);
    const { task, onEnd, onError, errorEvent } = makeTask(1);
    const endEvent = vi.fn();
    task.on("task-end", endEvent);
    task.exec();
    await setImmediate();
    worker.emit("close", 0);
    await setImmediate();
    concat.emit("close", 0);
    if (when === "close") expect(task.kill()).toBe(true);
    await setImmediate();

    expect(remove).toHaveBeenCalledExactlyOnceWith("work");
    expect(task.progress).toBe(99);
    expect(onError).not.toHaveBeenCalled();
    expect(onEnd).not.toHaveBeenCalled();
    if (when === "cleanup") expect(task.kill()).toBe(true);
    release();
    if (when === "settled") expect(task.kill()).toBe(true);
    expect(task.kill()).toBe(true);
    await setImmediate();

    expect(onEnd).not.toHaveBeenCalled();
    expect(endEvent).not.toHaveBeenCalled();
    expect(task.status).toBe("error");
    expect(task.progress).toBe(99);
    expect(onError).toHaveBeenCalledExactlyOnceWith("任务取消");
    expect(errorEvent).toHaveBeenCalledExactlyOnceWith({ taskId: task.taskId, error: "任务取消" });
    expect(task.kill()).toBeUndefined();
    expect(remove).toHaveBeenCalledOnce();
    expect(worker.kill).not.toHaveBeenCalled();
    expect(concat.kill).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(task.getPhaseTimings().map(({ phase }) => phase)).toEqual(["worker-batch", "concat"]);
  });

  it.each([false, true])("keeps success without cancellation, cleanup fails=%s", async (fail) => {
    const worker = childProcess();
    const concat = childProcess();
    spawn.mockReturnValueOnce(worker).mockReturnValueOnce(concat);
    if (fail) remove.mockRejectedValueOnce(new Error("directory busy"));
    const { task, onEnd, onError, errorEvent } = makeTask(1);
    const endEvent = vi.fn();
    task.on("task-end", endEvent);
    task.exec();
    await setImmediate();
    worker.emit("close", 0);
    await setImmediate();
    concat.emit("close", 0);
    await setImmediate();

    expect(task.kill()).toBeUndefined();
    expect(task.status).toBe("completed");
    expect(task.progress).toBe(100);
    expect(onEnd).toHaveBeenCalledExactlyOnceWith("final.mp4");
    expect(endEvent).toHaveBeenCalledExactlyOnceWith({ taskId: task.taskId });
    expect(onError).not.toHaveBeenCalled();
    expect(errorEvent).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledExactlyOnceWith("work");
  });
});

describe("ParallelFFmpegTask process lifecycle", () => {
  it("does not launch workers when cancelled while preparing the directory", async () => {
    const { task, onError, onEnd, errorEvent } = makeTask(2);
    task.exec();
    expect(ensureDir).toHaveBeenCalledOnce();
    task.kill();
    await setImmediate();

    expect(spawn).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledExactlyOnceWith("work");
    expect(onError).toHaveBeenCalledExactlyOnceWith("任务取消");
    expect(errorEvent).toHaveBeenCalledOnce();
    expect(onEnd).not.toHaveBeenCalled();
    expect(task.status).toBe("error");
  });

  it("stops launching after a synchronous spawn failure and waits for the first child", async () => {
    const first = childProcess();
    spawn.mockReturnValueOnce(first).mockImplementationOnce(() => {
      throw new TypeError("invalid worker argument");
    });
    const { task, onError, onEnd, errorEvent } = makeTask(3);
    task.exec();
    await setImmediate();

    expect(spawn).toHaveBeenCalledTimes(2);
    expect(first.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
    expect(remove).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    first.emit("close", null);
    await setImmediate();

    expect(remove).toHaveBeenCalledExactlyOnceWith("work");
    expect(onError).toHaveBeenCalledExactlyOnceWith("TypeError: invalid worker argument");
    expect(errorEvent).toHaveBeenCalledOnce();
    expect(onEnd).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("keeps the first asynchronous error and waits for close before cleanup", async () => {
    const missing = childProcess();
    missing.pid = undefined;
    spawn.mockReturnValueOnce(missing);
    const { task, onError, errorEvent } = makeTask(1);
    task.exec();
    await setImmediate();

    missing.emit("error", new Error("spawn failed"));
    await setImmediate();
    expect(remove).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    missing.emit("close", -1);
    await setImmediate();

    expect(remove).toHaveBeenCalledExactlyOnceWith("work");
    expect(onError).toHaveBeenCalledExactlyOnceWith("Error: spawn failed");
    expect(errorEvent).toHaveBeenCalledOnce();
    expect(missing.kill).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("does not remove the concat list until a failed concat process closes", async () => {
    const worker = childProcess();
    const concat = childProcess();
    concat.pid = undefined;
    spawn.mockReturnValueOnce(worker).mockReturnValueOnce(concat);
    const { task, onError, onEnd } = makeTask(1);
    task.exec();
    await setImmediate();
    worker.emit("close", 0);
    await setImmediate();
    expect(spawn).toHaveBeenCalledTimes(2);

    concat.emit("error", new Error("concat unavailable"));
    await setImmediate();
    expect(remove).not.toHaveBeenCalled();
    concat.emit("close", -1);
    await setImmediate();

    expect(remove).toHaveBeenCalledExactlyOnceWith("work");
    expect(onError).toHaveBeenCalledExactlyOnceWith("Error: concat unavailable");
    expect(onEnd).not.toHaveBeenCalled();
  });

  it("reports the original nonzero exit after its sibling has closed", async () => {
    const first = childProcess();
    const second = childProcess();
    spawn.mockReturnValueOnce(first).mockReturnValueOnce(second);
    const { task, onError } = makeTask(2);
    task.exec();
    await setImmediate();
    second.stderr.write("worker failed");
    second.emit("close", 1);
    expect(second.kill).not.toHaveBeenCalled();
    expect(first.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
    expect(remove).not.toHaveBeenCalled();
    first.emit("error", new Error("secondary error"));
    await setImmediate();
    expect(first.kill).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
    first.emit("close", null);
    await setImmediate();

    expect(onError).toHaveBeenCalledExactlyOnceWith(
      "Error: 并行压制分片 2/2 失败 (exit 1): worker failed",
    );
    expect(remove).toHaveBeenCalledExactlyOnceWith("work");
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("preserves the startup error even if cleanup fails with no children", async () => {
    spawn.mockImplementationOnce(() => {
      throw new Error("cannot start");
    });
    remove.mockRejectedValueOnce(new Error("directory busy"));
    const { task, onError } = makeTask(2);
    task.exec();
    await setImmediate();

    expect(spawn).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledExactlyOnceWith("work");
    expect(onError).toHaveBeenCalledExactlyOnceWith("Error: cannot start");
    expect(task.getWorkerTimings()).toEqual([]);
  });

  it("does not repeat termination if a running child reports an error during cancellation", async () => {
    const worker = childProcess();
    spawn.mockReturnValueOnce(worker);
    const { task, onError, onEnd } = makeTask(1);
    task.exec();
    await setImmediate();
    task.kill();
    worker.emit("error", new Error("termination in progress"));
    await setImmediate();

    expect(worker.kill.mock.calls.filter(([signal]) => signal === "SIGKILL")).toHaveLength(1);
    expect(remove).not.toHaveBeenCalled();
    worker.emit("close", null);
    await setImmediate();
    expect(remove).toHaveBeenCalledExactlyOnceWith("work");
    expect(onError).toHaveBeenCalledExactlyOnceWith("任务取消");
    expect(onEnd).not.toHaveBeenCalled();
  });

  it("does not launch concat when cancelled during the list write", async () => {
    const worker = childProcess();
    spawn.mockReturnValueOnce(worker);
    const beforeConcat = vi.fn(async () => {});
    const { task, onError, onEnd } = makeTask(1, beforeConcat);
    writeFile.mockImplementationOnce(async () => {
      task.kill();
    });
    task.exec();
    await setImmediate();
    worker.emit("close", 0);
    await setImmediate();

    expect(writeFile).toHaveBeenCalledOnce();
    expect(beforeConcat).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledExactlyOnceWith("work");
    expect(onError).toHaveBeenCalledExactlyOnceWith("任务取消");
    expect(onEnd).not.toHaveBeenCalled();
  });

  it("keeps progress, timing and successful concat when workers close out of order", async () => {
    const first = childProcess();
    const second = childProcess();
    const concat = childProcess();
    spawn.mockReturnValueOnce(first).mockReturnValueOnce(second).mockReturnValueOnce(concat);
    const { task, onError, onEnd } = makeTask(2);
    task.exec();
    await setImmediate();
    first.stdout.write("frame=2\nout_time_us=500000\n");
    expect(task.progress).toBe(25);
    second.emit("close", 0);
    await setImmediate();
    expect(writeFile).not.toHaveBeenCalled();
    first.emit("close", 0);
    await setImmediate();
    expect(writeFile).toHaveBeenCalledExactlyOnceWith(
      "work/concat-list.txt",
      "file '0.mp4'\nfile '1.mp4'",
      "utf8",
    );
    expect(task.progress).toBe(99);
    expect(remove).not.toHaveBeenCalled();
    concat.emit("close", 0);
    await setImmediate();

    expect(task.status).toBe("completed");
    expect(task.progress).toBe(100);
    expect(task.getWorkerTimings().map((worker) => worker.frameCount)).toEqual([2, 0]);
    expect(task.getPhaseTimings().map((timing) => timing.phase)).toEqual(["worker-batch", "concat"]);
    expect(onEnd).toHaveBeenCalledExactlyOnceWith("final.mp4");
    expect(onError).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledExactlyOnceWith("work");
  });
});
