import { execFile } from "node:child_process";

import log from "../utils/log.js";

import type { FfmpegOptions } from "@biliLive-tools/types";

type Encoder = FfmpegOptions["encoder"];
const softwareEncoders = new Map<Encoder, Encoder>([
  ["h264_nvenc", "libx264"],
  ["hevc_nvenc", "libx265"],
  ["av1_nvenc", "libsvtav1"],
]);

// 只读当前 FFmpeg 构建的清单，不打开素材或初始化设备。探测失败不能推断能力缺失。
async function readBuildList(
  ffmpegPath: string,
  flag: "-encoders" | "-hwaccels",
): Promise<string | undefined> {
  try {
    return await new Promise<string | undefined>((resolve) => {
      execFile(
        ffmpegPath,
        ["-nostdin", "-hide_banner", flag],
        { encoding: "utf8", windowsHide: true, timeout: 3000, maxBuffer: 256 * 1024 },
        (error, stdout) => resolve(error ? undefined : stdout),
      );
    });
  } catch {
    return undefined;
  }
}

function parseVideoEncoders(list: string): Set<string> | undefined {
  const lines = list.trim().split(/\r?\n/);
  const separator = lines.findIndex((line) => line.trim() === "------");
  if (lines[0].trim() !== "Encoders:" || separator < 1) return undefined;

  // 跳过标志图例，严格匹配名称列。无法识别的行可能正是所选编码器。
  const encoders = new Set<string>();
  for (let i = separator + 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const row = /^([VAS])[A-Z.]{5}\s+(\S+)/.exec(line);
    if (!row) return undefined;
    if (row[1] === "V") encoders.add(row[2]);
  }
  return encoders;
}

/** 在生成串行或分片命令前解析一次。构建支持不代表设备和驱动实际可用。 */
export async function resolveVideoAcceleration(
  options: FfmpegOptions,
  getFFmpegPath: () => string,
): Promise<FfmpegOptions> {
  const software = softwareEncoders.get(options.encoder);
  // 自定义命令可能指定显存帧、滤镜或设备，不能安全地自动改写。
  if (!software || options.extraOptions?.trim() || options.vf?.trim()) return options;

  const ffmpegPath = getFFmpegPath();
  const list = await readBuildList(ffmpegPath, "-encoders");
  const encoders = list && parseVideoEncoders(list);
  if (!encoders) return options;

  if (!encoders.has(options.encoder)) {
    if (!encoders.has(software)) return options;
    log.warn(`当前 FFmpeg 未列出 ${options.encoder}，本次使用 CPU 编码器 ${software}`);
    return {
      ...options,
      encoder: software,
      decode: false,
      hardwareScaleFilter: false,
      preset: undefined,
      bitrateControl:
        options.bitrateControl === "CQ" || options.bitrateControl === "ICQ"
          ? "CRF"
          : options.bitrateControl,
    };
  }

  if (!options.decode && !(options.resetResolution && options.hardwareScaleFilter)) return options;
  const methods = await readBuildList(ffmpegPath, "-hwaccels");
  if (!methods) return options;
  const [header, ...names] = methods.trim().split(/\r?\n/).map((line) => line.trim());
  if (
    header !== "Hardware acceleration methods:" ||
    names.some((name) => !/^[\w-]+$/.test(name)) ||
    names.includes("cuda")
  ) {
    return options;
  }

  log.warn("当前 FFmpeg 未列出 CUDA，本次关闭硬件解码和硬件缩放，保留所选编码器");
  return { ...options, decode: false, hardwareScaleFilter: false };
}
