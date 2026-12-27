import { DouyuQualities, Recorder, utils } from "@bililive-tools/manager";
import { DouyuParser } from "@bililive-tools/stream-get";

export async function getInfo(
  channelId: string,
  auth?: string,
): Promise<{
  living: boolean;
  owner: string;
  title: string;
  liveStartTime: Date;
  avatar: string;
  cover: string;
  liveId: string;
  recordStartTime: Date;
  area: string;
  // gifts: {
  //   id: string;
  //   name: string;
  //   img: string;
  //   cost: number;
  // }[];
}> {
  const parser = new DouyuParser({ cookie: auth });
  const data = await parser.getRoomInfo(channelId);

  const startTime = data.liveStartTime || new Date();
  const recordStartTime = new Date();
  return {
    living: data.living,
    owner: data.owner,
    title: data.title,
    avatar: data.avatar,
    cover: data.cover,
    liveStartTime: startTime,
    liveId: utils.md5(`${channelId}-${startTime?.getTime() ?? Date.now()}`),
    recordStartTime: recordStartTime,
    area: data.area || "",
  };
}

// 选源和录制器展示使用同一份列表。名称缺失不应淘汰有标识的线路。
function getUsableSources<T extends { cdn: string; name: string }>(sources: T[]): T[] {
  if (!Array.isArray(sources)) return [];
  const result: T[] = [];
  for (const source of sources) {
    const id = source?.cdn;
    if (typeof id !== "string") continue;
    const cdn = id.trim();
    if (!cdn || /[\s\p{Control}\p{Default_Ignorable_Code_Point}]/u.test(cdn)) continue;

    const label = source.name;
    const name =
      typeof label === "string" && /[^\s\p{Control}\p{Default_Ignorable_Code_Point}]/u.test(label)
        ? label.trim()
        : `未命名线路 ${result.length + 1}`;
    result.push(cdn === id && name === label ? source : { ...source, cdn, name });
  }
  return result;
}

function assertCurrentStream(value: unknown): asserts value is { source: string; url: string } {
  if (
    !value ||
    typeof value !== "object" ||
    typeof (value as { source?: unknown }).source !== "string" ||
    (value as { source: string }).source.trim() === "" ||
    typeof (value as { url?: unknown }).url !== "string" ||
    (value as { url: string }).url.trim() === ""
  ) {
    throw new Error("Current stream is missing or invalid");
  }
}

export async function getStream(
  opts: Pick<Recorder, "channelId" | "quality" | "api" | "codecName"> & {
    auth?: string;
    rejectCache?: boolean;
    strictQuality?: boolean;
    source?: string;
    onlyAudio?: boolean;
    avoidEdgeCDN?: boolean;
  },
) {
  const qn = (
    DouyuQualities.includes(opts.quality as any) ? opts.quality : 0
  ) as (typeof DouyuQualities)[number];

  let cdn = opts.source === "auto" ? undefined : opts.source;
  if (opts.source === "auto" && opts.avoidEdgeCDN) {
    cdn = "hw-h5";
  }
  const parser = new DouyuParser({ cookie: opts.auth });
  const shouldHevc = opts.codecName === "hevc";
  // 兼容已有配置 old 和文档中的 oldAPI，换源时只改变 CDN。
  const playbackOptions = {
    rate: qn,
    onlyAudio: opts.onlyAudio,
    hevc: shouldHevc,
    oldApi: opts.api === "old" || opts.api === "oldAPI",
  };
  let liveInfo = await parser.getLiveInfo(opts.channelId, { ...playbackOptions, cdn });
  if (!liveInfo || !liveInfo.living) throw new Error("It must be called getStream when living");
  assertCurrentStream(liveInfo.currentStream);

  let sources = getUsableSources(liveInfo.sources);
  // 边缘源最多切换一次。备线的响应可能有不同的线路列表。
  if (liveInfo.currentStream.source === "scdn") {
    // auto 表示自动选择，不能用它指定一条非边缘线路。
    const backup = sources.find(
      ({ cdn }) => cdn !== "auto" && cdn !== "scdnctshh" && cdn !== "scdn",
    );
    if (backup) {
      liveInfo = await parser.getLiveInfo(opts.channelId, {
        ...playbackOptions,
        cdn: backup.cdn,
      });
      if (!liveInfo || !liveInfo.living) throw new Error("It must be called getStream when living");
      assertCurrentStream(liveInfo.currentStream);
      sources = getUsableSources(liveInfo.sources);
    }
  }

  if (liveInfo.currentStream.rate !== qn && opts.strictQuality) {
    throw new Error("Can not get expect quality because of strictQuality");
  }

  if (sources.length === 0) {
    throw new Error("Source list is empty");
  }

  // 是否存在画质下没有source的情况，可能需要切换画质
  // if (liveInfo.currentStream.rate !== qn) {
  //   if (liveInfo.streams.length === 0) {
  //     throw new Error("Can not get expect quality because of no available stream");
  //   } else {
  //     liveInfo = await parser.getLiveInfo(opts.channelId, {
  //       rate: liveInfo.streams[0].rate,
  //       onlyAudio: opts.onlyAudio,
  //       hevc: shouldHevc,
  //     });
  //     if (!liveInfo.living) throw new Error("It must be called getStream when living");
  //   }
  // }

  return { ...liveInfo, sources };
}
