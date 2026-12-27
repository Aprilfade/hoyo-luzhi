import { beforeEach, describe, expect, it, vi } from "vitest";
import { getStream } from "../src/stream.js";
import type {
  TikTokLiveRoom,
  TikTokPullData,
  TikTokResponse,
} from "../../StreamGet/src/tiktok/types.js";

// 保留本地解析器的格式排序、编码拼接和来源合并，替换所有外部入口。
const { fetchTikTokData } = vi.hoisted(() => ({ fetchTikTokData: vi.fn() }));
vi.mock("@bililive-tools/manager", () => ({ utils: {} }));
vi.mock("@bililive-tools/stream-get", () => import("../../StreamGet/src/tiktok/parser.js"));
vi.mock("../../StreamGet/src/http.js", () => ({ HttpClient: class {} }));
vi.mock("../../StreamGet/src/tiktok/api.js", () => ({
  fetchTikTokData,
  getTikTokLiveRoom: (response: TikTokResponse) => response.data,
}));

const options: Parameters<typeof getStream>[0] = {
  channelId: "sample",
  quality: "origin",
  codecName: "auto",
  api: "auto",
  formatPriorities: ["flv", "hls"],
  proxy: undefined,
  auth: undefined,
};
const flv = "https://media.invalid/live.flv";
const hls = "https://media.invalid/live.m3u8?only_audio=1";
const broken = "relative.flv";

function quality(flv: string, hls?: string, codec = "H264") {
  return { main: { flv, hls, sdk_params: JSON.stringify({ VCodec: codec }) } };
}

function streamData(data: TikTokPullData["data"]) {
  return { pull_data: { stream_data: JSON.stringify({ data }) } };
}

function mockRoom(liveRoom: TikTokLiveRoom) {
  fetchTikTokData.mockResolvedValueOnce({ data: { user: { status: 2 }, liveRoom } });
}

function mockCodecs(hevcUrl: string) {
  mockRoom({
    streamData: streamData({ origin: quality(flv) }),
    hevcStreamData: streamData({ origin: quality(hevcUrl, undefined, "H265") }),
  });
}

describe("TikTok 解析器到录制适配器的合成选流", () => {
  beforeEach(() => {
    fetchTikTokData.mockReset();
  });

  describe("画质名称与原始画质键", () => {
    function namedQuality(definition: string, codec = "H264") {
      const sdk = { definition, VCodec: codec };
      return { main: { flv, sdk_params: JSON.stringify(sdk) } };
    }

    it.each([
      ["空描述", "custom", "", "custom"],
      ["全角空白描述", "custom", "\u3000", "custom"],
      ["键与描述均为空", "", "", "未知画质"],
      ["键与描述均为空白", "  ", "\t ", "未知画质"],
      ["空键但有可读描述", "", "影院模式", "影院模式"],
      ["仅含零宽字符", "\u200b", "\u2060", "未知画质"],
      ["仅含控制字符", "extra", "\u0000", "extra"],
      ["含变体选择符的描述", "extra", "  影院 🎥\ufe0f  ", "影院 🎥\ufe0f"],
    ])("%s时为当前画质和列表提供可读名称", async (_, key, definition, expected) => {
      mockRoom({ streamData: streamData({ [key]: namedQuality(definition) }) });
      const result = await getStream(options);

      expect(result.currentStream.name).toBe(expected);
      expect(result.streams).toEqual([{ desc: expected }]);
      expect(result.sources[0].streams[0]).toMatchObject({ quality: key, qualityDesc: definition });
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it("跨画质选择 HEVC 不借用坏地址上的描述", async () => {
      const invalid = namedQuality("已失效");
      invalid.main.flv = broken;
      mockRoom({
        streamData: streamData({ origin: quality(flv), extra: invalid }),
        hevcStreamData: streamData({ extra: namedQuality("  ", "H265") }),
      });
      const result = await getStream({ ...options, codecName: "hevc_only" });

      expect(result.currentStream).toMatchObject({ name: "extra", url: flv + "?codec=H265" });
      expect(result.streams).toEqual([{ desc: "origin" }, { desc: "extra" }]);
      expect(result.sources[0].streams).toHaveLength(2);
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });
  });

  describe("画质展示与选择的边界", () => {
    it("同时缺失多个名称时按原始键顺序编号，同画质的双格式共用编号", async () => {
      const second = "https://media.invalid/second.flv";
      mockRoom({
        streamData: streamData({
          "": quality(flv, "https://media.invalid/first.m3u8"),
          hd: quality(flv),
          " ": quality(second),
        }),
      });
      const result = await getStream({ ...options, quality: " " });

      expect(result.currentStream.url).toBe(second + "?codec=H264");
      expect(result.sources[0].streams).toMatchObject([
        { quality: "" },
        { quality: "" },
        { quality: "hd" },
        { quality: " " },
      ]);
      expect(result.streams.map((item) => item.desc)).toEqual(["未知画质 1", "hd", "未知画质 2"]);
      expect(result.currentStream.name).toBe("未知画质 2");
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it("显示名称去掉外围空格，严格模式仍以原始键匹配", async () => {
      const key = "  Extra  ";
      const room = { streamData: streamData({ [key]: quality(flv) }) };
      mockRoom(room);
      mockRoom(room);

      const strict = { ...options, strictQuality: true };
      await expect(getStream({ ...strict, quality: "Extra" })).rejects.toThrow("strictQuality");
      const result = await getStream({ ...strict, quality: key });
      expect(result.currentStream.name).toBe("Extra");
      expect(result.streams).toEqual([{ desc: "Extra" }]);
      expect(result.sources[0].streams[0].quality).toBe(key);
      expect(fetchTikTokData).toHaveBeenCalledTimes(2);
    });

    it("兜底名称不能代替原始键通过严格画质检查", async () => {
      mockRoom({ streamData: streamData({ "": quality(flv) }) });
      await expect(
        getStream({ ...options, quality: "未知画质", strictQuality: true }),
      ).rejects.toThrow("strictQuality");
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it("已知画质保留当前中文名，列表仍使用平台原有描述", async () => {
      const main = { flv, sdk_params: JSON.stringify({ definition: "原生模式" }) };
      mockRoom({ streamData: streamData({ origin: { main }, hd: quality(flv) }) });
      const result = await getStream(options);

      expect(result.currentStream.name).toBe("原画");
      expect(result.streams).toEqual([{ desc: "原生模式" }, { desc: "hd" }]);
    });
  });

  describe("录制精确命中画质时区分视频与纯音频", () => {
    const recording = { ...options, forRecording: true };
    const audio = flv + "?only_audio=1";
    const video = "https://media.invalid/video.m3u8";

    it("严格画质下 FLV 是纯音频时，仍可选同档 HLS 视频并保留候选顺序", async () => {
      mockRoom({ streamData: streamData({ origin: quality(audio, video) }) });
      const result = await getStream({ ...recording, strictQuality: true });
      expect(result.currentStream).toMatchObject({ name: "原画", onlyAudio: false });
      expect(new URL(result.currentStream.url).pathname).toBe("/video.m3u8");
      expect(result.sources[0].streams).toMatchObject([{ format: "flv" }, { format: "hls" }]);
      expect(result.streams).toEqual([{ desc: "origin" }]);
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it("严格画质不把音频地址视为可用原画，也不降档", async () => {
      mockRoom({ streamData: streamData({ origin: quality(audio), hd: quality(flv) }) });
      const result = getStream({ ...recording, strictQuality: true });
      await expect(result).rejects.toThrow("strictQuality");
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["hevc", "原画", "H264"],
      ["hevc_only", "超清", "H265"],
    ] as const)("匹配编码的原画仅有音频时，%s 仍须选视频", async (codecName, name, codec) => {
      mockRoom({
        streamData: streamData({ origin: quality(flv) }),
        hevcStreamData: streamData({
          origin: quality(audio, undefined, "H265"),
          hd: quality(flv, undefined, "H265"),
        }),
      });
      const result = await getStream({ ...recording, codecName });
      expect(result.currentStream).toMatchObject({ name, onlyAudio: false });
      expect(new URL(result.currentStream.url).searchParams.get("codec")).toBe(codec);
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it("严格画质强制 AVC 时，只有纯音频 AVC 和视频 HEVC 就停止", async () => {
      mockRoom({
        streamData: streamData({ origin: quality(audio) }),
        hevcStreamData: streamData({ origin: quality(flv, undefined, "H265") }),
      });
      const opts = { ...recording, strictQuality: true, codecName: "avc_only" } as const;
      await expect(getStream(opts)).rejects.toThrow(/^未找到可用的录制流$/);
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it("同档均为视频时，即使指定了音频标记零值也按格式顺序录制", async () => {
      mockRoom({ streamData: streamData({ origin: quality(flv, video + "?only_audio=0") }) });
      const result = await getStream({ ...recording, formatPriorities: ["hls", "flv"] });
      expect(result.currentStream.onlyAudio).toBe(false);
      expect(new URL(result.currentStream.url).pathname).toBe("/video.m3u8");
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it("显式请求音频时允许严格匹配音频档，不强制改录视频", async () => {
      mockRoom({ streamData: streamData({ origin: quality(flv), ao: quality(audio) }) });
      const result = await getStream({ ...recording, quality: "ao", strictQuality: true });
      expect(result.currentStream).toMatchObject({ name: "音频流", onlyAudio: true });
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it("音频地址以外的同档候选缺字段或损坏时，不将其视为视频", async () => {
      mockRoom({
        streamData: streamData({ origin: quality(audio) }),
        hevcStreamData: streamData({ origin: quality(broken) }),
      });
      await expect(getStream(recording)).rejects.toThrow(/^未找到可用的录制流$/);
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });
  });

  describe("缺档回退时保留音视频类型", () => {
    it("原画缺失且音频档排在前面时，选用同一响应的超清视频", async () => {
      mockRoom({ streamData: streamData({ ao: quality(flv), hd: quality(flv) }) });
      const result = await getStream(options);
      expect(result.currentStream).toMatchObject({ name: "超清", onlyAudio: false });
      expect(result.streams).toEqual([{ desc: "ao" }, { desc: "hd" }]);
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it("原画损坏且超清 HLS 仅含音频时，保留同档 FLV 视频", async () => {
      mockRoom({ streamData: streamData({ origin: quality(broken), hd: quality(flv, hls) }) });
      const result = await getStream({ ...options, formatPriorities: ["hls", "flv"] });
      expect(result.currentStream).toMatchObject({ name: "超清", onlyAudio: false });
      expect(new URL(result.currentStream.url).pathname).toBe("/live.flv");
      expect(result.sources[0].streams).toMatchObject([{ format: "hls" }, { format: "flv" }]);
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it("音频档缺失时不将视频交给只请求音频的用户", async () => {
      mockRoom({ streamData: streamData({ hd: quality(flv) }) });
      await expect(getStream({ ...options, quality: "ao" })).rejects.toThrow(
        /^未找到可用的录制流$/,
      );
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it("严格模式下仍先报告请求的画质缺失", async () => {
      mockRoom({ streamData: streamData({ ao: quality(flv), hd: quality(flv) }) });
      await expect(getStream({ ...options, strictQuality: true })).rejects.toThrow("strictQuality");
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it("音频档缺失时允许回退到明确标记为纯音频的地址", async () => {
      mockRoom({ streamData: streamData({ hd: quality(flv, hls) }) });
      const result = await getStream({ ...options, quality: "ao" });
      expect(result.currentStream.onlyAudio).toBe(true);
      expect(result.currentStream.url).toContain("only_audio=1");
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it("音频档本身可以标明纯音频，无需地址重复标记", async () => {
      mockRoom({ streamData: streamData({ hd: quality(flv), ao: quality(flv) }) });
      const result = await getStream({ ...options, quality: "ao", strictQuality: true });
      expect(result.currentStream).toMatchObject({ name: "音频流", onlyAudio: true });
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it.each(["auto", "avc_only", "hevc_only"] as const)(
      "缺档且仅有不同编码的纯音频时，视频请求不能改录音频（%s）",
      async (codecName) => {
        mockRoom({
          streamData: streamData({ ao: quality(flv) }),
          hevcStreamData: streamData({ hd: quality(hls, undefined, "H265") }),
        });
        await expect(getStream({ ...options, codecName })).rejects.toThrow(/^未找到可用的录制流$/);
        expect(fetchTikTokData).toHaveBeenCalledTimes(1);
      },
    );

    it("缺档时只启用的格式仅含音频，不能私自打开另一格式的视频", async () => {
      mockRoom({ streamData: streamData({ hd: quality(flv, hls) }) });
      await expect(getStream({ ...options, formatPriorities: ["hls"] })).rejects.toThrow(
        /^未找到可用的录制流$/,
      );
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["hevc", "超清", "H264"],
      ["hevc_only", "高清", "H265"],
    ] as const)("缺档时 %s 跳过同档的纯音频编码，保留画质顺序", async (codecName, name, codec) => {
      mockRoom({
        streamData: streamData({ ao: quality(flv), hd: quality(flv) }),
        hevcStreamData: streamData({
          hd: quality(hls, undefined, "H265"),
          sd: quality(flv, undefined, "H265"),
        }),
      });
      const result = await getStream({ ...options, codecName });
      expect(result.currentStream).toMatchObject({ name, onlyAudio: false });
      expect(new URL(result.currentStream.url).searchParams.get("codec")).toBe(codec);
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it("备用档位含双编码视频时，仍采用用户偏好编码", async () => {
      mockRoom({
        streamData: streamData({ ao: quality(flv), hd: quality(flv) }),
        hevcStreamData: streamData({ hd: quality(flv, undefined, "H265") }),
      });
      const result = await getStream({ ...options, codecName: "hevc" });
      expect(result.currentStream).toMatchObject({ name: "超清", onlyAudio: false });
      expect(new URL(result.currentStream.url).searchParams.get("codec")).toBe("H265");
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it("缺少音频档时强制 HEVC 只可命中带纯音频标记的 HEVC", async () => {
      mockRoom({
        streamData: streamData({ hd: quality(hls) }),
        hevcStreamData: streamData({ sd: quality(flv, hls, "H265") }),
      });
      const result = await getStream({ ...options, quality: "ao", codecName: "hevc_only" });
      expect(result.currentStream.onlyAudio).toBe(true);
      expect(new URL(result.currentStream.url).searchParams.get("codec")).toBe("H265");
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it("首档为无名视频时仍可按强制编码选取，保留原有兜底名称", async () => {
      mockRoom({ hevcStreamData: streamData({ "": quality(flv, undefined, "H265") }) });
      const result = await getStream({ ...options, codecName: "hevc_only" });
      expect(result.currentStream).toMatchObject({ name: "未知画质", onlyAudio: false });
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });
  });

  describe("强制编码与画质回退", () => {
    function mockSplitQualities() {
      mockRoom({
        streamData: streamData({ origin: quality(flv) }),
        hevcStreamData: streamData({ hd: quality(flv, undefined, "H265") }),
      });
    }

    it("非严格原画只有 AVC 时，强制 HEVC 可选同一响应中的超清", async () => {
      mockSplitQualities();
      const result = await getStream({ ...options, codecName: "hevc_only", strictQuality: false });
      expect(result.currentStream).toMatchObject({ name: "超清", url: flv + "?codec=H265" });
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it("请求的画质不存在时，在满足强制编码的流中回退", async () => {
      mockSplitQualities();
      const result = await getStream({ ...options, quality: "uhd", codecName: "hevc_only" });
      expect(result.currentStream).toMatchObject({ name: "超清", url: flv + "?codec=H265" });
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it("非严格超清只有 HEVC 时，强制 AVC 可选原画", async () => {
      mockSplitQualities();
      const result = await getStream({ ...options, quality: "hd", codecName: "avc_only" });
      expect(result.currentStream).toMatchObject({ name: "原画", url: flv + "?codec=H264" });
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it("严格原画不允许改选其他画质的 HEVC", async () => {
      mockSplitQualities();
      await expect(
        getStream({ ...options, codecName: "hevc_only", strictQuality: true }),
      ).rejects.toThrow("未找到可用的录制流");
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it("仅偏好 HEVC 时仍优先所选画质的 AVC", async () => {
      mockSplitQualities();
      const result = await getStream({ ...options, codecName: "hevc" });
      expect(result.currentStream).toMatchObject({ name: "原画", url: flv + "?codec=H264" });
    });

    it("所选画质也有强制编码时，优先原画而非排在前面的超清", async () => {
      mockRoom({
        streamData: streamData({ origin: quality(flv) }),
        hevcStreamData: streamData({
          hd: quality(flv, undefined, "H265"),
          origin: quality(flv, undefined, "H265"),
        }),
      });
      const result = await getStream({ ...options, codecName: "hevc_only" });
      expect(result.currentStream).toMatchObject({ name: "原画", url: flv + "?codec=H265" });
    });

    it("跨画质时跳过坏地址，保留可用画质顺序、HLS 优先和原始列表", async () => {
      const video = "https://media.invalid/backup.m3u8?line=2";
      mockRoom({
        streamData: streamData({ origin: quality(flv) }),
        hevcStreamData: streamData({
          uhd: quality(broken, undefined, "H265"),
          hd: quality(flv, video, "H265"),
          sd: quality(flv, undefined, "H265"),
        }),
      });
      const result = await getStream({
        ...options,
        codecName: "hevc_only",
        formatPriorities: ["hls", "flv"],
      });
      expect(result.currentStream).toMatchObject({
        name: "超清",
        url: video + "&codec=H265",
        onlyAudio: false,
      });
      expect(result.streams).toEqual([{ desc: "origin" }, { desc: "hd" }, { desc: "sd" }]);
      expect(result.sources[0].streams).toHaveLength(4);
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it("严格画质不存在时保留严格模式错误", async () => {
      mockSplitQualities();
      await expect(
        getStream({ ...options, quality: "uhd", codecName: "hevc_only", strictQuality: true }),
      ).rejects.toThrow("strictQuality");
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it("其他画质仅有未启用的格式时仍然失败", async () => {
      mockRoom({
        streamData: streamData({ origin: quality(flv) }),
        hevcStreamData: streamData({
          hd: quality(broken, "https://media.invalid/hd.m3u8", "H265"),
        }),
      });
      await expect(
        getStream({ ...options, codecName: "hevc_only", formatPriorities: ["flv"] }),
      ).rejects.toThrow("未找到可用的录制流");
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["音频画质", "ao", flv],
      ["音频地址", "sd", hls],
      ["空白画质", "   ", flv],
    ] as const)("视频回退不选择%s", async (_, key, url) => {
      mockRoom({
        streamData: streamData({ origin: quality(flv) }),
        hevcStreamData: streamData({ [key]: quality(url, undefined, "H265") }),
      });
      await expect(getStream({ ...options, codecName: "hevc_only" })).rejects.toThrow(
        "未找到可用的录制流",
      );
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it("音频画质缺少强制编码时不改录视频", async () => {
      mockRoom({
        streamData: streamData({ ao: quality(flv) }),
        hevcStreamData: streamData({ hd: quality(flv, undefined, "H265") }),
      });
      await expect(
        getStream({ ...options, quality: "ao", codecName: "hevc_only" }),
      ).rejects.toThrow("未找到可用的录制流");
    });
  });

  describe("同一响应中的独立流数据", () => {
    const damaged = { pull_data: { stream_data: "synthetic-invalid-json" } };
    const avc = streamData({ origin: quality(flv) });
    const hevc = streamData({ origin: quality(flv, undefined, "H265") });

    it("普通流数据损坏时使用同一响应中的 HEVC", async () => {
      mockRoom({ streamData: damaged, hevcStreamData: hevc });

      const result = await getStream(options);

      expect(result.currentStream.url).toBe(flv + "?codec=H265");
      expect(result.sources[0].streams).toHaveLength(1);
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it("后面的 HEVC 数据损坏时保留已解析的 AVC", async () => {
      mockRoom({ streamData: avc, hevcStreamData: damaged });

      const result = await getStream({ ...options, codecName: "hevc" });

      expect(result.currentStream.url).toBe(flv + "?codec=H264");
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it("流数据全部损坏时保留解析错误类别，不回显输入内容", async () => {
      mockRoom({ streamData: damaged, hevcStreamData: damaged });

      await expect(getStream(options)).rejects.toMatchObject({
        code: "PARSE_ERROR",
        platform: "tiktok",
        message: "解析错误: 解析 TikTok 流数据失败",
      });
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it("缺少可用 HEVC 时强制编码仍须失败", async () => {
      mockRoom({ streamData: avc, hevcStreamData: damaged });

      await expect(getStream({ ...options, codecName: "hevc_only" })).rejects.toThrow(
        "未找到可用的录制流",
      );
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it.each(["null", "[]", '{"data":42}'])("跳过结构异常的流数据 %s", async (value) => {
      mockRoom({ streamData: { pull_data: { stream_data: value } }, hevcStreamData: hevc });

      const result = await getStream(options);

      expect(result.currentStream.url).toBe(flv + "?codec=H265");
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["空画质条目", null],
      ["参数解析为空", { main: { flv, sdk_params: "null" } }],
      ["参数不是对象", { main: { flv, sdk_params: "[]" } }],
      ["参数损坏", { main: { flv, sdk_params: "{" } }],
    ] as const)("同组有%s时仍能选中后续有效画质", async (_, invalid) => {
      const data = { origin: invalid, sd: quality(flv) };
      mockRoom({ streamData: { pull_data: { stream_data: JSON.stringify({ data }) } } });

      const result = await getStream(options);

      expect(result.currentStream.name).toBe("高清");
      expect(result.streams).toEqual([{ desc: "sd" }]);
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it("分辨率类型错误时仍保留同码率的有效画质", async () => {
      const sd = { main: { flv, sdk_params: JSON.stringify({ resolution: 720 }) } };
      mockRoom({ streamData: streamData({ sd, origin: quality(flv) }) });

      const result = await getStream({ ...options, strictQuality: true });

      expect(result.currentStream.name).toBe("原画");
      expect(result.streams).toHaveLength(2);
    });

    it("非字符串 FLV 地址不能在追加编码时变成可选流", async () => {
      const main = { flv: [flv], hls, sdk_params: JSON.stringify({ VCodec: "H264" }) };
      const data = { origin: { main } };
      mockRoom({ streamData: { pull_data: { stream_data: JSON.stringify({ data }) } } });

      const result = await getStream(options);

      expect(result.currentStream.url).toBe(hls + "&codec=H264");
      expect(result.sources[0].streams).toHaveLength(1);
    });

    it("主组损坏时仍拒绝将备用低画质用于严格原画", async () => {
      mockRoom({
        streamData: damaged,
        hevcStreamData: streamData({ sd: quality(flv, undefined, "H265") }),
      });

      await expect(getStream({ ...options, strictQuality: true })).rejects.toThrow("strictQuality");
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it("两组均为空时保留既有无流提示", async () => {
      mockRoom({ streamData: streamData({}), hevcStreamData: streamData({}) });

      await expect(getStream(options)).rejects.toThrow("没有可用的 TikTok 直播流");
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it("编码字段含孤立代理码元时不阻断有效 HEVC", async () => {
      mockRoom({
        streamData: streamData({ origin: quality(flv, undefined, String.fromCharCode(0xd800)) }),
        hevcStreamData: hevc,
      });

      const result = await getStream({ ...options, codecName: "hevc_only" });

      expect(result.currentStream.url).toBe(flv + "?codec=H265");
      expect(result.sources[0].streams[0]).toMatchObject({ codec: "", url: flv });
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it("保留数字与字符串码率排序，同码率优先高分辨率，异常码率排在最后", async () => {
      function entry(vbitrate: string | number, resolution: string) {
        return { main: { flv, sdk_params: JSON.stringify({ vbitrate, resolution }) } };
      }
      mockRoom({
        streamData: streamData({
          ld: entry("invalid", "320x180"),
          sd: entry(800, "640x360"),
          hd: entry("1600", "1280x720"),
          uhd: entry(1600, "1920x1080"),
        }),
      });

      const result = await getStream(options);

      expect(result.currentStream.name).toBe("蓝光");
      expect(result.streams.map((item) => item.desc)).toEqual(["uhd", "hd", "sd", "ld"]);
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });

    it("一组损坏而另一组没有已启用格式时保留解析错误", async () => {
      mockRoom({ streamData: damaged, hevcStreamData: hevc });

      await expect(getStream({ ...options, formatPriorities: ["hls"] })).rejects.toMatchObject({
        code: "PARSE_ERROR",
        message: "解析错误: 解析 TikTok 流数据失败",
      });
      expect(fetchTikTokData).toHaveBeenCalledTimes(1);
    });
  });

  it("FLV 地址损坏时选同画质 HLS，保留音频参数与解析器追加的编码", async () => {
    mockRoom({ streamData: streamData({ origin: quality(broken, hls) }) });

    const result = await getStream(options);

    expect(result.currentStream).toEqual({
      source: "自动",
      name: "原画",
      url: hls + "&codec=H264",
      onlyAudio: true,
    });
    expect(result.sources[0].streams).toHaveLength(1);
    expect(fetchTikTokData).toHaveBeenCalledTimes(1);
  });

  it("仅启用 FLV 时不会越过用户设置启用 HLS", async () => {
    mockRoom({ streamData: streamData({ origin: quality(broken, hls) }) });

    await expect(getStream({ ...options, formatPriorities: ["flv"] })).rejects.toThrow(
      "没有可用的 TikTok 直播流",
    );
    expect(fetchTikTokData).toHaveBeenCalledTimes(1);
  });

  it("双格式均有效时保留 HLS 优先级和去重后的画质列表", async () => {
    mockRoom({ streamData: streamData({ origin: quality(flv, hls) }) });

    const result = await getStream({ ...options, formatPriorities: ["hls", "flv"] });

    expect(result.currentStream.url).toBe(hls + "&codec=H264");
    expect(result.sources[0].streams).toMatchObject([{ format: "hls" }, { format: "flv" }]);
    expect(result.streams).toEqual([{ desc: "origin" }]);
  });

  it("原画地址无效时，普通模式只展示并选用仍可用的画质", async () => {
    mockRoom({ streamData: streamData({ origin: quality(broken), sd: quality(flv) }) });

    const result = await getStream(options);

    expect(result.streams).toEqual([{ desc: "sd" }]);
    expect(result.currentStream).toMatchObject({
      name: "高清",
      url: flv + "?codec=H264",
      onlyAudio: false,
    });
  });

  it("严格画质不把损坏的原画地址视为可用，也不自动降级", async () => {
    mockRoom({ streamData: streamData({ origin: quality(broken), sd: quality(flv) }) });

    await expect(getStream({ ...options, strictQuality: true })).rejects.toThrow("strictQuality");
    expect(fetchTikTokData).toHaveBeenCalledTimes(1);
  });

  it("仅偏好 HEVC 时忽略损坏的 HEVC 地址，保留同画质 AVC", async () => {
    mockCodecs(broken);

    const result = await getStream({ ...options, codecName: "hevc" });

    expect(result.currentStream.url).toBe(flv + "?codec=H264");
  });

  it("强制 HEVC 时不回退到 AVC", async () => {
    mockCodecs(broken);

    await expect(getStream({ ...options, codecName: "hevc_only" })).rejects.toThrow(
      "未找到可用的录制流",
    );
    expect(fetchTikTokData).toHaveBeenCalledTimes(1);
  });

  it("同画质双编码有效时仍能强制选择 HEVC", async () => {
    mockCodecs(flv);

    const result = await getStream({ ...options, codecName: "hevc_only" });

    expect(result.currentStream.url).toBe(flv + "?codec=H265");
    expect(result.streams).toHaveLength(1);
  });
});
