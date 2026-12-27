import { setImmediate } from "node:timers/promises";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import ffmpeg from "@renmu/fluent-ffmpeg";
import { appConfig } from "../../src/config.js";
import { APP_DEFAULT_CONFIG } from "../../src/enum.js";
import { DANMU_DEAFULT_CONFIG } from "../../src/presets/danmuPreset.js";
import { burn } from "../../src/task/video.js";
import { DanmuTask, FFmpegTask, taskQueue } from "../../src/task/task.js";
import * as danmu from "../../src/task/danmu.js";
import * as utils from "../../src/utils/index.js";

const { versions, inspectFile } = vi.hoisted(() => ({
  versions: new Map<string, bigint>(),
  inspectFile: vi.fn(),
}));

// 压制用例的输入、临时文件和成品均为模拟文件，清理复查时同一路径应返回同一文件号。
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  const ids = new Map<string, bigint>();
  return {
    ...fs,
    stat: async (file: string, options?: { bigint?: boolean }) => {
      if (!options?.bigint) return fs.stat(file, options);
      inspectFile(file);
      if (!ids.has(file)) ids.set(file, BigInt(ids.size + 1));
      return {
        dev: 1n,
        ino: ids.get(file)!,
        size: 100n,
        mtimeNs: versions.get(file) ?? 1n,
        ctimeNs: 1n,
        isFile: () => true,
      };
    },
  };
});

describe("burn", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(appConfig, "getAll").mockReturnValue({
      ...APP_DEFAULT_CONFIG,
      customExecPath: true,
      ffmpegPath: "ffmpeg",
      ffprobePath: "ffprobe",
    });
    vi.spyOn(ffmpeg, "ffprobe").mockImplementation((...args: any[]) => {
      args.at(-1)(null, {
        streams: [{ codec_type: "video", width: 1920, height: 1080 }],
        format: { duration: 60 },
      });
    });
    vi.spyOn(utils, "pathExists").mockResolvedValue(true);
  });

  describe("弹幕压制文件清理", () => {
    function serialCommand(task: Awaited<ReturnType<typeof burn>>) {
      if (!(task instanceof FFmpegTask) || !task.command) throw new Error("预期串行压制命令");
      return task.command;
    }

    const files = { videoFilePath: "input.mp4", subtitleFilePath: "input.xml" };
    const options: Parameters<typeof burn>[2] = {
      danmaOptions: DANMU_DEAFULT_CONFIG,
      ffmpegOptions: { encoder: "libx264", audioCodec: "copy" },
      hasHotProgress: false,
      hotProgressOptions: { interval: 30, height: 60, color: "#fff", fillColor: "#000" },
      removeOrigin: true,
      override: true,
      saveType: 1,
    };

    beforeEach(() => {
      vi.useRealTimers();
      versions.clear();
      inspectFile.mockReset();
      vi.spyOn(utils, "trashItem").mockResolvedValue(undefined);
      vi.spyOn(utils, "deleteFile").mockResolvedValue(undefined);
      vi.spyOn(utils, "getTempPath").mockReturnValue("temp");
      vi.spyOn(utils, "parseSavePath").mockResolvedValue("temp");
      vi.spyOn(utils, "pathExists").mockImplementation(
        async (file) => file === "input.ass" || !file.endsWith(".ass"),
      );
      vi.spyOn(utils, "iterateFileLines").mockImplementation(async function* () {
        yield "<d>弹幕</d>";
      });
      vi.spyOn(taskQueue, "addTask").mockImplementation((task) => {
        if (task instanceof DanmuTask) {
          vi.spyOn(task.danmu!, "convertXml2Ass").mockImplementation(() => setImmediate());
          task.exec();
        }
      });
    });

    it.each(["input.xml", "input.mp4"])("转换期间改写 %s 时保留整批文件", async (file) => {
      vi.mocked(taskQueue.addTask).mockImplementationOnce((task) => {
        if (!(task instanceof DanmuTask)) throw new Error("预期弹幕转换任务");
        vi.spyOn(task.danmu!, "convertXml2Ass").mockImplementation(async () => {
          await setImmediate();
          versions.set(file, 2n);
        });
        task.exec();
      });
      const task = await burn(files, "output.mp4", options);
      expect(versions.get(file)).toBe(2n);
      serialCommand(task).emit("end", "frame=2\nprogress=end\n");
      await setImmediate();
      expect(task.status).toBe("completed");
      expect(utils.trashItem).not.toHaveBeenCalled();
      expect(utils.deleteFile).not.toHaveBeenCalled();
    });

    it("首次获取原片属性失败时不以转换后的属性作为回收依据", async () => {
      inspectFile.mockImplementation((file: string) => {
        if (file === "input.mp4" && !vi.mocked(taskQueue.addTask).mock.calls.length) {
          throw new Error("unavailable");
        }
      });
      const task = await burn(files, "output.mp4", options);
      serialCommand(task).emit("end", "frame=2\nprogress=end\n");
      await setImmediate();
      expect(task.status).toBe("completed");
      expect(utils.trashItem).not.toHaveBeenCalled();
      expect(utils.deleteFile).not.toHaveBeenCalled();
    });

    it.each([false, true])(
      "压制成功后清理 XML 转换出的临时 ASS，按设置移除源文件 removeOrigin=%s",
      async (removeOrigin) => {
        const task = await burn(files, "output.mp4", { ...options, removeOrigin });
        const tempAss = vi.mocked(taskQueue.addTask).mock.calls[0][0].output;
        expect(tempAss).toMatch(/\.ass$/);
        expect(utils.deleteFile).not.toHaveBeenCalled();
        expect(utils.trashItem).not.toHaveBeenCalled();
        serialCommand(task).emit("end", removeOrigin ? "frame=2\nprogress=end\n" : "");
        await setImmediate();
        expect(utils.deleteFile).toHaveBeenCalledExactlyOnceWith(tempAss);
        expect(utils.trashItem).toHaveBeenCalledTimes(removeOrigin ? 2 : 0);
        if (removeOrigin) {
          expect(utils.trashItem).toHaveBeenCalledWith("input.xml");
          expect(utils.trashItem).toHaveBeenCalledWith("input.mp4");
        }
      },
    );

    it.each([false, true])("直接传入的 ASS 按源文件处理 removeOrigin=%s", async (removeOrigin) => {
      const task = await burn({ ...files, subtitleFilePath: "input.ass" }, "output.mp4", {
        ...options,
        removeOrigin,
      });
      serialCommand(task).emit("end", removeOrigin ? "frame=2\nprogress=end\n" : "");
      await setImmediate();
      expect(utils.deleteFile).not.toHaveBeenCalled();
      expect(utils.trashItem).toHaveBeenCalledTimes(removeOrigin ? 2 : 0);
      if (removeOrigin) {
        expect(utils.trashItem).toHaveBeenCalledWith("input.ass");
        expect(utils.trashItem).toHaveBeenCalledWith("input.mp4");
      } else {
        // 模拟成品已存在，只需在覆盖检查时各查询一次成品与两个输入。
        expect(inspectFile).toHaveBeenCalledTimes(3);
      }
    });

    it("压制未输出视频帧时保留原片、XML 和临时 ASS", async () => {
      const task = await burn(files, "output.mp4", options);
      serialCommand(task).emit("end", "frame=0\nprogress=end\n");
      await setImmediate();
      expect(task.status).toBe("error");
      expect(task.error).toContain("未输出视频帧");
      expect(utils.trashItem).not.toHaveBeenCalled();
      expect(utils.deleteFile).not.toHaveBeenCalled();
    });

    it("目标视频已存在时保留源文件", async () => {
      await expect(burn(files, "output.mp4", { ...options, override: false })).rejects.toThrow(
        "文件已存在",
      );
      expect(utils.trashItem).not.toHaveBeenCalled();
    });

    it("高能进度条生成失败时保留源文件", async () => {
      vi.spyOn(danmu, "genHotProgress").mockRejectedValue(new Error("生成失败"));
      await expect(burn(files, "output.mp4", { ...options, hasHotProgress: true })).rejects.toThrow(
        "生成失败",
      );
      expect(utils.trashItem).not.toHaveBeenCalled();
    });

    it.each(["压制失败", "取消排队"])("%s 时保留源文件", async (reason) => {
      const task = await burn(files, "output.mp4", options);
      if (reason === "压制失败") serialCommand(task).emit("error", new Error("FFmpeg error"));
      else task.kill();
      await setImmediate();
      expect(utils.trashItem).not.toHaveBeenCalled();
    });

    it.each([false, true])("忽略弹幕时仅移除源视频，调用方复用参数=%s", async (reuse) => {
      const config = { ...options, ignoreDanmu: true };
      const pending = burn(files, "output.mp4", config);
      if (reuse) config.ignoreDanmu = false;
      const task = await pending;
      serialCommand(task).emit("end", "frame=2\nprogress=end\n");
      await setImmediate();
      expect(taskQueue.addTask).toHaveBeenCalledOnce();
      expect(utils.deleteFile).not.toHaveBeenCalled();
      expect(utils.trashItem).toHaveBeenCalledExactlyOnceWith("input.mp4");
      expect(inspectFile).not.toHaveBeenCalledWith("input.xml");
    });
  });

  it.each(["empty.xml", "missing.xml", "missing.ass"])(
    "忽略弹幕时仍创建压制任务，并保留空 XML 的录制时间戳: %s",
    async (subtitleFilePath) => {
      vi.spyOn(utils, "pathExists").mockImplementation(
        async (filePath) => !filePath.startsWith("missing."),
      );
      const timestamp = "2024-08-20T09:48:07.7164935+08:00";
      const readLinesSpy = vi
        .spyOn(utils, "readLines")
        .mockResolvedValue([`<video_start_time>${timestamp}</video_start_time>`]);
      const addTaskSpy = vi.spyOn(taskQueue, "addTask").mockImplementation(() => {});
      const emptySpy = vi.spyOn(danmu, "isEmptyDanmu");
      const convertSpy = vi.spyOn(danmu, "convertXml2Ass");
      const hotProgressSpy = vi.spyOn(danmu, "genHotProgress");

      const task = await burn({ videoFilePath: "input.mp4", subtitleFilePath }, "output.mp4", {
        danmaOptions: DANMU_DEAFULT_CONFIG,
        ffmpegOptions: {
          encoder: "libx264",
          audioCodec: "copy",
          fps: 30,
          addTimestamp: true,
          timestampFollowDanmu: true,
        },
        hasHotProgress: true,
        ignoreDanmu: true,
        hotProgressOptions: { interval: 30, height: 60, color: "#fff", fillColor: "#000" },
        override: true,
        saveType: 2,
        savePath: "output",
        limitTime: ["01:00:00", "05:00:00"],
      });

      expect(addTaskSpy).toHaveBeenCalledWith(task, false);
      expect(task.limitTime).toEqual(["01:00:00", "05:00:00"]);
      const command = task.command._getArguments().join(" ");
      expect(command).toContain("-c:v libx264");
      expect(command).toContain("fps=30");
      expect(command).not.toContain("subtitles=");
      expect(emptySpy).not.toHaveBeenCalled();
      expect(convertSpy).not.toHaveBeenCalled();
      expect(hotProgressSpy).not.toHaveBeenCalled();
      if (subtitleFilePath === "empty.xml") {
        expect(readLinesSpy).toHaveBeenCalledWith(subtitleFilePath, 0, 30);
        expect(command).toContain("drawtext=");
        expect(command).toContain(String(Math.floor(new Date(timestamp).getTime() / 1000)));
        expect(command).toContain(`:font=${DANMU_DEAFULT_CONFIG.fontname}`);
      } else {
        expect(readLinesSpy).not.toHaveBeenCalled();
        expect(command).not.toContain("drawtext=");
      }
    },
  );

  it("未传入忽略参数时仍拒绝空弹幕", async () => {
    vi.spyOn(danmu, "isEmptyDanmu").mockResolvedValue(true);
    await expect(
      burn({ videoFilePath: "input.mp4", subtitleFilePath: "empty.xml" }, "output.mp4", {
        danmaOptions: DANMU_DEAFULT_CONFIG,
        ffmpegOptions: { encoder: "libx264", audioCodec: "copy" },
        hasHotProgress: false,
        hotProgressOptions: { interval: 30, height: 60, color: "#fff", fillColor: "#000" },
      }),
    ).rejects.toThrow("弹幕文件为空，无需压制");
  });
});
