import { PlatformParser } from "../types.js";
import type { LiveInfo, ParseResult, RequestOptions, SourceInfo, StreamInfo } from "../types.js";
import { ParseError } from "../errors.js";
import { fetchTikTokData, getTikTokLiveRoom } from "./api.js";
import type {
  TikTokLiveRoom,
  TikTokParserOptions,
  TikTokResponse,
  TikTokSdkParams,
  TikTokStreamData,
  TikTokStreamFormat,
} from "./types.js";

type ResolvedTikTokOptions = RequestOptions &
  TikTokParserOptions & {
    api: NonNullable<TikTokParserOptions["api"]>;
    format: TikTokStreamFormat[];
    raw: boolean;
  };

interface ParsedQuality {
  bitrate: number;
  codec: string;
  definition: string;
  key: string;
  main: {
    flv?: string;
    hls?: string;
  };
  raw: TikTokSdkParams;
  resolution: string;
}

function parseStartTime(value?: number | string): Date | undefined {
  if (value === undefined || value === "") return undefined;

  const timestamp = Number(value);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return undefined;
  const date = new Date(timestamp < 1_000_000_000_000 ? timestamp * 1000 : timestamp);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function hasLiveStreamData(room?: TikTokLiveRoom): boolean {
  // 普通流沿用原有判断。仅有 HEVC 时忽略空占位，画质和地址仍在取流时解析。
  if (room?.streamData) return true;
  const data = room?.hevcStreamData?.pull_data?.stream_data;
  return typeof data === "string" && data.trim() !== "";
}

function appendCodec(url: string, codec: string): string {
  if (!codec || /[?&]codec=/.test(url)) return url;
  return `${url}${url.includes("?") ? "&" : "?"}codec=${encodeURIComponent(codec)}`;
}

function parseStreamUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value === "" || value.trim() !== value) return;
  if (/[\\\s\p{Control}]/u.test(value)) return;
  if (!/^https?:\/\/[^/?#@]+(?:[/?#]|$)/i.test(value)) return;

  try {
    const parsed = new URL(value);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
      return;
    }
    return value;
  } catch {
    return;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseObject(value: unknown) {
  if (typeof value !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

// 空数组表示没有画质，undefined 表示本组数据损坏，仍可尝试另一组编码。
function parseQualities(streamData: TikTokStreamData): ParsedQuality[] | undefined {
  const rawStreamData = streamData.pull_data?.stream_data;
  if (!rawStreamData) return [];
  const pullData = parseObject(rawStreamData);
  if (!pullData || (pullData.data != null && !isObject(pullData.data))) return undefined;

  const qualities: ParsedQuality[] = [];
  for (const [key, stream] of Object.entries(pullData.data ?? {})) {
    if (!isObject(stream) || !isObject(stream.main)) continue;
    const main = stream.main;
    const flv = parseStreamUrl(main.flv);
    const hls = parseStreamUrl(main.hls);
    if (!flv && !hls) continue;
    const sdkParams = parseObject(main.sdk_params);
    if (!sdkParams) continue;

    const { vbitrate, resolution, VCodec, definition } = sdkParams;
    const bitrate = typeof vbitrate === "string" ? Number(vbitrate) : vbitrate;
    qualities.push({
      bitrate: typeof bitrate === "number" && Number.isFinite(bitrate) ? bitrate : 0,
      // 孤立代理码元会使 encodeURIComponent 抛错，按缺失编码处理。
      codec: typeof VCodec === "string" && !/\p{Surrogate}/u.test(VCodec) ? VCodec : "",
      definition: typeof definition === "string" ? definition : key,
      key,
      main: { flv, hls },
      raw: sdkParams,
      resolution: typeof resolution === "string" ? resolution : "",
    });
  }

  return qualities.sort((a, b) => {
    if (a.bitrate !== b.bitrate) return b.bitrate - a.bitrate;
    const [aWidth = 0, aHeight = 0] = a.resolution.split("x").map(Number);
    const [bWidth = 0, bHeight = 0] = b.resolution.split("x").map(Number);
    return bWidth - aWidth || bHeight - aHeight;
  });
}

export class TikTokParser extends PlatformParser<string> {
  readonly platform = "tiktok";
  readonly siteURL = "https://www.tiktok.com/";

  matchURL(url: string): boolean {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
      const hostname = parsed.hostname.toLowerCase();
      return hostname === "tiktok.com" || hostname.endsWith(".tiktok.com");
    } catch {
      return false;
    }
  }

  async extractRoomId(urlOrRoomId: string): Promise<string> {
    const input = urlOrRoomId.trim();
    if (this.matchURL(input)) {
      const match = new URL(input).pathname.match(/^\/\@([^/]+)\/live(?:\/|$)/i);
      if (match) {
        return decodeURIComponent(match[1]);
      }
      throw new ParseError(`无法从 URL 提取 TikTok 用户 ID: ${urlOrRoomId}`, this.platform);
    }

    if (!input.includes("://") && /^@?[\w.-]+$/.test(input)) {
      return input.replace(/^@/, "");
    }

    throw new ParseError(`无法从 URL 提取 TikTok 用户 ID: ${urlOrRoomId}`, this.platform);
  }

  private resolveOptions(opts?: RequestOptions & TikTokParserOptions): ResolvedTikTokOptions {
    const merged = this.mergeOptions(opts);
    return {
      ...merged,
      api: merged.api ?? "random",
      format: merged.format ?? ["flv", "hls"],
      raw: merged.raw ?? false,
    };
  }

  private async fetch(roomId: string, opts?: RequestOptions & TikTokParserOptions) {
    const options = this.resolveOptions(opts);
    const data = await fetchTikTokData(this.httpClient, roomId, options);
    if (!getTikTokLiveRoom(data)) {
      throw new Error(data?.message || "解析失败");
    }
    return {
      data,
      options,
    };
  }

  private toLiveInfo(roomId: string, data: TikTokResponse, raw: boolean): LiveInfo {
    const liveRoomInfo = getTikTokLiveRoom(data);
    const user = liveRoomInfo?.user;
    const room = liveRoomInfo?.liveRoom;
    return {
      platform: this.platform,
      roomId,
      living: Number(user?.status ?? 4) === 2 && hasLiveStreamData(room),
      title: room?.title ?? "",
      owner: user?.nickname ?? user?.uniqueId ?? "",
      avatar: user?.avatarMedium ?? "",
      cover: room?.coverUrl ?? "",
      liveStartTime: parseStartTime(room?.startTime),
      area: "",
      raw: raw ? data : undefined,
    };
  }

  private toSources(data: TikTokResponse, options: ResolvedTikTokOptions): SourceInfo<string>[] {
    const liveRoomInfo = getTikTokLiveRoom(data);
    if (Number(liveRoomInfo?.user?.status ?? 4) !== 2) {
      return [];
    }

    const room = liveRoomInfo?.liveRoom;
    const streamDataList = [room?.streamData, room?.hevcStreamData].filter(
      (streamData): streamData is TikTokStreamData => Boolean(streamData),
    );
    // Online state and stream fields can be updated separately. Missing both
    // stream groups is an empty result, while supplied malformed data
    // still follows the existing parse-error boundary.
    if (streamDataList.length === 0) return [];

    const streams: StreamInfo<string>[] = [];
    let hasInvalidData = false;
    for (const streamData of streamDataList) {
      const qualities = parseQualities(streamData);
      if (!qualities) {
        hasInvalidData = true;
        continue;
      }
      for (const quality of qualities) {
        for (const format of options.format) {
          const url = quality.main[format];
          if (!url) continue;
          streams.push({
            url: appendCodec(url, quality.codec),
            quality: quality.key,
            qualityDesc: quality.definition,
            format,
            bitrate: quality.bitrate,
            codec: quality.codec,
            resolution: quality.resolution,
            raw: options.raw ? quality.raw : undefined,
          });
        }
      }
    }

    if (!streams.length && hasInvalidData) {
      throw new ParseError("解析 TikTok 流数据失败", this.platform);
    }
    return streams.length > 0 ? [{ name: "自动", streams }] : [];
  }

  async getRoomInfo(
    roomId: string,
    opts?: RequestOptions & TikTokParserOptions,
  ): Promise<LiveInfo> {
    try {
      const { data, options } = await this.fetch(roomId, opts);
      return this.toLiveInfo(roomId, data, options.raw);
    } catch (error) {
      if (error instanceof ParseError) throw error;
      throw new ParseError(`获取直播间信息失败: ${(error as Error).message}`, this.platform);
    }
  }

  async getStreams(
    roomId: string,
    opts?: RequestOptions & TikTokParserOptions,
  ): Promise<SourceInfo<string>[]> {
    try {
      const { data, options } = await this.fetch(roomId, opts);
      return this.toSources(data, options);
    } catch (error) {
      if (error instanceof ParseError) throw error;
      throw new ParseError(`获取流地址失败: ${(error as Error).message}`, this.platform);
    }
  }

  override async parse(
    urlOrRoomId: string,
    opts?: RequestOptions & TikTokParserOptions,
  ): Promise<ParseResult<string>> {
    const roomId = await this.extractRoomId(urlOrRoomId);
    const { data, options } = await this.fetch(roomId, opts);
    return {
      liveInfo: this.toLiveInfo(roomId, data, options.raw),
      sources: this.toSources(data, options),
    };
  }
}

export default TikTokParser;
