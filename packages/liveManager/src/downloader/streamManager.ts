import EventEmitter from "node:events";
import path from "node:path";
import fs from "fs/promises";
import fsSync from "fs";

import {
  createPendingXmlController,
  createRecordExtraDataController,
} from "../xml_stream_controller.js";
import {
  ensureFolderExist,
  isFfmpegStartSegment,
  isMesioStartSegment,
  isBililiveStartSegment,
  isFfmpegStart,
  retry,
  cleanTerminalText,
} from "../utils.js";

import type { RecorderCreateOpts } from "../recorder.js";
import type { TrueVideoFormat } from "../index.js";
import type { XmlStreamController, XmlStreamStats } from "../xml_stream_controller.js";

export type GetSavePath = (data: {
  startTime: number;
  title?: string;
  extraMs?: boolean;
}) => string;
type RecorderType = Exclude<RecorderCreateOpts["recorderType"], undefined | "auto">;
type StreamCallbacks = {
  onUpdateLiveInfo: () => Promise<{ title?: string; cover?: string }>;
};

// 仅在下一段或停止已排队时限制标题等待，正常录制期间仍等待原回调。
const SEGMENT_TITLE_GRACE_MS = 10_000;

export interface VideoFileCompletedPayload {
  filename: string;
  stats?: XmlStreamStats;
}

// 只判断收尾时确认是零字节的普通文件。引擎可能还持有写句柄，不能删除或截断它。
async function flushVideoData(
  emitter: EventEmitter,
  filename: string,
  controller: XmlStreamController | null,
) {
  let empty = false;
  try {
    const stat = fsSync.lstatSync(filename, { throwIfNoEntry: false });
    empty = stat?.isFile() === true && stat.size === 0;
  } catch {
    // 无法读取属性时仍走原有重命名、重试和文件通知路径。
  }
  if (!empty) return controller?.flush();
  // 等待收尾任务注册完再通知监听器，避免同步再次停录时重复完成。
  await controller?.flush({ skipEmpty: true });
  emitter.emit("DebugLog", { type: "error", text: `Video file has 0 bytes at close: ${filename}` });
}

// 命令启动到首次写入、分段开始到重命名之间，磁盘上还看不到其他房间的目标。
type PartTemplate = "ffmpeg" | "mesio";
type StartXml = (filename: string) => XmlStreamController;
const activePaths = new Map<string, PartTemplate | undefined>();
const partSuffix = path.sep === "\\" ? /-PART(\d+)(\.\w+)$/i : /-PART(\d+)(\.\w+)$/;

function pathKey(filename: string) {
  const absolute = path.resolve(filename);
  return path.sep === "\\" ? absolute.toLowerCase() : absolute;
}

// 记录修改和变更时间以发现同一文件号和长度下的原位改写，避免为完整性复核再次读取整段视频。
type SegmentFileIdentity = {
  dev: bigint;
  ino: bigint;
  birthtimeNs: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  size: bigint;
};
type RenameSegmentResult =
  | "occupied"
  | "sourceChanged"
  | { status: "moved"; identity: SegmentFileIdentity | null };

function toSegmentFileIdentity(stat: {
  dev: bigint;
  ino: bigint;
  birthtimeNs: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  size: bigint;
}): SegmentFileIdentity {
  return {
    dev: stat.dev,
    ino: stat.ino,
    birthtimeNs: stat.birthtimeNs,
    mtimeNs: stat.mtimeNs,
    ctimeNs: stat.ctimeNs,
    size: stat.size,
  };
}

async function readSegmentFileIdentity(filename: string): Promise<SegmentFileIdentity> {
  const stat = await fs.lstat(filename, { bigint: true });
  if (!stat.isFile()) throw new Error("video file is not a regular file");
  return toSegmentFileIdentity(stat);
}

async function matchesSegmentFileIdentity(
  filename: string,
  expected: SegmentFileIdentity,
): Promise<boolean> {
  try {
    const stat = await fs.lstat(filename, { bigint: true });
    return (
      stat.isFile() &&
      stat.dev === expected.dev &&
      stat.ino === expected.ino &&
      stat.birthtimeNs === expected.birthtimeNs &&
      stat.mtimeNs === expected.mtimeNs &&
      stat.ctimeNs === expected.ctimeNs &&
      stat.size === expected.size
    );
  } catch {
    return false;
  }
}

// 引擎可能在重试期间继续写尾部，大小和修改时间不能用于识别源文件。
function sameSegmentSource(a: SegmentFileIdentity, b: SegmentFileIdentity) {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}

// Windows 的 rename 会替换已有目标。每次尝试都独占创建，只能替换本次的空占位。
async function renameSegment(source: string, target: string): Promise<RenameSegmentResult> {
  if (path.resolve(source) === path.resolve(target)) {
    return { status: "moved", identity: await readSegmentFileIdentity(source) };
  }
  let slot;
  try {
    slot = await fs.open(target, "wx");
  } catch (error) {
    if ((error as { code?: string }).code === "EEXIST") return "occupied";
    throw error;
  }

  // Windows 下打开的句柄可能阻止重命名。关闭后和失败清理前都要核对身份。
  const reserved = await slot.stat({ bigint: true }).finally(() => slot.close());
  const ownsSlot = async () => {
    const current = await fs.lstat(target, { bigint: true });
    return (
      current.isFile() &&
      current.size === 0n &&
      current.dev === reserved.dev &&
      current.ino === reserved.ino &&
      current.birthtimeNs === reserved.birthtimeNs
    );
  };

  if (!(await ownsSlot())) return "occupied";
  try {
    await fs.rename(source, target);
  } catch (error) {
    if (!(await ownsSlot())) return "occupied";
    await fs.unlink(target);
    throw error;
  }
  // rename 已成功，源路径可能已被下一段复用。属性读取失败不能触发再次移动。
  const identity = await readSegmentFileIdentity(target).catch(() => null);
  return { status: "moved", identity };
}

// 活动路径和磁盘遗留文件共用 -PART%03d / -PART%i 的编号规则。
function partBase(filename: string, template?: PartTemplate) {
  if (!template) return;
  const match = partSuffix.exec(filename);
  if (!match) return;
  if (template === "ffmpeg" && !/^(?:\d{3}|[1-9]\d{3,})$/.test(match[1])) return;
  return filename.slice(0, match.index) + match[2];
}

function readPartBases(dir: string, template: PartTemplate) {
  const bases = new Set<string>();
  let entries: string[];
  try {
    entries = fsSync.readdirSync(dir);
  } catch (err) {
    // 新日期目录由选定路径后的 ensureFolderExist 创建。
    if ((err as { code?: string }).code === "ENOENT") return bases;
    throw err;
  }
  for (const entry of entries) {
    const base = partBase(entry, template);
    if (base) bases.add(pathKey(path.join(dir, base)));
  }
  return bases;
}

function prepareOutput(
  preferred: string,
  getWithMs: () => string,
  videoExt: TrueVideoFormat,
  startXml: StartXml | undefined,
  { commandKey, template }: { commandKey?: string; template?: PartTemplate } = {},
) {
  // 只在分段命令选名时检查旧编号，同目录的毫秒和递增候选共用一次读取。
  let parts: { dir: string; bases: Set<string> } | undefined;
  const exists = (base: string) => {
    const video = `${base}.${videoExt}`;
    const key = pathKey(video);
    if (key !== commandKey && activePaths.has(key)) return true;
    if (startXml && activePaths.has(pathKey(`${base}.xml`))) return true;
    if (template || partSuffix.test(key)) {
      for (const [other, pattern] of activePaths) {
        if (partBase(key, pattern) === other || partBase(other, template) === key) return true;
      }
    }
    if (fsSync.existsSync(video) || (startXml && fsSync.existsSync(`${base}.xml`))) return true;
    if (!template) return false;
    const dir = path.dirname(video);
    if (parts?.dir !== dir) parts = { dir, bases: readPartBases(dir, template) };
    return parts.bases.has(key);
  };
  let base = preferred;
  if (exists(base)) {
    const withMs = getWithMs();
    base = withMs;
    for (let i = 1; exists(base); i++) base = `${withMs}_${i}`;
  }

  ensureFolderExist(base);
  // 同一房间的分段可以沿用命令的基名。切段时只释放本段新增的路径。
  const videoKey = pathKey(`${base}.${videoExt}`);
  const keys = videoKey === commandKey ? [] : [videoKey];
  if (startXml) keys.push(pathKey(`${base}.xml`));
  // 同步初始化成功后再占用，创建目录或控制器失败时不遗留路径。
  const controller = startXml?.(`${base}.xml`) ?? null;
  for (const key of keys) activePaths.set(key, key === videoKey ? template : undefined);
  return {
    base,
    videoKey,
    controller,
    release() {
      for (const key of keys) activePaths.delete(key);
    },
  };
}

export class Segment extends EventEmitter {
  private pending = Promise.resolve();
  private queued = 0;
  private lastLogFilename?: string;
  private limitTitleWait?: () => void;
  private skipQueuedTitles = false;
  private active = false;
  private releaseOutput?: () => void;
  private activeXml?: ReturnType<typeof createPendingXmlController>;
  private incomingController: XmlStreamController | null = null;
  private announcing = false;

  init = true;
  getSavePath: GetSavePath;
  /** 原始的文件名，用于重命名 */
  rawRecordingVideoPath!: string;
  /** 输出文件名名，不包含拓展名 */
  outputVideoFilePath!: string;
  disableDanma: boolean;
  videoExt: TrueVideoFormat;
  options?: { firstStartTime: number };

  constructor(
    getSavePath: GetSavePath,
    disableDanma: boolean,
    videoExt: TrueVideoFormat,
    options?: { firstStartTime: number },
    private readonly commandKey?: string,
  ) {
    super();
    this.getSavePath = getSavePath;
    this.disableDanma = disableDanma;
    this.videoExt = videoExt;
    this.options = options;
  }

  private getVideoFileCompletedPayload(): VideoFileCompletedPayload {
    return {
      filename: this.outputFilePath,
      stats: this.activeXml?.controller.getStats(),
    };
  }

  // 实时消息跟随最新的有效通知，文件事件中的同步回调仍操作该事件对应的段。
  get extraDataController() {
    return this.announcing ? (this.activeXml?.controller ?? null) : this.incomingController;
  }

  private emitFileEvent(event: "videoFileCreated" | "videoFileCompleted", data: unknown) {
    this.announcing = true;
    try {
      this.emit(event, data);
    } finally {
      this.announcing = false;
    }
  }

  // stderr 的事件分发不会等待异步监听器。按到达顺序处理切段和停止，单次失败不阻塞后续段。
  private enqueue(operation: () => Promise<void>) {
    this.queued++;
    this.limitTitleWait?.();
    this.pending = this.pending
      .then(() => {
        this.queued--;
        // 追上最新一段后，恢复正常的标题查询。
        if (this.queued === 0) this.skipQueuedTitles = false;
        return operation();
      })
      .catch((err) => {
        // 最新一段未能创建时，允许下一条同路径日志重新尝试。
        if (!this.active && this.queued === 0) this.lastLogFilename = undefined;
        this.emit("DebugLog", { type: "error", text: "Segment error " + String(err) });
      });
    return this.pending;
  }

  handleSegmentEnd() {
    this.lastLogFilename = undefined;
    return this.enqueue(() => this.finishSegment());
  }

  private async finishSegment() {
    if (!this.active) return;
    this.active = false;
    try {
      await this.completeSegment();
    } finally {
      this.releaseOutput?.();
      this.releaseOutput = undefined;
    }
  }

  private async completeSegment() {
    const rawFilename = this.rawRecordingVideoPath;
    const data = this.getVideoFileCompletedPayload();
    this.emit("DebugLog", {
      type: "info",
      text: `Renaming segment file: ${rawFilename} -> ${data.filename}`,
    });
    const closingData = flushVideoData(this, rawFilename, this.activeXml?.controller ?? null);
    let sourceIdentity: SegmentFileIdentity | undefined;
    const move = async (): Promise<RenameSegmentResult> => {
      const current = await readSegmentFileIdentity(rawFilename).catch(() => null);
      if (!current) throw new Error("无法确认分段源文件身份");
      if (sourceIdentity && !sameSegmentSource(current, sourceIdentity)) return "sourceChanged";
      sourceIdentity ??= current;
      return renameSegment(rawFilename, data.filename);
    };
    const results = await Promise.allSettled([retry(move, 20, 1000), closingData]);
    const reportError = (text: string) => this.emit("DebugLog", { type: "error", text });
    const [renameResult, closingResult] = results as [
      PromiseSettledResult<RenameSegmentResult>,
      PromiseSettledResult<void>,
    ];
    let videoIdentity: SegmentFileIdentity | undefined;
    if (renameResult.status === "rejected") {
      reportError("videoFileCompleted error " + String(renameResult.reason));
      // 重试耗尽时也不能将复用源路径的新录制作为旧段交付。
      const current = await readSegmentFileIdentity(rawFilename).catch(() => null);
      if (sourceIdentity && current && sameSegmentSource(current, sourceIdentity)) {
        data.filename = rawFilename;
      }
    } else if (renameResult.value === "sourceChanged") {
      reportError("分段源文件已被替换，已停止重命名");
    } else if (renameResult.value === "occupied") {
      // 不能把其他文件作为这段录制交付。弹幕仍按开段时的文件名收尾。
      data.filename = rawFilename;
      reportError("分段目标已被占用，视频保留在源路径，弹幕沿用开段时的文件名");
    } else if (!renameResult.value.identity) {
      reportError("分段视频已重命名，但无法确认归档文件身份");
    } else {
      videoIdentity = renameResult.value.identity;
    }
    if (closingResult.status === "rejected") {
      reportError("videoFileCompleted error " + String(closingResult.reason));
    }
    // XML 先结束时，视频重命名和重试期间交付路径仍可能发生变化。
    if (this.activeXml && (await this.activeXml.matchesSavedFile()) === false) {
      reportError("分段完成前无法确认弹幕 XML 的文件身份或长度");
    }
    if (videoIdentity && !(await matchesSegmentFileIdentity(data.filename, videoIdentity))) {
      reportError("分段完成前无法确认视频文件的身份或长度");
    }
    // 保持原有失败时也通知完成的行为，但只在两项收尾都结束后通知一次。
    this.emitFileEvent("videoFileCompleted", data);
  }

  onSegmentStart(
    stderrLine: string,
    callBack?: StreamCallbacks,
    source: "manual" | "log" = "manual",
  ) {
    // 无文件名的日志不能结束上一段或复用上一段的原始路径。
    // 标题本身可能含单引号或 .ts 等扩展名。优先取完整命令路径，避免移走同名前缀的旧文件。
    const line = cleanTerminalText(stderrLine);
    // 管道结束时尾行也可能被截断。已识别的命令格式必须匹配到路径边界，
    // 不能再用简写规则从半个文件名中取出旧文件。
    const hasPathField = /创建录制文件\s+'|Opening segment path=/i.test(line);
    const match =
      line.match(/Opening '(.+?)' for writing/) ??
      line.match(/(?:创建录制文件\s+|Opening segment path=)'(.+)'(?=\s*$|\s+\w+=)/i) ??
      line.match(/Opening segment path=(.+?\.(?:flv|ts|m4s))(?=\s*$|\s+\w+=)/i) ??
      (hasPathField
        ? null
        : stderrLine.match(/'([^']+)'/) ?? line.match(/segment path=(.+?\.(?:flv|ts|m4s))/is));
    this.emit("DebugLog", { type: "ffmpeg", text: `Segment start line: ${stderrLine}` });
    if (!match) {
      this.emit("DebugLog", { type: "ffmpeg", text: "No match found" });
      return Promise.resolve();
    }
    // 同一源文件的连续日志共享当前任务，不能提前收尾或启动标题倒计时。
    // 显式切段和换段后复用路径仍按新段处理。
    const filename = match[1];
    if (source === "log" && this.lastLogFilename === filename) return this.pending;
    this.lastLogFilename = source === "log" ? filename : undefined;
    // 排队前记下开始时间，避免上一段重命名重试改变下一段的时间戳。
    const startTime = this.init ? (this.options?.firstStartTime ?? Date.now()) : Date.now();
    this.init = false;
    const xml = this.disableDanma ? undefined : createPendingXmlController(startTime);
    this.incomingController = xml?.controller ?? null;
    return this.enqueue(async () => {
      try {
        await this.startSegment(filename, startTime, xml, callBack);
      } finally {
        // 路径生成失败时丢弃本段缓存，不能清掉后续排队段的控制器。
        if (xml && this.activeXml !== xml) {
          if (this.incomingController === xml.controller) this.incomingController = null;
          await xml.controller.flush({ skipEmpty: true });
        }
      }
    });
  }

  private async readLiveInfo(callBack: StreamCallbacks) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      this.limitTitleWait = () => {
        timer ??= setTimeout(() => {
          // 已经排队等待结束的段共用这次回退，避免停止耗时随积压段数增长。
          this.skipQueuedTitles = true;
          reject(new Error("segment title timeout"));
        }, SEGMENT_TITLE_GRACE_MS);
      };
      // 同一块日志中的下一段可能在本次查询开始前就已入队。
      if (this.queued > 0) this.limitTitleWait();
    });
    try {
      return await Promise.race([callBack.onUpdateLiveInfo(), timeout]);
    } finally {
      clearTimeout(timer);
      this.limitTitleWait = undefined;
    }
  }

  private async startSegment(
    filename: string,
    startTime: number,
    xml?: ReturnType<typeof createPendingXmlController>,
    callBack?: StreamCallbacks,
  ) {
    await this.finishSegment();
    let liveInfo: {
      title?: string;
      cover?: string;
    } = { title: "", cover: "" };
    if (callBack?.onUpdateLiveInfo && !this.skipQueuedTitles) {
      try {
        liveInfo = await this.readLiveInfo(callBack);
      } catch (err) {
        this.emit("DebugLog", {
          type: "error",
          text: "onUpdateLiveInfo error " + String(err),
        });
      }
    }
    const title = liveInfo?.title || undefined;
    const output = prepareOutput(
      this.getSavePath({ startTime, title }),
      () => this.getSavePath({ startTime, title, extraMs: true }),
      this.videoExt,
      xml?.startWriting,
      { commandKey: this.commandKey },
    );
    this.outputVideoFilePath = output.base;
    this.activeXml = xml;
    this.releaseOutput = output.release;
    this.rawRecordingVideoPath = filename;
    this.active = true;
    this.emitFileEvent("videoFileCreated", {
      rawFilename: filename,
      filename: this.outputFilePath,
      title: liveInfo?.title,
      cover: liveInfo?.cover,
    });
  }

  get outputFilePath() {
    return `${this.outputVideoFilePath}.${this.videoExt}`;
  }
}

export class StreamManager extends EventEmitter {
  private segment: Segment | null = null;
  private extraDataController: ReturnType<typeof createRecordExtraDataController> | null = null;
  recordSavePath: string;
  recordStartTime?: number;
  hasSegment: boolean;
  recorderType: RecorderType;
  private videoFormat: TrueVideoFormat;
  private callBack?: StreamCallbacks;
  private completion?: Promise<void>;
  private readonly releaseOutput: () => void;

  constructor(
    getSavePath: GetSavePath,
    hasSegment: boolean,
    disableDanma: boolean,
    recorderType: RecorderType,
    videoFormat: TrueVideoFormat,
    callBack?: StreamCallbacks,
  ) {
    super();
    const startTime = Date.now();
    const initialPath = getSavePath({ startTime });
    this.videoFormat = videoFormat;
    this.recorderType = recorderType;
    this.hasSegment = hasSegment;
    this.callBack = callBack;

    console.log("Initial recordSavePath:", initialPath);
    const output = prepareOutput(
      initialPath,
      () => {
        console.log("File already exists, generating new save path with extraMs");
        return getSavePath({ startTime, extraMs: true });
      },
      videoFormat,
      // 分段时 XML 写在最终路径，由 Segment 单独检查。
      !hasSegment && !disableDanma ? createRecordExtraDataController : undefined,
      { template: hasSegment && recorderType !== "bililive" ? recorderType : undefined },
    );
    this.recordSavePath = output.base;
    this.extraDataController = output.controller;
    this.releaseOutput = output.release;

    if (hasSegment) {
      this.segment = new Segment(
        getSavePath,
        disableDanma,
        this.videoExt,
        { firstStartTime: startTime },
        output.videoKey,
      );
      this.segment.on("DebugLog", (data) => {
        this.emit("DebugLog", data);
      });
      this.segment.on("videoFileCreated", (data) => {
        this.emit("videoFileCreated", data);
      });
      this.segment.on("videoFileCompleted", (data) => {
        this.emit("videoFileCompleted", data);
      });
    }
  }

  /** @internal 命令尚未启动，立即归还路径，允许调用方在 catch 中同步重试。 */
  abortInitialization() {
    if (this.completion || this.recordStartTime !== undefined || this.segment?.init === false) {
      return;
    }
    this.releaseOutput();
    this.completion = this.extraDataController?.flush({ skipEmpty: true }) ?? Promise.resolve();
  }

  async handleVideoStarted(stderrLine: string) {
    if (this.completion) return;
    if (this.recorderType === "ffmpeg") {
      if (this.segment) {
        if (isFfmpegStartSegment(stderrLine)) {
          await this.segment.onSegmentStart(stderrLine, this.callBack, "log");
        }
      } else {
        // 不能直接在onStart回调进行判断，在某些情况下会链接无法录制的情况
        if (isFfmpegStart(stderrLine)) {
          if (this.recordStartTime !== undefined) return;
          this.recordStartTime = Date.now();
          this.emit("videoFileCreated", { filename: this.videoFilePath });
        }
      }
    } else if (this.recorderType === "mesio" || this.recorderType === "bililive") {
      const segment = this.segment;
      const isStart = this.recorderType === "mesio" ? isMesioStartSegment : isBililiveStartSegment;
      if (segment && isStart(stderrLine)) {
        // 整块日志先入队，再等待，避免下一块或停止插到两行之间。
        const lines = stderrLine.split(/\r?\n/).filter(isStart);
        await Promise.all(lines.map((line) => segment.onSegmentStart(line, this.callBack, "log")));
      }
    }
  }

  handleVideoCompleted() {
    // 每次录制独立创建 StreamManager。重复停止共享收尾任务，后到的日志不再入队。
    if (!this.completion) {
      const ending = this.segment?.handleSegmentEnd() ?? this.finishSingleFile();
      this.completion = ending.finally(this.releaseOutput);
    }
    return this.completion;
  }

  private async finishSingleFile() {
    if (this.recordStartTime === undefined) {
      await this.extraDataController?.flush({ skipEmpty: true });
      return;
    }
    const stats = this.extraDataController?.getStats();
    await flushVideoData(this, this.videoFilePath, this.extraDataController);
    this.emit("videoFileCompleted", { filename: this.videoFilePath, stats });
  }

  getExtraDataController() {
    return this.segment?.extraDataController || this.extraDataController;
  }

  get videoExt() {
    return this.videoFormat;
  }

  get videoFilePath() {
    if (this.recorderType === "ffmpeg") {
      return this.segment
        ? `${this.recordSavePath}-PART%03d.${this.videoExt}`
        : `${this.recordSavePath}.${this.videoExt}`;
    } else if (this.recorderType === "mesio") {
      return `${this.recordSavePath}-PART%i.${this.videoExt}`;
    } else if (this.recorderType === "bililive") {
      return `${this.recordSavePath}.${this.videoExt}`;
    }

    return `${this.recordSavePath}.${this.videoExt}`;
  }
}
