import { PlatformParser } from "../types.js";
import type { RequestOptions, LiveInfo, SourceInfo, StreamInfo } from "../types.js";
import { ParseError } from "../errors.js";
import { HttpClient } from "../http.js";
import { getXhsStreamUrl, userSearch, getUserInfo, getCurrentRoomInfo } from "./api.js";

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

export default class XhsParser extends PlatformParser<string> {
  readonly platform = "xhs";
  readonly siteURL = "https://www.xiaohongshu.com/";
  static readonly matchPattern = /(?:^|\.)xiaohongshu\.com$|(?:^|\.)xhslink\.com$/;

  constructor(options?: RequestOptions) {
    super(options);
    this.httpClient = new HttpClient(options);
  }

  matchURL(url: string): boolean {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
      return XhsParser.matchPattern.test(parsed.hostname.toLowerCase());
    } catch {
      return false;
    }
  }

  async extractUrl(url: string): Promise<{ roomId: string | null; userId: string | null }> {
    // 小红书使用完整 URL 作为房间 ID
    url = url.trim();
    if (!this.matchURL(url)) {
      throw new ParseError(`无法从 URL 提取房间 ID: ${url}`, this.platform);
    }

    // 如果是短链接，需要先解析
    if (url.includes("xhslink.com")) {
      try {
        // request 会返回重定向后的内容
        const response = await this.httpClient.request(url, {});
        const href = response.headers.location;

        if (!href) {
          throw new ParseError(`无法获取重定向 URL`, this.platform);
        }
        if (Array.isArray(href)) {
          throw new ParseError(`重定向 URL 格式不正确`, this.platform);
        }
        if (!this.matchURL(href)) {
          throw new ParseError(`重定向 URL 主机不受支持`, this.platform);
        }
        const urlObj = new URL(href);
        const roomId = urlObj.pathname.split("/").pop() || null;
        const userId = urlObj.searchParams.get("host_id") || null;
        return { roomId, userId };
        // 从 HTML 中提取真实 URL
      } catch (error) {
        throw new ParseError(`无法解析短链接: ${(error as Error).message}`, this.platform);
      }
    }

    // 验证是否是有效的小红书 URL
    if (/xiaohongshu\.com/.test(url)) {
      const urlObj = new URL(url);
      const roomId = urlObj.pathname.split("/").pop() || null;
      const userId = urlObj.searchParams.get("host_id") || null;
      return { roomId, userId };
    }

    throw new ParseError(`无法从 URL 提取房间 ID: ${url}`, this.platform);
  }
  async extractRoomId(url: string) {
    const { roomId } = await this.extractUrl(url);
    if (!roomId) {
      throw new ParseError(`无法从 URL 提取房间 ID: ${url}`, this.platform);
    }
    return roomId;
  }
  async extractUserId(url: string) {
    const { userId } = await this.extractUrl(url);
    return userId;
  }
  async check(redId: string, cookie: string) {
    return userSearch(this.httpClient, redId, cookie);
  }

  async getUserInfo(uid: string) {
    return getUserInfo(this.httpClient, uid);
  }

  async getRoomInfo(
    roomId: string,
    opts?: { cookie?: string; source?: string; raw?: boolean },
  ): Promise<LiveInfo> {
    try {
      const response = await getCurrentRoomInfo(this.httpClient, roomId, {
        cookie: opts?.cookie ?? this.options?.cookie,
        source: opts?.source ?? this.options?.source,
      });
      if (!response.success || !response.data?.room_info) {
        throw new ParseError(response.msg || "直播间信息为空", this.platform);
      }

      const { room_info: roomInfo, host_info: hostInfo } = response.data;
      return {
        platform: this.platform,
        roomId: roomInfo.room_id || roomId,
        living:
          roomInfo.status === 2 && !!roomInfo.room_title && !roomInfo.room_title.includes("回放"),
        title: roomInfo.room_title || "",
        owner: hostInfo?.nick_name || "",
        avatar: hostInfo?.avatar || "",
        cover: roomInfo.room_cover || "",
        area: "",
        liveStartTime: undefined,
      };
    } catch (error) {
      if (error instanceof ParseError) throw error;
      throw new ParseError(`获取直播间信息失败: ${(error as Error).message}`, this.platform);
    }
  }

  async getStreams(
    roomId: string,
    opts: { cookie?: string; source?: string; raw?: boolean; format?: Array<"flv" | "hls"> } = {},
  ): Promise<SourceInfo<string>[]> {
    const mergedOpts = {
      raw: false,
      format: ["flv", "hls"] as Array<"flv" | "hls">,
      ...opts,
    };

    try {
      const streamInfo = await getXhsStreamUrl(this.httpClient, roomId, {
        cookie: opts.cookie ?? this.options?.cookie,
        source: opts.source ?? this.options?.source,
      });

      if (streamInfo.is_live !== true) {
        return [];
      }

      const sources: SourceInfo<string>[] = [];

      // 构建流信息
      const streams: StreamInfo<string>[] = [];

      const flvUrl = parseStreamUrl(streamInfo.flv_url);
      const hlsUrl = parseStreamUrl(streamInfo.m3u8_url);

      if (mergedOpts.format.includes("flv") && flvUrl) {
        streams.push({
          url: flvUrl,
          quality: "原画",
          qualityDesc: "原画",
          format: "flv",
        });
      }

      if (mergedOpts.format.includes("hls") && hlsUrl) {
        streams.push({
          url: hlsUrl,
          quality: "原画",
          qualityDesc: "原画",
          format: "hls",
        });
      }

      // 如果有流，添加到 sources
      if (streams.length > 0) {
        sources.push({
          name: "默认线路",
          streams,
        });
      }

      return sources;
    } catch (error) {
      if (error instanceof ParseError) throw error;
      throw new ParseError(`获取流地址失败: ${(error as Error).message}`, this.platform);
    }
  }
}

export { XhsParser };
