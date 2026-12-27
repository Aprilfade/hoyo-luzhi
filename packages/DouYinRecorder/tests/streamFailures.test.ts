import { beforeEach, describe, expect, it, vi } from "vitest";
import { getStream } from "../src/stream.js";

const { getRoomInfo } = vi.hoisted(() => ({ getRoomInfo: vi.fn() }));
vi.mock("../src/douyin_api.js", () => ({ getRoomInfo }));
vi.mock("../src/loadBalancer/loadBalancer.js", () => ({ globalLoadBalancer: {} }));

const options = {
  channelId: "sample",
  quality: "origin" as const,
  streamPriorities: [],
  sourcePriorities: [],
};
const origin = { quality: "origin", name: "原画", flv: "https://media.invalid/live.flv" };
const hd = { quality: "hd", name: "高清", hls: "https://media.invalid/hd.m3u8" };

function room(...streams: unknown[]) {
  return { living: true, streams: [], sources: [{ name: "自动", streams }] };
}

describe("抖音合成取流故障", () => {
  beforeEach(() => {
    getRoomInfo.mockReset();
  });

  it.each([
    ["缺少流信息而返回空线路", { living: true, streams: [], sources: [] }],
    ["缺少线路字段", { living: true }],
    ["缺少流列表", { living: true, sources: [{ name: "自动" }] }],
    ["空流列表", room()],
    ["缺少播放地址", room({ quality: "origin" })],
  ] as const)("%s 时返回可读错误", async (_, info) => {
    getRoomInfo.mockResolvedValueOnce(info);
    await expect(getStream(options)).rejects.toThrow("未找到对应的流");
    expect(getRoomInfo).toHaveBeenCalledTimes(1);
  });

  it.each([
    [410, "地址过期"],
    [429, "请求限流"],
  ] as const)("%i %s 时保留错误且不重复请求", async (status, message) => {
    const error = Object.assign(new Error(message), { status });
    getRoomInfo.mockRejectedValueOnce(error);

    await expect(getStream(options)).rejects.toBe(error);
    expect(getRoomInfo).toHaveBeenCalledTimes(1);
  });

  it("已取到的地址过期后不复用旧地址，下一次调用可用新地址", async () => {
    const expired = Object.assign(new Error("地址过期"), { status: 410 });
    const renewed = { ...origin, flv: "https://media.invalid/renewed.flv" };
    getRoomInfo
      .mockResolvedValueOnce(room(origin))
      .mockRejectedValueOnce(expired)
      .mockResolvedValueOnce(room(renewed));

    expect((await getStream(options)).currentStream.url).toBe(origin.flv);
    await expect(getStream(options)).rejects.toBe(expired);
    expect((await getStream(options)).currentStream.url).toBe(renewed.flv);
    expect(getRoomInfo).toHaveBeenCalledTimes(3);
  });

  it("指定画质仅有被禁用的格式时，普通模式可用其他画质的指定格式", async () => {
    getRoomInfo.mockResolvedValueOnce(room(origin, hd));
    const result = await getStream({ ...options, formatPriorities: ["hls"] });
    expect(result.currentStream).toMatchObject({ name: hd.name, url: hd.hls });
    expect(getRoomInfo).toHaveBeenCalledTimes(1);
  });

  it("指定画质不存在时，跳过不符合单格式设置的首个候选", async () => {
    getRoomInfo.mockResolvedValueOnce(room({ ...origin, quality: "sd" }, hd));
    const result = await getStream({ ...options, formatPriorities: ["hls"] });
    expect(result.currentStream.url).toBe(hd.hls);
  });

  it.each([false, true])("优先使用备用源的指定画质，严格模式 %s", async (strictQuality) => {
    getRoomInfo.mockResolvedValueOnce({
      living: true,
      streams: [],
      sources: [
        { name: "主线", streams: [hd] },
        { name: "备线", streams: [origin] },
      ],
    });
    const result = await getStream({ ...options, strictQuality });
    expect(result.currentStream).toMatchObject({
      source: "备线",
      name: origin.name,
      url: origin.flv,
    });
    expect(getRoomInfo).toHaveBeenCalledTimes(1);
  });

  it("空白地址不能挡住同画质的备用格式", async () => {
    getRoomInfo.mockResolvedValueOnce(room({ ...origin, flv: "  ", hls: hd.hls }));
    const result = await getStream(options);
    expect(result.currentStream.url).toBe(hd.hls);
  });

  it("严格模式下禁止以其他画质满足单格式设置", async () => {
    getRoomInfo.mockResolvedValueOnce(room(origin, hd));
    await expect(
      getStream({ ...options, formatPriorities: ["hls"], strictQuality: true }),
    ).rejects.toThrow("未找到对应的流");
  });

  it("严格模式找不到指定画质时保留原有画质错误", async () => {
    getRoomInfo.mockResolvedValueOnce(room(hd));
    await expect(getStream({ ...options, strictQuality: true })).rejects.toThrow("strictQuality");
  });

  it("已下播时即使残留可用地址也不开始录制", async () => {
    getRoomInfo.mockResolvedValueOnce({ ...room(origin), living: false });
    await expect(getStream(options)).rejects.toThrow("when living");
  });

  it("跳过结构损坏的源和流，保留后续可用源与房间信息", async () => {
    const backup = { name: "备线", streams: [null, {}, origin] };
    getRoomInfo.mockResolvedValueOnce({
      living: true,
      title: "样例",
      sources: [null, { streams: {} }, backup],
    });
    const result = await getStream(options);
    expect(result.sources).toEqual([backup]);
    expect(result.title).toBe("样例");
    expect(result.currentStream).toMatchObject({ source: backup.name, url: origin.flv });
  });

  it("同画质的首个地址损坏时继续查找，且不打印解析异常", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      getRoomInfo.mockResolvedValueOnce(room({ ...origin, flv: "https://[" }, hd, origin));
      const result = await getStream({ ...options, strictQuality: true });
      expect(result.currentStream.url).toBe(origin.flv);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it.each([null, 123, {}, "relative.flv", "file:///sample.flv"])(
    "不把无效地址 %j 交给录制器",
    async (flv) => {
      getRoomInfo.mockResolvedValueOnce(room({ ...origin, flv }));
      await expect(getStream(options)).rejects.toThrow("未找到对应的流");
    },
  );

  it("均为其他画质时保持返回顺序，仅首个可用候选作为回退", async () => {
    getRoomInfo.mockResolvedValueOnce(room(hd, { ...origin, quality: "sd" }));
    const result = await getStream(options);
    expect(result.currentStream).toMatchObject({ name: hd.name, url: hd.hls, onlyAudio: false });
  });

  it("主线路的指定画质可用时不切换线路，保留 HTTP 地址和缺省名称", async () => {
    const url = "http://media.invalid/live.flv?only_audio=0";
    getRoomInfo.mockResolvedValueOnce({
      living: true,
      streams: [],
      sources: [
        { streams: [{ quality: "origin", flv: url }] },
        { name: "备线", streams: [origin] },
      ],
    });
    const result = await getStream(options);
    expect(result.currentStream).toEqual({ source: "自动", name: "未知", onlyAudio: false, url });
    expect(result.sources.map((source) => source.name)).toEqual(["自动", "备线"]);
    expect(getRoomInfo).toHaveBeenCalledTimes(1);
  });

  it("用户未启用任何格式时不擅自选择地址", async () => {
    getRoomInfo.mockResolvedValueOnce(room(origin, hd));
    await expect(getStream({ ...options, formatPriorities: [] })).rejects.toThrow("未找到对应的流");
  });

  it("切换格式后从实际地址识别纯音频，保留查询参数原文和用户顺序", async () => {
    const hls = "https://media.invalid/live.m3u8?part=a%2fb&only_audio=1";
    const formatPriorities: Array<"flv" | "hls"> = ["flv", "hls"];
    getRoomInfo.mockResolvedValueOnce(room({ ...origin, hls }));
    const result = await getStream({ ...options, formatPriorities, preferAlternativeStream: true });
    expect(result.currentStream).toMatchObject({ url: hls, onlyAudio: true });
    expect(formatPriorities).toEqual(["flv", "hls"]);
  });

  it("normalizes a truthy non-string source name", async () => {
    getRoomInfo.mockResolvedValueOnce({
      living: true,
      streams: [],
      sources: [{ name: 42, streams: [origin] }],
    });

    const result = await getStream(options);

    expect(result.sources[0].name).toBe("自动");
    expect(result.currentStream.source).toBe("自动");
  });
});
