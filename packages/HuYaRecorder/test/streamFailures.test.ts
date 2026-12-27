import { beforeEach, describe, expect, it, vi } from "vitest";
import { getStream } from "../src/stream.js";

const { getRoomInfo } = vi.hoisted(() => ({ getRoomInfo: vi.fn() }));
vi.mock("@bililive-tools/manager", () => ({ HuYaQualities: [0] }));
vi.mock("../src/huya_api.js", () => ({ getRoomInfo }));
vi.mock("../src/huya_mobile_api.js", () => ({}));
vi.mock("../src/huya_wup_api.js", () => ({}));

const options = {
  channelId: "sample",
  quality: 0 as const,
  api: "web" as const,
  streamPriorities: [],
  sourcePriorities: ["primary"],
  formatPriorities: ["flv", "hls"] as Array<"flv" | "hls">,
};
const backup = { name: "TX", url: "https://media.invalid/backup.flv" };

describe("HuYa synthetic stream failures", () => {
  beforeEach(() => {
    getRoomInfo.mockReset();
  });

  it("skips malformed stream entries and keeps a usable quality", async () => {
    const usable = { bitRate: 0, desc: "origin" };
    getRoomInfo.mockResolvedValueOnce({
      living: true,
      streams: [null, {}, "invalid", usable],
      sources: [backup],
    });

    const result = await getStream(options);

    expect(result.currentStream.name).toBe(usable.desc);
    expect(result.currentStream.url).toBe(backup.url);
    expect(getRoomInfo).toHaveBeenCalledTimes(1);
  });

  it("reports no stream when no quality is available", async () => {
    getRoomInfo.mockResolvedValueOnce({ living: true, streams: [], sources: [backup] });
    await expect(getStream(options)).rejects.toThrow("No stream found");
  });
  it("returns the stable empty-stream error when every entry is malformed", async () => {
    getRoomInfo.mockResolvedValueOnce({
      living: true,
      streams: [null, "invalid", 42, false],
      sources: [backup],
    });

    await expect(getStream(options)).rejects.toThrow("No stream found");
    expect(getRoomInfo).toHaveBeenCalledTimes(1);
  });
  it.each([undefined, null, {}, "invalid"])(
    "直播信息流列表为 %j 时返回稳定错误",
    async (streams) => {
      getRoomInfo.mockResolvedValueOnce({ living: true, streams, sources: [backup] });
      await expect(getStream(options)).rejects.toThrow("No stream found");
      expect(getRoomInfo).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    [410, "地址过期"],
    [429, "请求限流"],
  ] as const)("%i %s 时保留错误且不重复请求", async (status, message) => {
    const error = Object.assign(new Error(message), { status });
    getRoomInfo.mockRejectedValueOnce(error);

    await expect(getStream(options)).rejects.toBe(error);
    expect(getRoomInfo).toHaveBeenCalledTimes(1);
  });

  it("画质缺少码率字段时严格模式拒绝回退", async () => {
    getRoomInfo.mockResolvedValueOnce({
      living: true,
      streams: [{ desc: "原画" }],
      sources: [backup],
    });
    await expect(getStream({ ...options, strictQuality: true })).rejects.toThrow("strictQuality");
  });

  const live = { living: true, streams: [{ bitRate: 0, desc: "原画" }] };
  const primary = { name: "primary", url: "https://media.invalid/primary.flv" };
  const other = { name: "other", url: "https://media.invalid/other.flv" };

  it.each([
    ["线路列表为空", []],
    ["缺少线路列表", undefined],
    ["线路列表格式错误", {}],
    ["线路缺少地址", [{ name: "TX" }]],
    ["仅有空白地址", [{ ...primary, url: "  " }]],
    ["线路缺少名称", [{ url: other.url }]],
  ] as const)("%s 时给出可读提示并停止选源", async (_, sources) => {
    getRoomInfo.mockResolvedValueOnce({ ...live, sources });
    await expect(getStream(options)).rejects.toThrow(/^没有可用的虎牙直播线路$/);
    expect(getRoomInfo).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["指定线路存在时优先于 TX", [backup, primary], primary, ["TX", "primary"]],
    [
      "指定线路及 TX 缺席时保留首个可用备线",
      [other, { ...primary, name: "last" }],
      other,
      ["other", "last"],
    ],
    ["指定线路地址为空时回退 TX", [{ ...primary, url: "" }, other, backup], backup, ["other", "TX"]],
    ["TX 缺少地址时回退其他线路", [{ name: "TX" }, other], other, ["other"]],
    ["跳过空条目和非字符串地址", [null, { ...primary, url: 123 }, other], other, ["other"]],
  ] as const)("%s", async (_, sources, expected, names) => {
    getRoomInfo.mockResolvedValueOnce({ ...live, sources });
    const result = await getStream(options);
    expect(result.currentStream).toMatchObject({ source: expected.name, url: expected.url });
    expect(result.sources.map((source) => source.name)).toEqual(names);
    expect(getRoomInfo).toHaveBeenCalledTimes(1);
  });

  it("未设置线路优先级时也能识别空线路", async () => {
    getRoomInfo.mockResolvedValueOnce({ ...live, sources: [] });
    await expect(getStream({ ...options, sourcePriorities: [] })).rejects.toThrow(
      "没有可用的虎牙直播线路",
    );
  });

  it("已下播时保留下播提示", async () => {
    getRoomInfo.mockResolvedValueOnce({ ...live, living: false, sources: [] });
    await expect(getStream(options)).rejects.toThrow("when living");
  });

  it("严格画质不匹配时优先报告画质错误", async () => {
    getRoomInfo.mockResolvedValueOnce({
      ...live,
      streams: [{ bitRate: 4, desc: "高清" }],
      sources: [],
    });
    await expect(getStream({ ...options, strictQuality: true })).rejects.toThrow("strictQuality");
  });

  it("指定线路缺席时从多条线路中回退到 TX", async () => {
    getRoomInfo.mockResolvedValueOnce({
      living: true,
      streams: [{ bitRate: 0, desc: "原画" }],
      sources: [{ name: "other", url: "https://media.invalid/other.flv" }, backup],
    });
    const result = await getStream(options);
    expect(result.currentStream).toMatchObject({ source: "TX", url: backup.url });
    expect(getRoomInfo).toHaveBeenCalledTimes(1);
  });
});
