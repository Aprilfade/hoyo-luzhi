/**
 * XML流式写入控制器，用于实时写入弹幕、礼物等信息到XML文件
 * 相比原有的json方案，这个实现每隔10秒就会写入数据，减少内存占用和数据丢失风险
 */
import fs from "node:fs";
import { XMLBuilder } from "fast-xml-parser";
import { pick } from "lodash-es";

import { Message } from "./common.js";

const METADATA_PLACEHOLDER = "<!--METADATA_PLACEHOLDER-->";
const XML_FILE_HEADER = `<?xml version="1.0" encoding="utf-8"?>\n<?xml-stylesheet type="text/xsl" href="#s"?>\n<i>\n${METADATA_PLACEHOLDER}\n<RecorderXmlStyle><z:stylesheet version="1.0" id="s" xml:id="s" xmlns:z="http://www.w3.org/1999/XSL/Transform"><z:output method="html"/><z:template match="/"><html><meta name="viewport" content="width=device-width"/><title>弹幕文件 <z:value-of select="/i/metadata/user_name/text()"/></title><style>body{margin:0}h1,h2,p,table{margin-left:5px}table{border-spacing:0}td,th{border:1px solid grey;padding:1px 5px}th{position:sticky;top:0;background:#4098de}tr:hover{background:#d9f4ff}div{overflow:auto;max-height:80vh;max-width:100vw;width:fit-content}</style><h1>弹幕XML文件</h1><p>本文件不支持在 IE 浏览器里预览，请使用 Chrome Firefox Edge 等浏览器。</p><p>文件用法参考文档 <a href="https://rec.danmuji.org/user/danmaku/">https://rec.danmuji.org/user/danmaku/</a></p><table><tr><td>房间号</td><td><z:value-of select="/i/metadata/room_id/text()"/></td></tr><tr><td>主播名</td><td><z:value-of select="/i/metadata/user_name/text()"/></td></tr><tr><td><a href="#d">弹幕</a></td><td>共<z:value-of select="count(/i/d)"/>条记录</td></tr><tr><td><a href="#guard">上船</a></td><td>共<z:value-of select="count(/i/guard)"/>条记录</td></tr><tr><td><a href="#sc">SC</a></td><td>共<z:value-of select="count(/i/sc)"/>条记录</td></tr><tr><td><a href="#gift">礼物</a></td><td>共<z:value-of select="count(/i/gift)"/>条记录</td></tr></table><h2 id="d">弹幕</h2><div id="dm"><table><tr><th>用户名</th><th>出现时间</th><th>用户ID</th><th>弹幕</th><th>参数</th></tr><z:for-each select="/i/d"><tr><td><z:value-of select="@user"/></td><td></td><td></td><td><z:value-of select="."/></td><td><z:value-of select="@p"/></td></tr></z:for-each></table></div><script>Array.from(document.querySelectorAll('#dm tr')).slice(1).map(t=>t.querySelectorAll('td')).forEach(t=>{let p=t[4].textContent.split(','),a=p[0];t[1].textContent=\`\u0024{(Math.floor(a/60/60)+'').padStart(2,0)}:\u0024{(Math.floor(a/60%60)+'').padStart(2,0)}:\u0024{(a%60).toFixed(3).padStart(6,0)}\`;t[2].innerHTML=\`&lt;a target=_blank rel="nofollow noreferrer" "&gt;\u0024{p[6]}&lt;/a&gt;\`})</script><h2 id="guard">舰长购买</h2><div><table><tr><th>用户名</th><th>用户ID</th><th>舰长等级</th><th>购买数量</th><th>出现时间</th></tr><z:for-each select="/i/guard"><tr><td><z:value-of select="@user"/></td><td><a rel="nofollow noreferrer"><z:attribute name="href"><z:text></z:text><z:value-of select="@uid" /></z:attribute><z:value-of select="@uid"/></a></td><td><z:value-of select="@level"/></td><td><z:value-of select="@count"/></td><td><z:value-of select="@ts"/></td></tr></z:for-each></table></div><h2 id="sc">SuperChat 醒目留言</h2><div><table><tr><th>用户名</th><th>用户ID</th><th>内容</th><th>显示时长</th><th>价格</th><th>出现时间</th></tr><z:for-each select="/i/sc"><tr><td><z:value-of select="@user"/></td><td><a rel="nofollow noreferrer"><z:attribute name="href"><z:text></z:text><z:value-of select="@uid" /></z:attribute><z:value-of select="@uid"/></a></td><td><z:value-of select="."/></td><td><z:value-of select="@time"/></td><td><z:value-of select="@price"/></td><td><z:value-of select="@ts"/></td></tr></z:for-each></table></div><h2 id="gift">礼物</h2><div><table><tr><th>用户名</th><th>用户ID</th><th>礼物名</th><th>礼物数量</th><th>出现时间</th></tr><z:for-each select="/i/gift"><tr><td><z:value-of select="@user"/></td><td><span rel="nofollow noreferrer"><z:attribute name="href"></z:attribute><z:value-of select="@uid"/></span></td><td><z:value-of select="@giftname"/></td><td><z:value-of select="@giftcount"/></td><td><z:value-of select="@ts"/></td></tr></z:for-each></table></div></html></z:template></z:stylesheet></RecorderXmlStyle>\n`;
const DANMA_STATS_INTERVAL = 10;
// 时间轴要逐桶补零。限制异常输入额外撑出的数组，实际录制时长不受限。
const MAX_EXTRA_SPAN_MS = 1_000_000 * DANMA_STATS_INTERVAL * 1000;
const encoder = new TextEncoder();
// XML 1.0 禁止的字符会让整份弹幕无法解析。保留制表符、换行、回车和补充平面字符。
const invalidXmlCharacters = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g;

export interface DanmaStatsPayload {
  danmaTimeline: {
    interval: number;
    data: number[];
  };
}

export interface XmlStreamStats {
  danmaNum: number;
  uniqMember: number;
  scNum: number;
  guardNum: number;
  danmaStats: DanmaStatsPayload;
}

export interface XmlStreamData {
  header: string;
  meta: {
    title?: string;
    recordStartTimestamp: number;
    recordStopTimestamp?: number;
    liveStartTimestamp?: number;
    downloaderArgs?: string[];
    platform?: string;
    user_name?: string;
    room_id?: string;
  };
  /** 缓存的消息，待写入到文件 */
  pendingMessages: Message[];
}

export interface XmlStreamController {
  /** 设计上来说，外部程序不应该能直接修改 data 上的东西 */
  readonly data: XmlStreamData;
  addMessage: (message: Message) => void;
  setMeta: (meta: Partial<XmlStreamData["meta"]>) => Promise<void>;
  flush: (options?: { skipEmpty?: boolean }) => Promise<void>;
  getStats: () => XmlStreamStats;
}

export function createRecordExtraDataController(savePath: string): XmlStreamController {
  return createPendingXmlController().startWriting(savePath);
}

// 段起点已知时就能接收弹幕，等上一段收尾、标题和文件名确定后再启动写盘。
export function createPendingXmlController(segmentStartTimestamp?: number) {
  const createdAt = performance.now();
  const elapsedMs = () => Math.floor(performance.now() - createdAt);
  let startLocked = segmentStartTimestamp !== undefined;
  const initialStart =
    segmentStartTimestamp !== undefined && Number.isFinite(segmentStartTimestamp)
      ? segmentStartTimestamp
      : Date.now();
  const data: XmlStreamData = {
    header: XML_FILE_HEADER,
    meta: { recordStartTimestamp: initialStart },
    pendingMessages: [],
  };
  let savePath: string | undefined;
  let writeTimer: ReturnType<typeof setInterval> | undefined;
  let hasCompleted = false;
  let finalWriteSucceeded = false;
  let persistedBytes = 0;
  let identity: XmlIdentity | undefined;
  let unverifiedFile: fs.promises.FileHandle | undefined;
  let failedWrite: Uint8Array | undefined;
  let periodicWrite: Promise<void> | undefined;
  let completion: Promise<void> | undefined;
  let danmaNum = 0;
  let scNum = 0;
  let guardNum = 0;
  let maxDanmaBucketStart = -1;
  const interactedUsers = new Set<string>();
  const danmaBucketCountMap = new Map<number, number>();

  const getDanmaStats = (): DanmaStatsPayload => {
    if (maxDanmaBucketStart < 0) {
      return {
        danmaTimeline: {
          interval: DANMA_STATS_INTERVAL,
          data: [],
        },
      };
    }

    const stats: number[] = [];
    for (let start = 0; start <= maxDanmaBucketStart; start += DANMA_STATS_INTERVAL) {
      stats.push(danmaBucketCountMap.get(start) ?? 0);
    }

    return {
      danmaTimeline: {
        interval: DANMA_STATS_INTERVAL,
        data: stats,
      },
    };
  };

  const getStats = (): XmlStreamStats => ({
    danmaNum,
    uniqMember: interactedUsers.size,
    scNum,
    guardNum,
    danmaStats: getDanmaStats(),
  });

  const trackDanmaBucket = (message: Message) => {
    const progressInSeconds = Math.max(
      (message.timestamp - data.meta.recordStartTimestamp) / 1000,
      0,
    );
    const bucketStart = Math.floor(progressInSeconds / DANMA_STATS_INTERVAL) * DANMA_STATS_INTERVAL;
    danmaBucketCountMap.set(bucketStart, (danmaBucketCountMap.get(bucketStart) ?? 0) + 1);
    maxDanmaBucketStart = Math.max(maxDanmaBucketStart, bucketStart);
  };

  const trackInteractedUser = (message: Message) => {
    const userName = message.sender?.name?.trim();
    if (!userName) return;
    interactedUsers.add(userName);
  };

  const bindCreatedFile = async (
    file: fs.promises.FileHandle,
    final: boolean,
    bytes?: Uint8Array,
  ) => {
    unverifiedFile = undefined;
    identity = undefined;
    try {
      let stat;
      try {
        stat = await file.stat({ bigint: true });
      } catch (error) {
        // 只有独占创建的句柄能证明空文件的归属。周期写入保留这一个句柄到下次重试。
        if (!final) {
          unverifiedFile = file;
          throw error;
        }
        // 停录没有下一周期，只在原句柄上再试一次。
        stat = await file.stat({ bigint: true });
        console.warn("XML 首批文件身份读取重试成功");
      }
      if (stat.size !== 0n) throw new XmlFileConflict("XML 首写前文件已被写入");
      identity = stat;
      if (bytes) await fs.promises.writeFile(file, bytes);
    } finally {
      if (!unverifiedFile) await file.close();
    }
  };

  const createXmlFile = async (filePath: string, bytes: Uint8Array, final: boolean) => {
    // 跨周期后只从原句柄取身份。路径空闲时独占重建，仍被占用则由补写流程核对原件。
    if (unverifiedFile) await bindCreatedFile(unverifiedFile, final);
    let file: fs.promises.FileHandle | undefined;
    // 停录前尚未取得原件身份，临时占用只重试一次。仍用 wx，避免接管后来出现的文件。
    let retryBusy = final && !identity;
    while (!file) {
      try {
        file = await fs.promises.open(filePath, "wx");
      } catch (error) {
        const code = (error as { code?: string })?.code;
        if (code === "EEXIST") return false;
        if (!retryBusy || code !== "EBUSY") throw error;
        retryBusy = false;
      }
    }
    await bindCreatedFile(file, final, bytes);
    return true;
  };

  const handleWriteError = async (
    filePath: string,
    bytes: Uint8Array,
    final: boolean,
    error: unknown,
  ) => {
    if (!final) {
      failedWrite = bytes;
      throw error;
    }
    if (!identity || error instanceof XmlFileConflict) throw error;
    await recoverFinalWrite(filePath, persistedBytes, bytes, error, identity);
  };

  const writeFirstBatch = async (requested: string, bytes: Uint8Array, final: boolean) => {
    let displaced = false;
    let filePath = requested;
    let suffix = "";
    const reportPath = () => {
      if (suffix) console.warn("XML 首写路径冲突，另存目标使用同目录下的后缀", suffix);
    };
    for (let index = 0; ; index++) {
      let created: boolean;
      try {
        created = await createXmlFile(filePath, bytes, final);
      } catch (error) {
        if (!final) reportPath();
        await handleWriteError(filePath, bytes, final, error);
        created = true;
      }
      if (created) {
        // 停录首写已含整份 XML，没有后续追加来核对路径。只允许另存一次完整批次。
        if (!final || (await matchesCompletedXml(filePath, identity, bytes.length))) {
          reportPath();
          return;
        }
        if (displaced) throw new XmlFileConflict("XML 另存后文件再次变化");
        displaced = true;
        identity = undefined;
      }
      // 选名后路径可能被抢占。先更新目标，断写补齐和后续追加都跟随新文件。
      suffix = index ? `.recovered_${index}.xml` : ".recovered.xml";
      filePath = requested.replace(/\.xml$/i, "") + suffix;
      savePath = filePath;
    }
  };

  const appendBatch = async (filePath: string, bytes: Uint8Array, final: boolean) => {
    try {
      // 核对和追加共用句柄，避免路径被替换后把消息写进另一份文件。
      const file = await fs.promises.open(filePath, fs.constants.O_WRONLY | fs.constants.O_APPEND);
      try {
        const stat = await file.stat({ bigint: true });
        checkXmlIdentity(stat, identity);
        if (stat.size !== BigInt(persistedBytes)) throw new XmlFileConflict("XML 文件长度已改变");
        await fs.promises.appendFile(file, bytes);
      } finally {
        await file.close();
      }
    } catch (error) {
      return handleWriteError(filePath, bytes, final, error);
    }
    if (final && !(await isAppendComplete(filePath, identity, persistedBytes, bytes.length))) {
      await handleWriteError(filePath, bytes, final, new Error("XML 尾批写入不完整"));
    }
  };

  const writeToFile = async (final = false): Promise<void> => {
    if (savePath === undefined) return;
    // 失败批次可能只写入了半个 UTF-8 字符，不能与新消息合并后重新序列化。
    if (failedWrite) {
      try {
        // 仅首批可从零独占重建。路径被占用时，只有已取得身份的原件才能续写。
        const rebuilt = persistedBytes === 0 && (await createXmlFile(savePath, failedWrite, final));
        if (!rebuilt) {
          if (!identity) throw new XmlFileConflict("XML 首次重试路径已被占用");
          await resumeWrite(savePath, persistedBytes, failedWrite, identity);
        }
      } catch (error) {
        if (!final || !identity || error instanceof XmlFileConflict) throw error;
        // 停录时已没有下一个周期。补写也可能先落盘再报错，核对成功才能写入积压和结束标签。
        await recoverFinalWrite(savePath, persistedBytes, failedWrite, error, identity);
      }
      persistedBytes += failedWrite.length;
      failedWrite = undefined;
      if (!final && !data.pendingMessages.length) return;
    }

    // 用回调插入字面内容，避免标题中的美元符号被 replace 当作替换指令。
    const header = persistedBytes
      ? ""
      : data.header.replace(METADATA_PLACEHOLDER, () => generateMetadataXml(data.meta));
    const content = generateXmlContent(data.meta, data.pendingMessages) + (final ? "</i>" : "");
    const bytes = encoder.encode((header + content).replace(invalidXmlCharacters, ""));
    // 文件头一旦生成，首次写入尚未返回或失败待补写时也只能沿用同一起点。
    startLocked = true;
    data.pendingMessages = [];
    if (persistedBytes === 0) {
      await writeFirstBatch(savePath, bytes, final);
    } else if (bytes.length) {
      await appendBatch(savePath, bytes, final);
    }
    persistedBytes += bytes.length;
  };

  // 磁盘慢时不重叠写入。期间收到的消息由下一次定时写入或停止收尾处理。
  const writePeriodically = () => {
    if (periodicWrite || (!failedWrite && data.pendingMessages.length === 0)) return;
    periodicWrite = writeToFile()
      .catch((error) => console.error("写入XML文件失败:", error))
      .finally(() => {
        periodicWrite = undefined;
      });
  };

  const addMessage: XmlStreamController["addMessage"] = (message) => {
    if (hasCompleted) return;
    // 调用方可能复用消息和发送者。统计、校时与延后写盘都使用入队时的值。
    message = { ...message };
    if (message.sender) message.sender = { ...message.sender };
    // NaN 会清空整场分桶，无穷或误传的微秒值会使收尾遍历海量空桶。
    const current = data.meta.recordStartTimestamp + elapsedMs();
    const limit = current + MAX_EXTRA_SPAN_MS;
    if (!Number.isFinite(message.timestamp) || message.timestamp > limit) {
      // 系统时钟也可能前跳，不能把同一个异常时间重新写回队列。
      const now = Date.now();
      message.timestamp = now <= limit ? now : current;
    }
    if (message.type === "comment") {
      danmaNum += 1;
      trackDanmaBucket(message);
    } else if (message.type === "super_chat") {
      scNum += 1;
    } else if (message.type === "guard") {
      guardNum += 1;
    }
    trackInteractedUser(message);
    data.pendingMessages.push(message);
  };

  const setMeta: XmlStreamController["setMeta"] = async (meta) => {
    if (hasCompleted) return;
    const { recordStartTimestamp: start, ...fields } = meta;
    data.meta = { ...data.meta, ...fields };
    if (startLocked || start === undefined || !Number.isFinite(start)) return;
    if (start === data.meta.recordStartTimestamp) return;

    // 非分段首写前允许校时。已入队消息也须满足原容量限制，只重算时间桶。
    const limit = start + elapsedMs() + MAX_EXTRA_SPAN_MS;
    if (data.pendingMessages.some((message) => message.timestamp > limit)) return;
    data.meta.recordStartTimestamp = start;
    danmaBucketCountMap.clear();
    maxDanmaBucketStart = -1;
    for (const message of data.pendingMessages) {
      if (message.type === "comment") trackDanmaBucket(message);
    }
  };

  const finish: XmlStreamController["flush"] = async (options) => {
    hasCompleted = true;
    clearInterval(writeTimer);

    try {
      // 周期写入会先取走待写消息，须等它结束才能判空。
      await periodicWrite;
      if (options?.skipEmpty && !persistedBytes && !failedWrite && !data.pendingMessages.length) {
        return;
      }
      await writeToFile(true);
      finalWriteSucceeded = true;
    } catch (error) {
      console.error("完成XML文件写入失败:", error);
    } finally {
      // 清理内存
      data.pendingMessages = [];
      failedWrite = undefined;
      interactedUsers.clear();
      danmaBucketCountMap.clear();
      maxDanmaBucketStart = -1;
      danmaNum = 0;
      scNum = 0;
      guardNum = 0;
    }
  };

  const controller: XmlStreamController = {
    data,
    addMessage,
    setMeta,
    flush: (options) => (completion ??= finish(options)),
    getStats,
  };
  return {
    controller,
    // 分段可能在 XML 关闭后继续等待视频归档。只复核成功写完的实际路径，含冲突另存。
    async matchesSavedFile(): Promise<boolean | undefined> {
      if (!finalWriteSucceeded || savePath === undefined) return undefined;
      try {
        return await matchesCompletedXml(savePath, identity, persistedBytes);
      } catch {
        // 文件系统错误可能带有完整路径，交由分段统一报告。
        return false;
      }
    },
    startWriting(path: string) {
      if (!hasCompleted && savePath === undefined) {
        savePath = path;
        writeTimer = setInterval(writePeriodically, 10e3);
      }
      return controller;
    },
  };
}

/**
 * 生成XML内容片段
 */
function generateXmlContent(metadata: XmlStreamData["meta"], messages: Message[]): string {
  const builder = new XMLBuilder({
    ignoreAttributes: false,
    attributeNamePrefix: "@@",
    format: true,
  });

  const comments = messages
    .filter((item) => item.type === "comment")
    .map((ele) => {
      const progress = Math.max((ele.timestamp - metadata.recordStartTimestamp) / 1000, 0);
      const attrs = {
        "@@p": "",
        "@@progress": progress,
        "@@mode": String(ele.mode ?? 1),
        "@@fontsize": String(25),
        "@@color": String(parseInt((ele.color || "#ffffff").replace("#", ""), 16)),
        "@@midHash": String(ele?.sender?.uid),
        "#text": String(ele?.text || ""),
        "@@ctime": String(ele.timestamp),
        "@@pool": String(0),
        "@@weight": String(0),
        "@@user": String(ele.sender?.name),
        "@@uid": String(ele?.sender?.uid),
        "@@timestamp": String(ele.timestamp),
      };
      attrs["@@p"] = [
        attrs["@@progress"],
        attrs["@@mode"],
        attrs["@@fontsize"],
        attrs["@@color"],
        attrs["@@ctime"],
        attrs["@@pool"],
        attrs["@@midHash"],
        attrs["@@uid"],
        attrs["@@weight"],
      ].join(",");
      return pick(attrs, ["@@p", "#text", "@@user", "@@uid", "@@timestamp"]);
    });

  const gifts = messages
    .filter((item) => item.type === "give_gift")
    .map((ele) => {
      const progress = Math.max((ele.timestamp - metadata.recordStartTimestamp) / 1000, 0);
      return {
        "@@ts": progress,
        "@@giftname": String(ele.name),
        "@@giftcount": String(ele.count),
        "@@price": String(ele.price * 1000),
        "@@user": String(ele.sender?.name),
        "@@uid": String(ele?.sender?.uid),
        "@@timestamp": String(ele.timestamp),
      };
    });

  const superChats = messages
    .filter((item) => item.type === "super_chat")
    .map((ele) => {
      const progress = Math.max((ele.timestamp - metadata.recordStartTimestamp) / 1000, 0);
      return {
        "@@ts": progress,
        "@@price": String(ele.price * 1000),
        "#text": String(ele.text),
        "@@user": String(ele.sender?.name),
        "@@uid": String(ele?.sender?.uid),
        "@@timestamp": String(ele.timestamp),
      };
    });

  const guardGift = messages
    .filter((item) => item.type === "guard")
    .map((ele) => {
      const progress = Math.max((ele.timestamp - metadata.recordStartTimestamp) / 1000, 0);
      return {
        "@@ts": progress,
        "@@price": String(ele.price * 1000),
        "@@giftname": String(ele.name),
        "@@giftcount": String(ele.count),
        "@@level": String(ele.level),
        "@@user": String(ele.sender?.name),
        "@@uid": String(ele?.sender?.uid),
        "@@timestamp": String(ele.timestamp),
      };
    });

  // 构建这一批消息的XML片段
  const fragment = {
    d: comments,
    gift: gifts,
    sc: superChats,
    guard: guardGift,
  };

  return builder.build(fragment);
}

// 文件本身不再匹配时，不能按临时写入故障处理。
class XmlFileConflict extends Error {}

type XmlIdentity = { dev: bigint; ino: bigint; birthtimeNs: bigint };

function checkXmlIdentity(current: XmlIdentity, expected: XmlIdentity | undefined) {
  if (
    !expected ||
    current.dev !== expected.dev ||
    current.ino !== expected.ino ||
    current.birthtimeNs !== expected.birthtimeNs
  ) {
    throw new XmlFileConflict("XML 文件已被替换，停止写入");
  }
}

async function matchesCompletedXml(filePath: string, identity: XmlIdentity | undefined, size: number) {
  try {
    const stat = await fs.promises.lstat(filePath, { bigint: true });
    checkXmlIdentity(stat, identity);
    return stat.isFile() && stat.size === BigInt(size);
  } catch (error) {
    if (error instanceof XmlFileConflict || (error as { code?: string })?.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

// 句柄关闭后复核交付路径。只有原件尚在且缺口限于当前批次，才允许按前缀补写。
async function isAppendComplete(
  filePath: string,
  identity: XmlIdentity | undefined,
  offset: number,
  length: number,
) {
  let stat;
  try {
    stat = await fs.promises.lstat(filePath, { bigint: true });
  } catch {
    // 系统错误可能带有完整录制路径。
    throw new XmlFileConflict("XML 追加后无法核对原路径");
  }
  checkXmlIdentity(stat, identity);
  const end = BigInt(offset + length);
  if (!stat.isFile() || stat.size < BigInt(offset) || stat.size > end) {
    throw new XmlFileConflict("XML 收尾时文件类型或长度已改变");
  }
  return stat.size === end;
}

// 收尾不新建文件，也不重放已经核对过的字节。
async function recoverFinalWrite(
  filePath: string,
  offset: number,
  bytes: Uint8Array,
  error: unknown,
  identity: XmlIdentity,
) {
  try {
    await resumeWrite(filePath, offset, bytes, identity, true);
    // 首批由 writeFirstBatch 核对并可整份另存。追加补写完成后只复核，不再重试。
    if (offset > 0 && !(await isAppendComplete(filePath, identity, offset, bytes.length))) {
      throw new XmlFileConflict("XML 补写后尾批仍不完整");
    }
  } catch (recoveryError) {
    throw new AggregateError([error, recoveryError], "XML 写入与恢复均失败");
  }
  console.warn("XML 写入报错，已核对并恢复完整内容", error);
}

async function verifiedBatchLength(
  file: fs.promises.FileHandle,
  offset: number,
  bytes: Uint8Array,
  identity: XmlIdentity,
) {
  const stat = await file.stat({ bigint: true });
  checkXmlIdentity(stat, identity);
  const written = Number(stat.size) - offset;
  if (!stat.isFile() || written < 0 || written > bytes.length) {
    throw new XmlFileConflict("XML 文件类型或长度已改变");
  }
  const chunk = new Uint8Array(Math.min(written, 64 * 1024));
  let checked = 0;
  while (checked < written) {
    const length = Math.min(chunk.length, written - checked);
    const { bytesRead } = await file.read(chunk, 0, length, offset + checked);
    if (!bytesRead) throw new XmlFileConflict("XML 文件读取不完整");
    for (let i = 0; i < bytesRead; i++) {
      if (chunk[i] !== bytes[checked + i]) throw new XmlFileConflict("XML 文件尾部与待写内容不符");
    }
    checked += bytesRead;
  }
  return written;
}

// 写入报错后只检查本批的已写部分。用同一个句柄核对和补写，不截断文件。
async function resumeWrite(
  filePath: string,
  offset: number,
  bytes: Uint8Array,
  identity: XmlIdentity,
  finalRecovery = false,
) {
  const file = await fs.promises.open(filePath, fs.constants.O_RDWR | fs.constants.O_APPEND);
  try {
    let written = await verifiedBatchLength(file, offset, bytes, identity);
    if (written === bytes.length) return;
    const maxAttempts = finalRecovery ? 2 : 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await file.appendFile(bytes.subarray(written));
        return;
      } catch (error) {
        if (!finalRecovery) throw error;
        // 补写也可能先落盘再报错。仅在原件确有进展时再补一次，最后只核对。
        const current = await verifiedBatchLength(file, offset, bytes, identity);
        if (current <= written) throw error;
        const stat = await fs.promises.stat(filePath, { bigint: true });
        checkXmlIdentity(stat, identity);
        if (stat.size !== BigInt(offset + current)) throw new XmlFileConflict("XML 文件长度已改变");
        if (current === bytes.length) return;
        if (attempt === maxAttempts) throw error;
        written = current;
      }
    }
  } finally {
    await file.close();
  }
}

function generateMetadataXml(metadata: XmlStreamData["meta"]): string {
  const builder = new XMLBuilder({
    ignoreAttributes: false,
    attributeNamePrefix: "@@",
    format: true,
  });

  return builder.build({
    metadata: {
      platform: metadata.platform,
      video_start_time: metadata.recordStartTimestamp,
      live_start_time: metadata.liveStartTimestamp,
      room_title: metadata.title,
      user_name: metadata.user_name,
      room_id: metadata.room_id,
    },
  });
}
