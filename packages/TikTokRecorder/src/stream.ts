import { utils } from "@bililive-tools/manager";
import { TikTokParser } from "@bililive-tools/stream-get";

import type { Recorder } from "@bililive-tools/manager";
import type {
  SourceInfo,
  StreamInfo,
  TikTokApiMode,
  TikTokStreamFormat,
} from "@bililive-tools/stream-get";

export interface TikTokRequestOptions {
  api?: TikTokApiMode | string;
  auth?: string;
  proxy?: string;
}

export async function getInfo(
  channelId: string,
  opts: TikTokRequestOptions = {},
): Promise<{
  living: boolean;
  owner: string;
  title: string;
  avatar: string;
  cover: string;
  liveStartTime: Date;
  liveId: string;
  webcastRoomId?: string;
  recordStartTime: Date;
  area: string;
}> {
  const parser = new TikTokParser({
    cookie: opts.auth,
    proxy: opts.proxy,
  });
  const info = await parser.getRoomInfo(channelId, {
    api: opts.api as TikTokApiMode | undefined,
    raw: true,
  });
  const rawRoomInfo = info.raw?.LiveRoom?.liveRoomUserInfo ?? info.raw?.data;
  const rawWebcastRoomId = rawRoomInfo?.user?.roomId;
  const recordStartTime = new Date();
  const liveStartTime = info.liveStartTime ?? recordStartTime;

  return {
    living: info.living,
    owner: info.owner,
    title: info.title,
    avatar: info.avatar || "",
    cover: info.cover || "",
    liveStartTime,
    liveId: utils.md5(`${channelId}-${liveStartTime.getTime()}`),
    webcastRoomId:
      rawWebcastRoomId === undefined || rawWebcastRoomId === null
        ? undefined
        : String(rawWebcastRoomId),
    recordStartTime,
    area: info.area || "",
  };
}

type TikTokRecorderStreamOptions = Pick<
  Recorder,
  "channelId" | "quality" | "api" | "auth" | "proxy" | "codecName" | "formatPriorities"
> & {
  strictQuality?: boolean;
  forRecording?: boolean;
};

type TikTokStream = StreamInfo<string>;

function getUsableStreams(streams: TikTokStream[]): TikTokStream[] {
  const usable: TikTokStream[] = [];
  for (const stream of streams) {
    if (typeof stream?.url !== "string") continue;
    const url = stream.url.trim();
    // 录制器使用原始地址，不能依赖 URL 解析器自动修正斜杠或转义控制字符。
    if (!/^https?:\/\/[^/]/i.test(url) || /[\\\s\p{Control}]/u.test(url)) continue;
    if (!URL.canParse(url)) continue;
    usable.push(url === stream.url ? stream : { ...stream, url });
  }
  return usable;
}

function qualityText(value: unknown): string {
  if (typeof value !== "string") return "";
  // 仅有零宽字符或控制字符时也需要兜底，保留可读文本中的组合字符。
  return /[^\s\p{Control}\p{Default_Ignorable_Code_Point}]/u.test(value) ? value.trim() : "";
}

function getQualityLabels(streams: TikTokStream[]) {
  const labels = new Map<string, string>();
  for (const stream of streams) {
    const key = stream.quality;
    // 保持原始键的首次出现顺序，允许同画质的其他格式或编码补全空描述。
    if (!labels.get(key)) labels.set(key, qualityText(stream.qualityDesc));
  }

  const unnamed: string[] = [];
  for (const [key, desc] of labels) {
    if (desc) continue;
    const text = qualityText(key);
    if (text) labels.set(key, text);
    else unnamed.push(key);
  }
  // 多档均无可读名称时才编号，当前画质与列表共用同一个编号。
  unnamed.forEach((key, index) => {
    labels.set(key, unnamed.length === 1 ? "未知画质" : `未知画质 ${index + 1}`);
  });
  return labels;
}

function isExpectedCodec(stream: TikTokStream, codecName: Recorder["codecName"]) {
  const codec = String(stream.codec ?? "").toLowerCase();
  if (codecName === "hevc_only") return codec.includes("265") || codec.includes("hevc");
  if (codecName === "avc_only") return codec.includes("264") || codec.includes("avc");
  return true;
}

function selectCodec(streams: TikTokStream[], codecName: Recorder["codecName"]) {
  if (codecName === "hevc" || codecName === "hevc_only") {
    const stream = streams.find((item) => isExpectedCodec(item, "hevc_only"));
    return stream ?? (codecName === "hevc" ? streams[0] : undefined);
  }
  if (codecName === "avc" || codecName === "avc_only") {
    const stream = streams.find((item) => isExpectedCodec(item, "avc_only"));
    return stream ?? (codecName === "avc" ? streams[0] : undefined);
  }
  return streams[0];
}

function normalizedQualityKey(quality: unknown) {
  return typeof quality === "string" ? quality.trim().toLowerCase() : "";
}

function isAudioOnly(stream: TikTokStream) {
  return (
    normalizedQualityKey(stream.quality) === "ao" ||
    new URL(stream.url).searchParams.get("only_audio") === "1"
  );
}

function selectStream(streams: TikTokStream[], opts: TikTokRecorderStreamOptions) {
  const wantsAudio = normalizedQualityKey(opts.quality) === "ao";
  const sameMedia = (item: TikTokStream) => isAudioOnly(item) === wantsAudio;
  // 录制时同档地址也可能只有音频。观看仍按指定格式预览，并返回实际音频标记。
  let matching = streams.filter(
    (item) => item.quality === opts.quality && (!opts.forRecording || sameMedia(item)),
  );
  if (!matching[0]?.quality && opts.strictQuality) {
    throw new Error("Can not get expect quality because of strictQuality");
  }

  if (!matching.length) {
    // 缺档时先找同类型的首档，允许无名画质。同档不同格式也可能只有一个包含视频。
    const first = streams.find(sameMedia);
    if (!first || !opts.codecName || opts.codecName === "auto") return first;
    matching = streams.filter((item) => item.quality === first.quality && sameMedia(item));
  }

  const selected = selectCodec(matching, opts.codecName);
  if (selected || opts.strictQuality) return selected;

  // 仅强制编码未命中时继续跨档查找，保留媒体类型和解析器顺序。
  return streams.find(
    (item) =>
      normalizedQualityKey(item.quality) &&
      isExpectedCodec(item, opts.codecName) &&
      sameMedia(item),
  );
}

const qualityList = [
  {
    key: "origin",
    desc: "原画",
  },
  {
    key: "uhd",
    desc: "蓝光",
  },
  {
    key: "hd",
    desc: "超清",
  },
  {
    key: "sd",
    desc: "高清",
  },
  {
    key: "ld",
    desc: "标清",
  },
  {
    key: "ao",
    desc: "音频流",
  },
];

export async function getStream(opts: TikTokRecorderStreamOptions): Promise<{
  living: true;
  sources: SourceInfo<string>[];
  streams: { desc: string }[];
  currentStream: {
    source: string;
    name: string;
    url: string;
    onlyAudio: boolean;
  };
}> {
  const formatPriorities: TikTokStreamFormat[] = opts.formatPriorities ?? ["flv", "hls"];
  const parser = new TikTokParser({
    cookie: opts.auth,
    proxy: opts.proxy,
  });
  const sources = await parser.getStreams(opts.channelId, {
    api: opts.api as TikTokApiMode | undefined,
    format: formatPriorities,
  });
  const availableSources = Array.isArray(sources)
    ? sources
        .filter(
          (candidate) =>
            typeof candidate?.name === "string" &&
            candidate.name.trim() !== "" &&
            Array.isArray(candidate.streams),
        )
        .map((candidate) => ({ ...candidate, streams: getUsableStreams(candidate.streams) }))
    : [];
  const source = availableSources.find((candidate) => candidate.streams.length > 0);
  if (!source) {
    throw new Error("没有可用的 TikTok 直播流");
  }
  const streams: TikTokStream[] = source.streams;

  const stream = selectStream(streams, opts);
  if (!stream) {
    throw new Error("未找到可用的录制流");
  }

  const labels = getQualityLabels(streams);
  // 纯音频地址也可能挂在视频档位下。保留原始列表，当前选择显示音频流。
  const displayQuality = normalizedQualityKey(opts.quality) === "ao" ? "ao" : stream.quality;
  const qualityDesc =
    qualityList.find((item) => item.key === displayQuality)?.desc ||
    qualityText(stream.qualityDesc) ||
    labels.get(stream.quality)!;

  return {
    living: true,
    sources: availableSources,
    streams: Array.from(labels.values(), (desc) => ({ desc })),
    currentStream: {
      source: source.name,
      name: qualityDesc,
      url: stream.url,
      onlyAudio: isAudioOnly(stream),
    },
  };
}
