import { getRoomInfo, selectRandomAPI } from "./douyin_api.js";
import { globalLoadBalancer } from "./loadBalancer/loadBalancer.js";

import type { Recorder } from "@bililive-tools/manager";
import type { SourceProfile, StreamInfo } from "./douyin_api.js";
import type { APIType, RealAPIType } from "./types.js";

export async function getInfo(
  channelId: string,
  opts?: {
    auth?: string;
    api?: APIType;
    uid?: string | number;
  },
): Promise<{
  living: boolean;
  // 是否为直播电台
  isLiveRadio: boolean;
  owner: string;
  title: string;
  roomId: string;
  avatar: string;
  cover: string;
  liveId: string;
  uid: string;
  api: RealAPIType;
  liveStartTime: Date;
  recordStartTime: Date;
  area: string;
}> {
  let info;

  // 如果使用 balance 模式，使用负载均衡器
  if (opts?.api === "balance") {
    info = await globalLoadBalancer.callWithLoadBalance(channelId, {
      auth: opts.auth,
      uid: opts.uid,
    });
  } else {
    info = await getRoomInfo(channelId, opts ?? {});
  }
  const startTime = new Date();
  return {
    living: info.living,
    isLiveRadio: info.isLiveRadio,
    owner: info.owner,
    title: info.title,
    roomId: info.roomId,
    avatar: info.avatar,
    cover: info.cover,
    liveId: info.liveId,
    uid: info.uid,
    api: info.api,
    liveStartTime: startTime,
    recordStartTime: startTime,
    area: info.area ?? "",
  };
}

const defaultSourceName = "自动";

function normalizeSourceName(value: unknown): string {
  return typeof value === "string" && value.trim() !== "" ? value : defaultSourceName;
}

function getPlayableStream(
  source: SourceProfile,
  stream: StreamInfo,
  formats: Array<"flv" | "hls">,
) {
  for (const format of formats) {
    const value = stream[format];
    if (typeof value !== "string") continue;
    const url = value.trim();
    if (!/^https?:\/\//i.test(url)) continue;

    try {
      const parsed = new URL(url);
      return {
        name: stream.name || "未知",
        source: source.name,
        url,
        onlyAudio: parsed.searchParams.get("only_audio") === "1",
      };
    } catch {
      // URL 解析异常可能包含完整地址，直接尝试下一个格式。
      continue;
    }
  }
}

export async function getStream(
  opts: Pick<Recorder, "channelId" | "quality" | "streamPriorities" | "sourcePriorities"> & {
    rejectCache?: boolean;
    strictQuality?: boolean;
    auth?: string;
    formatPriorities?: Array<"flv" | "hls">;
    doubleScreen?: boolean;
    api?: APIType;
    uid?: string | number;
    // 是否为电台直播
    isLiveRadio?: boolean;
    /** 优先尝试用户格式优先级中的备用格式 */
    preferAlternativeStream?: boolean;
  },
) {
  let api = opts.api ?? "web";
  if (api === "userHTML" || api === "webHTML") {
    // userHTML 接口只能用于状态检测
    api = "web";
  } else if (api === "random") {
    api = selectRandomAPI(["userHTML", "webHTML"]);
  }
  if (opts.isLiveRadio) {
    // 直播电台可能需要特殊处理，优先使用 mobile 接口，某些直播间userHTML不会有数据,mobile可能更加合适
    api = "mobile";
    // 如果用户指定了userHTML接口，那么优先使用userHTML接口获取流信息
    if (opts.api === "userHTML") {
      api = "userHTML";
    }
  }
  const info = await getRoomInfo(opts.channelId, {
    doubleScreen: opts.doubleScreen ?? true,
    auth: opts.auth,
    api: api,
    uid: opts.uid,
  });
  if (!info.living) {
    throw new Error("It must be called getStream when living");
  }

  const sources: SourceProfile[] = [];
  for (const source of Array.isArray(info.sources) ? info.sources : []) {
    if (!Array.isArray(source?.streams)) continue;
    const name = normalizeSourceName(source.name);
    sources.push(name === source.name ? source : { ...source, name });
  }
  const formatPriorities = getFormatPriorities(
    opts.formatPriorities || ["flv", "hls"],
    opts.preferAlternativeStream,
  );

  // 保留首个可用的降级候选，优先在所有线路中查找指定画质。
  let fallback: ReturnType<typeof getPlayableStream>;
  let hasRequestedQuality = false;
  for (const source of sources) {
    for (const stream of source.streams) {
      if (!stream?.quality) continue;
      const matches = stream.quality === opts.quality;
      if (matches) hasRequestedQuality = true;
      if (!matches && (opts.strictQuality || fallback)) continue;

      const currentStream = getPlayableStream(source, stream, formatPriorities);
      if (!currentStream) continue;
      if (matches) return { ...info, sources, currentStream };
      fallback = currentStream;
    }
  }

  if (opts.strictQuality && !hasRequestedQuality) {
    throw new Error("Can not get expect quality because of strictQuality");
  }
  if (!fallback) {
    throw new Error("未找到对应的流");
  }
  return { ...info, sources, currentStream: fallback };
}

export function getFormatPriorities(
  formatPriorities: Array<"flv" | "hls">,
  preferAlternativeStream = false,
): Array<"flv" | "hls"> {
  if (!preferAlternativeStream || formatPriorities.length < 2) {
    return [...formatPriorities];
  }

  return [formatPriorities[1], formatPriorities[0]];
}
