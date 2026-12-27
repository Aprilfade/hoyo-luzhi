import { link, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import ffmpeg from "@renmu/fluent-ffmpeg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appConfig } from "../../src/config.js";
import { APP_DEFAULT_CONFIG } from "../../src/enum.js";
import { taskQueue } from "../../src/task/task.js";
import {
  getVideoMergeEncodingOptions,
  mergeVideos,
  replaceStagedMergeOutput,
  VideoMergeOutputConflictError,
} from "../../src/task/video.js";
import * as utils from "../../src/utils/index.js";

describe("视频合并输出路径", () => {
  let dir: string;
  let inputs: string[];
  const options = { saveOriginPath: false, keepFirstVideoMeta: false, removeOrigin: false };

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "video-merge-"));
    inputs = [path.join(dir, "A.mp4"), path.join(dir, "B.mp4")];
    await writeFile(inputs[0], "first");
    await writeFile(inputs[1], "second");
    vi.spyOn(taskQueue, "addTask").mockImplementation(() => {});
    vi.spyOn(utils, "getTempPath").mockReturnValue(dir);
    vi.spyOn(appConfig, "getAll").mockReturnValue({
      ...APP_DEFAULT_CONFIG,
      customExecPath: true,
      ffmpegPath: "ffmpeg",
      ffprobePath: "ffprobe",
    });
    vi.spyOn(ffmpeg, "ffprobe").mockImplementation((...args: any[]) => {
      args.at(-1)(null, { format: { duration: 1 } });
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it.each(["首个输入", "第二个输入", "相对路径", "file: 路径", "硬链接"])(
    "拒绝覆盖%s",
    async (kind) => {
      let output = inputs[1];
      if (kind === "首个输入") output = inputs[0];
      if (kind === "相对路径") output = path.relative(process.cwd(), inputs[1]);
      if (kind === "file: 路径") output = `file:${inputs[1]}`;
      if (kind === "硬链接") {
        output = path.join(dir, "alias.mp4");
        await link(inputs[1], output);
      }
      const before = await readdir(dir);
      await expect(mergeVideos(inputs, { ...options, output })).rejects.toThrow(
        VideoMergeOutputConflictError,
      );
      expect(taskQueue.addTask).not.toHaveBeenCalled();
      expect(ffmpeg.ffprobe).not.toHaveBeenCalled();
      expect(await readdir(dir)).toEqual(before);
      expect(await readFile(inputs[0], "utf8")).toBe("first");
      expect(await readFile(inputs[1], "utf8")).toBe("second");
    },
  );

  it.each([true, false])("允许另存为不同文件，目标已存在=%s", async (exists) => {
    const output = path.join(dir, "C.mp4");
    if (exists) await writeFile(output, "existing");
    await mergeVideos(inputs, { ...options, output });
    expect(taskQueue.addTask).toHaveBeenCalledWith(expect.objectContaining({ output }), false);
  });

  it("writes to a sibling staging file and swaps it after completion", async () => {
    const output = path.join(dir, "C.mp4");
    await writeFile(output, "existing deliverable");

    await mergeVideos(inputs, { ...options, output });
    const task = vi.mocked(taskQueue.addTask).mock.calls[0]?.[0] as {
      command?: { _getArguments: () => string[] };
    };
    const staged = task.command?._getArguments().at(-1);
    expect(staged).toBeDefined();
    expect(staged).not.toBe(output);
    expect(path.dirname(staged!)).toBe(dir);

    await writeFile(staged!, "new completed deliverable");
    replaceStagedMergeOutput(staged!, output);
    expect(await readFile(output, "utf8")).toBe("new completed deliverable");
    await expect(readFile(staged!, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not replace a destination created after an absent launch snapshot", async () => {
    const output = path.join(dir, "C.mp4");
    const staged = path.join(dir, ".C.mp4.race.merge-tmp");
    await writeFile(output, "external deliverable");
    await writeFile(staged, "new completed deliverable");

    expect(() => replaceStagedMergeOutput(staged, output, false)).toThrow("合并成品替换失败，请检查输出文件占用和访问权限");
    expect(await readFile(output, "utf8")).toBe("external deliverable");
    expect(await readFile(staged, "utf8")).toBe("new completed deliverable");
  });

  it("commits an originally absent destination without a replace race", async () => {
    const output = path.join(dir, "C.mp4");
    const staged = path.join(dir, ".C.mp4.atomic.merge-tmp");
    await writeFile(staged, "new completed deliverable");

    replaceStagedMergeOutput(staged, output, false);

    expect(await readFile(output, "utf8")).toBe("new completed deliverable");
    await expect(readFile(staged, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("restores the existing deliverable when the staged rename fails", async () => {
    const output = path.join(dir, "C.mp4");
    const staged = path.join(dir, ".C.mp4.missing.merge-tmp");
    await writeFile(output, "existing deliverable");

    expect(() => replaceStagedMergeOutput(staged, output)).toThrow("合并成品替换失败");
    expect(await readFile(output, "utf8")).toBe("existing deliverable");
    expect((await readdir(dir)).some((file) => file.endsWith(".previous"))).toBe(false);
  });

  it("自动命名避开已有的同名输入", async () => {
    const existing = path.join(dir, "A-合并.mp4");
    await writeFile(existing, "existing");
    await mergeVideos([...inputs, existing], { ...options, saveOriginPath: true });
    expect(taskQueue.addTask).toHaveBeenCalledWith(
      expect.objectContaining({ output: path.join(dir, "A-合并(1).mp4") }),
      false,
    );
  });

  it.each([
    {
      reencode: false,
      expected: ["-c", "copy"],
      unexpected: ["-c:v", "libx264"],
    },
    {
      reencode: true,
      expected: ["-c:v", "libx264", "-preset", "medium", "-crf", "23", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k"],
      unexpected: ["-c", "copy"],
    },
  ])("将重新编码选项实际应用到 FFmpeg 命令（reencode=$reencode）", async ({ reencode, expected, unexpected }) => {
    await mergeVideos(inputs, { ...options, output: path.join(dir, "encoded-output.mp4"), reencode });

    const queuedTask = vi.mocked(taskQueue.addTask).mock.calls[0]?.[0] as {
      command?: { _getArguments: () => string[] };
    };
    const args = queuedTask.command?._getArguments() ?? [];

    for (const arg of expected) {
      expect(args).toContain(arg);
    }
    for (const arg of unexpected) {
      expect(args).not.toContain(arg);
    }
  });
});


describe("视频合并编码模式", () => {
  it("默认保持原有流复制模式", () => {
    expect(getVideoMergeEncodingOptions()).toEqual(["-c copy"]);
    expect(getVideoMergeEncodingOptions(false)).toEqual(["-c copy"]);
  });

  it("重新编码模式使用通用 H.264/AAC CPU 编码参数", () => {
    expect(getVideoMergeEncodingOptions(true)).toEqual([
      "-c:v libx264",
      "-preset medium",
      "-crf 23",
      "-pix_fmt yuv420p",
      "-c:a aac",
      "-b:a 192k",
    ]);
  });
});
