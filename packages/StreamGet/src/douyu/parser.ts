import { PlatformParser } from "../types.js";
import type { RequestOptions, LiveInfo, SourceInfo } from "../types.js";
import { ParseError } from "../errors.js";
import { HttpClient } from "../http.js";
import { getLiveInfo, getRoomInfo } from "./api.js";

function hasText(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isHttpStreamUrl(value: unknown): value is string {
  if (!hasText(value) || value.trim() !== value) return false;
  if (/[\\@\s\p{Control}]/u.test(value)) return false;

  try {
    const parsed = new URL(value);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname !== "";
  } catch {
    return false;
  }
}

function isCurrentStream(
  value: unknown,
): value is { url: string; rate: number; name: string; source?: string; onlyAudio?: boolean } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const stream = value as Record<string, unknown>;
  return (
    isHttpStreamUrl(stream.url) &&
    hasText(stream.name) &&
    typeof stream.rate === "number" &&
    Number.isFinite(stream.rate) &&
    (stream.source === undefined || typeof stream.source === "string")
  );
}

export class DouyuParser extends PlatformParser<number> {
  readonly platform = "douyu";
  readonly siteURL = "https://www.douyu.com/";

  constructor(options?: RequestOptions) {
    super(options);
    this.httpClient = new HttpClient(options);
  }

  matchURL(url: string): boolean {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
      const hostname = parsed.hostname.toLowerCase();
      return hostname === "douyu.com" || hostname.endsWith(".douyu.com");
    } catch {
      return false;
    }
  }

  async extractRoomId(url: string) {
    // 支持：https://www.douyu.com/2140934
    url = url.trim();
    if (!this.matchURL(url)) {
      throw new ParseError(`无法从 URL 提取房间 ID: ${url}`, this.platform);
    }

    // 从 URL 参数中获取 rid
    try {
      const urlObj = new URL(url);
      const rid = urlObj.searchParams.get("rid");
      if (rid) {
        return rid;
      }
    } catch {
      // URL 解析失败，继续尝试其他方法
    }

    // 尝试从页面解析房间 ID
    try {
      const html = await this.httpClient.getText(url);

      const matchedRoomId = html.match(/\\"room_id\\":\s*(\d+)/)?.[1];
      if (matchedRoomId) {
        return matchedRoomId;
      }

      // 从页面脚本中提取 room_id
      const matched = html.match(/\$ROOM\.room_id.?=(.*?);/);
      if (matched) {
        const roomId = matched[1].trim();
        if (roomId) return roomId;
      }

      // 从 canonical link 中提取 roomId
      const canonicalLink = html.match(/<link rel="canonical" href="(.*?)"/);
      if (canonicalLink) {
        const canonicalUrl = canonicalLink[1];
        const roomId = canonicalUrl.split("/").pop();
        if (roomId) return roomId;
      }
    } catch (error) {
      throw new ParseError(`无法从 URL 提取房间 ID: ${(error as Error).message}`, this.platform);
    }

    throw new ParseError(`无法从 URL 提取房间 ID: ${url}`, this.platform);
  }

  async getRoomInfo(roomId: string): Promise<LiveInfo> {
    const roomInfo = await getRoomInfo(this.httpClient, Number(roomId));
    const room = roomInfo?.room;
    if (
      room === null ||
      typeof room !== "object" ||
      !hasText(room.room_name) ||
      !hasText(room.nickname)
    ) {
      throw new ParseError("斗鱼房间信息缺失", this.platform);
    }

    const showTime = Number(room.show_time);
    const liveStartTime =
      Number.isFinite(showTime) && showTime > 0 ? new Date(showTime * 1000) : undefined;

    return {
      platform: this.platform,
      roomId,
      living: room.show_status == 1 && room.videoLoop !== 1,
      title: room.room_name,
      owner: room.nickname,
      avatar: typeof room.owner_avatar === "string" ? room.owner_avatar : "",
      cover: typeof room.room_pic === "string" ? room.room_pic : "",
      area: typeof room.second_lvl_name === "string" ? room.second_lvl_name : "",
      liveStartTime,
    };
  }
  async getLiveInfo(
    roomId: string,
    opts: {
      onlyAudio?: boolean;
      cdn?: string;
      rate?: number;
      oldApi?: boolean;
      hevc?: boolean;
    } = {},
  ) {
    const mergedOpts = {
      onlyAudio: false,
      cdn: undefined,
      rate: 0,
      oldApi: false,
      hevc: false,
      ...opts,
    };
    const liveInfo = await getLiveInfo(this.httpClient, {
      channelId: roomId,
      cdn: mergedOpts.cdn,
      rate: mergedOpts.rate ?? 0,
      onlyAudio: mergedOpts.onlyAudio,
      oldApi: mergedOpts.oldApi,
      hevc: mergedOpts.hevc,
    });
    return liveInfo;
  }

  async getStreams(
    roomId: string,
    opts: {
      onlyAudio?: boolean;
      cdn?: string;
      rate?: number;
      oldApi?: boolean;
      hevc?: boolean;
    } = {},
  ): Promise<SourceInfo<number>[]> {
    const mergedOpts = {
      onlyAudio: false,
      cdn: undefined,
      rate: 0,
      oldApi: false,
      hevc: false,
      ...opts,
    };

    try {
      // 获取直播信息（包含流地址）
      const liveInfo = await this.getLiveInfo(roomId, {
        cdn: mergedOpts.cdn,
        rate: mergedOpts.rate ?? 0,
        onlyAudio: mergedOpts.onlyAudio,
        oldApi: mergedOpts.oldApi,
        hevc: mergedOpts.hevc,
      });

      if (!liveInfo.living) {
        return [];
      }

      if (!isCurrentStream(liveInfo.currentStream)) {
        throw new ParseError("斗鱼直播流信息缺失", this.platform);
      }

      const sources: SourceInfo<number>[] = [];

      // 如果没有获取到任何流，但有当前流，至少返回当前流
      if (sources.length === 0 && liveInfo.currentStream) {
        sources.push({
          name: "默认线路",
          streams: [
            {
              url: liveInfo.currentStream.url,
              quality: liveInfo.currentStream.rate,
              qualityDesc: liveInfo.currentStream.name,
              format: "flv",
            },
          ],
          cdn: liveInfo.currentStream.source,
        });
      }

      return sources;
    } catch (error) {
      if (error instanceof ParseError) throw error;
      throw new ParseError(`获取流地址失败: ${(error as Error).message}`, this.platform);
    }
  }
}
