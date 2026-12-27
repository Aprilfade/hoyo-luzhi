import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { inspect } from "node:util";
import ffmpeg from "@renmu/fluent-ffmpeg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { appConfig } from "../../src/config.js";
import { APP_DEFAULT_CONFIG } from "../../src/enum.js";
import { FFmpegTask, taskQueue } from "../../src/task/task.js";
import {
  analyzeResolutionChanges,
  burn,
  convertImage2Video,
  cut,
  mergeAssMp4,
  mergeVideos,
  parseMeta,
  pasrseMetadata,
  readXmlTimestamp,
} from "../../src/task/video.js";
import * as utils from "../../src/utils/index.js";
import log from "../../src/utils/log.js";

const { execFile, spawn, rm } = vi.hoisted(() => ({
  execFile: vi.fn(),
  spawn: vi.fn(),
  rm: vi.fn(),
}));
vi.mock("node:child_process", () => ({ execFile, spawn }));
vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  stat: async () => {
    throw Object.assign(new Error("demo14 missing"), { code: "ENOENT" });
  },
}));
vi.mock("fs-extra", () => ({
  default: { pathExists: async () => true, writeFile: vi.fn(), rm },
}));
vi.mock("../../src/db/index.js", () => ({ recordHistoryService: { query: () => undefined } }));
vi.mock("../../src/utils/log.js", () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const video = "demo14 原片.mp4";
const output = "demo14 成品.mp4";
const files = {
  videoFilePath: video,
  outputPath: output,
  assFilePath: undefined,
  hotProgressFilePath: undefined,
};
const options = { removeOrigin: false, disableParallelBurn: true, override: true };
const timestamp = 1700000123;

function checkLogs() {
  const calls = [log.debug, log.info, log.warn, log.error, console.error].flatMap(
    (fn) => vi.mocked(fn).mock.calls,
  );
  const text = inspect(calls, { depth: null, maxArrayLength: null, maxStringLength: null });
  // 断言只报告是否命中，不在失败信息里重放日志。
  expect(text.includes("demo14") || text.includes(String(timestamp))).toBe(false);
}

function serial(task: Awaited<ReturnType<typeof mergeAssMp4>>) {
  if (!(task instanceof FFmpegTask) || !task.command) throw new Error("预期串行命令");
  const command = task.command;
  const run = vi.spyOn(command, "run").mockImplementation(() => {});
  return { task, command, run };
}

describe("serial FFmpeg log privacy", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(appConfig, "getAll").mockReturnValue({
      ...APP_DEFAULT_CONFIG,
      customExecPath: true,
      ffmpegPath: "demo14-ffmpeg",
      ffprobePath: "demo14-ffprobe",
    });
    vi.spyOn(taskQueue, "addTask").mockImplementation(() => {});
    vi.spyOn(utils, "pathExists").mockResolvedValue(true);
    vi.spyOn(utils, "getTempPath").mockReturnValue("demo14 temp");
    vi.spyOn(utils, "parseSavePath").mockResolvedValue("demo14 dir");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("does not request arguments merely to log a queued task", () => {
    const command = ffmpeg(video).output(output);
    const getArgs = vi.spyOn(command, "_getArguments");
    const task = new FFmpegTask(command, { name: video, output }, {});
    expect(getArgs).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(`ffmpeg task ${task.taskId} queued`);
    checkLogs();
  });

  it("keeps paths, subtitles and custom metadata in the command only", async () => {
    const { task, command, run } = serial(
      await mergeAssMp4(
        { ...files, assFilePath: "demo14 字幕.ass" },
        { ...options, startTimestamp: timestamp },
        { encoder: "libx264", extraOptions: "-metadata comment=demo14" },
      ),
    );
    const args = command._getArguments();
    expect(args).toContain(video);
    expect(args).toContain("comment=demo14");
    expect(args.join(" ")).toContain("demo14 字幕.ass");
    expect(args.at(-1)).toBe(output);
    expect(task.extra?.inputFiles).toEqual([video, "demo14 字幕.ass"]);
    task.exec();
    await setImmediate();
    expect(run).toHaveBeenCalledOnce();
    command.emit("start", "demo14 exe\n" + args.join(" "));
    command.emit("end");
    expect(task.status).toBe("completed");
    expect(log.info).toHaveBeenCalledWith(`ffmpeg task ${task.taskId} start`);
    expect(log.info).toHaveBeenCalledWith(`ffmpeg task ${task.taskId} end`);
    checkLogs();
  });

  it("keeps the CPU fallback diagnostic without logging the command line", async () => {
    execFile.mockImplementationOnce((_file, _args, _opts, done) =>
      done(null, "Encoders:\n ------\n V....D libx264 video\n"),
    );
    const { command } = serial(
      await mergeAssMp4(files, options, { encoder: "h264_nvenc", decode: true }),
    );
    expect(command._getArguments()).toContain("libx264");
    expect(execFile).toHaveBeenCalledOnce();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("libx264"));
    command.emit("start", "demo14 fallback");
    checkLogs();
  });

  it.each(["preflight", "launch", "process", "verification", "cancelled"])(
    "reports %s without logging error details",
    async (phase) => {
      vi.mocked(utils.pathExists).mockImplementation(async (file) => file === video);
      const { task, command, run } = serial(
        await mergeAssMp4(files, { ...options, override: false }, { encoder: "copy" }),
      );
      const failure = vi.fn();
      task.on("task-error", failure);
      if (phase === "preflight") vi.mocked(utils.pathExists).mockResolvedValue(true);
      if (phase === "launch") {
        run.mockImplementationOnce(() => {
          throw new Error("demo14 launch");
        });
      }
      task.exec();
      if (phase === "cancelled") task.kill();
      await setImmediate();
      if (phase === "process") {
        command.emit("start", "demo14 command");
        command.emit("error", new Error("demo14 failed"), "", "demo14 stderr");
        expect(task.error).toContain("demo14 failed");
      }
      if (phase === "verification") command.emit("end", "demo14 progress");
      expect(failure).toHaveBeenCalledExactlyOnceWith({ taskId: task.taskId, error: task.error });
      expect(task.command).toBeUndefined();
      checkLogs();
      const outcome = phase === "cancelled" ? phase : "failed during " + phase;
      expect(log.error).toHaveBeenCalledExactlyOnceWith(`ffmpeg task ${task.taskId} ${outcome}`);
    },
  );

  it("distinguishes an asynchronous launch error before start", async () => {
    const { task, command } = serial(await mergeAssMp4(files, options, { encoder: "copy" }));
    task.exec();
    await setImmediate();
    command.emit("error", new Error("demo14 cannot start"));
    expect(task.error).toContain("demo14 cannot start");
    expect(task.command).toBeUndefined();
    checkLogs();
    expect(log.error).toHaveBeenCalledExactlyOnceWith(
      `ffmpeg task ${task.taskId} failed during launch`,
    );
  });

  it("keeps the video verification stage when the last block reports zero frames", () => {
    const command = ffmpeg(video).output(output);
    const onEnd = vi.fn();
    const task = new FFmpegTask(
      command,
      { name: video, output, requireVideoFrames: true },
      { onEnd },
    );
    command.emit("start", "demo14 command");
    command.emit("end", "frame=0\nprogress=end\n", "demo14 details");
    expect(task.error).toContain("未输出视频帧");
    expect(onEnd).not.toHaveBeenCalled();
    checkLogs();
    expect(log.error).toHaveBeenCalledExactlyOnceWith(
      `ffmpeg task ${task.taskId} failed during verification`,
    );
  });

  it("keeps cut and burn destinations out of entry logs", async () => {
    vi.spyOn(ffmpeg, "ffprobe").mockImplementation((...args: any[]) => {
      args.at(-1)(null, { streams: [], format: { duration: 1 } });
    });
    await cut(
      { videoFilePath: video },
      output,
      { encoder: "copy" },
      { saveType: 1, override: true },
    );
    await burn({ videoFilePath: video, subtitleFilePath: "demo14.xml" }, output, {
      ignoreDanmu: true,
      danmaOptions: {} as Parameters<typeof burn>[2]["danmaOptions"],
      ffmpegOptions: { encoder: "libx264" },
      hasHotProgress: false,
      hotProgressOptions: { interval: 30, height: 60, color: "#fff", fillColor: "#000" },
      override: true,
    });
    expect(taskQueue.addTask).toHaveBeenCalledTimes(2);
    checkLogs();
  });

  it("removes the image folder without logging it", async () => {
    const task = await convertImage2Video("demo14 folder", output, { removeOrigin: true });
    task.command!.emit("end");
    await setImmediate();
    expect(rm).toHaveBeenCalledExactlyOnceWith("demo14 folder", { recursive: true, force: true });
    checkLogs();
  });

  it.each([true, false])("omits merge metadata and probe errors, rejected=%s", async (failed) => {
    vi.spyOn(ffmpeg, "ffprobe").mockImplementation((...args: any[]) => {
      args.at(-1)(failed ? new Error("demo14 probe") : null, {
        format: { duration: 0, filename: video },
      });
    });
    await mergeVideos([video, "other.mp4"], {
      output,
      removeOrigin: false,
      saveOriginPath: false,
      keepFirstVideoMeta: false,
    });
    expect(taskQueue.addTask).toHaveBeenCalledOnce();
    expect(log.error).toHaveBeenCalledOnce();
    checkLogs();
  });

  it("keeps the empty metadata fallback without logging file errors", async () => {
    vi.useFakeTimers();
    vi.spyOn(utils, "calculateFileQuickHash").mockResolvedValue("sample");
    vi.spyOn(utils, "readLines").mockRejectedValue(new Error("demo14 xml"));
    vi.spyOn(ffmpeg, "ffprobe").mockImplementation((...args: any[]) => {
      args.at(-1)(new Error("demo14 probe"));
    });
    expect(await readXmlTimestamp("demo14.xml")).toBe(0);
    expect((await parseMeta({ videoFilePath: video })).duration).toBe(0);
    const meta = await pasrseMetadata({ videoFilePath: video, danmaFilePath: "demo14.xml" });
    expect(meta.title).toBeNull();
    expect(log.error).toHaveBeenCalledTimes(4);
    checkLogs();
  });

  it.each([0, 1])("drains probe stderr without printing it, exit=%i", async (code) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    spawn.mockReturnValueOnce(child);
    const pending = analyzeResolutionChanges(video);
    child.stdout.end("32,32\n");
    child.stderr.end("demo14 private\n");
    await setImmediate();
    child.emit("close", code);
    if (code) await expect(pending).rejects.toContain("code 1");
    else expect(await pending).toEqual([{ width: 32, height: 32 }]);
    expect(child.stderr.readableEnded).toBe(true);
    expect(log.error).toHaveBeenCalledTimes(code);
    checkLogs();
  });
});
