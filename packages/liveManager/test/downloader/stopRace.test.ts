import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import ffmpegBuilder from "@renmu/fluent-ffmpeg";
import ffmpegUtils from "@renmu/fluent-ffmpeg/lib/utils.js";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BililiveDownloader,
  createBaseDownloader,
  FFmpegDownloader,
  mesioDownloader,
} from "../../src/downloader/index.js";
import { writeStop } from "../../src/downloader/lifecycle.js";

// 只替换进程边界，保留命令事件、超时检查、StreamManager 和 XML 控制器。
const mocks = vi.hoisted(() => ({ spawn: vi.fn(), ffmpeg: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));
vi.mock("../../src/index.js", async () => ({
  createFFMPEGBuilder: mocks.ffmpeg,
  getMesioPath: () => "mock-mesio",
  getBililivePath: () => "mock-bililive",
  StreamManager: (await import("../../src/downloader/streamManager.js")).StreamManager,
  utils: await import("../../src/utils.js"),
}));

const engines = ["ffmpeg", "bililive", "mesio"] as const;
let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "stop-race-"));
  vi.useFakeTimers();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.resetAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

function commandSpies() {
  return {
    write: vi.fn(),
    kill: vi.fn(),
    onEnd: vi.fn(),
    ffmpeg: {
      input: vi.fn().mockReturnThis(),
      inputOptions: vi.fn().mockReturnThis(),
      outputOptions: vi.fn().mockReturnThis(),
      output: vi.fn().mockReturnThis(),
      run: vi.fn(),
      kill: vi.fn(),
    },
  };
}

function fixture(
  type: (typeof engines)[number],
  videoFormat?: "ts" | "flv",
  autoRun = true,
  segment?: number,
  spies = commandSpies(),
) {
  const stdin = Object.assign(new EventEmitter(), { write: spies.write });
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: spies.kill,
  });
  const ffmpeg = Object.assign(new EventEmitter(), {
    ...spies.ffmpeg,
    ffmpegProc: child,
  });
  mocks.spawn.mockReturnValue(child);
  mocks.ffmpeg.mockReturnValue(ffmpeg);
  const onEnd = spies.onEnd;
  const downloader = createBaseDownloader(
    type,
    {
      url: "offline.flv",
      segment,
      formatName: "flv",
      videoFormat,
      outputOptions: [],
      getSavePath: () => path.join(dir, "out"),
    },
    onEnd,
    async () => ({}),
  );
  const events: string[] = [];
  const errors: string[] = [];
  downloader.on("DebugLog", ({ type, text }) => {
    if (type === "error") errors.push(text);
  });
  downloader.on("videoFileCreated", () => events.push("created"));
  downloader.on("videoFileCompleted", () => events.push("completed"));
  if (autoRun) downloader.run();
  const stderr = (line: string) =>
    type === "ffmpeg" ? ffmpeg.emit("stderr", line) : child.stderr.emit("data", line);
  async function startFile(withMessage = false) {
    if (type === "ffmpeg") {
      stderr("frame=1 fps=1");
    } else {
      const raw = path.join(dir, "raw.flv");
      await fs.writeFile(raw, "a");
      stderr(type === "mesio" ? `Opening segment path=${raw}` : `创建录制文件 '${raw}'`);
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual(["created"]);
    if (!withMessage) return;
    downloader.getExtraDataController()!.addMessage({
      type: "comment",
      timestamp: Date.now(),
      text: "last message",
      sender: { name: "u", uid: "1" },
    });
  }
  const command = type === "ffmpeg" ? ffmpeg : child;
  const close = () => (type === "ffmpeg" ? ffmpeg.emit("end") : child.emit("close", 0));
  const run = type === "ffmpeg" ? ffmpeg.run : mocks.spawn;
  return {
    downloader,
    stdin,
    child,
    command,
    close,
    onEnd,
    events,
    errors,
    output: ffmpeg.output,
    stderr,
    startFile,
    run,
  };
}

// 保留本机 fluent-ffmpeg 的 run、start 和 kill。准备与创建进程两个入口均替换为内存夹具。
function preparingFFmpeg(format?: "ts") {
  const stdin = Object.assign(new EventEmitter(), { write: vi.fn() });
  const child = { stdin, kill: vi.fn() };
  const prepare = vi.fn();
  const spawn = vi.fn((_args, _opts, started, _ended) => started(child));
  const builder = Object.assign(ffmpegBuilder(), { _prepare: prepare, _spawnFfmpeg: spawn });
  mocks.ffmpeg.mockReturnValueOnce(builder);
  const recording = fixture("ffmpeg", format);
  expect(prepare).toHaveBeenCalledOnce();
  expect(spawn).not.toHaveBeenCalled();
  const ready = (error?: Error) => prepare.mock.calls[0][0](error, []);
  const fail = (error: Error) =>
    spawn.mock.calls[0][3](error, { get: () => "mock output" }, { get: () => "mock detail" });
  const listeners = () => ["start", "error", "end"].map((event) => builder.listenerCount(event));
  return { ...recording, builder, child, ready, fail, listeners };
}

// 合成 11 秒 FLV，单声道 PCM 11025 Hz，每个音频标签 441 个 16 位小端采样。
function syntheticFlv(frequency: number) {
  const samples = 441;
  const dataSize = 1 + samples * 2;
  const tagSize = 11 + dataSize;
  const bytes = new Uint8Array(13 + 275 * (tagSize + 4));
  const view = new DataView(bytes.buffer);
  bytes.set([0x46, 0x4c, 0x56, 1, 4, 0, 0, 0, 9]);
  for (let tag = 0; tag < 275; tag++) {
    const offset = 13 + tag * (tagSize + 4);
    view.setUint32(offset, (8 << 24) | dataSize);
    view.setUint32(offset + 4, (tag * 40) << 8);
    bytes[offset + 11] = 0x36;
    for (let i = 0; i < samples; i++) {
      const t = (tag * samples + i) / 11025;
      view.setInt16(offset + 12 + 2 * i, 4096 * Math.sin(2 * Math.PI * frequency * t), true);
    }
    view.setUint32(offset + tagSize, tagSize);
  }
  return bytes;
}

describe("合成素材生命周期", () => {
  it.each(engines)("%s 两段 FLV 在交付时均可读回原始音频和配套弹幕", async (type) => {
    vi.setSystemTime(100_000);
    const { downloader, child, stderr, close, events, errors, onEnd } = fixture(type, "flv", true, 1);
    const media = [syntheticFlv(440), syntheticFlv(880)];
    const titles = ["开场 $` 片段", "尾声 $$ & <光> 🎵"];
    const created = vi.fn();
    const completed = vi.fn();
    const deliveries: Promise<[boolean, string]>[] = [];
    downloader.on("videoFileCreated", created);
    downloader.on("videoFileCompleted", (data) => {
      completed(data);
      const expected = media[deliveries.length];
      // 完成通知一到就发起读取，不能等下一段停录以后才交付上一段。
      deliveries.push(
        Promise.all([
          fs.readFile(data.filename)
            .then((bytes) => bytes.equals(expected))
            .catch(() => false),
          fs.readFile(data.filename.replace(/\.flv$/, ".xml"), "utf8").catch(() => ""),
        ]),
      );
    });

    for (const [i, bytes] of media.entries()) {
      const pattern = downloader.videoFilePath;
      const raw =
        type === "bililive" && i === 1
          ? path.join(dir, "next.flv")
          : pattern.replace("%03d", String(i).padStart(3, "0")).replace("%i", String(i + 1));
      const started = new Promise<void>((resolve) => {
        created.mockImplementationOnce(() => resolve());
      });
      await fs.writeFile(raw, bytes.subarray(0, 13), { flag: "wx" });
      if (type === "ffmpeg") stderr(`Opening '${raw}' for writing`);
      else {
        const line = type === "mesio" ? `Opening segment path=${raw}` : `创建录制文件 '${raw}'`;
        child.stderr.emit("data", new TextEncoder().encode(line + "\r\n"));
      }
      const xml = downloader.getExtraDataController()!;
      await xml.setMeta({ title: titles[i], user_name: "演示", room_id: "42" });
      const add = (text: string) =>
        xml.addMessage({ type: "comment", text, timestamp: Date.now(), sender: { name: "甲" } });
      add(`start-${i}`);
      await started;
      // 先写十秒音频，跨过周期写入后再追加最后一秒。
      const tail = 13 + 250 * (11 + 1 + 441 * 2 + 4);
      await fs.appendFile(raw, bytes.subarray(13, tail));
      await vi.advanceTimersByTimeAsync(10_500);
      add(`tail-\u0001${i}`);
      await fs.appendFile(raw, bytes.subarray(tail));
      await vi.advanceTimersByTimeAsync(500);
    }

    close();
    const stopping = downloader.stop();
    await vi.advanceTimersByTimeAsync(2000);
    await stopping;
    expect(onEnd.mock.calls).toEqual([["finished"]]);
    expect(errors).toEqual([]);
    expect(events).toEqual(["created", "completed", "created", "completed"]);
    expect(vi.getTimerCount()).toBe(0);
    const files = completed.mock.calls.map(([data]) => data.filename);
    expect(files).toEqual(created.mock.calls.map(([data]) => data.filename));
    expect(new Set(files).size).toBe(2);
    expect((await fs.readdir(dir)).sort()).toEqual(
      files.flatMap((file) => [path.basename(file), path.parse(file).name + ".xml"]).sort(),
    );
    const parser = new XMLParser({ ignoreAttributes: false, parseTagValue: false });
    expect(deliveries).toHaveLength(2);
    for (const [i, delivery] of deliveries.entries()) {
      const [intact, xml] = await delivery;
      expect(intact).toBe(true);
      expect(XMLValidator.validate(xml)).toBe(true);
      const { metadata, d } = parser.parse(xml).i;
      expect(metadata.room_title).toBe(titles[i]);
      expect(Number(metadata.video_start_time)).toBe(100_000 + 11_000 * i);
      expect(d.map((row) => [row["#text"], row["@_p"].split(",")[0]])).toEqual([
        [`start-${i}`, "0"],
        [`tail-${i}`, "10.5"],
      ]);
      expect(completed.mock.calls[i][0].stats.danmaStats.danmaTimeline.data).toEqual([1, 1]);
    }
  });
});

describe("三种下载器行为一致性", () => {
  // 模拟管道的字节边界。FFmpeg 使用本机库的按行回调，其余两种走命令自身的 data 监听。
  function outputPipe(type: (typeof engines)[number], channel: "stdout" | "stderr" = "stderr") {
    const recording = fixture(type, undefined, false, 5);
    const pipe = new PassThrough();
    if (type === "ffmpeg") {
      const lines = ffmpegUtils.linesRing(10);
      lines.callback(recording.stderr);
      pipe.setEncoding("utf8");
      pipe.on("data", (data) => lines.append(data));
      pipe.on("end", () => lines.close());
    } else {
      recording.child[channel] = pipe;
    }
    recording.downloader.run();
    async function finish(segments = 1, expectedErrors: string[] = []) {
      recording.close();
      const stopping = recording.downloader.stop();
      await vi.advanceTimersByTimeAsync(2000);
      await stopping;
      const pairs = Array.from({ length: segments }, () => ["created", "completed"]);
      expect(recording.events).toEqual(pairs.flat());
      expect(recording.errors).toEqual(expectedErrors);
      expect(vi.getTimerCount()).toBe(0);
    }
    return { ...recording, pipe, finish };
  }

  describe.each(["bililive", "mesio"] as const)("%s", (type) => {
    const open = (raw: string) =>
      type === "mesio" ? `Opening segment path=${raw}` : `创建录制文件 '${raw}'`;

    it("两条管道交错，按完整行顺序处理回车、跨块的中文路径和下一段", async () => {
      const files = ["甲", "乙", "丙"].map((name) => path.join(dir, name + ".flv"));
      for (const [index, file] of files.entries()) await fs.writeFile(file, String(index));
      const { pipe, child, finish } = outputPipe(type, "stdout");
      const line = open(files[1]);
      const bytes = new TextEncoder().encode(line);
      const split = new TextEncoder().encode(line.slice(0, line.lastIndexOf("乙"))).length + 1;
      pipe.write(bytes.subarray(0, split));
      child.stderr.emit("data", new TextEncoder().encode(open(files[0]) + "\r"));
      pipe.write(bytes.subarray(split));
      pipe.write(`\r\n${open(files[2])}\r`);
      pipe.write("\n");
      await finish(3);
      const outputs = ["out", "out_1", "out_2"].map((base) => path.join(dir, base + ".flv"));
      expect(await Promise.all(outputs.map((file) => fs.readFile(file, "utf8")))).toEqual([
        "0", "1", "2",
      ]);
    });

    it("无换行异常长行不能无限积压或把后缀当文件，下一行仍有效", async () => {
      const old = path.join(dir, "old.flv");
      const raw = path.join(dir, "new.flv");
      await fs.writeFile(old, "x");
      await fs.writeFile(raw, "a");
      const { pipe, finish } = outputPipe(type);
      for (let i = 0; i < 5; i++) pipe.write(".".repeat(16 * 1024));
      pipe.write(`${open(old)}\n${open(raw)}\n`);
      await finish(1, ["Error: Downloader output line too long"]);
      expect(await fs.readFile(old, "utf8")).toBe("x");
      expect(await fs.readFile(path.join(dir, "out.flv"), "utf8")).toBe("a");
    });

    it("已解码管道跨块发送带颜色、引号和字段的路径仍能完整交付", async () => {
      const raw = path.join(dir, "标题 '续集.flv");
      await fs.writeFile(raw, "q");
      const { pipe, finish } = outputPipe(type);
      const line = type === "mesio" ? open(`'${raw}'`) : open(raw);
      pipe.setEncoding("utf8");
      pipe.write(`\x1b[32m${line.slice(0, 2)}`);
      pipe.write(`${line.slice(2)}\x1b[0m size=1\r\n`);
      await finish();
      expect(await fs.readFile(path.join(dir, "out.flv"), "utf8")).toBe("q");
    });

    it("尾行路径明显截断时不能退回同名前缀", async () => {
      const old = path.join(dir, "old.flv");
      await fs.writeFile(old, "x");
      const { pipe, finish } = outputPipe(type);
      pipe.write(open(old) + "续");
      await finish(0);
      expect(await fs.readFile(old, "utf8")).toBe("x");
    });

    it.each(["end", "close", "stop"])("%s 时收齐无换行的尾段且只完成一次", async (ending) => {
      const raw = path.join(dir, "最后.flv");
      await fs.writeFile(raw, "z");
      const { downloader, pipe, close, events, errors } = outputPipe(type);
      const external = vi.fn();
      pipe.on("data", external);
      const line = open(raw);
      pipe.write(line.slice(0, 2));
      pipe.write(line.slice(2));
      if (ending === "end") {
        const ended = new Promise<void>((resolve) => pipe.once("end", resolve));
        pipe.end();
        await ended;
      }
      if (ending === "close") close();
      const ready = downloader.getExtraDataController() !== null;
      const stopping = Promise.all([downloader.stop(), downloader.stop()]);
      await vi.advanceTimersByTimeAsync(2000);
      await stopping;
      if (ending !== "close") close();
      expect(ready).toBe(ending !== "stop");
      expect(events).toEqual(["created", "completed"]);
      expect(errors).toEqual([]);
      expect(await fs.readFile(path.join(dir, "out.flv"), "utf8")).toBe("z");
      expect(pipe.listeners("data")).toEqual([external]);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it("Bililive 半行字节刷新超时，进度在回车时只发一次", async () => {
    const { downloader, pipe, onEnd, close } = outputPipe("bililive");
    const progress: string[] = [];
    downloader.on("progress", ({ time }) => progress.push(time));
    const bytes = new TextEncoder().encode("下载进度: 1 MB\r");
    await vi.advanceTimersByTimeAsync(19_999);
    pipe.write(bytes.subarray(0, 2));
    await vi.advanceTimersByTimeAsync(19_999);
    pipe.write(bytes.subarray(2));
    await vi.advanceTimersByTimeAsync(19_999);
    expect(onEnd).not.toHaveBeenCalled();
    expect(progress).toEqual(["1 MB"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(onEnd.mock.calls).toEqual([["bililive timeout"]]);
    close();
    await downloader.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("Mesio 两秒收尾内补齐半行，停止后不再接收新段", async () => {
    const raw = path.join(dir, "tail.flv");
    await fs.writeFile(raw, "t");
    const { downloader, pipe, events, errors, close } = outputPipe("mesio");
    pipe.write("Opening seg");
    const stopping = downloader.stop();
    await vi.advanceTimersByTimeAsync(1999);
    pipe.write(`ment path=${raw}`);
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    pipe.write(`\rOpening segment path=${raw}\r`);
    close();
    expect(events).toEqual(["created", "completed"]);
    expect(errors).toEqual([]);
    expect(await fs.readFile(path.join(dir, "out.flv"), "utf8")).toBe("t");
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(engines)("%s 分块停在同名前缀后，不能移动旧文件", async (type) => {
    const ext = type === "ffmpeg" ? "ts" : "flv";
    const old = path.join(dir, `节目.${ext}`);
    const prefix = type === "mesio" ? old : `${old}'`;
    const raw = `${prefix}续集.${ext}`;
    await fs.writeFile(old, "x");
    await fs.writeFile(raw, "a");
    const { downloader, pipe, finish } = outputPipe(type);
    const head = {
      ffmpeg: "Opening '",
      mesio: "Opening segment path=",
      bililive: "创建录制文件 '",
    }[type];
    const tail = { ffmpeg: "' for writing", mesio: " size=1", bililive: "'" }[type];
    pipe.write(head + prefix);
    const premature = downloader.getExtraDataController() !== null;
    pipe.write(`续集.${ext}${tail}\r\n`);
    await finish();
    expect(await fs.readFile(path.join(dir, `out.${ext}`), "utf8")).toBe("a");
    expect(await fs.readFile(old, "utf8")).toBe("x");
    expect(premature).toBe(false);
  });

  it.each(engines)("%s 分块拆开开始标记，完整行到达后立即接收弹幕", async (type) => {
    const ext = type === "ffmpeg" ? "ts" : "flv";
    const raw = path.join(dir, `节目.${ext}`);
    await fs.writeFile(raw, "b");
    const { downloader, pipe, finish } = outputPipe(type);
    const line = {
      ffmpeg: `Opening '${raw}' for writing`,
      mesio: `Opening segment path=${raw}`,
      bililive: `创建录制文件 '${raw}'`,
    }[type];
    const bytes = new TextEncoder().encode(line + "\n");
    pipe.write(bytes.subarray(0, 4));
    pipe.write(bytes.subarray(4));
    downloader.getExtraDataController()?.addMessage({
      type: "comment",
      timestamp: Date.now(),
      text: "first",
    });
    await finish();
    expect(await fs.readFile(path.join(dir, `out.${ext}`), "utf8")).toBe("b");
    expect(await fs.readFile(path.join(dir, "out.xml"), "utf8")).toContain("first");
  });
});

describe("断续录制资源趋势", () => {
  // 普通回归跑三组。单独传 --execArgv=--expose-gc 时模拟 24 小时，按四小时采样。
  it("交替断流、手停和构造失败，逐轮核对资源与交付", async () => {
    const gc = globalThis.gc;
    const rounds = gc ? 288 : 12;
    const started = Date.now();
    const fault = new Error("offline fault");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    // Vitest 会登记每个 vi.fn。仅复用测试函数，每轮进程、管道和下载器仍独立创建。
    const spies = commandSpies();
    const open = (type: (typeof engines)[number]) => fixture(type, undefined, true, 0, spies);
    const batch: WeakRef<object>[] = [];
    let rejected = 0;
    let interrupted = 0;
    let completed = 0;

    // 采样前让本轮函数返回，避免测试栈本身持有最后一个下载器。
    async function record(type: (typeof engines)[number], drop: boolean) {
      const recording = open(type);
      const { downloader, child, command, onEnd, events, errors } = recording;
      if (gc) batch.push(new WeakRef(downloader));
      if (type === "ffmpeg") command.emit("start");
      expect(path.parse(downloader.videoFilePath).name).toBe(
        type === "mesio" ? "out-PART%i" : "out",
      );
      await recording.startFile(true);
      await vi.advanceTimersByTimeAsync(12_000);
      if (drop) {
        command.emit("error", fault);
        interrupted++;
      }
      const stopping = downloader.stop();
      recording.close();
      for (const pipe of [child.stdin, child.stdout, child.stderr]) {
        pipe.emit("close");
        expect(pipe.listenerCount("error")).toBe(0);
      }
      await vi.advanceTimersByTimeAsync(2_000);
      await stopping;
      expect(onEnd.mock.calls).toEqual(drop ? [[fault]] : []);
      expect(events).toEqual(["created", "completed"]);
      expect(errors).toEqual([]);
      const xml = path.join(dir, "out.xml");
      expect(await fs.readFile(xml, "utf8")).toContain("last message");
      await fs.unlink(xml);
      if (type !== "ffmpeg") await fs.unlink(path.join(dir, "out.flv"));
      completed++;
    }

    try {
      for (let i = 0; i < rounds; i++) {
        const phase = i % 4;
        if (phase === 0) {
          mocks.ffmpeg.mockImplementationOnce(() => {
            throw fault;
          });
          expect(() => open("ffmpeg")).toThrow(fault);
          rejected++;
        } else {
          await record(engines[phase - 1], i % 8 < 4);
        }
        await vi.advanceTimersByTimeAsync(started + (i + 1) * 300_000 - Date.now());
        if (phase === 0) expect(spies.onEnd).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
        expect(await fs.readdir(dir)).toEqual([]);
        // 避免测试桩的调用历史持有已经关闭的模拟进程。
        vi.clearAllMocks();
        mocks.spawn.mockReset();
        mocks.ffmpeg.mockReset();
        if (gc && (i + 1) % 48 === 0) {
          gc();
          const { heapUsed, rss } = globalThis.process.memoryUsage();
          // GC 时机和进程内存因运行环境不同而异，仅记录趋势，不设置易波动的通过阈值。
          const alive = batch.filter((ref) => ref.deref()).length;
          batch.length = 0;
          const sample = { rejected, interrupted, completed, heapUsed, rss, alive };
          console.info("TREND", JSON.stringify(sample));
        }
      }
      expect(rejected + completed).toBe(rounds);
      expect(Date.now() - started).toBe(rounds * 300_000);
    } finally {
      log.mockRestore();
    }
  }, 30_000);

  it.each(engines)("%s 构造抛错后同步重试不挤占其他录制的路径", async (type) => {
    const active = fixture(type, undefined, false);
    const before = vi.getTimerCount();
    const prototype = {
      ffmpeg: FFmpegDownloader.prototype,
      bililive: BililiveDownloader.prototype,
      mesio: mesioDownloader.prototype,
    }[type];
    const failure = new Error("command rejected");
    const build = prototype.createCommand;
    const spy = vi.spyOn(prototype, "createCommand").mockImplementationOnce(function () {
      build.call(this);
      throw failure;
    });
    try {
      expect(() => fixture(type, undefined, false)).toThrow(failure);
    } finally {
      spy.mockRestore();
    }
    expect.soft(vi.getTimerCount()).toBe(before);
    const next = fixture(type, undefined, false);
    const ext = type === "ffmpeg" ? ".m4s" : type === "mesio" ? "-PART%i.flv" : ".flv";
    expect.soft(path.basename(next.downloader.videoFilePath)).toBe("out_1" + ext);
    const closing = Promise.all([active.downloader.stop(), next.downloader.stop()]);
    await vi.advanceTimersByTimeAsync(2_000);
    await closing;
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["ts", "flv"] as const)(
    "Bililive %s 回退到 FFmpeg 时省略可选输出参数，反复开停与空数组等价",
    async (formatName) => {
      mocks.ffmpeg.mockImplementation(() => ffmpegBuilder());
      const onEnd = vi.fn();
      const options = {
        url: "offline.flv",
        formatName,
        onlyAudio: formatName === "flv",
        segment: 0,
        getSavePath: () => path.join(dir, "out"),
      };
      const open = (extra: { outputOptions?: string[] }) =>
        createBaseDownloader("bililive", { ...options, ...extra }, onEnd, async () => ({}));
      const reference = open({ outputOptions: [] });
      const args = reference.getArguments();
      await reference.stop();
      for (let i = 0; i < 4; i++) {
        const downloader = open({});
        expect(downloader.type).toBe("ffmpeg");
        expect(downloader.getArguments()).toEqual(args);
        await downloader.stop();
      }
      expect(onEnd).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("反复构造失败后不累积定时器、不误报超时，恢复时可复用原路径", async () => {
    const failure = new Error("command setup failed");
    const onEnd = vi.fn();
    const counts: number[] = [];
    const base = path.join(dir, "out");
    mocks.ffmpeg.mockImplementation(() => {
      throw failure;
    });
    for (let i = 1; i <= 24; i++) {
      expect(() =>
        createBaseDownloader(
          "ffmpeg",
          {
            url: "offline.flv",
            formatName: "flv",
            segment: 0,
            getSavePath: () => base,
            outputOptions: [],
          },
          onEnd,
          async () => ({}),
        ),
      ).toThrow(failure);
      await vi.advanceTimersByTimeAsync(60_000);
      if (i % 6 === 0) counts.push(vi.getTimerCount());
    }
    const recovered = fixture("ffmpeg", undefined, false);
    await recovered.downloader.stop();
    expect.soft(counts).toEqual([0, 0, 0, 0]);
    expect.soft(onEnd).not.toHaveBeenCalled();
    expect.soft(recovered.downloader.videoFilePath).toBe(base + ".m4s");
    expect(await fs.readdir(dir)).toEqual([]);
  });
});

describe("下载器异常退出", () => {
  it("FFmpeg 管道报错后由库转发信号退出及附加信息", async () => {
    const recording = preparingFFmpeg();
    recording.ready();
    recording.child.stdin.emit("error", new Error("pipe reset"));
    const failure = new Error("ffmpeg was killed with signal SIGTERM");
    recording.fail(failure);
    recording.child.stdin.emit("close");
    await recording.downloader.stop();
    expect(recording.errors).toEqual(["Error: pipe reset"]);
    expect(recording.onEnd.mock.calls).toEqual([[failure, "mock output", "mock detail"]]);
    expect(recording.child.stdin.write).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("FFmpeg 异步启动时接管实际管道，手停后流报错也不影响下一次录制", async () => {
    const old = preparingFFmpeg();
    const pipe = new PassThrough();
    const external = vi.fn();
    pipe.on("error", external);
    Object.assign(old.child, { stderr: pipe });
    await old.downloader.stop();
    const current = fixture("ffmpeg");
    old.ready();
    expect(pipe.listenerCount("error")).toBe(2);
    const closed = new Promise<void>((resolve) => pipe.once("close", resolve));
    const failure = new Error("old pipe");
    pipe.destroy(failure);
    await closed;
    old.fail(new Error("late exit"));
    expect(pipe.listeners("error")).toEqual([external]);
    expect(external).toHaveBeenCalledExactlyOnceWith(failure);
    expect(old.errors).toEqual(["Error: old pipe"]);
    expect(old.child.stdin.write.mock.calls).toEqual([["q"]]);
    expect(old.onEnd).not.toHaveBeenCalled();
    expect(current.errors).toEqual([]);
    expect(current.onEnd).not.toHaveBeenCalled();
    expect(current.stdin.write).not.toHaveBeenCalled();
    await current.downloader.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  describe.each(engines)("%s", (type) => {
    it("输出流异步断开不妨碍手停，命令关闭前仍接收另一条流的错误", async () => {
      const { downloader, command, child, stdin, onEnd, errors, close } = fixture(
        type,
        undefined,
        false,
      );
      const pipe = new PassThrough();
      const external = vi.fn();
      pipe.on("error", external);
      child.stdout = pipe;
      downloader.run();
      if (type === "ffmpeg") {
        command.emit("start");
        command.emit("start", "duplicate");
      }
      expect(pipe.listenerCount("error")).toBe(2);
      const closed = new Promise<void>((resolve) => pipe.once("close", resolve));
      pipe.destroy(new Error("read failed"));
      await closed;
      expect(pipe.listeners("error")).toEqual([external]);
      expect(external).toHaveBeenCalledOnce();
      const stopping = downloader.stop();
      child.stderr.emit("error", new Error("read failed"));
      child.stderr.emit("close");
      close();
      await vi.advanceTimersByTimeAsync(2000);
      await stopping;
      expect(errors).toEqual(["Error: read failed", "Error: read failed"]);
      expect(stdin.write).toHaveBeenCalledOnce();
      expect(onEnd).not.toHaveBeenCalled();
      expect(child.stderr.listenerCount("error")).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each(["stdin", "stdout", "stderr"] as const)(
      "%s 在首次指令前报错，保留实际退出原因并完成尾段",
      async (name) => {
        const { downloader, command, child, stdin, onEnd, errors, events, startFile } =
          fixture(type);
        if (type === "ffmpeg") command.emit("start");
        await startFile(true);
        const pipe = child[name];
        const escaped: string[] = [];
        for (const reason of ["reset", "reset", "broken"]) {
          try {
            pipe.emit("error", new Error(reason));
          } catch (error) {
            escaped.push(String(error));
          }
        }
        const early = onEnd.mock.calls.length;
        pipe.emit("close");
        const failure = new Error("process failed");
        command.emit("error", failure);
        if (type !== "ffmpeg") child.emit("close", 9);
        const stopping = downloader.stop();
        await vi.advanceTimersByTimeAsync(2000);
        await stopping;
        expect(escaped).toEqual([]);
        expect(early).toBe(0);
        expect(errors).toEqual(["Error: reset", "Error: broken"]);
        expect(onEnd.mock.calls).toEqual([[failure]]);
        expect(stdin.write).not.toHaveBeenCalled();
        expect(pipe.listenerCount("error")).toBe(0);
        expect(events).toEqual(["created", "completed"]);
        const xml = await fs.readFile(path.join(dir, "out.xml"), "utf8");
        expect(xml).toContain("last message");
        expect(xml.match(/<\/i>/g)).toHaveLength(1);
        expect(vi.getTimerCount()).toBe(0);
      },
    );
  });

  describe.each(["bililive", "mesio"] as const)("%s", (type) => {
    it.each([
      { code: null, signal: "SIGTERM", reason: "signal SIGTERM" },
      { code: 9, signal: null, reason: "code 9" },
    ])("异常关闭保留 $reason，尾段只完成一次", async ({ code, signal, reason }) => {
      const { downloader, child, stdin, onEnd, events, startFile } = fixture(type);
      await startFile(true);
      let stop: Promise<void> | undefined;
      onEnd.mockImplementation(() => {
        stop = downloader.stop();
      });
      child.emit("exit", code, signal);
      child.emit("close", code, signal);
      child.emit("error", new Error("late"));
      const again = downloader.stop();
      await vi.advanceTimersByTimeAsync(2000);
      await again;
      expect(stop).toBe(again);
      expect(onEnd).toHaveBeenCalledOnce();
      expect(onEnd.mock.calls[0][0]).toBeInstanceOf(Error);
      expect(onEnd.mock.calls[0][0].message).toBe(`${type} process exited with ${reason}`);
      expect(stdin.write).not.toHaveBeenCalled();
      expect(events).toEqual(["created", "completed"]);
      expect(await fs.readFile(path.join(dir, "out.flv"), "utf8")).toBe("a");
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});

describe("快速启停与旧句柄", () => {
  it.each(["m4s", "ts"])("FFmpeg %s 在准备期间手停，迟到的进程只收到一次停止", async (format) => {
    const old = preparingFFmpeg(format === "ts" ? "ts" : undefined);
    const initial = old.listeners();
    await Promise.all([old.downloader.stop(), old.downloader.stop()]);
    const current = fixture("ffmpeg");
    old.ready();
    expect(old.listeners()).toEqual(initial);
    old.builder.emit("start", "duplicate");
    await old.downloader.stop();
    expect(old.child.kill.mock.calls).toEqual(format === "ts" ? [["SIGINT"]] : []);
    expect(old.child.stdin.write.mock.calls).toEqual(format === "ts" ? [] : [["q"]]);
    expect(current.stdin.write).not.toHaveBeenCalled();
    old.builder.emit("end");
    expect(old.onEnd).not.toHaveBeenCalled();
    expect(old.events).toEqual([]);
    await current.downloader.stop();
    expect(current.stdin.write).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["error", "end"])("准备期间先收到 %s，撤销旧启动回调", async (event) => {
    const old = preparingFFmpeg();
    const initial = old.listeners();
    await old.downloader.stop();
    if (event === "error") old.ready(new Error("prepare failed"));
    else old.builder.emit("end");
    expect(old.listeners()).toEqual(initial);
    old.builder.emit("start", "late");
    expect(old.child.stdin.write).not.toHaveBeenCalled();
    expect(old.onEnd).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("迟到的停止指令抛错也不遗留启动监听器或重复停录", async () => {
    const old = preparingFFmpeg("ts");
    const initial = old.listeners();
    old.child.kill.mockImplementation(() => {
      throw new Error("already gone");
    });
    await old.downloader.stop();
    expect(() => old.ready()).not.toThrow();
    expect(old.listeners()).toEqual(initial);
    expect(old.errors).toEqual(["Error: already gone"]);
    expect(old.onEnd).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("启动同步失败后可以重试，重入启动不覆盖句柄", async () => {
    const { downloader, run } = fixture("ffmpeg", undefined, false);
    run.mockImplementationOnce(() => {
      throw new Error("start failed");
    });
    expect(() => downloader.run()).toThrow("start failed");
    run.mockImplementationOnce(() => downloader.run());
    downloader.run();
    expect(run.mock.calls.length).toBe(2);
    await downloader.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(engines)("%s 重复启动只运行一次，停止后的旧实例不能再次运行", async (type) => {
    const { downloader, run } = fixture(type);
    downloader.run();
    const stopping = downloader.stop();
    downloader.run();
    await vi.advanceTimersByTimeAsync(2000);
    await stopping;
    downloader.run();
    expect(run.mock.calls.length).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(engines)("%s 先手停再收到迟到的第一次启动时不创建进程", async (type) => {
    const { downloader, run } = fixture(type, undefined, false);
    const stopped = downloader.stop();
    await vi.advanceTimersByTimeAsync(2000);
    await stopped;
    downloader.run();
    expect(run.mock.calls.length).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["bililive", "mesio"] as const)("%s 旧句柄停录后不能再切段", async (type) => {
    const { downloader, stdin, close } = fixture(type);
    downloader.cut();
    const stopping = downloader.stop();
    downloader.cut();
    await vi.advanceTimersByTimeAsync(2000);
    await stopping;
    close();
    downloader.cut();
    expect(stdin.write.mock.calls).toEqual([["s\n"], [type === "bililive" ? "q\n" : "q"]]);
  });

  it.each(["bililive", "mesio"] as const)("%s 进程关闭时释放旧句柄", async (type) => {
    const { downloader, command, close } = fixture(type);
    const owner = (downloader as unknown as { command: { process: unknown } }).command;
    expect(owner.process).toBe(command);
    const stopping = downloader.stop();
    close();
    await vi.advanceTimersByTimeAsync(2000);
    await stopping;
    expect(owner.process).toBeNull();
  });

  it.each(["ffmpeg", "bililive"] as const)("%s 旧进度不能覆盖重启后的进度", async (type) => {
    const progress: string[] = [];
    const line = type === "ffmpeg" ? "time=00:00:01" : "下载进度: 1 MB";
    const old = fixture(type);
    old.downloader.on("progress", () => progress.push("old"));
    old.stderr(line);
    await old.downloader.stop();
    const current = fixture(type);
    current.downloader.on("progress", () => progress.push("current"));
    current.stderr(line);
    old.stderr(line);
    await vi.advanceTimersByTimeAsync(0);
    await current.downloader.stop();
    expect(progress).toEqual(["current"]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

it.each(engines)("%s 弹幕时间轴随切段重置：命令连续通知两段后立即停录", async (type) => {
  vi.setSystemTime(100_000);
  const ext = type === "ffmpeg" ? "ts" : "flv";
  const first = path.join(dir, `a.${ext}`);
  const next = path.join(dir, `b.${ext}`);
  await fs.writeFile(first, "a");
  await fs.writeFile(next, "b");
  const { downloader, stderr, close, events, errors } = fixture(type, undefined, true, 5);
  const completed = vi.fn();
  downloader.on("videoFileCompleted", completed);
  const open = (raw: string, text: string, offset: number) => {
    if (type === "ffmpeg") stderr(`Opening '${raw}' for writing`);
    else if (type === "bililive") stderr(`创建录制文件 '${raw}'`);
    else stderr(`Opening segment path=${raw}`);
    downloader.getExtraDataController()?.addMessage({
      type: "comment",
      timestamp: Date.now() + offset,
      text,
    });
  };
  open(first, "first", 10_000);
  vi.setSystemTime(160_000);
  open(next, "next", 250);
  close();
  const stopping = downloader.stop();
  await vi.advanceTimersByTimeAsync(2_000);
  await stopping;
  expect(events).toEqual(["created", "completed", "created", "completed"]);
  expect(errors).toEqual([]);
  const files = completed.mock.calls.map(([file]) => file);
  expect(files.map((file) => file.stats.danmaStats.danmaTimeline.data)).toEqual([[0, 1], [1]]);
  const [a, b] = await Promise.all(
    files.map((file) => fs.readFile(file.filename.replace(/\.(ts|flv)$/, ".xml"), "utf8")),
  );
  expect(a).toMatch(/<d p="10,[^>]*>first<\/d>/);
  expect(b).toMatch(/<d p="0\.25,[^>]*>next<\/d>/);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["bililive", "mesio"] as const)(
  "%s 录制文件重名：带单引号的无编号源文件不能移走同名前缀的旧文件",
  async (type) => {
    const old = path.join(dir, "节目.flv");
    const raw = `${old}'续集.flv`;
    await fs.writeFile(old, "x");
    await fs.writeFile(raw, "a");
    const { downloader, stderr, close, events } = fixture(type);
    stderr(type === "bililive" ? `创建录制文件 '${raw}'` : `Opening segment path=${raw} size=1`);
    close();
    const stopping = downloader.stop();
    await vi.advanceTimersByTimeAsync(2_000);
    await stopping;
    expect(events).toEqual(["created", "completed"]);
    expect(await fs.readFile(path.join(dir, "out.flv"), "utf8")).toBe("a");
    expect(await fs.readFile(old, "utf8")).toBe("x");
  },
);

it.each([
  ["ffmpeg", "ts", "000", "1000"],
  ["mesio", "flv", "1", "42"],
] as const)("%s 录制文件重名：命令展开后避让两轮遗留的编号文件", async (type, ext, first, later) => {
  const old = path.join(dir, `out-PART${first}.${ext}`);
  const previous = path.join(dir, `out_1-PART${later}.${ext}`);
  await fs.writeFile(old, "a");
  await fs.writeFile(previous, "b");
  const { downloader, output, close, stderr, events, errors } = fixture(type, undefined, true, 5);
  const pattern = downloader.videoFilePath;
  const raw = pattern.replace(type === "ffmpeg" ? "%03d" : "%i", first);
  try {
    if (type === "ffmpeg") {
      expect(output).toHaveBeenCalledWith(pattern);
    } else {
      expect(downloader.getArguments()).toEqual(
        expect.arrayContaining([`--output-dir=${dir}`, `--name=${path.parse(pattern).name}`]),
      );
    }
    await fs.writeFile(raw, "c", { flag: "wx" });
    stderr(type === "ffmpeg" ? `Opening '${raw}' for writing` : `Opening segment path=${raw}`);
  } finally {
    close();
    const stopping = downloader.stop();
    await vi.advanceTimersByTimeAsync(2_000);
    await stopping;
  }
  expect(raw).toBe(path.join(dir, `out_2-PART${first}.${ext}`));
  expect(await fs.readFile(old, "utf8")).toBe("a");
  expect(await fs.readFile(previous, "utf8")).toBe("b");
  expect(await fs.readFile(path.join(dir, `out.${ext}`), "utf8")).toBe("c");
  expect(events).toEqual(["created", "completed"]);
  expect(errors).toEqual([]);
});

it.each(engines)("%s 多房间并行隔离：首个文件落盘前命令就应使用不同目标", async (type) => {
  const first = fixture(type);
  const second = fixture(type);
  const targets = [first, second].map(({ downloader, output }) => {
    if (type === "ffmpeg") return path.basename(output.mock.calls[0][0]);
    const args = downloader.getArguments();
    if (type === "mesio") return args.find((arg) => arg.startsWith("--name="));
    return path.basename(args.at(-1)!);
  });
  expect(await fs.readdir(dir)).toEqual([]);
  const stopping = first.downloader.stop();
  await vi.advanceTimersByTimeAsync(2_000);
  await stopping;
  expect(second.stdin.write).not.toHaveBeenCalled();
  const last = second.downloader.stop();
  await vi.advanceTimersByTimeAsync(2_000);
  await last;
  expect(vi.getTimerCount()).toBe(0);
  const expected = {
    ffmpeg: ["out.m4s", "out_1.m4s"],
    bililive: ["out.flv", "out_1.flv"],
    mesio: ["--name=out-PART%i", "--name=out_1-PART%i"],
  };
  expect(targets).toEqual(expected[type]);
});

it.each(["ffmpeg", "bililive"] as const)(
  "%s 离线后恢复录制时固定路径回调也不能把旧文件传给新命令",
  async (type) => {
    const old = fixture(type);
    const first = old.downloader.videoFilePath;
    if (type === "ffmpeg") await fs.writeFile(first, "a", { flag: "wx" });
    await old.startFile(true);
    old.command.emit("error", new Error("offline"));
    old.close();
    await old.downloader.stop();
    expect(old.events).toEqual(["created", "completed"]);
    expect(await fs.readFile(first, "utf8")).toBe("a");

    await vi.advanceTimersByTimeAsync(60_000);
    const resumed = fixture(type);
    const target = path.join(dir, type === "ffmpeg" ? "out_1.m4s" : "out_1.flv");
    const completed = vi.fn();
    resumed.downloader.on("videoFileCompleted", completed);
    if (type === "ffmpeg") {
      expect(resumed.output).toHaveBeenCalledExactlyOnceWith(target);
    } else {
      expect(resumed.downloader.getArguments().at(-1)).toBe(target);
    }
    await fs.writeFile(target, "b", { flag: "wx" });
    resumed.stderr(type === "ffmpeg" ? "frame=1 fps=1" : `创建录制文件 '${target}'`);
    await resumed.downloader.stop();
    expect(resumed.events).toEqual(["created", "completed"]);
    const [{ filename }] = completed.mock.calls[0];
    expect(await fs.readFile(filename, "utf8")).toBe("b");
    expect(await fs.readFile(first, "utf8")).toBe("a");
    expect(await fs.readFile(path.join(dir, "out.xml"), "utf8")).toContain("last message");
    expect(vi.getTimerCount()).toBe(0);
  },
);

describe("重复完成和错误事件", () => {
  it.each(["bililive", "mesio"] as const)("%s 两路重复通知和退出错误只完成一个文件", async (type) => {
    const { downloader, child, onEnd, events, errors, startFile } = fixture(type);
    await startFile(true);
    const raw = path.join(dir, "raw.flv");
    const line = type === "mesio" ? `Opening segment path=${raw}` : `创建录制文件 '${raw}'`;
    child.stdout.emit("data", line);
    const failure = new Error("disconnected");
    child.emit("error", failure);
    child.emit("close", 1);
    const stopping = downloader.stop();
    await vi.advanceTimersByTimeAsync(2000);
    await stopping;
    expect(onEnd.mock.calls).toEqual([[failure]]);
    expect(events).toEqual(["created", "completed"]);
    expect(errors).toEqual([]);
    expect((await fs.readdir(dir)).sort()).toEqual(["out.flv", "out.xml"]);
    expect(await fs.readFile(path.join(dir, "out.flv"), "utf8")).toBe("a");
    expect(await fs.readFile(path.join(dir, "out.xml"), "utf8")).toContain("last message");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("切段同步失败仍交给调用方，后续停止指令仍可发送", async () => {
    const { downloader, stdin, errors } = fixture("bililive");
    stdin.write.mockImplementationOnce(() => {
      throw new Error("cut failed");
    });
    expect(() => downloader.cut()).toThrow("cut failed");
    await downloader.stop();
    stdin.emit("close");
    expect(stdin.write.mock.calls).toEqual([["s\n"], ["q\n"]]);
    expect(stdin.listenerCount("error")).toBe(0);
    expect(errors).toEqual([]);
  });

  it("切段管道报错不能掩盖停止写入时独立的同步异常", async () => {
    const { downloader, stdin, errors, events, startFile } = fixture("bililive");
    await startFile();
    downloader.cut();
    stdin.emit("error", new Error("cut failed"));
    stdin.write.mockImplementationOnce(() => {
      throw new Error("stop failed");
    });
    await downloader.stop();
    stdin.emit("close");
    expect(errors).toEqual(["Error: cut failed", "Error: stop failed"]);
    expect(events).toEqual(["created", "completed"]);
  });

  it("直接调用 writeStop 时保留同步抛错，同一错误不再异步重复报告", () => {
    const failure = new Error("EPIPE");
    const pipe = new Writable({
      write() {
        throw failure;
      },
    });
    const report = vi.fn();
    try {
      expect(() => writeStop(pipe, "q", report)).toThrow(failure);
      expect(() => pipe.emit("error", failure)).not.toThrow();
      expect(report).not.toHaveBeenCalled();
    } finally {
      pipe.destroy();
    }
  });

  it("直接调用 writeStop 时合并连续重复错误，直到关闭才解除监听", async () => {
    const pipe = new Writable({ write: (_chunk, _encoding, done) => done() });
    const report = vi.fn();
    const failure = new Error("EPIPE");
    writeStop(pipe, "q", report);
    pipe.emit("error", failure);
    pipe.emit("error", failure);
    const other = new Error("closed early");
    pipe.emit("error", other);
    const closed = new Promise<void>((resolve) => pipe.once("close", resolve));
    pipe.destroy();
    await closed;
    expect(report.mock.calls).toEqual([[failure], [other]]);
    expect(pipe.listenerCount("error")).toBe(0);
  });

  it("停止写入同步失败后又收到同一管道错误，不重复记录或覆盖收尾错误", async () => {
    const { downloader, stdin, onEnd, errors, events, startFile } = fixture("ffmpeg");
    await startFile();
    const failure = new Error("EPIPE");
    stdin.write.mockImplementation(() => {
      throw failure;
    });
    downloader.on("videoFileCompleted", () => {
      throw new Error("listener failed");
    });
    const first = downloader.stop();
    stdin.emit("error", failure);
    stdin.emit("close");
    await Promise.all([first, downloader.stop()]);
    expect(errors).toEqual(["Error: EPIPE", "Error: listener failed"]);
    expect(onEnd).not.toHaveBeenCalled();
    expect(events).toEqual(["created", "completed"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["bililive", "mesio"] as const)("%s 切段和停止共用监听，关闭保留外部监听", async (type) => {
    const { downloader, stdin, errors, events, startFile } = fixture(type);
    await startFile();
    const external = vi.fn();
    stdin.on("error", external);
    for (let i = 0; i < 4; i++) downloader.cut();
    const beforeStop = stdin.listenerCount("error");
    const stopping = downloader.stop();
    const afterStop = stdin.listenerCount("error");
    const failure = new Error("EPIPE");
    stdin.emit("error", failure);
    stdin.emit("error", failure);
    stdin.emit("close");
    await vi.advanceTimersByTimeAsync(2000);
    await stopping;
    expect([beforeStop, afterStop]).toEqual([2, 2]);
    expect(stdin.listeners("error")).toEqual([external]);
    expect(stdin.listenerCount("close")).toBe(0);
    expect(external).toHaveBeenCalledTimes(2);
    expect(stdin.write).toHaveBeenCalledTimes(5);
    expect(errors).toEqual(["Error: EPIPE"]);
    expect(events).toEqual(["created", "completed"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(engines)("%s 停止写入后管道连续报错，直到关闭都只上报一次", async (type) => {
    const { downloader, stdin, onEnd, errors, events, startFile, close } = fixture(type);
    await startFile(true);
    const stopping = downloader.stop();
    const again = downloader.stop();
    stdin.emit("error", new Error("EPIPE"));
    close();
    await vi.advanceTimersByTimeAsync(2000);
    await Promise.all([stopping, again]);
    expect(() => stdin.emit("error", new Error("EPIPE"))).not.toThrow();
    stdin.emit("close");
    expect(stdin.listenerCount("error")).toBe(0);
    expect(errors).toEqual(["Error: EPIPE"]);
    expect(events).toEqual(["created", "completed"]);
    expect(onEnd).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["bililive", "mesio"] as const)("%s 切段写入异步断管也能正常收尾", async (type) => {
    const { downloader, stdin, command, close, onEnd, errors, events, startFile } = fixture(type);
    await startFile();
    downloader.cut();
    expect(() => stdin.emit("error", new Error("EPIPE"))).not.toThrow();
    const failure = new Error("disconnected");
    command.emit("error", failure);
    close();
    const stopping = downloader.stop();
    await vi.advanceTimersByTimeAsync(2000);
    await stopping;
    stdin.emit("close");
    expect(stdin.listenerCount("error")).toBe(0);
    expect(stdin.write.mock.calls).toEqual([["s\n"]]);
    expect(errors).toEqual(["Error: EPIPE"]);
    expect(onEnd.mock.calls).toEqual([[failure]]);
    expect(events).toEqual(["created", "completed"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("Node Writable 切段异步断管关闭后，手停不再写入且仅完成一次", async () => {
    const { downloader, command, onEnd, errors, events, startFile } = fixture("bililive");
    const writes: string[] = [];
    const pipe = new Writable({
      write(chunk, _encoding, done) {
        writes.push(chunk.toString());
        queueMicrotask(() => done(new Error("EPIPE")));
      },
    });
    Object.assign(command, { stdin: pipe });
    const closed = new Promise<void>((resolve) => pipe.once("close", resolve));
    await startFile(true);
    downloader.cut();
    expect(errors).toEqual([]);
    await closed;
    expect(pipe.listenerCount("error")).toBe(0);
    await Promise.all([downloader.stop(), downloader.stop()]);
    expect(writes).toEqual(["s\n"]);
    expect(errors).toEqual(["Error: EPIPE"]);
    expect(onEnd).not.toHaveBeenCalled();
    expect(events).toEqual(["created", "completed"]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe.each(engines)("%s 断流与主动停录", (type) => {
  it("停止指令同步失败也要完成最后一个文件并关闭 XML", async () => {
    const { downloader, stdin, events, errors, startFile } = fixture(type);
    await startFile(true);
    stdin.write.mockImplementation(() => {
      throw new Error("broken pipe");
    });
    const stopping = downloader.stop().then(() => events.push("stopped"));
    await vi.advanceTimersByTimeAsync(2000);
    await stopping;
    stdin.emit("close");
    expect(stdin.listenerCount("error")).toBe(0);
    expect(errors).toEqual(["Error: broken pipe"]);
    expect(events).toEqual(["created", "completed", "stopped"]);
    expect(vi.getTimerCount()).toBe(0);
    const xml = await fs.readFile(path.join(dir, "out.xml"), "utf8");
    expect(xml).toContain("last message");
    expect(xml.match(/<\/i>/g)).toHaveLength(1);
    if (type !== "ffmpeg") expect(await fs.readFile(path.join(dir, "out.flv"), "utf8")).toBe("a");
  });

  it("停止写入后异步断管应记录错误，不抛出未处理的 error", async () => {
    const { downloader, stdin, errors } = fixture(type);
    const stopping = downloader.stop();
    await vi.advanceTimersByTimeAsync(1);
    expect(stdin.write.mock.calls).toEqual([[type === "bililive" ? "q\n" : "q"]]);
    expect(() => stdin.emit("error", new Error("EPIPE"))).not.toThrow();
    await vi.advanceTimersByTimeAsync(1999);
    await stopping;
    expect(errors).toEqual(["Error: EPIPE"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("手停先到，停止指令触发的同步退出和迟到断流都不应回调 onEnd", async () => {
    const { downloader, stdin, command, close, onEnd } = fixture(type);
    stdin.write.mockImplementation(close);
    const first = downloader.stop();
    const second = downloader.stop();
    await vi.advanceTimersByTimeAsync(2000);
    await Promise.all([first, second]);
    command.emit("error", new Error("late disconnect"));
    close();
    stdin.emit("close");
    expect(stdin.listenerCount("error")).toBe(0);
    expect(onEnd).not.toHaveBeenCalled();
    expect(stdin.write).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("断流先到，退出回调只转发第一次错误，和手停共同等待收尾", async () => {
    const { downloader, stdin, command, close, onEnd, events, startFile } = fixture(type);
    await startFile();
    let interrupted: Promise<void> | undefined;
    onEnd.mockImplementation(() => {
      interrupted = downloader.stop();
    });
    const error = new Error("disconnected");
    const details = type === "ffmpeg" ? ["mock output", "mock detail"] : [];
    command.emit("error", error, ...details);
    const manual = downloader.stop();
    close();
    await vi.advanceTimersByTimeAsync(2000);
    await Promise.all([interrupted, manual]);
    expect(onEnd.mock.calls).toEqual([[error, ...details]]);
    expect(interrupted).toBe(manual);
    expect(stdin.write).not.toHaveBeenCalled();
    expect(events).toEqual(["created", "completed"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("正常退出仍通知 finished，迟到的错误和超时不重复通知", async () => {
    const { downloader, command, close, onEnd } = fixture(type);
    close();
    command.emit("error", new Error("late error"));
    await vi.advanceTimersByTimeAsync(31_000);
    const stopping = downloader.stop();
    await vi.advanceTimersByTimeAsync(2000);
    await stopping;
    expect(onEnd.mock.calls).toEqual([["finished"]]);
    expect(command.kill).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

it("FFmpeg 无效流通知一次，随后 SIGINT 失败仍然完成文件", async () => {
  const { downloader, command, onEnd, events, errors, startFile, stderr } = fixture("ffmpeg", "ts");
  await startFile();
  stderr("New subtitle stream with index 1");
  stderr("New subtitle stream with index 2");
  command.kill.mockImplementation(() => {
    throw new Error("already gone");
  });
  await downloader.stop();
  command.emit("error", new Error("late error"));
  expect(command.kill.mock.calls).toEqual([["SIGINT"]]);
  expect(events).toEqual(["created", "completed"]);
  expect(errors).toEqual(["Error: already gone"]);
  expect(onEnd.mock.calls).toEqual([["receive repart stream"]]);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["退出", "抛错"])("Bililive 超时中断同步%s也只报告一次超时", async (outcome) => {
  const { downloader, command, stdin, close, onEnd, errors, events, startFile } = fixture("bililive");
  await startFile();
  command.kill.mockImplementation(() => {
    if (outcome === "抛错") throw new Error("already gone");
    close();
  });
  await vi.advanceTimersByTimeAsync(19_999);
  expect(onEnd).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await downloader.stop();
  close();
  expect(command.kill.mock.calls).toEqual([["SIGINT"]]);
  expect(onEnd.mock.calls).toEqual([["bililive timeout"]]);
  expect(stdin.write.mock.calls).toEqual(outcome === "抛错" ? [["q\n"]] : []);
  expect(errors).toContain("bililive timeout, killing process");
  if (outcome === "抛错") expect(errors).toContain("Error: already gone");
  expect(events).toEqual(["created", "completed"]);
  expect(vi.getTimerCount()).toBe(0);
});

it("FFmpeg 超时仍需发一次停止指令，后到的错误保留首个原因", async () => {
  const { downloader, command, stdin, onEnd } = fixture("ffmpeg");
  await vi.advanceTimersByTimeAsync(29_999);
  expect(onEnd).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await downloader.stop();
  command.emit("error", new Error("late failure"));
  expect(onEnd.mock.calls).toEqual([["ffmpeg timeout"]]);
  expect(stdin.write.mock.calls).toEqual([["q"]]);
  expect(vi.getTimerCount()).toBe(0);
});

it("Mesio 停止期间收到最后一段，第二次停止不重置两秒等待", async () => {
  const { downloader, stdin, close, onEnd, startFile, events } = fixture("mesio");
  const first = downloader.stop();
  await vi.advanceTimersByTimeAsync(1999);
  await startFile();
  const second = downloader.stop();
  close();
  expect(second).toBe(first);
  expect(events).toEqual(["created"]);
  await vi.advanceTimersByTimeAsync(1);
  await Promise.all([first, second]);
  expect(events).toEqual(["created", "completed"]);
  expect(stdin.write.mock.calls).toEqual([["q"]]);
  expect(onEnd).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("Node Writable 异步断管后释放监听器，已关闭的管道不再写入", async () => {
  const failure = new Error("EPIPE");
  const pipe = new Writable({
    write(_chunk, _encoding, done) {
      queueMicrotask(() => done(failure));
    },
  });
  const write = vi.spyOn(pipe, "write");
  const report = vi.fn();
  const closed = new Promise<void>((resolve) => pipe.once("close", resolve));
  writeStop(pipe, "q", report);
  expect(report).not.toHaveBeenCalled();
  await closed;
  writeStop(pipe, "q", report);
  expect(report.mock.calls).toEqual([[failure]]);
  expect(write).toHaveBeenCalledTimes(1);
  expect(pipe.listenerCount("error")).toBe(0);
});
