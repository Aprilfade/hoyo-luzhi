import { beforeEach, describe, expect, it, vi } from "vitest";
import { getStream } from "../src/stream.js";

// 只运行取流决策逻辑。网页、移动端和 WUP 均返回合成数据。
const { web, mobile, wup } = vi.hoisted(() => ({
  web: vi.fn(),
  mobile: vi.fn(),
  wup: vi.fn(),
}));
vi.mock("@bililive-tools/manager", () => ({ HuYaQualities: [0, 2000] }));
vi.mock("../src/huya_api.js", () => ({ getRoomInfo: web }));
vi.mock("../src/huya_mobile_api.js", () => ({ getRoomInfo: mobile }));
vi.mock("../src/huya_wup_api.js", () => ({ getCdnTokenInfoEx: wup }));

const options = {
  channelId: "sample",
  api: "auto" as const,
  quality: 0 as const,
  streamPriorities: [],
  sourcePriorities: ["AL"],
  formatPriorities: ["hls", "flv"] as Array<"flv" | "hls">,
};
const primary = { name: "AL", streamName: "first", url: "https://media.invalid/first.m3u8" };
const backup = { name: "TX", streamName: "backup", url: "https://media.invalid/backup.m3u8" };

function room(gid: number | string) {
  return {
    api: "web",
    gid,
    living: true,
    streams: [{ bitRate: 0, desc: "原画" }],
    sources: [backup, primary],
  };
}

describe("虎牙自动模式复用同一次网页查询", () => {
  beforeEach(() => {
    web.mockReset();
    mobile.mockReset();
    wup.mockReset().mockResolvedValue({ ua: "offline-test", sFlvToken: "codec=264" });
  });

  it.each([1663, 1])("分区 %i 只查一次网页，按选中的线路执行 WUP", async (gid) => {
    const info = room(gid);
    web.mockResolvedValue(info);
    const result = await getStream(options);

    expect(web).toHaveBeenCalledExactlyOnceWith(options.channelId, {
      quality: 0,
      formatPriorities: ["hls", "flv"],
    });
    expect(mobile).not.toHaveBeenCalled();
    expect(wup).toHaveBeenCalledExactlyOnceWith(primary.streamName);
    expect(result.api).toBe("wup");
    expect(result.currentStream).toMatchObject({
      source: primary.name,
      url: primary.url + "?codec=264",
      ua: "offline-test",
    });
    expect(info.api).toBe("web");
  });

  it("首次已取得有效线路时，不发起会被限流的重复查询", async () => {
    web
      .mockResolvedValueOnce(room(1663))
      .mockRejectedValueOnce(Object.assign(new Error("请求限流"), { status: 429 }));
    const result = await getStream(options);
    expect(result.currentStream.source).toBe(primary.name);
    expect(web).toHaveBeenCalledTimes(1);
    expect(wup).toHaveBeenCalledTimes(1);
  });

  it("普通分区保留网页模式，不调用 WUP 或移动端", async () => {
    web.mockResolvedValue(room(42));
    const result = await getStream(options);
    expect(result.api).toBe("web");
    expect(result.currentStream.url).toBe(primary.url);
    expect(web).toHaveBeenCalledTimes(1);
    expect(wup).not.toHaveBeenCalled();
    expect(mobile).not.toHaveBeenCalled();
  });

  it("未提供分区时保留网页来源", async () => {
    web.mockResolvedValue({ ...room(42), gid: undefined });
    const result = await getStream(options);
    expect(result.api).toBe("web");
    expect(web).toHaveBeenCalledTimes(1);
    expect(wup).not.toHaveBeenCalled();
  });

  it("指定 web 时不因分区切换接口", async () => {
    web.mockResolvedValue(room(1663));
    const result = await getStream({ ...options, api: "web" });
    expect(result.api).toBe("web");
    expect(result.currentStream.url).toBe(primary.url);
    expect(web).toHaveBeenCalledTimes(1);
    expect(wup).not.toHaveBeenCalled();
  });

  it("指定 WUP 时普通分区也执行一次后处理", async () => {
    web.mockResolvedValue(room(42));
    const result = await getStream({ ...options, api: "wup" });
    expect(result.api).toBe("wup");
    expect(result.currentStream.ua).toBe("offline-test");
    expect(web).toHaveBeenCalledTimes(1);
    expect(wup).toHaveBeenCalledExactlyOnceWith(primary.streamName);
  });

  it("指定移动端只走移动入口，保持格式顺序", async () => {
    mobile.mockResolvedValue({ ...room(1663), api: "mp" });
    const result = await getStream({ ...options, api: "mp" });
    expect(result.api).toBe("mp");
    expect(mobile).toHaveBeenCalledExactlyOnceWith(options.channelId, ["hls", "flv"]);
    expect(web).not.toHaveBeenCalled();
    expect(wup).not.toHaveBeenCalled();
  });

  it.each([410, 429])("首次网页查询返回 %i 时透传错误并停止", async (status) => {
    const error = Object.assign(new Error("模拟网页查询失败"), { status });
    web.mockRejectedValueOnce(error);
    await expect(getStream(options)).rejects.toBe(error);
    expect(web).toHaveBeenCalledTimes(1);
    expect(mobile).not.toHaveBeenCalled();
    expect(wup).not.toHaveBeenCalled();
  });

  it.each([
    ["已下播", { living: false }, "when living"],
    ["没有画质", { streams: [] }, "No stream found"],
    ["没有线路", { sources: [] }, "没有可用的虎牙直播线路"],
    ["严格画质未命中", { streams: [{ bitRate: 2000, desc: "超清" }] }, "strictQuality"],
  ] as const)("目标分区%s时只检查一次，不调用 WUP", async (_, override, expected) => {
    web.mockResolvedValue({ ...room(1), ...override });
    await expect(getStream({ ...options, strictQuality: true })).rejects.toThrow(expected);
    expect(wup).not.toHaveBeenCalled();
    expect(web).toHaveBeenCalledTimes(1);
  });

  it("首选缺地址时只处理 TX 备线，保留非默认画质和格式参数", async () => {
    web.mockResolvedValue({
      ...room("1663"),
      sources: [{ ...primary, url: "" }, backup],
      streams: [{ bitRate: 2000, desc: "超清" }],
    });
    const result = await getStream({
      ...options,
      quality: 2000,
      strictQuality: true,
      formatPriorities: ["hls"],
    });
    expect(wup).toHaveBeenCalledExactlyOnceWith(backup.streamName);
    expect(result.currentStream).toMatchObject({
      source: "TX",
      name: "超清",
      url: backup.url + "?codec=264&ratio=2000",
    });
    expect(web).toHaveBeenCalledExactlyOnceWith(options.channelId, {
      quality: 2000,
      formatPriorities: ["hls"],
    });
  });

  it("两次独立取流分别查询，下一次使用新的分区和线路", async () => {
    web.mockResolvedValueOnce(room(1)).mockResolvedValueOnce({ ...room(42), sources: [backup] });
    const first = await getStream(options);
    expect(first.currentStream.source).toBe(primary.name);
    const second = await getStream(options);
    expect(second.api).toBe("web");
    expect(second.currentStream.url).toBe(backup.url);
    expect(web).toHaveBeenCalledTimes(2);
    expect(wup).toHaveBeenCalledExactlyOnceWith(primary.streamName);
  });

  it("省略接口配置时仍自动分派，WUP 失败后使用本次网页地址", async () => {
    web.mockResolvedValue(room(1));
    const wupError = new Error("synthetic WUP failure");
    wup.mockRejectedValueOnce(wupError);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await getStream({ ...options, api: undefined });
      expect(result.currentStream.url).toBe(primary.url);
      expect(web).toHaveBeenCalledTimes(1);
      expect(wup).toHaveBeenCalledExactlyOnceWith(primary.streamName);
      expect(mobile).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        "Get stream url by WUP failed, fallback to original url",
      );
      expect(warn).not.toHaveBeenCalledWith(expect.anything(), wupError);
    } finally {
      warn.mockRestore();
    }
  });

  it("未知接口在查询前拒绝，不误走网页入口", async () => {
    // 模拟从外部配置读到类型定义之外的值。
    await expect(getStream({ ...options, api: "unknown" as never })).rejects.toThrow("Invalid api");
    expect(web).not.toHaveBeenCalled();
    expect(mobile).not.toHaveBeenCalled();
    expect(wup).not.toHaveBeenCalled();
  });
});
