/**
 * DouYu API 层
 * 基于 DouYuRecorder 的实现迁移
 */

import type { HttpClient } from "../http.js";
import { ParseError, NetworkError } from "../errors.js";
import type { GetH5PlaySuccessData, LiveInfoResult, RoomInfo, StreamProfile } from "./types.js";
import { getH5Play } from "./h5-play.js";
import { getH5PlayV1 } from "./h5-play-v1.js";

function parseStreamUrl(value: unknown) {
  if (typeof value !== "string") return;
  const url = value.trim();
  // 播放器使用原文，不能依靠 URL 自动补全主机、修正反斜杠或转义空格。
  if (!/^https?:\/\/[^/?#@]+\/+[^/?#]/i.test(url) || /[\\#\s\p{Control}]/u.test(url)) return;
  try {
    const { searchParams } = new URL(url);
    return {
      url,
      source: searchParams.get("fcdn") ?? "",
      onlyAudio: searchParams.get("only-audio") === "1",
    };
  } catch {
    // URL 异常可能携带完整播放地址。
    return;
  }
}

function getDefaultStream(data: GetH5PlaySuccessData) {
  const { rtmp_url: base, rtmp_live: live } = data;
  // 先检查两个字段，避免把缺失值拼成看似合法的路径。
  if (typeof base !== "string" || typeof live !== "string") return;
  const baseUrl = base.trim();
  const path = live.trim();
  // 基础地址必须自带主机，否则多级路径的首段可能被误作主机。
  if (!/^https?:\/\/[^/?#@]+(?:\/[^?#]*)?$/i.test(baseUrl)) return;
  if (!/^\/?[^/?#]/.test(path) || /^[a-z][\w+.-]*:\/\//i.test(path)) return;
  return parseStreamUrl(`${baseUrl}/${path}`);
}

// 画质表只提供展示信息。缺表不影响已取得的流，也不能据此推断实际档位。
function parseQualities(profiles: StreamProfile[], currentRate: number) {
  const streams: StreamProfile[] = [];
  let currentName: string | undefined;
  let fallbackName: string | undefined;
  for (const profile of Array.isArray(profiles) ? profiles : []) {
    const rate = profile?.rate;
    if (!Number.isFinite(rate)) continue;
    const label = profile.name;
    const readable =
      typeof label === "string" && /[^\s\p{Control}\p{Default_Ignorable_Code_Point}]/u.test(label);
    const name = readable ? label.trim() : `未命名画质 ${streams.length + 1}`;
    streams.push(name === label ? profile : { ...profile, name });

    // 同档位可能有多项，优先采用首个可读名称，缺名时沿用列表中的编号。
    if (rate === currentRate) {
      if (readable) currentName ??= name;
      else fallbackName ??= name;
    }
  }
  return { streams, name: currentName ?? fallbackName ?? "未知" };
}

/**
 * 对斗鱼 getH5Play 接口的封装
 */
export async function getLiveInfo(
  http: HttpClient,
  opts: {
    channelId: string;
    cdn?: string;
    rate?: number;
    onlyAudio?: boolean;
    oldApi?: boolean;
    hevc?: boolean;
  },
): Promise<LiveInfoResult> {
  try {
    const func = opts.oldApi ? getH5Play : getH5PlayV1;
    const json = await func(http, opts);

    // 不存在的房间、已被封禁、未开播
    if ([-3, -4, -5].includes(json.error)) {
      return { living: false };
    }

    if (json.error !== 0) {
      throw new ParseError("Unexpected error code: " + json.error, "douyu");
    }

    const data = json.data;
    const preferred = opts.hevc ? parseStreamUrl(data?.player_1) : undefined;
    const stream = preferred ?? (data && getDefaultStream(data));
    if (!stream) throw new ParseError("没有可用的斗鱼直播地址", "douyu");

    const { rate, rateSwitch, multirates } = data;
    const { streams, name } = parseQualities(multirates, rate);
    return {
      living: true,
      sources: data.cdnsWithName,
      streams,
      isSupportRateSwitch: rateSwitch === 1,
      isOriginalStream: rateSwitch !== 1,
      currentStream: {
        ...stream,
        name: rateSwitch === 1 ? name : "原画",
        rate,
      },
    };
  } catch (error) {
    if (error instanceof ParseError) {
      throw error;
    }
    throw new NetworkError(`请求失败: ${(error as Error).message}`, "douyu");
  }
}

/**
 * 获取直播间相关信息
 */
export async function getRoomInfo(http: HttpClient, roomId: number): Promise<RoomInfo> {
  try {
    const response = await http.request(`https://www.douyu.com/betard/${roomId}`);
    const text = await response.body.text();
    try {
      const json = JSON.parse(text);
      return json as RoomInfo;
    } catch (error) {
      if (text.includes("该房间目前没有开放")) {
        throw new ParseError("该房间目前没有开放", "douyu");
      }
      if (text.includes("您观看的房间已被关闭")) {
        throw new ParseError("您观看的房间已被关闭", "douyu");
      }

      if (error instanceof SyntaxError) {
        throw new ParseError(`解析房间信息失败: ${error.message}`, "douyu");
      }

      throw new NetworkError(`解析房间信息失败: ${(error as Error).message}`, "douyu");
    }
  } catch (error) {
    if (error instanceof ParseError) {
      throw error;
    }
    throw new NetworkError(`获取房间信息失败: ${(error as Error).message}`, "douyu");
  }
}
