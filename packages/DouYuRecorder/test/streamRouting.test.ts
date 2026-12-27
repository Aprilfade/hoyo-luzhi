import { beforeEach, describe, expect, it, vi } from "vitest";
import { getStream } from "../src/stream.js";

// 保留解析器和 API 分派逻辑，仅用合成数据替代两种取流实现及 HTTP 客户端。
const { legacy, modern } = vi.hoisted(() => ({ legacy: vi.fn(), modern: vi.fn() }));
vi.mock("@bililive-tools/manager", () => ({ DouyuQualities: [0, 4] }));
vi.mock("@bililive-tools/stream-get", () => import("../../StreamGet/src/douyu/parser.js"));
vi.mock("../../StreamGet/src/http.js", () => ({ HttpClient: class {} }));
vi.mock("../../StreamGet/src/douyu/h5-play.js", () => ({ getH5Play: legacy }));
vi.mock("../../StreamGet/src/douyu/h5-play-v1.js", () => ({ getH5PlayV1: modern }));

const options = {
  channelId: "123",
  quality: 4,
  api: "old",
  codecName: "auto",
  source: "auto",
  avoidEdgeCDN: true,
  onlyAudio: true,
  strictQuality: true,
} as const;

function reply(cdn: string, rate = 4) {
  return {
    error: 0,
    data: {
      rtmp_url: "https://media.invalid",
      rtmp_live: `live.flv?fcdn=${cdn}&only-audio=1`,
      player_1: `https://media.invalid/hevc.flv?fcdn=${cdn}`,
      cdnsWithName: [{ cdn: "scdnctshh" }, { cdn: "tctc-h5" }],
      multirates: [{ rate, name: "样例画质" }],
      rateSwitch: 1,
      rate,
    },
  };
}

describe("斗鱼主备线路的接口选择", () => {
  beforeEach(() => {
    const respond = async (_client: unknown, request: { cdn: string }) =>
      reply(request.cdn === "tctc-h5" ? "tctc-h5" : "scdn");
    legacy.mockReset().mockImplementation(respond);
    modern.mockReset().mockImplementation(respond);
  });

  it.each([
    ["old", true],
    ["oldAPI", true],
    ["auto", false],
    ["newAPI", false],
  ] as const)("%s 换源时仅改变线路，保持所选接口及取流参数", async (api, useLegacy) => {
    const result = await getStream({ ...options, api });
    const selected = useLegacy ? legacy : modern;
    expect({ legacy: legacy.mock.calls.length, modern: modern.mock.calls.length }).toEqual(
      useLegacy ? { legacy: 2, modern: 0 } : { legacy: 0, modern: 2 },
    );
    const common = { channelId: "123", rate: 4, onlyAudio: true, hevc: false, oldApi: useLegacy };
    expect(selected.mock.calls.map(([, request]) => request)).toEqual([
      { ...common, cdn: "hw-h5" },
      { ...common, cdn: "tctc-h5" },
    ]);
    expect(result.currentStream).toMatchObject({ source: "tctc-h5", rate: 4, onlyAudio: true });
  });

  it("指定线路直接可用时保留用户线路并且只取流一次", async () => {
    const result = await getStream({ ...options, source: "tctc-h5" });
    expect(result.currentStream.source).toBe("tctc-h5");
    expect(legacy).toHaveBeenCalledTimes(1);
    expect(modern).not.toHaveBeenCalled();
  });

  it("新接口的 HEVC 取流换源后仍使用备用线路的 HEVC 地址", async () => {
    const result = await getStream({
      ...options,
      api: "newAPI",
      codecName: "hevc",
      onlyAudio: false,
    });
    expect(result.currentStream).toMatchObject({
      source: "tctc-h5",
      url: "https://media.invalid/hevc.flv?fcdn=tctc-h5",
      onlyAudio: false,
    });
    expect(modern).toHaveBeenCalledTimes(2);
    expect(legacy).not.toHaveBeenCalled();
  });

  it("没有非边缘线路时不重复取流", async () => {
    const single = reply("scdn");
    single.data.cdnsWithName = [{ cdn: "scdnctshh" }];
    legacy.mockResolvedValueOnce(single);
    const result = await getStream(options);
    expect(result.currentStream.source).toBe("scdn");
    expect(legacy).toHaveBeenCalledTimes(1);
    expect(modern).not.toHaveBeenCalled();
  });

  it("备用线路仍然返回边缘源时不发起第三次请求", async () => {
    legacy.mockResolvedValue(reply("scdn"));
    const result = await getStream(options);
    expect(result.currentStream.source).toBe("scdn");
    expect(legacy).toHaveBeenCalledTimes(2);
    expect(modern).not.toHaveBeenCalled();
  });

  it("换源后已下播时不返回旧的边缘地址", async () => {
    legacy.mockResolvedValueOnce(reply("scdn")).mockResolvedValueOnce({ error: -3 });
    await expect(getStream(options)).rejects.toThrow("when living");
    expect(legacy).toHaveBeenCalledTimes(2);
    expect(modern).not.toHaveBeenCalled();
  });

  it("换源后严格画质检查以最终线路为准", async () => {
    legacy.mockResolvedValueOnce(reply("scdn")).mockResolvedValueOnce(reply("tctc-h5", 2));
    await expect(getStream(options)).rejects.toThrow("strictQuality");
    expect(modern).not.toHaveBeenCalled();
  });

  it.each([410, 429])("旧接口备线返回 %i 时不尝试另一接口", async (status) => {
    const error = Object.assign(new Error("模拟取流失败"), { status });
    legacy.mockResolvedValueOnce(reply("scdn")).mockRejectedValueOnce(error);
    await expect(getStream(options)).rejects.toMatchObject({
      code: "NETWORK_ERROR",
      platform: "douyu",
    });
    expect(legacy).toHaveBeenCalledTimes(2);
    expect(modern).not.toHaveBeenCalled();
  });
});
