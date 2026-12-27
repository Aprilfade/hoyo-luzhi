import { beforeEach, describe, expect, it, vi } from "vitest";
import { provider } from "../src/index.js";
import { TikTokParser } from "../../StreamGet/src/tiktok/parser.js";
import type { TikTokLiveRoom, TikTokResponse } from "../../StreamGet/src/tiktok/types.js";

// 保留解析和录制前检查，所有外部入口都用内存替身。
const { fetchTikTokData, createDownloader } = vi.hoisted(() => ({
  fetchTikTokData: vi.fn(),
  createDownloader: vi.fn(),
}));
vi.mock("@bililive-tools/stream-get", () => import("../../StreamGet/src/tiktok/parser.js"));
vi.mock("@bililive-tools/manager", () => ({
  createDownloader,
  utils: {
    singleton: <T>(fn: T) => fn,
    md5: () => "synthetic-live",
    checkTitleKeywordsBeforeRecord: () => false,
    shouldUseStrictQuality: () => false,
  },
}));
vi.mock("../src/danma.js", () => ({ default: class {} }));
vi.mock("../../StreamGet/src/http.js", () => ({ HttpClient: class {} }));
vi.mock("../../StreamGet/src/tiktok/api.js", () => ({
  fetchTikTokData,
  getTikTokLiveRoom: (response: TikTokResponse) =>
    response.LiveRoom?.liveRoomUserInfo ?? response.data,
}));

const flv = "https://media.invalid/sample.flv";
const boundary = new Error("模拟下载器边界");

function group(codec: string, url = flv, key = "origin") {
  const main = { flv: url, sdk_params: JSON.stringify({ VCodec: codec }) };
  const data = { [key]: { main } };
  return { pull_data: { stream_data: JSON.stringify({ data }) } };
}

const hevcRoom = { hevcStreamData: group("H265") };

function response(liveRoom: TikTokLiveRoom, status: number | string = 2) {
  return { data: { user: { status }, liveRoom } };
}

function makeRecorder() {
  const recorder = provider.createRecorder({
    id: "sample",
    channelId: "sample",
    quality: "origin",
    streamPriorities: [],
    sourcePriorities: [],
    disableProvideCommentsWhenRecording: true,
  });
  return Object.assign(recorder, { cache: new Map() });
}

describe("TikTok 开播状态与可用流", () => {
  beforeEach(() => {
    fetchTikTokData.mockReset();
    createDownloader.mockReset().mockImplementation(() => {
      throw boundary;
    });
  });

  it("同一次解析已有独立 HEVC 流时也应显示开播", async () => {
    fetchTikTokData.mockResolvedValueOnce(response(hevcRoom));
    const result = await new TikTokParser().parse("sample");

    expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    expect(result.sources[0].streams[0]).toMatchObject({ codec: "H265", url: flv + "?codec=H265" });
    expect(result.liveInfo.living).toBe(true);
    expect(result.liveInfo.raw).toBeUndefined();
  });

  it("普通流单独返回时仍然开播", async () => {
    fetchTikTokData.mockResolvedValueOnce(response({ streamData: group("H264") }));
    const result = await new TikTokParser().parse("sample");

    expect(result.liveInfo.living).toBe(true);
    expect(result.sources[0].streams[0].codec).toBe("H264");
  });

  it.each([
    ["下播", { status: 4 }],
    ["缺少状态", {}],
    ["状态不可识别", { status: "unknown" }],
  ] as const)("%s时残留 HEVC 数据不产生直播状态或候选流", async (_, user) => {
    fetchTikTokData.mockResolvedValueOnce({ data: { user, liveRoom: hevcRoom } });
    const result = await new TikTokParser().parse("sample");

    expect(result.liveInfo.living).toBe(false);
    expect(result.sources).toEqual([]);
    expect(fetchTikTokData).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["没有流组", {}],
    ["缺少 HEVC 拉流字段", { hevcStreamData: {} }],
    ["缺少 HEVC 流数据", { hevcStreamData: { pull_data: {} } }],
    ["HEVC 流数据为空白", { hevcStreamData: { pull_data: { stream_data: "  " } } }],
    ["HEVC 流数据类型错误", { hevcStreamData: { pull_data: { stream_data: 42 } } }],
  ] as const)("%s时保持未开播，不额外取流", async (_, liveRoom) => {
    fetchTikTokData.mockResolvedValueOnce({ data: { user: { status: 2 }, liveRoom } });
    const recorder = makeRecorder();

    expect(await recorder.checkLiveStatusAndRecord({ getSavePath: vi.fn() })).toBeNull();
    expect(recorder.liveInfo?.living).toBe(false);
    expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    expect(createDownloader).not.toHaveBeenCalled();
  });

  it("网页结构只有 HEVC 时，字符串开播状态也能被录制器识别", async () => {
    const { data } = response(hevcRoom, "2");
    fetchTikTokData.mockResolvedValueOnce({ LiveRoom: { liveRoomUserInfo: data } });
    const info = await makeRecorder().getLiveInfo();

    expect(info.living).toBe(true);
    expect(fetchTikTokData).toHaveBeenCalledTimes(1);
  });

  it("只查状态时跳过下播和已有普通流的 HEVC 数据，独立 HEVC 仅读一次", async () => {
    const read = vi.fn(() => hevcRoom.hevcStreamData.pull_data.stream_data);
    const pullData = Object.freeze({
      get stream_data() {
        return read();
      },
    });
    const room = { hevcStreamData: { pull_data: pullData } };
    fetchTikTokData
      .mockResolvedValueOnce(response(room, 4))
      .mockResolvedValueOnce(response({ ...room, streamData: {} }))
      .mockResolvedValueOnce(response(room));
    const parser = new TikTokParser();

    expect((await parser.getRoomInfo("sample")).living).toBe(false);
    expect((await parser.getRoomInfo("sample")).living).toBe(true);
    expect(read).not.toHaveBeenCalled();
    expect((await parser.getRoomInfo("sample")).living).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
    expect(fetchTikTokData).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["仅返回 HEVC 组", hevcRoom, "H265"],
    ["双组都有原画", { streamData: group("H264"), ...hevcRoom }, "H264"],
  ] as const)("%s时录制检查将选中的原画交给下载器", async (_, room, codec) => {
    fetchTikTokData.mockResolvedValue(response(room));
    const recorder = makeRecorder();

    const recording = recorder.checkLiveStatusAndRecord({ getSavePath: vi.fn() });
    await expect(recording).rejects.toBe(boundary);
    expect(fetchTikTokData).toHaveBeenCalledTimes(2);
    expect(createDownloader).toHaveBeenCalledTimes(1);
    expect(createDownloader.mock.calls[0][1].url).toBe(flv + "?codec=" + codec);
    expect(recorder.usedStream).toBe("原画");
  });

  it.each([
    ["画质表为空", '{"data":{}}', "没有可用的 TikTok 直播流"],
    ["流数据损坏", "synthetic-invalid-json", "解析错误: 解析 TikTok 流数据失败"],
  ])("仅有 HEVC 且%s时，取流给出可读错误并且不回显输入", async (_, data, message) => {
    const liveRoom = { hevcStreamData: { pull_data: { stream_data: data } } };
    fetchTikTokData.mockResolvedValue(response(liveRoom));
    const recorder = makeRecorder();
    const state = vi.fn();
    recorder.on("stateChange", state);

    const recording = recorder.checkLiveStatusAndRecord({ getSavePath: vi.fn() });
    await expect(recording).rejects.toMatchObject({ message });
    expect(state).toHaveBeenLastCalledWith({ state: "check-error", msg: "检查失败，" + message });
    expect(fetchTikTokData).toHaveBeenCalledTimes(2);
    expect(createDownloader).not.toHaveBeenCalled();
  });

  it.each([
    ["仅启用 HLS", { formatPriorities: ["hls"] }, "没有可用的 TikTok 直播流"],
    ["强制 AVC", { codecName: "avc_only" }, "未找到可用的录制流"],
  ] as const)("仅有 HEVC 的 FLV 时仍遵守%s的设置", async (_, options, message) => {
    fetchTikTokData.mockResolvedValue(response(hevcRoom));
    const recorder = Object.assign(makeRecorder(), options);
    const recording = recorder.checkLiveStatusAndRecord({ getSavePath: vi.fn() });

    await expect(recording).rejects.toThrow(message);
    expect(fetchTikTokData).toHaveBeenCalledTimes(2);
    expect(createDownloader).not.toHaveBeenCalled();
  });

  it("独立 HEVC 画质无名称时，观看、录制和画质列表都给出可读提示", async () => {
    const main = { flv, sdk_params: JSON.stringify({ VCodec: "H265", definition: " " }) };
    const data = { "": { main } };
    const hevcStreamData = { pull_data: { stream_data: JSON.stringify({ data }) } };
    fetchTikTokData.mockResolvedValue(response({ hevcStreamData }));
    const recorder = makeRecorder();

    const watching = await recorder.getStream();
    const recording = recorder.checkLiveStatusAndRecord({ getSavePath: vi.fn() });
    await expect(recording).rejects.toBe(boundary);
    expect(fetchTikTokData).toHaveBeenCalledTimes(3);
    expect(createDownloader).toHaveBeenCalledTimes(1);
    expect(createDownloader.mock.calls[0][1].url).toBe(flv + "?codec=H265");
    expect([watching.name, recorder.usedStream, ...recorder.availableStreams]).toEqual([
      "未知画质",
      "未知画质",
      "未知画质",
    ]);
  });

  it("缺档回退时观看和录制均跳过首组纯音频，使用备用视频", async () => {
    const room = {
      streamData: group("H264", flv + "?only_audio=1", "hd"),
      hevcStreamData: group("H265", "https://media.invalid/video.flv", "sd"),
    };
    fetchTikTokData.mockResolvedValue(response(room));
    const recorder = makeRecorder();
    const watching = await recorder.getStream();
    const recording = recorder.checkLiveStatusAndRecord({ getSavePath: vi.fn() });
    await expect(recording).rejects.toBe(boundary);
    expect(fetchTikTokData).toHaveBeenCalledTimes(3);
    expect(createDownloader).toHaveBeenCalledTimes(1);
    const download = createDownloader.mock.calls[0][1];
    expect(download.onlyAudio).toBe(false);
    expect(new URL(download.url).pathname).toBe("/video.flv");
    expect(watching).toMatchObject({ url: download.url, name: "高清", onlyAudio: false });
    expect(recorder.usedStream).toBe("高清");
    expect(recorder.availableStreams).toEqual(["hd", "sd"]);
  });

  it.each([
    ["视频", "origin", group("H264", flv, "ao")],
    ["音频", "ao", group("H264")],
  ] as const)("缺档回退时没有匹配的%s流，不进入录制状态", async (_, requested, streamData) => {
    fetchTikTokData.mockResolvedValue(response({ streamData }));
    const recorder = Object.assign(makeRecorder(), { quality: requested });
    const state = vi.fn();
    recorder.on("stateChange", state);
    const recording = recorder.checkLiveStatusAndRecord({ getSavePath: vi.fn() });
    await expect(recording).rejects.toThrow(/^未找到可用的录制流$/);
    expect(state.mock.calls.map(([event]) => event)).toEqual([
      { state: "idle" },
      { state: "check-error", msg: "检查失败，未找到可用的录制流" },
    ]);
    expect(fetchTikTokData).toHaveBeenCalledTimes(2);
    expect(createDownloader).not.toHaveBeenCalled();
  });

  it("音频档缺失时观看和录制均标明音频流，保留来源中的原始档位", async () => {
    const room = { streamData: group("H264", flv + "?only_audio=1", "hd") };
    fetchTikTokData.mockResolvedValue(response(room));
    const recorder = Object.assign(makeRecorder(), { quality: "ao" });
    const watching = await recorder.getStream();
    const recording = recorder.checkLiveStatusAndRecord({ getSavePath: vi.fn() });
    await expect(recording).rejects.toBe(boundary);
    expect(fetchTikTokData).toHaveBeenCalledTimes(3);
    expect(createDownloader).toHaveBeenCalledTimes(1);
    expect(createDownloader.mock.calls[0][1]).toMatchObject({ url: watching.url, onlyAudio: true });
    expect(watching).toMatchObject({ name: "音频流", onlyAudio: true });
    expect(recorder.usedStream).toBe("音频流");
    expect(recorder.availableStreams).toEqual(["hd"]);
  });

  it("仅请求音频时不在档位消失后复用旧地址，独立恢复仍标记为纯音频", async () => {
    const oldRoom = response({ streamData: group("H264", flv, "ao") });
    const fresh = "https://media.invalid/new-audio.flv";
    const nextRoom = response({ streamData: group("H264", fresh, "ao") });
    fetchTikTokData
      .mockResolvedValueOnce(oldRoom)
      .mockResolvedValueOnce(response(hevcRoom))
      .mockResolvedValue(nextRoom);
    const recorder = Object.assign(makeRecorder(), { quality: "ao" });
    const record = () => recorder.checkLiveStatusAndRecord({ getSavePath: vi.fn() });
    await expect(record()).rejects.toThrow(/^未找到可用的录制流$/);
    expect(createDownloader).not.toHaveBeenCalled();
    expect(fetchTikTokData).toHaveBeenCalledTimes(2);
    await expect(record()).rejects.toBe(boundary);
    expect(fetchTikTokData).toHaveBeenCalledTimes(4);
    expect(createDownloader).toHaveBeenCalledTimes(1);
    expect(recorder.usedStream).toBe("音频流");
    const download = createDownloader.mock.calls[0][1];
    expect(download.onlyAudio).toBe(true);
    expect(new URL(download.url).pathname).toBe("/new-audio.flv");
  });

  describe("视频档位中的纯音频地址", () => {
    const audioUrl = "https://media.invalid/audio.m3u8?only_audio=1";
    const main = { flv, hls: audioUrl, sdk_params: JSON.stringify({ VCodec: "H264" }) };
    const data = { origin: { main } };
    const both = { streamData: { pull_data: { stream_data: JSON.stringify({ data }) } } };
    const audio = { streamData: group("H264", flv + "?only_audio=1") };

    it("同档 HLS 纯音频优先时，观看保留格式偏好，录制选择 FLV 视频", async () => {
      fetchTikTokData.mockResolvedValue(response(both));
      const recorder = Object.assign(makeRecorder(), { formatPriorities: ["hls", "flv"] });
      const watching = await recorder.getStream();
      expect(watching.onlyAudio).toBe(true);
      expect(new URL(watching.url).pathname).toBe("/audio.m3u8");
      const recording = recorder.checkLiveStatusAndRecord({ getSavePath: vi.fn() });
      await expect(recording).rejects.toBe(boundary);
      expect(fetchTikTokData).toHaveBeenCalledTimes(3);
      expect(createDownloader).toHaveBeenCalledTimes(1);
      const download = createDownloader.mock.calls[0][1];
      expect(download.onlyAudio).toBe(false);
      expect(new URL(download.url).pathname).toBe("/sample.flv");
      expect(recorder.usedStream).toBe("原画");
      expect(recorder.availableStreams).toEqual(["origin"]);
    });

    it.each([
      ["仅启用纯音频格式", both, ["hls"]],
      ["仅剩纯音频地址", audio, ["flv", "hls"]],
    ] as const)("%s时不进入录制，也不在状态中回显地址", async (_, room, formats) => {
      fetchTikTokData.mockResolvedValue(response(room));
      const recorder = Object.assign(makeRecorder(), { formatPriorities: [...formats] });
      const state = vi.fn();
      recorder.on("stateChange", state);
      const recording = recorder.checkLiveStatusAndRecord({ getSavePath: vi.fn() });
      await expect(recording).rejects.toThrow(/^未找到可用的录制流$/);
      expect(state.mock.calls.map(([event]) => event)).toEqual([
        { state: "idle" },
        { state: "check-error", msg: "检查失败，未找到可用的录制流" },
      ]);
      expect(fetchTikTokData).toHaveBeenCalledTimes(2);
      expect(createDownloader).not.toHaveBeenCalled();
    });

    it.each([410, 429])("二次查询遇到 %i 后仅录制独立恢复时的同档新视频", async (status) => {
      const fresh = "https://media.invalid/fresh.flv";
      const next = { ...audio, hevcStreamData: group("H265", fresh) };
      fetchTikTokData
        .mockResolvedValueOnce(response(both))
        .mockRejectedValueOnce(Object.assign(new Error("模拟查询失败"), { status }))
        .mockResolvedValue(response(next));
      const recorder = makeRecorder();
      const record = () => recorder.checkLiveStatusAndRecord({ getSavePath: vi.fn() });
      await expect(record()).rejects.toMatchObject({ code: "PARSE_ERROR" });
      expect(fetchTikTokData).toHaveBeenCalledTimes(2);
      expect(createDownloader).not.toHaveBeenCalled();
      await expect(record()).rejects.toBe(boundary);
      expect(fetchTikTokData).toHaveBeenCalledTimes(4);
      expect(createDownloader).toHaveBeenCalledTimes(1);
      const download = createDownloader.mock.calls[0][1];
      expect(download.onlyAudio).toBe(false);
      expect(new URL(download.url).pathname).toBe("/fresh.flv");
    });

    it("原画只剩纯音频时，非严格录制使用备用编码组的超清视频", async () => {
      const room = { ...audio, hevcStreamData: group("H265", flv, "hd") };
      fetchTikTokData.mockResolvedValue(response(room));
      const recorder = makeRecorder();
      const recording = recorder.checkLiveStatusAndRecord({ getSavePath: vi.fn() });
      await expect(recording).rejects.toBe(boundary);
      expect(recorder.usedStream).toBe("超清");
      expect(recorder.availableStreams).toEqual(["origin", "hd"]);
      expect(createDownloader.mock.calls[0][1].onlyAudio).toBe(false);
      expect(fetchTikTokData).toHaveBeenCalledTimes(2);
    });
  });

  it("状态检查后已下播时不使用残留的 HEVC 地址", async () => {
    fetchTikTokData
      .mockResolvedValueOnce(response(hevcRoom))
      .mockResolvedValueOnce(response(hevcRoom, "4"));
    const recording = makeRecorder().checkLiveStatusAndRecord({ getSavePath: vi.fn() });

    await expect(recording).rejects.toThrow("没有可用的 TikTok 直播流");
    expect(fetchTikTokData).toHaveBeenCalledTimes(2);
    expect(createDownloader).not.toHaveBeenCalled();
  });

  it.each([
    [410, "地址过期"],
    [429, "请求限流"],
  ] as const)("开播后取流遇到 %i 时不重试，下次录制只用新地址", async (status, message) => {
    const fresh = "https://media.invalid/fresh.flv";
    fetchTikTokData
      .mockResolvedValueOnce(response(hevcRoom))
      .mockRejectedValueOnce(Object.assign(new Error(message), { status }))
      .mockResolvedValue(response({ hevcStreamData: group("H265", fresh) }));
    const recorder = makeRecorder();
    const record = () => recorder.checkLiveStatusAndRecord({ getSavePath: vi.fn() });

    await expect(record()).rejects.toMatchObject({
      code: "PARSE_ERROR",
      message: "解析错误: 获取流地址失败: " + message,
    });
    expect(fetchTikTokData).toHaveBeenCalledTimes(2);
    expect(createDownloader).not.toHaveBeenCalled();

    await expect(record()).rejects.toBe(boundary);
    expect(fetchTikTokData).toHaveBeenCalledTimes(4);
    expect(createDownloader).toHaveBeenCalledTimes(1);
    expect(createDownloader.mock.calls[0][1].url).toBe(fresh + "?codec=H265");
  });
});
