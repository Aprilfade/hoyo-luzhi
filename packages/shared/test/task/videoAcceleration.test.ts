import { EventEmitter } from "node:events";
import path from "node:path";
import { PassThrough } from "node:stream";
import { inspect } from "node:util";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { mergeAssMp4 } from "../../src/task/video.js";
import log from "../../src/utils/log.js";

const { stat, pathExists, addTask, unlink, serial, deleteFile, trashItem } = vi.hoisted(() => ({
  serial: vi.fn(),
  unlink: vi.fn(async (_file: string) => {}),
  deleteFile: vi.fn(async (_file: string) => {}),
  trashItem: vi.fn(async (_file: string) => {}),
  stat: vi.fn<(file: string, options: { bigint: true }) => Promise<{ dev: bigint; ino: bigint }>>(),
  pathExists: vi.fn<(file: string) => Promise<boolean>>(),
  addTask: vi.fn(),
}));

const { probe, videoProbe, audioProbe, invocation, command, parallel, warn } = vi.hoisted(() => ({
  probe: vi.fn<(flag: string) => string | Error>(),
  videoProbe: vi.fn<(entries: string) => string>(),
  audioProbe: vi.fn<() => { stdout: string; code: number }>(),
  invocation: vi.fn(),
  command: {
    input: vi.fn().mockReturnThis(),
    output: vi.fn().mockReturnThis(),
    inputOptions: vi.fn(),
    outputOptions: vi.fn(),
    complexFilter: vi.fn(),
  },
  parallel: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("node:child_process", () => ({
  execFile(
    file: string,
    args: string[],
    options: object,
    callback: (error: Error | null, stdout: string) => void,
  ) {
    invocation(file, args, options);
    const result = probe(args.at(-1)!);
    if (result instanceof Error) callback(result, "");
    else callback(null, result);
  },
  // Only ffprobe is simulated here. No encoder or application queue runs.
  spawn(_file: string, args: string[]) {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    const result = args.includes("v:0")
      ? { code: 0, stdout: videoProbe(args[args.indexOf("-show_entries") + 1]) }
      : audioProbe();
    queueMicrotask(() => {
      child.stdout.end(result.stdout);
      child.emit("close", result.code);
    });
    return child;
  },
}));
vi.mock("node:os", () => ({ default: { availableParallelism: () => 4 } }));
vi.mock("node:fs/promises", () => ({ stat }));
vi.mock("../../src/utils/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/utils/index.js")>()),
  deleteFile,
  trashItem,
}));
vi.mock("fs-extra", () => ({
  default: {
    pathExists,
    unlink,
    ensureDirSync: vi.fn(),
    readFile: async () =>
      "[Events]\nDialogue: 0,0:00:00.00,0:00:20.00,Default,,0,0,0,," + "a".repeat(160),
  },
}));
vi.mock("@renmu/fluent-ffmpeg", () => ({
  default: Object.assign(() => command, { setFfmpegPath: vi.fn(), setFfprobePath: vi.fn() }),
}));
vi.mock("../../src/task/task.js", () => ({
  taskQueue: { addTask },
  FFmpegTask: class {
    constructor(_command: unknown, _options: unknown, callbacks: unknown) {
      serial(callbacks);
    }
  },
}));
vi.mock("../../src/task/parallelTask.js", () => ({
  ParallelFFmpegTask: class {
    constructor(options: unknown, callbacks: unknown) {
      parallel(options, callbacks);
    }
  },
}));
vi.mock("../../src/config.js", () => ({
  appConfig: {
    getAll: () => ({ customExecPath: true, ffmpegPath: "mock-ffmpeg", ffprobePath: "mock-ffprobe" }),
    get: () => "mock-cache",
  },
}));
vi.mock("../../src/utils/log.js", () => ({
  default: { info: vi.fn(), debug: vi.fn(), warn, error: vi.fn() },
}));
vi.mock("../../src/enum.js", () => ({
  videoEncoders: [{ value: "h264_nvenc", presets: [{ value: "p1" }] }],
}));
vi.mock("../../src/index.js", () => ({}));
vi.mock("../../src/db/index.js", () => ({}));
vi.mock("../../src/task/danmu.js", () => ({}));
vi.mock("../../src/task/videoMetadata.js", () => ({}));
vi.mock("../../src/utils/webhook.js", () => ({}));
vi.mock("../../src/utils/crypto.js", () => ({}));
vi.mock("../../src/utils/externalEvent.js", () => ({}));
vi.mock("../../src/utils/fileStream.js", () => ({}));
vi.mock("trash", () => ({ default: vi.fn() }));
vi.mock("axios", () => ({ isAxiosError: vi.fn() }));

const files = {
  videoFilePath: "sample.mp4",
  outputPath: "output.mp4",
  assFilePath: undefined,
  hotProgressFilePath: undefined,
};
const options = { removeOrigin: false };
const request = {
  encoder: "h264_nvenc",
  decode: true,
  audioCodec: "copy",
  preset: "p1",
  bitrateControl: "VBR",
  bitrate: 1200,
} as const;
const encoders = (...names: string[]) =>
  "Encoders:\r\n V..... = Video\r\n A..... = Audio\r\n ------\r\n" +
  names.map((name) => ` V....D ${name}   video\r\n`).join("");
const outputs = () => command.outputOptions.mock.calls.map(([value]) => value);

function videoMetadata(origin: string | undefined, start: number) {
  return JSON.stringify({
    format: { duration: "20", start_time: origin },
    streams: [{ codec_type: "video", start_time: String(start) }],
    frames: [0, 5, 10, 15].map((time) => ({
      best_effort_timestamp_time: (start + time).toFixed(6),
    })),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  pathExists.mockReset().mockResolvedValue(true);
  stat.mockReset().mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" }));
  probe.mockReset().mockReturnValue(encoders("libx264"));
  videoProbe.mockReset().mockReturnValue(videoMetadata("0", 0));
  audioProbe.mockReset().mockReturnValue({
    stdout: JSON.stringify({ streams: [{ codec_type: "audio", start_time: "0" }] }),
    code: 0,
  });
});

describe("burn log privacy", () => {
  const input = { ...files, videoFilePath: "demo9 片段.mp4", assFilePath: "demo9 字幕.ass" };
  beforeEach(() => {
    const ids = new Map<string, bigint>();
    stat.mockImplementation(async (file) => {
      if (!ids.has(file)) ids.set(file, BigInt(ids.size + 1));
      return { dev: 1n, ino: ids.get(file)!, size: 100n, mtimeNs: 1n, ctimeNs: 1n, isFile: () => true };
    });
  });

  function checkLogs() {
    const calls = [log.info, log.debug, log.warn, log.error].flatMap((fn) => vi.mocked(fn).mock.calls);
    const text = inspect(calls, { depth: null, maxArrayLength: null, maxStringLength: null });
    expect(text.includes("demo9")).toBe(false);
  }

  it("reports missing input without recording its name", async () => {
    pathExists.mockResolvedValueOnce(false);
    await expect(mergeAssMp4(input, options)).rejects.toThrow("输入文件不存在");
    expect(log.error).toHaveBeenCalledOnce();
    expect(addTask).not.toHaveBeenCalled();
    checkLogs();
  });

  it("keeps the serial fallback warning free of file system details", async () => {
    pathExists.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error("demo9-read"));
    await mergeAssMp4(input, options);
    expect(warn).toHaveBeenCalledOnce();
    expect(parallel).not.toHaveBeenCalled();
    expect(addTask).toHaveBeenCalledOnce();
    checkLogs();
  });

  it("honors subtitle removal without logging the file name in the shared callback", async () => {
    const subtitlePath = "demo9-captions.srt";
    await mergeAssMp4({ ...input, subtitlePath }, { ...options, removeSubtitle: true });
    expect(serial).toHaveBeenCalledOnce();
    await serial.mock.calls[0][0].onEnd();
    expect(unlink).toHaveBeenCalledExactlyOnceWith(subtitlePath);
    checkLogs();
  });

  it.each(["onEnd", "onError"])("cleans the overlay without logging file names in %s", async (event) => {
    const overlay = "demo9-overlay.mp4";
    await mergeAssMp4({ ...input, hotProgressFilePath: overlay }, options);
    expect(parallel).toHaveBeenCalledOnce();
    await parallel.mock.calls[0][1][event]();
    expect(unlink).toHaveBeenCalledExactlyOnceWith(overlay);
    checkLogs();
  });
});

describe("burn cleanup safety", () => {
  const input = {
    ...files,
    videoFilePath: "demo10 原片.mp4",
    assFilePath: "demo10 弹幕.ass",
    hotProgressFilePath: "demo10 进度.mp4",
  };
  const xml = "demo10 源.xml";
  const caption = "demo10 字幕.srt";
  const conflict = "清理文件与其他输入指向同一文件";
  const original = { dev: 1n, ino: 9007199254740993n };
  const overlay = { dev: 1n, ino: original.ino - 1n };
  let ids: Map<string, typeof original & { size?: bigint; mtimeNs?: bigint }>;

  beforeEach(() => {
    ids = new Map([
      [input.videoFilePath, original],
      [input.hotProgressFilePath, overlay],
      [input.outputPath, { dev: 1n, ino: 3n }],
      [input.assFilePath, { dev: 1n, ino: 4n }],
      [xml, { dev: 1n, ino: 5n }],
      [caption, { dev: 1n, ino: 6n }],
    ]);
    stat.mockImplementation(async (file) => {
      const id = ids.get(file);
      if (!id) throw Object.assign(new Error("demo10-missing"), { code: "ENOENT" });
      return { size: 100n, mtimeNs: 1n, ctimeNs: 1n, ...id, isFile: () => true };
    });
  });

  function expectKept() {
    expect(unlink).not.toHaveBeenCalled();
    expect(deleteFile).not.toHaveBeenCalled();
    expect(trashItem).not.toHaveBeenCalled();
  }

  it.each([
    ["overlay", { hotProgressFilePath: input.videoFilePath }],
    ["relative", { hotProgressFilePath: "./other/../demo10 原片.mp4" }],
    ["absolute", { hotProgressFilePath: path.resolve(input.videoFilePath) }],
    ["protocol", { hotProgressFilePath: "file:demo10 原片.mp4" }],
    ["direct ASS", { hotProgressFilePath: input.assFilePath }],
    ["XML", { hotProgressFilePath: xml, sourceXmlPath: xml }],
    ["temporary ASS", { assFilePath: input.videoFilePath, sourceXmlPath: xml }],
    ["temporary ASS and XML", { assFilePath: xml, sourceXmlPath: xml }],
    ["subtitle", { subtitlePath: input.videoFilePath }],
    ["retained subtitle", { subtitlePath: input.hotProgressFilePath }],
  ] as const)("rejects %s aliases before probing or queueing", async (kind, changes) => {
    ids.delete(input.outputPath);
    await expect(
      mergeAssMp4(
        { ...input, ...changes },
        { ...options, removeSubtitle: kind === "subtitle" },
        request,
      ),
    ).rejects.toThrow(conflict);
    expect(invocation).not.toHaveBeenCalled();
    expect(videoProbe).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
    expectKept();
  });

  it.skipIf(process.platform !== "win32")("rejects Windows separator and case aliases", async () => {
    ids.delete(input.outputPath);
    await expect(
      mergeAssMp4({ ...input, hotProgressFilePath: ".\\DEMO10 原片.MP4" }, options),
    ).rejects.toThrow(conflict);
    expectKept();
  });

  it.each([false, true])("rejects linked overlays, removeOrigin=%s", async (removeOrigin) => {
    ids.set(input.hotProgressFilePath, { ...original });
    await expect(mergeAssMp4(input, { removeOrigin })).rejects.toThrow(conflict);
    expect(addTask).not.toHaveBeenCalled();
    expectKept();
  });

  it.each([false, true])("keeps queued paths, serial=%s", async (disableParallelBurn) => {
    const args = { ...input };
    const queued = mergeAssMp4(args, { ...options, disableParallelBurn });
    args.hotProgressFilePath = input.videoFilePath;
    await queued;
    const callbacks = disableParallelBurn ? serial.mock.calls[0][0] : parallel.mock.calls[0][1];
    args.hotProgressFilePath = input.outputPath;
    await callbacks.onError("cancel");
    expect(unlink).toHaveBeenCalledExactlyOnceWith(input.hotProgressFilePath);
    expect(trashItem).not.toHaveBeenCalled();
  });

  it("does not reclaim sources when serial completion is cancelled", async () => {
    await mergeAssMp4(input, { removeOrigin: true, disableParallelBurn: true });
    const callbacks = serial.mock.calls[0][0];
    callbacks.onCancel();
    await callbacks.onEnd();
    expectKept();
  });

  it.each(["onEnd", "onError"])("preserves a replaced overlay on %s", async (event) => {
    await mergeAssMp4(input, { removeOrigin: true });
    ids.set(input.hotProgressFilePath, { dev: 2n, ino: overlay.ino });
    await parallel.mock.calls[0][1][event]();
    expectKept();
    expect(warn).toHaveBeenCalledOnce();
    expect(inspect(warn.mock.calls)).not.toContain("demo10");
  });

  it("preserves the original when the result now points to it", async () => {
    await mergeAssMp4(input, { removeOrigin: true });
    ids.set(input.outputPath, original);
    await parallel.mock.calls[0][1].onEnd();
    expectKept();
    expect(warn).toHaveBeenCalledOnce();
  });

  it("retains the queued XML and subtitle choices if the caller reuses the object", async () => {
    const args = { ...input, sourceXmlPath: xml, subtitlePath: caption };
    await mergeAssMp4(args, { removeOrigin: true, removeSubtitle: true });
    args.sourceXmlPath = input.outputPath;
    args.subtitlePath = input.videoFilePath;
    await serial.mock.calls[0][0].onEnd();
    expect(deleteFile).toHaveBeenCalledExactlyOnceWith(input.assFilePath);
    expect(trashItem.mock.calls).toEqual([[input.videoFilePath], [xml]]);
    expect(unlink.mock.calls).toEqual([[input.hotProgressFilePath], [caption]]);
  });

  it.each(["onEnd", "onError"])("keeps inputs missing at queue time on %s", async (event) => {
    ids.delete(input.outputPath);
    ids.delete(input.hotProgressFilePath);
    await mergeAssMp4(input, options);
    ids.set(input.hotProgressFilePath, overlay);
    ids.set(input.outputPath, { dev: 1n, ino: 3n });
    await parallel.mock.calls[0][1][event]();
    expectKept();
    expect(warn).toHaveBeenCalledOnce();
    expect(inspect(warn.mock.calls)).not.toContain("demo10");
  });

  it("does not recycle sources when success has no result file", async () => {
    await mergeAssMp4(input, { removeOrigin: true });
    ids.delete(input.outputPath);
    await parallel.mock.calls[0][1].onEnd();
    expectKept();
    expect(warn).toHaveBeenCalledOnce();
    expect(inspect(warn.mock.calls)).not.toContain("demo10");
  });

  it("cleans only the overlay after failure with no output", async () => {
    ids.delete(input.outputPath);
    await mergeAssMp4({ ...input, sourceXmlPath: xml }, { removeOrigin: true });
    await parallel.mock.calls[0][1].onError("cancel");
    expect(unlink).toHaveBeenCalledExactlyOnceWith(input.hotProgressFilePath);
    expect(deleteFile).not.toHaveBeenCalled();
    expect(trashItem).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(["onEnd", "onError"])("keeps an overlay rewritten in place on %s", async (event) => {
    await mergeAssMp4(input, { removeOrigin: true });
    ids.set(input.hotProgressFilePath, { ...overlay, mtimeNs: 2n });
    await parallel.mock.calls[0][1][event]();
    expectKept();
    expect(warn).toHaveBeenCalledOnce();
    expect(inspect(warn.mock.calls)).not.toContain("demo10");
  });

  it("cleans only an unchanged overlay when a failed process left an empty file", async () => {
    await mergeAssMp4(input, { removeOrigin: true });
    ids.set(input.outputPath, { ...ids.get(input.outputPath)!, size: 0n });
    await parallel.mock.calls[0][1].onError("cancel");
    expect(unlink).toHaveBeenCalledExactlyOnceWith(input.hotProgressFilePath);
    expect(deleteFile).not.toHaveBeenCalled();
    expect(trashItem).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([input.assFilePath, xml, input.videoFilePath])(
    "skips the whole batch if an input changed in place (%#)",
    async (file) => {
      await mergeAssMp4({ ...input, sourceXmlPath: xml }, { removeOrigin: true });
      ids.set(file, { ...ids.get(file)!, mtimeNs: 2n });
      await parallel.mock.calls[0][1].onEnd();
      expectKept();
      expect(warn).toHaveBeenCalledOnce();
    },
  );

  it.each([input.videoFilePath, input.outputPath])(
    "stops after temporary ASS deletion if the next target or output changed in place (%#)",
    async (file) => {
      await mergeAssMp4({ ...input, sourceXmlPath: xml }, { removeOrigin: true });
      deleteFile.mockImplementationOnce(async () => {
        ids.set(file, { ...ids.get(file)!, size: 101n });
      });
      await parallel.mock.calls[0][1].onEnd();
      expect(deleteFile).toHaveBeenCalledExactlyOnceWith(input.assFilePath);
      expect(trashItem).not.toHaveBeenCalled();
      expect(unlink).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledOnce();
      expect(inspect(warn.mock.calls)).not.toContain("demo10");
    },
  );

  it("skips cleanup when a queued input is empty", async () => {
    ids.set(input.videoFilePath, { ...original, size: 0n });
    await mergeAssMp4(input, { removeOrigin: true });
    await parallel.mock.calls[0][1].onEnd();
    expectKept();
    expect(warn).toHaveBeenCalledOnce();
  });

  it("does not recycle a source replaced during temporary ASS deletion", async () => {
    await mergeAssMp4({ ...input, sourceXmlPath: xml }, { removeOrigin: true });
    deleteFile.mockImplementationOnce(async () => {
      ids.set(input.videoFilePath, { dev: 1n, ino: original.ino + 1n });
    });
    await parallel.mock.calls[0][1].onEnd();
    expect(deleteFile).toHaveBeenCalledExactlyOnceWith(input.assFilePath);
    expect(trashItem).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
  });

  it("preserves originals if the output disappears during temporary ASS deletion", async () => {
    await mergeAssMp4({ ...input, sourceXmlPath: xml }, { removeOrigin: true });
    deleteFile.mockImplementationOnce(async () => {
      ids.delete(input.outputPath);
    });
    await parallel.mock.calls[0][1].onEnd();
    expect(deleteFile).toHaveBeenCalledExactlyOnceWith(input.assFilePath);
    expect(trashItem).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
  });

  it("keeps two read-only aliases and uses no extra metadata queries without cleanup", async () => {
    ids.delete(input.outputPath);
    await mergeAssMp4({ ...files, assFilePath: caption, subtitlePath: caption }, options);
    await serial.mock.calls[0][0].onEnd();
    expect(stat).toHaveBeenCalledOnce();
    expectKept();
    expect(warn).not.toHaveBeenCalled();
  });

  it("retains the original ASS and video when only removing subtitles", async () => {
    await mergeAssMp4(
      { ...input, hotProgressFilePath: undefined, subtitlePath: caption },
      { ...options, removeSubtitle: true },
    );
    await serial.mock.calls[0][0].onEnd();
    expect(unlink).toHaveBeenCalledExactlyOnceWith(caption);
    expect(deleteFile).not.toHaveBeenCalled();
    expect(trashItem).not.toHaveBeenCalled();
  });

  it.each([false, true])("cleans direct ASS inputs only when removeOrigin=%s", async (removeOrigin) => {
    ids.set(input.hotProgressFilePath, { dev: original.dev + 1n, ino: original.ino });
    await mergeAssMp4(input, { removeOrigin });
    await parallel.mock.calls[0][1].onEnd();
    expect(trashItem.mock.calls).toEqual(
      removeOrigin ? [[input.videoFilePath], [input.assFilePath]] : [],
    );
    expect(unlink).toHaveBeenCalledExactlyOnceWith(input.hotProgressFilePath);
    expect(deleteFile).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(["stat", "unlink"])("contains a %s failure without including paths", async (stage) => {
    await mergeAssMp4(input, options);
    const error = Object.assign(new Error("demo10-private"), { code: "EACCES" });
    if (stage === "stat") stat.mockRejectedValueOnce(error);
    else unlink.mockRejectedValueOnce(error);
    await expect(parallel.mock.calls[0][1].onError("cancel")).resolves.toBeUndefined();
    expect(unlink).toHaveBeenCalledTimes(stage === "stat" ? 0 : 1);
    expect(warn).toHaveBeenCalledOnce();
    expect(inspect(warn.mock.calls)).not.toContain("demo10");
  });

  it.each(["zero ID", "directory", "protocol"])("skips ambiguous cleanup for %s", async (reason) => {
    ids.delete(input.outputPath);
    if (reason === "zero ID") ids.set(input.hotProgressFilePath, { dev: 1n, ino: 0n });
    if (reason === "directory") {
      stat.mockImplementation(async (file) => {
        const id = ids.get(file);
        if (!id) throw Object.assign(new Error("demo10"), { code: "ENOENT" });
        return { ...id, isFile: () => file !== input.hotProgressFilePath };
      });
    }
    const hotProgressFilePath = (reason === "protocol" ? "file:" : "") + input.hotProgressFilePath;
    await mergeAssMp4({ ...input, hotProgressFilePath }, options);
    await parallel.mock.calls[0][1].onError("failed");
    expectKept();
    expect(warn).toHaveBeenCalledOnce();
    expect(inspect(warn.mock.calls)).not.toContain("demo10");
  });

  it("does not add ASS deletion when the caller supplies an empty XML path", async () => {
    await mergeAssMp4({ ...input, sourceXmlPath: "" }, { removeOrigin: true });
    await parallel.mock.calls[0][1].onEnd();
    expect(trashItem).toHaveBeenCalledExactlyOnceWith(input.videoFilePath);
    expect(deleteFile).not.toHaveBeenCalled();
    expect(unlink).toHaveBeenCalledExactlyOnceWith(input.hotProgressFilePath);
  });

  it("stops if the output is replaced while recycling the video", async () => {
    await mergeAssMp4(input, { removeOrigin: true });
    trashItem.mockImplementationOnce(async () => {
      ids.set(input.outputPath, { dev: 1n, ino: 222n });
    });
    await parallel.mock.calls[0][1].onEnd();
    expect(trashItem).toHaveBeenCalledExactlyOnceWith(input.videoFilePath);
    expect(unlink).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe("burn output safety", () => {
  const input = { ...files, assFilePath: "sample.ass" };
  const sameFile = { dev: 2n, ino: 9007199254740993n };
  const conflict = "压制输出不能与输入文件指向同一文件，请选择其他输出文件";

  function expectNoTask() {
    expect(probe).not.toHaveBeenCalled();
    expect(videoProbe).not.toHaveBeenCalled();
    expect(audioProbe).not.toHaveBeenCalled();
    expect(command.output).not.toHaveBeenCalled();
    expect(parallel).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  }

  it.each([
    ["video-only concat", input.videoFilePath, false],
    ["relative alias", "./other/../sample.mp4", false],
    ["absolute alias", path.resolve(input.videoFilePath), false],
    ["file protocol", "file:sample.mp4", true],
    ["serial transcode", input.videoFilePath, true],
  ] as const)("rejects %s before probes or queueing", async (_, outputPath, serial) => {
    audioProbe.mockReturnValue({ stdout: JSON.stringify({ streams: [] }), code: 0 });
    await expect(
      mergeAssMp4(
        { ...input, outputPath },
        { removeOrigin: true, disableParallelBurn: serial },
        request,
      ),
    ).rejects.toThrow(conflict);
    expect(stat).not.toHaveBeenCalled();
    expectNoTask();
  });

  it.skipIf(process.platform !== "win32")("rejects Windows case and separator aliases", async () => {
    await expect(
      mergeAssMp4({ ...input, outputPath: ".\\SAMPLE.MP4" }, options),
    ).rejects.toThrow(conflict);
    expectNoTask();
  });

  it.each([
    "videoFilePath",
    "assFilePath",
    "sourceXmlPath",
    "hotProgressFilePath",
    "subtitlePath",
  ] as const)("rejects an existing output linked to %s even with overwrite enabled", async (key) => {
    const sources = {
      ...input,
      sourceXmlPath: "source.xml",
      hotProgressFilePath: "progress.mp4",
      subtitlePath: "subtitle.srt",
    };
    stat.mockImplementation(async (file) =>
      file === sources.outputPath || file === sources[key] ? sameFile : { dev: 2n, ino: 3n },
    );
    await expect(mergeAssMp4(sources, { ...options, override: true })).rejects.toThrow(conflict);
    expect(stat).toHaveBeenCalledWith(sources.outputPath, { bigint: true });
    expectNoTask();
  });

  it.each([
    ["different device", { dev: 3n, ino: sameFile.ino }],
    ["adjacent large file ID", { dev: sameFile.dev, ino: sameFile.ino - 1n }],
  ] as const)("permits an unrelated existing output with a %s", async (_, other) => {
    stat.mockImplementation(async (file) => (file === input.outputPath ? other : sameFile));
    await mergeAssMp4(input, { ...options, override: true });
    expect(parallel).toHaveBeenCalledOnce();
    expect(addTask).toHaveBeenCalledOnce();
  });

  it.each(["output", "input"])("fails closed without exposing the %s stat error", async (side) => {
    if (side === "input") stat.mockResolvedValueOnce(sameFile);
    stat.mockRejectedValueOnce(Object.assign(new Error("private-name.mp4"), { code: "EACCES" }));
    await expect(mergeAssMp4(input, options)).rejects.toThrow(
      /^无法确认压制输出与输入文件是否冲突，请检查文件和访问权限$/,
    );
    expectNoTask();
  });

  it("still rejects existing destinations when overwrite is disabled", async () => {
    await expect(mergeAssMp4(input, { ...options, override: false })).rejects.toThrow("文件已存在");
    expectNoTask();
  });

  it("rechecks the output identity after rendering, including for video-only concat", async () => {
    audioProbe.mockReturnValue({ stdout: JSON.stringify({ streams: [] }), code: 0 });
    await mergeAssMp4(input, options);
    expect(stat).toHaveBeenCalledTimes(1);
    const [plan, callbacks] = parallel.mock.calls[0];
    expect(plan.concatArgs).toContain("-y");
    expect(plan.concatArgs).not.toContain("-n");
    expect(plan.concatArgs).not.toContain(path.resolve(input.videoFilePath));
    stat.mockResolvedValue(sameFile);
    await expect(callbacks.beforeConcat()).rejects.toThrow(conflict);
    expect(addTask).toHaveBeenCalledOnce();
  });

  it("protects a destination created while rendering when overwrite is disabled", async () => {
    pathExists.mockImplementation(async (file) => file !== input.outputPath);
    await mergeAssMp4(input, { ...options, override: false });
    const [plan, callbacks] = parallel.mock.calls[0];
    pathExists.mockResolvedValue(true);
    await expect(callbacks.beforeConcat()).rejects.toThrow("文件已存在");
    expect(plan.concatArgs).toContain("-n");
    expect(plan.concatArgs).not.toContain("-y");
    const progress = plan.concatArgs.indexOf("-progress");
    expect(plan.concatArgs.slice(progress, progress + 2)).toEqual(["-progress", "pipe:1"]);
  });
});

describe("parallel concat integrity", () => {
  it.each([true, false])("checks read errors and frame totals with override=%s", async (override) => {
    pathExists.mockImplementation(async (file) => file !== files.outputPath);
    await mergeAssMp4({ ...files, assFilePath: "sample.ass" }, { ...options, override });
    const { workers, concatArgs } = parallel.mock.calls[0][0];
    expect(concatArgs).toContain(override ? "-y" : "-n");
    expect(concatArgs).toContain("-xerror");
    expect(concatArgs.indexOf("-xerror")).toBeLessThan(concatArgs.indexOf("-i"));
    expect(concatArgs.slice(-3, -1)).toEqual(["-c", "copy"]);
    function expectProgress(args: string[]) {
      const index = args.indexOf("-progress");
      expect(args.slice(index, index + 2)).toEqual(["-progress", "pipe:1"]);
    }
    expectProgress(concatArgs);
    for (const { args } of workers) expectProgress(args);
  });
});

describe("parallel burn audio mapping", () => {
  const input = { ...files, assFilePath: "sample.ass" };
  const audio = { codec_type: "audio", start_time: "0" };

  it.each([
    ["missing stream type", JSON.stringify({ streams: [{}] }), 0],
    ["video in audio-only response", JSON.stringify({ streams: [{ codec_type: "video" }] }), 0],
    ["mixed entries", JSON.stringify({ streams: [audio, {}] }), 0],
    ["null entry", JSON.stringify({ streams: [null] }), 0],
    ["explicit error", JSON.stringify({ streams: [], error: { code: 1 } }), 0],
    ["missing list", "{}", 0],
    ["invalid JSON", "{", 0],
    ["failed probe", JSON.stringify({ streams: [] }), 1],
  ] as const)("uses serial audio mapping on %s", async (_reason, stdout, code) => {
    audioProbe.mockReturnValueOnce({ stdout, code });
    await mergeAssMp4(input, options);
    expect(audioProbe).toHaveBeenCalledOnce();
    expect(parallel).not.toHaveBeenCalled();
    expect(outputs()).toContain("-map 0:a");
    expect(outputs()).toContain("-c:a copy");
  });

  it("keeps a confirmed empty audio list on the video-only concat path", async () => {
    audioProbe.mockReturnValueOnce({ stdout: JSON.stringify({ streams: [] }), code: 0 });
    await mergeAssMp4(input, options);
    const { concatArgs } = parallel.mock.calls[0][0];
    expect(concatArgs.slice(concatArgs.indexOf("-i"), -1)).toEqual([
      "-i", "concat-list.txt", "-map", "0:v:0", "-c", "copy",
    ]);
  });

  it("requires every probed audio track in order, even if start_time is absent", async () => {
    audioProbe.mockReturnValueOnce({
      stdout: JSON.stringify({ streams: [audio, { codec_type: "audio" }] }),
      code: 0,
    });
    await mergeAssMp4(input, options);
    const { concatArgs } = parallel.mock.calls[0][0];
    expect(concatArgs.slice(concatArgs.lastIndexOf("-i"), -1)).toEqual([
      "-i", expect.stringMatching(/sample\.mp4$/),
      "-map", "0:v:0", "-map", "1:a:0", "-map", "1:a:1", "-c", "copy",
    ]);
  });
});

describe("parallel burn timeline", () => {
  const input = { ...files, assFilePath: "sample.ass" };

  async function plan(
    origin: string | undefined,
    videoStart: number,
    audioStarts: (string | undefined)[],
    strategy: "uniform" | "workload" = "uniform",
  ) {
    videoProbe.mockReturnValueOnce(videoMetadata(origin, videoStart));
    const streams = audioStarts.map((start_time) => ({ codec_type: "audio", start_time }));
    audioProbe.mockReturnValueOnce({ stdout: JSON.stringify({ streams }), code: 0 });
    await mergeAssMp4(input, { ...options, parallelBurnStrategy: strategy });
    expect(parallel).toHaveBeenCalledOnce();
    return parallel.mock.calls[0][0];
  }

  it("requests the container start in the existing keyframe probe", async () => {
    await plan("0", 0, ["0"]);
    expect(videoProbe).toHaveBeenCalledExactlyOnceWith(
      "format=duration,start_time:stream=codec_type,start_time:frame=best_effort_timestamp_time",
    );
    expect(audioProbe).toHaveBeenCalledOnce();
  });

  it.each([
    ["later track first", "0.120", "0"],
    ["earlier track first", "0", "0.120"],
    ["both tracks after the container start", "0.120", "0.080"],
  ])("restores the video delay with %s without shifting the audio input", async (_, a, b) => {
    const { concatArgs } = await plan("0", 0.2, [a, b]);
    expect(concatArgs.slice(concatArgs.indexOf("-itsoffset"), -1)).toEqual([
      "-itsoffset", "0.200", "-f", "concat", "-safe", "0", "-i", "concat-list.txt",
      "-i", expect.stringMatching(/sample\.mp4$/),
      "-map", "0:v:0", "-map", "1:a:0", "-map", "1:a:1", "-c", "copy",
    ]);
  });

  it.each([
    ["uniform", 0.3],
    ["workload", 0.3],
    ["uniform", -0.3],
    ["uniform", 100.3],
  ] as const)("uses input-relative seeks for %s planning at origin %s", async (strategy, origin) => {
    const { workers, concatArgs, totalDuration } = await plan(
      String(origin),
      origin + 0.2,
      [String(origin + 0.12), String(origin)],
      strategy,
    );
    expect(totalDuration).toBe(20);
    expect(workers).toHaveLength(2);
    expect(workers[0].start).toBeCloseTo(0.2, 6);
    expect(workers[0].args).toContain("0.200500");
    expect(workers[0].args).toContain("10.000");
    expect(workers[1].start).toBeCloseTo(10.2, 6);
    expect(workers[1].args).toContain("10.200500");
    expect(workers[1].args).not.toContain("-t");
    expect(concatArgs[concatArgs.indexOf("-itsoffset") + 1]).toBe("0.200");
  });

  it("keeps video-only concat free of offsets and seeks from the container start", async () => {
    const { workers, concatArgs } = await plan("0.300", 0.3, []);
    expect(workers[0].args).not.toContain("-ss");
    expect(workers[1].args).toContain("10.000500");
    expect(concatArgs).not.toContain("-itsoffset");
    expect(concatArgs).not.toContain("1:a:0");
  });

  it("does not move video when all audio starts later", async () => {
    const { concatArgs } = await plan("0", 0, ["0.200", "0.100"]);
    expect(concatArgs).not.toContain("-itsoffset");
  });

  it("does not seek or delay at the half-millisecond threshold after rebasing", async () => {
    const { workers, concatArgs } = await plan("0.300000", 0.3005, ["0.300000"]);
    expect(workers[0].args).not.toContain("-ss");
    expect(concatArgs).not.toContain("-itsoffset");
  });

  it("keeps the first microsecond beyond the seek threshold", async () => {
    const { workers, concatArgs } = await plan("0.300000", 0.300501, ["0.300000"]);
    expect(workers[0].args).toContain("0.001001");
    expect(concatArgs[concatArgs.indexOf("-itsoffset") + 1]).toBe("0.001");
  });

  it("keeps the video start when neither the origin nor any audio time is usable", async () => {
    const { concatArgs } = await plan(undefined, 0.2, [undefined, "", "N/A"]);
    expect(concatArgs[concatArgs.indexOf("-itsoffset") + 1]).toBe("0.200");
    expect(concatArgs).toContain("1:a:2");
  });

  it.each([undefined, "N/A", "Infinity", " "])(
    "uses the earliest valid audio time if the container origin is unavailable (%#)",
    async (origin) => {
      const { workers, concatArgs } = await plan(origin, 0.2, [undefined, "0.120", "0.050", "N/A"]);
      expect(workers[0].args).toContain("0.200500");
      expect(concatArgs[concatArgs.indexOf("-itsoffset") + 1]).toBe("0.150");
      expect(concatArgs).toContain("1:a:3");
    },
  );
});

describe("parallel burn empty output", () => {
  it.each(["uniform", "workload"] as const)(
    "rejects empty video in every %s worker including the EOF segment",
    async (parallelBurnStrategy) => {
      await mergeAssMp4(
        { ...files, assFilePath: "sample.ass" },
        { ...options, parallelBurnStrategy },
        request,
      );
      const { workers, concatArgs } = parallel.mock.calls[0][0];
      expect(workers).toHaveLength(2);
      for (const { args } of workers) {
        const flag = args.indexOf("-abort_on");
        expect(flag).toBeGreaterThanOrEqual(0);
        expect(args[flag + 1]).toBe("empty_output");
        expect(flag).toBeLessThan(args.indexOf("-i"));
        expect(args).toContain("-an");
      }
      expect(workers[0].args).toContain("-t");
      expect(workers[1].args).not.toContain("-t");
      expect(concatArgs).not.toContain("-abort_on");
    },
  );

  it("leaves serial commands unchanged", async () => {
    await mergeAssMp4(files, options);
    expect(outputs()).toEqual(["-c:v libx264", "-c:a copy"]);
    expect(command.inputOptions).not.toHaveBeenCalled();
  });
});

describe("video acceleration fallback", () => {
  it("uses the matching CPU codec without changing the caller's settings", async () => {
    await mergeAssMp4(files, options, Object.freeze({ ...request }));
    expect(outputs()).toEqual(["-c:v libx264", "-b:v 1200k", "-c:a copy"]);
    expect(command.inputOptions).not.toHaveBeenCalled();
    expect(probe).toHaveBeenCalledExactlyOnceWith("-encoders");
    expect(invocation).toHaveBeenCalledWith(
      "mock-ffmpeg",
      ["-nostdin", "-hide_banner", "-encoders"],
      expect.objectContaining({ windowsHide: true, timeout: 3000, maxBuffer: 256 * 1024 }),
    );
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0].join(" ")).not.toContain(files.videoFilePath);
  });

  it.each([
    ["hevc_nvenc", "libx265"],
    ["av1_nvenc", "libsvtav1"],
  ] as const)("keeps the codec family for %s without hardware rate flags", async (encoder, cpu) => {
    probe.mockReturnValue(encoders("libx264", cpu));
    await mergeAssMp4(files, options, {
      ...request,
      encoder,
      bitrateControl: "CQ",
      crf: 21,
      encoderThreads: 1,
    });
    expect(outputs()).toEqual([`-c:v ${cpu}`, "-crf 21", "-c:a copy", "-threads 1"]);
  });

  it("matches complete video names, ignoring descriptions and other stream types", async () => {
    probe.mockReturnValue(
      encoders("libx264", "h264_nvenc_extra") + " A..... h264_nvenc   mentions h264_nvenc\n",
    );
    await mergeAssMp4(files, options, request);
    expect(outputs()).toContain("-c:v libx264");
  });

  it.each([
    new Error("probe unavailable"),
    "",
    "unrecognized output\n V....D libx264",
    "Encoders:\n V....D libx264",
    encoders("libx264") + " V... h264_nvenc   unexpected flags\n",
    encoders("libx264rgb", "libx265"),
  ])("keeps explicit settings if there is no confirmed software alternative (%#)", async (list) => {
    probe.mockReturnValue(list);
    await mergeAssMp4(files, options, request);
    expect(outputs()).toContain("-c:v h264_nvenc");
    expect(command.inputOptions).toHaveBeenCalledWith("-hwaccel cuda");
    expect(warn).not.toHaveBeenCalled();
  });

  it("does not treat synchronous probe startup errors as missing hardware", async () => {
    probe.mockImplementation(() => {
      throw new TypeError("cannot launch");
    });
    await mergeAssMp4(files, options, request);
    expect(outputs()).toContain("-c:v h264_nvenc");
    expect(warn).not.toHaveBeenCalled();
  });

  it("leaves defaults, stream copy and other encoder families alone", async () => {
    await mergeAssMp4(files, options);
    expect(outputs()).toEqual(["-c:v libx264", "-c:a copy"]);
    expect(command.inputOptions).not.toHaveBeenCalled();
    await mergeAssMp4(files, options, { encoder: "copy" });
    await mergeAssMp4(files, options, { encoder: "h264_qsv" });
    expect(outputs()).toContain("-c:v copy");
    expect(outputs()).toContain("-c:v h264_qsv");
    expect(probe).not.toHaveBeenCalled();
  });

  it("keeps custom commands and strict hardware benchmarks out of fallback", async () => {
    await mergeAssMp4(files, options, { ...request, extraOptions: "-gpu 0" });
    await mergeAssMp4(files, options, { ...request, vf: "scale_cuda=320:240" });
    await mergeAssMp4(files, { ...options, disableHardwareFallback: true }, request);
    expect(outputs().filter((value) => value === "-c:v h264_nvenc")).toHaveLength(3);
    expect(probe).not.toHaveBeenCalled();
  });

  it("does not query CUDA if neither hardware decoding nor scaling is requested", async () => {
    probe.mockReturnValue(encoders("libx264", "h264_nvenc"));
    await mergeAssMp4(files, options, { ...request, decode: false });
    expect(probe).toHaveBeenCalledExactlyOnceWith("-encoders");
    expect(outputs()).toContain("-c:v h264_nvenc");
    expect(command.inputOptions).not.toHaveBeenCalled();
  });

  it("checks CUDA for hardware scaling even without an explicit decode request", async () => {
    probe
      .mockReturnValueOnce(encoders("h264_nvenc"))
      .mockReturnValueOnce("Hardware acceleration methods:\nvaapi\n");
    await mergeAssMp4(files, options, {
      ...request,
      decode: false,
      resetResolution: true,
      resolutionWidth: 320,
      resolutionHeight: 240,
      hardwareScaleFilter: true,
    });
    expect(probe).toHaveBeenLastCalledWith("-hwaccels");
    expect(command.complexFilter.mock.calls[0][0][0].filter).toBe("scale");
    expect(command.inputOptions).not.toHaveBeenCalled();
  });

  it.each([
    new Error("timeout"),
    "malformed",
    "Hardware acceleration methods:\ninvalid line!",
    "Hardware acceleration methods:\nvaapi\ncuda\n",
  ])("preserves decoding for present CUDA or an inconclusive probe (%#)", async (list) => {
    probe.mockReturnValueOnce(encoders("h264_nvenc")).mockReturnValueOnce(list);
    await mergeAssMp4(files, options, request);
    expect(probe).toHaveBeenLastCalledWith("-hwaccels");
    expect(command.inputOptions).toHaveBeenCalledWith("-hwaccel cuda");
    expect(warn).not.toHaveBeenCalled();
  });

  it("disables CUDA decoding and scaling without discarding a listed NVENC encoder", async () => {
    probe.mockImplementation((flag) =>
      flag === "-encoders" ? encoders("h264_nvenc") : "Hardware acceleration methods:\r\nd3d11va\r\n",
    );
    await mergeAssMp4(files, options, {
      ...request,
      resetResolution: true,
      resolutionWidth: 320,
      resolutionHeight: 240,
      hardwareScaleFilter: true,
    });
    expect(command.inputOptions).not.toHaveBeenCalled();
    expect(command.complexFilter.mock.calls[0][0][0].filter).toBe("scale");
    expect(outputs()).toContain("-c:v h264_nvenc");
    expect(outputs()).toContain("-preset p1");
  });

  it("resolves the software encoder once before preparing every segment", async () => {
    await mergeAssMp4({ ...files, assFilePath: "sample.ass" }, options, request);
    expect(parallel).toHaveBeenCalledOnce();
    const { workers, concatArgs } = parallel.mock.calls[0][0];
    expect(workers).toHaveLength(2);
    for (const { args } of workers) {
      expect(args).toContain("libx264");
      expect(args).not.toContain("-hwaccel");
      expect(args).not.toContain("-preset");
    }
    expect(workers[0].args).toContain("-t");
    expect(workers[1].args).not.toContain("-t");
    expect(concatArgs).toContain("1:a:0");
    expect(probe).toHaveBeenCalledOnce();
  });

  it("removes only the unavailable CUDA input from every planned worker", async () => {
    probe
      .mockReturnValueOnce(encoders("h264_nvenc"))
      .mockReturnValueOnce("Hardware acceleration methods:\n");
    await mergeAssMp4({ ...files, assFilePath: "sample.ass" }, options, request);
    expect(probe).toHaveBeenCalledTimes(2);
    const { workers } = parallel.mock.calls[0][0];
    expect(workers).toHaveLength(2);
    for (const { args } of workers) {
      expect(args).toContain("h264_nvenc");
      expect(args).not.toContain("-hwaccel");
    }
  });
});
