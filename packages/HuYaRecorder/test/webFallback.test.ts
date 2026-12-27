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
import { getRoomInfo } from "../src/huya_api.js";
import { getStream } from "../src/stream.js";

const unnamed = { ...primary, sCdnType: undefined };
const hls = {
  sCdnType: "TX",
  sStreamName: "alternate-imgplus",
  sHlsUrl: primary.sFlvUrl,
  sHlsUrlSuffix: "m3u8",
  sHlsAntiCode: primary.sFlvAntiCode,
  lPresenterUid: 5,
  lSubChannelId: 6,
  lChannelId: 7,
};
const noSource = "没有可用的虎牙直播线路";

describe("虎牙网页线路名称与格式回退", () => {
  it("空画质表带有残留线路时仍为未开播，不生成任何地址", async () => {
    page.mockResolvedValueOnce(response([], [unnamed, hls]));
    const room = await getRoomInfo(options.channelId);
    expect(room).toMatchObject({ living: false, streams: [], sources: [] });
    expect(makeUrl).not.toHaveBeenCalled();
    expect(page).toHaveBeenCalledTimes(1);
  });

  it.each([410, 429])("查询遇到 %i 时保留错误，不补发请求或生成地址", async (status) => {
    const failure = Object.assign(new Error("模拟查询失败"), { status });
    page.mockRejectedValueOnce(failure);
    await expect(getStream(options)).rejects.toBe(failure);
    expect(page).toHaveBeenCalledTimes(1);
    expect(makeUrl).not.toHaveBeenCalled();
  });

  it("首选 FLV 无名时，网页解析器直接返回有名 HLS", async () => {
    page.mockResolvedValueOnce(response([hd], [unnamed, hls]));
    const room = await getRoomInfo(options.channelId);
    expect(room.living).toBe(true);
    expect(room.sources).toMatchObject([{ name: "TX", suffix: "m3u8" }]);
    expect(makeUrl).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["缺少名称", undefined],
    ["空值", null],
    ["空字符串", ""],
    ["全空白", " \t　"],
    ["非文本", 17],
  ] as const)("FLV %s时取同次响应中的 HLS，保留严格档位和线路信息", async (_, name) => {
    page.mockResolvedValueOnce(response([original, hd], [{ ...primary, sCdnType: name }, hls]));
    const result = await getStream({ ...options, strictQuality: true });
    expect(result.currentStream).toMatchObject({
      source: "TX",
      name: "超清",
      uid: 5,
      subChannelId: 6,
      channelId: 7,
    });
    const url = new URL(result.currentStream.url);
    expect(url.pathname).toBe("/alternate-imgplus.m3u8");
    expect(url.searchParams.get("ratio")).toBe("2000");
    expect(result.sources.map((line) => line.name)).toEqual(["TX"]);
    expect(page).toHaveBeenCalledTimes(1);
    expect(makeUrl).toHaveBeenCalledTimes(1);
  });

  it("首选 HLS 无名时反向回退到 FLV，自动模式仍沿用本次网页", async () => {
    page.mockResolvedValueOnce(response([hd], [{ ...hls, sCdnType: "" }, primary]));
    const result = await getStream({
      ...options,
      api: "auto",
      formatPriorities: ["hls", "flv"],
    });
    expect(result.api).toBe("web");
    expect(result.currentStream.source).toBe("AL");
    expect(new URL(result.currentStream.url).pathname).toBe("/first-imgplus.flv");
    expect(page).toHaveBeenCalledTimes(1);
    expect(makeUrl).toHaveBeenCalledTimes(1);
  });

  it("只允许 FLV 时不能使用有名 HLS，也不能把无名 FLV 交给调用方", async () => {
    page.mockResolvedValue(response([hd], [unnamed, hls]));
    const room = await getRoomInfo(options.channelId, { formatPriorities: ["flv"] });
    expect(room).toMatchObject({ living: true, sources: [] });
    await expect(getStream({ ...options, formatPriorities: ["flv"] })).rejects.toThrow(noSource);
    expect(page).toHaveBeenCalledTimes(2);
  });

  it("同格式还有 TX 备线时不切换到用户偏好的另一格式线路", async () => {
    const preferredHls = { ...hls, sCdnType: "AL" };
    const lines = [unnamed, { ...primary, sCdnType: "HW" }, backup, preferredHls];
    page.mockResolvedValueOnce(response([hd], lines));
    const result = await getStream(options);
    expect(result.sources.map((line) => line.name)).toEqual(["HW", "TX"]);
    expect(result.currentStream.source).toBe("TX");
    expect(new URL(result.currentStream.url).pathname).toBe("/second.flv");
  });

  it("仅有无名双格式线路时保留开播状态，返回空候选且不生成地址", async () => {
    page.mockResolvedValueOnce(response([hd], [{ ...hls, ...unnamed }]));
    const result = await getRoomInfo(options.channelId);
    expect(result).toMatchObject({ living: true, sources: [] });
    expect(makeUrl).not.toHaveBeenCalled();
  });

  it("缺少严格档位时仍优先报告画质错误", async () => {
    page.mockResolvedValueOnce(response([original], [unnamed, hls]));
    await expect(getStream({ ...options, strictQuality: true })).rejects.toThrow("strictQuality");
    expect(page).toHaveBeenCalledTimes(1);
  });

  it("无名线路的地址生成错误不能遮住同格式的合法首选", async () => {
    const bad = { ...unnamed, sStreamName: "discard" };
    makeUrl.mockImplementation(({ sStreamName }) => {
      if (sStreamName === bad.sStreamName) throw new Error("不应构造无名线路地址");
      return "https://media.invalid/selected.flv?format=sample";
    });
    page.mockResolvedValueOnce(response([hd], [bad, backup, primary]));
    const result = await getStream(options);
    expect(result.sources.map((line) => line.name)).toEqual(["TX", "AL"]);
    expect(result.currentStream.source).toBe("AL");
    expect(makeUrl).toHaveBeenCalledTimes(2);
  });

  it("观看和录制都只交付可用的 HLS，展示与下载器一致", async () => {
    page.mockResolvedValue(response([original, hd], [unnamed, hls]));
    const { recorder, record, events } = recorderWithState();
    const watched = await recorder.getStream();
    expect(watched.source).toBe("TX");
    await expect(record()).rejects.toBe(boundary);
    expect(events()).toEqual([{ state: "idle" }, { state: "recording" }]);
    expect(recorder.availableSources).toEqual(["TX"]);
    expect(recorder.usedSource).toBe("TX");
    expect(recorder.usedStream).toBe("超清");
    expect(createDownloader).toHaveBeenCalledTimes(1);
    expect(createDownloader.mock.calls[0][1].url).toBe(watched.url);
    expect(new URL(watched.url).pathname).toBe("/alternate-imgplus.m3u8");
    expect(page).toHaveBeenCalledTimes(3);
    expect(makeUrl).toHaveBeenCalledTimes(3);
  });

  it("第二次查询只剩无名线路时不复用旧地址，仅发出固定的检查失败提示", async () => {
    const invalid = { ...primary, sCdnType: { label: "不应显示" } };
    page.mockResolvedValueOnce(response([hd])).mockResolvedValueOnce(response([hd], [invalid]));
    const { record, events } = recorderWithState();
    await expect(record()).rejects.toThrow(noSource);
    expect(events()).toEqual([
      { state: "idle" },
      { state: "check-error", msg: "检查失败，" + noSource },
    ]);
    expect(createDownloader).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
    expect(makeUrl).toHaveBeenCalledTimes(1);
    expect(page).toHaveBeenCalledTimes(2);
  });

  it.each([410, 429])("录制取流遇到 %i 后，仅向下载器交付下一次查询的新备线", async (status) => {
    const failure = Object.assign(new Error("模拟查询失败"), { status });
    page
      .mockResolvedValueOnce(response([hd]))
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce(response([hd]))
      .mockResolvedValueOnce(response([original], [unnamed, hls]));
    const { record, events, recorder } = recorderWithState();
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
    expect(recorder.usedStream).toBe("原画");
    expect(recorder.usedSource).toBe("TX");
    expect(createDownloader).toHaveBeenCalledTimes(1);
    const url = new URL(createDownloader.mock.calls[0][1].url);
    expect(url.pathname).toBe("/alternate-imgplus.m3u8");
    expect(url.searchParams.has("ratio")).toBe(false);
    expect(page).toHaveBeenCalledTimes(4);
    expect(makeUrl).toHaveBeenCalledTimes(3);
  });

  it("只含控制字符和不可见字符的名称不应遮住可读线路", async () => {
    const invisible = { ...primary, sCdnType: " \u200b\u0000\u2060" };
    page.mockResolvedValueOnce(response([hd], [invisible, hls]));
    const result = await getStream(options);
    expect(result.currentStream.source).toBe("TX");
    expect(result.sources.map((line) => line.name)).toEqual(["TX"]);
    expect(makeUrl).toHaveBeenCalledTimes(1);
  });

  it("清除线路名外围空白后按 AL 偏好选流，保留未知可读名称、重复项和顺序", async () => {
    const label = "测试 👩\u200d💻";
    const other = { ...primary, sCdnType: label };
    const padded = { ...primary, sCdnType: "　AL\t" };
    page.mockResolvedValueOnce(response([hd], [other, backup, padded, other]));
    const result = await getStream(options);
    expect(result.sources.map((line) => line.name)).toEqual([label, "TX", "AL", label]);
    expect(result.currentStream.source).toBe("AL");
    expect(new URL(result.currentStream.url).pathname).toBe("/first-imgplus.flv");
  });

  it("真原画回退到 HLS 时仍清理线路名和转码标记，不追加码率", async () => {
    const padded = { ...hls, sCdnType: " TX " };
    page.mockResolvedValueOnce(response([original], [unnamed, padded]));
    const result = await getStream({ ...options, quality: -1, strictQuality: true });
    expect(result.currentStream).toMatchObject({ source: "TX", name: "真原画" });
    const url = new URL(result.currentStream.url);
    expect(url.pathname).toBe("/alternate.m3u8");
    expect(url.searchParams.has("ratio")).toBe(false);
  });

  it.each([64, 128])("%i 条线路仅末项有名时只生成一个地址", async (size) => {
    const invalid = { ...hls, ...unnamed };
    const lines = Array.from({ length: size - 1 }, () => invalid);
    page.mockResolvedValueOnce(response([hd], [...lines, hls]));
    const result = await getStream(options);
    expect(result.sources).toHaveLength(1);
    expect(result.currentStream.source).toBe("TX");
    expect(makeUrl).toHaveBeenCalledTimes(1);
    expect(page).toHaveBeenCalledTimes(1);
  });
});
