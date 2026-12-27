import { beforeEach, describe, expect, it, vi } from "vitest";
import { BilibiliParser } from "../../src/bilibili/parser.js";
import { ParseError } from "../../src/errors.js";

const { getRoomPlayInfo } = vi.hoisted(() => ({ getRoomPlayInfo: vi.fn() }));
vi.mock("../../src/http.js", () => ({ HttpClient: class {} }));
vi.mock("../../src/bilibili/api.js", () => ({ getRoomPlayInfo }));

const primary = { host: "https://primary.invalid", extra: "" };
const backup = { host: "https://backup.invalid", extra: "?line=2" };

function makeCodec(routes: unknown[]) {
  return {
    codec_name: "avc",
    current_qn: 10000,
    accept_qn: [10000],
    base_url: "/live.flv",
    url_info: routes,
  };
}

function mockPlayurl(stream: unknown, descriptions: unknown = [{ qn: 10000, desc: "原画" }]) {
  getRoomPlayInfo.mockResolvedValueOnce({
    playurl_info: { playurl: { stream, g_qn_desc: descriptions } },
  });
}

function mockStreams(codecs: unknown[]) {
  mockPlayurl([{ protocol_name: "http_stream", format: [{ format_name: "flv", codec: codecs }] }]);
}

describe("哔哩哔哩合成取流故障", () => {
  beforeEach(() => {
    getRoomPlayInfo.mockReset();
  });

  it("空流列表不产生候选线路", async () => {
    getRoomPlayInfo.mockResolvedValueOnce({
      playurl_info: { playurl: { stream: [], g_qn_desc: [] } },
    });
    await expect(new BilibiliParser().getStreams("123")).resolves.toEqual([]);
  });

  it.each([
    [410, "地址过期"],
    [429, "请求限流"],
  ] as const)("%i %s 时返回平台解析错误且不重复请求", async (status, message) => {
    getRoomPlayInfo.mockRejectedValueOnce(Object.assign(new Error(message), { status }));
    await expect(new BilibiliParser().getStreams("123")).rejects.toMatchObject({
      code: "PARSE_ERROR",
      platform: "bilibili",
      message: expect.stringContaining(message),
    });
    expect(getRoomPlayInfo).toHaveBeenCalledTimes(1);
  });

  it("保留上游解析错误而不重复包装", async () => {
    getRoomPlayInfo.mockRejectedValueOnce(new ParseError("synthetic upstream", "bilibili"));

    await expect(new BilibiliParser().getStreams("123")).rejects.toMatchObject({
      code: "PARSE_ERROR",
      platform: "bilibili",
      message: "解析错误: synthetic upstream",
    });
    expect(getRoomPlayInfo).toHaveBeenCalledTimes(1);
  });

  it("主线为空条目时保留备线的原始序号和完整地址", async () => {
    mockStreams([makeCodec([null, backup])]);
    const sources = await new BilibiliParser().getStreams("123");
    expect(sources).toMatchObject([
      { name: "备线1", streams: [{ url: "https://backup.invalid/live.flv?line=2" }] },
    ]);
    expect(getRoomPlayInfo).toHaveBeenCalledTimes(1);
  });

  it("主线缺少主机时不返回拼接出的伪地址", async () => {
    mockStreams([makeCodec([{ extra: "" }, backup])]);
    const sources = await new BilibiliParser().getStreams("123");
    expect(sources.map((s) => s.name)).toEqual(["备线1"]);
  });

  it("末尾损坏的线路不会丢弃已解析的主线", async () => {
    mockStreams([makeCodec([primary, null])]);
    const sources = await new BilibiliParser().getStreams("123");
    expect(sources).toMatchObject([
      { name: "主线", streams: [{ url: "https://primary.invalid/live.flv" }] },
    ]);
  });

  it.each([
    ["数组主机", { host: [primary.host], extra: "" }],
    ["缺少附加参数", { host: primary.host }],
    ["附加参数非字符串", { ...primary, extra: [] }],
    ["缺少协议", { ...primary, host: "main.invalid" }],
    ["非 HTTP 协议", { ...primary, host: "ftp://main.invalid" }],
    ["多余斜线", { ...primary, host: "https:///main.invalid" }],
    ["无效端口", { ...primary, host: "https://main.invalid:99999" }],
    ["主机内含查询串", { ...primary, host: "https://main.invalid?line=1" }],
    ["附加参数缺少分隔符", { ...primary, extra: "line=1" }],
    ["缺少前置查询串", { ...primary, extra: "&line=1" }],
    ["附加参数含控制字符", { ...primary, extra: "?line=\u00001" }],
  ] as const)("%s 的线路不占用主线位置", async (_, route) => {
    mockStreams([makeCodec([route, backup])]);
    const sources = await new BilibiliParser().getStreams("123");
    expect(sources.map((s) => s.name)).toEqual(["备线1"]);
    expect(getRoomPlayInfo).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, ["/live.flv"], "", "live.flv", "/live 1.flv", "/live\\1.flv"])(
    "基础路径无效时不创建空线路或错误地址，样例 %#",
    async (base_url) => {
      mockStreams([{ ...makeCodec([primary, backup]), base_url }]);
      await expect(new BilibiliParser().getStreams("123")).resolves.toEqual([]);
    },
  );

  it("不同编码的可用线路错位时按原序号合并，主线优先且不重编号", async () => {
    const avc = makeCodec([null, backup, primary]);
    const hevc = { ...makeCodec([primary, null, backup]), codec_name: "hevc" };
    mockStreams([avc, hevc]);
    const sources = await new BilibiliParser().getStreams("123");
    expect(sources.map((s) => [s.name, s.streams.map((item) => item.codec)])).toEqual([
      ["主线", ["hevc"]],
      ["备线1", ["avc"]],
      ["备线2", ["avc", "hevc"]],
    ]);
  });

  it("FLV 和 HLS 共用备线时保留各自的路径、格式和参数，不补造主线", async () => {
    const flv = makeCodec([null, backup]);
    const hls = { ...makeCodec([null, primary]), base_url: "/live.m3u8", codec_name: "hevc" };
    mockPlayurl([
      { protocol_name: "http_stream", format: [{ format_name: "flv", codec: [flv] }] },
      { protocol_name: "http_hls", format: [{ format_name: "ts", codec: [hls] }] },
    ]);
    const sources = await new BilibiliParser().getStreams("123");
    expect(sources).toMatchObject([
      {
        name: "备线1",
        streams: [
          { format: "flv", codec: "avc", url: "https://backup.invalid/live.flv?line=2" },
          { format: "ts", codec: "hevc", url: "https://primary.invalid/live.m3u8" },
        ],
      },
    ]);
    expect(getRoomPlayInfo).toHaveBeenCalledTimes(1);
  });

  it("冻结的输入保留 HTTP 大小写、IPv6、端口和重复查询参数", async () => {
    const host = "HTTP://[2001:db8::1]:8088";
    const route = Object.freeze({ host, extra: "&line=2&text=a%2Bb" });
    const codec = Object.freeze({ ...makeCodec([route]), base_url: "/live.flv?line=1" });
    Object.freeze(codec.url_info);
    mockStreams([codec]);
    const sources = await new BilibiliParser().getStreams("123");
    expect(sources[0].streams[0].url).toBe(
      "HTTP://[2001:db8::1]:8088/live.flv?line=1&line=2&text=a%2Bb",
    );
  });

  it.each([
    ["空编码", null],
    ["缺少线路表", { ...makeCodec([]), url_info: undefined }],
    ["线路表不是数组", { ...makeCodec([]), url_info: {} }],
    ["画质表不是数组", { ...makeCodec([primary]), accept_qn: {} }],
  ] as const)("%s 不影响后续编码的有效线路", async (_, broken) => {
    mockStreams([broken, { ...makeCodec([primary]), codec_name: "hevc" }]);
    const sources = await new BilibiliParser().getStreams("123");
    expect(sources).toMatchObject([{ name: "主线", streams: [{ codec: "hevc" }] }]);
    expect(getRoomPlayInfo).toHaveBeenCalledTimes(1);
  });

  it("跳过损坏的协议和格式，保留 HLS 画质顺序及首个有效描述", async () => {
    const codec = { ...makeCodec([primary]), base_url: "/live.m3u8", accept_qn: [400, 80, 10000] };
    mockPlayurl(
      [
        null,
        { protocol_name: "http_stream" },
        {
          protocol_name: "http_hls",
          format: [null, { format_name: "fmp4" }, { format_name: "ts", codec: [codec] }],
        },
      ],
      [
        null,
        { qn: 10000, desc: "原画" },
        { qn: 400, desc: "   " },
        { qn: 400, desc: "蓝光" },
        { qn: 400, desc: "重复项" },
      ],
    );
    const sources = await new BilibiliParser().getStreams("123");
    expect(sources).toHaveLength(1);
    expect(sources[0].streams).toMatchObject([
      { quality: 400, qualityDesc: "蓝光", format: "ts", protocol: "http_hls", currentQn: 10000 },
      { quality: 10000, qualityDesc: "原画", url: "https://primary.invalid/live.m3u8" },
    ]);
  });

  it("空线路表、无可匹配画质及全部损坏的线路均不产生候选", async () => {
    mockStreams([makeCodec([]), { ...makeCodec([primary]), accept_qn: [80] }, makeCodec([null])]);
    await expect(new BilibiliParser().getStreams("123")).resolves.toEqual([]);
    expect(getRoomPlayInfo).toHaveBeenCalledTimes(1);
  });

  it.each([null, {}, "invalid"])("流表结构损坏时只返回固定的解析提示，样例 %#", async (stream) => {
    mockPlayurl(stream);
    await expect(new BilibiliParser().getStreams("123")).rejects.toMatchObject({
      code: "PARSE_ERROR",
      platform: "bilibili",
      message: "解析错误: 播放信息缺失或格式错误",
    });
    expect(getRoomPlayInfo).toHaveBeenCalledTimes(1);
  });

  it("缺少播放信息时返回平台解析错误", async () => {
    getRoomPlayInfo.mockResolvedValueOnce({});
    await expect(new BilibiliParser().getStreams("123")).rejects.toMatchObject({
      code: "PARSE_ERROR",
      platform: "bilibili",
    });
  });

  it("空流无需画质表，有流但画质表损坏则返回解析错误", async () => {
    const parser = new BilibiliParser();
    mockPlayurl([], null);
    await expect(parser.getStreams("123")).resolves.toEqual([]);
    mockPlayurl([{ protocol_name: "http_stream", format: [] }], null);
    await expect(parser.getStreams("123")).rejects.toMatchObject({
      code: "PARSE_ERROR",
      platform: "bilibili",
      message: "解析错误: 播放信息缺失或格式错误",
    });
  });

  it("保留备用线路及其独立地址，供调用方回退", async () => {
    mockStreams([makeCodec([primary, { ...backup, extra: "" }])]);
    const sources = await new BilibiliParser().getStreams("123");
    expect(sources).toMatchObject([
      { name: "主线", streams: [{ quality: 10000, url: "https://primary.invalid/live.flv" }] },
      { name: "备线1", streams: [{ quality: 10000, url: "https://backup.invalid/live.flv" }] },
    ]);
    expect(getRoomPlayInfo).toHaveBeenCalledTimes(1);
  });

  it.each([410, 429])("已有主线时遇到 %i 不复用旧地址，下次独立查询可以选备线", async (status) => {
    const parser = new BilibiliParser();
    mockStreams([makeCodec([primary])]);
    getRoomPlayInfo.mockRejectedValueOnce(Object.assign(new Error("模拟取流失败"), { status }));
    mockStreams([makeCodec([null, backup])]);

    const initial = await parser.getStreams("123");
    expect(initial.map((s) => s.name)).toEqual(["主线"]);
    await expect(parser.getStreams("123")).rejects.toMatchObject({ code: "PARSE_ERROR" });
    expect(getRoomPlayInfo).toHaveBeenCalledTimes(2);

    const refreshed = await parser.getStreams("123");
    expect(refreshed).toMatchObject([
      { name: "备线1", streams: [{ url: "https://backup.invalid/live.flv?line=2" }] },
    ]);
    expect(getRoomPlayInfo).toHaveBeenCalledTimes(3);
  });

  it("连续 128 条坏线路不触发额外请求和日志，保留最后一条备线", async () => {
    const logs = (["log", "warn", "error"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}),
    );
    try {
      const invalid = { host: "https://main.invalid:99999", extra: "?line=1" };
      mockStreams([makeCodec([...Array(128).fill(invalid), backup])]);
      const sources = await new BilibiliParser().getStreams("123", { onlyAudio: true });
      expect(sources).toMatchObject([
        { name: "备线128", streams: [{ url: "https://backup.invalid/live.flv?line=2" }] },
      ]);
      expect(getRoomPlayInfo).toHaveBeenCalledTimes(1);
      expect(getRoomPlayInfo.mock.calls[0][2].onlyAudio).toBe(true);
      for (const log of logs) expect(log).not.toHaveBeenCalled();
    } finally {
      for (const log of logs) log.mockRestore();
    }
  });
});
