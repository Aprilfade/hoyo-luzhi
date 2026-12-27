import { requester } from "./requester.js";

import { utils } from "@bililive-tools/manager";
import {
  assert,
  getFormatSources,
  isNonEmptyString,
  normalizeDisplayName,
  parseStreamProfiles,
} from "./utils.js";
import { initInfo } from "./anticode.js";
import type { Recorder } from "@bililive-tools/manager";

import type { StreamResult, StreamProfile } from "./types.js";

function parseQualities(list: HYPlayerConfig["stream"]["vMultiStreamInfo"]): StreamProfile[] {
  // 空数组是网页原有的未开播信号。损坏的表不能用本地的真原画冒充有效流。
  const message = "虎牙网页画质列表异常";
  assert(Array.isArray(list), message);
  if (list.length === 0) return [];

  const streams = parseStreamProfiles(list);
  assert(streams.length > 0, message);
  streams.push({ desc: "真原画", bitRate: -1 });
  return streams;
}

function parseRoomId(value: unknown): number | undefined {
  // 兼容十进制文本，避免隐式转换布尔值、数组或指数形式的字符串。
  const id = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

export async function getRoomInfo(
  roomIdOrShortId: string,
  opts: {
    formatPriorities?: Array<"flv" | "hls">;
    quality?: Recorder["quality"];
  } = {},
) {
  const res = await requester.get<string>(`https://www.huya.com/${roomIdOrShortId}`);
  const html = res.data;
  const match = html.match(/var hyPlayerConfig = ({[^]*?};)/);
  const hyPlayerConfigString = match?.[1];

  const hyPlayerConfig: HYPlayerConfig = new Function(`return ${hyPlayerConfigString}`)();
  assert(hyPlayerConfig, `Unexpected resp, hyPlayerConfig is null`);

  // console.log(JSON.stringify(hyPlayerConfig, null, 2));

  const invalidInfo = "虎牙网页直播信息异常";
  const { stream } = hyPlayerConfig;
  assert(stream, invalidInfo);
  const streams = parseQualities(stream.vMultiStreamInfo);

  // 未开播时解析房间链接也需要真实房间号，先校验再构造播放地址。
  const data = Array.isArray(stream.data) ? stream.data[0] : undefined;
  assert(data, invalidInfo);
  const info = data.gameLiveInfo;
  assert(info && typeof info === "object" && !Array.isArray(info), invalidInfo);
  const roomId = parseRoomId(info.profileRoom);
  assert(roomId !== undefined, invalidInfo);

  // 未开播的网页可能仍带有旧线路，无需为它们构造播放地址。
  const lines = Array.isArray(data.gameStreamInfoList) ? data.gameStreamInfoList : [];
  const living = streams.length > 0 && lines.length > 0;
  const sources = {
    flv: [],
    hls: [],
  } as StreamResult;

  // const sources: SourceProfile[] = data.gameStreamInfoList.map((info) => ({
  //   name: info.sCdnType,
  //   url: initInfo({
  //     sFlvUrl: info.sFlvUrl,
  //     sStreamName: info.sStreamName,
  //     sFlvAntiCode: info.sFlvAntiCode,
  //     _sessionId: Date.now(),
  //   }),
  // }));
  for (const item of living ? lines : []) {
    if (!item || typeof item !== "object") continue;
    // 先排除无名线路，避免它占用首选格式后才被选流器丢弃。
    const name = normalizeDisplayName(item.sCdnType);
    if (!name) continue;
    if (
      isNonEmptyString(item.sFlvAntiCode) &&
      isNonEmptyString(item.sFlvUrl) &&
      isNonEmptyString(item.sFlvUrlSuffix) &&
      isNonEmptyString(item.sStreamName)
    ) {
      let sStreamName = item.sStreamName;
      if (opts.quality === -1) {
        sStreamName = sStreamName.replace("-imgplus", "");
      }
      const url = initInfo({
        baseUrl: item.sFlvUrl,
        sStreamName: sStreamName,
        antiCode: item.sFlvAntiCode,
        suffix: item.sFlvUrlSuffix,
        _sessionId: Date.now(),
      });
      sources.flv.push({
        name,
        url,
        streamName: sStreamName,
        presenterUid: item.lPresenterUid,
        subChannelId: item.lSubChannelId,
        channelId: item.lChannelId,
        suffix: item.sFlvUrlSuffix,
      });
    }
    if (
      isNonEmptyString(item.sHlsAntiCode) &&
      isNonEmptyString(item.sHlsUrl) &&
      isNonEmptyString(item.sHlsUrlSuffix) &&
      isNonEmptyString(item.sStreamName)
    ) {
      let sStreamName = item.sStreamName;
      if (opts.quality === -1) {
        sStreamName = sStreamName.replace("-imgplus", "");
      }
      const url = initInfo({
        baseUrl: item.sHlsUrl,
        sStreamName: sStreamName,
        antiCode: item.sHlsAntiCode,
        suffix: item.sHlsUrlSuffix,
        _sessionId: Date.now(),
      });
      sources.hls.push({
        name,
        url,
        streamName: sStreamName,
        presenterUid: item.lPresenterUid,
        subChannelId: item.lSubChannelId,
        channelId: item.lChannelId,
        suffix: item.sHlsUrlSuffix,
      });
    }
  }

  const startTime = new Date(info.startTime * 1000);
  const formatSources = getFormatSources(sources, opts.formatPriorities);
  return {
    living,
    api: "web",
    id: roomId,
    owner: info.nick,
    title: info.introduction,
    roomId,
    avatar: info.avatar180,
    cover: info.screenshot,
    streams,
    sources: formatSources?.sources ?? [],
    startTime,
    liveId: utils.md5(`${roomIdOrShortId}-${startTime?.getTime()}`),
    gid: info.gid,
    area: info.gameFullName,
  };
}

interface HYPlayerConfig {
  html5: number;
  WEBYYSWF: string;
  vappid: number;
  stream: {
    count: number;
    data: {
      gameLiveInfo: {
        activityCount: number;
        activityId: number;
        attendeeCount: number;
        avatar180: string;
        bitRate: number;
        bussType: number;
        cameraOpen: number;
        channel: number;
        codecType: number;
        contentIntro: string;
        gameFullName: string;
        gameHostName: string;
        gameType: number;
        gid: number;
        introduction: string;
        isSecret: number;
        level: number;
        liveChannel: number;
        liveCompatibleFlag: number;
        liveId: string;
        liveSourceType: number;
        multiStreamFlag: number;
        nick: string;
        privateHost: string;
        profileHomeHost: string;
        profileRoom: number;
        recommendStatus: number;
        recommendTagName: string;
        roomName: string;
        screenType: number;
        screenshot: string;
        sex: number;
        shortChannel: number;
        startTime: number;
        totalCount: number;
        uid: number;
        yyid: number;
      };
      gameStreamInfoList: {
        iIsHEVCSupport: number;
        iIsMaster: number;
        iIsMultiStream: number;
        iIsP2PSupport: number;
        iLineIndex: number;
        iMobilePriorityRate: number;
        iPCPriorityRate: number;
        iWebPriorityRate: number;
        lChannelId: number;
        lFreeFlag: number;
        lPresenterUid: number;
        lSubChannelId: number;
        lTimespan: string;
        mpExtArgs: unknown;
        sCdnType: "WS";
        sFlvAntiCode: string;
        sFlvUrl: string;
        sFlvUrlSuffix: string;
        sHlsAntiCode: string;
        sHlsUrl: string;
        sHlsUrlSuffix: string;
        sP2pAntiCode: string;
        sP2pUrl: string;
        sP2pUrlSuffix: string;
        sStreamName: string;
        vFlvIPList: unknown;
        vP2pIPList: unknown;
        _classname: string;
      }[];
    }[];
    iFrameRate: number;
    iWebDefaultBitRate: number;
    vMultiStreamInfo: {
      iBitRate: number;
      iCodecType: number;
      iCompatibleFlag: number;
      iHEVCBitRate: number;
      sDisplayName: string;
      _classname: string;
    }[];
  };
}
