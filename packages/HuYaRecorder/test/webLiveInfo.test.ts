import { describe, expect, it } from "vitest";
import {
  backup,
  boundary,
  createDownloader,
  hd,
  makeUrl,
  options,
  original,
  page,
  primary,
  recorderWithState,
  response,
} from "./webFixture.js";
import { provider } from "../src/index.js";
import { getRoomInfo } from "../src/huya_api.js";
import { getInfo, getStream } from "../src/stream.js";

const invalidInfo = "虎牙网页直播信息异常";
const failureEvent = { state: "check-error", msg: "检查失败，" + invalidInfo };
const info = { profileRoom: 123, startTime: 1000, nick: "示例主播", introduction: "示例直播" };

function webData(data: unknown, qualities: unknown = [hd]) {
  const stream = { vMultiStreamInfo: qualities, data };
  return { data: "var hyPlayerConfig = " + JSON.stringify({ stream }) + ";" };
}

function room(gameLiveInfo: unknown, qualities: unknown = [hd], lines: unknown = [primary]) {
  return webData([{ gameLiveInfo, gameStreamInfoList: lines }], qualities);
}

describe("虎牙网页直播信息与房间号", () => {
  it("正常开播保留房间号、标题、主播和开播时间，支持 TX 备线", async () => {
    page.mockResolvedValueOnce(room(info, [original, hd], [backup]));
    const result = await getStream({ ...options, strictQuality: true });
    expect(result).toMatchObject({
      living: true,
      id: 123,
      roomId: 123,
      title: info.introduction,
      owner: info.nick,
      startTime: new Date(1000000),
      currentStream: { name: "超清", source: "TX" },
    });
    expect(page).toHaveBeenCalledTimes(1);
    expect(makeUrl).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["空画质", [], [primary]],
    ["空线路", [hd], []],
  ] as const)("%s且房间信息完整时仍返回空闲，不生成地址", async (_, qualities, lines) => {
    page.mockResolvedValueOnce(room(info, qualities, lines));
    const { record, events } = recorderWithState();
    await expect(record()).resolves.toBeNull();
    expect(events()).toEqual([{ state: "idle" }]);
    expect(page).toHaveBeenCalledTimes(1);
    expect(makeUrl).not.toHaveBeenCalled();
    expect(createDownloader).not.toHaveBeenCalled();
  });

  it.each([410, 429])("网页查询遇到 %i 原样返回错误，不重试", async (status) => {
    const failure = Object.assign(new Error("模拟查询失败"), { status });
    page.mockRejectedValueOnce(failure);
    await expect(getInfo(options.channelId)).rejects.toBe(failure);
    expect(page).toHaveBeenCalledTimes(1);
    expect(makeUrl).not.toHaveBeenCalled();
  });

  it.each([
    ["缺失", undefined],
    ["空值", null],
    ["数组", []],
    ["非空字符串", "合成异常输入"],
    ["空对象", {}],
    ["缺房间号", { startTime: 1000 }],
    ["空房间号", { ...info, profileRoom: null }],
  ] as const)("直播信息%s时首查仅报告固定错误，禁止录制", async (_, broken) => {
    page.mockResolvedValue(room(broken));
    const { record, events } = recorderWithState();
    await expect(record()).rejects.toThrow(invalidInfo);
    expect(events()).toEqual([failureEvent]);
    expect(page).toHaveBeenCalledTimes(1);
    expect(makeUrl).not.toHaveBeenCalled();
    expect(createDownloader).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("明确空表也不能把缺失的房间信息伪装成正常空闲状态", async () => {
    page.mockResolvedValueOnce(room(undefined, []));
    await expect(getInfo(options.channelId)).rejects.toThrow(invalidInfo);
    expect(makeUrl).not.toHaveBeenCalled();
  });

  it("观看入口遇到空直播信息时优先报告信息异常，不读取地址字段", async () => {
    page.mockResolvedValueOnce(room(null));
    makeUrl.mockImplementationOnce(() => {
      throw new Error("不应构造播放地址");
    });
    const { recorder } = recorderWithState();
    await expect(recorder.getStream()).rejects.toThrow(invalidInfo);
    expect(makeUrl).not.toHaveBeenCalled();
  });

  it("录制二次查询丢失房间号时，不使用首查的旧地址", async () => {
    page.mockResolvedValueOnce(response([hd])).mockResolvedValueOnce(room({}));
    const { record, events } = recorderWithState();
    await expect(record()).rejects.toThrow(invalidInfo);
    expect(events()).toEqual([{ state: "idle" }, failureEvent]);
    expect(makeUrl).toHaveBeenCalledTimes(1);
    expect(page).toHaveBeenCalledTimes(2);
    expect(createDownloader).not.toHaveBeenCalled();
  });

  it.each([
    ["缺失", undefined],
    ["对象代替数组", { 0: { gameLiveInfo: info } }],
    ["空数组", []],
    ["首项为空", [null, { gameLiveInfo: info, gameStreamInfoList: [backup] }]],
  ] as const)("房间数据%s时不猜测其它条目或生成地址", async (_, data) => {
    page.mockResolvedValueOnce(webData(data));
    await expect(getRoomInfo(options.channelId)).rejects.toMatchObject({
      name: "Error",
      message: invalidInfo,
    });
    expect(makeUrl).not.toHaveBeenCalled();
    expect(page).toHaveBeenCalledTimes(1);
  });

  it("房间链接解析遇到缺失的房间号时报告固定错误", async () => {
    const { recorder } = recorderWithState();
    page.mockResolvedValueOnce(room({ ...info, profileRoom: undefined }));
    const resolved = provider.resolveChannelInfoFromURL(recorder.getChannelURL());
    await expect(resolved).rejects.toMatchObject({
      name: "Error",
      message: invalidInfo,
    });
    expect(makeUrl).not.toHaveBeenCalled();
  });

  it("纯数字字符串房间号兼容短号入口，返回的实际房间号为数字", async () => {
    const { recorder } = recorderWithState();
    page.mockResolvedValue(room({ ...info, profileRoom: "123" }));
    const result = await getRoomInfo(options.channelId);
    expect(result).toMatchObject({ roomId: 123, id: 123 });
    const resolved = await provider.resolveChannelInfoFromURL(recorder.getChannelURL());
    expect(resolved).toMatchObject({ id: "123", owner: info.nick, title: info.introduction });
    expect(page).toHaveBeenCalledTimes(2);
  });

  it.each([0, -1, 1.25, Number.MAX_SAFE_INTEGER + 1, " ", "1e3", "0x10", true, [123]])(
    "不能把无效房间号转换为有效数字（样例 %#）",
    async (value) => {
      page.mockResolvedValueOnce(room({ ...info, profileRoom: value }));
      await expect(getRoomInfo(options.channelId)).rejects.toThrow(invalidInfo);
      expect(makeUrl).not.toHaveBeenCalled();
    },
  );

  it("画质表与直播信息同时损坏时保留明确的画质错误", async () => {
    page.mockResolvedValueOnce(room(null, [null]));
    await expect(getRoomInfo(options.channelId)).rejects.toThrow("虎牙网页画质列表异常");
    expect(makeUrl).not.toHaveBeenCalled();
  });

  it.each([410, 429])("二次查询遇到 %i 后的独立录制只使用新房间信息和备线", async (status) => {
    const failure = Object.assign(new Error("模拟查询失败"), { status });
    const fresh = { ...info, startTime: 2000, nick: "新主播" };
    page
      .mockResolvedValueOnce(room(info))
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce(room(fresh))
      .mockResolvedValueOnce(room(fresh, [original], [backup]));
    const { recorder, record, events } = recorderWithState();
    await expect(record()).rejects.toBe(failure);
    expect(page).toHaveBeenCalledTimes(2);
    expect(createDownloader).not.toHaveBeenCalled();
    await expect(record()).rejects.toBe(boundary);
    expect(events()).toEqual([
      { state: "idle" },
      { state: "check-error", msg: "检查失败，模拟查询失败" },
      { state: "idle" },
      { state: "recording" },
    ]);
    expect(recorder.liveInfo).toMatchObject({ owner: "新主播", liveStartTime: new Date(2000000) });
    expect(recorder.usedSource).toBe("TX");
    expect(createDownloader).toHaveBeenCalledTimes(1);
    const url = new URL(createDownloader.mock.calls[0][1].url);
    expect(url.pathname).toBe("/second.flv");
    expect(url.searchParams.has("ratio")).toBe(false);
    expect(page).toHaveBeenCalledTimes(4);
    expect(makeUrl).toHaveBeenCalledTimes(3);
  });

  it.each([{}, { stream: null }])(
    "缺少整个流信息时给出固定提示（样例 %#）",
    async (config) => {
      page.mockResolvedValueOnce({ data: "var hyPlayerConfig = " + JSON.stringify(config) + ";" });
      await expect(getInfo(options.channelId)).rejects.toThrow(invalidInfo);
      expect(makeUrl).not.toHaveBeenCalled();
      expect(page).toHaveBeenCalledTimes(1);
    },
  );

  it.each([1, Number.MAX_SAFE_INTEGER])("数字文本边界 %i 可解析未开播房间链接", async (id) => {
    const { recorder } = recorderWithState();
    page.mockResolvedValueOnce(room({ ...info, profileRoom: String(id), startTime: 0 }, [], []));
    const result = await provider.resolveChannelInfoFromURL(recorder.getChannelURL());
    expect(result).toMatchObject({ id: String(id), owner: info.nick, title: info.introduction });
    expect(makeUrl).not.toHaveBeenCalled();
    expect(page).toHaveBeenCalledTimes(1);
  });

  it.each([64, 128])("房间号超出安全范围时 %i 条候选均不生成地址", async (count) => {
    const lines = Array.from({ length: count }, () => primary);
    const broken = { ...info, profileRoom: String(Number.MAX_SAFE_INTEGER + 1) };
    page.mockResolvedValueOnce(room(broken, [hd], lines));
    await expect(getStream(options)).rejects.toThrow(invalidInfo);
    expect(makeUrl).not.toHaveBeenCalled();
    expect(page).toHaveBeenCalledTimes(1);
  });

  it("移动录制的网页首查失败后，可在下一次正常下播检查中恢复空闲", async () => {
    page.mockResolvedValueOnce(room(null)).mockResolvedValueOnce(room(info, []));
    const { record, events } = recorderWithState("mp");
    await expect(record()).rejects.toThrow(invalidInfo);
    expect(page).toHaveBeenCalledTimes(1);
    await expect(record()).resolves.toBeNull();
    expect(events()).toEqual([failureEvent, { state: "idle" }]);
    expect(page).toHaveBeenCalledTimes(2);
    expect(createDownloader).not.toHaveBeenCalled();
    expect(makeUrl).not.toHaveBeenCalled();
  });
});
