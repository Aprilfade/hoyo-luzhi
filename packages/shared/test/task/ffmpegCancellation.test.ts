import { EventEmitter } from "node:events";
import { inspect } from "node:util";

import { afterEach, describe, expect, it, vi } from "vitest";

import { FFmpegTask } from "../../src/task/task.js";
import * as utils from "../../src/utils/index.js";
import log from "../../src/utils/log.js";

import type ffmpeg from "@renmu/fluent-ffmpeg";

const native = vi.hoisted(() => ({ suspend: vi.fn(), resume: vi.fn() }));
vi.mock("node:module", async (importOriginal) => {
  const mod = await importOriginal<typeof import("node:module")>();
  return {
    ...mod,
    createRequire(url: string | URL) {
      const load = mod.createRequire(url);
      return Object.assign((name: string) => (name === "ntsuspend" ? native : load(name)), load);
    },
  };
});
vi.mock("../../src/utils/log.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

function setup(windows = false) {
  vi.spyOn(utils, "isWin32", "get").mockReturnValue(windows);
  const proc = { pid: 123, stdin: { write: vi.fn() } };
  const command = Object.assign(new EventEmitter(), {
    _getArguments: () => [],
    run: vi.fn(),
    kill: vi.fn(),
    ffmpegProc: proc as typeof proc | undefined,
  });
  const onStart = vi.fn();
  const onEnd = vi.fn();
  const onError = vi.fn();
  const onProgress = vi.fn((progress) => progress);
  const task = new FFmpegTask(
    command as unknown as ffmpeg.FfmpegCommand,
    { output: "test.mp4" },
    { onEnd, onError, onStart, onProgress },
  );
  const success = vi.fn();
  const failure = vi.fn();
  task.on("task-end", success);
  task.on("task-error", failure);
  return { command, proc, task, success, failure, onEnd, onError, onStart, onProgress };
}

function expectCancelled(run: ReturnType<typeof setup>) {
  const { command, task, success, failure, onEnd, onError } = run;
  expect(onEnd).not.toHaveBeenCalled();
  expect(success).not.toHaveBeenCalled();
  expect(task.status).toBe("error");
  expect(task.error).toContain("取消");
  expect(task.endTime).toBeDefined();
  expect(onError).toHaveBeenCalledExactlyOnceWith(task.error);
  expect(failure).toHaveBeenCalledExactlyOnceWith({ taskId: task.taskId, error: task.error });
  expect(task.command).toBeUndefined();
  expect(command.eventNames()).toHaveLength(0);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe("serial FFmpeg cancellation", () => {
  it.each([false, true])("blocks late success and progress, Windows=%s", (windows) => {
    const run = setup(windows);
    const { task, command } = run;
    task.exec();
    command.emit("start", "test");
    command.emit("progress", { percent: 41 });
    expect(task.kill()).toBe(true);
    task.kill();
    expect(command.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
    expect(run.onError).not.toHaveBeenCalled();
    command.emit("progress", { percent: 100 });
    command.emit("end");
    expectCancelled(run);
    expect(task.progress).toBe(41);
    expect(run.onProgress).toHaveBeenCalledOnce();
  });

  it("records cancellation before kill can synchronously emit end", () => {
    const run = setup();
    run.task.exec();
    run.command.emit("start", "test");
    run.command.kill.mockImplementationOnce(() => run.command.emit("end"));
    expect(run.task.kill()).toBe(true);
    expectCancelled(run);
  });

  it.each([false, true])("stops a late process once, Windows=%s", (windows) => {
    const run = setup(windows);
    const { command, task } = run;
    command.ffmpegProc = undefined;
    task.exec();
    expect(task.kill()).toBe(true);
    expect(command.kill).not.toHaveBeenCalled();
    expect(native.resume).not.toHaveBeenCalled();
    expect(run.failure).not.toHaveBeenCalled();
    command.ffmpegProc = run.proc;
    command.emit("start", "test");
    command.emit("start", "test");
    expect(run.onStart).not.toHaveBeenCalled();
    expect(task.status).not.toBe("running");
    expect(command.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
    command.emit("end");
    expectCancelled(run);
  });

  it("still stops a paused Windows process if resume fails", () => {
    const run = setup(true);
    run.task.exec();
    run.command.emit("start", "test");
    run.task.pause();
    native.resume.mockImplementationOnce(() => {
      throw new Error("demo11-private");
    });
    expect(run.task.kill()).toBe(true);
    expect(native.resume).toHaveBeenCalledOnce();
    expect(run.command.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
    run.command.emit("end");
    expectCancelled(run);
    expect(inspect(vi.mocked(log.warn).mock.calls)).not.toContain("demo11");
  });

  it("allows retry after a failed signal without allowing success", () => {
    const run = setup();
    run.task.exec();
    run.command.emit("start", "test");
    run.command.kill.mockImplementationOnce(() => {
      throw new Error("demo11-signal");
    });
    expect(run.task.kill()).toBe(false);
    expect(run.failure).not.toHaveBeenCalled();
    expect(run.task.action).toEqual(["kill"]);
    expect(run.task.kill()).toBe(true);
    expect(run.command.kill).toHaveBeenCalledTimes(2);
    run.command.emit("end");
    expectCancelled(run);
    expect(inspect(vi.mocked(log.warn).mock.calls)).not.toContain("demo11");
  });

  it("keeps a delayed launch error without waiting for start", () => {
    const run = setup(true);
    run.command.ffmpegProc = undefined;
    run.task.exec();
    run.task.kill();
    run.command.emit("error", new Error("launch failed"));
    expect(run.command.kill).not.toHaveBeenCalled();
    expect(run.onError).toHaveBeenCalledExactlyOnceWith("Error: launch failed");
    expect(run.failure).toHaveBeenCalledOnce();
    expect(run.onEnd).not.toHaveBeenCalled();
    expect(run.task.command).toBeUndefined();
  });

  it("never accepts a late success even if a deferred kill throws", () => {
    const run = setup(true);
    run.command.ffmpegProc = undefined;
    run.task.exec();
    run.task.kill();
    run.command.ffmpegProc = run.proc;
    run.command.kill.mockImplementationOnce(() => {
      throw new Error("process already exited");
    });
    run.command.emit("start", "test");
    run.task.pause();
    run.task.interrupt();
    expect(native.suspend).not.toHaveBeenCalled();
    expect(run.proc.stdin.write).not.toHaveBeenCalled();
    expect(run.onStart).not.toHaveBeenCalled();
    run.command.emit("end");
    expectCancelled(run);
  });

  it.each([false, true])("interrupts a paused process, force=%s", (force) => {
    const run = setup();
    run.task.exec();
    run.command.emit("start", "test");
    run.task.pause();
    run.task.interrupt();
    run.task.interrupt();
    expect(run.command.kill.mock.calls).toEqual([["SIGSTOP"], ["SIGCONT"]]);
    expect(run.proc.stdin.write).toHaveBeenCalledExactlyOnceWith("q");
    if (force) run.task.kill();
    run.command.emit("end");
    if (force) expectCancelled(run);
    else expect(run.task.error).toContain("isInterrupted");
    expect(run.failure).toHaveBeenCalledOnce();
    expect(run.success).not.toHaveBeenCalled();
    expect(run.onEnd).not.toHaveBeenCalled();
  });

  it("keeps the process error if kill emits it immediately", () => {
    const run = setup(true);
    run.task.exec();
    run.command.emit("start", "test");
    run.command.kill.mockImplementationOnce(() => run.command.emit("error", new Error("stopped")));
    expect(run.task.kill()).toBe(true);
    expect(run.onError).toHaveBeenCalledExactlyOnceWith("Error: stopped");
    expect(run.failure).toHaveBeenCalledOnce();
    expect(run.onEnd).not.toHaveBeenCalled();
    expect(run.task.command).toBeUndefined();
  });

  it.each([false, true])("preserves actual process errors, killed=%s", (killed) => {
    const run = setup();
    run.task.exec();
    run.command.emit("start", "test");
    if (killed) run.task.kill();
    run.command.emit("error", new Error("encoder stopped"));
    expect(run.onError).toHaveBeenCalledExactlyOnceWith("Error: encoder stopped");
    expect(run.failure).toHaveBeenCalledOnce();
    expect(run.onEnd).not.toHaveBeenCalled();
    expect(run.task.command).toBeUndefined();
  });

  it("keeps pending cancellation free of child operations", () => {
    const run = setup(true);
    expect(run.task.kill()).toBe(true);
    expect(run.task.status).toBe("canceled");
    expect(run.command.eventNames()).toHaveLength(0);
    expect(run.command.kill).not.toHaveBeenCalled();
    expect(run.onEnd).not.toHaveBeenCalled();
    expect(run.onError).not.toHaveBeenCalled();
  });

  it("keeps a normal completion and ignores a later cancellation", () => {
    const run = setup();
    run.task.exec();
    run.command.emit("start", "test");
    run.command.emit("end");
    expect(run.task.kill()).toBeUndefined();
    expect(run.task.status).toBe("completed");
    expect(run.task.progress).toBe(100);
    expect(run.onEnd).toHaveBeenCalledExactlyOnceWith("test.mp4");
    expect(run.success).toHaveBeenCalledOnce();
    expect(run.failure).not.toHaveBeenCalled();
  });
});
