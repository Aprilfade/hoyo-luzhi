import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { appConfig } from "../../src/config.js";
import { APP_DEFAULT_CONFIG } from "../../src/enum.js";
import { ParallelFFmpegTask } from "../../src/task/parallelTask.js";
import { mergeAssMp4, promiseTask } from "../../src/task/video.js";
import * as utils from "../../src/utils/index.js";

/**
 * 手动运行的真实 FFmpeg 端到端测试（默认跳过，CI 不依赖 GPU）。
 *
 * 例：
 * BILI_E2E=1 BILI_E2E_VIDEO=... BILI_E2E_ASS=... BILI_E2E_HOT=... BILI_E2E_OUTPUT=... \
 * BILI_E2E_FFMPEG=... BILI_E2E_FFPROBE=... vitest run test/task/parallelBurnE2E.test.ts
 */
const enabled = process.env.BILI_E2E === "1";
const video = process.env.BILI_E2E_VIDEO ?? "";
const ass = process.env.BILI_E2E_ASS ?? "";
const hot = process.env.BILI_E2E_HOT || undefined;
const output = process.env.BILI_E2E_OUTPUT ?? "";
const ffmpegPath = process.env.BILI_E2E_FFMPEG ?? "";
const ffprobePath = process.env.BILI_E2E_FFPROBE ?? "";

describe.skipIf(!enabled)("真实 FFmpeg 并行压制 E2E", () => {
  it(
    "dense 弹幕应走 ParallelFFmpegTask 并产出可播放 MP4",
    async () => {
      const tempRoot = path.join(os.tmpdir(), "bililive-e2e-temp");
      await fs.promises.mkdir(tempRoot, { recursive: true });
      appConfig.init(path.join(tempRoot, "config.json"), {
        ...APP_DEFAULT_CONFIG,
        customExecPath: true,
        ffmpegPath,
        ffprobePath,
        task: { ...APP_DEFAULT_CONFIG.task, ffmpegMaxNum: 100 },
      });
      vi.spyOn(utils, "getTempPath").mockReturnValue(tempRoot);
      if (fs.existsSync(output)) await fs.promises.unlink(output);
      // 压制成功/失败时应用会清理高能进度条临时文件，测试用副本避免删掉基准 fixture。
      let hotInput: string | undefined;
      if (hot) {
        hotInput = path.join(tempRoot, `hot-${Date.now()}.mp4`);
        await fs.promises.copyFile(hot, hotInput);
      }

      const task = await mergeAssMp4(
        {
          videoFilePath: video,
          assFilePath: ass,
          outputPath: output,
          hotProgressFilePath: hotInput,
        },
        {
          removeOrigin: false,
          override: true,
          autoRun: true,
        },
        {
          encoder: "h264_nvenc",
          bitrateControl: "VBR",
          bitrate: 5000,
          preset: "p1",
          audioCodec: "copy",
          encoderThreads: 6,
        },
      );
      // eslint-disable-next-line no-console
      console.log("E2E task class:", task.constructor.name, "id:", task.taskId);
      expect(task).toBeInstanceOf(ParallelFFmpegTask);
      const progress: number[] = [];
      task.on("task-progress", () => progress.push(task.progress));
      await promiseTask(task);
      // eslint-disable-next-line no-console
      console.log("E2E progress samples:", progress.slice(0, 5), progress.slice(-5));
      expect(progress.some((value) => value > 0 && value < 100)).toBe(true);
      expect(task.status).toBe("completed");
      expect(fs.existsSync(output)).toBe(true);
      expect(fs.statSync(output).size).toBeGreaterThan(100_000);
    },
    180_000,
  );
});
