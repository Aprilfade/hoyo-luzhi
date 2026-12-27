import { beforeEach, describe, expect, it, vi } from "vitest";
import { provider } from "../src/index.js";

// 保留两个适配器入口和小红书解析器，替换平台接口、HTTP 客户端和下载器。
const { getXhsStreamUrl, getCurrentRoomInfo, createDownloader } = vi.hoisted(() => ({
  getXhsStreamUrl: vi.fn(),
  getCurrentRoomInfo: vi.fn(),
  createDownloader: vi.fn(),
}));
vi.mock("@bililive-tools/stream-get", () => import("../../StreamGet/src/xhs/parser.js"));
vi.mock("../../StreamGet/src/http.js", () => ({ HttpClient: class {} }));
vi.mock("../../StreamGet/src/xhs/api.js", () => ({ getXhsStreamUrl, getCurrentRoomInfo }));
vi.mock("@bililive-tools/manager", () => ({
  createDownloader,
  utils: {
    singleton: <T>(fn: T) => fn,
    checkTitleKeywordsBeforeRecord: () => false,
    shouldUseStrictQuality: () => false,
  },
}));

const flv = "http://media.invalid/live.flv";
const hls = "https://media.invalid/live.m3u8";
const both = { is_live: true, flv_url: flv, m3u8_url: hls };

function makeRecorder(formatPriorities?: Array<"flv" | "hls">) {
  const recorder = provider.createRecorder({
    id: "sample",
    channelId: "sample",
    uid: "0",
    quality: 0,
    streamPriorities: [],
    sourcePriorities: [],
    formatPriorities,
  });
  return Object.assign(recorder, { cache: new Map() });
}

describe("小红书观看和录制的格式选择", () => {
  beforeEach(() => {
    getXhsStreamUrl.mockReset().mockResolvedValue(both);
    getCurrentRoomInfo.mockReset().mockResolvedValue({
      success: true,
      data: { room_info: { room_id: "0", status: 2, room_title: "合成直播" } },
    });
    createDownloader.mockReset();
  });

  it.each([
    ["默认", undefined, flv],
    ["仅 HLS", ["hls"], hls],
    ["HLS 优先", ["hls", "flv"], hls],
    ["FLV 优先", ["flv", "hls"], flv],
  ] as const)("观看时%s，按配置选流", async (_, formats, expected) => {
    const recorder = makeRecorder(formats ? [...formats] : undefined);
    const stream = await recorder.getStream();
    expect(stream.url).toBe(expected);
    expect(stream).toMatchObject({ name: "原画", source: "自动" });
    expect(getXhsStreamUrl).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["仅 HLS", ["hls"], hls],
    ["HLS 优先", ["hls", "flv"], hls],
    ["FLV 优先", ["flv", "hls"], flv],
  ] as const)("录制时%s，向下载器传递选中的地址", async (_, formats, expected) => {
    const recorder = makeRecorder([...formats]);
    const stop = new Error("模拟下载器边界");
    createDownloader.mockImplementationOnce(() => {
      throw stop;
    });
    await expect(recorder.checkLiveStatusAndRecord({ getSavePath: vi.fn() })).rejects.toBe(stop);
    expect(createDownloader).toHaveBeenCalledTimes(1);
    expect(createDownloader.mock.calls[0][1].url).toBe(expected);
    expect(getXhsStreamUrl).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["仅 HLS 时只有 FLV", ["hls"], { is_live: true, flv_url: flv }],
    ["仅 FLV 时只有 HLS", ["flv"], { is_live: true, m3u8_url: hls }],
  ] as const)("%s，观看时不使用已禁用的格式", async (_, formats, response) => {
    getXhsStreamUrl.mockResolvedValueOnce(response);
    const recorder = makeRecorder([...formats]);
    await expect(recorder.getStream()).rejects.toThrow(/^没有可用的流$/);
    expect(getXhsStreamUrl).toHaveBeenCalledTimes(1);
  });

  it("显式禁用所有格式时直接提示无流，省去取流请求", async () => {
    await expect(makeRecorder([]).getStream()).rejects.toThrow(/^没有可用的流$/);
    expect(getXhsStreamUrl).not.toHaveBeenCalled();
  });

  it("HLS 优先但仅有 FLV 时，在同一次取流中回退", async () => {
    getXhsStreamUrl.mockResolvedValueOnce({ is_live: true, flv_url: flv });
    const recorder = makeRecorder(["hls", "flv"]);
    expect((await recorder.getStream()).url).toBe(flv);
    expect(getXhsStreamUrl).toHaveBeenCalledTimes(1);
  });

  it("录制取流前已下播时拒绝旧地址，不创建下载器", async () => {
    getXhsStreamUrl.mockResolvedValueOnce({ ...both, is_live: false });
    const recorder = makeRecorder(["hls", "flv"]);
    await expect(recorder.checkLiveStatusAndRecord({ getSavePath: vi.fn() })).rejects.toThrow(
      /^没有可用的流$/,
    );
    expect(createDownloader).not.toHaveBeenCalled();
    expect(getXhsStreamUrl).toHaveBeenCalledTimes(1);
  });

  it("两个地址都无效时，录制状态给出可读提示且不包含地址", async () => {
    getXhsStreamUrl.mockResolvedValueOnce({
      is_live: true,
      flv_url: "relative.flv",
      m3u8_url: "https://",
    });
    const recorder = makeRecorder(["hls", "flv"]);
    const stateChange = vi.fn();
    recorder.on("stateChange", stateChange);
    await expect(recorder.checkLiveStatusAndRecord({ getSavePath: vi.fn() })).rejects.toThrow(
      /^没有可用的流$/,
    );
    expect(stateChange).toHaveBeenLastCalledWith({
      state: "check-error",
      msg: "检查失败，没有可用的流",
    });
    expect(createDownloader).not.toHaveBeenCalled();
    expect(getXhsStreamUrl).toHaveBeenCalledTimes(1);
  });

  it("模拟 410 时不复用旧地址，下次独立观看仍按 HLS 优先取得新地址", async () => {
    const recorder = makeRecorder(["hls", "flv"]);
    const fresh = "https://media.invalid/fresh.m3u8";
    expect((await recorder.getStream()).url).toBe(hls);
    getXhsStreamUrl
      .mockRejectedValueOnce(Object.assign(new Error("地址过期"), { status: 410 }))
      .mockResolvedValueOnce({ ...both, m3u8_url: fresh });
    await expect(recorder.getStream()).rejects.toThrow("地址过期");
    expect(getXhsStreamUrl).toHaveBeenCalledTimes(2);
    expect((await recorder.getStream()).url).toBe(fresh);
    expect(getXhsStreamUrl).toHaveBeenCalledTimes(3);
  });

  it("录制遇到模拟 429 时不换格式重试，也不创建下载器", async () => {
    getXhsStreamUrl.mockRejectedValueOnce(Object.assign(new Error("请求限流"), { status: 429 }));
    const recorder = makeRecorder(["hls", "flv"]);
    await expect(recorder.checkLiveStatusAndRecord({ getSavePath: vi.fn() })).rejects.toThrow(
      "请求限流",
    );
    expect(getXhsStreamUrl).toHaveBeenCalledTimes(1);
    expect(createDownloader).not.toHaveBeenCalled();
  });
});
