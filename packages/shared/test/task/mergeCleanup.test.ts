import path from "node:path";
import { setImmediate } from "node:timers/promises";
import ffmpeg from "@renmu/fluent-ffmpeg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { appConfig } from "../../src/config.js";
import { APP_DEFAULT_CONFIG } from "../../src/enum.js";
import { FFmpegTask, taskQueue } from "../../src/task/task.js";
import { buildConcatFileList, mergeVideos } from "../../src/task/video.js";
import * as utils from "../../src/utils/index.js";
import log from "../../src/utils/log.js";

const { stat, open, writeFile, close, unlink, linkSync, copyFileSync, renameSync, unlinkSync } = vi.hoisted(() => ({
  stat: vi.fn(),
  open: vi.fn(),
  writeFile: vi.fn(),
  close: vi.fn(),
  unlink: vi.fn(),
  linkSync: vi.fn(),
  copyFileSync: vi.fn(),
  renameSync: vi.fn(),
  unlinkSync: vi.fn(),
}));
vi.mock("node:fs", () => ({
  constants: { COPYFILE_EXCL: 1 },
  linkSync,
  copyFileSync,
  renameSync,
  unlinkSync,
}));
vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  stat,
  open,
}));
vi.mock("fs-extra", () => ({ default: { unlink } }));
vi.mock("../../src/utils/log.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

const first = path.resolve("demo15 A.mp4");
const second = path.resolve("demo15 B's.mp4");
const output = path.resolve("demo15 合并.mp4");
const other = path.resolve("demo15 无关.mp4");
const success = "frame=4\r\nprogress=end\r\n";
const ids = new Map<string, bigint>();
const sizes = new Map<string, bigint>();
const times = new Map<string, bigint>();
const options = { output, saveOriginPath: false, keepFirstVideoMeta: false, removeOrigin: true };

beforeEach(() => {
  vi.clearAllMocks();
  ids.clear();
  sizes.clear();
  times.clear();
  ids.set(first, 9007199254740992n);
  ids.set(second, 9007199254740993n);
  ids.set(other, 3n);
  stat.mockReset().mockImplementation(async (file: string) => {
    if (!ids.has(file)) throw Object.assign(new Error("demo15 missing"), { code: "ENOENT" });
    return {
      dev: 1n,
      ino: ids.get(file),
      size: sizes.get(file) ?? 128n,
      mtimeNs: times.get(file) ?? 1n,
      isFile: () => true,
    };
  });
  open.mockReset().mockResolvedValue({ writeFile, close });
  writeFile.mockReset().mockResolvedValue(undefined);
  close.mockReset().mockResolvedValue(undefined);
  unlink.mockReset().mockResolvedValue(undefined);
  linkSync.mockReset().mockImplementation(() => {
    throw Object.assign(new Error("demo15 hard link unavailable"), { code: "EPERM" });
  });
  copyFileSync.mockReset().mockImplementation((from: string, to: string) => {
    const id = ids.get(from);
    if (id === undefined) throw Object.assign(new Error("demo15 missing"), { code: "ENOENT" });
    if (ids.has(to)) throw Object.assign(new Error("demo15 destination exists"), { code: "EEXIST" });
    ids.set(to, id);
  });
  renameSync.mockReset().mockImplementation((from: string, to: string) => {
    const id = ids.get(from);
    if (id === undefined) throw Object.assign(new Error("demo15 missing"), { code: "ENOENT" });
    if (ids.has(to)) throw Object.assign(new Error("demo15 destination exists"), { code: "EEXIST" });
    ids.set(to, id);
    ids.delete(from);
  });
  unlinkSync.mockReset().mockImplementation((file: string) => {
    ids.delete(file);
  });
  vi.spyOn(appConfig, "getAll").mockReturnValue({
    ...APP_DEFAULT_CONFIG,
    customExecPath: true,
    ffmpegPath: "mock-ffmpeg",
    ffprobePath: "mock-ffprobe",
  });
  vi.spyOn(ffmpeg, "ffprobe").mockImplementation((...args: any[]) => {
    args.at(-1)(null, { streams: [{ codec_type: "video" }], format: { duration: 0.2 } });
  });
  vi.spyOn(utils, "getTempPath").mockReturnValue("demo15 temp");
  vi.spyOn(utils, "trashItem").mockResolvedValue(undefined);
  vi.spyOn(taskQueue, "addTask").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

// 只模拟文件、队列、探测和进程启动，保留真实命令及任务的事件处理。
async function queue(files = [first, second], config = options) {
  const outputWasPresentBeforeQueue = ids.has(output);
  await mergeVideos(files, config);
  const task = vi.mocked(taskQueue.addTask).mock.calls[0][0];
  if (!(task instanceof FFmpegTask) || !task.command) throw new Error("预期串行合并任务");
  const command = task.command;
  const run = vi.spyOn(command, "run").mockImplementation(() => {});
  const done = vi.fn();
  const failed = vi.fn();
  task.on("task-end", done);
  task.on("task-error", failed);
  async function start() {
    task.exec();
    await setImmediate();
    expect(run).toHaveBeenCalledOnce();
    command.emit("start", "demo15 command");
  }
  async function finish(stdout = success) {
    // Model FFmpeg's sibling staging output. Keep a destination that existed
    // before the task in place so the commit-time version check can observe
    // changes made while FFmpeg was running. For an initially absent target,
    // move the test-produced destination into the staging path.
    const staged = command._getArguments().at(-1);
    if (staged && ids.has(output) && !ids.has(staged)) {
      ids.set(staged, ids.get(output)!);
      if (!outputWasPresentBeforeQueue) ids.delete(output);
    }
    command.emit("end", stdout);
    await setImmediate();
    expect(unlink).toHaveBeenCalledExactlyOnceWith(open.mock.calls[0][0]);
    expect(task.command).toBeUndefined();
  }
  return { task, command, run, start, finish, done, failed };
}

describe("合并视频回收原片", () => {
  it("首次等待前固定输入、首片元数据和编码选项", async () => {
    const files = [first, second];
    const config = { ...options, reencode: false, keepFirstVideoMeta: true };
    const pending = queue(files, config);
    files.splice(0, 2, other, output);
    config.keepFirstVideoMeta = false;
    config.reencode = true;
    const { task, command, start } = await pending;
    expect(open).not.toHaveBeenCalled();
    await start();
    expect(writeFile).toHaveBeenCalledExactlyOnceWith(buildConcatFileList([first, second]));
    expect(task.extra?.inputFiles).toEqual([first, second]);
    expect(vi.mocked(ffmpeg.ffprobe).mock.calls.map(([file]) => file)).toEqual([first, second]);
    const args = command._getArguments();
    expect(args).toContain(first);
    expect(args).toContain("-map_metadata");
    expect(args).toContain("copy");
    expect(args).not.toContain("libx264");
  });

  it("排队后调用方复用数组或改写任务历史也不能改变回收目标", async () => {
    const files = [first, second];
    const { task, start, finish, done } = await queue(files);
    files.splice(0, 2, other, output);
    task.extra!.inputFiles[0] = other;
    await start();
    ids.set(output, 4n);
    await finish();
    expect(done).toHaveBeenCalledOnce();
    expect(vi.mocked(utils.trashItem).mock.calls).toEqual([[first], [second]]);
  });

  it.each([true, false])("保留入队时的回收选择 removeOrigin=%s", async (removeOrigin) => {
    const config = { ...options, removeOrigin };
    const { command, start, finish } = await queue([first, second], config);
    config.removeOrigin = !removeOrigin;
    await start();
    ids.set(output, 4n);
    await finish(removeOrigin ? success : "");
    expect(utils.trashItem).toHaveBeenCalledTimes(removeOrigin ? 2 : 0);
    const args = command._getArguments();
    expect(args.includes("-progress")).toBe(removeOrigin);
    if (removeOrigin) {
      expect(args[args.indexOf("-progress") + 1]).toBe("pipe:1");
    } else {
      expect(stat.mock.calls.some(([file]) => file === first || file === second)).toBe(false);
    }
  });

  it.each([false, true])("启动前拦截指向原片的输出 removeOrigin=%s", async (removeOrigin) => {
    const { task, run, failed } = await queue([first, second], { ...options, removeOrigin });
    ids.set(output, ids.get(second)!);
    task.exec();
    await setImmediate();
    expect(run).not.toHaveBeenCalled();
    expect(task.error).toContain("指向同一文件");
    expect(failed).toHaveBeenCalledOnce();
    expect(unlink).toHaveBeenCalledOnce();
    expect(utils.trashItem).not.toHaveBeenCalled();
  });

  it.each(["", "frame=0\nprogress=end", "frame=2\nprogress=continue\nprogress=end"])(
    "最后一块没有正帧数时保留全部原片 (%#)",
    async (stdout) => {
      const { task, start, finish, failed, done } = await queue();
      await start();
      ids.set(output, 4n);
      await finish(stdout);
      expect(failed).toHaveBeenCalledOnce();
      expect(done).not.toHaveBeenCalled();
      expect(task.error).not.toContain("压制");
      expect(task.error).toContain("请检查");
      expect(utils.trashItem).not.toHaveBeenCalled();
    },
  );

  it.each(["替换原片", "丢失成品", "成品与原片相同", "无法复查"])(
    "%s时跳过整批回收并隐藏路径",
    async (kind) => {
      const { command, start, finish } = await queue();
      await start();
      if (kind === "无法复查") {
        const staged = command._getArguments().at(-1);
        ids.set(staged, 4n);
        ids.set(output, 4n);
      } else if (kind !== "丢失成品") {
        ids.set(output, kind === "成品与原片相同" ? ids.get(first)! : 4n);
      }
      if (kind === "替换原片") ids.set(second, 5n);
      if (kind === "无法复查") stat.mockRejectedValueOnce(new Error("demo15 private"));
      await finish();
      expect(utils.trashItem).not.toHaveBeenCalled();
      expect(log.warn).toHaveBeenCalledOnce();
      expect(JSON.stringify(vi.mocked(log.warn).mock.calls).includes("demo15")).toBe(false);
    },
  );

  it.each([output, second])("回收第一段期间发生替换时停止后续回收 (%#)", async (file) => {
    const { start, finish } = await queue();
    await start();
    ids.set(output, 4n);
    vi.mocked(utils.trashItem).mockImplementationOnce(async () => {
      ids.set(file, 5n);
    });
    await finish();
    expect(utils.trashItem).toHaveBeenCalledExactlyOnceWith(first);
    expect(log.warn).toHaveBeenCalledOnce();
  });

  it.each([
    [false, false, false],
    [true, false, true],
    [false, true, true],
    [true, true, false],
  ] as const)(
    "后续片段读取失败必须中止合并，回收=%s，重新编码=%s，保留元数据=%s",
    async (removeOrigin, reencode, keepFirstVideoMeta) => {
      const config = { ...options, removeOrigin, reencode, keepFirstVideoMeta };
      const { command, start, finish, done } = await queue([first, second], config);
      await start();
      const args = command._getArguments();
      expect(args.filter((arg) => arg === "-xerror")).toHaveLength(1);
      expect(args.indexOf("-xerror")).toBeLessThan(args.indexOf("-i"));
      const input = args.indexOf("-i");
      expect(args.slice(input - 4, input)).toEqual(["-f", "concat", "-safe", "0"]);
      expect(args.includes("-map_metadata")).toBe(keepFirstVideoMeta);
      expect(args.includes("-progress")).toBe(removeOrigin);
      expect(args).toContain(reencode ? "libx264" : "copy");
      ids.set(output, 4n);
      await finish(removeOrigin ? success : "");
      expect(done).toHaveBeenCalledOnce();
      expect(utils.trashItem).toHaveBeenCalledTimes(removeOrigin ? 2 : 0);
    },
  );

  it.each([true, false])("进程报错即使已产出前段也保留所有原片，回收=%s", async (removeOrigin) => {
    const { task, command, start, failed, done } = await queue([first, second], {
      ...options,
      removeOrigin,
    });
    await start();
    ids.set(output, 4n);
    // 正帧数、结束标记和可读的部分成品均不能抵消输入错误。
    command.emit(
      "error",
      new Error("demo16 读取后段失败"),
      "frame=2\nprogress=end\n",
      "demo16 合并诊断",
    );
    await setImmediate();
    expect(task.status).toBe("error");
    expect(task.error).toContain("读取后段失败");
    expect(failed).toHaveBeenCalledExactlyOnceWith({ taskId: task.taskId, error: task.error });
    expect(done).not.toHaveBeenCalled();
    expect(utils.trashItem).not.toHaveBeenCalled();
    expect(unlink).toHaveBeenCalledExactlyOnceWith(open.mock.calls[0][0]);
    expect(command.eventNames()).toHaveLength(0);
    expect(task.command).toBeUndefined();
    expect(JSON.stringify(vi.mocked(log.error).mock.calls).includes("demo16")).toBe(false);
  });

  it("相对输入以调用目录为准，避免读取清单目录下的同名文件", async () => {
    const { start, finish } = await queue([path.basename(first), path.basename(second)]);
    await start();
    expect(writeFile).toHaveBeenCalledExactlyOnceWith(buildConcatFileList([first, second]));
    ids.set(output, 4n);
    await finish();
    expect(vi.mocked(utils.trashItem).mock.calls).toEqual([[first], [second]]);
  });

  it.each(["截断", "增长", "同大小改写", "空成品"])("相同文件号仍能发现%s", async (kind) => {
    const { start, finish } = await queue();
    await start();
    ids.set(output, 4n);
    if (kind === "截断") sizes.set(second, 0n);
    if (kind === "增长") sizes.set(second, 256n);
    if (kind === "同大小改写") times.set(second, 2n);
    if (kind === "空成品") sizes.set(output, 0n);
    await finish();
    expect(utils.trashItem).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledOnce();
  });

  it.each(["重复片段", "同文件号", "零编号", "协议路径", "空输入", "缺失"])(
    "仍可尝试合并但不执行不可靠的回收 (%s)",
    async (kind) => {
      const files = [first, second];
      if (kind === "重复片段") files[1] = first;
      if (kind === "同文件号") ids.set(second, ids.get(first)!);
      if (kind === "零编号") ids.set(second, 0n);
      if (kind === "协议路径") files[1] = "file:" + second;
      if (kind === "空输入") sizes.set(second, 0n);
      if (kind === "缺失") ids.delete(second);
      const { start, finish, done } = await queue(files);
      await start();
      expect(writeFile).toHaveBeenCalledExactlyOnceWith(buildConcatFileList(files));
      ids.set(output, 4n);
      await finish();
      expect(done).toHaveBeenCalledOnce();
      expect(utils.trashItem).not.toHaveBeenCalled();
      expect(log.warn).toHaveBeenCalledOnce();
    },
  );

  it.each(["失败", "无视频流"])("元数据探测%s时保留输入", async (kind) => {
    vi.mocked(ffmpeg.ffprobe).mockImplementationOnce((...args: any[]) => {
      args.at(-1)(kind === "失败" ? new Error("demo15 private") : null, {
        streams: [{ codec_type: "audio" }],
        format: { duration: 0.2 },
      });
    });
    const { start, finish } = await queue();
    await start();
    ids.set(output, 4n);
    await finish();
    expect(utils.trashItem).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledOnce();
  });

  it("排队取消不会在磁盘留下可变的输入清单", async () => {
    const { task, run } = await queue();
    task.kill();
    await setImmediate();
    expect(open).not.toHaveBeenCalled();
    expect(unlink).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(utils.trashItem).not.toHaveBeenCalled();
  });

  it.each(["创建", "写入", "关闭", "输出复查"])("%s失败时只清理自己创建的清单", async (kind) => {
    const { task, run, failed } = await queue();
    const error = new Error("demo15 private");
    if (kind === "创建") open.mockRejectedValueOnce(error);
    if (kind === "写入") writeFile.mockRejectedValueOnce(error);
    if (kind === "关闭") close.mockRejectedValueOnce(error);
    if (kind === "输出复查") stat.mockRejectedValueOnce(error);
    task.exec();
    await setImmediate();
    expect(run).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledOnce();
    expect(task.error).not.toContain("demo15");
    expect(open).toHaveBeenCalledExactlyOnceWith(expect.any(String), "wx");
    expect(close).toHaveBeenCalledTimes(kind === "创建" ? 0 : 1);
    expect(unlink).toHaveBeenCalledTimes(kind === "创建" ? 0 : 1);
    expect(utils.trashItem).not.toHaveBeenCalled();
  });

  it.each(["完成", "失败"])("写清单时取消，等待写入%s后关闭并清理一次", async (result) => {
    const { task, run, failed } = await queue();
    let settle!: () => void;
    writeFile.mockImplementationOnce(
      () =>
        new Promise<void>((resolve, reject) => {
          settle = result === "完成" ? resolve : () => reject(new Error("demo15 private"));
        }),
    );
    task.exec();
    await setImmediate();
    task.interrupt();
    expect(unlink).not.toHaveBeenCalled();
    settle();
    await setImmediate();
    expect(failed).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(unlink).toHaveBeenCalledOnce();
    expect(close.mock.invocationCallOrder[0]).toBeLessThan(unlink.mock.invocationCallOrder[0]);
    expect(run).not.toHaveBeenCalled();
    expect(utils.trashItem).not.toHaveBeenCalled();
  });

  it.each(["清单", "原片"])("%s清理拒绝时只记录操作提示", async (kind) => {
    const { start, finish, done } = await queue();
    await start();
    ids.set(output, 4n);
    const error = new Error("demo15 private");
    if (kind === "清单") unlink.mockRejectedValueOnce(error);
    else vi.mocked(utils.trashItem).mockRejectedValueOnce(error);
    await finish();
    expect(done).toHaveBeenCalledOnce();
    expect(log.warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(vi.mocked(log.warn).mock.calls).includes("demo15")).toBe(false);
    if (kind === "原片") expect(utils.trashItem).toHaveBeenCalledExactlyOnceWith(first);
  });

  it("取消后迟到的正常结束只清理清单", async () => {
    const { task, start, finish, done, failed } = await queue();
    await start();
    ids.set(output, 4n);
    task.kill();
    await finish();
    expect(done).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledOnce();
    expect(utils.trashItem).not.toHaveBeenCalled();
  });

  it("preserves an external destination created after launch", async () => {
    const { task, command, start, done, failed } = await queue();
    await start();
    const staged = command._getArguments().at(-1);
    ids.set(staged, 5n);
    ids.set(output, 4n);
    command.emit("end", success);
    await setImmediate();
    await setImmediate();

    expect(renameSync).not.toHaveBeenCalled();
    expect(done).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledOnce();
    expect(task.error).toContain("external file preserved");
    expect(utils.trashItem).not.toHaveBeenCalled();
    expect(ids.get(output)).toBe(4n);
  });
  it("cleans the staged output when exclusive destination creation fails", async () => {
    const { task, start, finish, done, failed } = await queue();
    await start();
    ids.set(output, 4n);
    copyFileSync.mockImplementationOnce(() => {
      throw Object.assign(new Error("demo15 private"), { code: "EACCES" });
    });

    await finish();

    expect(done).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledOnce();
    expect(task.error).toContain("合并成品替换失败");
    expect(utils.trashItem).not.toHaveBeenCalled();
  });
  it("成品提交前取消时保留旧成品和全部原片", async () => {
    const { task, command, start, done, failed } = await queue();
    await start();
    ids.set(output, 4n);
    let release!: () => void;
    unlink.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );

    command.emit("end", success);
    await setImmediate();
    task.kill();
    release();
    await setImmediate();
    await setImmediate();

    expect(renameSync).not.toHaveBeenCalled();
    expect(done).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledOnce();
    expect(utils.trashItem).not.toHaveBeenCalled();
  });

  it("已有独立成品允许覆盖，回收中原地改写成品时立即停止", async () => {
    ids.set(output, 4n);
    const { start, finish } = await queue([first, second], { ...options, output: "file:" + output });
    await start();
    vi.mocked(utils.trashItem).mockImplementationOnce(async () => {
      times.set(output, 2n);
    });
    await finish();
    expect(utils.trashItem).toHaveBeenCalledExactlyOnceWith(first);
    expect(log.warn).toHaveBeenCalledOnce();
  });

  it("等待旧成品版本复查时取消，不替换成品、不回收原片且只清理一次", async () => {
    ids.set(output, 4n);
    const { task, command, start, done, failed } = await queue();
    await start();
    const staged = command._getArguments().at(-1);
    const original = await stat(output);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    stat.mockImplementationOnce(async () => {
      await pending;
      return original;
    });
    command.emit("end", success);
    await setImmediate();
    expect(stat).toHaveBeenLastCalledWith(output, { bigint: true });
    expect(renameSync).not.toHaveBeenCalled();
    task.kill();
    release();
    await setImmediate();

    expect(renameSync).not.toHaveBeenCalled();
    expect(utils.trashItem).not.toHaveBeenCalled();
    expect(unlinkSync).toHaveBeenCalledExactlyOnceWith(staged);
    expect(unlink).toHaveBeenCalledExactlyOnceWith(open.mock.calls[0][0]);
    expect(done).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledOnce();
    expect(task.status).toBe("error");
    expect(task.command).toBeUndefined();
  });

  it("提交前发现旧成品被改写时保留旧成品和全部原片", async () => {
    ids.set(output, 4n);
    const { task, command, start, finish, done, failed } = await queue();
    await start();
    times.set(output, 2n);
    await finish();
    expect(renameSync).not.toHaveBeenCalled();
    expect(done).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledOnce();
    expect(task.error).toContain("成品在任务期间发生变化");
    expect(utils.trashItem).not.toHaveBeenCalled();
    expect(command.eventNames()).toHaveLength(0);
  });

  it("三段合并复用每段的一次元数据探测，按原顺序回收", async () => {
    const files = [second, first, other];
    const { start, finish } = await queue(files);
    await start();
    ids.set(output, 4n);
    await finish();
    expect(vi.mocked(utils.trashItem).mock.calls.map(([file]) => file)).toEqual(files);
    expect(ffmpeg.ffprobe).toHaveBeenCalledTimes(files.length);
    // 两次输出冲突检查、两轮全量输入检查、一次成品确认、每个后续目标与成品复查。
    expect(stat.mock.calls.length).toBeLessThanOrEqual(4 * files.length + 1);
  });
});
