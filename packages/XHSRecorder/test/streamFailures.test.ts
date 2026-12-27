import { beforeEach, describe, expect, it, vi } from "vitest";
import { getStream } from "../src/stream.js";

const { getStreams } = vi.hoisted(() => ({ getStreams: vi.fn() }));
vi.mock("@bililive-tools/stream-get", () => ({
  XhsParser: class {
    getStreams = getStreams;
  },
}));

const options = {
  channelId: "sample",
  quality: "origin" as const,
  streamPriorities: [],
  sourcePriorities: [],
  api: "auto" as const,
  formatPriorities: ["flv", "hls"] as Array<"flv" | "hls">,
};

describe("小红书合成取流故障", () => {
  beforeEach(() => {
    getStreams.mockReset();
  });

  it("开播源返回空流列表时提示无可用流", async () => {
    getStreams.mockResolvedValueOnce([{ name: "自动", streams: [] }]);
    await expect(getStream(options)).rejects.toThrow("没有可用的流");
  });

  it.each([
    [410, "地址过期"],
    [429, "请求限流"],
  ] as const)("%i %s 时保留错误且不重复请求", async (status, message) => {
    const error = Object.assign(new Error(message), { status });
    getStreams.mockRejectedValueOnce(error);

    await expect(getStream(options)).rejects.toBe(error);
    expect(getStreams).toHaveBeenCalledTimes(1);
  });

  it("缺少首源时提示无可用流", async () => {
    getStreams.mockResolvedValueOnce([]);
    await expect(getStream(options)).rejects.toThrow("没有可用的流");
  });

  it("缺少 FLV 时使用同源 HLS 地址", async () => {
    const stream = { quality: "原画", format: "hls", url: "https://media.invalid/live.m3u8" };
    getStreams.mockResolvedValueOnce([{ name: "自动", streams: [stream] }]);
    const result = await getStream(options);
    expect(result.currentStream.url).toBe(stream.url);
    expect(result.streams).toEqual([{ desc: "原画" }]);
    expect(getStreams).toHaveBeenCalledTimes(1);
  });

  const flv = { quality: "原画", format: "flv", url: "http://media.invalid/live.flv" };
  const hls = { quality: "原画", format: "hls", url: "https://media.invalid/live.m3u8" };

  it.each([
    ["缺少流列表", undefined],
    ["流列表类型错误", { length: 1 }],
    ["缺少格式", [{ url: flv.url }]],
    ["缺少地址", [{ format: "hls" }]],
    ["仅有空白地址", [{ ...flv, url: "  " }]],
    ["仅有相对地址", [{ ...flv, url: "live.flv" }]],
    ["仅有本地地址", [{ ...hls, url: "file:///sample.m3u8" }]],
    ["地址缺少主机", [{ ...hls, url: "https://" }]],
  ] as const)("%s 时使用统一的无流提示", async (_, streams) => {
    getStreams.mockResolvedValueOnce([{ name: "自动", streams }]);
    await expect(getStream(options)).rejects.toThrow(/^没有可用的流$/);
    expect(getStreams).toHaveBeenCalledTimes(1);
  });

  it("优先格式的地址无效时跳过损坏条目，使用已启用的备用格式", async () => {
    getStreams.mockResolvedValueOnce([
      { name: "自动", streams: [null, { ...flv, url: 123 }, hls] },
    ]);
    const result = await getStream(options);
    expect(result.currentStream.url).toBe(hls.url);
    expect(getStreams).toHaveBeenCalledTimes(1);
  });

  it("可用条目缺少画质字段时，列表与当前选择都显示原画", async () => {
    getStreams.mockResolvedValueOnce([
      { name: "自动", streams: [{ format: "hls", url: hls.url }] },
    ]);
    const result = await getStream(options);
    expect(result.streams).toEqual([{ desc: "原画" }]);
    expect(result.currentStream).toEqual({ name: "原画", source: "自动", url: hls.url });
  });

  it("仅启用 HLS 时，即使解析器额外返回 FLV 也不能越过限制", async () => {
    getStreams.mockResolvedValueOnce([{ name: "自动", streams: [flv, { ...hls, url: "" }] }]);
    await expect(getStream({ ...options, formatPriorities: ["hls"] })).rejects.toThrow(
      /^没有可用的流$/,
    );
    expect(getStreams).toHaveBeenCalledTimes(1);
  });

  it("优先格式有多个条目时保留首个有效地址及原始查询串", async () => {
    const url = hls.url + "?part=a%2Fb&part=c+d";
    const streams = [flv, { ...hls, url: "" }, { ...hls, url: ` ${url} ` }, hls];
    getStreams.mockResolvedValueOnce([{ name: "自动", streams }]);
    const formats: Array<"flv" | "hls"> = ["hls", "flv"];
    const result = await getStream({ ...options, formatPriorities: formats });
    expect(result.currentStream.url).toBe(url);
    expect(formats).toEqual(["hls", "flv"]);
    expect(getStreams).toHaveBeenCalledWith(options.channelId, { format: formats });
    expect(getStreams).toHaveBeenCalledTimes(1);
  });
});
