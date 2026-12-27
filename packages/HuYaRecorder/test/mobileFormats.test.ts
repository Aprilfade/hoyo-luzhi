import { describe, expect, it } from "vitest";
import {
  backup,
  boundary,
  createDownloader,
  hd,
  makeUrl,
  options as webOptions,
  original,
  page as request,
  primary,
  recorderWithState,
  response as webResponse,
} from "./webFixture.js";
import { getStream } from "../src/stream.js";

const options = { ...webOptions, api: "mp" as const };
const hlsFirst = { ...options, formatPriorities: ["hls", "flv"] as Array<"flv" | "hls"> };
const hlsLine = {
  sCdnType: "TX",
  sStreamName: "alternate",
  sHlsUrl: "https://media.invalid",
  sHlsUrlSuffix: "m3u8",
  sHlsAntiCode: String(true),
};
const flv = { rateArray: [hd] };
const hls = { rateArray: [original] };

function mobile(stream: unknown) {
  const liveData = { profileRoom: 123, startTime: 1000, introduction: "合成直播" };
  return { status: 200, data: { data: { liveStatus: "ON", liveData, stream } } };
}

const both = { baseSteamInfoList: [primary, hlsLine], flv, hls };

describe("虎牙移动端的格式、线路与画质", () => {
  it("两种格式齐全时先按格式优先级，再从对应画质表选流", async () => {
    request.mockResolvedValue(mobile(both));
    const first = await getStream(options);
    const second = await getStream(hlsFirst);
    expect(first.currentStream).toMatchObject({ source: "AL", name: "超清" });
    expect(new URL(first.currentStream.url).searchParams.get("ratio")).toBe("2000");
    expect(second.currentStream).toMatchObject({ source: "TX", name: "原画" });
    expect(new URL(second.currentStream.url).searchParams.has("ratio")).toBe(false);
    expect(request).toHaveBeenCalledTimes(2);
    expect(makeUrl).not.toHaveBeenCalled();
  });

  it("两张画质表均为空时停止选流", async () => {
    const empty = { rateArray: [] };
    request.mockResolvedValueOnce(mobile({ ...both, flv: empty, hls: empty }));
    await expect(getStream(options)).rejects.toThrow("No stream found");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([410, 429])("查询遇到 %i 时透传原错误且不补发请求", async (status) => {
    const error = Object.assign(new Error("模拟查询失败"), { status });
    request.mockRejectedValueOnce(error);
    await expect(getStream(options)).rejects.toBe(error);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("只有 FLV 时不依赖缺失的 HLS 表，首选线路缺席仍可用 TX", async () => {
    request.mockResolvedValueOnce(mobile({ baseSteamInfoList: [backup], flv }));
    const result = await getStream({ ...options, strictQuality: true });
    expect(result.currentStream).toMatchObject({ source: "TX", name: "超清" });
    expect(new URL(result.currentStream.url).pathname).toBe("/second.flv");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("仅有 HLS 时不依赖 FLV，零码率严格匹配且不添加码率参数", async () => {
    request.mockResolvedValueOnce(mobile({ baseSteamInfoList: [hlsLine], hls }));
    const result = await getStream({ ...options, quality: 0, strictQuality: true });
    expect(result.streams).toEqual([{ desc: "原画", bitRate: 0 }]);
    expect(new URL(result.currentStream.url).pathname).toBe("/alternate.m3u8");
    expect(new URL(result.currentStream.url).searchParams.has("ratio")).toBe(false);
  });

  it.each([
    ["缺少画质表", {}],
    ["画质表不是数组", { rateArray: {} }],
    ["画质表为空", { rateArray: [] }],
    ["画质表全部损坏", { rateArray: [null, {}] }],
  ] as const)("首选 FLV %s，选择同次响应的 HLS 线路和画质", async (_, broken) => {
    request.mockResolvedValueOnce(mobile({ ...both, flv: broken }));
    const result = await getStream(options);
    expect(result.streams).toEqual([{ desc: "原画", bitRate: 0 }]);
    expect(result.sources.map((line) => line.name)).toEqual(["TX"]);
    expect(new URL(result.currentStream.url).pathname).toBe("/alternate.m3u8");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("HLS 优先但缺表时可选 FLV，使用同格式的码率及线路", async () => {
    request.mockResolvedValueOnce(mobile({ ...both, hls: null }));
    const result = await getStream({ ...hlsFirst, strictQuality: true });
    expect(result.currentStream).toMatchObject({ source: "AL", name: "超清" });
    expect(new URL(result.currentStream.url).searchParams.get("ratio")).toBe("2000");
  });

  it("限制只用 FLV 时空表不能借用 HLS 的画质或地址", async () => {
    request.mockResolvedValueOnce(mobile({ ...both, flv: { rateArray: [] } }));
    await expect(getStream({ ...options, formatPriorities: ["flv"] })).rejects.toThrow(
      "No stream found",
    );
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("首选格式有合法画质时，严格匹配失败不能改选另一格式", async () => {
    request.mockResolvedValueOnce(mobile(both));
    await expect(getStream({ ...hlsFirst, strictQuality: true })).rejects.toThrow("strictQuality");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("回退到备用格式后，仍须按备用格式的实际档位严格匹配", async () => {
    request.mockResolvedValueOnce(mobile({ ...both, flv: { rateArray: [] } }));
    await expect(getStream({ ...options, strictQuality: true })).rejects.toThrow("strictQuality");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("混合表跳过无效码率，保留未知正整数、重复档位及顺序，不追加真原画", async () => {
    const rateArray = Object.freeze([
      {},
      { iBitRate: "2000" },
      { iBitRate: -1 },
      { iBitRate: 1.5 },
      { iBitRate: Infinity },
      { iBitRate: Number.MAX_SAFE_INTEGER + 1 },
      { iBitRate: 755, sDisplayName: "其它" },
      original,
      hd,
      { ...hd, sDisplayName: "第二档" },
    ]);
    request.mockResolvedValueOnce(mobile({ ...both, flv: { rateArray } }));
    const result = await getStream({ ...options, quality: 500 });
    expect(result.streams).toEqual([
      { desc: "其它", bitRate: 755 },
      { desc: "原画", bitRate: 0 },
      { desc: "超清", bitRate: 2000 },
      { desc: "第二档", bitRate: 2000 },
    ]);
    expect(result.currentStream.name).toBe("其它");
    expect(new URL(result.currentStream.url).searchParams.get("ratio")).toBe("755");
  });

  it("不跨格式拼接仅有画质的 FLV 和仅有线路的 HLS", async () => {
    request.mockResolvedValueOnce(mobile({ baseSteamInfoList: [hlsLine], flv, hls: {} }));
    await expect(getStream(options)).rejects.toThrow(/^虎牙移动端画质列表异常$/);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("首选线路基础地址缺失时使用同格式的 TX，不交付残缺地址", async () => {
    const broken = { ...primary, sFlvUrl: undefined };
    const baseSteamInfoList = [broken, backup, hlsLine];
    request.mockResolvedValueOnce(mobile({ ...both, baseSteamInfoList }));
    const result = await getStream(options);
    expect(result.currentStream).toMatchObject({ source: "TX", name: "超清" });
    expect(new URL(result.currentStream.url).pathname).toBe("/second.flv");
    expect(result.sources.map((line) => line.name)).toEqual(["TX"]);
  });

  it("首选格式只有损坏线路时，跳过空项并使用另一格式的有效线路", async () => {
    const bad = { ...primary, sCdnType: " " };
    const baseSteamInfoList = [null, bad, hlsLine];
    request.mockResolvedValueOnce(mobile({ ...both, baseSteamInfoList }));
    const result = await getStream(options);
    expect(result.currentStream).toMatchObject({ source: "TX", name: "原画" });
    expect(new URL(result.currentStream.url).pathname).toBe("/alternate.m3u8");
  });

  it("两种格式画质均损坏，录制只报告固定错误并停在下载前", async () => {
    const broken = { rateArray: [{ sDisplayName: "无效样例" }] };
    request
      .mockResolvedValueOnce(webResponse([hd]))
      .mockResolvedValueOnce(mobile({ ...both, flv: broken, hls: {} }));
    const { record, events } = recorderWithState("mp");
    await expect(record()).rejects.toThrow(/^虎牙移动端画质列表异常$/);
    expect(events()).toEqual([
      { state: "idle" },
      { state: "check-error", msg: "检查失败，虎牙移动端画质列表异常" },
    ]);
    expect(request).toHaveBeenCalledTimes(2);
    expect(createDownloader).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("观看和录制跳过画质空项，仅展示可读文字，使用同一备用格式", async () => {
    const label = "合成 👩\u200d💻";
    const rateArray = [
      null,
      { iBitRate: 0, sDisplayName: 42 },
      { iBitRate: 500, sDisplayName: " \u200b\u0000" },
      { ...hd, sDisplayName: "  " + label + "　" },
    ];
    const data = mobile({ ...both, flv: null, hls: { rateArray } });
    request
      .mockResolvedValueOnce(data)
      .mockResolvedValueOnce(webResponse([hd]))
      .mockResolvedValueOnce(data);
    const { recorder, record, events } = recorderWithState("mp");
    const watched = await recorder.getStream();
    expect(watched.name).toBe(label);
    await expect(record()).rejects.toBe(boundary);
    expect(events()).toEqual([{ state: "idle" }, { state: "recording" }]);
    expect(recorder.availableStreams).toEqual(["原画", "未命名画质 2", label]);
    expect(recorder.availableSources).toEqual(["TX"]);
    expect(recorder.usedStream).toBe(label);
    expect(createDownloader).toHaveBeenCalledTimes(1);
    expect(createDownloader.mock.calls[0][1].url).toBe(watched.url);
    expect(new URL(watched.url).searchParams.get("ratio")).toBe("2000");
    expect(request).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["空数组", []],
    ["缺失", undefined],
    ["非数组", {}],
    ["没有完整的线路", [null, {}, { ...primary, sStreamName: " " }]],
  ] as const)("线路表%s时保留无线路错误，不尝试使用画质表", async (_, lines) => {
    const data = {
      baseSteamInfoList: lines,
      get flv(): never {
        throw new Error("无线路时不应读取画质表");
      },
    };
    request.mockResolvedValueOnce(mobile(data));
    await expect(getStream(options)).rejects.toThrow(/^No format sources found$/);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["空后缀", { sHlsUrlSuffix: " " }],
    ["非文本地址", { sHlsUrl: 1 }],
    ["非文本查询参数", { sHlsAntiCode: [true] }],
    ["空流名", { sStreamName: "" }],
    ["无线路名", { sCdnType: undefined }],
  ] as const)("HLS 优先但%s时，使用 FLV 且不丢失线路元数据", async (_, invalid) => {
    const valid = { ...primary, lPresenterUid: 5, lSubChannelId: 6, lChannelId: 7 };
    const baseSteamInfoList = [{ ...hlsLine, ...invalid }, valid];
    request.mockResolvedValueOnce(mobile({ ...both, baseSteamInfoList }));
    const result = await getStream(hlsFirst);
    expect(result.currentStream).toMatchObject({
      name: "超清",
      source: "AL",
      uid: 5,
      subChannelId: 6,
      channelId: 7,
    });
    expect(new URL(result.currentStream.url).pathname).toBe("/first-imgplus.flv");
  });

  it("同一线路的 FLV 字段残缺时保留完整的 HLS", async () => {
    const line = { ...primary, ...hlsLine, sFlvUrlSuffix: undefined };
    request.mockResolvedValueOnce(mobile({ ...both, baseSteamInfoList: [line] }));
    const result = await getStream(options);
    expect(result.currentStream.name).toBe("原画");
    expect(new URL(result.currentStream.url).pathname).toBe("/alternate.m3u8");
  });

  it("优先格式已可用时不读取备用线路字段或画质表", async () => {
    const line = {
      ...primary,
      get sHlsAntiCode(): never {
        throw new Error("不应读取备用线路");
      },
    };
    const stream = {
      baseSteamInfoList: [line],
      flv,
      get hls(): never {
        throw new Error("不应读取备用画质表");
      },
    };
    request.mockResolvedValueOnce(mobile(stream));
    const result = await getStream(options);
    expect(result.currentStream.name).toBe("超清");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([64, 128])("冻结的 %i 项混合表只读取每项码率一次，末项严格命中", async (size) => {
    let rateReads = 0;
    let invalidReads = 0;
    const broken = {
      get rateArray() {
        invalidReads++;
        return [null];
      },
    };
    const rateArray = Object.freeze(
      Array.from({ length: size }, (_, i) =>
        Object.freeze({
          get iBitRate() {
            rateReads++;
            if (i === size - 1) return 2000;
            return i % 2 === 0 ? -1 : 500;
          },
          sDisplayName: i === size - 1 ? "末档" : "其它",
        }),
      ),
    );
    request.mockResolvedValueOnce(mobile({ ...both, flv: broken, hls: { rateArray } }));
    const result = await getStream({
      ...options,
      formatPriorities: ["flv", "flv", "hls"],
      strictQuality: true,
    });
    expect(result.streams).toHaveLength(size / 2);
    expect(result.currentStream).toMatchObject({ source: "TX", name: "末档" });
    expect(invalidReads).toBe(1);
    expect(rateReads).toBe(size);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([410, 429])("录制前移动端返回 %i 时不使用随附线路，下次独立恢复", async (status) => {
    request
      .mockResolvedValueOnce(webResponse([hd]))
      .mockResolvedValueOnce({ ...mobile(both), status })
      .mockResolvedValueOnce(webResponse([hd]))
      .mockResolvedValueOnce(mobile({ baseSteamInfoList: [hlsLine], hls }));
    const { recorder, record, events } = recorderWithState("mp");
    const msg = "Unexpected resp, status is " + status;
    await expect(record()).rejects.toThrow(msg);
    expect(request).toHaveBeenCalledTimes(2);
    expect(createDownloader).not.toHaveBeenCalled();
    await expect(record()).rejects.toBe(boundary);
    expect(events()).toEqual([
      { state: "idle" },
      { state: "check-error", msg: "检查失败，" + msg },
      { state: "idle" },
      { state: "recording" },
    ]);
    expect(recorder.availableStreams).toEqual(["原画"]);
    expect(recorder.usedSource).toBe("TX");
    expect(request).toHaveBeenCalledTimes(4);
    expect(createDownloader).toHaveBeenCalledTimes(1);
    const url = new URL(createDownloader.mock.calls[0][1].url);
    expect(url.pathname).toBe("/alternate.m3u8");
    expect(url.searchParams.has("ratio")).toBe(false);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("下播状态即使仍有备用格式也不开始录制", async () => {
    const stale = mobile({ ...both, flv: null });
    stale.data.data.liveStatus = "OFF";
    request.mockResolvedValueOnce(webResponse([hd])).mockResolvedValueOnce(stale);
    const { record, events } = recorderWithState("mp");
    await expect(record()).rejects.toThrow("when living");
    expect(events().map((event) => event.state)).toEqual(["idle", "check-error"]);
    expect(createDownloader).not.toHaveBeenCalled();
  });

  it.each([null, undefined, [], "无效样例"])(
    "格式回退后直播信息损坏（样例 %#），固定提示且不进入录制",
    async (liveData) => {
      const { data } = mobile({ ...both, flv: null });
      const missing = { ...data.data, liveData };
      request
        .mockResolvedValueOnce(webResponse([hd]))
        .mockResolvedValueOnce({ status: 200, data: { data: missing } });
      const { record, events } = recorderWithState("mp");
      await expect(record()).rejects.toMatchObject({
        name: "Error",
        message: "虎牙移动端直播信息异常",
      });
      expect(events()).toEqual([
        { state: "idle" },
        { state: "check-error", msg: "检查失败，虎牙移动端直播信息异常" },
      ]);
      expect(request).toHaveBeenCalledTimes(2);
      expect(createDownloader).not.toHaveBeenCalled();
    },
  );
});
