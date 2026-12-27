import path, { join, parse } from "node:path";
import { spawn } from "node:child_process";
import os from "node:os";
import { copyFileSync, constants, linkSync, renameSync, unlinkSync } from "node:fs";
import { open, stat } from "node:fs/promises";

import fs from "fs-extra";
import ffmpeg from "@renmu/fluent-ffmpeg";
import { sumBy } from "lodash-es";

import { container } from "../index.js";
import { appConfig } from "../config.js";
import {
  escaped,
  genFfmpegParams,
  pathExists,
  deleteFile,
  trashItem,
  uuid,
  executeCommand,
  getHardwareAcceleration,
  timemarkToSeconds,
  readLines,
  getTempPath,
  parseSavePath,
  getUnusedFileName,
  replaceExtName,
  calculateFileQuickHash,
  RGB2BGR,
} from "../utils/index.js";
import log from "../utils/log.js";
import { taskQueue, FFmpegTask, AbstractTask } from "./task.js";
import { ParallelFFmpegTask } from "./parallelTask.js";
import { resolveVideoAcceleration } from "./ffmpegCapabilities.js";
import {
  analyzeAssWorkload,
  analyzeAssWorkloadAndWindows,
  planParallelSegments,
  planParallelSegmentsByWorkload,
} from "./parallelBurn.js";
import { isEmptyDanmu, convertXml2Ass, genHotProgress } from "./danmu.js";
import { recordHistoryService } from "../db/index.js";
import { matchDanmaTimestamp, matchPlatform, matchRoomId, matchTitle, matchTimestamp, matchUser } from "./videoMetadata.js";
export { matchDanmaTimestamp, matchPlatform, matchRoomId, matchTitle, matchTimestamp, matchUser } from "./videoMetadata.js";

import type {
  FfmpegOptions,
  VideoMergeOptions,
  DanmuConfig,
  HotProgressOptions,
  SubtitleOptions,
} from "@biliLive-tools/types";
import type Ffmpeg from "@biliLive-tools/types/ffmpeg.js";

export const getBinPath = () => {
  const config = appConfig.getAll();
  let ffmpegPath = config.ffmpegPath;
  let ffprobePath = config.ffprobePath;
  let danmuFactoryPath = config.danmuFactoryPath;
  let mesioPath = config.mesioPath;
  let bililiveRecorderPath = config.bililiveRecorderPath;
  let audiowaveformPath = config.audiowaveformPath;

  if (!config.customExecPath) {
    const globalConfig = container.resolve("globalConfig");
    ffmpegPath = globalConfig.defaultFfmpegPath;
    ffprobePath = globalConfig.defaultFfprobePath;
    mesioPath = globalConfig.defaultMesioPath;
    bililiveRecorderPath = globalConfig.defaultBililiveRecorderPath;
    audiowaveformPath = globalConfig.defaultAudioWaveformPath;
    danmuFactoryPath = globalConfig.defaultDanmakuFactoryPath;
  }
  return {
    ffmpegPath,
    ffprobePath,
    mesioPath,
    bililiveRecorderPath,
    audiowaveformPath,
    danmuFactoryPath,
  };
};

export const setFfmpegPath = async () => {
  const { ffmpegPath, ffprobePath } = getBinPath();

  ffmpeg.setFfmpegPath(ffmpegPath);
  ffmpeg.setFfprobePath(ffprobePath);
};

export const readVideoMeta = async (
  input: string,
  options: {
    json?: boolean;
  } = {},
): Promise<Ffmpeg.FfprobeData> => {
  await setFfmpegPath();
  return new Promise((resolve, reject) => {
    const lastOptions = Object.assign({ json: false }, options);
    // @ts-ignore
    ffmpeg.ffprobe(input, lastOptions, function (err, metadata) {
      if (err) {
        reject(err);
      } else {
        resolve(metadata);
      }
    });
  });
};

export const readNbFrames = async (input: string): Promise<number> => {
  const config = appConfig.getAll();
  const command = `${config.ffprobePath} -v error -count_packets -select_streams v:0 -show_entries stream=nb_read_packets -of csv=p=0 "${input}"`;
  const nbFrames = await executeCommand(command);
  return Number(nbFrames) || 0;
};

export const getAvailableEncoders = async () => {
  await setFfmpegPath();
  return new Promise((resolve, reject) => {
    ffmpeg.getAvailableEncoders(function (err, codecs) {
      if (err) {
        reject(err);
      } else {
        resolve(codecs);
      }
    });
  });
};

interface Resolution {
  width: number;
  height: number;
}

/**
 * 分析视频分辨率变化
 * @param filePath 视频文件路径
 * @returns 分辨率变化
 */
export async function analyzeResolutionChanges(filePath: string): Promise<Resolution[]> {
  const { ffprobePath } = getBinPath();
  const command = `${ffprobePath}`;
  const args = [
    "-v",
    "error",
    "-skip_frame",
    "nokey",
    "-select_streams",
    "v:0",
    "-show_entries",
    "frame=width,height",
    "-of",
    "csv=p=0",
    filePath,
  ];

  const ffprobe = spawn(command, args, { windowsHide: true });

  const resolutions: Resolution[] = [];

  ffprobe.stdout.on("data", (data) => {
    const lines = data.toString().trim().split("\n");
    lines.forEach((line: string) => {
      const [width, height] = line.split(",");
      if (!width || !height) {
        return;
      }

      // 不要添加重复的分辨率
      const resolution = {
        width: parseInt(width, 10),
        height: parseInt(height, 10),
      };
      if (
        !resolutions.some((r) => r.width === resolution.width && r.height === resolution.height)
      ) {
        resolutions.push(resolution);
      }
    });
  });

  // 继续排空标准错误，避免管道阻塞。探测器原文可能带有文件路径。
  ffprobe.stderr.resume();

  return new Promise((resolve, reject) => {
    ffprobe.on("close", (code) => {
      if (code !== 0) {
        log.error("analyzeResolutionChanges: ffprobe failed");
        reject(`ffprobe process exited with code ${code}`);
      } else {
        resolve(resolutions);
      }
    });
  });
}

export const convertImage2Video = async (
  inputDir: string,
  output: string,
  options: {
    removeOrigin: boolean;
    interval?: number;
  },
) => {
  await setFfmpegPath();
  const command = ffmpeg(join(inputDir, "%4d.png"))
    .inputOption("-r", `1/${options.interval || 30}`)
    .output(output);
  const task = new FFmpegTask(
    command,
    {
      output,
      name: `高能进度条: ${output}`,
      inputFiles: [inputDir],
    },
    {
      onProgress(progress) {
        if (progress.percent) {
          progress.percentage = progress.percent;
        }
        return progress;
      },
      onEnd: async () => {
        if (options.removeOrigin && (await pathExists(inputDir))) {
          log.info("convertImage2Video removing source images");
          fs.rm(inputDir, { recursive: true, force: true });
        }
      },
    },
  );

  taskQueue.addTask(task, true);
  return task;
};

/**
 * 判断是否需要缩放以及缩放方式
 */
export const selectScaleMethod = (
  ffmpegOptions: FfmpegOptions,
): "none" | "auto" | "before" | "after" => {
  if (!ffmpegOptions.resetResolution) {
    return "none";
  }
  if (
    ffmpegOptions.resetResolution &&
    ffmpegOptions.resolutionWidth &&
    ffmpegOptions.resolutionHeight
  ) {
    return ffmpegOptions.scaleMethod || "auto";
  } else {
    return "none";
  }
};

export class ComplexFilter {
  private filters: {
    filter: string;
    options?: string;
    inputs?: string | string[];
    outputs?: string;
  }[] = [];
  private streamIndex: number = 0;
  private latestOutputStream: string;

  constructor(initialInputStream: string = "0:v") {
    this.latestOutputStream = initialInputStream;
  }

  private getNextStream(): string {
    return `${this.streamIndex++}:video`;
  }

  addFilter(filter: string, options: string, inputs?: string[], outputs?: string) {
    const inputStream = inputs || [this.latestOutputStream];
    const outputStream = outputs || this.getNextStream();
    this.filters.push({
      filter,
      options,
      inputs: inputStream,
      outputs: outputStream,
    });
    this.latestOutputStream = outputStream;
    return outputStream;
  }

  addScaleFilter({
    resolutionWidth,
    resolutionHeight,
    swsFlags,
    encoder,
    useHardware,
    forceOriginalAspectRatio,
  }: {
    resolutionWidth: number;
    resolutionHeight: number;
    swsFlags: string;
    encoder: FfmpegOptions["encoder"];
    useHardware: boolean;
    forceOriginalAspectRatio: "auto" | "decrease" | "increase";
  }) {
    let scaleFilter = `${resolutionWidth}:${resolutionHeight}`;

    const hardware = getHardwareAcceleration(encoder);
    if (useHardware) {
      if (hardware === "nvenc") {
        if (swsFlags && swsFlags !== "auto" && swsFlags !== "neighbor") {
          scaleFilter += `:interp_algo=${swsFlags}:passthrough=1`;
        }
        return this.addFilter("hwupload_cuda,scale_cuda", scaleFilter);
      } else if (hardware === "qsv") {
        return this.addFilter("hwupload,scale_qsv", scaleFilter);
      }
      // else if (hardware === "amf") {
      //   if (resolutionHeight === -1) {
      //     scaleFilter = `${resolutionWidth}:-2`;
      //   }
      //   if (resolutionWidth === -1) {
      //     scaleFilter = `-2:${resolutionHeight}`;
      //   }
      //   if (["bilinear", "bicubic"].includes(swsFlags)) {
      //     scaleFilter += `:scale_type=${swsFlags}`;
      //   }
      //   return this.addFilter("vpp_amf", scaleFilter);
      // }
    }
    if (swsFlags && swsFlags !== "auto") {
      scaleFilter += `:flags=${swsFlags}`;
    }
    if (forceOriginalAspectRatio && forceOriginalAspectRatio !== "auto") {
      scaleFilter += `:force_original_aspect_ratio=${forceOriginalAspectRatio}`;
    }
    return this.addFilter("scale", scaleFilter);
  }

  addSubtitleFilter(assFile: string, options?: SubtitleOptions) {
    let filter = `${escaped(assFile)}`;
    if (options) {
      let forceStyle: string[] = [];

      if (options.fontName) {
        forceStyle.push(`FontName=${options.fontName}`);
      }
      if (options.fontSize) {
        forceStyle.push(`FontSize=${options.fontSize}`);
      }
      if (options.primaryColour) {
        forceStyle.push(`PrimaryColour=&H${RGB2BGR(options.primaryColour).replace("#", "")}`);
      }
      if (options.outlineColour) {
        forceStyle.push(`OutlineColour=&H${RGB2BGR(options.outlineColour).replace("#", "")}`);
      }
      if (options.backColour) {
        forceStyle.push(`BackColour=&H${RGB2BGR(options.backColour).replace("#", "")}`);
      }
      if (options.bold !== undefined) {
        forceStyle.push(`Bold=${options.bold}`);
      }
      if (options.italic !== undefined) {
        forceStyle.push(`Italic=${options.italic}`);
      }
      if (options.underline !== undefined) {
        forceStyle.push(`Underline=${options.underline}`);
      }
      if (options.outline) {
        forceStyle.push(`Outline=${options.outline}`);
      }
      if (options.shadow) {
        forceStyle.push(`Shadow=${options.shadow}`);
      }
      if (options.alignment) {
        forceStyle.push(`Alignment=${options.alignment}`);
      }
      if (options.marginL) {
        forceStyle.push(`MarginL=${options.marginL}`);
      }
      if (options.marginR) {
        forceStyle.push(`MarginR=${options.marginR}`);
      }
      if (options.marginV) {
        forceStyle.push(`MarginV=${options.marginV}`);
      }

      if (options)
        if (forceStyle.length > 0) {
          filter += `:force_style='${forceStyle.join(",")}'`;
        }
    }
    return this.addFilter("subtitles", filter);
  }

  addColorkeyFilter(inputs?: string[]) {
    return this.addFilter("colorkey", "black:0.1:0.1", inputs);
  }

  addOverlayFilter(inputs: string[]) {
    return this.addFilter("overlay", "W-w-0:H-h-0", inputs);
  }

  addFpsFilter(fps: number) {
    return this.addFilter("fps", `${fps}`);
  }

  addDrawtextFilter({
    startTimestamp,
    fontColor,
    fontSize,
    x,
    y,
    font,
    format,
    extraOptions,
  }: {
    startTimestamp: number;
    fontColor: string;
    fontSize: number;
    x: number;
    y: number;
    font?: string;
    format?: string;
    extraOptions?: string;
  }) {
    if (!format) {
      format = "%Y-%m-%d %T";
    }
    let options = `text='%{pts\\:localtime\\:${startTimestamp}\\:${format}}':fontcolor=${fontColor}:fontsize=${fontSize}:x=${x}:y=${y}`;
    if (font) {
      options += `:font=${font}`;
    }
    if (extraOptions) {
      options += `:${extraOptions}`;
    }

    return this.addFilter("drawtext", options);
  }

  getFilters() {
    return this.filters;
  }

  getLatestOutputStream() {
    return this.latestOutputStream;
  }
}

/**
 * 弹幕元数据开始时间匹配
 * @param {string} str 需要匹配的字符串
 */
/**
 * 读取xml文件中的时间戳
 * start_time="2024-08-20T09:48:07.7164935+08:00";
 * <record_start_time>2024-07-23T18:26:30+08:00</record_start_time>
 * <video_start_time>2024-11-06T15:14:02.000Z</video_start_time>
 */
export async function readXmlTimestamp(filePath: string, timeout = 10000): Promise<number | 0> {
  try {
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error("读取xml时间戳超时")), timeout),
    );

    const result = await Promise.race([
      (async () => {
        if (!(await pathExists(filePath))) {
          return 0;
        }
        const content = await readLines(filePath, 0, 30);
        const timestamp = matchDanmaTimestamp(content.join("\n"));
        return timestamp ? timestamp : 0;
      })(),
      timeoutPromise,
    ]);

    return result as number;
  } catch {
    log.error("readXmlTimestamp failed");
    return 0;
  }
}

/**
 * 解析获取视频元数据
 * @link https://github.com/renmu123/biliLive-tools/issues/339
 * @param files
 * @param files.videoFilePath 视频文件路径
 * @param files.danmaFilePath 弹幕文件路径
 */
export async function pasrseMetadata(files: { videoFilePath: string; danmaFilePath?: string }) {
  const videoFile = files.videoFilePath;
  let danmaFile: string | undefined = files.danmaFilePath;
  const data: {
    // 秒级时间戳
    startTimestamp: number | null;
    roomId: string | null;
    title: string | null;
    username: string | null;
    platform?: string | null;
  } = {
    startTimestamp: null,
    roomId: null,
    title: null,
    username: null,
    platform: null,
  };

  if (!(await pathExists(files.videoFilePath))) {
    throw new Error("视频文件不存在");
  }
  if (!danmaFile || !(await pathExists(danmaFile))) {
    danmaFile = replaceExtName(videoFile, ".xml");
    if (!(await pathExists(danmaFile))) {
      danmaFile = undefined;
    }
  }
  // 优先计算视频哈希来从数据查找
  const videoHash = await calculateFileQuickHash(videoFile);
  let recordItem = recordHistoryService.query({
    quick_hash: videoHash,
    include: { streamer: true },
  });
  if (recordItem) {
    data.title = recordItem.title;
    data.startTimestamp = Math.floor(recordItem.record_start_time / 1000);
    data.roomId = recordItem?.streamer?.room_id ?? null;
    data.username = recordItem?.streamer?.name ?? null;
    data.platform = recordItem?.streamer?.platform?.toLowerCase() ?? null;
    if (data.title && data.startTimestamp && data.roomId && data.platform && data.username) {
      return data;
    }
  }
  // 接下来尝试从recordHistory的filename以及video_duration来匹配，这个匹配可能并不完全精准，但够用了
  let videoDuration = 0;
  let content = "";
  try {
    const meta = await readVideoMeta(videoFile, { json: true });
    videoDuration = parseInt(String(Number(meta?.format?.duration) || 0));
    content += String(meta?.format?.tags?.comment) ?? "";
  } catch {
    log.error("pasrseMetadata: video metadata read failed");
  }

  recordItem = recordHistoryService.query({
    video_filename: parse(videoFile).name,
    video_duration: videoDuration,
    include: { streamer: true },
  });
  if (!recordItem) {
    // 移除掉-弹幕版等后缀再匹配一次
    const filenameWithoutSuffix = parse(videoFile).name.replace("-弹幕版", "");
    recordItem = recordHistoryService.query({
      video_filename: filenameWithoutSuffix,
      video_duration: videoDuration,
      include: { streamer: true },
    });
  }
  if (recordItem) {
    if (!data.title) data.title = recordItem.title;
    if (!data.startTimestamp) data.startTimestamp = Math.floor(recordItem.record_start_time / 1000);
    if (!data.roomId) data.roomId = recordItem?.streamer?.room_id ?? null;
    if (!data.username) data.username = recordItem?.streamer?.name ?? null;
    if (!data.platform) data.platform = recordItem?.streamer?.platform?.toLowerCase() ?? null;

    if (data.title && data.startTimestamp && data.roomId && data.platform && data.username) {
      return data;
    }
  }

  // 最后尝试从文件中读取
  if (danmaFile) {
    try {
      content += (await readLines(danmaFile, 0, 30)).join("\n");
    } catch {
      log.error("pasrseMetadata: danmu read failed");
    }
  }
  if (!content) return data;

  if (!data.title) data.title = matchTitle(content);
  if (!data.startTimestamp) data.startTimestamp = matchDanmaTimestamp(content);
  if (!data.roomId) data.roomId = matchRoomId(content);
  if (!data.username) data.username = matchUser(content);
  if (!data.platform) data.platform = matchPlatform(content);

  return data;
}

/**
 * 解析元数据
 * @param files
 * @param files.videoFilePath 视频文件路径
 * @param files.assFilePath 弹幕文件路径
 */
export async function parseMeta(files: { videoFilePath?: string; danmaFilePath?: string }) {
  const data: {
    // 秒级时间戳
    startTimestamp: number | null;
    roomId: string | null;
    title: string | null;
    username: string | null;
    duration: number;
    platform?: string | null;
  } = {
    startTimestamp: null,
    roomId: null,
    title: null,
    username: null,
    duration: 0,
  };
  let content = "";
  if (files.danmaFilePath && (await fs.pathExists(files.danmaFilePath))) {
    content += (await readLines(files.danmaFilePath, 0, 30)).join("\n");
  }

  if (files.videoFilePath && (await fs.pathExists(files.videoFilePath))) {
    try {
      const meta = await readVideoMeta(files.videoFilePath, {
        json: true,
      });
      content += String(meta?.format?.tags?.comment) ?? "";
      data.duration = parseInt(String(Number(meta?.format?.duration) || 0));
    } catch {
      log.error("parseMeta: video metadata read failed");
    }
  }
  if (!content) {
    return data;
  }
  data.startTimestamp = matchDanmaTimestamp(content);
  data.roomId = matchRoomId(content);
  data.title = matchTitle(content);
  data.username = matchUser(content);
  data.platform = matchPlatform(content);

  return data;
}

/**
 * 生成弹幕压制相关的ffmpeg命令
 * @param {object} files 文件相关
 * @param {string} files.videoFilePath 视频文件路径
 * @param {string} files.assFilePath 弹幕文件路径，不能有空格
 * @param {string} files.outputPath 输出文件路径
 * @param {object} ffmpegOptions ffmpeg参数
 */
export const genMergeAssMp4Command = async (
  files: {
    videoFilePath: string;
    assFilePath: string | undefined;
    outputPath: string;
    hotProgressFilePath: string | undefined;
    subtitlePath?: string;
  },
  ffmpegOptions: FfmpegOptions = {
    encoder: "libx264",
    audioCodec: "copy",
  },
  options: {
    startTimestamp?: number;
    timestampFont?: string;
  } = {
    // 视频录制开始的秒时间戳
    startTimestamp: 0,
    timestampFont: undefined,
  },
) => {
  const command = ffmpeg(files.videoFilePath).output(files.outputPath);
  const assFile = files.assFilePath;
  const subtitleFile = files.subtitlePath;
  const complexFilter = new ComplexFilter();

  // 获取添加drawtext的参数，为空就是不支持添加
  // 优先从视频元数据读取（如录播姬注释），如果是webhook，那么优先从webhook中读取
  async function getDrawtextParams(): Promise<number | null> {
    if (!ffmpegOptions.addTimestamp) return null;
    // webhook传递过来的参数
    if (options.startTimestamp) return options.startTimestamp;

    // 视频元数据读取（如录播姬注释）
    const data = await readVideoMeta(files.videoFilePath, {
      json: true,
    });
    const comment = String(data?.format?.tags?.comment) ?? "";
    const commentTimestamp = matchTimestamp(comment, /录制时间: (.+)/);
    return commentTimestamp;
  }

  async function addDefaultComplexFilter(scaleHardware: boolean = false) {
    if (ffmpegOptions.pkOptimize) {
      ffmpegOptions.forceOriginalAspectRatio = "decrease";
    }
    const scaleMethod = selectScaleMethod(ffmpegOptions);
    const startTimestamp = await getDrawtextParams();

    // 先缩放后渲染
    if (
      scaleMethod === "before" &&
      ffmpegOptions.resolutionWidth &&
      ffmpegOptions.resolutionHeight
    ) {
      let uesHardwareScale = false;
      if (scaleHardware) {
        uesHardwareScale = !assFile && !startTimestamp;
      }
      complexFilter.addScaleFilter({
        resolutionWidth: ffmpegOptions.resolutionWidth,
        resolutionHeight: ffmpegOptions.resolutionHeight,
        swsFlags: ffmpegOptions.swsFlags ?? "",
        encoder: ffmpegOptions.encoder,
        useHardware: ffmpegOptions.hardwareScaleFilter ? uesHardwareScale : false,
        forceOriginalAspectRatio: ffmpegOptions.forceOriginalAspectRatio ?? "auto",
      });
    }

    if (ffmpegOptions.fps) {
      complexFilter.addFpsFilter(ffmpegOptions.fps);
    }

    // 弹幕文件
    if (assFile) {
      if (files.hotProgressFilePath) {
        const subtitleStream = complexFilter.addSubtitleFilter(assFile);
        const colorkeyStream = complexFilter.addColorkeyFilter(["1"]);
        complexFilter.addOverlayFilter([subtitleStream, colorkeyStream]);
      } else {
        complexFilter.addSubtitleFilter(assFile);
      }
    }
    // 字幕文件
    if (subtitleFile) {
      complexFilter.addSubtitleFilter(subtitleFile, ffmpegOptions.subtitleOptions);
    }

    // 先渲染后缩放
    if (
      (scaleMethod === "auto" || scaleMethod === "after") &&
      ffmpegOptions.resolutionWidth &&
      ffmpegOptions.resolutionHeight
    ) {
      let uesHardwareScale = false;
      if (scaleHardware) {
        uesHardwareScale = !startTimestamp;
      }

      complexFilter.addScaleFilter({
        resolutionWidth: ffmpegOptions.resolutionWidth,
        resolutionHeight: ffmpegOptions.resolutionHeight,
        swsFlags: ffmpegOptions.swsFlags ?? "",
        encoder: ffmpegOptions.encoder,
        useHardware: ffmpegOptions.hardwareScaleFilter ? uesHardwareScale : false,
        forceOriginalAspectRatio: ffmpegOptions.forceOriginalAspectRatio ?? "auto",
      });
    }

    // 如果设置了添加时间戳
    if (startTimestamp) {
      complexFilter.addDrawtextFilter({
        startTimestamp: startTimestamp,
        fontColor: ffmpegOptions.timestampFontColor ?? "white",
        fontSize: ffmpegOptions.timestampFontSize ?? 24,
        x: ffmpegOptions.timestampX ?? 10,
        y: ffmpegOptions.timestampY ?? 10,
        font: options.timestampFont,
        format: ffmpegOptions.timestampFormat,
        extraOptions: ffmpegOptions.timestampExtra,
      });
    }
    // pk优化
    if (ffmpegOptions.pkOptimize) {
      complexFilter.addFilter(
        "pad",
        `${ffmpegOptions.resolutionWidth}:${ffmpegOptions.resolutionHeight}:(ow-iw)/2:(oh-ih)/2`,
      );
    }
  }

  if (ffmpegOptions.vf) {
    const vfArray = ffmpegOptions.vf.split(";").filter((vf) => vf);
    for (const vf of vfArray) {
      if (vf === "$origin") {
        await addDefaultComplexFilter();
      } else {
        const vfOptions = vf.split("=");
        complexFilter.addFilter(vfOptions[0], vfOptions.slice(1).join("="));
      }
    }
  } else {
    // 添加默认滤镜
    await addDefaultComplexFilter(true);
  }

  // 输入参数
  if (assFile) {
    if (files.hotProgressFilePath) {
      command.input(files.hotProgressFilePath);
    }
  }
  // 切片
  if (ffmpegOptions.ss) {
    command.inputOptions(`-ss ${ffmpegOptions.ss}`);
    if (ffmpegOptions.encoder !== "copy") {
      command.inputOptions("-copyts");
    }
  }
  if (ffmpegOptions.to) {
    command.inputOptions(`-to ${ffmpegOptions.to}`);
  }

  // CUDA 解码后仍需交给 libass 等软件滤镜时，只启用硬件解码，不设置
  // hwaccel_output_format=cuda，让 FFmpeg 将解码帧下载到系统内存供软件滤镜处理。
  if (
    complexFilter.getFilters().length > 0 &&
    (assFile || subtitleFile) &&
    ffmpegOptions.decode &&
    getHardwareAcceleration(ffmpegOptions.encoder) === "nvenc" &&
    complexFilter.getFilters()[0]?.filter !== "hwupload_cuda,scale_cuda"
  ) {
    command.inputOptions("-hwaccel cuda");
  }

  // 如果不存在滤镜，但存在硬件编码，添加硬件解码
  if (!complexFilter.getFilters().length && ffmpegOptions.decode) {
    const hardware = getHardwareAcceleration(ffmpegOptions.encoder);
    if (hardware === "nvenc") {
      command.inputOptions("-hwaccel cuda");
      command.inputOptions("-hwaccel_output_format cuda");
    } else if (hardware === "qsv") {
      command.inputOptions("-init_hw_device qsv=hw");
      command.inputOptions("-filter_hw_device hw");
    }
  }

  // 如果存在scale_qsv滤镜，添加硬件相关代码
  if (complexFilter.getFilters().some((filter) => filter.filter === "hwupload,scale_qsv")) {
    command.inputOptions("-init_hw_device qsv=hw");
    command.inputOptions("-filter_hw_device hw");
  }

  // 当存在filter存在hwupload_cuda,scale_cuda且在第一个时，需要硬件解码
  if (complexFilter.getFilters()?.[0]?.filter === "hwupload_cuda,scale_cuda") {
    command.inputOptions("-hwaccel cuda");
    command.inputOptions("-hwaccel_output_format cuda");
    complexFilter.getFilters()[0].filter = "scale_cuda";
  } else if (complexFilter.getFilters()?.[0]?.filter === "scale_qsv") {
    // 仅在第一个时，需要硬件解码，其他情况不需要
    command.inputOptions("-hwaccel qsv");
  } else if (complexFilter.getFilters()?.[0]?.filter === "vpp_amf") {
    command.inputOptions("-hwaccel amf");
    command.inputOptions("-init_hw_device amf=amf");
    command.inputOptions("-filter_hw_device amf");
  }

  // 构建最后的输出内容
  if (complexFilter.getFilters().length) {
    command.complexFilter(complexFilter.getFilters(), complexFilter.getLatestOutputStream());
    command.outputOptions("-map 0:a");
  }
  const ffmpegParams = genFfmpegParams(ffmpegOptions);
  ffmpegParams.forEach((param) => {
    command.outputOptions(param);
  });

  // 编码线程数
  if (ffmpegOptions.encoderThreads && ffmpegOptions.encoderThreads > 0) {
    command.outputOptions(`-threads ${ffmpegOptions.encoderThreads}`);
  }

  return command;
};

interface ParallelBurnLaunchPlan {
  workers: { args: string[]; output: string; start: number; duration: number }[];
  concatArgs: string[];
  tempDir: string;
  ffmpegPath: string;
  totalDuration: number;
}

/**
 * Validate the benchmark-only filter-complex thread override.
 * Undefined keeps FFmpeg's native default; invalid values are ignored.
 */
export function resolveParallelBurnFilterComplexThreads(
  value: number | undefined,
): number | undefined {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 32
    ? value
    : undefined;
}

/**
 * Build the input seek/limit arguments for one parallel-burn worker.
 *
 * Every worker starts on a planned keyframe. With `-copyts -start_at_zero`,
 * FFmpeg's default accurate input seek discards the frame at the seek timestamp
 * itself. Non-last workers happen to hide this by using `-t` long enough to
 * include the *next* boundary keyframe, while the last worker has no next
 * boundary and loses its first frame. Use `-noaccurate_seek` to retain the
 * start keyframe, and target a fraction of a millisecond after it so fixed
 * precision `-ss` rounding can never select the previous GOP. This is safe
 * because planned starts are keyframe timestamps and the target is far shorter
 * than a frame/keyframe interval.
 *
 * The last segment must stay EOF-terminated (no `-t`): container duration may
 * be shorter than the final frame's PTS + duration, or the segment may have
 * less than one frame of planned duration left. Non-last segments keep their
 * existing `-t` boundary so adjacent segments partition the source frames
 * without duplicates.
 */
export function buildParallelBurnWorkerBoundaryArgs(
  start: number,
  segmentDuration: number,
  isLast: boolean,
): string[] {
  const args: string[] = [];
  if (Number.isFinite(start) && start > 0.0005) {
    args.push("-noaccurate_seek", "-ss", (start + 0.0005).toFixed(6));
  }
  if (!isLast) args.push("-t", segmentDuration.toFixed(3));
  return args;
}

/**
 * 解析合并探测的 ffprobe JSON，确保缺少关键字段时安全回退。
 */
export function parseParallelBurnProbeOutput(
  stdout: string,
): { videoMeta: Ffmpeg.FfprobeData; keyframeTimes: number[] } | null {
  try {
    const parsed = JSON.parse(stdout) as {
      format?: Ffmpeg.FfprobeData["format"];
      streams?: Ffmpeg.FfprobeData["streams"];
      frames?: Array<{ best_effort_timestamp_time?: string }>;
    };
    if (!parsed.format || !Array.isArray(parsed.streams) || !Array.isArray(parsed.frames)) {
      return null;
    }
    const timestamps: number[] = [];
    for (const frame of parsed.frames) {
      const timestamp = Number(frame.best_effort_timestamp_time);
      if (Number.isFinite(timestamp)) timestamps.push(timestamp);
    }
    timestamps.sort((a, b) => a - b);
    const keyframeTimes: number[] = [];
    for (const timestamp of timestamps) {
      if (keyframeTimes.length === 0 || timestamp !== keyframeTimes[keyframeTimes.length - 1]) {
        keyframeTimes.push(timestamp);
      }
    }
    return { videoMeta: parsed as Ffmpeg.FfprobeData, keyframeTimes };
  } catch {
    return null;
  }
}

/**
 * 解析独立音频流探测结果。空数组表示素材确实没有音轨，null 表示探测数据无效。
 */
export function parseParallelBurnAudioProbeOutput(
  stdout: string,
): Ffmpeg.FfprobeData["streams"] | null {
  try {
    const parsed = JSON.parse(stdout) as {
      streams?: Ffmpeg.FfprobeData["streams"];
      error?: unknown;
    };
    if (parsed.error != null || !Array.isArray(parsed.streams)) return null;
    // 探测已限定 -select_streams a。任何异常条目都让整份清单失效，不能过滤成无音轨。
    if (!parsed.streams.every((stream) => stream?.codec_type === "audio")) return null;
    return parsed.streams;
  } catch {
    return null;
  }
}

/**
 * 单独探测音频流元数据。关键帧探测必须限定 v:0，因此不能复用其 streams 结果判断音频是否存在。
 * 如果音频探测失败则让并行路径回退串行，绝不静默生成无音轨文件。
 */
function probeParallelBurnAudioStreams(
  ffprobePath: string,
  input: string,
): Promise<Ffmpeg.FfprobeData["streams"] | null> {
  return new Promise((resolve) => {
    let stdout = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: Ffmpeg.FfprobeData["streams"] | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(
        ffprobePath,
        [
          "-v",
          "error",
          "-select_streams",
          "a",
          "-show_streams",
          "-show_entries",
          "stream=codec_type,start_time",
          "-of",
          "json",
          input,
        ],
        { windowsHide: true },
      );
    } catch {
      resolve(null);
      return;
    }

    timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish(null);
    }, 20_000);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.resume();
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (code !== 0) {
        finish(null);
        return;
      }
      finish(parseParallelBurnAudioProbeOutput(stdout));
    });
  });
}

/** 一次探测同时读取容器起点、视频流信息和关键帧时间戳。 */
function probeParallelBurnInput(
  ffprobePath: string,
  input: string,
): Promise<{ videoMeta: Ffmpeg.FfprobeData; keyframeTimes: number[] } | null> {
  return new Promise((resolve) => {
    let stdout = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (
      result: { videoMeta: Ffmpeg.FfprobeData; keyframeTimes: number[] } | null,
    ) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(
        ffprobePath,
        [
          "-v",
          "error",
          "-skip_frame",
          "nokey",
          "-select_streams",
          "v:0",
          "-show_streams",
          "-show_format",
          "-show_frames",
          "-show_entries",
          "format=duration,start_time:stream=codec_type,start_time:frame=best_effort_timestamp_time",
          "-of",
          "json",
          input,
        ],
        { windowsHide: true },
      );
    } catch {
      resolve(null);
      return;
    }

    timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish(null);
    }, 20_000);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.resume();
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (code !== 0) {
        finish(null);
        return;
      }
      finish(parseParallelBurnProbeOutput(stdout));
    });
  });
}

function parseProbeStartTime(value: unknown): number | undefined {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return undefined;
  const time = Number(value);
  return Number.isFinite(time) ? time : undefined;
}

function relativeProbeTime(time: number, origin: number): number {
  // ffprobe 输出精确到微秒，消除相减时的浮点误差，避免 0.5 ms 恰好被判为需要定位。
  return Math.round((time - origin) * 1_000_000) / 1_000_000;
}

function earliestAudioStart(streams: Ffmpeg.FfprobeData["streams"]): number {
  let earliest = Infinity;
  for (const stream of streams) {
    const time = parseProbeStartTime(stream.start_time);
    if (time !== undefined && time < earliest) earliest = time;
  }
  return earliest === Infinity ? 0 : earliest;
}

/**
 * 判断当前压制任务是否适合走自适应并行路径，并生成每个分片与最终拼接的 ffmpeg 命令。
 *
 * 只接管默认的“弹幕 ASS 压制”形态（可有高能进度条），因为这里能确定时间线可以按关键帧无损对齐。
 * 其余自定义滤镜、时间戳、缩放、外部字幕、裁剪等形态继续使用原来的单进程路径，保证行为不变。
 */
async function prepareParallelBurn(
  files: {
    videoFilePath: string;
    assFilePath: string | undefined;
    outputPath: string;
    hotProgressFilePath: string | undefined;
    subtitlePath?: string;
  },
  options: {
    limitTime?: [] | [string, string];
    override?: boolean;
    parallelBurnMaxWorkers?: number;
    /** Benchmark-only opt-in: balance keyframe segments using ASS window workload. */
    parallelBurnStrategy?: "uniform" | "workload";
    /** Benchmark/testing override for the minimum segment duration; production default remains 3s. */
    parallelBurnMinSegmentDuration?: number;
    /** Benchmark-only: override FFmpeg complex-filter graph thread count (1..32); unset keeps FFmpeg default. */
    parallelBurnFilterComplexThreads?: number;
    /** Benchmark-only: collect FFmpeg CPU time and peak RSS for each parallel worker. */
    collectParallelWorkerResourceStats?: boolean;
  },
  ffmpegOptions: FfmpegOptions,
): Promise<ParallelBurnLaunchPlan | null> {
  const assFile = files.assFilePath;
  if (!assFile || !assFile.toLowerCase().endsWith(".ass")) return null;
  if (files.subtitlePath) return null;
  if (ffmpegOptions.vf || ffmpegOptions.pkOptimize || ffmpegOptions.addTimestamp) return null;
  if (ffmpegOptions.fps || ffmpegOptions.resetResolution) return null;
  if (ffmpegOptions.ss || ffmpegOptions.to) return null;
  if (ffmpegOptions.extraOptions && ffmpegOptions.extraOptions.trim()) return null;
  if (
    ffmpegOptions.audioCodec !== undefined &&
    ffmpegOptions.audioCodec !== null &&
    ffmpegOptions.audioCodec !== "copy"
  ) {
    return null;
  }
  if (ffmpegOptions.encoder === "copy") return null;
  if (options.limitTime && options.limitTime.length > 0) return null;

  const videoAbs = path.resolve(files.videoFilePath);
  const assAbs = path.resolve(assFile);
  const hotAbs = files.hotProgressFilePath ? path.resolve(files.hotProgressFilePath) : undefined;
  const [videoExists, assExists, hotExists] = await Promise.all([
    fs.pathExists(videoAbs),
    fs.pathExists(assAbs),
    hotAbs ? fs.pathExists(hotAbs) : Promise.resolve(undefined),
  ]);
  if (!videoExists || !assExists) return null;
  if (hotAbs && !hotExists) return null;

  const { ffmpegPath, ffprobePath } = getBinPath();

  // One ffprobe process returns stream/format metadata and keyframe timestamps.
  // ASS loading remains concurrent with probing to minimize preparation latency.
  const [probeResult, audioStreams, assContent] = await Promise.all([
    probeParallelBurnInput(ffprobePath, videoAbs),
    probeParallelBurnAudioStreams(ffprobePath, videoAbs),
    fs.readFile(assAbs, "utf8").catch(() => null),
  ]);
  if (!probeResult || audioStreams === null || assContent === null) return null;
  const { videoMeta, keyframeTimes } = probeResult;

  const duration = Number(videoMeta.format?.duration);
  if (!Number.isFinite(duration) || duration < 20) return null;
  const videoStream = videoMeta.streams.find((stream) => stream.codec_type === "video");
  if (!videoStream) return null;
  // ffprobe 返回绝对时间，而输入 -ss 和 -copyts -start_at_zero 均以容器起点为零。
  // duration 已是时长，只对流起点和关键帧做平移。
  const formatStart = parseProbeStartTime(videoMeta.format?.start_time);
  const seekOrigin = formatStart ?? 0;
  const videoStart = parseProbeStartTime(videoStream.start_time) ?? seekOrigin;
  const startTime = relativeProbeTime(videoStart, seekOrigin);

  if (keyframeTimes.length < 2) {
    log.debug("prepareParallelBurn skip: not enough keyframes", keyframeTimes.length);
    return null;
  }
  const workloadAnalysis =
    options.parallelBurnStrategy === "workload"
      ? analyzeAssWorkloadAndWindows(assContent, duration)
      : undefined;
  const workload = workloadAnalysis?.workload ?? analyzeAssWorkload(assContent, duration);
  const heavy = workload.avgActive >= 60 || workload.charSecPerSec >= 500;
  // 轻量弹幕仍主要受 NVENC 本身限制，拆进程只会增加启动和拼接成本，保持原路径。
  if (!heavy && workload.avgActive < 14 && workload.charSecPerSec < 150) {
    log.debug("prepareParallelBurn skip: light workload", workload);
    return null;
  }

  const cpuCount =
    typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
  if (cpuCount < 4) return null;

  let hardware: ReturnType<typeof getHardwareAcceleration>;
  try {
    hardware = getHardwareAcceleration(ffmpegOptions.encoder);
  } catch {
    return null;
  }
  let maxSegments = heavy
    ? Math.min(10, Math.max(2, Math.floor(cpuCount * 0.75)))
    : Math.min(
        8,
        Math.max(2, Math.floor(cpuCount * 0.5)),
        Math.max(2, Math.floor(duration / 6)),
      );
  if (hardware !== "nvenc") {
    maxSegments = Math.min(maxSegments, Math.max(2, Math.min(8, cpuCount - 1)));
  }
  if (
    typeof options.parallelBurnMaxWorkers === "number" &&
    Number.isFinite(options.parallelBurnMaxWorkers)
  ) {
    maxSegments = Math.min(maxSegments, Math.max(2, Math.floor(options.parallelBurnMaxWorkers)));
  }
  const requestedMinSegmentDuration = options.parallelBurnMinSegmentDuration;
  const minSegmentDuration =
    typeof requestedMinSegmentDuration === "number" &&
    Number.isFinite(requestedMinSegmentDuration) &&
    requestedMinSegmentDuration >= 1 &&
    requestedMinSegmentDuration <= 60
      ? requestedMinSegmentDuration
      : 3;
  const planOptions = {
    duration,
    startTime,
    keyframeTimes:
      seekOrigin === 0
        ? keyframeTimes
        : keyframeTimes.map((time) => relativeProbeTime(time, seekOrigin)),
    maxSegments,
    minSegmentDuration,
  };
  const plan =
    options.parallelBurnStrategy === "workload"
      ? planParallelSegmentsByWorkload(
          planOptions,
          (workloadAnalysis?.windows ?? []).map((window) => ({
            ...window,
            start: window.start + startTime,
            end: window.end + startTime,
          })),
        )
      : planParallelSegments(planOptions);
  log.debug("prepareParallelBurn plan", {
    startTime,
    duration,
    keyframes: keyframeTimes.length,
    workload,
    heavy,
    maxSegments,
    segments: plan?.starts.length ?? 0,
  });
  if (!plan || plan.starts.length < 2) return null;

  const workerCount = plan.starts.length;
  const configuredThreads =
    ffmpegOptions.encoderThreads && ffmpegOptions.encoderThreads > 0
      ? ffmpegOptions.encoderThreads
      : 4;
  const workerThreads = Math.max(
    1,
    Math.min(2, Math.floor(configuredThreads / workerCount) || 1),
  );
  // genFfmpegParams 返回的是 fluent-ffmpeg 的 outputOptions 片段（如 "-preset p1"），
  // spawn 的参数数组需要把每个开关拆成独立 token。
  const encoderParams = genFfmpegParams({
    ...ffmpegOptions,
    audioCodec: null,
    ss: undefined,
    to: undefined,
    extraOptions: "",
  }).flatMap((param) => param.trim().split(/\s+/));
  const tempDir = path.resolve(join(getTempPath(), `parallel-${uuid()}`));
  const filterComplexThreads = resolveParallelBurnFilterComplexThreads(
    options.parallelBurnFilterComplexThreads,
  );
  const subtitleInput = `[0:v]subtitles=${escaped(assAbs)}`;
  const workers: ParallelBurnLaunchPlan["workers"] = [];

  for (let i = 0; i < workerCount; i++) {
    const start = plan.starts[i];
    const end = plan.ends[i];
    const segmentDuration = plan.durations[i];
    const isLast = i === workerCount - 1;
    const args: string[] = [
      "-hide_banner",
      "-loglevel",
      "error",
      "-nostats",
      "-progress",
      "pipe:1",
      // 分片只输出视频。空片在中间或末尾时 concat 仍可能成功，必须在分片阶段报错。
      "-abort_on",
      "empty_output",
      "-y",
      "-copyts",
      "-start_at_zero",
    ];
    args.push(...buildParallelBurnWorkerBoundaryArgs(start, segmentDuration, isLast));
    // Match the serial experiment: NVDEC decodes, then frames are downloaded
    // for the software subtitles filter (no hwaccel_output_format=cuda).
    if (ffmpegOptions.decode && hardware === "nvenc") args.push("-hwaccel", "cuda");
    args.push("-i", videoAbs);
    if (hotAbs) args.push("-i", hotAbs);

    let graph: string;
    if (hotAbs) {
      const trimEnd = isLast ? duration + 1 : end;
      graph = `${subtitleInput}[sub];[1:v]trim=end=${trimEnd.toFixed(3)},colorkey=black:0.1:0.1[hp];[sub][hp]overlay=W-w-0:H-h-0[v]`;
    } else {
      graph = `${subtitleInput}[v]`;
    }
    if (filterComplexThreads !== undefined) {
      args.push("-filter_complex_threads", String(filterComplexThreads));
    }
    args.push("-filter_complex", graph, "-map", "[v]", "-an");
    args.push(...encoderParams, "-threads", String(workerThreads));
    const workerOutput = join(tempDir, `${i}.mp4`);
    args.push(workerOutput);
    workers.push({
      args,
      output: workerOutput,
      start,
      duration: segmentDuration,
    });
  }

  const outputAbs = path.resolve(files.outputPath);
  const hasAudio = audioStreams.length > 0;
  // concat 将分片视频归零，原文件中的所有音轨则共用容器起点。只给视频输入补回延时。
  // 缺少容器起点时用最早的有效音轨估算，避免音轨顺序影响同步。
  const videoDelay = hasAudio
    ? relativeProbeTime(videoStart, formatStart ?? earliestAudioStart(audioStreams))
    : 0;
  const concatArgs: string[] = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-nostats",
    // 后续分片读错时 concat 仍可能正常结束。遇错即停，并核对流复制前后的视频帧数。
    "-xerror",
    "-progress",
    "pipe:1",
    options.override ? "-y" : "-n",
  ];
  if (videoDelay > 0.0005) concatArgs.push("-itsoffset", videoDelay.toFixed(3));
  concatArgs.push("-f", "concat", "-safe", "0", "-i", "concat-list.txt");
  if (hasAudio) concatArgs.push("-i", videoAbs);
  concatArgs.push("-map", "0:v:0");
  // 按音频流序号逐轨强制映射，避免探测后少了一条音轨仍报告拼接成功。
  for (let i = 0; i < audioStreams.length; i++) {
    concatArgs.push("-map", `1:a:${i}`);
  }
  concatArgs.push("-c", "copy", outputAbs);

  return {
    workers,
    concatArgs,
    tempDir,
    ffmpegPath,
    totalDuration: duration,
  };
}

type MediaInput = {
  file: string;
  cleanup?: "tempAss" | "origin" | "overlay" | "subtitle";
  /** 预处理前的源文件版本。null 表示当时无法确认，不能用后来的文件代替。 */
  sourceVersion?: string | null;
};

type MediaState = {
  id: string;
  size: bigint;
  version: string;
};

function mediaStateFromStat(info: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}): MediaState {
  const id = `${info.dev}:${info.ino}`;
  return {
    id,
    size: info.size,
    version: `${id}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`,
  };
}

async function readMediaState(file: string) {
  const info = await stat(file.replace(/^file:/, ""), { bigint: true });
  if (!info.isFile() || info.ino === 0n) throw new Error("无法确认媒体文件身份");
  // 原片增长或字幕被原地编辑时文件号不变。部分编辑器会还原修改时间，
  // 同时比较这次 stat 的状态变更时间，不读取文件内容。
  return mediaStateFromStat(info);
}

async function captureBurnSources(videoPath: string, danmuPath?: string) {
  const readVersion = (file: string) =>
    readMediaState(file)
      .then(({ version }) => version)
      .catch(() => null);
  const [video, danmu] = await Promise.all([
    readVersion(videoPath),
    danmuPath ? readVersion(danmuPath) : undefined,
  ]);
  return { video, danmu };
}

/** 清理是独立于输出覆盖检查的写操作。只允许删除入队时指定的文件。 */
async function prepareMediaCleanup(inputs: MediaInput[], output: string, operation: "压制" | "合并") {
  const actions = inputs.flatMap(({ file, cleanup }, index) =>
    cleanup ? [{ file, cleanup, index }] : [],
  );
  if (!actions.length) return;
  const paths = inputs.map(({ file }) => file.replace(/^file:/, ""));
  const conflict = "压制清理文件与其他输入指向同一文件，请使用独立的文件";
  const skipped = `无法确认${operation}文件身份，已跳过清理，请检查输入和输出文件`;
  if (operation === "压制") {
    for (const { index } of actions) {
      if (paths.some((other, i) => i !== index && path.relative(paths[index], other) === "")) {
        throw new Error(conflict);
      }
    }
  }

  // FFmpeg 协议路径与文件系统删除接口的实参可能不一致，不能代为清理。
  if (actions.some(({ file, index }) => file !== paths[index])) {
    log.warn(skipped);
    return;
  }
  const readInputs = () => Promise.all(inputs.map(({ file }) => readMediaState(file)));
  const initial = await readInputs().catch(() => undefined);
  if (!initial) {
    log.warn(skipped);
    return;
  }
  if (operation === "合并") {
    // 重复片段可以正常拼接，但不能对同一文件执行多次回收。长清单只扫描一次。
    if (new Set(initial.map(({ id }) => id)).size !== initial.length) {
      log.warn("合并输入包含重复文件，已跳过原片回收");
      return;
    }
  } else {
    for (const { index } of actions) {
      if (initial.some(({ id }, i) => i !== index && id === initial[index].id)) {
        throw new Error(conflict);
      }
    }
  }
  if (
    initial.some(({ version, size }, index) => {
      const { sourceVersion } = inputs[index];
      return size === 0n || (sourceVersion !== undefined && version !== sourceVersion);
    })
  ) {
    log.warn(`${operation}输入为空、已变化或无法核实，已跳过清理，请检查输入文件`);
    return;
  }

  return async (success: boolean) => {
    const pending = success ? actions : actions.filter(({ cleanup }) => cleanup === "overlay");
    if (!pending.length) return;
    try {
      // 失败时允许缺失或零字节的输出，仍要排除它与进度条同名或同文件的情形。
      const [current, result] = await Promise.all([
        readInputs(),
        readMediaState(output).catch((error: NodeJS.ErrnoException) => {
          if (success || error.code !== "ENOENT") throw error;
        }),
      ]);
      if (success && result?.size === 0n) {
        log.warn(`${operation}成品为空，已跳过清理，请检查输出文件`);
        return;
      }
      if (current.some(({ id, version }, i) => version !== initial[i].version || id === result?.id)) {
        log.warn(skipped);
        return;
      }
      for (const [step, { file, index, cleanup }] of pending.entries()) {
        // 前一次清理可能耗时，继续前复查成品与下一个目标。
        if (step > 0) {
          const [resultNow, targetNow] = await Promise.all([
            readMediaState(output),
            readMediaState(file),
          ]);
          if (resultNow.version !== result?.version || targetNow.version !== initial[index].version) {
            log.warn(`${operation}文件已变化，已停止后续清理，请检查输入和输出文件`);
            return;
          }
        }
        if (cleanup === "tempAss") await deleteFile(file);
        else if (cleanup === "origin") await trashItem(file);
        else {
          log.info(
            cleanup === "overlay"
              ? "mergeAssMp4 removing progress overlay"
              : "mergeAssMp4 removing subtitle",
          );
          await fs.unlink(file);
        }
      }
    } catch {
      log.warn(`${operation}文件清理未完成，请检查文件和访问权限`);
    }
  };
}

/**
 * 弹幕压制
 * @param {object} files 文件相关
 * @param {string} files.videoFilePath 视频文件路径
 * @param {string} files.assFilePath 弹幕文件路径，不能有空格
 * @param {string} files.outputPath 输出文件路径
 * @param {string} files.hotProgressFilePath 高能进度条文件路径
 * @param {string} files.subtitlePath 字幕文件路径
 * @param {string} files.sourceXmlPath 用于生成临时 ASS 的原始弹幕 XML 路径
 * @param {object} options
 * @param {boolean} options.removeOrigin 是否删除原始文件
 * @param {number} options.startTimestamp 视频录制开始的秒时间戳，默认为0
 * @param {object} ffmpegOptions ffmpeg参数
 */
export const mergeAssMp4 = async (
  files: {
    videoFilePath: string;
    assFilePath: string | undefined;
    sourceXmlPath?: string;
    /** burn 在元数据探测和弹幕转换前记录，仅用于限制后续清理。 */
    sourceVersions?: { video: string | null; danmu?: string | null };
    outputPath: string;
    hotProgressFilePath: string | undefined;
    subtitlePath?: string;
  },
  options: {
    removeOrigin: boolean;
    startTimestamp?: number;
    override?: boolean;
    timestampFont?: string;
    limitTime?: [] | [string, string];
    autoRun?: boolean;
    removeSubtitle?: boolean;
    /** 性能对照必须使用指定硬件参数，避免把 CPU 回退结果记录为硬件实测。 */
    disableHardwareFallback?: boolean;
    /** Benchmark/testing override: bypass adaptive parallel burn and use the original single-process path. */
    disableParallelBurn?: boolean;
    /** Benchmark/testing override: cap adaptive parallel burn worker count. */
    parallelBurnMaxWorkers?: number;
    /** Benchmark-only opt-in; production default remains uniform keyframe planning. */
    parallelBurnStrategy?: "uniform" | "workload";
    /** Benchmark/testing override (1..60s); production default remains 3s. */
    parallelBurnMinSegmentDuration?: number;
    /** Benchmark-only: override FFmpeg complex-filter graph thread count (1..32); unset keeps FFmpeg default. */
    parallelBurnFilterComplexThreads?: number;
    /** Benchmark-only: collect FFmpeg CPU time and peak RSS for each parallel worker. */
    collectParallelWorkerResourceStats?: boolean;
  } = {
    removeOrigin: false,
    startTimestamp: 0,
    override: true,
    autoRun: false,
  },
  ffmpegOptions: FfmpegOptions = {
    encoder: "libx264",
    audioCodec: "copy",
  },
) => {
  const defaultOptions = {
    removeOrigin: false,
    startTimestamp: 0,
    override: true,
    autoRun: false,
  };
  options = { ...defaultOptions, ...options };
  // 调用方可能在异步探测或排队期间复用参数对象。
  files = { ...files };
  ffmpegOptions = { ...ffmpegOptions };
  const videoInput = files.videoFilePath;
  const output = files.outputPath;

  // 同一份输入清单用于覆盖保护和清理，顺序即成功后的清理顺序。
  const origin = options.removeOrigin ? "origin" : undefined;
  const inputs: MediaInput[] = [];
  if (files.sourceXmlPath != null && files.assFilePath) {
    // 沿用原有语义，显式传空 XML 路径时 ASS 只读，不扩大清理范围。
    inputs.push({ file: files.assFilePath, cleanup: files.sourceXmlPath ? "tempAss" : undefined });
  }
  inputs.push({ file: videoInput, cleanup: origin, sourceVersion: files.sourceVersions?.video });
  const sourceDanmu = files.sourceXmlPath ?? files.assFilePath;
  if (sourceDanmu) {
    inputs.push({ file: sourceDanmu, cleanup: origin, sourceVersion: files.sourceVersions?.danmu });
  }
  if (files.hotProgressFilePath) inputs.push({ file: files.hotProgressFilePath, cleanup: "overlay" });
  if (files.subtitlePath) {
    inputs.push({ file: files.subtitlePath, cleanup: options.removeSubtitle ? "subtitle" : undefined });
  }

  if (!(await pathExists(videoInput))) {
    log.error("mergeAssMp4 input file missing");
    throw new Error("输入文件不存在");
  }

  // 无音轨拼接只读分片清单，FFmpeg 看不到原视频。覆盖选项也不能覆盖输入或待清理的文件。
  const protectedFiles = inputs.map(({ file }) => file);
  const localOutput = output.replace(/^file:/, "");
  const validateOutput = async () => {
    try {
      if (options.override || !(await pathExists(localOutput))) {
        await checkMergeOutput(protectedFiles, output);
        return;
      }
    } catch (error) {
      if (error instanceof VideoMergeOutputConflictError) {
        throw new Error("压制输出不能与输入文件指向同一文件，请选择其他输出文件");
      }
      // 系统错误通常包含完整路径，不传给任务日志和界面。
      throw new Error("无法确认压制输出与输入文件是否冲突，请检查文件和访问权限");
    }
    throw new Error("输出文件已存在，请选择其他输出文件");
  };
  await validateOutput();
  const extraArgs = ffmpegOptions.extraOptions?.split(" ") ?? [];
  if (!options.override && extraArgs.includes("-y")) {
    throw new Error("已关闭覆盖输出，请移除自定义参数中的 -y");
  }
  const cleanup = await prepareMediaCleanup(inputs, output, "压制");

  if (!options.disableHardwareFallback) {
    ffmpegOptions = await resolveVideoAcceleration(ffmpegOptions, () => getBinPath().ffmpegPath);
  }

  const startTimestamp = options.startTimestamp || 0;
  let cancelled = false;
  const taskCallbacks = {
    onProgress(progress) {
      if (ffmpegOptions.ss) {
        // 单独计算进度条，根据timemark
        const currentTime = timemarkToSeconds(progress.timemark);
        const duration = ffmpegOptions.to
          ? Number(ffmpegOptions.to) - Number(ffmpegOptions.ss)
          : 0;
        return { ...progress, percentage: Math.round((currentTime / duration) * 100) };
      }
      return progress;
    },
    onCancel: () => {
      cancelled = true;
    },
    // Keep the no-cleanup path synchronous. FFmpegTask can then publish
    // completion in the same turn as the end event, while cleanup-enabled
    // jobs still return the cleanup promise and remain pending until their
    // guarded file checks finish.
    onEnd: () => {
      if (cancelled || !cleanup) return;
      return cleanup(true);
    },
    onError: () => cleanup?.(false),
  };

  // 高密度 / 长视频：按关键帧切段并行渲染，最后无损拼接并复用原始音轨。
  let parallelPlan: ParallelBurnLaunchPlan | null = null;
  try {
    if (!options.disableParallelBurn) {
      parallelPlan = await prepareParallelBurn(files, options, ffmpegOptions);
    }
  } catch {
    log.warn("prepareParallelBurn failed, fallback to single ffmpeg task");
  }
  if (parallelPlan) {
    log.info(
      `mergeAssMp4 use parallel burn: ${parallelPlan.workers.length} workers, ${parallelPlan.totalDuration.toFixed(1)}s`,
    );
    const task = new ParallelFFmpegTask(
      {
        output,
        name: `压制任务:${parse(output).name}`,
        limitTime: options.limitTime,
        ffmpegPath: parallelPlan.ffmpegPath,
        totalDuration: parallelPlan.totalDuration,
        workers: parallelPlan.workers,
        tempDir: parallelPlan.tempDir,
        concatArgs: parallelPlan.concatArgs,
        collectWorkerResourceStats: options.collectParallelWorkerResourceStats ?? false,
      },
      { ...taskCallbacks, beforeConcat: validateOutput },
    );
    log.debug("mergeAssMp4 start parallel task", task.taskId);
    taskQueue.addTask(task, options.autoRun ?? false);
    return task;
  }

  log.debug("genMergeAssMp4Command start");
  // fluent-ffmpeg 会给普通文件自动加 -y。显式 file: 协议可让 -n 独立生效，
  // 避免启动复查与 FFmpeg 打开文件之间出现的成品被覆盖。任务仍使用原输出路径。
  const target = options.override ? files : { ...files, outputPath: `file:${localOutput}` };
  const command = await genMergeAssMp4Command(target, ffmpegOptions, {
    startTimestamp: startTimestamp,
    timestampFont: options.timestampFont,
  });
  // 成功后会回收原片或删除字幕时，即使允许覆盖也要从最后一块进度确认视频非空。
  const requireVideoFrames = inputs.some(
    ({ cleanup }) => cleanup === "origin" || cleanup === "subtitle",
  );
  if (!options.override) command.outputOptions("-n");
  if (!options.override || requireVideoFrames) {
    const index = extraArgs.indexOf("-progress");
    if (index === -1) {
      command.outputOptions("-progress", "pipe:1");
    } else if (
      extraArgs.lastIndexOf("-progress") !== index ||
      !["pipe:1", "pipe:", "-"].includes(extraArgs[index + 1])
    ) {
      throw new Error("压制结果校验需要标准输出，请移除自定义进度参数或只保留一个 -progress pipe:1");
    }
  }

  await setFfmpegPath();
  const task = new FFmpegTask(
    command,
    {
      output,
      name: `压制任务:${parse(output).name}`,
      limitTime: options.limitTime,
      requireProgressEnd: !options.override,
      requireVideoFrames,
      inputFiles: [files.videoFilePath, files.assFilePath, files.sourceXmlPath].filter(
        (file): file is string => typeof file === "string" && file.length > 0,
      ),
    },
    { ...taskCallbacks, beforeRun: validateOutput },
  );
  log.debug("mergeAssMp4 start task", task.taskId);
  taskQueue.addTask(task, options.autoRun ?? false);

  return task;
};

/**
 * 切割视频
 */
export const cut = async (
  files: { videoFilePath: string; assFilePath?: string; subtitlePath?: string },
  output: string,
  ffmpegOptions: FfmpegOptions,
  option: {
    override?: boolean;
    /** 支持绝对路径和相对路径 */
    savePath?: string;
    /** 1: 保存到原始文件夹，2：保存到特定文件夹 */
    saveType: 1 | 2;
    /** 是否删除字幕文件 */
    removeSubtitle?: boolean;
  },
) => {
  const options = Object.assign(
    {
      override: false,
      removeOrigin: false,
      saveType: 1,
      savePath: "",
    },
    option,
  );
  let outputFile = output;
  if (!path.isAbsolute(output)) {
    let savePath = await parseSavePath(files.videoFilePath, {
      saveType: options.saveType,
      savePath: options.savePath,
    });
    outputFile = path.join(savePath, output);
  }
  log.debug("cut preparing output");

  return mergeAssMp4(
    {
      videoFilePath: files.videoFilePath,
      assFilePath: files.assFilePath,
      outputPath: outputFile,
      hotProgressFilePath: undefined,
      subtitlePath: files.subtitlePath,
    },
    {
      removeOrigin: false,
      override: options.override,
      removeSubtitle: options.removeSubtitle,
    },
    ffmpegOptions,
  );
};

/**
 * 转码
 */
export const transcode = async (
  input: string,
  /** 文件名非绝对路径，包含后缀 */
  outputName: string,
  ffmpegOptions: FfmpegOptions,
  option: {
    override?: boolean;
    removeOrigin?: boolean;
    /** 支持绝对路径和相对路径 */
    savePath?: string;
    /** 1: 保存到原始文件夹，2：保存到特定文件夹 */
    saveType: 1 | 2;
    /** 限制处理时间 */
    limitTime?: [string, string];
    /** 自动运行 */
    autoRun?: boolean;
  },
) => {
  const options = Object.assign(
    {
      override: false,
      removeOrigin: false,
      saveType: 1,
      savePath: "",
    },
    option,
  );
  let savePath = await parseSavePath(input, options);
  const output = path.join(savePath, outputName);
  return mergeAssMp4(
    {
      videoFilePath: input,
      assFilePath: undefined,
      outputPath: output,
      hotProgressFilePath: undefined,
    },
    {
      removeOrigin: options.removeOrigin,
      override: options.override,
      limitTime: options.limitTime,
      autoRun: options.autoRun ?? false,
    },
    ffmpegOptions,
  );
};

/**
 * 检查无损合并视频文件是否符合要求
 * @param inputFiles 输入文件
 * @returns 检查结果
 */
export const checkMergeVideos = async (
  inputFiles: string[],
): Promise<{
  warnings: string[];
  errors: string[];
}> => {
  if (inputFiles.length < 2) {
    return { warnings: [], errors: [] };
  }
  const videoMetas = await Promise.all(inputFiles.map((file) => readVideoMeta(file)));
  const errors: string[] = [];
  const warnings: string[] = [];

  const videoStream0 = videoMetas[0].streams.find((stream) => stream.codec_type === "video");
  const audioStream0 = videoMetas[0].streams.find((stream) => stream.codec_type === "audio");
  for (const meta of videoMetas) {
    if (meta.format.format_name !== videoMetas[0].format.format_name) {
      errors.push("输入视频容器不一致");
    }
    const videoStream = meta.streams.find((stream) => stream.codec_type === "video");
    const audioStream = meta.streams.find((stream) => stream.codec_type === "audio");

    if (videoStream?.codec_name !== videoStream0?.codec_name) {
      errors.push("输入视频编码器不一致");
    }
    if (audioStream?.codec_name !== audioStream0?.codec_name) {
      errors.push("输入视频音频编码器不一致");
    }
    if (videoStream?.width !== videoStream0?.width) {
      errors.push("输入视频分辨率宽不一致");
    }
    if (videoStream?.height !== videoStream0?.height) {
      errors.push("输入视频分辨率高不一致");
    }
    if (audioStream?.sample_rate !== audioStream0?.sample_rate) {
      errors.push("输入视频音频采样率不一致");
    }
    if (videoStream?.r_frame_rate !== videoStream0?.r_frame_rate) {
      warnings.push("输入视频帧率不一致");
    }
  }

  return {
    warnings,
    errors,
  };
};

export const buildConcatFileList = (inputFiles: string[]) => {
  // concat 列表中，单引号需要先结束引用，在引号外转义后再恢复引用。
  return inputFiles.map((file) => `file '${file.replaceAll("'", "'\\''")}'`).join("\n");
};

/** 只在启动时从快照生成清单，避免排队期间被改写。 */
function prepareMergeList(inputFiles: string[]) {
  const file = join(getTempPath(), `${uuid()}.txt`);
  let writing: Promise<void> | undefined;
  let created = false;
  let removed = false;
  let removing: Promise<void> | undefined;
  async function writeList() {
    // 独占创建失败时不能清理别人的文件。
    const handle = await open(file, "wx");
    created = true;
    try {
      await handle.writeFile(buildConcatFileList(inputFiles));
    } finally {
      await handle.close();
    }
  }

  return {
    file,
    async write() {
      writing = writeList();
      try {
        await writing;
      } catch {
        throw new Error("无法写入合并临时清单，请检查临时目录和访问权限");
      }
    },
    async remove() {
      if (removed) return;
      if (removing) return removing;
      // 取消可以先于 open、writeFile 或 close 返回。等句柄释放后再删除。
      removing = (async () => {
        await writing?.catch(() => undefined);
        if (!created) return;
        try {
          await fs.unlink(file);
          removed = true;
        } catch {
          log.warn("合并临时清单清理未完成，请检查文件和访问权限");
        }
      })();
      try {
        await removing;
      } finally {
        removing = undefined;
      }
    },
  };
}

/**
 * Replace a completed merge beside its requested destination.
 *
 * FFmpeg writes to a unique sibling first, so a failed process cannot truncate
 * an existing deliverable. Renaming the old destination out of the way keeps
 * the final rename usable on Windows, where rename-over-existing is not
 * consistently supported. A failed second rename restores the old file.
 * When `targetWasPresent` is false, the destination is never moved out of the way.
 */
export function replaceStagedMergeOutput(
  staged: string,
  output: string,
  targetWasPresent = true,
) {
  const target = output.replace(/^file:/, "");

  // When the destination was absent at launch, do not move anything out of the
  // way. A same-directory hard link is the fast create-without-replace path.
  // Some Windows volumes reject hard links, so COPYFILE_EXCL is the safe
  // fallback for those volumes. Both paths refuse a destination created after
  // the launch snapshot.
  if (!targetWasPresent) {
    const externalDestination = () => {
      const error = new Error(
        "合并成品替换失败，请检查输出文件占用和访问权限；目标在任务启动后被创建，external file preserved",
      );
      error.name = "MergeDestinationRaceError";
      return error;
    };
    try {
      try {
        linkSync(staged, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          throw externalDestination();
        }
        try {
          copyFileSync(staged, target, constants.COPYFILE_EXCL);
        } catch (copyError) {
          if (
            (copyError as NodeJS.ErrnoException).code === "EEXIST" ||
            (copyError as NodeJS.ErrnoException).code === "ENOENT"
          ) {
            throw externalDestination();
          }
          throw copyError;
        }
      }
      unlinkSync(staged);
    } catch (error) {
      if (error instanceof Error && error.name === "MergeDestinationRaceError") throw error;
      throw new Error("合并成品替换失败，请检查输出文件占用和访问权限");
    }
    return;
  }

  const backup = `${target}.${uuid()}.previous`;
  let movedExisting = false;

  try {
    renameSync(target, backup);
    movedExisting = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error("合并成品替换失败，请检查输出文件占用和访问权限");
    }
  }

  try {
    renameSync(staged, target);
  } catch {
    if (movedExisting) {
      try {
        renameSync(backup, target);
      } catch {
        // Keep the original backup if the destination is still unavailable.
      }
    }
    throw new Error("合并成品替换失败，请检查输出文件占用和访问权限");
  }

  if (movedExisting) {
    try {
      unlinkSync(backup);
    } catch {
      log.warn("合并旧成品清理未完成，请检查文件和访问权限");
    }
  }
}

function removeStagedMergeOutput(staged: string) {
  try {
    unlinkSync(staged);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      log.warn("合并临时成品清理未完成，请检查文件和访问权限");
    }
  }
}

export class VideoMergeOutputConflictError extends Error {
  constructor() {
    super("合并输出不能与输入视频指向同一文件，请选择其他输出文件");
  }
}

async function checkMergeOutput(inputFiles: string[], outputFile: string): Promise<MediaState | undefined> {
  // FFmpeg 也接受带 file: 前缀的本地路径。
  const outputPath = outputFile.replace(/^file:/, "");
  const inputPaths = inputFiles.map((file) => file.replace(/^file:/, ""));
  if (inputPaths.some((input) => path.relative(input, outputPath) === "")) {
    throw new VideoMergeOutputConflictError();
  }

  // stat 会跟随符号链接，通过设备号和文件编号也能识别不同路径的硬链接。
  const output = await stat(outputPath, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!output) return;

  for (const file of inputPaths) {
    const input = await stat(file, { bigint: true });
    if (input.dev === output.dev && input.ino === output.ino) {
      throw new VideoMergeOutputConflictError();
    }
  }
  return mediaStateFromStat(output);
}

/**
 * 视频合并的输出编码参数。默认保持原有无损流复制行为。
 * 重新编码使用 CPU H.264/AAC 基线，避免依赖特定 GPU 编码器。
 */
export const getVideoMergeEncodingOptions = (reencode = false): string[] =>
  reencode
    ? ["-c:v libx264", "-preset medium", "-crf 23", "-pix_fmt yuv420p", "-c:a aac", "-b:a 192k"]
    : ["-c copy"];

/**
 * 合并视频
 * @param inputFiles 输入文件
 * @param options 选项
 */
export const mergeVideos = async (
  inputFiles: string[],
  options: VideoMergeOptions = {
    removeOrigin: false,
    saveOriginPath: false,
    keepFirstVideoMeta: false,
  },
) => {
  if (!inputFiles || inputFiles.length < 2) {
    throw new Error("inputVideos length must be greater than 1");
  }

  // 自动命名和输出检查都会等待。清单、探测、任务历史与回收必须使用同一次选择。
  // concat 按清单所在目录解释相对路径，其他文件操作按工作目录解释。
  inputFiles = inputFiles.map((file) =>
    path.isAbsolute(file) || /^[a-z][a-z0-9+.-]*:/i.test(file) ? file : path.resolve(file),
  );
  options = { ...options };
  let outputFile: string | undefined = undefined;
  if (options.saveOriginPath) {
    const { dir, name } = path.parse(inputFiles[0]);
    const filePath = path.join(dir, `${name}-合并.mp4`);

    outputFile = await getUnusedFileName(filePath);
  } else {
    outputFile = options.output;
  }
  if (!outputFile) {
    throw new Error("output is required or saveOriginPath should be true");
  }
  const output = outputFile;
  let outputVersionBeforeRun: string | undefined;
  let outputWasPresentBeforeRun = false;
  const validateOutput = async (captureVersion = false) => {
    try {
      const outputState = await checkMergeOutput(inputFiles, output);
      if (captureVersion) {
        outputWasPresentBeforeRun = outputState !== undefined;
        outputVersionBeforeRun = outputState?.version;
      }
    } catch (error) {
      if (error instanceof VideoMergeOutputConflictError) throw error;
      throw new Error("无法确认合并输出与输入视频是否冲突，请检查文件和访问权限");
    }
  };
  await validateOutput();
  let cleanup = options.removeOrigin
    ? await prepareMediaCleanup(
        inputFiles.map((file) => ({ file, cleanup: "origin" })),
        output,
        "合并",
      )
    : undefined;
  await setFfmpegPath();

  const list = prepareMergeList(inputFiles);
  const outputPath = output.replace(/^file:/, "");
  const parsedOutput = path.parse(outputPath);
  const stagedOutput = join(
    path.dirname(outputPath),
    `.${parsedOutput.name}.${uuid()}.merge-tmp${parsedOutput.ext}`,
  );
  let cancelled = false;
  // concat 读取后续片段失败时仍可能正常退出并报告前段帧数。让 FFmpeg 以失败状态结束，
  // 由任务的错误回调清理清单，避免将残片标记为完成或触发原片回收。
  const command = ffmpeg(list.file).inputOptions(["-xerror", "-f", "concat", "-safe", "0"]);
  if (options.keepFirstVideoMeta) {
    command.input(inputFiles[0]).outputOptions("-map 0").outputOptions(`-map_metadata 1`);
  }
  command.outputOptions(getVideoMergeEncodingOptions(options.reencode)).output(stagedOutput);
  if (options.removeOrigin) command.outputOptions("-progress", "pipe:1");

  let duration = 1;
  let allHaveVideo = false;
  try {
    const videoMetas = await Promise.all(inputFiles.map((file) => readVideoMeta(file)));
    duration = sumBy(videoMetas, (meta) => Number(meta?.format?.duration ?? 0));
    if (cleanup) {
      allHaveVideo = videoMetas.every((meta) =>
        meta?.streams?.some((stream) => stream.codec_type === "video"),
      );
    }
  } catch {
    log.error("mergeVideos: video metadata read failed");
  }
  if (cleanup && !allHaveVideo) {
    log.warn("无法确认每个合并输入都包含视频流，已跳过原片回收，请检查输入文件");
    cleanup = undefined;
  }
  // 时长仅用来计算进度，优先保持任务进行
  if (!duration) {
    log.error("mergeVideos: video duration unavailable");
    duration = 1;
  }

  const task = new FFmpegTask(
    command,
    {
      output,
      name: `合并视频任务: ${path.dirname(inputFiles[0])}等文件`,
      inputFiles,
      requireVideoFrames: options.removeOrigin,
    },
    {
      beforeRun: async () => {
        await list.write();
        await validateOutput(true);
      },
      onCancel: () => {
        // Cancellation may arrive while the async completion callback is waiting
        // for the concat list to close. Do not replace an existing deliverable or
        // remove source files after that point.
        cancelled = true;
      },
      onProgress(progress) {
        const currentTime = timemarkToSeconds(progress.timemark);

        return { ...progress, percentage: Math.round((currentTime / duration) * 100) };
      },
      onEnd: async () => {
        await list.remove();
        // FFmpegTask 会把取消或提交异常交给 onError，临时成品只在那里清理。
        if (cancelled) return;
        if (outputWasPresentBeforeRun) {
          const currentOutput = await readMediaState(output).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return undefined;
            throw error;
          });
          // 等待文件属性期间也能取消，在同步替换前做最后一次确认。
          if (cancelled) return;
          // A previously independent destination may be removed while FFmpeg
          // is producing the sibling staging file. With no destination left,
          // there is no external content to overwrite, so the staged commit is
          // still safe. A replacement or in-place edit remains a conflict.
          if (currentOutput && currentOutput.version !== outputVersionBeforeRun) {
            throw new Error("合并成品在任务期间发生变化，已保留原成品和输入文件");
          }
        } else {
          // The requested destination was absent at launch. The exclusive commit
          // below detects a destination created by another process without a
          // second TOCTOU stat.
        }
        replaceStagedMergeOutput(stagedOutput, output, outputWasPresentBeforeRun);
        await cleanup?.(true);
      },
      onError: () => {
        removeStagedMergeOutput(stagedOutput);
        void list.remove();
        // Keep completion and cleanup failures visible without exposing paths
        // or process diagnostics. The input files remain untouched.
        log.warn("merge output or temporary list processing did not complete; source files kept");
      },
    },
  );

  taskQueue.addTask(task, false);
  return {
    status: "success",
    text: "添加到任务队列",
    taskId: task.taskId,
  };
};

export const promiseTask = async (task: AbstractTask) => {
  return new Promise((resolve, reject) => {
    task.on("task-end", () => {
      resolve(task.output);
    });
    task.on("task-error", ({ error }) => {
      reject(new Error(error));
    });
    task.on("task-cancel", () => {
      reject(new Error("任务取消"));
    });
  });
};

/**
 * 烧录字幕到视频
 */
export const burn = async (
  files: { videoFilePath: string; subtitleFilePath: string },
  output: string,
  options: {
    danmaOptions: DanmuConfig;
    ffmpegOptions: FfmpegOptions;
    hotProgressOptions: Omit<HotProgressOptions, "videoPath">;
    hasHotProgress: boolean;
    /** 跳过弹幕转换、渲染和高能进度条，仍读取 XML 时间戳 */
    ignoreDanmu?: boolean;
    override?: boolean;
    removeOrigin?: boolean;
    /** 支持绝对路径和相对路径 */
    savePath?: string;
    /** 1: 保存到原始文件夹，2：保存到特定文件夹 */
    saveType?: 1 | 2;
    limitTime?: [string, string];
  },
) => {
  if (options.ffmpegOptions.encoder === "copy") {
    throw new Error("视频编码不能为copy");
  }

  const { videoFilePath, subtitleFilePath } = files;
  const ignoreDanmu = options.ignoreDanmu;
  let assFilePath: string | undefined = ignoreDanmu ? undefined : subtitleFilePath;
  let sourceXmlPath: string | undefined;
  let hotProgressInput: string | undefined = undefined;
  let startTimestamp = 0;
  let timestampFont: string | undefined = undefined;

  const hasHotProgress = options.hasHotProgress || false;
  const override = options.override || false;
  const removeOrigin = options.removeOrigin || false;

  // 转换期间原片可能继续增长，XML 也可能已被用户改写。只为要回收的源文件取快照。
  const sourceVersions = removeOrigin
    ? await captureBurnSources(videoFilePath, assFilePath)
    : undefined;
  const videoMeta = await readVideoMeta(videoFilePath);
  const videoStream = videoMeta.streams.find((stream) => stream.codec_type === "video");
  const { width, height } = videoStream || {};
  const duration = videoMeta.format.duration;

  // 弹幕转换
  if (subtitleFilePath.endsWith(".xml")) {
    if (!ignoreDanmu) {
      if (await isEmptyDanmu(subtitleFilePath)) {
        throw new Error("弹幕文件为空，无需压制");
      }
      const name = uuid();
      const danmaOptions = options.danmaOptions;
      // 开启跟随视频分辨率
      if (danmaOptions.resolutionResponsive && width && height) {
        danmaOptions.resolution[0] = width;
        danmaOptions.resolution[1] = height;
      }
      const task = await convertXml2Ass(
        {
          input: subtitleFilePath,
          output: name,
        },
        options.danmaOptions,
        {
          saveRadio: 2,
          savePath: getTempPath(),
          // 时间戳和高能进度条仍需读取 XML，等视频压制成功后再清理。
          removeOrigin: false,
        },
      );
      log.debug("convertXml2Ass task start", task.taskId);
      await promiseTask(task);
      log.debug("convertXml2Ass task end", task.taskId);
      assFilePath = task.output!;
      sourceXmlPath = subtitleFilePath;
    }
    if (options.ffmpegOptions.addTimestamp) {
      startTimestamp = await readXmlTimestamp(subtitleFilePath);
      log.debug("readXmlTimestamp end");
    }
    if (options.ffmpegOptions.timestampFollowDanmu) {
      timestampFont = options.danmaOptions.fontname;
    }
  }
  // 高能进度条转换
  if (hasHotProgress && !ignoreDanmu) {
    const hotProgressOptions = options.hotProgressOptions;
    const task = await genHotProgress(subtitleFilePath, {
      ...hotProgressOptions,
      width,
      duration,
    });
    await promiseTask(task);
    hotProgressInput = task.output;
  }

  // 烧录
  let outputFile = output;
  if (!path.isAbsolute(output)) {
    let savePath = await parseSavePath(videoFilePath, {
      saveType: options.saveType,
      savePath: options.savePath,
    });
    outputFile = path.join(savePath, output);
  }
  log.debug("burn preparing output");
  const task = await mergeAssMp4(
    {
      videoFilePath,
      assFilePath,
      sourceXmlPath,
      sourceVersions,
      outputPath: outputFile,
      hotProgressFilePath: hotProgressInput,
    },
    {
      removeOrigin: removeOrigin,
      override: override,
      startTimestamp,
      timestampFont,
      limitTime: options.limitTime,
    },
    options.ffmpegOptions,
  );

  return task;
};

/**
 * 提取视频
 */
export const addExtractAudioTask = async (
  videoFilePath: string,
  outputFilePath: string,
  options: {
    override?: boolean;
    /** 支持绝对路径和相对路径 */
    savePath?: string;
    /** 1: 保存到原始文件夹，2：保存到特定文件夹 */
    saveType: 1 | 2;
    limitTime?: [string, string];
    autoRun?: boolean;
    addQueue?: boolean;
    // 单位：秒
    startTime?: number;
    // 单位：秒
    endTime?: number;
    format?: "pcm_s16le" | "libmp3lame";
    audioBitrate?: number | string;
    sampleRate?: number;
    /** 音频滤镜 */
    audioFilter?: string;
  },
) => {
  const opts = Object.assign(
    {
      override: false,
      removeOrigin: false,
      saveType: 1,
      savePath: "",
      format: "pcm_s16le",
    },
    options,
  );
  let savePath = await parseSavePath(videoFilePath, opts);
  const output = path.join(savePath, outputFilePath);
  const command = ffmpeg(videoFilePath)
    .outputOptions("-vn")
    .outputOptions(`-acodec ${opts.format}`)
    .outputOptions("-ac 1")
    .output(output);
  if (opts.audioBitrate) {
    command.outputOptions(`-ab ${opts.audioBitrate}`);
  }
  if (opts.sampleRate) {
    command.outputOptions(`-ar ${opts.sampleRate}`);
  }
  if (opts.startTime) {
    command.inputOptions(`-ss ${opts.startTime}`);
  }
  if (opts.endTime) {
    command.inputOptions(`-to ${opts.endTime}`);
  }
  if (opts.audioFilter) {
    command.audioFilters(opts.audioFilter);
  }

  const task = new FFmpegTask(
    command,
    {
      output,
      name: `提取音频任务: ${path.basename(videoFilePath)}`,
      inputFiles: [videoFilePath],
    },
    {},
  );
  if (opts.addQueue ?? true) {
    taskQueue.addTask(task, opts.autoRun ?? false);
  } else {
    task.exec();
  }
  return task;
};
