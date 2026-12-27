/**
 * Bilibili 平台解析器
 */
import path from "node:path";
import { PlatformParser } from "../types.js";
import type { RequestOptions, LiveInfo, SourceInfo } from "../types.js";
import { ParseError } from "../errors.js";
import { HttpClient } from "../http.js";
import type { CodecInfo, ProtocolInfo, StreamProfile } from "./types.js";
import {
  getRoomInit,
  getRoomBaseInfo,
  getRoomInfo,
  getMasterInfo,
  getRoomPlayInfo,
} from "./api.js";

function hasName(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isRoomBaseInfo(value: unknown): value is {
  title: string;
  uname: string;
  live_time: string;
  cover?: unknown;
  keyframe?: unknown;
} {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const data = value as Record<string, unknown>;
  return (
    typeof data.title === "string" &&
    typeof data.uname === "string" &&
    typeof data.live_time === "string" &&
    !Number.isNaN(new Date(data.live_time).getTime())
  );
}

function isRoomInfo(value: unknown): value is { title: string; user_cover?: unknown } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const data = value as Record<string, unknown>;
  return typeof data.title === "string";
}

function isMasterInfo(value: unknown): value is { info: { uname: string; face?: unknown } } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const info = (value as Record<string, unknown>).info;
  if (info === null || typeof info !== "object" || Array.isArray(info)) return false;
  const data = info as Record<string, unknown>;
  return typeof data.uname === "string";
}

function indexQualities(descriptions: StreamProfile[]) {
  const qualities = new Map<number, string>();
  for (const item of descriptions) {
    if (Number.isFinite(item?.qn) && hasName(item.desc) && !qualities.has(item.qn)) {
      qualities.set(item.qn, item.desc);
    }
  }
  return qualities;
}

// 局部字段异常只影响所在分支，按原顺序继续处理其他协议、格式和编码。
function* getCodecs(streams: ProtocolInfo[]) {
  for (const stream of streams) {
    if (!hasName(stream?.protocol_name) || !Array.isArray(stream.format)) continue;
    for (const format of stream.format) {
      if (!hasName(format?.format_name) || !Array.isArray(format.codec)) continue;
      for (const codec of format.codec) {
        if (!hasName(codec?.codec_name) || !Array.isArray(codec.accept_qn)) continue;
        if (!Array.isArray(codec.url_info) || !codec.url_info.length) continue;
        yield { protocol: stream.protocol_name, format: format.format_name, codec };
      }
    }
  }
}

function getStreamUrl(baseUrl: string, info: CodecInfo["url_info"][number]): string | undefined {
  if (typeof baseUrl !== "string" || !baseUrl.startsWith("/")) return;
  if (typeof info?.host !== "string" || typeof info.extra !== "string") return;
  const { host, extra } = info;
  // 校验各段的边界，防止缺失的主机或路径在拼接后被当成合法地址。
  if (!/^https?:\/\/[^/?#@]+(?:\/[^?#]*)?$/i.test(host)) return;
  if (extra && !extra.startsWith("?") && !(extra.startsWith("&") && baseUrl.includes("?"))) {
    return;
  }

  const url = host + baseUrl + extra;
  if (/[\\#\s\p{Control}]/u.test(url) || !URL.canParse(url)) return;
  return url;
}

export class BilibiliParser extends PlatformParser<number> {
  readonly platform = "bilibili";
  readonly siteURL = "https://live.bilibili.com/";

  constructor(options?: RequestOptions) {
    super(options);
    this.httpClient = new HttpClient(options);
  }

  matchURL(url: string): boolean {
    try {
      const parsed = new URL(url);
      return (
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        parsed.hostname.toLowerCase() === "live.bilibili.com"
      );
    } catch {
      return false;
    }
  }

  async extractRoomId(url: string) {
    if (!this.matchURL(url)) {
      throw new ParseError(`无法从 URL 提取房间 ID: ${url}`, this.platform);
    }
    const id = path.basename(new URL(url).pathname);
    const data = await getRoomInit(this.httpClient, id);

    return String(data.room_id);
  }

  async getRoomInfo(roomId: string, opts?: RequestOptions): Promise<LiveInfo> {
    const roomIdNum = Number(roomId);

    try {
      // 获取房间初始信息
      const roomInit = await getRoomInit(this.httpClient, roomIdNum);

      // 获取房间详情和主播信息
      const roomInfo = await getRoomInfo(this.httpClient, roomInit.room_id);

      if (roomInfo) {
        if (!isRoomInfo(roomInfo)) {
          throw new ParseError("房间详情信息缺失", this.platform);
        }
        const master = await getMasterInfo(this.httpClient, roomInit.uid);
        if (!isMasterInfo(master)) {
          throw new ParseError("房间详情信息缺失", this.platform);
        }
        const liveStartTime = new Date(roomInit.live_time * 1000);
        return {
          platform: this.platform,
          roomId,
          living: roomInit.live_status === 1 && !roomInit.encrypted,
          title: roomInfo.title,
          owner: master.info.uname,
          avatar: typeof master.info.face === "string" ? master.info.face : "",
          cover: typeof roomInfo.user_cover === "string" ? roomInfo.user_cover : "",
          liveStartTime,
          area: "",
          // 平台特定字段
          // uid: roomInit.uid,
          // shortId: roomInit.short_id,
          // online: roomInfo.online,
        };
      } else {
        // 如果获取不到状态信息，尝试使用 getRoomBaseInfo
        const baseInfo = await getRoomBaseInfo(this.httpClient, roomIdNum);
        const roomData = baseInfo?.[roomIdNum];
        if (!isRoomBaseInfo(roomData)) {
          throw new ParseError("房间基础信息缺失", this.platform);
        }

        const liveStartTime = new Date(roomData.live_time);
        return {
          platform: this.platform,
          roomId,
          living: roomInit.live_status === 1 && !roomInit.encrypted,
          title: roomData.title,
          owner: roomData.uname,
          avatar: "",
          cover:
            typeof roomData.cover === "string" && roomData.cover
              ? roomData.cover
              : typeof roomData.keyframe === "string"
                ? roomData.keyframe
                : "",
          liveStartTime,
          area: "",
          // 平台特定字段
          // uid: roomInit.uid,
          // shortId: roomInit.short_id,
          // areaName: roomData.area_name,
          // areaId: roomData.area_id,
        };
      }
    } catch (error) {
      if (error instanceof ParseError) throw error;
      throw new ParseError(`获取直播间信息失败: ${(error as Error).message}`, this.platform);
    }
  }

  async getStreams(roomId: string, opts?: RequestOptions): Promise<SourceInfo<number>[]> {
    const mergedOpts = this.mergeOptions(opts);
    const roomIdNum = Number(roomId);

    try {
      // 请求最高画质以获取所有可用选项
      const res = await getRoomPlayInfo(this.httpClient, roomIdNum, {
        qn: 30000,
        cookie: mergedOpts.cookie,
        onlyAudio: mergedOpts.onlyAudio,
      });

      const playurl = res?.playurl_info?.playurl;
      if (
        !Array.isArray(playurl?.stream) ||
        (playurl.stream.length > 0 && !Array.isArray(playurl.g_qn_desc))
      ) {
        throw new ParseError("播放信息缺失或格式错误", this.platform);
      }
      if (!playurl.stream.length) return [];

      const qualityNames = indexQualities(playurl.g_qn_desc);
      const sources: (SourceInfo<number> | undefined)[] = [];

      for (const { protocol, format, codec } of getCodecs(playurl.stream)) {
        const qualities = codec.accept_qn.flatMap((quality) => {
          const qualityDesc = qualityNames.get(quality);
          return qualityDesc ? [{ quality, qualityDesc }] : [];
        });
        if (!qualities.length) continue;

        for (const [idx, urlInfo] of codec.url_info.entries()) {
          const url = getStreamUrl(codec.base_url, urlInfo);
          if (!url) continue;

          // 各编码按原始 CDN 下标对齐，避免备线被重命名或先于主线返回。
          sources[idx] ??= { name: idx === 0 ? "主线" : `备线${idx}`, streams: [] };
          for (const { quality, qualityDesc } of qualities) {
            sources[idx].streams.push({
              url,
              quality,
              qualityDesc,
              format,
              protocol,
              codec: codec.codec_name,
              currentQn: codec.current_qn,
            });
          }
        }
      }

      return sources.filter((source) => source !== undefined);
    } catch (error) {
      if (error instanceof ParseError) throw error;
      throw new ParseError(`获取流地址失败: ${(error as Error).message}`, this.platform);
    }
  }
}

export default BilibiliParser;
