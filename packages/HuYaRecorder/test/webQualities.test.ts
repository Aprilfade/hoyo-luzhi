import { describe, expect, it } from "vitest";
import {
  backup,
  boundary,
  createDownloader,
  hd,
  makeUrl,
  options,
  original,
  page,
  primary,
  recorderWithState,
  response,
} from "./webFixture.js";
import { getRoomInfo } from "../src/huya_api.js";
import { getInfo, getStream } from "../src/stream.js";

const full = { bitRate: -1, desc: "真原画" };
const invalidTable = "虎牙网页画质列表异常";

describe("虎牙网页画质列表", () => {
  it("完整表保留原顺序、默认格式和严格匹配的码率", async () => {
    page.mockResolvedValueOnce(response([original, hd]));
    const result = await getStream({ ...options, strictQuality: true });
    expect(result.streams).toEqual([
      { bitRate: 0, desc: "原画" },
      { bitRate: 2000, desc: "超清" },
      full,
    ]);
    expect(result.currentStream).toMatchObject({ name: "超清", source: "AL" });
    expect(new URL(result.currentStream.url).searchParams.get("ratio")).toBe("2000");
    expect(page).toHaveBeenCalledTimes(1);
  });

  it("空表仍为未开播，真原画不能单独使录制启动", async () => {
    page.mockResolvedValueOnce(response([]));
    const { record, events } = recorderWithState();
    await expect(record()).resolves.toBeNull();
    expect(events()).toEqual([{ state: "idle" }]);
    expect(createDownloader).not.toHaveBeenCalled();
    expect(page).toHaveBeenCalledTimes(1);
  });

  it("首项为空时开播查询保留后续有效画质", async () => {
    page.mockResolvedValueOnce(response([null, hd]));
    await expect(getInfo(options.channelId)).resolves.toMatchObject({ living: true, roomId: 123 });
    expect(page).toHaveBeenCalledTimes(1);
  });

  it("缺码率项不抢占自动回退的第一档，也不进入可选列表", async () => {
    page.mockResolvedValueOnce(response([{ sDisplayName: "无档位" }, hd, original]));
    const result = await getStream({ ...options, quality: 500 });
    expect(result.currentStream.name).toBe("超清");
    expect(new URL(result.currentStream.url).searchParams.get("ratio")).toBe("2000");
    expect(result.streams).toEqual([
      { bitRate: 2000, desc: "超清" },
      { bitRate: 0, desc: "原画" },
      full,
    ]);
  });

  it("中间有空项时可回退至备线，使用后方命中档位", async () => {
    page.mockResolvedValueOnce(response([original, null, hd], [backup]));
    const result = await getStream({ ...options, strictQuality: true });
    expect(result.currentStream).toMatchObject({ source: "TX", name: "超清" });
    expect(new URL(result.currentStream.url).pathname).toBe("/second.flv");
    expect(page).toHaveBeenCalledTimes(1);
  });

  it.each([410, 429])("网页查询返回 %i 时保留错误，不重试，下一次独立取流可恢复", async (status) => {
    const error = Object.assign(new Error("模拟网页查询失败"), { status });
    page.mockRejectedValueOnce(error).mockResolvedValueOnce(response([hd]));
    await expect(getStream(options)).rejects.toBe(error);
    expect(page).toHaveBeenCalledTimes(1);
    expect(makeUrl).not.toHaveBeenCalled();
    expect((await getStream(options)).currentStream.name).toBe("超清");
    expect(page).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["缺失", undefined],
    ["为空值", null],
    ["类型错误", { iBitRate: 0 }],
    ["全为空项", [null, null]],
    ["全无合法码率", [{}, { iBitRate: "2000" }, { iBitRate: -1 }]],
  ] as const)("有线路但画质表%s时提示检查失败，不误报开播或静默下播", async (_, list) => {
    page.mockResolvedValue(response(list));
    const { record, events } = recorderWithState();
    await expect(record()).rejects.toThrow(invalidTable);
    expect(events()).toEqual([{ state: "check-error", msg: "检查失败，" + invalidTable }]);
    expect(page).toHaveBeenCalledTimes(1);
    expect(makeUrl).not.toHaveBeenCalled();
    expect(createDownloader).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("画质列表全坏时不允许用真原画绕过检查", async () => {
    page.mockResolvedValueOnce(response([{ iBitRate: -1, sDisplayName: "无效" }]));
    await expect(getStream({ ...options, quality: -1, strictQuality: true })).rejects.toThrow(
      invalidTable,
    );
    expect(makeUrl).not.toHaveBeenCalled();
  });

  it("字符串码率不可通过严格匹配，也不可用于自动回退", async () => {
    page.mockResolvedValue(response([{ iBitRate: "2000", sDisplayName: "错误项" }, original]));
    await expect(getStream({ ...options, strictQuality: true })).rejects.toThrow("strictQuality");
    const { currentStream } = await getStream(options);
    expect(currentStream.name).toBe("原画");
    expect(new URL(currentStream.url).searchParams.has("ratio")).toBe(false);
    expect(page).toHaveBeenCalledTimes(2);
  });

  it("保留零、未知正整数和重复档位的顺序，跳过非法数值和本地保留值", async () => {
    const list = [
      { iBitRate: -1 },
      { iBitRate: -2 },
      { iBitRate: 1.5 },
      { iBitRate: Number.MAX_SAFE_INTEGER + 1 },
      { iBitRate: false },
      { iBitRate: null },
      original,
      { iBitRate: 3333, sDisplayName: "新档位" },
      hd,
      { iBitRate: 2000, sDisplayName: "另一名称" },
    ];
    page.mockResolvedValueOnce(response(list));
    const result = await getStream(options);
    expect(result.streams).toEqual([
      { bitRate: 0, desc: "原画" },
      { bitRate: 3333, desc: "新档位" },
      { bitRate: 2000, desc: "超清" },
      { bitRate: 2000, desc: "另一名称" },
      full,
    ]);
    expect(result.currentStream.name).toBe("超清");
  });

  it("同一录制器观看与录制均跳过空项，展示名称与下载码率一致", async () => {
    page.mockResolvedValue(
      response([null, original, { iBitRate: 2000, sDisplayName: "  超清　" }, null]),
    );
    const { recorder, record, events } = recorderWithState();
    const watched = await recorder.getStream();
    expect(watched.name).toBe("超清");
    await expect(record()).rejects.toBe(boundary);
    expect(events()).toEqual([{ state: "idle" }, { state: "recording" }]);
    expect(recorder.usedStream).toBe("超清");
    expect(recorder.availableStreams).toEqual(["原画", "超清", "真原画"]);
    expect(createDownloader).toHaveBeenCalledTimes(1);
    expect(createDownloader.mock.calls[0][1].url).toBe(watched.url);
    expect(new URL(watched.url).searchParams.get("ratio")).toBe("2000");
    expect(page).toHaveBeenCalledTimes(3);
  });

  it("空画质表不生成虚假的真原画候选，空线路也不会被判定为开播", async () => {
    page.mockResolvedValueOnce(response([])).mockResolvedValueOnce(response([null, hd], []));
    const empty = await getRoomInfo(options.channelId);
    expect(empty.living).toBe(false);
    expect(empty.streams).toEqual([]);
    expect(empty.sources).toEqual([]);
    await expect(getStream(options)).rejects.toThrow("when living");
    expect(page).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["flv", "flv"],
    ["hls", "m3u8"],
  ] as const)("%s 下真原画仅追加一次，使用去掉转码标记的地址", async (format, suffix) => {
    const both = {
      ...primary,
      sHlsUrl: primary.sFlvUrl,
      sHlsUrlSuffix: "m3u8",
      sHlsAntiCode: primary.sFlvAntiCode,
    };
    page.mockResolvedValueOnce(response([null, { iBitRate: -1 }, original], [both]));
    const result = await getStream({
      ...options,
      formatPriorities: [format],
      quality: -1,
      strictQuality: true,
    });
    expect(result.streams).toEqual([{ bitRate: 0, desc: "原画" }, full]);
    expect(result.currentStream.name).toBe("真原画");
    const url = new URL(result.currentStream.url);
    expect(url.pathname).toBe("/first." + suffix);
    expect(url.searchParams.has("ratio")).toBe(false);
    expect(page).toHaveBeenCalledTimes(1);
  });

  it("零码率原画严格匹配不改地址，缺名时与真原画区分", async () => {
    page.mockResolvedValueOnce(response([null, hd, { iBitRate: 0, sDisplayName: "　" }]));
    const result = await getStream({ ...options, quality: 0, strictQuality: true });
    expect(result.currentStream.name).toBe("原画");
    const url = new URL(result.currentStream.url);
    expect(url.pathname).toBe("/first-imgplus.flv");
    expect(url.searchParams.has("ratio")).toBe(false);
    expect(page).toHaveBeenCalledTimes(1);
  });

  it("空白、仅含不可见字符和非文本名称按有效位置编号，保留可读的组合字符", async () => {
    const label = "合成 👩\u200d💻";
    const list = [
      {},
      { iBitRate: 0 },
      { iBitRate: 2000, sDisplayName: " \u200b\u0000\ufe0f" },
      { iBitRate: 500, sDisplayName: { url: primary.sFlvUrl } },
      { iBitRate: 4000, sDisplayName: "　 " },
      { iBitRate: 8000, sDisplayName: " " + label + " " },
    ];
    page.mockResolvedValue(response(list));
    const { recorder, record } = recorderWithState();
    await expect(record()).rejects.toBe(boundary);
    expect(recorder.usedStream).toBe("未命名画质 2");
    expect(recorder.availableStreams).toEqual([
      "原画",
      "未命名画质 2",
      "未命名画质 3",
      "未命名画质 4",
      label,
      "真原画",
    ]);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("开播后第二次查询画质全坏时发出检查失败，不复用开播候选", async () => {
    page.mockResolvedValueOnce(response([hd])).mockResolvedValueOnce(response([null, {}]));
    const { record, events } = recorderWithState();
    await expect(record()).rejects.toThrow(invalidTable);
    expect(events()).toEqual([
      { state: "idle" },
      { state: "check-error", msg: "检查失败，" + invalidTable },
    ]);
    expect(createDownloader).not.toHaveBeenCalled();
    expect(makeUrl).toHaveBeenCalledTimes(1);
    expect(page).toHaveBeenCalledTimes(2);
  });

  it.each([410, 429])("录制前第二次查询遇到 %i 后，独立恢复只使用新画质和新线路", async (status) => {
    const failure = Object.assign(new Error("模拟查询失败"), { status });
    page
      .mockResolvedValueOnce(response([null, hd]))
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce(response([hd]))
      .mockResolvedValueOnce(response([null, original], [backup]));
    const { recorder, record, events } = recorderWithState();
    await expect(record()).rejects.toBe(failure);
    expect(page).toHaveBeenCalledTimes(2);
    expect(createDownloader).not.toHaveBeenCalled();
    await expect(record()).rejects.toBe(boundary);
    expect(events()).toEqual([
      { state: "idle" },
      { state: "check-error", msg: "检查失败，模拟查询失败" },
      { state: "idle" },
      { state: "recording" },
    ]);
    expect(recorder.availableStreams).toEqual(["原画", "真原画"]);
    expect(recorder.usedStream).toBe("原画");
    expect(recorder.usedSource).toBe("TX");
    expect(createDownloader).toHaveBeenCalledTimes(1);
    const url = new URL(createDownloader.mock.calls[0][1].url);
    expect(url.pathname).toBe("/second.flv");
    expect(url.searchParams.has("ratio")).toBe(false);
    expect(page).toHaveBeenCalledTimes(4);
  });

  it("明确空表时跳过地址生成，残留线路的处理错误不应遮蔽未开播状态", async () => {
    page.mockResolvedValueOnce(response([]));
    makeUrl.mockImplementationOnce(() => {
      throw new Error("不应处理残留线路");
    });
    const { record, events } = recorderWithState();
    await expect(record()).resolves.toBeNull();
    expect(events()).toEqual([{ state: "idle" }]);
    expect(makeUrl).not.toHaveBeenCalled();
    expect(createDownloader).not.toHaveBeenCalled();
    expect(page).toHaveBeenCalledTimes(1);
  });

  it.each([64, 128])("长表 %i 项末尾匹配，仅查询和生成地址各一次", async (size) => {
    const list = Array.from({ length: size }, (_, i) => (i % 2 === 0 ? null : original));
    list[size - 1] = hd;
    page.mockResolvedValueOnce(response(list));
    const result = await getStream({ ...options, strictQuality: true });
    expect(result.streams).toHaveLength(size / 2 + 1);
    expect(result.streams.at(-2)).toEqual({ desc: "超清", bitRate: 2000 });
    expect(result.streams.at(-1)).toEqual(full);
    expect(result.currentStream.name).toBe("超清");
    expect(page).toHaveBeenCalledTimes(1);
    expect(makeUrl).toHaveBeenCalledTimes(1);
  });
});
