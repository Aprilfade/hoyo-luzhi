import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getStream } from "../src/stream.js";

const { getStreams } = vi.hoisted(() => ({ getStreams: vi.fn() }));
vi.mock("@bililive-tools/manager", () => ({ utils: {} }));
vi.mock("@bililive-tools/stream-get", () => ({
  TikTokParser: class {
    getStreams = getStreams;
  },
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
const stream = { quality: "origin", format: "flv", url: "https://media.invalid/main.flv" };

describe("TikTok 合成取流故障", () => {
  beforeEach(() => {
    getStreams.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("首源为空流时提示无可用直播流", async () => {
    getStreams.mockResolvedValueOnce([{ name: "自动", streams: [] }]);
    await expect(getStream(options)).rejects.toThrow("没有可用的 TikTok 直播流");
  });

  it("uses a later source when the first source has no streams", async () => {
    getStreams.mockResolvedValueOnce([
      { name: "primary", streams: [] },
      { name: "backup", streams: [stream] },
    ]);

    const result = await getStream(options);

    expect(result.currentStream).toMatchObject({ source: "backup", url: stream.url });
    expect(result.sources.map((source) => source.name)).toEqual(["primary", "backup"]);
  });

  it("skips a source with missing streams when a backup is usable", async () => {
    getStreams.mockResolvedValueOnce([
      { name: "missing-streams" },
      { name: "backup", streams: [stream] },
    ] as never);

    const result = await getStream(options);

    expect(result.currentStream.source).toBe("backup");
    expect(result.sources.map((source) => source.name)).toEqual(["backup"]);
  });

  it.each([undefined, null, {}, [null], [{ name: "missing-streams" }]])(
    "rejects a missing or malformed source list",
    async (malformedSources) => {
      getStreams.mockResolvedValueOnce(malformedSources as never);

      await expect(getStream(options)).rejects.toThrow("没有可用的 TikTok 直播流");
      expect(getStreams).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    [410, "地址过期"],
    [429, "请求限流"],
  ] as const)("%i %s 时保留错误且不重复请求", async (status, message) => {
    const error = Object.assign(new Error(message), { status });
    getStreams.mockRejectedValueOnce(error);

    await expect(getStream(options)).rejects.toBe(error);
    expect(getStreams).toHaveBeenCalledTimes(1);
  });

  it("缺少编码信息时不将未知编码当作强制 HEVC", async () => {
    getStreams.mockResolvedValueOnce([{ name: "自动", streams: [stream] }]);
    await expect(getStream({ ...options, codecName: "hevc_only" })).rejects.toThrow(
      "未找到可用的录制流",
    );
  });

  it("仅偏好 HEVC 时可回退到同画质的 AVC 地址", async () => {
    getStreams.mockResolvedValueOnce([{ name: "自动", streams: [{ ...stream, codec: "avc" }] }]);
    const result = await getStream({ ...options, codecName: "hevc" });
    expect(result.currentStream.url).toBe(stream.url);
    expect(getStreams).toHaveBeenCalledTimes(1);
  });

  describe("画质名称的回退与隔离", () => {
    it.each([410, 429])("遇到 %i 后同一画质不会沿用早先的描述", async (status) => {
      const error = Object.assign(new Error("模拟查询失败"), { status });
      const item = { ...stream, quality: "extra" };
      const first = { ...item, qualityDesc: "前一场" };
      getStreams
        .mockResolvedValueOnce([{ name: "自动", streams: [first] }])
        .mockRejectedValueOnce(error)
        .mockResolvedValueOnce([{ name: "自动", streams: [item] }]);

      expect((await getStream(options)).currentStream.name).toBe("前一场");
      await expect(getStream(options)).rejects.toBe(error);
      const next = await getStream(options);
      expect(next.currentStream.name).toBe("extra");
      expect(next.streams).toEqual([{ desc: "extra" }]);
      expect(getStreams).toHaveBeenCalledTimes(3);
    });

    it("长列表同键补全描述时保序，描述读取次数随候选数线性增长", async () => {
      async function countReads(size: number) {
        let reads = 0;
        const candidates = Array.from({ length: size }, (_, i) => ({
          ...stream,
          quality: "level-" + i,
          get qualityDesc() {
            reads++;
            return " ";
          },
        }));
        const backups = candidates.map(({ quality }, i) => ({
          ...stream,
          quality,
          get qualityDesc() {
            reads++;
            return "档位 " + i;
          },
        }));
        getStreams.mockResolvedValueOnce([
          { name: "自动", streams: [...candidates, ...backups.reverse()] },
        ]);
        const result = await getStream(options);
        expect(result.currentStream.name).toBe("档位 0");
        expect(result.streams).toHaveLength(size);
        expect(result.streams.at(-1)?.desc).toBe("档位 " + (size - 1));
        // 两组各有 size 条，选中项还需检查自身的描述。
        expect(reads).toBeLessThanOrEqual(2 * size + 1);
        return reads;
      }
      const small = await countReads(64);
      const large = await countReads(128);
      expect(large).toBeLessThan(3 * small);
      expect(getStreams).toHaveBeenCalledTimes(2);
    });

    it.each([
      ["键缺失", undefined, undefined],
      ["键和描述均为非字符串", 77, { title: "不应展示" }],
      ["空白键和不可见描述", "\u3000", "\ufe0f"],
    ] as const)("%s时使用固定提示，不显示流地址或改动源字段", async (_, key, desc) => {
      const candidate = Object.freeze({ ...stream, quality: key, qualityDesc: desc });
      getStreams.mockResolvedValueOnce([
        { name: "主线", streams: [] },
        { name: "备线", streams: Object.freeze([candidate]) },
      ]);
      const result = await getStream(options);

      expect(result.currentStream).toMatchObject({
        source: "备线",
        name: "未知画质",
        url: stream.url,
      });
      expect(result.streams).toEqual([{ desc: "未知画质" }]);
      expect(result.sources[1].streams[0]).toBe(candidate);
      expect(getStreams).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["首个描述为空", " ", "影院", "影院", "影院"],
      ["选中编码的描述为空", "影院", "", "影院", "影院"],
      ["两个描述都可用", "影院", "影院增强", "影院", "影院增强"],
    ])("%s时同键去重，保留强制编码和首个可读描述", async (_, avc, hevc, list, name) => {
      const main = { ...stream, quality: "custom", qualityDesc: avc, codec: "avc" };
      const url = "https://media.invalid/other.flv";
      const video = { ...main, qualityDesc: hevc, codec: "HEVC", url };
      const other = { ...stream, quality: "other", qualityDesc: "另一档" };
      getStreams.mockResolvedValueOnce([{ name: "自动", streams: [main, other, video] }]);

      const result = await getStream({ ...options, codecName: "hevc_only" });
      expect(result.currentStream).toMatchObject({ name, url });
      expect(result.streams).toEqual([{ desc: list }, { desc: "另一档" }]);
      expect(getStreams).toHaveBeenCalledTimes(1);
    });
  });

  describe("录制同档视频的备用来源", () => {
    const recording = { ...options, forRecording: true };
    const audio = Object.freeze({ ...stream, url: stream.url + "?only_audio=1" });

    it("主线缺流表且备线仅有同档音频与坏条目时，固定报错且不输出警告", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      getStreams.mockResolvedValueOnce([
        { name: "主线" },
        { name: "备线", streams: [null, { quality: "origin" }, audio] },
      ]);
      await expect(getStream(recording)).rejects.toThrow(/^未找到可用的录制流$/);
      expect(getStreams).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
    });

    it("空主线转备线后不改写同档候选，观看与录制各自按入口选取", async () => {
      const video = Object.freeze({
        ...stream,
        format: "hls",
        url: "https://media.invalid/v.m3u8",
      });
      const candidates = Object.freeze([audio, video]);
      const sources = [
        { name: "主线", streams: [] },
        { name: "备线", streams: candidates },
      ];
      getStreams.mockResolvedValue(sources);
      const result = await getStream(recording);
      expect(result.currentStream).toMatchObject({
        source: "备线",
        url: video.url,
        onlyAudio: false,
      });
      expect(result.sources[1].streams).toEqual(candidates);
      expect((await getStream(options)).currentStream.onlyAudio).toBe(true);
      expect(getStreams).toHaveBeenCalledTimes(2);
    });

    it("同档末项才有视频时，地址读取次数随候选数线性增长", async () => {
      async function countReads(size: number) {
        let reads = 0;
        const items = Array.from({ length: size }, () => ({
          ...stream,
          get url() {
            reads++;
            return audio.url;
          },
        }));
        getStreams.mockResolvedValueOnce([{ name: "主线", streams: [...items, stream] }]);
        const result = await getStream(recording);
        expect(result.currentStream.url).toBe(stream.url);
        expect(result.streams).toHaveLength(1);
        return reads;
      }
      const small = await countReads(64);
      const large = await countReads(128);
      expect(small).toBeGreaterThanOrEqual(64);
      expect(large).toBeLessThan(3 * small);
      expect(getStreams).toHaveBeenCalledTimes(2);
    });
  });

  describe("缺档回退与备用来源", () => {
    const audio = Object.freeze({ ...stream, quality: " AO " });
    const video = Object.freeze({
      ...stream,
      quality: "hd",
      url: "https://media.invalid/video.flv",
    });

    it.each([410, 429])("空主线转备线后遇到 %i，不复用旧视频或改选音频", async (status) => {
      const candidates = Object.freeze([audio, video]);
      const failure = Object.assign(new Error("模拟查询失败"), { status });
      const fresh = { ...video, url: "https://media.invalid/fresh.flv" };
      getStreams
        .mockResolvedValueOnce([
          { name: "主线", streams: [] },
          { name: "备线", streams: candidates },
        ])
        .mockRejectedValueOnce(failure)
        .mockResolvedValueOnce([{ name: "新线路", streams: [audio, fresh] }]);
      const first = await getStream(options);
      expect(first.currentStream).toMatchObject({ source: "备线", url: video.url });
      expect(first.sources[1].streams).toEqual(candidates);
      await expect(getStream(options)).rejects.toBe(failure);
      expect(getStreams).toHaveBeenCalledTimes(2);
      const next = await getStream(options);
      expect(next.currentStream).toMatchObject({ source: "新线路", url: fresh.url });
      expect(getStreams).toHaveBeenCalledTimes(3);
    });

    it("主线缺流表且备线只有音频时，视频请求停止回退且无警告", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      getStreams.mockResolvedValueOnce([
        { name: "主线" },
        { name: "备线", streams: [null, { format: "flv" }, audio] },
      ]);
      await expect(getStream(options)).rejects.toThrow(/^未找到可用的录制流$/);
      expect(getStreams).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
    });

    it("视频位于连续纯音频档位之后，地址读取次数随列表线性增长", async () => {
      async function countReads(size: number) {
        let reads = 0;
        const candidates = Array.from({ length: size }, (_, index) => ({
          ...stream,
          quality: "level-" + index,
          get url() {
            reads++;
            return "https://media.invalid/audio.flv?only_audio=1";
          },
        }));
        getStreams.mockResolvedValueOnce([{ name: "备线", streams: [...candidates, video] }]);
        const result = await getStream({ ...options, codecName: "hevc" });
        expect(result.currentStream.url).toBe(video.url);
        expect(result.streams).toHaveLength(size + 1);
        return reads;
      }
      const small = await countReads(64);
      const large = await countReads(128);
      expect(large).toBeLessThan(3 * small);
      expect(getStreams).toHaveBeenCalledTimes(2);
    });
  });

  describe("同一来源的强制编码回退", () => {
    const forced = { ...options, codecName: "hevc_only" } as const;
    const main = Object.freeze({ ...stream, codec: "avc" });
    const video = Object.freeze({
      ...stream,
      quality: "hd",
      codec: "HEVC",
      url: "https://media.invalid/hd.flv",
    });

    it.each([" ao ", "AO"])("备线中跳过带有 %s 标记的音频画质，继续找视频", async (quality) => {
      const audio = { ...video, quality, url: "https://media.invalid/audio.flv" };
      const candidates = Object.freeze([main, Object.freeze(audio), video]);
      getStreams.mockResolvedValueOnce([
        { name: "主线", streams: [] },
        { name: "备线", streams: candidates },
      ]);
      const result = await getStream(forced);
      expect(result.currentStream).toMatchObject({
        source: "备线",
        name: "超清",
        url: video.url,
        onlyAudio: false,
      });
      expect(result.sources[1].streams).toEqual(candidates);
      expect(getStreams).toHaveBeenCalledTimes(1);
    });

    it("缺画质键、缺编码及纯音频候选不阻断后面的可用视频", async () => {
      const candidates = [
        main,
        { ...video, quality: null },
        { ...video, quality: "uhd", codec: undefined },
        { ...video, quality: "sd", url: "https://media.invalid/sd.flv?only_audio=1" },
        video,
      ];
      getStreams.mockResolvedValueOnce([{ name: "自动", streams: candidates }]);
      const result = await getStream(forced);
      expect(result.currentStream).toMatchObject({ name: "超清", url: video.url });
      expect(getStreams).toHaveBeenCalledTimes(1);
    });

    it("强制编码位于长列表末尾时保留画质次序，避免逐项回扫整个列表", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      async function countReads(size: number) {
        let reads = 0;
        const candidates = Array.from({ length: size }, (_, index) => ({
          ...main,
          get quality() {
            reads++;
            return "level-" + index;
          },
        }));
        getStreams.mockResolvedValueOnce([
          { name: "自动", streams: [main, ...candidates, video, { ...video, format: "hls" }] },
        ]);
        const result = await getStream(forced);
        expect(result.currentStream.url).toBe(video.url);
        expect(result.streams).toHaveLength(size + 2);
        expect(result.streams[1].desc).toBe("level-0");
        expect(result.streams.at(-1)?.desc).toBe("hd");
        return reads;
      }
      // 计数属性读取，不以机器耗时作为门槛。两倍候选应明显低于四倍读取。
      const small = await countReads(64);
      const large = await countReads(128);
      expect(large).toBeLessThan(3 * small);
      expect(getStreams).toHaveBeenCalledTimes(2);
      expect(warn).not.toHaveBeenCalled();
    });

    it.each([410, 429])("一次回退成功后遇到 %i 不重复查询或复用旧流", async (status) => {
      const failure = Object.assign(new Error("合成故障"), { status });
      const next = { ...video, quality: "origin", url: "https://media.invalid/next.flv" };
      getStreams
        .mockResolvedValueOnce([{ name: "自动", streams: [main, video] }])
        .mockRejectedValueOnce(failure)
        .mockResolvedValueOnce([{ name: "自动", streams: [next] }]);
      expect((await getStream(forced)).currentStream.url).toBe(video.url);
      await expect(getStream(forced)).rejects.toBe(failure);
      expect(getStreams).toHaveBeenCalledTimes(2);
      expect((await getStream(forced)).currentStream.url).toBe(next.url);
      expect(getStreams).toHaveBeenCalledTimes(3);
    });
  });

  describe("流地址校验与回退", () => {
    const hls = { ...stream, format: "hls", url: "https://media.invalid/backup.m3u8" };
    const broken = { ...stream, url: "missing-host.flv" };

    it("首个地址损坏时保留同源 HLS，优先于下一来源", async () => {
      getStreams.mockResolvedValueOnce([
        { name: "主线", streams: [broken, hls] },
        { name: "备线", streams: [stream] },
      ]);

      const result = await getStream(options);

      expect(result.currentStream).toMatchObject({ source: "主线", url: hls.url });
      expect(result.sources[0].streams).toEqual([hls]);
      expect(getStreams).toHaveBeenCalledTimes(1);
    });

    it("首源只有空白地址时转到备线，保留来源顺序", async () => {
      getStreams.mockResolvedValueOnce([
        { name: "主线", streams: [{ ...stream, url: "  " }] },
        { name: "备线", streams: [stream] },
      ]);

      const result = await getStream(options);

      expect(result.currentStream).toMatchObject({ source: "备线", url: stream.url });
      expect(result.sources).toEqual([
        { name: "主线", streams: [] },
        { name: "备线", streams: [stream] },
      ]);
      expect(getStreams).toHaveBeenCalledTimes(1);
    });

    it("连续损坏的地址不会引起重复取流或解析警告", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const invalid = Array.from({ length: 256 }, (_, i) => ({
        ...stream,
        url: "https://media.invalid:99999/" + i,
      }));
      getStreams.mockResolvedValueOnce([{ name: "主线", streams: [...invalid, stream] }]);

      const result = await getStream(options);

      expect(warn.mock.calls.length).toBe(0);
      expect(getStreams).toHaveBeenCalledTimes(1);
      expect(result.sources[0].streams).toEqual([stream]);
      expect(result.currentStream.url).toBe(stream.url);
    });

    it.each([
      ["空条目", null],
      ["缺少地址", { quality: "origin" }],
      ["非字符串地址", { ...stream, url: [stream.url] }],
      ["空字符串", { ...stream, url: "" }],
      ["相对地址", broken],
      ["本地文件", { ...stream, url: "file:///sample.flv" }],
      ["缺少主机", { ...stream, url: "https:///clip.flv" }],
      ["主机名损坏", { ...stream, url: "https://bad host.invalid/live" }],
      ["地址内换行", { ...stream, url: "https://media.invalid/a\nb" }],
      ["地址内空字符", { ...stream, url: "https://media.invalid/a\0b" }],
      ["反斜杠路径", { ...stream, url: "https://media.invalid\\live.flv" }],
    ] as const)("仅有%s时返回既有无流错误", async (_, invalid) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      getStreams.mockResolvedValueOnce([{ name: "主线", streams: [invalid] }]);

      await expect(getStream(options)).rejects.toThrow(/^没有可用的 TikTok 直播流$/);
      expect(warn.mock.calls.length).toBe(0);
      expect(getStreams).toHaveBeenCalledTimes(1);
    });

    it("同源空条目不阻断后续有效流，坏地址也不出现在备线列表", async () => {
      getStreams.mockResolvedValueOnce([
        { name: "主线", streams: [null, stream] },
        { name: "备线", streams: [broken, hls] },
      ]);

      const result = await getStream(options);

      expect(result.currentStream.url).toBe(stream.url);
      expect(result.sources.map((source) => source.streams)).toEqual([[stream], [hls]]);
    });

    it("仅裁掉外围空白，保留 HTTP 大小写、重复参数和音频标记，不改写输入", async () => {
      const url = "HTTP://media.invalid/a%2Fb.flv?part=a%2Fb&part=c+d&only_audio=1";
      const item = Object.freeze({ ...stream, url: "  " + url + "  " });
      const source = Object.freeze({ name: "主线", streams: Object.freeze([item]) });
      getStreams.mockResolvedValueOnce(Object.freeze([source]));

      const result = await getStream(options);

      expect(result.currentStream).toMatchObject({ url, onlyAudio: true });
      expect(result.sources[0].streams[0].url).toBe(url);
      expect(item.url).toBe("  " + url + "  ");
    });
  });
});
