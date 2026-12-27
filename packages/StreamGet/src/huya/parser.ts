/**
 * HuYa 平台解析器（骨架实现）
 */

import { PlatformParser } from "../types.js";
import type { RequestOptions, LiveInfo, SourceInfo } from "../types.js";
import { ParseError } from "../errors.js";
import { HttpClient } from "../http.js";

export class HuyaParser extends PlatformParser<number> {
  readonly platform = "huya";
  readonly siteURL = "https://www.huya.com/";

  constructor(options?: RequestOptions) {
    super(options);
    this.httpClient = new HttpClient(options);
  }

  matchURL(url: string): boolean {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
      const hostname = parsed.hostname.toLowerCase();
      return hostname === "huya.com" || hostname.endsWith(".huya.com");
    } catch {
      return false;
    }
  }

  async extractRoomId(url: string) {
    // 支持：https://www.huya.com/123456
    const input = url.trim();
    if (this.matchURL(input)) {
      const roomId = new URL(input).pathname.split("/").findLast(Boolean);
      if (roomId) return roomId;
    }

    if (/^[\w.-]+$/.test(input)) return input;
    throw new ParseError(`无法从 URL 提取房间 ID: ${url}`, this.platform);
  }

  async getRoomInfo(roomId: string, opts?: RequestOptions): Promise<LiveInfo> {
    // TODO: 实现 HuYa API 调用
    // 支持多 API 模式：auto/web/mp/wup
    // 保留原生 bitRate 值
    throw new ParseError("HuYa 平台解析器尚未实现", this.platform);
  }

  async getStreams(roomId: string, opts?: RequestOptions): Promise<SourceInfo<number>[]> {

    // TODO: 实现流地址获取
    throw new ParseError("HuYa 平台解析器尚未实现", this.platform);
  }
}
