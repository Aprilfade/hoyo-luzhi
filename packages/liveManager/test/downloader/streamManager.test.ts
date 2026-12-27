import fs from "fs/promises";

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { BililiveDownloader } from "../../src/downloader/BililiveDownloader.js";
import { StreamManager, Segment } from "../../src/downloader/streamManager";
import type { EventEmitter } from "node:events";

vi.mock("../../src/xml_stream_controller", () => {
  const makeController = (recordStartTimestamp: number) => ({
    data: {
      meta: { recordStartTimestamp },
      pendingMessages: [],
    },
    addMessage: vi.fn(),
    setMeta: vi.fn(),
    flush: vi.fn(),
    getStats: vi.fn().mockReturnValue({
      danmaNum: 3,
      uniqMember: 2,
      scNum: 1,
      guardNum: 0,
      danmaStats: {
        danmaTimeline: {
          interval: 5,
          data: [2, 1],
        },
      },
    }),
  });
  return {
    createRecordExtraDataController: () => makeController(Date.now()),
    createPendingXmlController(recordStartTimestamp: number) {
      const controller = makeController(recordStartTimestamp);
      return { controller, startWriting: () => controller, matchesSavedFile: async () => true };
    },
  };
});
vi.mock("../../src/utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/utils.js")>()),
  ensureFolderExist: vi.fn(),
}));

beforeEach(() => {
  const slot = { dev: 1n, ino: 2n, size: 0n, birthtimeNs: 3n, isFile: () => true };
  vi.spyOn(fs, "open").mockResolvedValue({
    stat: async () => slot,
    close: async () => {},
  } as Awaited<ReturnType<typeof fs.open>>);
  vi.spyOn(fs, "lstat").mockResolvedValue(slot as Awaited<ReturnType<typeof fs.lstat>>);
  vi.spyOn(fs, "unlink").mockResolvedValue();
  vi.spyOn(fs, "rename").mockResolvedValue();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("StreamManager", () => {
  let getSavePathMock: any;
  let streamManager: StreamManager;
  let dateNowSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    getSavePathMock = vi.fn().mockReturnValue("mocked/path");
    dateNowSpy = vi.spyOn(Date, "now");
  });

  function openStream(segmented = true) {
    streamManager = new StreamManager(getSavePathMock, segmented, false, "ffmpeg", "ts");
    vi.spyOn(streamManager, "emit");
  }

  afterEach(async () => {
    await streamManager.handleVideoCompleted();
  });

  it("should initialize StreamManager with Segment", () => {
    openStream();
    expect(streamManager).toBeInstanceOf(StreamManager);
    // @ts-ignore
    expect(streamManager.segment).toBeDefined();
  });

  it("should handle video started with segment", async () => {
    openStream();
    const stderrLine = "Opening 'mockedFilename.ts' for writing";

    await streamManager.handleVideoStarted(stderrLine);
    expect(streamManager.emit).toHaveBeenCalledWith("videoFileCreated", {
      filename: "mocked/path.ts",
      cover: "",
      title: "",
      rawFilename: "mockedFilename.ts",
    });
  });

  it("should keep the initial timestamp for the first segment", async () => {
    dateNowSpy.mockReturnValueOnce(1000).mockReturnValueOnce(2000);
    getSavePathMock = vi.fn(({ startTime, extraMs }) =>
      extraMs ? `mocked/path-${startTime}-extra` : `mocked/path-${startTime}`,
    );
    openStream();

    await streamManager.handleVideoStarted("Opening 'mockedFilename.ts' for writing");

    expect(getSavePathMock).toHaveBeenNthCalledWith(1, { startTime: 1000 });
    expect(getSavePathMock).toHaveBeenNthCalledWith(2, {
      startTime: 1000,
      title: undefined,
    });
    expect(streamManager.emit).toHaveBeenCalledWith("videoFileCreated", {
      filename: "mocked/path-1000.ts",
      cover: "",
      title: "",
      rawFilename: "mockedFilename.ts",
    });
  });

  it("should handle video completed with segment", async () => {
    openStream();
    const stderrLine = "Opening 'mockedFilename.ts' for writing";

    await streamManager.handleVideoStarted(stderrLine);
    await streamManager.handleVideoCompleted();
    expect(streamManager.emit).toHaveBeenCalledWith("videoFileCompleted", {
      filename: "mocked/path.ts",
      stats: {
        danmaNum: 3,
        uniqMember: 2,
        scNum: 1,
        guardNum: 0,
        danmaStats: {
          danmaTimeline: {
            interval: 5,
            data: [2, 1],
          },
        },
      },
    });
  });

  it("should handle video started without segment", async () => {
    openStream(false);

    await streamManager.handleVideoStarted("frame=200  fps=100");
    expect(streamManager.emit).toHaveBeenCalledWith("videoFileCreated", {
      filename: "mocked/path.ts",
    });
  });

  it("should handle video completed without segment", async () => {
    openStream(false);

    await streamManager.handleVideoCompleted();
    expect(streamManager.emit).not.toHaveBeenCalledWith("videoFileCompleted", {
      filename: "mocked/path.ts",
    });
  });
});

describe("StreamManager lifecycle", () => {
  function observe(stream: EventEmitter) {
    const events: string[] = [];
    stream.on("videoFileCreated", ({ filename }) => events.push(`created ${filename}`));
    stream.on("videoFileCompleted", ({ filename }) => events.push(`completed ${filename}`));
    return events;
  }

  it("停止应等待已经开始的分段取得标题并完成重命名和弹幕收尾", async () => {
    vi.useFakeTimers();
    let resolveInfo!: (info: { title: string }) => void;
    const info = new Promise<{ title: string }>((resolve) => {
      resolveInfo = resolve;
    });
    const onUpdateLiveInfo = vi.fn(() => info);
    const stream = new StreamManager(({ title }) => title ?? "base", true, false, "ffmpeg", "ts", {
      onUpdateLiveInfo,
    });
    const events = observe(stream);

    const starting = stream.handleVideoStarted("Opening 'part.ts' for writing");
    await vi.advanceTimersByTimeAsync(0);
    expect(onUpdateLiveInfo).toHaveBeenCalledTimes(1);
    const stopping = stream.handleVideoCompleted().then(() => events.push("stopped"));
    await vi.advanceTimersByTimeAsync(1);
    expect(events).toEqual([]);
    resolveInfo({ title: "first" });
    await Promise.all([starting, stopping]);

    expect(events).toEqual(["created first.ts", "completed first.ts", "stopped"]);
    expect(fs.rename).toHaveBeenCalledExactlyOnceWith("part.ts", "first.ts");
    expect(stream.getExtraDataController()?.flush).toHaveBeenCalledTimes(1);
  });

  it("标题一直未返回时，下一段仍应完成配对，迟到标题不能改写已完成的段", async () => {
    vi.useFakeTimers();
    let resolveTitle!: (info: { title: string }) => void;
    const pending = new Promise<{ title: string }>((resolve) => {
      resolveTitle = resolve;
    });
    const onUpdateLiveInfo = vi
      .fn()
      .mockReturnValueOnce(pending)
      .mockResolvedValue({ title: "two" });
    const stream = new StreamManager(({ title }) => title ?? "base", true, false, "ffmpeg", "ts", {
      onUpdateLiveInfo,
    });
    const events = observe(stream);
    const debug = vi.fn();
    stream.on("DebugLog", debug);
    const first = stream.handleVideoStarted("Opening 'a.ts' for writing");
    await stream.handleVideoStarted("Opening unknown for writing");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    const next = stream.handleVideoStarted("Opening 'b.ts' for writing");
    await vi.advanceTimersByTimeAsync(9_999);
    expect(events).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(events).toEqual(["created base.ts", "completed base.ts", "created two.ts"]);
    expect(debug).toHaveBeenCalledWith({
      type: "error",
      text: expect.stringContaining("segment title timeout"),
    });
    await Promise.all([first, next, stream.handleVideoCompleted(), stream.handleVideoCompleted()]);
    resolveTitle({ title: "late" });
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual([
      "created base.ts",
      "completed base.ts",
      "created two.ts",
      "completed two.ts",
    ]);
    expect(vi.mocked(fs.rename).mock.calls).toEqual([
      ["a.ts", "base.ts"],
      ["b.ts", "two.ts"],
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("标题一直未返回时，手动停止仍应完成最后一段并忽略迟到的拒绝", async () => {
    vi.useFakeTimers();
    let rejectTitle!: (reason: Error) => void;
    const pending = new Promise<never>((_, reject) => {
      rejectTitle = reject;
    });
    const downloader = new BililiveDownloader(
      { url: "offline.flv", segment: 1, formatName: "flv", getSavePath: () => "fallback" },
      vi.fn(),
      () => pending,
    );
    const events = observe(downloader);
    downloader["command"].emit("stderr", "创建录制文件 'a.flv'");
    await vi.advanceTimersByTimeAsync(1);
    const stopping = downloader.stop().then(() => events.push("stopped"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(events).toEqual(["created fallback.flv", "completed fallback.flv", "stopped"]);
    await stopping;
    rejectTitle(new Error("late"));
    await vi.advanceTimersByTimeAsync(0);
    expect(fs.rename).toHaveBeenCalledExactlyOnceWith("a.flv", "fallback.flv");
    expect(downloader.getExtraDataController()?.flush).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("多段标题都挂起时，停止只等一轮标题，仍逐段收尾", async () => {
    vi.useFakeTimers();
    const onUpdateLiveInfo = vi.fn(() => new Promise<never>(() => {}));
    const getSavePath = vi
      .fn()
      .mockReturnValueOnce("base")
      .mockReturnValueOnce("one")
      .mockReturnValueOnce("two")
      .mockReturnValue("three");
    const stream = new StreamManager(getSavePath, true, false, "mesio", "flv", {
      onUpdateLiveInfo,
    });
    const events = observe(stream);
    const starting = stream.handleVideoStarted(
      "Opening segment path=a.flv\nOpening segment path=b.flv",
    );
    await vi.advanceTimersByTimeAsync(8_000);
    expect(events).toEqual([]);
    const next = stream.handleVideoStarted("Opening segment path=c.flv");
    const stopping = stream.handleVideoCompleted().then(() => events.push("stopped"));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(events).toEqual([
      "created one.flv",
      "completed one.flv",
      "created two.flv",
      "completed two.flv",
      "created three.flv",
      "completed three.flv",
      "stopped",
    ]);
    await Promise.all([starting, next, stopping]);
    expect(onUpdateLiveInfo).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fs.rename).mock.calls).toEqual([
      ["a.flv", "one.flv"],
      ["b.flv", "two.flv"],
      ["c.flv", "three.flv"],
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("标题在停止等待到期前返回时仍保留标题和封面，清理定时器", async () => {
    vi.useFakeTimers();
    const stream = new StreamManager(({ title }) => title ?? "base", true, true, "ffmpeg", "ts", {
      onUpdateLiveInfo: () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ title: "slow", cover: "cover" }), 9_999),
        ),
    });
    const created = vi.fn();
    stream.on("videoFileCreated", created);
    const starting = stream.handleVideoStarted("Opening 'a.ts' for writing");
    const stopping = stream.handleVideoCompleted();
    await vi.advanceTimersByTimeAsync(9_999);
    await Promise.all([starting, stopping]);
    expect(created).toHaveBeenCalledExactlyOnceWith({
      rawFilename: "a.ts",
      filename: "slow.ts",
      title: "slow",
      cover: "cover",
    });
    expect(fs.rename).toHaveBeenCalledExactlyOnceWith("a.ts", "slow.ts");
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["mesio", (file: string) => `Opening segment path=${file}`],
    ["bililive", (file: string) => `创建录制文件 '${file}'`],
  ] as const)("%s 连续分段和停止应按日志到达顺序逐个完成", async (type, line) => {
    vi.useFakeTimers();
    const onUpdateLiveInfo = vi
      .fn()
      .mockImplementationOnce(
        () => new Promise((resolve) => setTimeout(() => resolve({ title: "first" }), 50)),
      )
      .mockResolvedValueOnce({ title: "second" })
      .mockResolvedValueOnce({ title: "third" });
    const stream = new StreamManager(({ title }) => title ?? "base", true, true, type, "flv", {
      onUpdateLiveInfo,
    });
    const events = observe(stream);
    const firstChunk = stream.handleVideoStarted(`${line("a.flv")}\r\n${line("b.flv")}`);
    await vi.advanceTimersByTimeAsync(1);
    const pending = Promise.all([
      firstChunk,
      stream.handleVideoStarted(line("c.flv")),
      stream.handleVideoCompleted(),
    ]);
    await vi.advanceTimersByTimeAsync(48);
    expect(onUpdateLiveInfo).toHaveBeenCalledTimes(1);
    expect(events).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await pending;

    expect(vi.mocked(fs.rename).mock.calls).toEqual([
      ["a.flv", "first.flv"],
      ["b.flv", "second.flv"],
      ["c.flv", "third.flv"],
    ]);
    expect(events).toEqual([
      "created first.flv",
      "completed first.flv",
      "created second.flv",
      "completed second.flv",
      "created third.flv",
      "completed third.flv",
    ]);
  });

  it.each([
    ["ffmpeg", "Opening 'raw.ts' for writing"],
    ["bililive", "创建录制文件 'raw.ts'"],
    ["mesio", "Opening segment path=raw.ts"],
  ] as const)("%s 同一源文件重复通知不能重复完成或报源文件丢失", async (type, line) => {
    vi.useFakeTimers();
    vi.mocked(fs.rename).mockResolvedValueOnce().mockRejectedValue(new Error("missing source"));
    const onUpdateLiveInfo = vi
      .fn()
      .mockResolvedValueOnce({ title: "one" })
      .mockResolvedValue({ title: "two" });
    const stream = new StreamManager(({ title }) => title ?? "base", true, true, type, "ts", {
      onUpdateLiveInfo,
    });
    const events = observe(stream);
    const errors: string[] = [];
    stream.on("DebugLog", ({ type, text }) => {
      if (type === "error") errors.push(text);
    });
    const first = stream.handleVideoStarted(line);
    const duplicate = stream.handleVideoStarted(line);
    const stopped = stream.handleVideoCompleted();
    await vi.advanceTimersByTimeAsync(20_000);
    await Promise.all([first, duplicate, stopped, stream.handleVideoCompleted()]);
    expect({ events, errors, renames: vi.mocked(fs.rename).mock.calls.length }).toEqual({
      events: ["created one.ts", "completed one.ts"],
      errors: [],
      renames: 1,
    });
    expect(onUpdateLiveInfo).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("重复分段日志不启动标题倒计时，重复调用等待同一次标题查询", async () => {
    vi.useFakeTimers();
    let resolveTitle!: (info: { title: string }) => void;
    const title = new Promise<{ title: string }>((resolve) => {
      resolveTitle = resolve;
    });
    const onUpdateLiveInfo = vi.fn(() => title);
    const stream = new StreamManager(({ title }) => title ?? "base", true, true, "ffmpeg", "ts", {
      onUpdateLiveInfo,
    });
    const events = observe(stream);
    const first = stream.handleVideoStarted("Opening 'a.ts' for writing");
    await vi.advanceTimersByTimeAsync(1);
    const duplicate = stream
      .handleVideoStarted("[again] Opening 'a.ts' for writing")
      .then(() => events.push("duplicate returned"));
    await vi.advanceTimersByTimeAsync(11_000);
    expect(events).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    resolveTitle({ title: "one" });
    await Promise.all([first, duplicate]);
    await stream.handleVideoCompleted();
    expect(events).toEqual(["created one.ts", "duplicate returned", "completed one.ts"]);
    expect(onUpdateLiveInfo).toHaveBeenCalledOnce();
  });

  it("分段路径创建失败后同一源文件可以重新通知，换段后也能复用原路径", async () => {
    const getSavePath = vi
      .fn()
      .mockReturnValueOnce("base")
      .mockImplementationOnce(() => {
        throw new Error("bad path");
      })
      .mockReturnValueOnce("first")
      .mockReturnValueOnce("second")
      .mockReturnValueOnce("third");
    const stream = new StreamManager(getSavePath, true, true, "mesio", "ts");
    const events = observe(stream);
    const a = "Opening segment path=a.ts";
    const b = "Opening segment path=b.ts";
    await stream.handleVideoStarted(a);
    expect(events).toEqual([]);
    await stream.handleVideoStarted([a, a, b, b, a].join("\r\n"));
    await stream.handleVideoCompleted();
    expect(vi.mocked(fs.rename).mock.calls).toEqual([
      ["a.ts", "first.ts"],
      ["b.ts", "second.ts"],
      ["a.ts", "third.ts"],
    ]);
  });

  it.each([true, false])("停止并发或重复到达时只收尾一次，分段=%s", async (segmented) => {
    const stream = new StreamManager(() => "out", segmented, false, "ffmpeg", "ts");
    const events = observe(stream);
    await stream.handleVideoStarted(segmented ? "Opening 'part.ts' for writing" : "frame=1 fps=1");
    const controller = stream.getExtraDataController();
    await Promise.all([stream.handleVideoCompleted(), stream.handleVideoCompleted()]);
    await stream.handleVideoCompleted();

    expect(events).toEqual(["created out.ts", "completed out.ts"]);
    expect(fs.rename).toHaveBeenCalledTimes(segmented ? 1 : 0);
    expect(controller?.flush).toHaveBeenCalledTimes(1);
  });

  it("关闭后到达的旧日志不能重新开始录制", async () => {
    const stream = new StreamManager(() => "out", true, true, "bililive", "flv");
    const events = observe(stream);
    await stream.handleVideoCompleted();
    await stream.handleVideoStarted("创建录制文件 'late.flv'");

    expect(events).toEqual([]);
    expect(fs.rename).not.toHaveBeenCalled();
  });

  it("手动停止等待读取中的标题，重启后旧日志和旧超时不影响新下载器", async () => {
    vi.useFakeTimers();
    const onEnd = vi.fn();
    const createDownloader = (title: string) =>
      new BililiveDownloader(
        {
          url: "offline.flv",
          segment: 1,
          formatName: "flv",
          getSavePath: ({ title }) => title ?? "base",
        },
        onEnd,
        () => new Promise((resolve) => setTimeout(() => resolve({ title }), 50)),
      );
    // 仅在未 run 的命令对象上分发日志，不创建子进程。
    const old = createDownloader("old");
    const oldEvents = observe(old);
    old["command"].emit("stderr", "创建录制文件 'a.flv'");
    await vi.advanceTimersByTimeAsync(1);
    const stopping = old.stop().then(() => oldEvents.push("stopped"));
    await vi.advanceTimersByTimeAsync(49);
    await stopping;

    const current = createDownloader("new");
    const newEvents = observe(current);
    current["command"].emit("stderr", "创建录制文件 'b.flv'");
    old["command"].emit("stderr", "创建录制文件 'stale.flv'");
    await vi.advanceTimersByTimeAsync(50);
    await current.stop();
    await vi.runAllTimersAsync();

    expect(oldEvents).toEqual(["created old.flv", "completed old.flv", "stopped"]);
    expect(newEvents).toEqual(["created new.flv", "completed new.flv"]);
    expect(vi.mocked(fs.rename).mock.calls).toEqual([
      ["a.flv", "old.flv"],
      ["b.flv", "new.flv"],
    ]);
    expect(onEnd).not.toHaveBeenCalled();
  });

  it("标题请求失败时使用默认路径，无法解析的日志不应关闭或重复完成有效分段", async () => {
    const onUpdateLiveInfo = vi.fn().mockRejectedValue(new Error("no title"));
    const stream = new StreamManager(() => "fallback", true, false, "ffmpeg", "ts", {
      onUpdateLiveInfo,
    });
    const events = observe(stream);
    await stream.handleVideoStarted("Opening 'part.ts' for writing");
    await stream.handleVideoStarted("Opening unknown for writing");
    expect(events).toEqual(["created fallback.ts"]);
    await stream.handleVideoCompleted();
    expect(events).toEqual(["created fallback.ts", "completed fallback.ts"]);
    expect(fs.rename).toHaveBeenCalledExactlyOnceWith("part.ts", "fallback.ts");
    expect(onUpdateLiveInfo).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])(
    "多房间并行隔离：FFmpeg 分段编号与另一房间的文件名冲突，先开分段=%s",
    async (partsFirst) => {
      const parts = () => new StreamManager(() => "show", true, true, "ffmpeg", "ts");
      const single = () => new StreamManager(() => "show-PART000", false, true, "ffmpeg", "ts");
      const first = partsFirst ? parts() : single();
      const second = partsFirst ? single() : parts();
      const targets = [first, second].map((room) => room.videoFilePath.replace("%03d", "000"));
      await Promise.all([first.handleVideoCompleted(), second.handleVideoCompleted()]);
      expect(targets).toEqual([
        "show-PART000.ts",
        partsFirst ? "show-PART000_1.ts" : "show_1-PART000.ts",
      ]);
    },
  );

  it.each([
    ["ffmpeg", "1", ""],
    ["ffmpeg", "0001", ""],
    ["ffmpeg", "1000", "_1"],
    ["mesio", "1", "_1"],
  ] as const)("多房间并行隔离：%s 仅避让能展开的同格式编号 PART%s", async (type, index, suffix) => {
    const parts = new StreamManager(() => "show", true, true, type, "ts");
    const base = `show-PART${index}`;
    const same = new StreamManager(() => base, false, true, "ffmpeg", "ts");
    const other = new StreamManager(() => base, false, true, "ffmpeg", "m4s");
    await Promise.all([parts, same, other].map((room) => room.handleVideoCompleted()));
    expect(same.videoFilePath).toBe(`${base}${suffix}.ts`);
    expect(other.videoFilePath).toBe(`${base}.m4s`);
  });

  it("多房间并行隔离：切段释放上一段的占用，原命令模板保留到停录", async () => {
    const open = () =>
      new StreamManager(({ title }) => title ?? "parallel", true, false, "ffmpeg", "ts", {
        onUpdateLiveInfo: vi
          .fn()
          .mockResolvedValueOnce({})
          .mockResolvedValueOnce({ title: "part" })
          .mockResolvedValueOnce({ title: "last" }),
      });
    const first = open();
    const events = observe(first);
    await first.handleVideoStarted("Opening 'a.ts' for writing");
    await first.handleVideoStarted("Opening 'b.ts' for writing");
    const second = open();
    const peer = () => new StreamManager(() => "part", false, false, "ffmpeg", "ts");
    const beforeCut = peer();
    await first.handleVideoStarted("Opening 'c.ts' for writing");
    const afterCut = peer();
    await first.handleVideoCompleted();
    const third = open();
    await Promise.all(
      [second, third, beforeCut, afterCut].map((stream) => stream.handleVideoCompleted()),
    );
    expect(events).toEqual([
      "created parallel.ts",
      "completed parallel.ts",
      "created part.ts",
      "completed part.ts",
      "created last.ts",
      "completed last.ts",
    ]);
    expect([second, third, beforeCut, afterCut].map((stream) => stream.videoFilePath)).toEqual([
      "parallel_1-PART%03d.ts",
      "parallel-PART%03d.ts",
      "part_1.ts",
      "part.ts",
    ]);
  });

  it("多房间并行隔离：首帧前弹幕收尾挂起不阻塞其他房间，拒绝后释放", async () => {
    const open = () => new StreamManager(() => "waiting", false, false, "ffmpeg", "ts");
    const first = open();
    let rejectFlush!: (error: Error) => void;
    const pending = new Promise<void>((_, reject) => {
      rejectFlush = reject;
    });
    vi.mocked(first.getExtraDataController()!.flush).mockReturnValueOnce(pending);
    const stopping = first.handleVideoCompleted();
    const second = open();
    const events = observe(second);
    await second.handleVideoStarted("frame=1 fps=1");
    await second.handleVideoCompleted();
    expect(events).toEqual(["created waiting_1.ts", "completed waiting_1.ts"]);
    const failure = new Error("flush");
    rejectFlush(failure);
    await expect(stopping).rejects.toBe(failure);
    const third = open();
    expect(third.videoFilePath).toBe("waiting.ts");
    await third.handleVideoCompleted();
  });

  it("多房间并行隔离：重命名重试期间保留目标，失败后释放且不影响另一个房间", async () => {
    vi.useFakeTimers();
    vi.mocked(fs.rename).mockRejectedValue(new Error("busy"));
    const first = new StreamManager(
      ({ title }) => title ?? "command",
      true,
      true,
      "ffmpeg",
      "ts",
      { onUpdateLiveInfo: async () => ({ title: "shared" }) },
    );
    const open = () => new StreamManager(() => "shared", false, true, "ffmpeg", "ts");
    await first.handleVideoStarted("Opening 'a.ts' for writing");
    const stopping = first.handleVideoCompleted();
    await vi.advanceTimersByTimeAsync(19_999);
    const second = open();
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    const third = open();
    await first.handleVideoCompleted();
    const fourth = open();
    const peers = [second, third, fourth];
    await Promise.all(peers.map((stream) => stream.handleVideoCompleted()));
    expect(peers.map((stream) => stream.videoFilePath)).toEqual([
      "shared_1.ts",
      "shared.ts",
      "shared_2.ts",
    ]);
    expect(fs.rename).toHaveBeenCalledTimes(21);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("弹幕写入失败时仍须等待同一段的重命名重试，重试不能指向下一段", async () => {
    vi.useFakeTimers();
    vi.mocked(fs.rename).mockRejectedValueOnce(new Error("busy"));
    const getSavePath = vi
      .fn()
      .mockReturnValueOnce("base")
      .mockReturnValueOnce("one")
      .mockReturnValue("two");
    const stream = new StreamManager(getSavePath, true, false, "ffmpeg", "ts");
    const events = observe(stream);
    await stream.handleVideoStarted("Opening 'a.ts' for writing");
    vi.mocked(stream.getExtraDataController()!.flush).mockRejectedValueOnce(new Error("flush"));
    const next = stream.handleVideoStarted("Opening 'b.ts' for writing");
    await vi.advanceTimersByTimeAsync(999);
    expect(events).toEqual(["created one.ts"]);
    await vi.advanceTimersByTimeAsync(1);
    await next;
    await stream.handleVideoCompleted();

    expect(vi.mocked(fs.rename).mock.calls).toEqual([
      ["a.ts", "one.ts"],
      ["a.ts", "one.ts"],
      ["b.ts", "two.ts"],
    ]);
    expect(events).toEqual([
      "created one.ts",
      "completed one.ts",
      "created two.ts",
      "completed two.ts",
    ]);
  });

  it("成功重命名后读取身份失败，不应清理已归档的视频", async () => {
    vi.useFakeTimers();
    const stream = new StreamManager(() => "out", true, true, "ffmpeg", "ts");
    const completed = vi.fn();
    stream.on("videoFileCompleted", completed);
    await stream.handleVideoStarted("Opening 'a.ts' for writing");

    const slot = { dev: 1n, ino: 2n, size: 0n, birthtimeNs: 3n, isFile: () => true };
    let targetReads = 0;
    vi.mocked(fs.lstat).mockImplementation(async (filename) => {
      if (filename === "out.ts" && ++targetReads === 2) throw new Error("synthetic identity");
      return slot as Awaited<ReturnType<typeof fs.lstat>>;
    });
    const stopping = stream.handleVideoCompleted();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    await stopping;

    expect(vi.mocked(fs.unlink)).not.toHaveBeenCalled();
    expect(fs.open).toHaveBeenCalledExactlyOnceWith("out.ts", "wx");
    expect(fs.rename).toHaveBeenCalledExactlyOnceWith("a.ts", "out.ts");
    expect(completed).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ filename: "out.ts" }),
    );
  });

  it("连续两段各自可在第 20 次重试成功，间隔固定且不再补试", async () => {
    vi.useFakeTimers({ now: 0 });
    const attempts: number[] = [];
    vi.mocked(fs.rename).mockImplementation(async () => {
      attempts.push(Date.now());
      if (attempts.length % 21 !== 0) throw new Error("busy");
    });
    const getSavePath = vi
      .fn()
      .mockReturnValueOnce("base")
      .mockReturnValueOnce("one")
      .mockReturnValue("two");
    const stream = new StreamManager(getSavePath, true, true, "ffmpeg", "ts");
    const events = observe(stream);
    const debug = vi.fn();
    stream.on("DebugLog", debug);
    await stream.handleVideoStarted("Opening 'a.ts' for writing");
    const next = stream.handleVideoStarted("Opening 'b.ts' for writing");
    const stop = stream.handleVideoCompleted();

    await vi.advanceTimersByTimeAsync(40_000);
    const first = Array.from({ length: 21 }, (_, i) => i * 1_000);
    expect(attempts).toEqual([...first, ...first.map((time) => time + 20_000)]);
    expect(vi.getTimerCount()).toBe(0);
    await Promise.all([next, stop]);
    expect(fs.rename).toHaveBeenNthCalledWith(21, "a.ts", "one.ts");
    expect(fs.rename).toHaveBeenNthCalledWith(22, "b.ts", "two.ts");
    expect(debug).not.toHaveBeenCalledWith(expect.objectContaining({ type: "error" }));
    expect(events).toEqual([
      "created one.ts",
      "completed one.ts",
      "created two.ts",
      "completed two.ts",
    ]);
  });

  it.each(["恢复", "替换", "耗尽后替换"])(
    "分段重试源文件核对：%s时不能盲目移动或回报新文件",
    async (mode) => {
      vi.useFakeTimers({ now: 0 });
      const stream = new StreamManager(() => "out", true, true, "ffmpeg", "ts");
      const events = observe(stream);
      const errors: string[] = [];
      stream.on("DebugLog", ({ type, text }) => {
        if (type === "error") errors.push(text);
      });
      const slot = { dev: 1n, ino: 2n, birthtimeNs: 3n, size: 0n, isFile: () => true };
      const times: number[] = [];
      vi.mocked(fs.lstat).mockImplementation(async (filename) => {
        if (filename === "a.ts") {
          if (mode !== "耗尽后替换" && Date.now() === 1_000) throw new Error("synthetic EACCES");
          if ((mode === "替换" && Date.now() >= 2_000) || times.length === 21) {
            return { ...slot, ino: 4n } as Awaited<ReturnType<typeof fs.lstat>>;
          }
        }
        return slot as Awaited<ReturnType<typeof fs.lstat>>;
      });
      vi.mocked(fs.rename).mockImplementation(async () => {
        times.push(Date.now());
        if (mode !== "恢复" || times.length === 1) throw new Error("busy");
      });
      await stream.handleVideoStarted("Opening 'a.ts' for writing");
      const stop = stream.handleVideoCompleted();
      await vi.advanceTimersByTimeAsync(mode === "耗尽后替换" ? 20_000 : 2_000);
      await stop;
      if (mode === "耗尽后替换") expect(times).toHaveLength(21);
      else expect(times).toEqual(mode === "恢复" ? [0, 2_000] : [0]);
      expect(events).toEqual(["created out.ts", "completed out.ts"]);
      expect(errors).toHaveLength(mode === "恢复" ? 0 : 1);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("重命名耗尽重试时两个停止调用都等待收尾，失败只通知一次", async () => {
    vi.useFakeTimers();
    vi.mocked(fs.rename).mockRejectedValue(new Error("busy"));
    const stream = new StreamManager(() => "out", true, true, "ffmpeg", "ts");
    const events = observe(stream);
    const debug = vi.fn();
    stream.on("DebugLog", debug);
    await stream.handleVideoStarted("Opening 'a.ts' for writing");
    const first = stream.handleVideoCompleted().then(() => events.push("stop 1"));
    const second = stream.handleVideoCompleted().then(() => events.push("stop 2"));
    await vi.advanceTimersByTimeAsync(19_999);
    expect(events).toEqual(["created out.ts"]);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([first, second]);
    expect(fs.rename).toHaveBeenCalledTimes(21);
    expect(debug).toHaveBeenCalledWith({ type: "error", text: expect.stringContaining("busy") });
    expect(events).toEqual(["created out.ts", "completed a.ts", "stop 1", "stop 2"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("中间一段路径生成失败后，后续分段仍能开始和完成", async () => {
    const getSavePath = vi
      .fn()
      .mockReturnValueOnce("base")
      .mockReturnValueOnce("one")
      .mockImplementationOnce(() => {
        throw new Error("bad path");
      })
      .mockReturnValue("three");
    const stream = new StreamManager(getSavePath, true, false, "ffmpeg", "ts");
    const events = observe(stream);
    const debug = vi.fn();
    stream.on("DebugLog", debug);
    await Promise.all([
      stream.handleVideoStarted("Opening 'a.ts' for writing"),
      stream.handleVideoStarted("Opening 'b.ts' for writing"),
      stream.handleVideoStarted("Opening 'c.ts' for writing"),
      stream.handleVideoCompleted(),
    ]);
    expect(debug).toHaveBeenCalledWith({ type: "error", text: expect.stringContaining("bad path") });
    expect(vi.mocked(fs.rename).mock.calls).toEqual([
      ["a.ts", "one.ts"],
      ["c.ts", "three.ts"],
    ]);
    expect(events).toEqual([
      "created one.ts",
      "completed one.ts",
      "created three.ts",
      "completed three.ts",
    ]);
  });
});

describe("Segment", () => {
  let segmentManager: Segment;
  let getSavePathMock: any;
  let dateNowSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    getSavePathMock = vi.fn().mockReturnValue("mocked/path");

    segmentManager = new Segment(getSavePathMock, false, "ts");
    vi.spyOn(segmentManager, "emit");
    dateNowSpy = vi.spyOn(Date, "now");
  });

  afterEach(async () => {
    await segmentManager.handleSegmentEnd();
  });

  it("should initialize Segment", () => {
    expect(segmentManager).toBeInstanceOf(Segment);
    // expect(segmentManager.getSegmentData()).toBeDefined();
  });

  it("should handle segment end", async () => {
    const stderrLine = "'mockedFilename.ts'";
    await segmentManager.onSegmentStart(stderrLine);
    await segmentManager.handleSegmentEnd();
    expect(segmentManager.emit).toHaveBeenCalledWith("videoFileCompleted", {
      filename: "mocked/path.ts",
      stats: {
        danmaNum: 3,
        uniqMember: 2,
        scNum: 1,
        guardNum: 0,
        danmaStats: {
          danmaTimeline: {
            interval: 5,
            data: [2, 1],
          },
        },
      },
    });
  });
  it("should handle segment manual end", async () => {
    const stderrLine = "'mockedFilename.ts'";
    await segmentManager.onSegmentStart(stderrLine);
    await segmentManager.onSegmentStart("'mockedFilename.ts'");
    expect(segmentManager.emit).toHaveBeenCalledWith("videoFileCompleted", {
      filename: "mocked/path.ts",
      stats: {
        danmaNum: 3,
        uniqMember: 2,
        scNum: 1,
        guardNum: 0,
        danmaStats: {
          danmaTimeline: {
            interval: 5,
            data: [2, 1],
          },
        },
      },
    });
  });

  it("should handle segment start", async () => {
    const stderrLine = "'mockedFilename.ts'";
    await segmentManager.onSegmentStart(stderrLine);
    expect(segmentManager.emit).toHaveBeenCalledWith("videoFileCreated", {
      filename: "mocked/path.ts",
      cover: "",
      title: "",
      rawFilename: "mockedFilename.ts",
    });
    expect(segmentManager.init).toBe(false);
  });

  it("should use provided firstStartTime for the first segment only", async () => {
    dateNowSpy.mockReturnValue(3000);
    getSavePathMock = vi.fn(({ startTime }) => `mocked/path-${startTime}`);
    segmentManager = new Segment(getSavePathMock, false, "ts", { firstStartTime: 1000 });
    vi.spyOn(segmentManager, "emit");

    await segmentManager.onSegmentStart("'first.ts'");
    expect(segmentManager.extraDataController?.data.meta.recordStartTimestamp).toBe(1000);
    dateNowSpy.mockReturnValue(4000);
    await segmentManager.onSegmentStart("'second.ts'");
    expect(segmentManager.extraDataController?.data.meta.recordStartTimestamp).toBe(4000);

    expect(getSavePathMock).toHaveBeenNthCalledWith(1, {
      startTime: 1000,
      title: undefined,
    });
    expect(getSavePathMock).toHaveBeenNthCalledWith(2, {
      startTime: 4000,
      title: undefined,
    });
  });
});
