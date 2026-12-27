import { Recorder } from "@bililive-tools/manager";
import { XhsParser } from "@bililive-tools/stream-get";

export async function check(redId: string, cookie: string) {
  const parser = new XhsParser();
  const response = await parser.check(redId, cookie);
  if (response?.success !== true) {
    throw new Error("自动检查失败，可能是cookie无效了");
  }
  const user = response?.data?.users?.[0];
  if (!user) {
    throw new Error("自动检查失败，未找到用户信息，确认小红书号是否修改");
  }
  let data = {
    living: user?.live_info?.status === 2,
    roomId: user?.live_info?.room_id,
    xsecToken: response?.data?.xsec_token,
    liveStartTime: user?.live_info?.start_time ? new Date(user.live_info.start_time) : new Date(),
    owner: user.name,
    avatar: user.image,
  };
  return data;
}

export async function getInfo(channelId: string): Promise<{
  living: boolean;
  owner: string;
  title: string;
  roomId: string;
  avatar: string;
  cover: string;
  liveStartTime: Date;
  liveId: string;
  recordStartTime: Date;
  area: string;
}> {
  const parser = new XhsParser();
  const info = await parser.getRoomInfo(channelId);
  const recordStartTime = new Date();
  return {
    living: info.living,
    owner: info.owner,
    title: info.title,
    avatar: info.avatar || "",
    cover: info.cover || "",
    roomId: info.roomId,
    liveStartTime: recordStartTime,
    liveId: info.roomId,
    recordStartTime: recordStartTime,
    area: "",
  };
}

function isStreamUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const url = value.trim();
  return /^https?:\/\//i.test(url) && URL.canParse(url);
}

export async function getStream(
  opts: Pick<
    Recorder,
    "channelId" | "quality" | "streamPriorities" | "sourcePriorities" | "api" | "formatPriorities"
  > & {
    strictQuality?: boolean;
  },
): Promise<{
  living: true;
  sources: { name: string }[];
  streams: { desc: string }[];
  currentStream: {
    source: string;
    name: string;
    url: string;
  };
}> {
  const formats: Array<"flv" | "hls"> = opts.formatPriorities ?? ["flv", "hls"];
  if (formats.length === 0) {
    throw new Error("没有可用的流");
  }

  const parser = new XhsParser();
  const sources = await parser.getStreams(opts.channelId, { format: formats });
  const streams = sources[0]?.streams;
  const candidates = Array.isArray(streams) ? streams : [];

  // 解析器按固定顺序列出已启用的格式，选流时按用户顺序逐个尝试。
  for (const format of formats) {
    const stream = candidates.find((item) => item?.format === format && isStreamUrl(item.url));
    if (!stream) continue;

    return {
      living: true,
      sources,
      streams: [{ desc: stream.quality ?? "原画" }],
      currentStream: {
        name: "原画",
        source: "自动",
        url: stream.url.trim(),
      },
    };
  }
  throw new Error("没有可用的流");
}
