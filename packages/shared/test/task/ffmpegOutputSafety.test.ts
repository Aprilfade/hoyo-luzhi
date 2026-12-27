import { setImmediate } from "node:timers/promises";
import fs from "fs-extra";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { appConfig } from "../../src/config.js";
import { APP_DEFAULT_CONFIG } from "../../src/enum.js";
import { FFmpegTask, taskQueue } from "../../src/task/task.js";
import { mergeAssMp4 } from "../../src/task/video.js";
import * as utils from "../../src/utils/index.js";
import log from "../../src/utils/log.js";

const { stat } = vi.hoisted(() => ({ stat: vi.fn() }));
vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
  stat,
}));
vi.mock("../../src/utils/log.js", () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const video = "原片 12.mp4";
const output = "成品 12.mp4";
const ids = new Map<string, bigint>();
const changes = new Map<string, { size?: bigint; mtimeNs?: bigint; ctimeNs?: bigint }>();
const initialTime = 1700000000000000000n;

beforeEach(() => {
  ids.clear();
  changes.clear();
  vi.mocked(log.warn).mockClear();
  ids.set(video, 1n);
  stat.mockReset().mockImplementation(async (file: string) => {
    if (!ids.has(file)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
    return {
      dev: 2n,
      ino: ids.get(file)!,
      size: 100n,
      mtimeNs: initialTime,
      ctimeNs: initialTime,
      ...changes.get(file),
      isFile: () => true,
    };
  });
  vi.spyOn(appConfig, "getAll").mockReturnValue({
    ...APP_DEFAULT_CONFIG,
    customExecPath: true,
    ffmpegPath: "mock-ffmpeg",
    ffprobePath: "mock-ffprobe",
  });
  vi.spyOn(taskQueue, "addTask").mockImplementation(() => {});
  vi.spyOn(utils, "pathExists").mockImplementation(async (file) => ids.has(file));
  vi.spyOn(utils, "trashItem").mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// 保留真实命令构造与任务监听器。文件号、队列、启动和回收均为模拟。
async function queue(
  override: boolean,
  outputPath = output,
  extraOptions?: string,
  removeOrigin = true,
) {
  const task = await mergeAssMp4(
    { videoFilePath: video, outputPath, assFilePath: undefined, hotProgressFilePath: undefined },
    { removeOrigin, disableParallelBurn: true, override },
    { encoder: "copy", audioCodec: "copy", extraOptions },
  );
  if (!(task instanceof FFmpegTask)) throw new Error("expected serial task");
  const command = task.command!;
  const run = vi.spyOn(command, "run").mockImplementation(() => {});
  const success = vi.fn();
  const failure = vi.fn();
  task.on("task-end", success);
  task.on("task-error", failure);
  return { task, command, run, success, failure };
}

function expectProtected(result: Awaited<ReturnType<typeof queue>>, reason: string) {
  const { task, command, success, failure } = result;
  expect(success).not.toHaveBeenCalled();
  expect(utils.trashItem).not.toHaveBeenCalled();
  expect(task.status).toBe("error");
  expect(task.error).toContain(reason);
  expect(task.error).not.toContain(output);
  expect(failure).toHaveBeenCalledExactlyOnceWith({ taskId: task.taskId, error: task.error });
  expect(task.command).toBeUndefined();
  expect(command.eventNames()).toHaveLength(0);
}

describe("serial burn output safety", () => {
  it.each([output, "file:" + output])("protects %s in the actual argument list", async (file) => {
    const { task, command } = await queue(false, file);
    const args = command._getArguments();
    expect(args).not.toContain("-y");
    expect(args).toContain("-n");
    expect(args.slice(args.indexOf("-progress"), args.indexOf("-progress") + 2)).toEqual([
      "-progress",
      "pipe:1",
    ]);
    expect(args.at(-1)).toBe("file:" + output);
    expect(task.output).toBe(file);
  });

  it.each([false, true])("rechecks a queued destination, override=%s", async (override) => {
    const result = await queue(override);
    ids.set(output, override ? 1n : 2n);
    result.task.exec();
    await setImmediate();
    expect(result.run).not.toHaveBeenCalled();
    expectProtected(result, override ? "指向同一文件" : "已存在");
  });

  it("checks the local name behind a file: output before queueing", async () => {
    ids.set(output, 2n);
    await expect(queue(false, "file:" + output)).rejects.toThrow("已存在");
    expect(taskQueue.addTask).not.toHaveBeenCalled();
  });

  it("allows only the first queued writer to finish at the same destination", async () => {
    const first = await queue(false);
    const second = await queue(false);
    first.task.exec();
    await setImmediate();
    expect(first.run).toHaveBeenCalledOnce();
    ids.set(output, 2n);
    first.command.emit("end", "frame=2\nprogress=end\n");
    await setImmediate();
    expect(first.success).toHaveBeenCalledOnce();
    vi.mocked(utils.trashItem).mockClear();
    second.task.exec();
    await setImmediate();
    expect(second.run).not.toHaveBeenCalled();
    expectProtected(second, "已存在");
  });

  it.each(["exists", "stat"])("keeps a failed %s recheck private", async (step) => {
    const result = await queue(false);
    const error = Object.assign(new Error(output), { code: "EACCES" });
    if (step === "exists") vi.mocked(utils.pathExists).mockRejectedValueOnce(error);
    else stat.mockRejectedValueOnce(error);
    result.task.exec();
    await setImmediate();
    expect(result.run).not.toHaveBeenCalled();
    expectProtected(result, "无法确认");
  });

  it.each([
    ["kill", false],
    ["kill", true],
    ["interrupt", false],
    ["interrupt", true],
  ] as const)("handles %s during recheck, late conflict=%s", async (action, conflict) => {
    const result = await queue(false);
    let resolve!: (exists: boolean) => void;
    const pending = new Promise<boolean>((done) => {
      resolve = done;
    });
    vi.mocked(utils.pathExists).mockReturnValueOnce(pending);
    const stop = vi.spyOn(result.command, "kill").mockReturnThis();
    result.task.exec();
    result.task.exec();
    expect(result.task.pause()).toBeUndefined();
    expect(result.task[action]()).toBe(true);
    expectProtected(result, "取消");
    resolve(conflict);
    await setImmediate();
    expect(stop).not.toHaveBeenCalled();
    expect(result.run).not.toHaveBeenCalled();
    expectProtected(result, "取消");
  });

  it("treats cancellation after run as stronger than a final progress record", async () => {
    const result = await queue(false);
    result.task.exec();
    await setImmediate();
    expect(result.run).toHaveBeenCalledOnce();
    result.task.kill();
    ids.set(output, 2n);
    result.command.emit("end", "frame=2\nprogress=end\n");
    await setImmediate();
    expectProtected(result, "取消");
  });

  it("starts just once and handles a synchronous run failure", async () => {
    const result = await queue(false);
    result.run.mockImplementationOnce(() => {
      throw new Error("launch failed");
    });
    result.task.exec();
    result.task.exec();
    await setImmediate();
    expect(result.run).toHaveBeenCalledOnce();
    expectProtected(result, "launch failed");
  });

  it("preserves a process error even with a final progress record", async () => {
    const result = await queue(false);
    result.task.exec();
    await setImmediate();
    result.command.emit("error", new Error("copy failed"), "frame=2\nprogress=end\n");
    expectProtected(result, "copy failed");
  });

  it("rejects a conflicting custom overwrite option before queueing", async () => {
    await expect(queue(false, output, "-y")).rejects.toThrow("覆盖");
    expect(taskQueue.addTask).not.toHaveBeenCalled();
  });

  it("keeps independent custom arguments and public paths intact", async () => {
    const { command, task } = await queue(false, output, "-movflags +faststart");
    const args = command._getArguments();
    expect(args.slice(args.indexOf("-movflags"), args.indexOf("-movflags") + 2)).toEqual([
      "-movflags",
      "+faststart",
    ]);
    expect(args).toContain("-n");
    expect(task.extra?.inputFiles).toEqual([video]);
    expect(task.output).toBe(output);
  });

  it.each(["pipe:1", "pipe:", "-"])("reuses custom stdout progress on %s", async (pipe) => {
    const { command } = await queue(true, output, `-progress ${pipe}`);
    const args = command._getArguments();
    expect(args.filter((arg) => arg === "-progress")).toHaveLength(1);
    expect(args[args.indexOf("-progress") + 1]).toBe(pipe);
  });

  it.each([
    [true, "-progress pipe:2"],
    [false, "-progress pipe:2"],
    [true, "-progress pipe:1 -progress pipe:2"],
    [true, "-progress"],
  ] as const)("rejects unusable progress options (%#)", async (override, custom) => {
    await expect(queue(override, output, custom)).rejects.toThrow("进度");
    expect(taskQueue.addTask).not.toHaveBeenCalled();
  });

  it("uses the original progress settings if the caller reuses the options", async () => {
    const options = { encoder: "copy" as const, extraOptions: "-progress pipe:1" };
    const pending = mergeAssMp4(
      {
        videoFilePath: video,
        outputPath: output,
        assFilePath: undefined,
        hotProgressFilePath: undefined,
      },
      { removeOrigin: true, override: true, disableParallelBurn: true },
      options,
    );
    options.extraOptions = "-progress pipe:2";
    const task = await pending;
    if (!(task instanceof FFmpegTask)) throw new Error("expected serial task");
    const args = task.command!._getArguments();
    expect(args).not.toContain("pipe:2");
    expect(args[args.indexOf("-progress") + 1]).toBe("pipe:1");
  });

  it("preserves custom progress when no check needs stdout", async () => {
    const { command } = await queue(true, output, "-progress pipe:2", false);
    const args = command._getArguments();
    expect(args.filter((arg) => arg === "-progress")).toHaveLength(1);
    expect(args[args.indexOf("-progress") + 1]).toBe("pipe:2");
  });

  it.each([null, "", "progress=continue\n", "other_progress=end", "progress=end\nframe=1"])(
    "never recycles the source without a final progress record (%#)",
    async (stdout) => {
      const result = await queue(false);
      result.task.exec();
      await setImmediate();
      expect(result.run).toHaveBeenCalledOnce();
      ids.set(output, 2n);
      result.command.emit("end", stdout, output + " already exists");
      await setImmediate();
      expectProtected(result, "未确认");
    },
  );

  it.each([false, true])("keeps input at zero frames, override=%s", async (override) => {
    const result = await queue(override, output, "-frames:v 0");
    result.task.exec();
    await setImmediate();
    expect(result.run).toHaveBeenCalledOnce();
    ids.set(output, 2n);
    result.command.emit(
      "end",
      "frame=2\nprogress=continue\nframe=0\nout_time_us=200000\nprogress=end\n",
    );
    await setImmediate();
    expectProtected(result, "未输出视频帧");
  });

  it.each([
    "progress=end",
    "frame=3\nprogress=continue\nprogress=end\n",
    "other_frame=1\nprogress=end",
    "frame=2\nframe=2\nprogress=end",
    "frame=-1\nprogress=end",
    "frame=1.5\nprogress=end",
    "frame=N/A\nprogress=end",
    "frame=9007199254740992\nprogress=end",
  ])("requires one valid frame count in the final block (%#)", async (stdout) => {
    const result = await queue(false);
    result.task.exec();
    await setImmediate();
    ids.set(output, 2n);
    result.command.emit("end", stdout);
    await setImmediate();
    expectProtected(result, "无法确认");
  });

  it("requires a completed report before recycling even when overwrite is enabled", async () => {
    const result = await queue(true);
    result.task.exec();
    await setImmediate();
    ids.set(output, 2n);
    result.command.emit("end", "frame=2\nprogress=continue\n");
    await setImmediate();
    expectProtected(result, "未确认");
  });

  it.each([
    ["增长", video, { size: 101n }],
    ["截短", video, { size: 99n }],
    ["同大小改写", video, { mtimeNs: initialTime + 1n }],
    ["恢复修改时间", video, { ctimeNs: initialTime + 1n }],
    ["成品为空", output, { size: 0n }],
  ] as const)("有正帧数但检测到%s时保留原片", async (_, file, change) => {
    const { task, command, success, failure } = await queue(false);
    task.exec();
    await setImmediate();
    ids.set(output, 2n);
    changes.set(file, change);
    command.emit("end", "frame=2\nprogress=end\n");
    await setImmediate();
    expect(success).toHaveBeenCalledOnce();
    expect(failure).not.toHaveBeenCalled();
    expect(utils.trashItem).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("跳过清理"));
    expect(JSON.stringify(vi.mocked(log.warn).mock.calls).includes("12.mp4")).toBe(false);
  });

  it("只要求删除字幕时保留排队后原地编辑的字幕", async () => {
    const subtitle = "edited.srt";
    ids.set(subtitle, 3n);
    const unlink = vi.spyOn(fs, "unlink").mockImplementation(async () => {});
    const task = await mergeAssMp4(
      {
        videoFilePath: video,
        outputPath: output,
        assFilePath: undefined,
        hotProgressFilePath: undefined,
        subtitlePath: subtitle,
      },
      { removeOrigin: false, removeSubtitle: true, disableParallelBurn: true },
      { encoder: "libx264", audioCodec: "copy" },
    );
    if (!(task instanceof FFmpegTask)) throw new Error("expected serial task");
    const command = task.command!;
    vi.spyOn(command, "run").mockImplementation(() => {});
    changes.set(subtitle, { mtimeNs: initialTime + 1n });
    task.exec();
    await setImmediate();
    ids.set(output, 2n);
    command.emit("end", "frame=2\nprogress=end\n");
    await setImmediate();
    expect(task.status).toBe("completed");
    expect(unlink).not.toHaveBeenCalled();
    expect(utils.trashItem).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(vi.mocked(log.warn).mock.calls).includes(subtitle)).toBe(false);
  });

  it.each([0, 2])("verifies frames for subtitle removal alone, frames=%i", async (frames) => {
    const subtitle = "caption.srt";
    const overlay = "overlay.mp4";
    const ass = "comments.ass";
    ids.set(subtitle, 3n);
    ids.set(overlay, 4n);
    ids.set(ass, 5n);
    const unlink = vi.spyOn(fs, "unlink").mockImplementation(async () => {});
    const task = await mergeAssMp4(
      {
        videoFilePath: video,
        outputPath: output,
        assFilePath: ass,
        hotProgressFilePath: overlay,
        subtitlePath: subtitle,
      },
      { removeOrigin: false, removeSubtitle: true, disableParallelBurn: true, override: true },
      { encoder: "libx264", audioCodec: "copy" },
    );
    if (!(task instanceof FFmpegTask)) throw new Error("expected serial task");
    const command = task.command!;
    vi.spyOn(command, "run").mockImplementation(() => {});
    expect(command._getArguments()).toContain("-progress");
    task.exec();
    await setImmediate();
    ids.set(output, 2n);
    command.emit("end", `frame=${frames}\nprogress=end\n`);
    await setImmediate();
    expect(task.status).toBe(frames ? "completed" : "error");
    expect(utils.trashItem).not.toHaveBeenCalled();
    expect(unlink.mock.calls).toEqual(frames ? [[overlay], [subtitle]] : [[overlay]]);
  });

  it.each([true, false])("keeps existing checks without cleanup, override=%s", async (override) => {
    const { command, task, success } = await queue(override, output, undefined, false);
    expect(command._getArguments().includes("-progress")).toBe(!override);
    task.exec();
    await setImmediate();
    ids.set(output, 2n);
    command.emit("end", override ? "" : "progress=end");
    await setImmediate();
    expect(success).toHaveBeenCalledOnce();
    expect(utils.trashItem).not.toHaveBeenCalled();
  });

  it.each([
    [true, "frame=0\nprogress=continue\nframe=  2\nprogress=end"],
    [false, "frame=2\r\nprogress=end\r\n"],
    [false, "frame=1\nprogress=end"],
  ] as const)("keeps successful cleanup (%#)", async (override, stdout) => {
    const { task, run, command, success, failure } = await queue(override);
    const args = command._getArguments();
    expect(args.filter((arg) => arg === "-progress")).toHaveLength(1);
    expect(args[args.indexOf("-progress") + 1]).toBe("pipe:1");
    if (override) {
      ids.set(output, 2n);
      expect(args).toContain("-y");
      expect(args).not.toContain("-n");
    }
    task.exec();
    await setImmediate();
    expect(run).toHaveBeenCalledOnce();
    ids.set(output, 2n);
    command.emit("end", stdout);
    await setImmediate();
    expect(task.status).toBe("completed");
    expect(success).toHaveBeenCalledOnce();
    expect(failure).not.toHaveBeenCalled();
    expect(utils.trashItem).toHaveBeenCalledExactlyOnceWith(video);
  });
});
