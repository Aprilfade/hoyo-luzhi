import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getStream } from "../src/stream.js";
import { provider } from "../src/index.js";
import { DouyuParser } from "../../StreamGet/src/douyu/parser.js";

// 保留斗鱼选流、响应解析和录制前检查，所有外部入口均使用内存替身。
const { legacy, modern, room, createDownloader } = vi.hoisted(() => ({
  legacy: vi.fn(),
  modern: vi.fn(),
  room: vi.fn(),
  createDownloader: vi.fn(),
}));
vi.mock("@bililive-tools/manager", () => ({
  DouyuQualities: [0, 4],
  createDownloader,
  utils: {
    singleton: <T>(fn: T) => fn,
    md5: () => "synthetic-live",
    checkTitleKeywordsBeforeRecord: () => false,
    shouldUseStrictQuality: () => false,
  },
}));
vi.mock("@bililive-tools/stream-get", () => import("../../StreamGet/src/douyu/parser.js"));
vi.mock("../src/dy_client/index.js", () => ({ createDYClient: vi.fn() }));
vi.mock("../src/normalizeDanma.js", () => ({ normalizeDanma: vi.fn() }));
vi.mock("../../StreamGet/src/http.js", () => ({
  HttpClient: class {
    request = room;
  },
}));
vi.mock("../../StreamGet/src/douyu/h5-play.js", () => ({ getH5Play: legacy }));
vi.mock("../../StreamGet/src/douyu/h5-play-v1.js", () => ({ getH5PlayV1: modern }));

const options = { channelId: "123", quality: 4, api: "newAPI", codecName: "hevc" } as const;
const base = "https://media.invalid/live";
const path = "sample.flv?fcdn=backup&only-audio=1";
const hevc = "https://video.invalid/high.flv?fcdn=main";
const boundary = new Error("模拟下载器边界");
const noAddress = {
  code: "PARSE_ERROR",
  platform: "douyu",
  message: "解析错误: 没有可用的斗鱼直播地址",
};

function reply(fields: Record<string, unknown> = {}) {
  return {
    error: 0,
    data: {
      rtmp_url: base,
      rtmp_live: path,
      player_1: hevc,
      cdnsWithName: [{ cdn: "backup", name: "备线" }],
      multirates: [{ rate: 4, name: "高清" }],
      rateSwitch: 1,
      rate: 4,
      ...fields,
    },
  };
}

function makeRecorder() {
  const recorder = provider.createRecorder({
    ...options,
    id: "sample",
    streamPriorities: [],
    sourcePriorities: [],
  });
  return Object.assign(recorder, { cache: new Map() });
}

describe("斗鱼播放地址选择", () => {
  beforeEach(() => {
    legacy.mockReset();
    modern.mockReset();
    const live = {
      show_status: 1,
      videoLoop: 0,
      show_time: 1000,
      room_name: "合成直播",
      nickname: "合成主播",
    };
    room.mockReset().mockResolvedValue({
      body: { text: async () => JSON.stringify({ room: live }) },
    });
    createDownloader.mockReset().mockImplementation(() => {
      throw boundary;
    });
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("损坏的 HEVC 地址不覆盖同一响应内可用的普通流", async () => {
    modern.mockResolvedValueOnce(reply({ player_1: "https://bad host.invalid/broken.flv" }));
    const { currentStream } = await getStream(options);
    expect(currentStream).toMatchObject({
      url: base + "/" + path,
      source: "backup",
      onlyAudio: true,
    });
    expect(modern).toHaveBeenCalledTimes(1);
    expect(legacy).not.toHaveBeenCalled();
  });

  it("普通流缺少路径时不返回拼接出的伪地址", async () => {
    modern.mockResolvedValueOnce(reply({ rtmp_live: undefined }));
    await expect(getStream({ ...options, codecName: "auto" })).rejects.toMatchObject(noAddress);
  });

  it.each([
    ["空数组", []],
    ["错误类型", 123],
    ["相对路径", "/video.flv"],
    ["非播放协议", "ftp://media.invalid/video.flv"],
    ["缺少主机", "https:///video.flv"],
    ["异常端口", "https://media.invalid:99999/video.flv"],
    ["路径含空格", base + "/a b.flv"],
    ["路径含反斜杠", base + "/a\\b.flv"],
    ["路径含控制字符", base + "/a\tb.flv"],
  ] as const)("HEVC 为%s时在同次响应内回退", async (_, player_1) => {
    modern.mockResolvedValueOnce(reply({ player_1 }));
    const { currentStream } = await getStream(options);
    expect(currentStream.url).toBe(base + "/" + path);
    expect(modern).toHaveBeenCalledTimes(1);
    expect(legacy).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
  });

  it.each([
    ["缺少主机", { rtmp_url: undefined }],
    ["主机为空", { rtmp_url: "https://" }],
    ["主机残缺且含多级路径", { rtmp_url: "https:/", rtmp_live: "folder/video.flv" }],
    ["主机类型错误", { rtmp_url: [base] }],
    ["基础地址已有查询串", { rtmp_url: base + "?a=1" }],
    ["路径类型错误", { rtmp_live: [path] }],
    ["路径为空白", { rtmp_live: "　 " }],
    ["路径只有查询串", { rtmp_live: "?fcdn=backup" }],
    ["路径含换行", { rtmp_live: "video\n.flv" }],
    ["路径混入完整地址", { rtmp_live: hevc }],
  ] as const)("普通流%s时不生成地址或改用未请求的编码", async (_, fields) => {
    legacy.mockResolvedValueOnce(reply(fields));
    const stream = getStream({ ...options, api: "oldAPI", codecName: "auto" });
    await expect(stream).rejects.toMatchObject(noAddress);
    expect(legacy).toHaveBeenCalledTimes(1);
    expect(modern).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("成功响应缺失整个播放数据时仍给出解析提示", async () => {
    modern.mockResolvedValueOnce({ error: 0 });
    await expect(getStream(options)).rejects.toMatchObject(noAddress);
    expect(modern).toHaveBeenCalledTimes(1);
  });

  it("地址异常不打印解析器错误对象", async () => {
    modern.mockResolvedValueOnce(reply({ player_1: "malformed" }));
    await getStream(options);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("仅有 HEVC 地址时不依赖普通流字段", async () => {
    modern.mockResolvedValueOnce(reply({ rtmp_url: undefined, rtmp_live: undefined }));
    const { currentStream } = await getStream(options);
    expect(currentStream).toMatchObject({ url: hevc, source: "main", onlyAudio: false });
  });

  it("保留普通流的大小写、端口、转义字符和重复参数，冻结响应可复用", async () => {
    const origin = "HTTP://[2001:db8::1]:8080/Live";
    const live = "Clip%2F1.flv?fcdn=first&fcdn=second&only-audio=1&a=+%20";
    const sample = reply({ rtmp_url: " " + origin, rtmp_live: live + " ", player_1: null });
    Object.freeze(sample.data);
    modern.mockResolvedValueOnce(Object.freeze(sample));
    const { currentStream } = await getStream(options);
    expect(currentStream).toMatchObject({
      url: origin + "/" + live,
      source: "first",
      onlyAudio: true,
    });
  });

  it("有效 HEVC 不读取普通流，未请求 HEVC 时不读取它", async () => {
    const readBase = vi.fn(() => base);
    const readPath = vi.fn(() => path);
    const readHevc = vi.fn(() => "  " + hevc + "  ");
    const sample = reply();
    Object.defineProperties(sample.data, {
      rtmp_url: { get: readBase },
      rtmp_live: { get: readPath },
      player_1: { get: readHevc },
    });
    modern.mockResolvedValue(sample);
    expect((await getStream(options)).currentStream.url).toBe(hevc);
    expect(readBase).not.toHaveBeenCalled();
    expect(readPath).not.toHaveBeenCalled();
    expect((await getStream({ ...options, codecName: "auto" })).currentStream.url).toBe(
      base + "/" + path,
    );
    expect(readHevc).toHaveBeenCalledTimes(1);
    expect(readBase).toHaveBeenCalledTimes(1);
    expect(readPath).toHaveBeenCalledTimes(1);
    expect(modern).toHaveBeenCalledTimes(2);
  });

  it("未偏好 HEVC 时仍使用普通流", async () => {
    modern.mockResolvedValueOnce(reply());
    const { currentStream } = await getStream({ ...options, codecName: "avc" });
    expect(currentStream.url).toBe(base + "/" + path);
  });

  it("独立解析器使用普通流的线路，双地址损坏时不返回候选", async () => {
    const parser = new DouyuParser();
    modern
      .mockResolvedValueOnce(reply({ player_1: "broken" }))
      .mockResolvedValueOnce(reply({ player_1: null, rtmp_url: null }));
    const query = () => parser.getStreams("123", { hevc: true });
    const sources = await query();
    expect(sources).toHaveLength(1);
    expect(sources[0].cdn).toBe("backup");
    expect(sources[0].streams[0].url).toBe(base + "/" + path);
    await expect(query()).rejects.toMatchObject({
      code: "PARSE_ERROR",
      message: noAddress.message,
    });
    expect(modern).toHaveBeenCalledTimes(2);
  });

  it("普通流指向边缘源时按实际线路换源，备线仍优先 HEVC", async () => {
    const edge = reply({ player_1: "broken", rtmp_live: "edge.flv?fcdn=scdn&only-audio=1" });
    const fresh = base + "/new.flv?fcdn=backup";
    modern.mockResolvedValueOnce(edge).mockResolvedValueOnce(reply({ player_1: fresh }));
    const { currentStream } = await getStream({ ...options, strictQuality: true });
    expect(currentStream).toMatchObject({ url: fresh, source: "backup", onlyAudio: false });
    expect(modern).toHaveBeenCalledTimes(2);
    expect(modern.mock.calls[1][1]).toMatchObject({ cdn: "backup", rate: 4, hevc: true });
    expect(legacy).not.toHaveBeenCalled();
  });

  it("备线也缺地址时不返回旧的边缘地址或请求第三次", async () => {
    modern
      .mockResolvedValueOnce(reply({ player_1: base + "/edge.flv?fcdn=scdn" }))
      .mockResolvedValueOnce(reply({ player_1: "", rtmp_live: null }));
    await expect(getStream(options)).rejects.toMatchObject(noAddress);
    expect(modern).toHaveBeenCalledTimes(2);
    expect(legacy).not.toHaveBeenCalled();
  });

  it("普通流的实际画质仍须通过严格检查", async () => {
    modern.mockResolvedValueOnce(reply({ player_1: "broken", rate: 0 }));
    await expect(getStream({ ...options, strictQuality: true })).rejects.toThrow("strictQuality");
    expect(modern).toHaveBeenCalledTimes(1);
  });

  it("观看与录制只接收回退后的有效地址和音频标记", async () => {
    modern.mockResolvedValue(reply({ player_1: "   " }));
    const recorder = makeRecorder();
    const watching = await recorder.getStream();
    const recording = recorder.checkLiveStatusAndRecord({ getSavePath: vi.fn() });
    await expect(recording).rejects.toBe(boundary);
    expect(room).toHaveBeenCalledTimes(1);
    expect(modern).toHaveBeenCalledTimes(2);
    expect(createDownloader).toHaveBeenCalledTimes(1);
    const selected = { url: base + "/" + path, onlyAudio: true };
    expect(createDownloader.mock.calls[0][1]).toMatchObject(selected);
    expect(watching).toMatchObject({ ...selected, source: "backup" });
    expect(recorder.usedStream).toBe("高清");
    expect(recorder.usedSource).toBe("backup");
  });

  it("没有可用地址时不进入录制状态，提示不携带地址", async () => {
    modern.mockResolvedValueOnce(reply({ player_1: "broken", rtmp_live: "" }));
    const recorder = makeRecorder();
    const state = vi.fn();
    recorder.on("stateChange", state);
    const recording = recorder.checkLiveStatusAndRecord({ getSavePath: vi.fn() });
    await expect(recording).rejects.toMatchObject(noAddress);
    expect(state.mock.calls.map(([event]) => event)).toEqual([
      { state: "idle" },
      { state: "check-error", msg: "检查失败，" + noAddress.message },
    ]);
    expect(modern).toHaveBeenCalledTimes(1);
    expect(createDownloader).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
  });

  it.each([
    [410, "地址过期"],
    [429, "请求限流"],
  ] as const)("回退成功后遇到 %i 不重试，下次录制只用新地址", async (status, message) => {
    const fresh = base + "/new.flv?fcdn=backup";
    modern
      .mockResolvedValueOnce(reply({ player_1: null }))
      .mockRejectedValueOnce(Object.assign(new Error(message), { status }))
      .mockResolvedValueOnce(reply({ player_1: fresh }));
    const recorder = makeRecorder();
    const record = () => recorder.checkLiveStatusAndRecord({ getSavePath: vi.fn() });
    expect((await recorder.getStream()).url).toBe(base + "/" + path);
    await expect(record()).rejects.toMatchObject({
      code: "NETWORK_ERROR",
      message: "网络错误: 请求失败: " + message,
    });
    expect(createDownloader).not.toHaveBeenCalled();
    expect(modern).toHaveBeenCalledTimes(2);
    await expect(record()).rejects.toBe(boundary);
    expect(createDownloader).toHaveBeenCalledTimes(1);
    expect(createDownloader.mock.calls[0][1]).toMatchObject({ url: fresh, onlyAudio: false });
    expect(modern).toHaveBeenCalledTimes(3);
    expect(legacy).not.toHaveBeenCalled();
  });

  describe("斗鱼线路列表缺项", () => {
    const edge = { cdn: "scdnctshh", name: "边缘线路" };
    const backup = { cdn: "backup", name: "备用线路" };

    function edgeReply(sources: unknown) {
      return reply({ player_1: base + "/edge.flv?fcdn=scdn", cdnsWithName: sources });
    }

    it.each([
      ["空条目", null],
      ["无标识", { name: "空线路" }],
      ["空白标识", { cdn: "  " }],
      ["非字符串标识", { cdn: 4 }],
    ] as const)("遇到%s仍选第一条有效非边缘线路", async (_, broken) => {
      modern
        .mockResolvedValueOnce(edgeReply([edge, broken, backup, { cdn: "other" }]))
        .mockResolvedValueOnce(reply({ player_1: null }));
      const { currentStream } = await getStream(options);
      expect(modern).toHaveBeenCalledTimes(2);
      expect(modern.mock.calls[1][1]).toMatchObject({ cdn: "backup", hevc: true, rate: 4 });
      expect(currentStream.source).toBe("backup");
      expect(legacy).not.toHaveBeenCalled();
    });

    it("只有边缘线路和坏项时保留当前流，不请求空标识", async () => {
      modern.mockResolvedValue(edgeReply([edge, {}, null]));
      const result = await getStream(options);
      expect(modern).toHaveBeenCalledTimes(1);
      expect(result.currentStream.source).toBe("scdn");
      expect(result.sources).toEqual([edge]);
    });

    it("首项为空时保留后续线路及原始顺序", async () => {
      modern.mockResolvedValueOnce(reply({ cdnsWithName: [null, backup, edge] }));
      const result = await getStream(options);
      expect(result.sources).toEqual([backup, edge]);
      expect(modern).toHaveBeenCalledTimes(1);
    });

    it("录制列表中间有空项时仍能启动模拟下载器", async () => {
      modern.mockResolvedValueOnce(reply({ cdnsWithName: [backup, null, edge] }));
      const recorder = makeRecorder();
      const state = vi.fn();
      recorder.on("stateChange", state);
      const recording = recorder.checkLiveStatusAndRecord({ getSavePath: vi.fn() });
      const error = await recording.catch((reason: unknown) => reason);
      expect(state).toHaveBeenLastCalledWith({ state: "recording" });
      expect(error).toBe(boundary);
      expect(createDownloader).toHaveBeenCalledTimes(1);
      expect(createDownloader.mock.calls[0][1].url).toBe(hevc);
      expect(recorder.availableSources).toEqual(["备用线路", "边缘线路"]);
    });

    it.each([
      ["缺失", undefined],
      ["非数组", { cdn: "backup" }],
      ["全损坏", [null, {}, { cdn: 42 }]],
      ["仅不可见标识", [{ cdn: "\u200b" }, { cdn: " " }]],
    ] as const)("边缘源的线路表%s时沿用空列表错误且不重试", async (_, sources) => {
      modern.mockResolvedValueOnce(edgeReply(sources));
      await expect(getStream(options)).rejects.toThrow("Source list is empty");
      expect(modern).toHaveBeenCalledTimes(1);
      expect(legacy).not.toHaveBeenCalled();
    });

    it("换源后只展示备线响应中的有效项，补齐缺名并保留重复顺序", async () => {
      const first = Object.freeze({ cdn: "backup", name: "  " });
      const lines = Object.freeze([
        first,
        null,
        { cdn: "other", name: " 其他线路 " },
        { cdn: "backup", name: 12 },
        { cdn: "final", name: "\u200b" },
      ]);
      modern
        .mockResolvedValueOnce(edgeReply([edge, Object.freeze({ cdn: " backup " })]))
        .mockResolvedValueOnce(reply({ player_1: null, cdnsWithName: lines }));
      const recorder = makeRecorder();
      const recording = recorder.checkLiveStatusAndRecord({ getSavePath: vi.fn() });
      await expect(recording).rejects.toBe(boundary);
      expect(modern.mock.calls[1][1].cdn).toBe("backup");
      expect(modern).toHaveBeenCalledTimes(2);
      expect(recorder.availableSources).toEqual([
        "未命名线路 1",
        "其他线路",
        "未命名线路 3",
        "未命名线路 4",
      ]);
      expect(recorder.usedSource).toBe("backup");
      expect(createDownloader.mock.calls[0][1].url).toBe(base + "/" + path);
      expect(first.name).toBe("  ");
    });

    it("严格画质错误优先于缺失的线路表", async () => {
      modern.mockResolvedValueOnce(reply({ rate: 0, cdnsWithName: null }));
      await expect(getStream({ ...options, strictQuality: true })).rejects.toThrow("strictQuality");
      expect(modern).toHaveBeenCalledTimes(1);
    });

    it("旧接口跳过无效标识和边缘线路，仍按原顺序取第一条备线", async () => {
      const lines = [{ cdn: "bad line" }, { cdn: "scdn" }, edge, backup, { cdn: "later" }];
      legacy
        .mockResolvedValueOnce(edgeReply(lines))
        .mockResolvedValueOnce(reply({ player_1: null, cdnsWithName: [null, backup] }));
      const result = await getStream({ ...options, api: "old", onlyAudio: true });
      expect(legacy.mock.calls[1][1]).toMatchObject({ cdn: "backup", onlyAudio: true, rate: 4 });
      expect(result.sources).toEqual([backup]);
      expect(legacy).toHaveBeenCalledTimes(2);
      expect(modern).not.toHaveBeenCalled();
    });

    it("换源跳过自动选线占位值，保留未知但有效的线路标识", async () => {
      const custom = { cdn: "custom-7.east_2", name: "自定义" };
      modern
        .mockResolvedValueOnce(edgeReply([edge, { cdn: "auto" }, custom, backup]))
        .mockResolvedValueOnce(reply({ cdnsWithName: [custom] }));
      const result = await getStream({ ...options, source: "auto", avoidEdgeCDN: true });
      expect(result.sources).toEqual([custom]);
      const cdns = modern.mock.calls.map(([, request]) => request.cdn);
      expect(cdns).toEqual(["hw-h5", custom.cdn]);
    });

    it("只有自动和边缘线路时不补发请求，显示名称不泄露原始标识", async () => {
      const auto = { cdn: "auto", name: "自动" };
      modern.mockResolvedValue(edgeReply([auto, { cdn: "scdn" }, null, edge]));
      const recorder = makeRecorder();
      const recording = recorder.checkLiveStatusAndRecord({ getSavePath: vi.fn() });
      await expect(recording).rejects.toBe(boundary);
      expect(modern).toHaveBeenCalledTimes(1);
      expect(recorder.availableSources).toEqual(["自动", "未命名线路 2", "边缘线路"]);
      expect(recorder.usedSource).toBe("scdn");
    });

    it("备线响应全损坏时在录制前给出固定错误，不回用初始列表", async () => {
      modern
        .mockResolvedValueOnce(edgeReply([edge, backup]))
        .mockResolvedValueOnce(reply({ cdnsWithName: [null, { name: "无效项" }] }));
      const recorder = makeRecorder();
      const state = vi.fn();
      recorder.on("stateChange", state);
      const recording = recorder.checkLiveStatusAndRecord({ getSavePath: vi.fn() });
      await expect(recording).rejects.toThrow("Source list is empty");
      expect(state.mock.calls.map(([event]) => event)).toEqual([
        { state: "idle" },
        { state: "check-error", msg: "检查失败，Source list is empty" },
      ]);
      expect(createDownloader).not.toHaveBeenCalled();
      expect(console.warn).not.toHaveBeenCalled();
      expect(modern).toHaveBeenCalledTimes(2);
    });

    it.each([410, 429])("跳过坏项后备线遇到 %i 不补发，下次独立观看用新流", async (status) => {
      const fresh = base + "/fresh.flv?fcdn=custom";
      modern
        .mockResolvedValueOnce(edgeReply([null, edge, {}, backup]))
        .mockRejectedValueOnce(Object.assign(new Error("备线不可用"), { status }))
        .mockResolvedValueOnce(reply({ player_1: fresh, cdnsWithName: [{ cdn: "custom" }] }));
      const recorder = makeRecorder();
      await expect(recorder.getStream()).rejects.toMatchObject({
        code: "NETWORK_ERROR",
        platform: "douyu",
      });
      expect(modern).toHaveBeenCalledTimes(2);
      expect(modern.mock.calls[1][1].cdn).toBe("backup");
      expect((await recorder.getStream()).url).toBe(fresh);
      expect(modern).toHaveBeenCalledTimes(3);
      expect(legacy).not.toHaveBeenCalled();
    });

    it("长列表末尾仍能选到备线，字段读取随条目数线性增长", async () => {
      async function countReads(size: number) {
        let reads = 0;
        const lines = Array.from({ length: size }, (_, index) =>
          Object.freeze({
            get cdn() {
              reads++;
              if (index === size - 1) return "backup";
              return index % 2 === 0 ? "" : "scdnctshh";
            },
            name: "合成线路",
          }),
        );
        modern
          .mockResolvedValueOnce(edgeReply(Object.freeze(lines)))
          .mockResolvedValueOnce(reply());
        await getStream(options);
        expect(modern.mock.calls.at(-1)?.[1].cdn).toBe("backup");
        expect(reads).toBeLessThanOrEqual(2 * size);
        return reads;
      }
      const small = await countReads(64);
      const large = await countReads(128);
      expect(large).toBeLessThan(3 * small);
      expect(modern).toHaveBeenCalledTimes(4);
    });

    it("完整非边缘线路不换源且保留额外属性", async () => {
      const first = Object.freeze({ ...backup, isH265: true });
      modern.mockResolvedValueOnce(reply({ cdnsWithName: Object.freeze([first, edge]) }));
      const result = await getStream(options);
      expect(result.sources).toEqual([first, edge]);
      expect(modern).toHaveBeenCalledTimes(1);
    });
  });

  describe("斗鱼画质列表缺项", () => {
    const hd = { rate: 4, name: "高清" };
    const original = { rate: 0, name: "原画" };
    const edge = reply({
      player_1: base + "/edge.flv?fcdn=scdn",
      multirates: [null, { rate: 4, name: "主线画质" }],
    });

    it.each([
      ["缺失", undefined],
      ["为空", null],
      ["不是数组", { rate: 4 }],
      ["为空数组", []],
    ] as const)("画质表%s时保留已匹配的流，不虚构可选项", async (_, multirates) => {
      modern.mockResolvedValueOnce(reply({ multirates }));
      const result = await getStream({ ...options, strictQuality: true });
      expect(result.currentStream).toMatchObject({ url: hevc, rate: 4, name: "未知" });
      expect(result.streams).toEqual([]);
      expect(modern).toHaveBeenCalledTimes(1);
      expect(legacy).not.toHaveBeenCalled();
    });

    it("画质首项为空时，独立解析器仍能识别后面的实际画质", async () => {
      modern.mockResolvedValueOnce(reply({ multirates: [null, original, hd] }));
      const sources = await new DouyuParser().getStreams("123", { hevc: true });
      expect(sources[0].streams).toEqual([
        { url: hevc, quality: 4, qualityDesc: "高清", format: "flv" },
      ]);
      expect(modern).toHaveBeenCalledTimes(1);
    });

    it("当前画质后有空项时，观看和录制都能使用该流", async () => {
      modern.mockResolvedValue(reply({ multirates: [hd, null, original] }));
      const recorder = makeRecorder();
      const state = vi.fn();
      recorder.on("stateChange", state);
      expect(await recorder.getStream()).toMatchObject({ name: "高清", url: hevc });
      const recording = recorder.checkLiveStatusAndRecord({ getSavePath: vi.fn() });
      const error = await recording.catch((reason: unknown) => reason);
      expect(state.mock.calls.map(([event]) => event)).toEqual([
        { state: "idle" },
        { state: "recording" },
      ]);
      expect(createDownloader).toHaveBeenCalledTimes(1);
      expect(error).toBe(boundary);
      expect(createDownloader.mock.calls[0][1].url).toBe(hevc);
      expect(recorder.availableStreams).toEqual(["高清", "原画"]);
      expect(recorder.usedStream).toBe("高清");
      expect(modern).toHaveBeenCalledTimes(2);
    });

    it("不可切换画质且缺表时，录制保持原画并提供空列表", async () => {
      modern.mockResolvedValueOnce(reply({ rateSwitch: 0, multirates: undefined }));
      const recorder = makeRecorder();
      const recording = recorder.checkLiveStatusAndRecord({ getSavePath: vi.fn() });
      await expect(recording).rejects.toBe(boundary);
      expect(recorder.usedStream).toBe("原画");
      expect(recorder.availableStreams).toEqual([]);
      expect(createDownloader).toHaveBeenCalledTimes(1);
    });

    it("旧接口跳过没有数值档位的项，零档仍可严格匹配", async () => {
      const multirates = [
        { name: "无档位" },
        { rate: "0", name: "文本档位" },
        { rate: null },
        { rate: false },
        { rate: NaN },
        { rate: Infinity },
        original,
        hd,
      ];
      legacy.mockResolvedValueOnce(reply({ multirates, rate: 0 }));
      const result = await getStream({ ...options, api: "old", quality: 0, strictQuality: true });
      expect(result.currentStream).toMatchObject({ rate: 0, name: "原画", url: hevc });
      expect(result.streams).toEqual([original, hd]);
      expect(legacy).toHaveBeenCalledTimes(1);
      expect(modern).not.toHaveBeenCalled();
    });

    it.each([
      ["缺失", undefined],
      ["类型错误", "4"],
      ["不匹配", 0],
    ] as const)("实际档位%s时，列表内的请求档位不能替代严格检查", async (_, rate) => {
      modern.mockResolvedValueOnce(reply({ multirates: [null, hd], rate }));
      await expect(getStream({ ...options, strictQuality: true })).rejects.toThrow("strictQuality");
      expect(modern).toHaveBeenCalledTimes(1);
    });

    it("未报告实际档位时不能借用同样缺少档位的名称", async () => {
      modern.mockResolvedValueOnce(reply({ rate: undefined, multirates: [{ name: "高清" }] }));
      const { currentStream, streams } = await getStream(options);
      expect(currentStream.rate).toBeUndefined();
      expect(currentStream.name).toBe("未知");
      expect(streams).toEqual([]);
    });

    it("冻结表中的未知档位、额外属性和同档位顺序不变，仍取首个名称", async () => {
      const extra = Object.freeze({ rate: 27, name: "高帧率", bit: 3000 });
      const duplicate = Object.freeze({ rate: 4, name: "另一名称", highBit: 6000 });
      const multirates = Object.freeze([extra, Object.freeze({ ...hd }), duplicate]);
      const sample = reply({ multirates });
      Object.freeze(sample.data);
      modern.mockResolvedValueOnce(Object.freeze(sample));
      const result = await getStream(options);
      expect(result.streams).toEqual(multirates);
      expect(result.currentStream.name).toBe("高清");
      expect(result.isSupportRateSwitch).toBe(true);
      expect(result.isOriginalStream).toBe(false);
    });

    it("空名和不可见名称用有效位置编号，不展示非文本字段内的地址", async () => {
      const multirates = Object.freeze([
        {},
        Object.freeze({ rate: 0, name: "  原画　" }),
        Object.freeze({ rate: 4, name: " \u200b\u0000\ufe0f", bit: 3000 }),
        Object.freeze({ rate: 8, name: { url: hevc } }),
        Object.freeze({ rate: 3 }),
        Object.freeze({ rate: 2, name: "　 " }),
      ]);
      modern.mockResolvedValueOnce(reply({ multirates }));
      const { streams, currentStream } = await getStream(options);
      expect(streams).toEqual([
        original,
        { rate: 4, name: "未命名画质 2", bit: 3000 },
        { rate: 8, name: "未命名画质 3" },
        { rate: 3, name: "未命名画质 4" },
        { rate: 2, name: "未命名画质 5" },
      ]);
      expect(currentStream.name).toBe("未命名画质 2");
      expect(console.warn).not.toHaveBeenCalled();
    });

    it("旧接口缺少切换标记时保留原画语义，普通流回退不丢失画质表", async () => {
      legacy.mockResolvedValueOnce(
        reply({ player_1: null, rateSwitch: undefined, multirates: [null, hd] }),
      );
      const result = await getStream({ ...options, api: "old", strictQuality: true });
      expect(result.isOriginalStream).toBe(true);
      expect(result.isSupportRateSwitch).toBe(false);
      expect(result.currentStream).toMatchObject({
        name: "原画",
        rate: 4,
        url: base + "/" + path,
        onlyAudio: true,
      });
      expect(result.streams).toEqual([hd]);
      expect(legacy).toHaveBeenCalledTimes(1);
      expect(modern).not.toHaveBeenCalled();
    });

    it("两种地址均不可用时不读画质表，不以画质名称冒充有效流", async () => {
      const sample = reply({ player_1: null, rtmp_live: "" });
      const readTable = vi.fn(() => [hd]);
      Object.defineProperty(sample.data, "multirates", { get: readTable });
      modern.mockResolvedValueOnce(sample);
      const recorder = makeRecorder();
      const state = vi.fn();
      recorder.on("stateChange", state);
      const recording = recorder.checkLiveStatusAndRecord({ getSavePath: vi.fn() });
      await expect(recording).rejects.toMatchObject(noAddress);
      expect(readTable).not.toHaveBeenCalled();
      expect(createDownloader).not.toHaveBeenCalled();
      expect(state.mock.calls.map(([event]) => event)).toEqual([
        { state: "idle" },
        { state: "check-error", msg: "检查失败，" + noAddress.message },
      ]);
      expect(modern).toHaveBeenCalledTimes(1);
    });

    it("旧接口主线画质表损坏不阻断换源，备线缺表时不沿用主线名称", async () => {
      legacy.mockResolvedValueOnce(edge).mockResolvedValueOnce(reply({ multirates: null }));
      const result = await getStream({ ...options, api: "oldAPI", strictQuality: true });
      expect(result.streams).toEqual([]);
      expect(result.currentStream).toMatchObject({ name: "未知", rate: 4, url: hevc });
      expect(legacy.mock.calls[1][1]).toMatchObject({ cdn: "backup", rate: 4, hevc: true });
      expect(legacy).toHaveBeenCalledTimes(2);
      expect(modern).not.toHaveBeenCalled();
    });

    it("备线虽有请求档位，实际降档时严格检查仍拒绝回用主线", async () => {
      modern
        .mockResolvedValueOnce(edge)
        .mockResolvedValueOnce(reply({ rate: 0, multirates: [null, hd] }));
      await expect(getStream({ ...options, strictQuality: true })).rejects.toThrow("strictQuality");
      expect(modern).toHaveBeenCalledTimes(2);
      expect(legacy).not.toHaveBeenCalled();
    });

    it.each([410, 429])("备线遇到 %i 停止，独立录制只使用新档位和新地址", async (status) => {
      const fresh = base + "/fresh.flv?fcdn=backup";
      const recovery = reply({ player_1: fresh, rate: 0, multirates: [null, { rate: 0 }] });
      modern
        .mockResolvedValueOnce(edge)
        .mockRejectedValueOnce(Object.assign(new Error("模拟备线失败"), { status }))
        .mockResolvedValueOnce(recovery);
      const recorder = makeRecorder();
      const state = vi.fn();
      recorder.on("stateChange", state);
      const record = () => recorder.checkLiveStatusAndRecord({ getSavePath: vi.fn() });
      await expect(record()).rejects.toMatchObject({ code: "NETWORK_ERROR", platform: "douyu" });
      expect(modern).toHaveBeenCalledTimes(2);
      expect(modern.mock.calls[1][1].cdn).toBe("backup");
      expect(createDownloader).not.toHaveBeenCalled();
      await expect(record()).rejects.toBe(boundary);
      expect(state.mock.calls.map(([event]) => event.state)).toEqual([
        "idle",
        "check-error",
        "idle",
        "recording",
      ]);
      expect(recorder.availableStreams).toEqual(["未命名画质 1"]);
      expect(recorder.usedStream).toBe("未命名画质 1");
      expect(createDownloader).toHaveBeenCalledTimes(1);
      expect(createDownloader.mock.calls[0][1].url).toBe(fresh);
      expect(console.warn).not.toHaveBeenCalled();
      expect(modern).toHaveBeenCalledTimes(3);
      expect(legacy).not.toHaveBeenCalled();
    });

    it("同档首项无名时，当前画质选首个可读名称，保留每项顺序", async () => {
      const multirates = [
        { rate: 4, name: "\u200b" },
        original,
        { rate: 4, name: "  高清  " },
        { rate: 4, name: "其他名称" },
      ];
      modern.mockResolvedValueOnce(reply({ multirates }));
      const recorder = makeRecorder();
      const recording = recorder.checkLiveStatusAndRecord({ getSavePath: vi.fn() });
      await expect(recording).rejects.toBe(boundary);
      expect(recorder.availableStreams).toEqual(["未命名画质 1", "原画", "高清", "其他名称"]);
      expect(recorder.usedStream).toBe("高清");
      expect(modern).toHaveBeenCalledTimes(1);
    });

    it("同档均无名时使用首个有效位置，其他档位的组合字符保持原样", async () => {
      const label = "直播 👩\u200d💻";
      const multirates = [
        { rate: 8, name: label },
        null,
        { rate: 4, name: false },
        { rate: 4, name: "\u200d" },
      ];
      modern.mockResolvedValueOnce(reply({ multirates }));
      const result = await getStream(options);
      expect(result.streams).toEqual([
        { rate: 8, name: label },
        { rate: 4, name: "未命名画质 2" },
        { rate: 4, name: "未命名画质 3" },
      ]);
      expect(result.currentStream.name).toBe("未命名画质 2");
    });

    it("长表末项匹配时只读取一次实际档位，条目读取量随长度线性增长", async () => {
      async function countReads(size: number) {
        const readRate = vi.fn(() => 4);
        let reads = 0;
        const profiles = Array.from({ length: size }, (_, index) =>
          Object.freeze({
            get rate() {
              reads++;
              return index === size - 1 ? 4 : 0;
            },
            get name() {
              reads++;
              return index % 2 ? "合成画质" : "";
            },
          }),
        );
        const sample = reply({ multirates: Object.freeze(profiles) });
        Object.defineProperty(sample.data, "rate", { get: readRate });
        modern.mockResolvedValueOnce(sample);
        const result = await getStream({ ...options, strictQuality: true });
        expect(result.currentStream.name).toBe("合成画质");
        expect(result.streams).toHaveLength(size);
        expect(readRate).toHaveBeenCalledTimes(1);
        expect(reads).toBeLessThanOrEqual(4 * size);
        return reads;
      }
      const small = await countReads(64);
      const large = await countReads(128);
      expect(large).toBeLessThan(3 * small);
      expect(modern).toHaveBeenCalledTimes(2);
    });
  });
});
