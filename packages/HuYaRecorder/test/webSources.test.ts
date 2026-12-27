import { beforeEach, describe, expect, it, vi } from "vitest";
import { getRoomInfo } from "../src/huya_api.js";
import { getStream } from "../src/stream.js";

const { page, makeUrl } = vi.hoisted(() => ({
  page: vi.fn(),
  makeUrl: vi.fn(),
}));
vi.mock("../src/requester.js", () => ({ requester: { get: page } }));
vi.mock("../src/anticode.js", () => ({ initInfo: makeUrl }));
vi.mock("../src/huya_mobile_api.js", () => ({}));
vi.mock("../src/huya_wup_api.js", () => ({}));
vi.mock("huya-danma-listener", () => ({ default: class {} }));
vi.mock("../src/normalizeDanma.js", () => ({ normalizeDanma: vi.fn() }));
vi.mock("@bililive-tools/manager", () => ({
  HuYaQualities: [-1, 0, 500, 2000],
  utils: { md5: () => "synthetic-live" },
}));

const options = {
  channelId: "sample",
  quality: 2000 as const,
  api: "web" as const,
  streamPriorities: [],
  sourcePriorities: ["AL"],
  formatPriorities: ["flv", "hls"] as Array<"flv" | "hls">,
};
const original = { iBitRate: 0, sDisplayName: "原画" };
const hd = { iBitRate: 2000, sDisplayName: "超清" };
const primary = {
  sCdnType: "AL",
  sStreamName: "first-imgplus",
  sFlvUrl: "https://media.invalid",
  sFlvUrlSuffix: "flv",
  sFlvAntiCode: String(true),
};
const backup = { ...primary, sCdnType: "TX", sStreamName: "second" };

function response(qualities: unknown, lines: unknown) {
  const gameLiveInfo = { profileRoom: 123, startTime: 1000, gid: 42, introduction: "合成直播" };
  const stream = {
    vMultiStreamInfo: qualities,
    data: [{ gameLiveInfo, gameStreamInfoList: lines }],
  };
  return { data: "var hyPlayerConfig = " + JSON.stringify({ stream }) + ";" };
}

describe("虎牙网页线路列表", () => {
  beforeEach(() => {
    page.mockReset();
    makeUrl.mockReset().mockImplementation(({ baseUrl, sStreamName, suffix }) =>
      baseUrl + "/" + sStreamName + "." + suffix + "?format=sample",
    );
  });

  it("首项为空时跳过坏项并保留后方线路", async () => {
    page.mockResolvedValueOnce(response([original, hd], [null, primary]));

    const result = await getStream({ ...options, strictQuality: true });

    expect(result.currentStream).toMatchObject({ source: "AL", name: "超清" });
    expect(result.sources.map((source) => source.name)).toEqual(["AL"]);
    expect(makeUrl).toHaveBeenCalledTimes(1);
    expect(page).toHaveBeenCalledTimes(1);
  });

  it.each(["sFlvAntiCode", "sFlvUrl", "sFlvUrlSuffix", "sStreamName"] as const)(
    "缺少 %s 字段的首选线路不阻断可用备用线路",
    async (field) => {
      const incomplete = { ...primary, [field]: undefined };
      page.mockResolvedValueOnce(response([original, hd], [incomplete, backup]));

      const result = await getStream({ ...options, strictQuality: true });

      expect(result.currentStream).toMatchObject({ source: "TX", name: "超清" });
      expect(result.sources.map((source) => source.name)).toEqual(["TX"]);
      expect(makeUrl).toHaveBeenCalledTimes(1);
    },
  );

  it("坏的 FLV 字段不阻断同一线路的有效 HLS", async () => {
    const hls = {
      ...primary,
      sFlvAntiCode: "",
      sHlsUrl: primary.sFlvUrl,
      sHlsUrlSuffix: "m3u8",
      sHlsAntiCode: "hls-code",
    };
    page.mockResolvedValueOnce(response([original, hd], [hls]));

    const result = await getStream({
      ...options,
      strictQuality: true,
    });

    expect(result.currentStream).toMatchObject({ source: "AL", name: "超清" });
    expect(result.currentStream.url).toContain(".m3u8");
    expect(result.sources).toHaveLength(1);
  });

  it("线路全为坏项时不生成地址并给出可读错误", async () => {
    page.mockResolvedValue(response([original, hd], [null, { sCdnType: "AL" }]));

    await expect(getRoomInfo(options.channelId)).resolves.toMatchObject({
      living: true,
      sources: [],
    });
    await expect(getStream(options)).rejects.toThrow("没有可用的虎牙直播线路");
    expect(makeUrl).not.toHaveBeenCalled();
  });

  it.each([undefined, {}])("线路列表字段为 %s 时保持未开播", async (lines) => {
    page.mockResolvedValueOnce(response([original, hd], lines));

    await expect(getRoomInfo(options.channelId)).resolves.toMatchObject({
      living: false,
      sources: [],
    });
    expect(makeUrl).not.toHaveBeenCalled();
  });
});
