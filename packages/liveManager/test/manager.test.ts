import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  createRecorderManager,
  RecorderProvider,
  genSavePathFromRule,
  StreamManager,
} from "../src/manager";
import { Recorder, RecorderCreateOpts, SerializedRecorder, RecordHandle } from "../src/recorder";
import mitt, { Emitter, Handler, WildcardHandler } from "mitt";
import { Quality, ChannelId } from "../src/common";
import * as api from "../src/api";
import { checkTitleKeywordsWhileRecording } from "../src/utils.js";

type RecorderEvents = {
  RecordStart: RecordHandle;
  RecordSegment: RecordHandle;
  videoFileCreated: { filename: string };
  videoFileCompleted: { filename: string };
  progress: { time: string | null };
  RecordStop: { recordHandle: RecordHandle; reason?: string };
  Updated: void;
  Message: string[];
  DebugLog: { type: string | "common" | "ffmpeg"; text: string };
};

// 创建一个简单的测试 Provider
class TestProvider implements RecorderProvider<{}> {
  id = "test";
  name = "Test Provider";
  siteURL = "https://test.com";

  matchURL(channelURL: string): boolean {
    return channelURL.includes("test.com");
  }

  async resolveChannelInfoFromURL(channelURL: string): Promise<{
    id: ChannelId;
    title: string;
    owner: string;
    uid?: number;
  } | null> {
    return {
      id: "test-channel",
      title: "Test Channel",
      owner: "Test Owner",
      uid: 12345,
    };
  }

  createRecorder(opts: Omit<RecorderCreateOpts<{}>, "providerId">): Recorder<{}> {
    const emitter = mitt<RecorderEvents>();
    const recorder: Recorder<{}> = {
      id: opts.id ?? "test-recorder",
      channelId: opts.channelId,
      providerId: this.id,
      recordHandle: undefined,
      disableAutoCheck: false,
      tempStopIntervalCheck: false,
      liveInfo: undefined,
      remarks: "",
      saveCover: false,
      quality: "highest",
      streamPriorities: [],
      sourcePriorities: [],
      extra: {},
      availableStreams: [],
      availableSources: [],
      state: "idle",
      qualityRetry: 3,
      toJSON: () => ({
        id: opts.id ?? "test-recorder",
        providerId: this.id,
        channelId: opts.channelId,
        quality: "highest",
        streamPriorities: [],
        sourcePriorities: [],
        extra: {},
      }),
      // @ts-ignore
      on: <K extends keyof RecorderEvents>(type: K, handler: Handler<RecorderEvents[K]>) => {
        emitter.on(type, handler);
      },
      checkLiveStatusAndRecord: vi.fn(),
      getChannelURL: () => "https://test.com/live/test-channel",
      // @ts-ignore
      emit: <K extends keyof RecorderEvents>(type: K, event: RecorderEvents[K]) => {
        emitter.emit(type, event);
      },
      // @ts-ignore
      off: <K extends keyof RecorderEvents>(type: K, handler: Handler<RecorderEvents[K]>) => {
        emitter.off(type, handler);
      },
      getLiveInfo: vi.fn(),
      getStream: vi.fn(),
      // @ts-ignore
      all: emitter.all,
    };
    return recorder;
  }

  fromJSON<T extends SerializedRecorder<{}>>(json: T): Recorder<{}> {
    return this.createRecorder(json);
  }

  setFFMPEGOutputArgs(args: string[]) {}
}

// 创建一个测试用的 Bilibili Provider
class BilibiliTestProvider implements RecorderProvider<{}> {
  id = "Bilibili";
  name = "Bilibili Test Provider";
  siteURL = "https://live.bilibili.com";

  matchURL(channelURL: string): boolean {
    return channelURL.includes("bilibili.com");
  }

  async resolveChannelInfoFromURL(channelURL: string): Promise<{
    id: ChannelId;
    title: string;
    owner: string;
    uid?: any;
  } | null> {
    return {
      id: "12345",
      title: "Bilibili Test Channel",
      owner: "Bilibili Test Owner",
      uid: 12345,
    };
  }

  createRecorder(opts: Omit<RecorderCreateOpts<{}>, "providerId">): Recorder<{}> {
    const emitter = mitt<RecorderEvents>();
    const recorder: Recorder<{}> = {
      id: opts.id ?? "bilibili-test-recorder",
      channelId: opts.channelId,
      providerId: this.id,
      recordHandle: undefined,
      disableAutoCheck: false,
      tempStopIntervalCheck: false,
      liveInfo: undefined,
      remarks: "",
      saveCover: false,
      quality: opts.quality ?? "highest",
      streamPriorities: opts.streamPriorities ?? [],
      sourcePriorities: opts.sourcePriorities ?? [],
      extra: {},
      availableStreams: [],
      availableSources: [],
      state: "idle",
      qualityRetry: 3,
      toJSON: () => ({
        id: opts.id ?? "bilibili-test-recorder",
        providerId: this.id,
        channelId: opts.channelId,
        quality: opts.quality ?? "highest",
        streamPriorities: opts.streamPriorities ?? [],
        sourcePriorities: opts.sourcePriorities ?? [],
        extra: {},
      }),
      // @ts-ignore
      on: <K extends keyof RecorderEvents>(type: K, handler: Handler<RecorderEvents[K]>) => {
        emitter.on(type, handler);
      },
      checkLiveStatusAndRecord: vi.fn(),
      getChannelURL: () => `https://live.bilibili.com/${opts.channelId}`,
      // @ts-ignore
      emit: <K extends keyof RecorderEvents>(type: K, event: RecorderEvents[K]) => {
        emitter.emit(type, event);
      },
      // @ts-ignore
      off: <K extends keyof RecorderEvents>(type: K, handler: Handler<RecorderEvents[K]>) => {
        emitter.off(type, handler);
      },
      getLiveInfo: vi.fn(),
      getStream: vi.fn(),
      // @ts-ignore
      all: emitter.all,
    };
    return recorder;
  }

  fromJSON<T extends SerializedRecorder<{}>>(json: T): Recorder<{}> {
    return this.createRecorder(json);
  }

  setFFMPEGOutputArgs(args: string[]) {}
}

describe("RecorderManager", () => {
  let manager: ReturnType<typeof createRecorderManager>;
  let testProvider: TestProvider;
  let bilibiliProvider: BilibiliTestProvider;

  beforeEach(() => {
    testProvider = new TestProvider();
    bilibiliProvider = new BilibiliTestProvider();
    // @ts-ignore
    manager = createRecorderManager({
      providers: [testProvider, bilibiliProvider],
      autoCheckInterval: 1000,
      savePathRule: "{platform}/{owner}/{title}",
      autoRemoveSystemReservedChars: true,
      ffmpegOutputArgs: "-c copy",
      biliBatchQuery: false,
    });
  });

  afterEach(() => {
    manager.stopCheckLoop();
  });

  describe("录制生命周期", () => {
    const createRecordHandle = (id: string): RecordHandle => ({
      id,
      stream: "原画",
      source: "自动",
      recorderType: "ffmpeg",
      url: "https://example.com/live.flv",
      savePath: `test-${id}.flv`,
      stop: vi.fn(),
      cut: vi.fn(),
    });

    const setLiveInfo = (recorder: Recorder, liveId: string) => {
      const now = new Date();
      recorder.liveInfo = {
        living: true,
        owner: "test-owner",
        title: "test-title",
        liveStartTime: now,
        recordStartTime: now,
        avatar: "",
        cover: "",
        liveId,
      };
    };

    const emitRecording = (
      recorder: Recorder,
      recordHandleId: string,
      liveId: string,
      duration: number,
      reason = "finished",
    ) => {
      setLiveInfo(recorder, liveId);
      const recordHandle = createRecordHandle(recordHandleId);
      recorder.emit("RecordStart", recordHandle);
      vi.advanceTimersByTime(duration);
      recorder.emit("RecordStop", { recordHandle, reason });
    };

    const emitThreeShortRecordings = (recorder: Recorder, liveId: string) => {
      for (let i = 1; i <= 3; i++) {
        emitRecording(recorder, `record-${i}`, liveId, 11_999);
      }
    };

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-09-20T00:00:00.000Z"));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("录制文件重名：目录不可读时不占用模板，重开时重新检查遗留编号", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "parts-"));
      const base = path.join(dir, "room");
      const open = () => new StreamManager(() => base, true, true, "ffmpeg", "ts");
      const read = vi.spyOn(fs, "readdirSync");
      try {
        for (const engine of ["ffmpeg", "bililive"] as const) {
          const stream = new StreamManager(() => base, engine === "bililive", true, engine, "flv");
          await stream.handleVideoCompleted();
        }
        expect(read).not.toHaveBeenCalled();
        const denied = Object.assign(new Error("unreadable directory"), { code: "EACCES" });
        read.mockImplementationOnce(() => {
          throw denied;
        });
        expect(open).toThrow(denied);
        const first = open();
        await first.handleVideoCompleted();
        expect(first.videoFilePath).toBe(`${base}-PART%03d.ts`);
        fs.writeFileSync(`${base}-PART009.ts`, "a");
        const next = open();
        await next.handleVideoCompleted();
        expect(next.videoFilePath).toBe(`${base}_1-PART%03d.ts`);
        expect(read).toHaveBeenCalledTimes(3);
      } finally {
        read.mockRestore();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it.each([
      ["ffmpeg", "1000", "%03d"],
      ["mesio", "42", "%i"],
    ] as const)("%s 录制文件重名：仅后续编号存在时也要检查毫秒候选所在目录", async (type, n, fmt) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "parts-"));
      const first = path.join(dir, "2026-12-31");
      const next = path.join(dir, "2027-01-01");
      const name = "场次 [1]";
      const old = path.sep === "\\" ? `-part${n}.TS` : `-PART${n}.ts`;
      fs.mkdirSync(first);
      fs.mkdirSync(next);
      fs.writeFileSync(path.join(first, name + old), "a");
      fs.writeFileSync(path.join(next, `${name}_987${old}`), "b");
      fs.writeFileSync(path.join(next, `${name}_987_1${old}`), "c");
      const free = `${name}_987_2`;
      fs.writeFileSync(path.join(first, free + old), "d");
      for (const suffix of ["-PART000.m4s", "-PART000.ts.bak", "-PARTx.ts", "-PART000.xml"]) {
        fs.writeFileSync(path.join(next, free + suffix), "e");
      }
      if (type === "ffmpeg") fs.writeFileSync(path.join(next, free + "-PART0001.ts"), "f");
      const read = vi.spyOn(fs, "readdirSync");
      try {
        const stream = new StreamManager(
          ({ extraMs }) => (extraMs ? path.join(next, `${name}_987`) : path.join(first, name)),
          true,
          true,
          type,
          "ts",
        );
        await stream.handleVideoCompleted();
        expect(stream.videoFilePath).toBe(path.join(next, `${free}-PART${fmt}.ts`));
        expect(read).toHaveBeenCalledTimes(2);
      } finally {
        read.mockRestore();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it.each([
      ["ffmpeg", "节目"],
      ["ffmpeg", "节目.ts'续集"],
      ["mesio", "节目"],
      ["mesio", "节目.ts"],
      ["mesio", "节目.ts 续集"],
    ] as const)(
      "%s 跨日目录：跨年排队的同名段按各自开始时间保存视频和弹幕，标题 %s",
      async (type, title) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dates-"));
        const before = path.join(dir, "2026-12-31");
        const after = path.join(dir, "2027-01-01");
        vi.setSystemTime(new Date(2026, 11, 31, 23, 59, 59, 987));
        manager.savePathRule = path.join(dir, "{year}-{month}-{date}", "{title}");
        const room = manager.addRecorder({
          providerId: "test",
          channelId: "dates",
          quality: "highest",
          streamPriorities: [],
          sourcePriorities: [],
        });
        setLiveInfo(room, "dates");
        room.liveInfo!.title = title;
        const stream = new StreamManager(
          ({ startTime, extraMs }) =>
            genSavePathFromRule(manager, room, { ...room.liveInfo!, startTime, extraMs }),
          true,
          false,
          type,
          "ts",
        );
        try {
          const created: string[] = [];
          const completed: string[] = [];
          const sources: string[] = [];
          stream.on("videoFileCreated", ({ filename, rawFilename }) => {
            sources.push(rawFilename);
            created.push(filename);
            stream.getExtraDataController()!.addMessage({
              type: "comment",
              text: `part-${created.length}`,
              timestamp: Date.now(),
              sender: { name: "u", uid: "1" },
            });
          });
          stream.on("videoFileCompleted", ({ filename }) => completed.push(filename));
          expect(path.dirname(stream.videoFilePath)).toBe(before);
          expect(fs.existsSync(after)).toBe(false);
          // 标题中的扩展名可能恰好是同目录另一份旧文件的结尾。
          const old = path.join(before, "节目.ts");
          if (title.includes(".ts")) fs.writeFileSync(old, "x");
          // 首条通知迟至午夜后，三个源文件仍由同一条旧日命令生成。
          vi.setSystemTime(new Date(2027, 0, 1, 0, 0, 0, 6));
          const markers = ["a", "b", "c"];
          const raws = markers.map((_, i) =>
            stream.videoFilePath.replace("%03d", `00${i}`).replace("%i", String(i + 1)),
          );
          const starts = raws.map((raw, i) => {
            fs.writeFileSync(raw, markers[i], { flag: "wx" });
            return stream.handleVideoStarted(
              type === "ffmpeg" ? `Opening '${raw}' for writing` : `Opening segment path=${raw}`,
            );
          });
          vi.setSystemTime(new Date(2027, 0, 2));
          await Promise.all([...starts, stream.handleVideoCompleted()]);
          expect(completed.map((file) => fs.readFileSync(file, "utf8"))).toEqual(markers);
          expect(sources).toEqual(raws);
          expect(raws.some((raw) => fs.existsSync(raw))).toBe(false);
          expect(fs.existsSync(path.join(dir, "2027-01-02"))).toBe(false);
          expect(created).toEqual([
            path.join(before, `${title}.ts`),
            path.join(after, `${title}.ts`),
            path.join(after, `${title}_006.ts`),
          ]);
          expect(completed).toEqual(created);
          if (title.includes(".ts")) expect(fs.readFileSync(old, "utf8")).toBe("x");
          completed.forEach((file, i) => {
            const xml = fs.readFileSync(file.replace(/\.ts$/, ".xml"), "utf8");
            expect(xml).toContain(`>part-${i + 1}<`);
            expect(xml.match(/<\/i>/g)).toHaveLength(1);
          });
          expect(vi.getTimerCount()).toBe(0);
        } finally {
          await stream.handleVideoCompleted();
          fs.rmSync(dir, { recursive: true, force: true });
        }
      },
    );

    it("多房间并行隔离：三个房间同毫秒开录，逆序停止仍按房间交付各自的文件", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rooms-"));
      const ids = ["a", "b", "c"];
      const completed: string[][] = [];
      manager.savePathRule = path.join(dir, "{title}");
      manager.on("videoFileCompleted", ({ recorder, filename }) => {
        completed.push([
          recorder.channelId,
          path.basename(filename),
          fs.readFileSync(filename, "utf8"),
        ]);
      });
      try {
        for (const id of ids) {
          const room = manager.addRecorder({
            id,
            providerId: "test",
            channelId: id,
            quality: "highest",
            streamPriorities: [],
            sourcePriorities: [],
          });
          setLiveInfo(room, id);
          vi.mocked(room.checkLiveStatusAndRecord).mockImplementation(async ({ getSavePath }) => {
            const stream = new StreamManager(
              ({ startTime, extraMs }) => getSavePath({ ...room.liveInfo!, startTime, extraMs }),
              false,
              true,
              "ffmpeg",
              "m4s",
            );
            const handle = createRecordHandle(id);
            handle.savePath = stream.videoFilePath;
            handle.stop = async (reason) => {
              await stream.handleVideoCompleted();
              room.recordHandle = undefined;
              room.emit("RecordStop", { recordHandle: handle, reason });
            };
            stream.on("videoFileCompleted", (file) => room.emit("videoFileCompleted", file));
            room.recordHandle = handle;
            room.emit("RecordStart", handle);
            // 等所有命令都选好路径才模拟首次写入。
            await Promise.resolve();
            fs.writeFileSync(handle.savePath, id, { flag: "wx" });
            await stream.handleVideoStarted("frame=1 fps=1");
            return handle;
          });
        }
        await Promise.all(ids.map((id) => manager.startRecord(id)));
        for (const id of [...ids].reverse()) await manager.stopRecord(id);
        expect(completed).toEqual([
          ["c", "test-title_000_1.m4s", "c"],
          ["b", "test-title_000.m4s", "b"],
          ["a", "test-title.m4s", "a"],
        ]);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        await Promise.all(ids.map((id) => manager.stopRecord(id)));
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it("离线后恢复录制遇到同名历史文件，下一轮检查应能创建新文件且只启动一次", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recover-"));
      try {
        manager.savePathRule = path.join(dir, "{title}");
        const recorder = manager.addRecorder({
          providerId: "test",
          channelId: "test-channel",
          quality: "highest",
          streamPriorities: [],
          sourcePriorities: [],
        });
        // 两轮旧录制分别占用了标题和毫秒路径，文件只含单字节标记。
        const old = path.join(dir, "test-title.m4s");
        const previous = path.join(dir, "test-title_000.m4s");
        fs.writeFileSync(old, "a");
        fs.writeFileSync(previous, "b");
        const error = new Error("offline");
        const onError = vi.fn();
        const started = vi.fn();
        const completed = vi.fn();
        manager.on("error", onError);
        manager.on("RecordStart", started);
        manager.on("videoFileCompleted", completed);
        const check = vi.mocked(recorder.checkLiveStatusAndRecord);
        check.mockRejectedValueOnce(error).mockResolvedValueOnce(null);
        check.mockImplementation(async ({ getSavePath }) => {
          if (recorder.recordHandle) return recorder.recordHandle;
          setLiveInfo(recorder, "back");
          const stream = new StreamManager(
            ({ startTime, extraMs }) => getSavePath({ ...recorder.liveInfo!, startTime, extraMs }),
            false,
            true,
            "ffmpeg",
            "m4s",
          );
          // 仅模拟独占创建，避免覆盖旧文件。
          fs.writeFileSync(stream.videoFilePath, "c", { flag: "wx" });
          const handle = createRecordHandle("resumed");
          handle.savePath = stream.videoFilePath;
          handle.stop = async (reason) => {
            await stream.handleVideoCompleted();
            recorder.recordHandle = undefined;
            recorder.emit("RecordStop", { recordHandle: handle, reason });
          };
          stream.on("videoFileCreated", (data) => recorder.emit("videoFileCreated", data));
          stream.on("videoFileCompleted", (data) => recorder.emit("videoFileCompleted", data));
          recorder.recordHandle = handle;
          recorder.emit("RecordStart", handle);
          await stream.handleVideoStarted("frame=1 fps=1");
          return handle;
        });

        manager.startCheckLoop();
        await vi.advanceTimersByTimeAsync(1_999);
        expect(check).toHaveBeenCalledTimes(2);
        expect(onError).toHaveBeenCalledExactlyOnceWith({ source: "checkOnceInThread", err: error });
        expect(started).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(onError).toHaveBeenCalledTimes(1);
        expect(started).toHaveBeenCalledTimes(1);
        const resumed = path.join(dir, "test-title_000_1.m4s");
        expect(recorder.recordHandle?.savePath).toBe(resumed);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(check).toHaveBeenCalledTimes(4);
        expect(started).toHaveBeenCalledTimes(1);
        expect(onError).toHaveBeenCalledTimes(1);
        await manager.stopRecord(recorder.id);
        expect(completed).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ filename: resumed }),
        );
        const markers = [old, previous, resumed].map((file) => fs.readFileSync(file, "utf8"));
        expect(markers).toEqual(["a", "b", "c"]);
      } finally {
        manager.stopCheckLoop();
        fs.rmSync(dir, { recursive: true, force: true });
      }
      expect(vi.getTimerCount()).toBe(0);
    });

    describe("立即重试与快速重启", () => {
      let recorder: Recorder;
      const options = {
        providerId: "test",
        channelId: "test-channel",
        quality: "highest" as const,
        streamPriorities: [],
        sourcePriorities: [],
      };

      beforeEach(() => {
        manager.recordRetryImmediately = true;
        recorder = manager.addRecorder(options);
      });

      function start(id: string) {
        setLiveInfo(recorder, "live");
        const handle = createRecordHandle(id);
        handle.stop = vi.fn(async (reason?: string) => {
          recorder.recordHandle = undefined;
          recorder.emit("RecordStop", { recordHandle: handle, reason });
        });
        recorder.recordHandle = handle;
        recorder.emit("RecordStart", handle);
        return handle;
      }

      describe("配置切换与延迟回调", () => {
        const delayedInfo = vi.fn(async () => {
          await new Promise((resolve) => setTimeout(resolve, 50));
          return { title: "昨日回放" };
        });

        beforeEach(() => {
          delayedInfo.mockClear();
          recorder.titleKeywords = "回放";
          start("first");
        });

        async function beginCheck() {
          const result = checkTitleKeywordsWhileRecording(recorder, false, delayedInfo);
          await vi.advanceTimersByTimeAsync(1);
          expect(delayedInfo).toHaveBeenCalledExactlyOnceWith(options.channelId);
          return { result };
        }

        it("同场手停再手动开录，上一轮的标题不能停掉新句柄", async () => {
          const { result } = await beginCheck();
          await manager.stopRecord(recorder.id);
          vi.mocked(recorder.checkLiveStatusAndRecord).mockImplementationOnce(async () =>
            start("next"),
          );
          await manager.startRecord(recorder.id);
          const next = recorder.recordHandle!;
          expect(next.id).toBe("next");
          const stopped = vi.fn();
          manager.on("RecordStop", stopped);

          await vi.advanceTimersByTimeAsync(49);
          expect(next.stop).not.toHaveBeenCalled();
          expect(stopped).not.toHaveBeenCalled();
          expect(recorder.recordHandle).toBe(next);
          expect(await result).toBe(false);
        });

        it.each(["改关键词", "清空关键词", "换频道", "换场次", "已手停"])(
          "%s 后旧标题不再触发拦截状态或停录",
          async (change) => {
            const state = vi.fn();
            const debug = vi.fn();
            recorder.on("stateChange", state);
            recorder.on("DebugLog", debug);
            if (change === "改关键词") recorder.titleKeywords = "重播";
            const { result } = await beginCheck();
            if (change === "改关键词") recorder.titleKeywords = "/回放$/";
            if (change === "清空关键词") recorder.titleKeywords = "";
            if (change === "换频道") recorder.channelId = "other";
            if (change === "换场次") recorder.liveInfo!.liveId = "next";
            if (change === "已手停") await manager.stopRecord(recorder.id);
            const handle = recorder.recordHandle;

            await vi.advanceTimersByTimeAsync(49);
            expect(state).not.toHaveBeenCalled();
            expect(debug).not.toHaveBeenCalled();
            expect(recorder.recordHandle).toBe(handle);
            expect(await result).toBe(false);
          },
        );

        it.each(["get", "set"] as const)("缓存 %s 未返回时换频道，不再发起旧检查", async (step) => {
          const write = vi.spyOn(recorder.cache, "set");
          const wait = async () => {
            await new Promise((resolve) => setTimeout(resolve, 10));
            return undefined;
          };
          if (step === "get") vi.spyOn(recorder.cache, "get").mockImplementationOnce(wait);
          else write.mockImplementationOnce(wait);
          const result = checkTitleKeywordsWhileRecording(recorder, false, delayedInfo);
          await vi.advanceTimersByTimeAsync(1);
          recorder.channelId = "other";
          await vi.advanceTimersByTimeAsync(60);

          expect(write).toHaveBeenCalledTimes(step === "get" ? 0 : 1);
          expect(delayedInfo).not.toHaveBeenCalled();
          expect(await result).toBe(false);
        });

        it.each(["stateChange", "DebugLog"] as const)(
          "%s 监听器同步重启时不向新录制发送旧指令",
          async (event) => {
            const handle = recorder.recordHandle!;
            const debug = vi.fn();
            recorder.on("DebugLog", debug);
            recorder.on(event, () => start("replacement"));
            const { result } = await beginCheck();
            await vi.advanceTimersByTimeAsync(49);

            expect(recorder.recordHandle?.id).toBe("replacement");
            expect(recorder.recordHandle!.stop).not.toHaveBeenCalled();
            expect(handle.stop).not.toHaveBeenCalled();
            expect(debug).toHaveBeenCalledTimes(event === "stateChange" ? 0 : 1);
            expect(await result).toBe(false);
          },
        );

        it("复用同一对象更新句柄 ID 后，旧查询不再有效", async () => {
          const handle = recorder.recordHandle!;
          const { result } = await beginCheck();
          handle.id = "new-attempt";
          recorder.emit("RecordStart", handle);
          await vi.advanceTimersByTimeAsync(49);
          expect(handle.stop).not.toHaveBeenCalled();
          expect(await result).toBe(false);
        });

        it("新规则已完成检查后切回原规则，不采纳更早的迟到标题", async () => {
          const handle = recorder.recordHandle!;
          delayedInfo.mockImplementationOnce(async () => {
            await new Promise((resolve) => setTimeout(resolve, 300_001));
            return { title: "昨日回放" };
          });
          const { result } = await beginCheck();
          const fresh = vi.fn(async () => ({ title: "正在直播" }));
          recorder.titleKeywords = "重播";
          await vi.advanceTimersByTimeAsync(299_998);
          expect(await checkTitleKeywordsWhileRecording(recorder, false, fresh)).toBe(false);
          expect(fresh).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
          expect(await checkTitleKeywordsWhileRecording(recorder, false, fresh)).toBe(false);
          expect(fresh).toHaveBeenCalledExactlyOnceWith(options.channelId);

          recorder.titleKeywords = "回放";
          await vi.advanceTimersByTimeAsync(1);
          expect(handle.stop).not.toHaveBeenCalled();
          expect(await result).toBe(false);
        });

        it("旧缓存读取晚于新规则检查返回，不能覆盖新检查时间", async () => {
          vi.spyOn(recorder.cache, "get").mockImplementationOnce(async () => {
            await new Promise((resolve) => setTimeout(resolve, 10));
            return undefined;
          });
          const result = checkTitleKeywordsWhileRecording(recorder, false, delayedInfo);
          await vi.advanceTimersByTimeAsync(1);
          recorder.titleKeywords = "重播";
          const now = Date.now();
          const fresh = vi.fn(async () => ({ title: "正在直播" }));
          expect(await checkTitleKeywordsWhileRecording(recorder, false, fresh)).toBe(false);
          expect(fresh).toHaveBeenCalledOnce();

          recorder.titleKeywords = "回放";
          await vi.advanceTimersByTimeAsync(60);
          expect(await recorder.cache.get("lastTitleCheckTime")).toBe(now);
          expect(delayedInfo).not.toHaveBeenCalled();
          expect(await result).toBe(false);
        });

        it("手动开录或未配置关键词时不读缓存也不查标题", async () => {
          const read = vi.spyOn(recorder.cache, "get");
          expect(await checkTitleKeywordsWhileRecording(recorder, true, delayedInfo)).toBe(false);
          recorder.titleKeywords = "  ";
          expect(await checkTitleKeywordsWhileRecording(recorder, false, delayedInfo)).toBe(false);
          expect(read).not.toHaveBeenCalled();
          expect(delayedInfo).not.toHaveBeenCalled();
        });

        it("间隔内轮询和其他房间的检查都不打断本轮查询", async () => {
          const handle = recorder.recordHandle!;
          const { result } = await beginCheck();
          const other = manager.addRecorder({ ...options, id: "other", channelId: "second" });
          other.titleKeywords = "/回放$/";
          other.recordHandle = createRecordHandle("second");
          const getInfo = vi.fn(async () => ({ title: "昨日回放" }));
          expect(await checkTitleKeywordsWhileRecording(recorder, false, getInfo)).toBe(false);
          expect(await checkTitleKeywordsWhileRecording(other, undefined, getInfo)).toBe(true);
          expect(getInfo).toHaveBeenCalledExactlyOnceWith("second");
          expect(other.recordHandle.stop).toHaveBeenCalledExactlyOnceWith("直播间标题包含关键词");
          expect(handle.stop).not.toHaveBeenCalled();

          await vi.advanceTimersByTimeAsync(49);
          expect(await result).toBe(true);
          expect(handle.stop).toHaveBeenCalledOnce();
        });

        it("当前查询失败仍向调用方报告原错误，不触发停录", async () => {
          const error = new Error("mock title query failed");
          const failed = vi.fn().mockRejectedValue(error);
          const result = checkTitleKeywordsWhileRecording(recorder, false, failed);
          await expect(result).rejects.toBe(error);
          expect(recorder.recordHandle!.stop).not.toHaveBeenCalled();
          expect(recorder.state).not.toBe("title-blocked");
        });

        it("只更新直播信息和备注时，当前轮次仍按原规则停录", async () => {
          const handle = recorder.recordHandle!;
          const debug = vi.fn();
          recorder.on("DebugLog", debug);
          const { result } = await beginCheck();
          recorder.remarks = "新备注";
          setLiveInfo(recorder, "live");
          await vi.advanceTimersByTimeAsync(49);
          expect(await result).toBe(true);
          expect(handle.stop).toHaveBeenCalledExactlyOnceWith("直播间标题包含关键词");
          expect(recorder.state).toBe("title-blocked");
          expect(debug).toHaveBeenCalledExactlyOnceWith({
            type: "common",
            text: '停止录制，直播间标题 "昨日回放" 包含关键词 "回放"',
          });
          expect(vi.getTimerCount()).toBe(0);
        });
      });

      async function interrupt() {
        const handle = start("old");
        vi.advanceTimersByTime(60_000);
        await handle.stop("interrupted");
        return handle;
      }

      it("离线后恢复录制时立即重试未开播，常规检查可在同场重新启动", async () => {
        const check = vi.mocked(recorder.checkLiveStatusAndRecord);
        const started = vi.fn();
        const onError = vi.fn();
        manager.on("error", onError);
        const old = await interrupt();
        manager.on("RecordStart", started);
        check.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
        check.mockImplementationOnce(async () => start("resumed"));
        await vi.advanceTimersByTimeAsync(1_000);
        expect(check).toHaveBeenCalledTimes(1);
        expect(recorder.recordHandle).toBeUndefined();

        manager.startCheckLoop();
        await vi.advanceTimersByTimeAsync(999);
        expect(check).toHaveBeenCalledTimes(2);
        expect(started).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(check).toHaveBeenLastCalledWith(
          expect.objectContaining({ banLiveId: undefined }),
        );
        expect(recorder.recordHandle?.id).toBe("resumed");
        recorder.emit("RecordStop", { recordHandle: old, reason: "interrupted" });
        manager.stopCheckLoop();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(check).toHaveBeenCalledTimes(3);
        expect(started).toHaveBeenCalledTimes(1);
        expect(onError).not.toHaveBeenCalled();
        await manager.stopRecord(recorder.id);
        expect(vi.getTimerCount()).toBe(0);
      });

      it("重复结束只转发一次，满 60 秒的中断在一秒后重试一次", async () => {
        const stopped = vi.fn();
        manager.on("RecordStop", stopped);
        const handle = await interrupt();
        recorder.emit("RecordStop", { recordHandle: handle, reason: "interrupted" });
        await vi.advanceTimersByTimeAsync(999);
        expect(recorder.checkLiveStatusAndRecord).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(recorder.checkLiveStatusAndRecord).toHaveBeenCalledTimes(1);
        expect(stopped).toHaveBeenCalledTimes(1);
      });

      it("同场中断最多延迟重试 10 次，换场后重新计数", async () => {
        const check = recorder.checkLiveStatusAndRecord;
        for (let i = 1; i <= 10; i++) {
          emitRecording(recorder, `handle-${i}`, "live", 60_000, "interrupted");
          await vi.advanceTimersByTimeAsync(999);
          expect(check).toHaveBeenCalledTimes(i - 1);
          await vi.advanceTimersByTimeAsync(1);
          expect(check).toHaveBeenCalledTimes(i);
        }

        emitRecording(recorder, "over-limit", "live", 60_000, "interrupted");
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(check).toHaveBeenCalledTimes(10);

        emitRecording(recorder, "next", "another-live", 60_000, "interrupted");
        await vi.advanceTimersByTimeAsync(1_000);
        expect(check).toHaveBeenCalledTimes(11);
        expect(vi.getTimerCount()).toBe(0);
      });

      it("快速重启后又手动停止，旧重试不能绕过停录", async () => {
        await interrupt();
        const next = start("new");
        await manager.stopRecord(recorder.id);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(next.stop).toHaveBeenCalledWith("manual stop");
        expect(recorder.tempStopIntervalCheck).toBe(true);
        expect(recorder.checkLiveStatusAndRecord).not.toHaveBeenCalled();
      });

      it("移除并重新添加同 ID 录制器不会触发旧实例的重试", async () => {
        await interrupt();
        manager.removeRecorder(recorder);
        const replacement = manager.addRecorder(options);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(recorder.checkLiveStatusAndRecord).not.toHaveBeenCalled();
        expect(replacement.checkLiveStatusAndRecord).not.toHaveBeenCalled();
      });

      it("切换场次后旧重试失效", async () => {
        await interrupt();
        setLiveInfo(recorder, "another-live");
        await vi.advanceTimersByTimeAsync(1_000);
        expect(recorder.checkLiveStatusAndRecord).not.toHaveBeenCalled();
      });

      it("旧手动停止迟到时不能把已重启的同一场直播标记为停录", async () => {
        const old = start("old");
        old.stop = async () => {
          recorder.recordHandle = undefined;
          await new Promise((resolve) => setTimeout(resolve, 50));
          recorder.emit("RecordStop", { recordHandle: old, reason: "manual stop" });
        };
        const stopping = manager.stopRecord(recorder.id);
        const next = start("new");
        await vi.advanceTimersByTimeAsync(50);
        await stopping;
        expect(recorder.recordHandle).toBe(next);
        expect(recorder.tempStopIntervalCheck).toBe(false);
      });

      it("开启检查晚于手动停止返回时，不能解除本场停录", async () => {
        vi.mocked(recorder.checkLiveStatusAndRecord).mockImplementationOnce(async () => {
          const handle = start("old");
          await new Promise((resolve) => setTimeout(resolve, 50));
          return handle;
        });
        const starting = manager.startRecord(recorder.id);
        await manager.stopRecord(recorder.id);
        await vi.advanceTimersByTimeAsync(50);
        await starting;
        expect(recorder.tempStopIntervalCheck).toBe(true);

        manager.startCheckLoop();
        await vi.advanceTimersByTimeAsync(0);
        manager.stopCheckLoop();
        expect(recorder.checkLiveStatusAndRecord).toHaveBeenLastCalledWith(
          expect.objectContaining({ banLiveId: "live" }),
        );
        await manager.startRecord(recorder.id);
        expect(recorder.tempStopIntervalCheck).toBe(false);
        manager.startCheckLoop();
        await vi.advanceTimersByTimeAsync(0);
        expect(recorder.checkLiveStatusAndRecord).toHaveBeenLastCalledWith(
          expect.objectContaining({ banLiveId: undefined }),
        );
        manager.stopCheckLoop();
      });

      it("不足 60 秒的中断不会提前重试", async () => {
        const handle = start("short");
        vi.advanceTimersByTime(59_999);
        await handle.stop("interrupted");
        await vi.advanceTimersByTimeAsync(1_000);
        expect(recorder.checkLiveStatusAndRecord).not.toHaveBeenCalled();
      });

      it.each(["同步抛错", "异步拒绝"])("重试检查%s时通过管理器报告一次", async (failure) => {
        const onError = vi.fn();
        const error = new Error("check failed");
        manager.on("error", onError);
        vi.mocked(recorder.checkLiveStatusAndRecord).mockImplementationOnce(() => {
          if (failure === "异步拒绝") return Promise.reject(error);
          throw error;
        });
        await interrupt();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(onError).toHaveBeenCalledExactlyOnceWith({
          source: "recordRetryImmediately",
          err: error,
        });
      });
    });

    it("达到 12 秒会清空连续短录制计数", async () => {
      const recorder = manager.addRecorder({
        id: "reset-short-recording",
        providerId: "test",
        channelId: "test-channel",
        quality: "highest",
        streamPriorities: [],
        sourcePriorities: [],
      });

      emitThreeShortRecordings(recorder, "live-1");
      emitRecording(recorder, "record-4", "live-1", 12_000);
      emitRecording(recorder, "record-5", "live-1", 1_000);

      await manager.startRecord(recorder.id);
      expect(recorder.checkLiveStatusAndRecord).toHaveBeenLastCalledWith(
        expect.objectContaining({ streamRetryHint: undefined }),
      );
    });

    it.each(["manual stop", "remove recorder", "直播间标题包含关键词", "标题变更分段"])(
      "黑名单停止原因 %s 不会计入短录制统计",
      async (reason) => {
        const recorder = manager.addRecorder({
          id: `short-recording-reason-${reason}`,
          providerId: "test",
          channelId: "test-channel",
          quality: "highest",
          streamPriorities: [],
          sourcePriorities: [],
        });

        emitThreeShortRecordings(recorder, "live-1");
        emitRecording(recorder, "record-4", "live-1", 1_000, reason);
        emitRecording(recorder, "record-5", "live-1", 1_000);

        await manager.startRecord(recorder.id);
        expect(recorder.checkLiveStatusAndRecord).toHaveBeenLastCalledWith(
          expect.objectContaining({ streamRetryHint: undefined }),
        );
      },
    );

    it("不同录制器和不同 liveId 的短录制不会互相累计", async () => {
      const recorder1 = manager.addRecorder({
        id: "isolated-recording-1",
        providerId: "test",
        channelId: "test-channel-1",
        quality: "highest",
        streamPriorities: [],
        sourcePriorities: [],
      });
      const recorder2 = manager.addRecorder({
        id: "isolated-recording-2",
        providerId: "test",
        channelId: "test-channel-2",
        quality: "highest",
        streamPriorities: [],
        sourcePriorities: [],
      });

      emitThreeShortRecordings(recorder1, "live-1");
      emitRecording(recorder2, "record-4", "live-1", 1_000);
      emitRecording(recorder1, "record-5", "live-2", 1_000);

      await manager.startRecord(recorder1.id);
      await manager.startRecord(recorder2.id);
      expect(recorder1.checkLiveStatusAndRecord).toHaveBeenLastCalledWith(
        expect.objectContaining({ streamRetryHint: undefined }),
      );
      expect(recorder2.checkLiveStatusAndRecord).toHaveBeenLastCalledWith(
        expect.objectContaining({ streamRetryHint: undefined }),
      );
    });

    it("连续短录制 4 次后提示切流，启动备用流后消费提示，再次短停时重新提示", async () => {
      const recorder = manager.addRecorder({
        id: "consume-retry-hint",
        providerId: "test",
        channelId: "test-channel",
        quality: "highest",
        streamPriorities: [],
        sourcePriorities: [],
      });

      const streamRetryHint = { liveId: "live-1", preferAlternativeStream: true };
      emitThreeShortRecordings(recorder, "live-1");
      await manager.startRecord(recorder.id);
      expect(recorder.checkLiveStatusAndRecord).toHaveBeenLastCalledWith(
        expect.objectContaining({ streamRetryHint: undefined }),
      );

      emitRecording(recorder, "record-4", "live-1", 1_000);
      await manager.startRecord(recorder.id);
      expect(recorder.checkLiveStatusAndRecord).toHaveBeenLastCalledWith(
        expect.objectContaining({ streamRetryHint }),
      );

      setLiveInfo(recorder, "live-1");
      const alternativeHandle = createRecordHandle("record-5");
      recorder.emit("RecordStart", alternativeHandle);
      await manager.startRecord(recorder.id);
      expect(recorder.checkLiveStatusAndRecord).toHaveBeenLastCalledWith(
        expect.objectContaining({ streamRetryHint: undefined }),
      );

      vi.advanceTimersByTime(1_000);
      recorder.emit("RecordStop", { recordHandle: alternativeHandle, reason: "finished" });
      await manager.startRecord(recorder.id);
      expect(recorder.checkLiveStatusAndRecord).toHaveBeenLastCalledWith(
        expect.objectContaining({ streamRetryHint }),
      );
    });
  });

  describe("创建和基本属性", () => {
    it("应该正确创建 RecorderManager", () => {
      expect(manager).toBeDefined();
      expect(manager.providers).toHaveLength(2);
      expect(manager.providers[0]).toBe(testProvider);
      expect(manager.providers[1]).toBe(bilibiliProvider);
      expect(manager.recorders).toHaveLength(0);
      expect(manager.autoCheckInterval).toBe(1000);
      expect(manager.savePathRule).toBe("{platform}/{owner}/{title}");
      expect(manager.autoRemoveSystemReservedChars).toBe(true);
      expect(manager.ffmpegOutputArgs).toBe("-c copy");
      expect(manager.biliBatchQuery).toBe(false);
    });

    it("应该正确匹配 URL 到 Provider", () => {
      const matchedProviders =
        manager.getChannelURLMatchedRecorderProviders("https://test.com/live");
      expect(matchedProviders).toHaveLength(1);
      expect(matchedProviders[0]).toBe(testProvider);

      const unmatchedProviders =
        manager.getChannelURLMatchedRecorderProviders("https://other.com/live");
      expect(unmatchedProviders).toHaveLength(0);
    });
  });

  describe("录制器管理", () => {
    it("应该能够添加和移除录制器", () => {
      const recorder = manager.addRecorder({
        id: "test-recorder",
        providerId: "test",
        channelId: "test-channel",
        quality: "highest",
        streamPriorities: [],
        sourcePriorities: [],
      });

      expect(manager.recorders).toHaveLength(1);
      expect(manager.recorders[0]).toBe(recorder);

      manager.removeRecorder(recorder);
      expect(manager.recorders).toHaveLength(0);
    });

    it("应该能够开始和停止录制", async () => {
      const recorder = manager.addRecorder({
        id: "test-recorder",
        providerId: "test",
        channelId: "test-channel",
        quality: "highest",
        streamPriorities: [],
        sourcePriorities: [],
      });

      const startedRecorder = await manager.startRecord("test-recorder");
      expect(startedRecorder).toBe(recorder);
      expect(recorder.checkLiveStatusAndRecord).toHaveBeenCalled();

      const stoppedRecorder = await manager.stopRecord("test-recorder");
      // expect(stoppedRecorder).toBe(recorder);
    });
  });

  describe("自动检查循环", () => {
    it("应该能够启动和停止检查循环", () => {
      expect(manager.isCheckLoopRunning).toBe(false);

      manager.startCheckLoop();
      expect(manager.isCheckLoopRunning).toBe(true);

      manager.stopCheckLoop();
      expect(manager.isCheckLoopRunning).toBe(false);
    });
  });

  describe("事件系统", () => {
    it("应该能够触发和监听事件", () => {
      const recorder = manager.addRecorder({
        id: "test-recorder",
        providerId: "test",
        channelId: "test-channel",
        quality: "highest",
        streamPriorities: [],
        sourcePriorities: [],
      });

      const eventHandlers = {
        RecorderAdded: vi.fn(),
        RecorderRemoved: vi.fn(),
        RecordStart: vi.fn(),
        RecordStop: vi.fn(),
        Message: vi.fn(),
        RecorderUpdated: vi.fn(),
        RecorderDebugLog: vi.fn(),
        RecorderProgress: vi.fn(),
        RecoderLiveStart: vi.fn(),
        error: vi.fn(),
        Updated: vi.fn(),
      };

      Object.entries(eventHandlers).forEach(([event, handler]) => {
        manager.on(event as any, handler);
      });

      // 触发一些事件
      manager.emit("RecorderAdded", recorder);
      expect(eventHandlers.RecorderAdded).toHaveBeenCalledWith(recorder);

      manager.emit("error", { source: "test", err: new Error("test error") });
      expect(eventHandlers.error).toHaveBeenCalledWith({ source: "test", err: expect.any(Error) });
    });
  });

  describe("genSavePathFromRule", () => {
    it("应该正确生成保存路径", () => {
      const manager = createRecorderManager({
        providers: [testProvider],
        savePathRule: "{platform}/{owner}/{title}",
        autoRemoveSystemReservedChars: true,
      });

      const recorder = manager.addRecorder({
        id: "test-recorder",
        providerId: "test",
        channelId: "test-channel",
        quality: "highest",
        streamPriorities: [],
        sourcePriorities: [],
      });

      const path = genSavePathFromRule(manager, recorder, {
        owner: "Test Owner",
        title: "Test Title",
        startTime: Date.now(),
        liveStartTime: new Date(),
        recordStartTime: new Date(),
      });

      expect(path).toBe("Test Provider/Test Owner/Test Title");
    });

    it("应该处理包含系统保留字符的路径", () => {
      const manager = createRecorderManager({
        providers: [testProvider],
        savePathRule: "{platform}/{owner}/{title}",
        autoRemoveSystemReservedChars: true,
      });

      const recorder = manager.addRecorder({
        id: "test-recorder",
        providerId: "test",
        channelId: "test-channel",
        quality: "highest",
        streamPriorities: [],
        sourcePriorities: [],
      });

      const path = genSavePathFromRule(manager, recorder, {
        owner: "Test/Owner",
        title: "Test:Title",
        startTime: Date.now(),
        liveStartTime: new Date(),
        recordStartTime: new Date(),
      });

      expect(path).toBe("Test Provider/Test_Owner/Test_Title");
    });

    it("应该支持日期时间变量", () => {
      const manager = createRecorderManager({
        providers: [testProvider],
        savePathRule: "{platform}/{year}-{month}-{date} {hour}-{min}-{sec} {title}",
        autoRemoveSystemReservedChars: true,
      });

      const recorder = manager.addRecorder({
        id: "test-recorder",
        providerId: "test",
        channelId: "test-channel",
        quality: "highest",
        streamPriorities: [],
        sourcePriorities: [],
      });

      const now = new Date();
      const path = genSavePathFromRule(manager, recorder, {
        owner: "Test Owner",
        title: "Test Title",
        startTime: now.getTime(),
        liveStartTime: new Date(),
        recordStartTime: new Date(),
      });

      const year = now.getFullYear();
      const month = String(now.getMonth() + 1).padStart(2, "0");
      const date = String(now.getDate()).padStart(2, "0");
      const hour = String(now.getHours()).padStart(2, "0");
      const min = String(now.getMinutes()).padStart(2, "0");
      const sec = String(now.getSeconds()).padStart(2, "0");

      expect(path).toBe(`Test Provider/${year}-${month}-${date} ${hour}-${min}-${sec} Test Title`);
    });

    it("应该支持在 ejs 模板中替换四字节字符", () => {
      const manager = createRecorderManager({
        providers: [testProvider],
        savePathRule:
          "{platform}/<%= replaceFourByteUnicode(owner) %>/<%= replaceFourByteUnicode(title) %>",
        autoRemoveSystemReservedChars: true,
      });

      const recorder = manager.addRecorder({
        id: "test-recorder",
        providerId: "test",
        channelId: "test-channel",
        quality: "highest",
        streamPriorities: [],
        sourcePriorities: [],
      });

      const path = genSavePathFromRule(manager, recorder, {
        owner: "Test 👋 ❤Owner",
        title: "Live 🌍 Title",
        startTime: Date.now(),
        liveStartTime: new Date(),
        recordStartTime: new Date(),
      });

      expect(path).toBe("Test Provider/Test _ ❤Owner/Live _ Title");
    });
  });

  describe("multiThreadCheck", () => {
    let manager: ReturnType<typeof createRecorderManager<{}, RecorderProvider<{}>>>;
    let testProvider: TestProvider;
    let bilibiliProvider: BilibiliTestProvider;

    beforeEach(() => {
      testProvider = new TestProvider();
      bilibiliProvider = new BilibiliTestProvider();
      manager = createRecorderManager({
        providers: [testProvider, bilibiliProvider],
        autoCheckInterval: 1000,
        biliBatchQuery: true,
      });
    });

    afterEach(() => {
      manager.stopCheckLoop();
    });

    it("应该使用批量查询接口检查 B 站直播状态", async () => {
      // 添加 B 站录制器
      const biliRecorder = manager.addRecorder({
        id: "bili-recorder",
        providerId: "Bilibili",
        channelId: "12345",
        quality: "highest",
        streamPriorities: [],
        sourcePriorities: [],
      });

      // 模拟批量查询接口
      const mockGetBiliStatusInfoByRoomIds = vi.fn().mockResolvedValue({
        "12345": true,
      });

      // 替换原始函数
      vi.spyOn(api, "getBiliStatusInfoByRoomIds").mockImplementation(
        mockGetBiliStatusInfoByRoomIds,
      );

      // 启动检查循环
      manager.startCheckLoop();

      // 等待检查完成
      await new Promise((resolve) => setTimeout(resolve, 100));

      // 验证批量查询接口被调用
      expect(mockGetBiliStatusInfoByRoomIds).toHaveBeenCalledWith([12345]);
      expect(biliRecorder.checkLiveStatusAndRecord).toHaveBeenCalled();
    });

    it("批量查询失败时应该回退到单个查询", async () => {
      // 添加 B 站录制器
      const biliRecorder = manager.addRecorder({
        id: "bili-recorder",
        providerId: "Bilibili",
        channelId: "12345",
        quality: "highest",
        streamPriorities: [],
        sourcePriorities: [],
      });

      // 模拟批量查询接口失败
      const mockGetBiliStatusInfoByRoomIds = vi.fn().mockRejectedValue(new Error("API Error"));

      // 替换原始函数
      vi.spyOn(api, "getBiliStatusInfoByRoomIds").mockImplementation(
        mockGetBiliStatusInfoByRoomIds,
      );

      // 启动检查循环
      manager.startCheckLoop();

      // 等待检查完成
      await new Promise((resolve) => setTimeout(resolve, 100));

      // 验证批量查询接口被调用
      expect(mockGetBiliStatusInfoByRoomIds).toHaveBeenCalledWith([12345]);
      // 验证录制器仍然被检查
      expect(biliRecorder.checkLiveStatusAndRecord).toHaveBeenCalled();
    });

    it("非 B 站录制器不应该使用批量查询", async () => {
      // 添加非 B 站录制器
      const nonBiliRecorder = manager.addRecorder({
        id: "non-bili-recorder",
        providerId: "test",
        channelId: "test-channel",
        quality: "highest",
        streamPriorities: [],
        sourcePriorities: [],
      });

      // 模拟批量查询接口
      const mockGetBiliStatusInfoByRoomIds = vi.fn();

      // 替换原始函数
      vi.spyOn(api, "getBiliStatusInfoByRoomIds").mockImplementation(
        mockGetBiliStatusInfoByRoomIds,
      );

      // 启动检查循环
      manager.startCheckLoop();

      // 等待检查完成
      await new Promise((resolve) => setTimeout(resolve, 100));

      // 验证批量查询接口没有被调用
      expect(mockGetBiliStatusInfoByRoomIds).not.toHaveBeenCalled();
      // 验证录制器被正常检查
      expect(nonBiliRecorder.checkLiveStatusAndRecord).toHaveBeenCalled();
    });

    it("禁用批量查询时应该使用单个查询", async () => {
      // 禁用批量查询
      manager.biliBatchQuery = false;

      // 添加 B 站录制器
      const biliRecorder = manager.addRecorder({
        id: "bili-recorder",
        providerId: "Bilibili",
        channelId: "12345",
        quality: "highest",
        streamPriorities: [],
        sourcePriorities: [],
      });

      // 模拟批量查询接口
      const mockGetBiliStatusInfoByRoomIds = vi.fn();

      // 替换原始函数
      vi.spyOn(api, "getBiliStatusInfoByRoomIds").mockImplementation(
        mockGetBiliStatusInfoByRoomIds,
      );

      // 启动检查循环
      manager.startCheckLoop();

      // 等待检查完成
      await new Promise((resolve) => setTimeout(resolve, 100));

      // 验证批量查询接口没有被调用
      expect(mockGetBiliStatusInfoByRoomIds).not.toHaveBeenCalled();
      // 验证录制器被正常检查
      expect(biliRecorder.checkLiveStatusAndRecord).toHaveBeenCalled();
    });
  });

  describe("LiveStart 事件触发逻辑", () => {
    let manager: ReturnType<typeof createRecorderManager<{}, RecorderProvider<{}>>>;
    let bilibiliProvider: BilibiliTestProvider;

    beforeEach(() => {
      bilibiliProvider = new BilibiliTestProvider();
      manager = createRecorderManager({
        providers: [bilibiliProvider],
        autoCheckInterval: 1000,
        biliBatchQuery: true,
      });
    });

    afterEach(() => {
      manager.stopCheckLoop();
    });

    it("相同 key 的 LiveStart 事件应该只触发一次", async () => {
      // 添加 B 站录制器
      const biliRecorder = manager.addRecorder({
        id: "bili-recorder",
        providerId: "Bilibili",
        channelId: "12345",
        quality: "highest",
        streamPriorities: [],
        sourcePriorities: [],
      });

      // 监听 LiveStart 事件
      const liveStartHandler = vi.fn();
      manager.on("RecoderLiveStart", liveStartHandler);

      // 设置 liveInfo 以便触发 RecoderLiveStart 事件
      biliRecorder.liveInfo = { liveId: "live1" } as any;

      // 模拟录制器触发 videoFileCreated 事件，这会间接触发 RecoderLiveStart 事件
      biliRecorder.emit("videoFileCreated", { filename: "test1.mp4" });
      biliRecorder.emit("videoFileCreated", { filename: "test2.mp4" }); // 相同的 liveId

      // 验证 LiveStart 事件只被触发一次
      expect(liveStartHandler).toHaveBeenCalledTimes(1);
      expect(liveStartHandler).toHaveBeenCalledWith({ recorder: biliRecorder });
    });

    it("不同 key 的 LiveStart 事件应该触发多次", async () => {
      // 添加 B 站录制器
      const biliRecorder = manager.addRecorder({
        id: "bili-recorder",
        providerId: "Bilibili",
        channelId: "12345",
        quality: "highest",
        streamPriorities: [],
        sourcePriorities: [],
      });

      // 监听 LiveStart 事件
      const liveStartHandler = vi.fn();
      manager.on("RecoderLiveStart", liveStartHandler);

      // 设置 liveInfo 并触发第一个事件
      biliRecorder.liveInfo = { liveId: "live1" } as any;
      biliRecorder.emit("videoFileCreated", { filename: "test1.mp4" });

      // 更改 liveId 并触发第二个事件
      biliRecorder.liveInfo = { liveId: "live2" } as any;
      biliRecorder.emit("videoFileCreated", { filename: "test2.mp4" });

      // 验证 LiveStart 事件被触发了两次
      expect(liveStartHandler).toHaveBeenCalledTimes(2);
      expect(liveStartHandler).toHaveBeenCalledWith({ recorder: biliRecorder });
    });

    it("不同录制器的 LiveStart 事件应该分别触发", async () => {
      // 添加两个 B 站录制器
      const biliRecorder1 = manager.addRecorder({
        id: "bili-recorder-1",
        providerId: "Bilibili",
        channelId: "12345",
        quality: "highest",
        streamPriorities: [],
        sourcePriorities: [],
      });

      const biliRecorder2 = manager.addRecorder({
        id: "bili-recorder-2",
        providerId: "Bilibili",
        channelId: "67890",
        quality: "highest",
        streamPriorities: [],
        sourcePriorities: [],
      });

      // 监听 LiveStart 事件
      const liveStartHandler = vi.fn();
      manager.on("RecoderLiveStart", liveStartHandler);

      // 分别设置 liveInfo 并触发事件
      biliRecorder1.liveInfo = { liveId: "live1" } as any;
      biliRecorder2.liveInfo = { liveId: "live2" } as any;

      // 模拟两个录制器分别触发 videoFileCreated 事件
      biliRecorder1.emit("videoFileCreated", { filename: "test1.mp4" });
      biliRecorder2.emit("videoFileCreated", { filename: "test2.mp4" });

      // 验证 LiveStart 事件被触发了两次
      expect(liveStartHandler).toHaveBeenCalledTimes(2);
      expect(liveStartHandler).toHaveBeenCalledWith({ recorder: biliRecorder1 });
      expect(liveStartHandler).toHaveBeenCalledWith({ recorder: biliRecorder2 });
    });

    it("停止直播后重新开播应该使用新的 key 触发 LiveStart 事件", async () => {
      // 添加 B 站录制器
      const biliRecorder = manager.addRecorder({
        id: "bili-recorder",
        providerId: "Bilibili",
        channelId: "12345",
        quality: "highest",
        streamPriorities: [],
        sourcePriorities: [],
      });

      // 监听 LiveStart 事件
      const liveStartHandler = vi.fn();
      manager.on("RecoderLiveStart", liveStartHandler);

      // 第一次直播
      biliRecorder.liveInfo = { liveId: "live1" } as any;
      biliRecorder.emit("videoFileCreated", { filename: "test1.mp4" });

      // 停止直播
      biliRecorder.emit("RecordStop", { recordHandle: {} as RecordHandle });

      // 清除LiveStart状态缓存对象，模拟真实情况下重新开播
      // @ts-ignore - 访问私有变量
      manager["liveStartObj"] = {};

      // 重新开播，使用新的liveId
      biliRecorder.liveInfo = { liveId: "live2" } as any;
      biliRecorder.emit("videoFileCreated", { filename: "test2.mp4" });

      // 验证 LiveStart 事件被触发了两次
      expect(liveStartHandler).toHaveBeenCalledTimes(2);
      expect(liveStartHandler).toHaveBeenCalledWith({ recorder: biliRecorder });
    });
  });

  describe("Per-Provider Check Configuration", () => {
    let testProvider: TestProvider;
    let bilibiliProvider: BilibiliTestProvider;

    beforeEach(() => {
      testProvider = new TestProvider();
      bilibiliProvider = new BilibiliTestProvider();
    });

    describe("基本配置", () => {
      it("应该正确创建包含 providerCheckConfig 的 RecorderManager", () => {
        const manager = createRecorderManager({
          providers: [testProvider, bilibiliProvider],
          autoCheckInterval: 10000,
          maxThreadCount: 3,
          waitTime: 1000,
          providerCheckConfig: {
            Bilibili: {
              autoCheckInterval: 5000,
              maxThreadCount: 5,
              waitTime: 500,
            },
            test: {
              autoCheckInterval: 15000,
              maxThreadCount: 2,
            },
          },
        });

        expect(manager.providerCheckConfig).toBeDefined();
        expect(manager.providerCheckConfig.Bilibili).toEqual({
          autoCheckInterval: 5000,
          maxThreadCount: 5,
          waitTime: 500,
        });
        expect(manager.providerCheckConfig.test).toEqual({
          autoCheckInterval: 15000,
          maxThreadCount: 2,
        });
      });

      it("没有 providerCheckConfig 时应该使用空对象", () => {
        const manager = createRecorderManager({
          providers: [testProvider],
        });

        expect(manager.providerCheckConfig).toEqual({});
      });
    });

    describe("getProviderCheckConfig 方法", () => {
      it("应该返回 provider 特定的配置", () => {
        const manager = createRecorderManager({
          providers: [testProvider, bilibiliProvider],
          autoCheckInterval: 10000,
          maxThreadCount: 3,
          waitTime: 1000,
          providerCheckConfig: {
            Bilibili: {
              autoCheckInterval: 5000,
              maxThreadCount: 5,
              waitTime: 500,
            },
          },
        });

        const biliConfig = manager.getProviderCheckConfig("Bilibili");
        expect(biliConfig).toEqual({
          autoCheckInterval: 5000,
          maxThreadCount: 5,
          waitTime: 500,
        });
      });

      it("没有配置的 provider 应该使用全局配置", () => {
        const manager = createRecorderManager({
          providers: [testProvider, bilibiliProvider],
          autoCheckInterval: 10000,
          maxThreadCount: 3,
          waitTime: 1000,
          providerCheckConfig: {
            Bilibili: {
              autoCheckInterval: 5000,
            },
          },
        });

        const testConfig = manager.getProviderCheckConfig("test");
        expect(testConfig).toEqual({
          autoCheckInterval: 10000,
          maxThreadCount: 3,
          waitTime: 1000,
        });
      });

      it("应该支持部分覆盖配置", () => {
        const manager = createRecorderManager({
          providers: [testProvider, bilibiliProvider],
          autoCheckInterval: 10000,
          maxThreadCount: 3,
          waitTime: 1000,
          providerCheckConfig: {
            Bilibili: {
              autoCheckInterval: 5000,
              maxThreadCount: 5,
              // waitTime 未配置，应使用全局值
            },
          },
        });

        const biliConfig = manager.getProviderCheckConfig("Bilibili");
        expect(biliConfig).toEqual({
          autoCheckInterval: 5000,
          maxThreadCount: 5,
          waitTime: 1000, // 使用全局配置
        });
      });

      it("应该正确处理全局配置的默认值", () => {
        const manager = createRecorderManager({
          providers: [testProvider],
          // 不提供全局配置，使用默认值
          providerCheckConfig: {
            test: {
              autoCheckInterval: 5000,
            },
          },
        });

        const testConfig = manager.getProviderCheckConfig("test");
        expect(testConfig.autoCheckInterval).toBe(5000);
        expect(testConfig.maxThreadCount).toBe(3); // 默认值
        expect(testConfig.waitTime).toBe(0); // 默认值
      });
    });

    describe("配置变更事件", () => {
      it("修改 providerCheckConfig 应该触发 Updated 事件", () => {
        const manager = createRecorderManager({
          providers: [testProvider],
        });

        const updateHandler = vi.fn();
        manager.on("Updated", updateHandler);

        manager.providerCheckConfig = {
          test: {
            autoCheckInterval: 5000,
          },
        };

        expect(updateHandler).toHaveBeenCalledWith(["providerCheckConfig"]);
      });
    });

    describe("多 provider 检查循环", () => {
      it("应该为每个 provider 创建独立的检查循环", async () => {
        const manager = createRecorderManager({
          providers: [testProvider, bilibiliProvider],
          providerCheckConfig: {
            test: {
              autoCheckInterval: 100,
              maxThreadCount: 1,
            },
            Bilibili: {
              autoCheckInterval: 100,
              maxThreadCount: 1,
            },
          },
        });

        const testRecorder = manager.addRecorder({
          id: "test-recorder",
          providerId: "test",
          channelId: "test-channel",
          quality: "highest",
          streamPriorities: [],
          sourcePriorities: [],
        });

        const biliRecorder = manager.addRecorder({
          id: "bili-recorder",
          providerId: "Bilibili",
          channelId: "12345",
          quality: "highest",
          streamPriorities: [],
          sourcePriorities: [],
        });

        manager.startCheckLoop();

        // 等待两个循环都执行
        await new Promise((resolve) => setTimeout(resolve, 250));

        expect(testRecorder.checkLiveStatusAndRecord).toHaveBeenCalled();
        expect(biliRecorder.checkLiveStatusAndRecord).toHaveBeenCalled();

        manager.stopCheckLoop();
      });

      it("stopCheckLoop 应该停止所有 provider 的检查循环", async () => {
        const manager = createRecorderManager({
          providers: [testProvider, bilibiliProvider],
          providerCheckConfig: {
            test: {
              autoCheckInterval: 100,
            },
            Bilibili: {
              autoCheckInterval: 100,
            },
          },
        });

        const testRecorder = manager.addRecorder({
          id: "test-recorder",
          providerId: "test",
          channelId: "test-channel",
          quality: "highest",
          streamPriorities: [],
          sourcePriorities: [],
        });

        const biliRecorder = manager.addRecorder({
          id: "bili-recorder",
          providerId: "Bilibili",
          channelId: "12345",
          quality: "highest",
          streamPriorities: [],
          sourcePriorities: [],
        });

        manager.startCheckLoop();
        await new Promise((resolve) => setTimeout(resolve, 50));
        manager.stopCheckLoop();

        const callCountBefore = (testRecorder.checkLiveStatusAndRecord as any).mock.calls.length;
        const biliCallCountBefore = (biliRecorder.checkLiveStatusAndRecord as any).mock.calls
          .length;

        // 等待确保循环真的停止了
        await new Promise((resolve) => setTimeout(resolve, 200));

        const callCountAfter = (testRecorder.checkLiveStatusAndRecord as any).mock.calls.length;
        const biliCallCountAfter = (biliRecorder.checkLiveStatusAndRecord as any).mock.calls.length;

        // 停止后调用次数应该不再增加
        expect(callCountAfter).toBe(callCountBefore);
        expect(biliCallCountAfter).toBe(biliCallCountBefore);
      });

      it("先启动检查循环再新增 recorder 时，后续也应该自动检查", async () => {
        const manager = createRecorderManager({
          providers: [testProvider],
          providerCheckConfig: {
            test: {
              autoCheckInterval: 100,
              maxThreadCount: 1,
            },
          },
        });

        manager.startCheckLoop();
        await new Promise((resolve) => setTimeout(resolve, 30));

        const recorder = manager.addRecorder({
          id: "late-recorder",
          providerId: "test",
          channelId: "late-channel",
          quality: "highest",
          streamPriorities: [],
          sourcePriorities: [],
        });

        await new Promise((resolve) => setTimeout(resolve, 150));

        expect(recorder.checkLiveStatusAndRecord).toHaveBeenCalled();

        manager.stopCheckLoop();
      });
    });

    describe("向后兼容性", () => {
      it("不提供 providerCheckConfig 时应该使用全局配置", () => {
        const manager = createRecorderManager({
          providers: [testProvider, bilibiliProvider],
          autoCheckInterval: 10000,
          maxThreadCount: 3,
          waitTime: 1000,
        });

        const testConfig = manager.getProviderCheckConfig("test");
        expect(testConfig).toEqual({
          autoCheckInterval: 10000,
          maxThreadCount: 3,
          waitTime: 1000,
        });

        const biliConfig = manager.getProviderCheckConfig("Bilibili");
        expect(biliConfig).toEqual({
          autoCheckInterval: 10000,
          maxThreadCount: 3,
          waitTime: 1000,
        });
      });

      it("旧的 API 应该继续工作", async () => {
        const manager = createRecorderManager({
          providers: [testProvider],
          autoCheckInterval: 100,
          maxThreadCount: 2,
          waitTime: 50,
        });

        const recorder = manager.addRecorder({
          id: "test-recorder",
          providerId: "test",
          channelId: "test-channel",
          quality: "highest",
          streamPriorities: [],
          sourcePriorities: [],
        });

        manager.startCheckLoop();
        await new Promise((resolve) => setTimeout(resolve, 150));

        expect(recorder.checkLiveStatusAndRecord).toHaveBeenCalled();
        expect(manager.isCheckLoopRunning).toBe(true);

        manager.stopCheckLoop();
        expect(manager.isCheckLoopRunning).toBe(false);
      });
    });
  });
});
