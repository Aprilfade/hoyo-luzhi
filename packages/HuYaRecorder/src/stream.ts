import { sortBy } from "lodash-es";
import { HuYaQualities, Recorder } from "@bililive-tools/manager";

import { getRoomInfo as getRoomInfoByWeb } from "./huya_api.js";
import { getRoomInfo as getRoomInfoByMobile } from "./huya_mobile_api.js";
import { getCdnTokenInfoEx } from "./huya_wup_api.js";
import { assert } from "./utils.js";

import type { SourceProfile, StreamProfile } from "./types.js";

function isStreamProfile(value: unknown): value is StreamProfile {
  return typeof value === "object" && value !== null;
}

export async function getInfo(channelId: string): Promise<{
  living: boolean;
  owner: string;
  title: string;
  roomId: number;
  avatar: string;
  cover: string;
  liveStartTime: Date;
  liveId: string;
  recordStartTime: Date;
  area: string;
}> {
  const info = await getRoomInfoByWeb(channelId);
  const recordStartTime = new Date();
  return {
    living: info.living,
    owner: info.owner,
    title: info.title,
    avatar: info.avatar,
    cover: info.cover,
    roomId: info.roomId,
    liveStartTime: info.startTime,
    liveId: info.liveId,
    recordStartTime: recordStartTime,
    area: info.area,
  };
}

async function getRoomInfo(
  channelId: string,
  options: {
    api: "auto" | "mp" | "web" | "wup";
    formatPriorities: Array<"flv" | "hls">;
    quality?: Recorder["quality"];
  },
): ReturnType<typeof getRoomInfoByMobile> {
  const { api, formatPriorities, quality } = options;
  if (api === "mp") {
    return getRoomInfoByMobile(channelId, formatPriorities);
  }
  assert(api === "auto" || api === "web" || api === "wup", "Invalid api");

  // WUP 只影响选源后的处理。自动模式下，星秀区和英雄联盟区沿用本次网页结果。
  const info = await getRoomInfoByWeb(channelId, { formatPriorities, quality });
  const useWup = api === "wup" || (api === "auto" && (info.gid == 1663 || info.gid == 1));
  return useWup ? { ...info, api: "wup" } : info;
}

export async function getStream(
  opts: Pick<
    Recorder,
    "channelId" | "quality" | "streamPriorities" | "sourcePriorities" | "api" | "formatPriorities"
  > & {
    strictQuality?: boolean;
    api?: "web" | "mp" | "auto" | "wup";
  },
) {
  const info = await getRoomInfo(opts.channelId, {
    api: opts.api ?? "auto",
    formatPriorities: opts.formatPriorities ?? ["flv", "hls"],
    quality: opts.quality,
  });
  if (!info.living) {
    throw new Error("It must be called getStream when living");
  }
  const streams = Array.isArray(info.streams) ? info.streams.filter(isStreamProfile) : [];
  if (streams.length === 0) {
    throw new Error(`No stream found in huya ${opts.channelId} room`);
  }

  const qn = (
    HuYaQualities.includes(opts.quality as any) ? opts.quality : 0
  ) as (typeof HuYaQualities)[number];
  let expectStream: StreamProfile | undefined = streams.find(
    (stream) => stream.bitRate === qn,
  );
  if (!expectStream && opts.strictQuality) {
    throw new Error("Can not get expect quality because of strictQuality");
  }
  if (!expectStream) {
    expectStream = streams[0];
  }
  if (!expectStream) {
    throw new Error("未找到对应的流");
  }

  // 画质列表和线路分别生成，有画质时仍可能没有可用线路。
  const sources = Array.isArray(info.sources)
    ? info.sources.filter(
        (source) =>
          typeof source?.name === "string" &&
          source.name.trim() !== "" &&
          typeof source.url === "string" &&
          source.url.trim() !== "",
      )
    : [];
  if (sources.length === 0) {
    throw new Error("没有可用的虎牙直播线路");
  }

  let expectSource: SourceProfile | null = null;
  const sourcesWithPriority = sortAndFilterSourcesByPriority(sources, opts.sourcePriorities);
  if (sourcesWithPriority.length > 0) {
    expectSource = sourcesWithPriority[0];
  } else {
    expectSource = sources.find((source) => source.name === "TX") ?? sources[0];
    if (expectSource.name === "TX") {
      expectSource.url = expectSource.url
        .replace("&ctype=tars_mp", "&ctype=huya_webh5")
        .replace("&fs=bhct", "&fs=bgct");
    }
  }

  let url = expectSource.url;
  let ua =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/73.0.3683.86 Safari/537.36";
  if (info.api === "wup") {
    try {
      const res = await getCdnTokenInfoEx(expectSource.streamName);
      let urlObj = new URL(url);
      urlObj.search = `?${res.sFlvToken}`;

      let newUrl = urlObj.toString();
      ua = res.ua;

      if (!newUrl.includes("codec=")) {
        newUrl += "&codec=264";
      }
      url = newUrl;
    } catch {
      console.warn("Get stream url by WUP failed, fallback to original url");
    }
  }
  // MP协议下原画不需要添加ratio参数
  if (expectStream.bitRate && expectStream.bitRate !== -1 && !url.includes("ratio=")) {
    url = url + "&ratio=" + expectStream.bitRate;
  }

  return {
    ...info,
    sources,
    currentStream: {
      ua: ua,
      name: expectStream.desc,
      source: expectSource.name,
      uid: expectSource.presenterUid,
      subChannelId: expectSource.subChannelId,
      channelId: expectSource.channelId,
      url,
    },
  };
}

// /**
//  * 按提供的流优先级去给流列表排序，并过滤掉不在优先级配置中的流
//  */
// function sortAndFilterStreamsByPriority(
//   streams: StreamProfile[],
//   streamPriorities: Recorder["streamPriorities"],
// ): (StreamProfile & {
//   priority: number;
// })[] {
//   if (streamPriorities.length === 0) return [];

//   return sortBy(
//     // 分配优先级属性，数字越大优先级越高
//     streams
//       .map((stream) => ({
//         ...stream,
//         priority: streamPriorities.toReversed().indexOf(stream.desc),
//       }))
//       .filter(({ priority }) => priority !== -1),
//     "priority",
//   );
// }

/**
 * 按提供的源优先级去给源列表排序，并过滤掉不在优先级配置中的源
 */
function sortAndFilterSourcesByPriority(
  sources: SourceProfile[],
  sourcePriorities: Recorder["sourcePriorities"],
): (SourceProfile & {
  priority: number;
})[] {
  if (sourcePriorities.length === 0) return [];

  return sortBy(
    // 分配优先级属性，数字越大优先级越高
    sources
      .map((source) => ({
        ...source,
        priority: sourcePriorities.toReversed().indexOf(source.name),
      }))
      .filter(({ priority }) => priority !== -1),
    "priority",
  );
}
