import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { setImmediate as nextTurn } from "node:timers/promises";
import { XMLParser, XMLValidator } from "fast-xml-parser";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createPendingXmlController,
  createRecordExtraDataController,
} from "../src/xml_stream_controller";
import { StreamManager } from "../src/downloader/streamManager";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function setup() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tail-"));
  tempDirs.push(dir);
  vi.useFakeTimers({ now: 1_234 });
  const base = path.join(dir, "out");
  const stream = new StreamManager(() => base, false, false, "ffmpeg", "ts");
  const completed = vi.fn();
  stream.on("videoFileCompleted", completed);
  const controller = stream.getExtraDataController()!;
  const add = (text: string) =>
    controller.addMessage({
      type: "comment",
      timestamp: Date.now(),
      text,
      sender: { name: "u", uid: "1" },
    });
  return { dir, stream, controller, completed, add, file: `${base}.xml` };
}

// 等待异步打开、核对或关闭文件，不推动假时钟和弹幕时间轴。
async function waitForIo(ready: () => boolean) {
  const deadline = vi.getRealSystemTime() + 2_000;
  while (!ready()) {
    if (vi.getRealSystemTime() > deadline) throw new Error("等待文件操作超时");
    await nextTurn();
  }
}

// 写入返回时句柄可能仍在关闭，下一轮假时钟须等本批真正结束。
function observeFileCloses() {
  const open = fs.open.bind(fs);
  let closing: Promise<void> | undefined;
  const opens = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await open(...args);
    // 只包装本次打开的句柄，避免长时采样为每次关闭注册一个全局测试桩。
    const close = handle.close.bind(handle);
    handle.close = () => (closing = close());
    return handle;
  });
  return {
    opens,
    async waitForClose() {
      await waitForIo(() => closing !== undefined);
      await closing;
      closing = undefined;
      await nextTurn();
    },
  };
}

async function writeFirstBatch() {
  const { opens, waitForClose } = observeFileCloses();
  try {
    await vi.advanceTimersByTimeAsync(10_000);
    await waitForClose();
    expect(opens).toHaveBeenCalledOnce();
    expect(opens.mock.calls[0][1]).toBe("wx");
    expect((await opens.mock.results[0].value).fd).toBe(-1);
  } finally {
    opens.mockRestore();
  }
}

function barrier() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { gate, release };
}

describe("长时交付审计：入队与读回", () => {
  it("复用消息和发送者时，周期与尾批逐条对应完成统计", async () => {
    const { stream, controller, file, completed } = await setup();
    await stream.handleVideoStarted("frame=1 fps=1");
    const start = Date.now();
    const sender = { name: "a", uid: "1" };
    const message = { type: "comment" as const, text: "first", timestamp: start, sender };
    controller.addMessage(message);
    Object.assign(message, { text: "second", timestamp: start + 9_999 });
    Object.assign(sender, { name: "b", uid: "2" });
    controller.addMessage(message);
    await writeFirstBatch();
    Object.assign(message, { text: "last", timestamp: Date.now() });
    controller.addMessage(message);
    message.text = "unused";
    message.timestamp = NaN;
    sender.name = "unused";
    await stream.handleVideoCompleted();

    const stats = completed.mock.calls[0][0].stats;
    expect(stats.danmaNum).toBe(3);
    expect(stats.uniqMember).toBe(2);
    expect(stats.danmaStats.danmaTimeline.data).toEqual([2, 1]);
    const xml = await fs.readFile(file, "utf8");
    const doc = new XMLParser({ ignoreAttributes: false }).parse(xml).i;
    const rows = doc.d.map((row: Record<string, string>) => [
      row["@_p"].split(",")[0],
      row["@_user"],
      row["@_uid"],
      row["@_timestamp"],
      row["#text"],
    ]);
    expect(rows).toEqual([
      ["0", "a", "1", String(start), "first"],
      ["9.999", "b", "2", String(start + 9_999), "second"],
      ["10", "b", "2", String(start + 10_000), "last"],
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("首写前校时以入队时刻重算，调用方后续改动不能清空时间轴", async () => {
    const { stream, controller, completed, file } = await setup();
    await stream.handleVideoStarted("frame=1 fps=1");
    const message = { type: "comment" as const, timestamp: 10_000, text: "first" };
    controller.addMessage(message);
    message.timestamp = NaN;
    controller.addMessage({ type: "comment", timestamp: 20_000, text: "second" });
    await controller.setMeta({ recordStartTimestamp: 0 });
    await stream.handleVideoCompleted();

    const stats = completed.mock.calls[0][0].stats;
    expect(stats.danmaNum).toBe(2);
    expect(stats.danmaStats.danmaTimeline.data).toEqual([0, 1, 1]);
    const xml = await fs.readFile(file, "utf8");
    expect(xml).toContain('timestamp="10000">first</d>');
    expect(xml).toContain('timestamp="20000">second</d>');
  });

  it("共享发送者与礼物对象被改写时，仍保存各类消息原有字段", async () => {
    const { stream, controller, completed, file } = await setup();
    await stream.handleVideoStarted("frame=1 fps=1");
    const sender = { name: "a", uid: "1" };
    const gift = {
      type: "give_gift" as const,
      name: "flower",
      count: 3,
      price: 2,
      timestamp: Date.now(),
      sender,
    };
    controller.addMessage(gift);
    gift.count = 4;
    sender.name = "b";
    controller.addMessage({ ...gift, type: "guard", level: 2 });
    const sc = { type: "super_chat" as const, text: "sc", price: 1, timestamp: NaN, sender };
    controller.addMessage(Object.freeze(sc));
    sender.name = "unused";
    await stream.handleVideoCompleted();

    expect(sc.timestamp).toBeNaN();
    const doc = new XMLParser({ ignoreAttributes: false }).parse(await fs.readFile(file, "utf8")).i;
    expect(doc.gift).toMatchObject({ "@_user": "a", "@_giftcount": "3" });
    expect(doc.guard).toMatchObject({ "@_user": "b", "@_giftcount": "4", "@_level": "2" });
    expect(doc.sc).toMatchObject({ "@_user": "b", "@_timestamp": "1234" });
    expect(completed.mock.calls[0][0].stats).toMatchObject({ uniqMember: 2, scNum: 1, guardNum: 1 });
  });
});

describe("跨小时校时与资源回收", () => {
  // 普通回归每种校时方式跨一小时，显式开放 GC 时各跨八小时。
  it("非分段文件首写后逐小时更新起点，整点前后 1 ms 的弹幕和分桶仍以文件头为准", async () => {
    const { stream, controller, completed, add, file } = await setup();
    const gc = globalThis.gc;
    const hours = gc ? 24 : 3;
    const { waitForClose } = observeFileCloses();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const first = vi.spyOn(fs, "writeFile");
    const append = vi.spyOn(fs, "appendFile");
    const created = vi.fn();
    stream.on("videoFileCreated", created);
    await stream.handleVideoStarted("frame=1 fps=1");
    const start = Date.now();
    add("first");
    await vi.advanceTimersByTimeAsync(10_000);
    await waitForClose();
    expect(first).toHaveBeenCalledOnce();
    let sampled = vi.getRealSystemTime();
    for (let hour = 1; hour <= hours; hour++) {
      await vi.advanceTimersByTimeAsync(3_600_000 - 10_000);
      const phase = Math.floor(((hour - 1) * 3) / hours);
      const offset = [hour * 125, -hour * 250, hour * 3_600_000][phase];
      await controller.setMeta({ recordStartTimestamp: start + offset, title: `hour-${hour}` });
      for (const delta of [-1, 0, 1]) {
        controller.addMessage({ type: "comment", timestamp: Date.now() + delta, text: "edge" });
      }
      await vi.advanceTimersByTimeAsync(10_000);
      await waitForIo(() => append.mock.calls.length > 0);
      expect(append).toHaveBeenCalledOnce();
      await append.mock.results[0].value;
      await waitForClose();
      append.mockClear();
      expect(controller.data.pendingMessages).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(1);
      expect(error).not.toHaveBeenCalled();

      const xml = await fs.readFile(file, "utf8");
      expect(xml).toContain(`<video_start_time>${start}</video_start_time>`);
      const rows = Array.from(xml.matchAll(/<d p="([^,]+),[^>]*timestamp="(\d+)">edge<\/d>/g));
      expect(rows).toHaveLength(hour * 3);
      const times = rows.slice(-3).map((row) => [Number(row[1]), Number(row[2]) - start]);
      const ms = hour * 3_600_000;
      expect(times).toEqual([-1, 0, 1].map((d) => [(ms + d) / 1000, ms + d]));
      const buckets = controller.getStats().danmaStats.danmaTimeline.data;
      expect(buckets).toHaveLength(hour * 360 + 1);
      expect(buckets.slice(-2)).toEqual([1, 2]);
      expect(buckets.reduce((sum, n) => sum + n, 0)).toBe(hour * 3 + 1);

      if (gc && hour % (hours / 3) === 0) {
        gc();
        const { heapUsed, rss } = globalThis.process.memoryUsage();
        const now = vi.getRealSystemTime();
        const sample = { hour, wallMs: now - sampled, buckets: buckets.length, heapUsed, rss };
        console.info("HOURLY", JSON.stringify(sample));
        sampled = now;
      }
    }
    const expected = controller.getStats();
    await stream.handleVideoCompleted();
    expect(controller.data.meta.title).toBe(`hour-${hours}`);
    expect(created).toHaveBeenCalledOnce();
    expect(completed).toHaveBeenCalledOnce();
    expect(completed.mock.calls[0][0].stats).toEqual(expected);
    expect(controller.getStats().danmaStats.danmaTimeline.data).toEqual([]);
    expect(error).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    const finalXml = await fs.readFile(file, "utf8");
    expect(XMLValidator.validate(finalXml)).toBe(true);
    expect(finalXml.match(/<d p="/g)).toHaveLength(hours * 3 + 1);
    expect(finalXml.match(/<d p="0,[^>]*>first<\/d>/g)).toHaveLength(1);
  }, 30_000);

  it("首写前校正起点时，已到弹幕按新起点重新分桶且不重复计数", async () => {
    const { stream, controller, completed, file } = await setup();
    await stream.handleVideoStarted("frame=1 fps=1");
    for (const timestamp of [10_000, 9_999, 20_000]) {
      controller.addMessage({ type: "comment", timestamp, text: "queued" });
    }
    await controller.setMeta({ recordStartTimestamp: 0 });
    const beforeWrite = controller.getStats();
    await stream.handleVideoCompleted();
    const xml = await fs.readFile(file, "utf8");
    expect(xml).toContain("<video_start_time>0</video_start_time>");
    expect(Array.from(xml.matchAll(/<d p="([^,]+),/g), (m) => Number(m[1]))).toEqual([
      10, 9.999, 20,
    ]);
    expect(beforeWrite.danmaStats.danmaTimeline.data).toEqual([1, 1, 1]);
    expect(beforeWrite.danmaNum).toBe(3);
    expect(completed.mock.calls[0][0].stats).toEqual(beforeWrite);
  });

  it("首次写盘未返回时更新起点，后到消息也要沿用已生成的文件头", async () => {
    const { stream, controller, completed, add, file } = await setup();
    await stream.handleVideoStarted("frame=1 fps=1");
    const pause = barrier();
    const write = fs.writeFile.bind(fs);
    const first = vi.spyOn(fs, "writeFile").mockImplementationOnce(async (target, bytes) => {
      await pause.gate;
      await write(target, bytes);
    });
    add("before");
    await vi.advanceTimersByTimeAsync(10_000);
    await waitForIo(() => first.mock.calls.length > 0);
    await controller.setMeta({ recordStartTimestamp: Date.now() });
    add("during");
    pause.release();
    await stream.handleVideoCompleted();
    expect(first).toHaveBeenCalledOnce();
    const xml = await fs.readFile(file, "utf8");
    expect(xml).toContain("<video_start_time>1234</video_start_time>");
    expect(xml).toMatch(/<d p="10,[^>]*>during<\/d>/);
    expect(completed.mock.calls[0][0].stats.danmaStats.danmaTimeline.data).toEqual([1, 1]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("首写失败待补写时固定原批次的起点，恢复后的消息不回退", async () => {
    const { stream, controller, completed, add, file } = await setup();
    await stream.handleVideoStarted("frame=1 fps=1");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(fs, "writeFile").mockRejectedValueOnce(new Error("synthetic ENOSPC"));
    add("first");
    await vi.advanceTimersByTimeAsync(10_000);
    await controller.setMeta({ recordStartTimestamp: Date.now() });
    add("next");
    await stream.handleVideoCompleted();
    expect(error).toHaveBeenCalledOnce();
    const xml = await fs.readFile(file, "utf8");
    expect(xml).toContain("<video_start_time>1234</video_start_time>");
    expect(Array.from(xml.matchAll(/<d p="([^,]+),/g), (m) => Number(m[1]))).toEqual([0, 10]);
    expect(completed.mock.calls[0][0].stats.danmaStats.danmaTimeline.data).toEqual([1, 1]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([0, 1])("首写前校时沿用分桶容量上限，边界偏移 %i ms", async (extra) => {
    const { stream, controller, file } = await setup();
    await vi.advanceTimersByTimeAsync(2_000);
    const timestamp = 2_000 + 1_000_000 * 10_000 + extra;
    controller.addMessage({ type: "comment", timestamp, text: "pending" });
    await controller.setMeta({ recordStartTimestamp: 0, title: "new" });
    // 首帧前直接收尾，避免为边界测试展开百万个桶。
    await stream.handleVideoCompleted();
    const xml = await fs.readFile(file, "utf8");
    const start = extra ? 1_234 : 0;
    expect(xml).toContain(`<video_start_time>${start}</video_start_time>`);
    expect(xml).toContain("<room_title>new</room_title>");
    expect(xml).toContain(`<d p="${(timestamp - start) / 1000},`);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("首写前多次校时只移动时间桶，末桶可以缩短，四类消息仍只计一次", async () => {
    const { stream, controller, completed, file } = await setup();
    await stream.handleVideoStarted("frame=1 fps=1");
    const timestamp = 21_234;
    const sender = { name: "u", uid: "1" };
    const gift = { timestamp, sender, name: "gift", count: 1, price: 1 };
    controller.addMessage({ type: "comment", timestamp, sender, text: "before" });
    controller.addMessage({ type: "give_gift", ...gift });
    controller.addMessage({ type: "guard", ...gift, level: 1 });
    controller.addMessage({ type: "super_chat", timestamp, sender, text: "sc", price: 1 });
    await controller.setMeta({ recordStartTimestamp: 0 });
    await controller.setMeta({ recordStartTimestamp: 11_235 });
    await controller.setMeta({ recordStartTimestamp: NaN, title: "new" });
    controller.addMessage({ type: "comment", timestamp: 10_000, sender, text: "early" });
    await stream.handleVideoCompleted();

    const xml = await fs.readFile(file, "utf8");
    expect(xml).toContain("<video_start_time>11235</video_start_time>");
    expect(xml).toContain("<room_title>new</room_title>");
    expect(xml).toContain('<d p="9.999,');
    expect(xml).toContain('<d p="0,');
    expect(xml.match(/ts="9\.999"/g)).toHaveLength(3);
    expect(completed.mock.calls[0][0].stats).toEqual({
      danmaNum: 2,
      uniqMember: 1,
      scNum: 1,
      guardNum: 1,
      danmaStats: { danmaTimeline: { interval: 10, data: [2] } },
    });
  });
});

describe("长时稳定性：弹幕时间与分桶", () => {
  // 常规回归模拟 18 分钟。单独传 --execArgv=--expose-gc 时连续模拟 24 小时。
  it("同一文件持续写入，异常时间前后的消息、分桶和完成事件均不遗漏", async () => {
    const { stream, controller, completed, file } = await setup();
    const gc = globalThis.gc;
    const minutes = gc ? 1_440 : 18;
    const { opens, waitForClose } = observeFileCloses();
    const first = vi.spyOn(fs, "writeFile");
    const append = vi.spyOn(fs, "appendFile");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const created = vi.fn();
    stream.on("videoFileCreated", created);
    await stream.handleVideoStarted("frame=1 fps=1");
    const expected: number[] = [];
    const started = Date.now();
    let lastSample = vi.getRealSystemTime();
    for (let i = 0; i < minutes; i++) {
      const phase = Math.floor((3 * i) / minutes);
      const delayed = phase === 2 && i % 2 === 0;
      const time = Date.now() - (delayed ? 10_000 : 0);
      const timestamp = phase === 1 && i % 3 === 0 ? NaN : time;
      controller.addMessage({ type: "comment", timestamp, text: `m${i}` });
      expected.push((time - started) / 1000);
      await vi.advanceTimersByTimeAsync(10_000);
      const write = i === 0 ? first : append;
      await waitForIo(() => write.mock.calls.length > 0);
      expect(write).toHaveBeenCalledOnce();
      await write.mock.results[0].value;
      await waitForClose();
      opens.mockClear();
      write.mockClear(); // 不让测试桩持有已写入的批次
      await vi.advanceTimersByTimeAsync(50_000);
      expect(controller.data.pendingMessages).toHaveLength(0);
      expect(error).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(1);

      if ((i + 1) % (minutes / 3) === 0) {
        const stats = controller.getStats();
        const buckets = stats.danmaStats.danmaTimeline.data;
        expect(stats.danmaNum).toBe(i + 1);
        expect(buckets.reduce((sum, count) => sum + count, 0)).toBe(i + 1);
        expect(expected.every((seconds) => buckets[seconds / 10] === 1)).toBe(true);
        if (gc) {
          gc();
          const { heapUsed, rss } = globalThis.process.memoryUsage();
          const now = vi.getRealSystemTime();
          const sample = {
            minutes: i + 1,
            wallMs: now - lastSample,
            buckets: buckets.length,
            heapUsed,
            rss,
          };
          console.info("STABILITY", JSON.stringify(sample));
          lastSample = now;
        }
      }
    }
    await stream.handleVideoCompleted();
    expect(created).toHaveBeenCalledOnce();
    expect(completed).toHaveBeenCalledOnce();
    expect(completed.mock.calls[0][0].stats.danmaNum).toBe(minutes);
    expect(error).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    const content = await fs.readFile(file, "utf8");
    const rows = [...content.matchAll(/<d p="([^,]+),[^>]*timestamp="(\d+)">m(\d+)<\/d>/g)];
    expect(rows).toHaveLength(minutes);
    expect(
      rows.every(
        (row, i) =>
          Number(row[1]) === expected[i] &&
          Number(row[2]) === started + expected[i] * 1000 &&
          Number(row[3]) === i,
      ),
    ).toBe(true);
    expect(content.endsWith("</i>")).toBe(true);
  }, 30_000);

  it("仅拦截超出额外容量的时间，已经过的录制时间不占用余量", async () => {
    const { stream, controller, file } = await setup();
    await vi.advanceTimersByTimeAsync(20_000);
    const last = Date.now() + 1_000_000 * 10_000;
    controller.addMessage({ type: "comment", timestamp: last, text: "edge" });
    controller.addMessage({ type: "comment", timestamp: last + 1, text: "overflow" });
    // 首帧前收尾只读回 XML，无需为边界测试分配百万个桶。
    await stream.handleVideoCompleted();
    const content = await fs.readFile(file, "utf8");
    expect(content).toContain(`timestamp="${last}">edge</d>`);
    expect(content).toContain('timestamp="21234">overflow</d>');
  });

  it("无效的分段起点只在收到通知时回退一次，等待文件名期间的时间仍可统计", async () => {
    vi.useFakeTimers({ now: 1_234 });
    const { controller } = createPendingXmlController(NaN);
    await vi.advanceTimersByTimeAsync(10_000);
    await controller.setMeta({ recordStartTimestamp: 0 });
    controller.addMessage({ type: "comment", timestamp: Date.now(), text: "pending" });
    expect(controller.data.meta.recordStartTimestamp).toBe(1_234);
    expect(controller.getStats().danmaStats.danmaTimeline.data).toEqual([0, 1]);
    await controller.flush({ skipEmpty: true });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("系统时间大幅前跳时异常消息按实际经过时间回退，不能把时间轴撑到新日期", async () => {
    const { stream, controller, file } = await setup();
    await vi.advanceTimersByTimeAsync(2_000);
    vi.setSystemTime(1_750_000_000_000);
    vi.spyOn(performance, "now").mockReturnValue(2_000.75);
    controller.addMessage({ type: "comment", text: "clock", timestamp: Date.now() });
    await stream.handleVideoCompleted();
    expect(await fs.readFile(file, "utf8")).toMatch(/<d p="2,[^>]*timestamp="3234">clock<\/d>/);
  });

  it("起点更新无效时保留原起点，四类消息缺少有效时间仍按接收时刻写入", async () => {
    const { stream, controller, completed, file } = await setup();
    await stream.handleVideoStarted("frame=1 fps=1");
    await controller.setMeta({ recordStartTimestamp: NaN, title: "updated" });
    await vi.advanceTimersByTimeAsync(1_500);
    const gift = { timestamp: NaN, name: "gift", count: 1, price: 1 };
    controller.addMessage({ type: "comment", text: "start", timestamp: NaN });
    controller.addMessage({ type: "give_gift", ...gift });
    controller.addMessage({ type: "guard", ...gift, level: 1 });
    controller.addMessage({ type: "super_chat", text: "sc", price: 1, timestamp: NaN });
    await stream.handleVideoCompleted();
    const content = await fs.readFile(file, "utf8");
    expect(content).toContain("<video_start_time>1234</video_start_time>");
    expect(content).toContain("<room_title>updated</room_title>");
    expect(content.match(/timestamp="2734"/g)).toHaveLength(4);
    expect(content.match(/ts="1\.5"/g)).toHaveLength(3);
    expect(content).toContain('<d p="1.5,');
    expect(completed.mock.calls[0][0].stats.danmaStats.danmaTimeline.data).toEqual([1]);
  });

  it("合法的跨日稀疏消息、段前时间及乱序补到仍按原值分桶", async () => {
    const { stream, controller, completed, file } = await setup();
    await stream.handleVideoStarted("frame=1 fps=1");
    for (const timestamp of [86_401_234, 0, 11_234]) {
      controller.addMessage({ type: "comment", text: "valid", timestamp });
    }
    await stream.handleVideoCompleted();
    const buckets = completed.mock.calls[0][0].stats.danmaStats.danmaTimeline.data;
    expect(buckets).toHaveLength(8_641);
    expect([buckets[0], buckets[1], buckets.at(-1)]).toEqual([1, 1, 1]);
    const content = await fs.readFile(file, "utf8");
    expect(content).toMatch(/<d p="86400,[^>]*timestamp="86401234"/);
    expect(content).toMatch(/<d p="0,[^>]*timestamp="0"/);
    expect(content).toMatch(/<d p="10,[^>]*timestamp="11234"/);
  });

  it("中途一条 NaN 不能清空整场的分桶，写入和完成事件使用同一接收时间", async () => {
    const { stream, controller, completed, add, file } = await setup();
    await stream.handleVideoStarted("frame=1 fps=1");
    add("before");
    await writeFirstBatch();
    const invalid = { type: "comment" as const, text: "during", timestamp: NaN };
    controller.addMessage(invalid);
    await vi.advanceTimersByTimeAsync(10_000);
    add("after");
    await stream.handleVideoCompleted();

    const stats = completed.mock.calls[0][0].stats;
    expect(stats.danmaNum).toBe(3);
    expect(stats.danmaStats.danmaTimeline.data).toEqual([1, 1, 1]);
    expect(await fs.readFile(file, "utf8")).toMatch(/<d p="10,[^>]*timestamp="11234">during<\/d>/);
    expect(invalid.timestamp).toBeNaN();
    expect(vi.getTimerCount()).toBe(0);
  });

  // 首帧前收尾不展开稠密时间轴，旧版遇到无穷或微秒误传时也能安全运行此测试。
  it.each([Infinity, -Infinity, 1_750_000_010_000_000, Number.MAX_VALUE])(
    "首帧前的异常时间 %s 不应进入 XML",
    async (timestamp) => {
      const { stream, controller, file } = await setup();
      await vi.advanceTimersByTimeAsync(12_345);
      controller.addMessage({ type: "comment", text: "sample", timestamp });
      await stream.handleVideoCompleted();
      expect(await fs.readFile(file, "utf8")).toMatch(
        /<d p="12\.345,[^>]*timestamp="13579">sample<\/d>/,
      );
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});

describe("合成素材生命周期 XML 读回", () => {
  const parse = (xml: string) => {
    expect(XMLValidator.validate(xml)).toBe(true);
    return new XMLParser({ ignoreAttributes: false, parseTagValue: false }).parse(xml).i;
  };

  it.each(["费用 $$10", "开场 $& 尾", "标记 $` 结束", "保留 & <光> 🎵"])(
    "原样交付元数据 %s",
    async (title) => {
      const { stream, controller, add, file } = await setup();
      await controller.setMeta({ title, user_name: title });
      add("正文");
      await stream.handleVideoCompleted();
      const doc = parse(await fs.readFile(file, "utf8"));
      expect(doc.metadata.room_title).toBe(title);
      expect(doc.metadata.user_name).toBe(title);
      expect(doc.d["#text"]).toBe("正文");
    },
  );

  it("元数据在表情中途断写，恢复后标题和两批弹幕仍可解析", async () => {
    const { stream, controller, add, file } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const write = fs.writeFile.bind(fs);
    const writes = vi.spyOn(fs, "writeFile").mockImplementationOnce(async (target, bytes) => {
      if (!(bytes instanceof Uint8Array)) throw new Error("预期 XML 字节");
      const start = bytes.indexOf(0xf0);
      if (start < 0) throw new Error("缺少四字节字符");
      await write(target, bytes.subarray(0, start + 2));
      throw new Error("synthetic interrupted write");
    });
    await controller.setMeta({ title: "开$&\u0001🎵场" });
    add("前\u000b半");
    await vi.advanceTimersByTimeAsync(10_000);
    await waitForIo(() => error.mock.calls.length > 0);
    await expect(writes.mock.results[0].value).rejects.toThrow("synthetic interrupted write");
    add("后半");
    await stream.handleVideoCompleted();
    const doc = parse(await fs.readFile(file, "utf8"));
    expect(doc.metadata.room_title).toBe("开$&🎵场");
    expect(doc.d.map((row) => row["#text"])).toEqual(["前半", "后半"]);
    expect(error).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([false, true])("仅去掉 XML 1.0 禁用字符，周期写入=%s", async (periodic) => {
    const { stream, controller, file } = await setup();
    const timestamp = Date.now();
    const sender = { name: "用\u000b户", uid: "1" };
    await controller.setMeta({ title: "开\u0001场🎵" });
    controller.addMessage({ type: "comment", timestamp, text: "甲\0乙\t丙\n丁", sender });
    controller.addMessage({ type: "give_gift", name: "花\ufffe束", count: 1, price: 1, timestamp });
    if (periodic) await vi.advanceTimersByTimeAsync(10_000);
    controller.addMessage({ type: "super_chat", text: "尾\u001f声", price: 1, timestamp });
    controller.addMessage({
      type: "guard",
      name: "船\uffff员",
      count: 1,
      price: 1,
      level: 1,
      timestamp,
    });
    await stream.handleVideoCompleted();
    const doc = parse(await fs.readFile(file, "utf8"));
    expect(doc.metadata.room_title).toBe("开场🎵");
    expect(doc.d["#text"]).toBe("甲乙\t丙\n丁");
    expect(doc.d["@_user"]).toBe("用户");
    expect(doc.gift["@_giftname"]).toBe("花束");
    expect(doc.sc["#text"]).toBe("尾声");
    expect(doc.guard["@_giftname"]).toBe("船员");
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("弹幕时间轴随切段重置", () => {
  async function parts(
    type: "ffmpeg" | "mesio" | "bililive" = "ffmpeg",
    onUpdateLiveInfo = async () => ({}),
    baseName = (time: number) => String(time),
  ) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "timeline-"));
    tempDirs.push(dir);
    vi.useFakeTimers({ now: 100_000 });
    const ext = type === "ffmpeg" ? "ts" : "flv";
    const stream = new StreamManager(
      ({ startTime }) => path.join(dir, baseName(startTime)),
      true,
      false,
      type,
      ext,
      { onUpdateLiveInfo },
    );
    const completed = vi.fn();
    stream.on("videoFileCompleted", completed);
    const raw = (name: string) => path.join(dir, `${name}.${ext}`);
    for (const name of ["a", "b", "c"]) await fs.writeFile(raw(name), name);
    const line = (name: string) => {
      if (type === "ffmpeg") return `Opening '${raw(name)}' for writing`;
      if (type === "bililive") return `创建录制文件 '${raw(name)}'`;
      return `Opening segment path=${raw(name)}`;
    };
    const start = (name: string) => stream.handleVideoStarted(line(name));
    const add = (text: string, timestamp = Date.now()) =>
      stream.getExtraDataController()?.addMessage({ type: "comment", text, timestamp });
    const xml = (startTime: number) => fs.readFile(path.join(dir, `${startTime}.xml`), "utf8");
    const buckets = () =>
      completed.mock.calls.map(([file]) => file.stats.danmaStats.danmaTimeline.data);
    return { stream, start, add, xml, buckets };
  }

  it.each(["ffmpeg", "bililive", "mesio"] as const)(
    "%s 标题延迟后仍以每段开始时刻计算进度和十秒分桶",
    async (type) => {
      const { stream, start, add, xml, buckets } = await parts(type, async () => {
        vi.setSystemTime(Date.now() + 4_000);
        return {};
      });
      vi.setSystemTime(101_000);
      await start("a");
      add("first");
      vi.setSystemTime(130_000);
      await start("b");
      add("second");
      add("edge", 140_000);
      await stream.handleVideoCompleted();
      const a = await xml(100_000);
      const b = await xml(130_000);
      expect([a, b].map((s) => Number(s.match(/<video_start_time>(\d+)/)?.[1]))).toEqual([
        100_000, 130_000,
      ]);
      expect(a).toContain('<d p="5,');
      expect(b).toContain('<d p="4,');
      expect(b).toContain('<d p="10,');
      expect(buckets()).toEqual([[1], [1, 1]]);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["ffmpeg", "bililive", "mesio"] as const)(
    "%s 分段收尾目标被占用，保留原件并按源路径完成，下一段照常归档",
    async (type) => {
      const { stream, start, add, xml, buckets } = await parts(type);
      const ext = type === "ffmpeg" ? "ts" : "flv";
      const target = `${stream.recordSavePath}.${ext}`;
      const dir = path.dirname(target);
      const raw = path.join(dir, `a.${ext}`);
      const completed: string[] = [];
      const errors: string[] = [];
      stream.on("videoFileCompleted", ({ filename }) => completed.push(filename));
      stream.on("DebugLog", ({ type, text }) => {
        if (type === "error") errors.push(text);
      });
      await start("a");
      add("第一段");
      await fs.writeFile(target, "keep", { flag: "wx" });
      vi.setSystemTime(130_000);
      await start("b");
      add("第二段");
      await Promise.all([stream.handleVideoCompleted(), stream.handleVideoCompleted()]);

      expect(await fs.readFile(target, "utf8")).toBe("keep");
      expect(completed).toEqual([raw, path.join(dir, `130000.${ext}`)]);
      const videos = await Promise.all(completed.map((name) => fs.readFile(name, "utf8")));
      expect(videos).toEqual(["a", "b"]);
      expect(await xml(100_000)).toContain(">第一段</d>");
      expect(await xml(130_000)).toContain(">第二段</d>");
      expect(buckets()).toEqual([[1], [1]]);
      expect(errors).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([
    ["ffmpeg", false],
    ["bililive", false],
    ["mesio", false],
    ["ffmpeg", true],
  ] as const)(
    "%s 分段已移动后读取身份失败，不得再次归档或交付旧源路径，源路径被复用=%s",
    async (type, reuse) => {
      const { stream, start, add, xml, buckets } = await parts(type);
      const ext = type === "ffmpeg" ? "ts" : "flv";
      const target = `${stream.recordSavePath}.${ext}`;
      const raw = path.join(path.dirname(target), `a.${ext}`);
      const saved = `${target}.saved`;
      const events: string[] = [];
      const completed: string[] = [];
      stream.on("DebugLog", ({ type, text }) => {
        if (type === "error") events.push(text);
      });
      stream.on("videoFileCompleted", ({ filename }) => {
        completed.push(filename);
        events.push("completed");
      });
      await start("a");
      add("收尾");
      const move = fs.rename.bind(fs);
      const rename = vi.spyOn(fs, "rename");
      const lstat = fs.lstat.bind(fs);
      let injected = false;
      vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
        if (args[0] === target && rename.mock.calls.length > 0 && !injected) {
          if (reuse) {
            await move(target, saved);
            await fs.writeFile(raw, "new", { flag: "wx" });
          }
          injected = true;
          throw Object.assign(new Error(`synthetic EACCES ${target}`), { code: "EACCES" });
        }
        return lstat(...args);
      });

      const stop = Promise.all([stream.handleVideoCompleted(), stream.handleVideoCompleted()]);
      await waitForIo(() => completed.length > 0 || (injected && vi.getTimerCount() > 0));
      await vi.advanceTimersByTimeAsync(1_000);
      await stop;

      expect(injected).toBe(true);
      expect(await fs.readFile(reuse ? saved : target, "utf8")).toBe("a");
      if (reuse) {
        // 旧任务不能把新录制的文件搬回空出的归档位置。
        expect(await fs.readFile(raw, "utf8")).toBe("new");
        await expect(fs.lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        await expect(fs.lstat(raw)).rejects.toMatchObject({ code: "ENOENT" });
      }
      expect(rename).toHaveBeenCalledExactlyOnceWith(raw, target);
      expect(completed).toEqual([target]);
      expect(events).toEqual([expect.stringContaining("视频"), "completed"]);
      expect(events[0]).not.toContain(path.dirname(target));
      expect(events[0]).not.toContain(path.basename(target));
      const content = await xml(100_000);
      expect(XMLValidator.validate(content)).toBe(true);
      expect(content.match(/>收尾<\/d>/g)).toHaveLength(1);
      expect(buckets()).toEqual([[1]]);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([
    ["ffmpeg", "替换"],
    ["bililive", "替换"],
    ["mesio", "替换"],
    ["ffmpeg", "续写"],
    ["ffmpeg", "归位"],
  ] as const)("%s 分段重试前源路径发生%s，不能移动其他录制", async (type, mode) => {
    const { stream, start, add, xml, buckets } = await parts(type);
    const ext = type === "ffmpeg" ? "ts" : "flv";
    const dir = path.dirname(stream.recordSavePath);
    const raw = path.join(dir, `a.${ext}`);
    const target = `${stream.recordSavePath}.${ext}`;
    const next = path.join(dir, `130000.${ext}`);
    const saved = `${raw}.saved`;
    const completed: string[] = [];
    const events: string[] = [];
    stream.on("DebugLog", ({ type, text }) => {
      if (type === "error") events.push(text);
    });
    stream.on("videoFileCompleted", ({ filename }) => {
      completed.push(filename);
      events.push("completed");
    });
    await start("a");
    add("第一段");
    const move = fs.rename.bind(fs);
    const busy = Object.assign(new Error("busy"), { code: "EBUSY" });
    const rename = vi.spyOn(fs, "rename").mockRejectedValueOnce(busy);
    vi.setSystemTime(130_000);
    const cutting = start("b");
    add("第二段");
    const stop = Promise.all([cutting, stream.handleVideoCompleted(), stream.handleVideoCompleted()]);
    await waitForIo(() => rename.mock.calls.length === 1 && vi.getTimerCount() === 1);
    if (mode === "续写") {
      await fs.appendFile(raw, "+");
    } else {
      await move(raw, saved);
      if (mode === "归位") await move(saved, raw);
      else await fs.writeFile(raw, "x", { flag: "wx" });
    }
    await vi.advanceTimersByTimeAsync(999);
    expect(completed).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await stop;

    if (mode === "替换") {
      expect(await fs.readFile(saved, "utf8")).toBe("a");
      expect(rename.mock.calls.filter(([from]) => from === raw)).toHaveLength(1);
      expect(await fs.readFile(raw, "utf8")).toBe("x");
      await expect(fs.lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
      expect(events).toEqual([expect.stringContaining("源文件"), "completed", "completed"]);
      expect(events[0]).not.toContain(dir);
    } else {
      expect(await fs.readFile(target, "utf8")).toBe(mode === "续写" ? "a+" : "a");
      expect(events).toEqual(["completed", "completed"]);
    }
    expect(completed).toEqual([target, next]);
    expect(await fs.readFile(next, "utf8")).toBe("b");
    expect(await xml(100_000)).toContain(">第一段</d>");
    expect(await xml(130_000)).toContain(">第二段</d>");
    expect(buckets()).toEqual([[1], [1]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("分段收尾重试前目标被占用，不能覆盖或把占用者当作完成文件", async () => {
    const { stream, start } = await parts();
    await start("a");
    const target = `${stream.recordSavePath}.ts`;
    const completed = vi.fn();
    stream.on("videoFileCompleted", completed);
    const rename = vi.spyOn(fs, "rename").mockRejectedValueOnce(new Error("synthetic busy"));
    const stop = stream.handleVideoCompleted();
    await vi.waitFor(() => {
      expect(rename).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(1);
    });
    await fs.writeFile(target, "keep", { flag: "wx" });
    await vi.advanceTimersByTimeAsync(1_000);
    await stop;

    expect(await fs.readFile(target, "utf8")).toBe("keep");
    expect(rename).toHaveBeenCalledOnce();
    expect(completed.mock.calls[0][0].filename).toBe(path.join(path.dirname(target), "a.ts"));
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["ffmpeg", "移走"],
    ["ffmpeg", "替换"],
    ["bililive", "移走"],
    ["bililive", "替换"],
    ["mesio", "移走"],
    ["mesio", "替换"],
  ] as const)(
    "%s 视频已归档但 XML 仍在收尾时，视频被%s必须报错",
    async (type, mode) => {
      const { stream, start, add, xml } = await parts(type);
      const ext = type === "ffmpeg" ? "ts" : "flv";
      await start("a");
      add("首批");
      await writeFirstBatch();
      add("尾批");

      const append = fs.appendFile.bind(fs);
      const appendGate = barrier();
      const appends = vi.spyOn(fs, "appendFile").mockImplementationOnce(async (...args) => {
        await appendGate.gate;
        return append(...args);
      });
      const rename = fs.rename.bind(fs);
      const renamed = barrier();
      const renameSpy = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
        const result = await rename(from, to);
        if (from === path.join(path.dirname(stream.recordSavePath), `a.${ext}`)) renamed.release();
        return result;
      });
      const errors: string[] = [];
      const events: string[] = [];
      stream.on("DebugLog", ({ type, text }) => {
        if (type === "error") {
          errors.push(text);
          events.push("error");
        }
      });
      stream.on("videoFileCompleted", () => events.push("completed"));

      const stopping = stream.handleVideoCompleted();
      await renamed.gate;
      await waitForIo(() => appends.mock.calls.length === 1);
      const video = `${stream.recordSavePath}.${ext}`;
      const moved = `${video}.moved`;
      await rename(video, moved);
      if (mode === "替换") await fs.writeFile(video, "replacement", { flag: "wx" });
      appendGate.release();
      await stopping;

      expect(await fs.readFile(moved, "utf8")).toBe("a");
      if (mode === "替换") expect(await fs.readFile(video, "utf8")).toBe("replacement");
      expect(await xml(100_000)).toContain(">首批</d>");
      expect(await xml(100_000)).toContain(">尾批</d>");
      expect(errors).toEqual([expect.stringContaining("视频")]);
      expect(events).toEqual(["error", "completed"]);
      expect(errors[0]).not.toContain(path.dirname(video));
      expect(vi.getTimerCount()).toBe(0);
      expect(renameSpy).toHaveBeenCalledOnce();
    },
  );

  it.each(["ffmpeg", "bililive", "mesio"] as const)(
    "%s 视频归档后等长原位改写必须报告完整性失败",
    async (type) => {
      const { stream, start, add, xml } = await parts(type);
      const ext = type === "ffmpeg" ? "ts" : "flv";
      await start("a");
      add("首批");
      await writeFirstBatch();
      add("尾批");

      const append = fs.appendFile.bind(fs);
      const appendGate = barrier();
      const appends = vi.spyOn(fs, "appendFile").mockImplementationOnce(async (...args) => {
        await appendGate.gate;
        return append(...args);
      });
      const rename = fs.rename.bind(fs);
      const renamed = barrier();
      vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
        const result = await rename(from, to);
        if (from === path.join(path.dirname(stream.recordSavePath), `a.${ext}`)) renamed.release();
        return result;
      });
      const errors: string[] = [];
      const events: string[] = [];
      stream.on("DebugLog", ({ type, text }) => {
        if (type === "error") {
          errors.push(text);
          events.push("error");
        }
      });
      stream.on("videoFileCompleted", () => events.push("completed"));

      const stopping = stream.handleVideoCompleted();
      await renamed.gate;
      await waitForIo(() => appends.mock.calls.length === 1);
      const video = `${stream.recordSavePath}.${ext}`;
      const size = (await fs.stat(video)).size;
      await fs.writeFile(video, Buffer.alloc(size, 0x62), { flag: "r+" });
      appendGate.release();
      await stopping;

      expect((await fs.stat(video)).size).toBe(size);
      expect((await fs.readFile(video)).equals(Buffer.alloc(size, 0x62))).toBe(true);
      expect(await xml(100_000)).toContain(">首批</d>");
      expect(await xml(100_000)).toContain(">尾批</d>");
      expect(errors).toEqual([expect.stringContaining("视频")]);
      expect(events).toEqual(["error", "completed"]);
      expect(errors[0]).not.toContain(path.dirname(video));
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("视频归档后修改时间被恢复，仍须报告原位改写", async () => {
    const { stream, start, add, xml } = await parts();
    await start("a");
    add("首批");
    await writeFirstBatch();
    add("尾批");

    const video = `${stream.recordSavePath}.ts`;
    const append = fs.appendFile.bind(fs);
    const appendGate = barrier();
    const appends = vi.spyOn(fs, "appendFile").mockImplementationOnce(async (...args) => {
      await appendGate.gate;
      return append(...args);
    });
    const originalLstat = fs.lstat.bind(fs);
    let videoLstatCount = 0;
    let archivedMtime: bigint | undefined;
    let archivedCtime: bigint | undefined;
    let changedCtime: bigint | undefined;
    vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
      const stat = await originalLstat(...args);
      if (args[0] !== video) return stat;
      videoLstatCount++;
      if (videoLstatCount === 2) {
        archivedMtime = stat.mtimeNs;
        archivedCtime = stat.ctimeNs;
      } else if (videoLstatCount === 3 && archivedMtime !== undefined) {
        changedCtime = stat.ctimeNs;
        Object.assign(stat, { mtimeNs: archivedMtime });
      }
      return stat;
    });
    const errors: string[] = [];
    const events: string[] = [];
    stream.on("DebugLog", ({ type, text }) => {
      if (type === "error") {
        errors.push(text);
        events.push("error");
      }
    });
    stream.on("videoFileCompleted", () => events.push("completed"));

    const stopping = stream.handleVideoCompleted();
    try {
      await waitForIo(() => appends.mock.calls.length === 1 && archivedCtime !== undefined);
      // Windows 同一时钟刻度内的改写可能不改变 ctime，先构造可区分的真实属性。
      const bytes = Buffer.alloc((await fs.stat(video)).size, 0x63);
      const deadline = vi.getRealSystemTime() + 2_000;
      do {
        await fs.writeFile(video, bytes, { flag: "r+" });
        if (vi.getRealSystemTime() > deadline) throw new Error("等待文件变更时间更新超时");
      } while ((await fs.stat(video, { bigint: true })).ctimeNs === archivedCtime);
      expect(await fs.readFile(video)).toEqual(bytes);
    } finally {
      appendGate.release();
      await stopping;
    }

    expect(videoLstatCount).toBe(3);
    expect(changedCtime).toBeDefined();
    expect(changedCtime).not.toBe(archivedCtime);
    expect(await xml(100_000)).toContain(">首批</d>");
    expect(await xml(100_000)).toContain(">尾批</d>");
    expect(errors).toEqual([expect.stringContaining("视频")]);
    expect(events).toEqual(["error", "completed"]);
    expect(errors[0]).not.toContain(path.dirname(video));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("分段收尾遇到已有空文件，不能将它当作自己的占位文件", async () => {
    const { stream, start } = await parts();
    await start("a");
    const target = `${stream.recordSavePath}.ts`;
    await fs.writeFile(target, "", { flag: "wx" });
    await stream.handleVideoCompleted();
    expect((await fs.stat(target)).size).toBe(0);
    expect(await fs.readFile(path.join(path.dirname(target), "a.ts"), "utf8")).toBe("a");
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["改写", "换成另一空文件"])("分段收尾失败时占位已被%s，禁止清理或重试覆盖", async (mode) => {
    const { stream, start } = await parts();
    await start("a");
    const target = `${stream.recordSavePath}.ts`;
    const completed = vi.fn();
    stream.on("videoFileCompleted", completed);
    const move = fs.rename.bind(fs);
    const unlink = vi.spyOn(fs, "unlink");
    const rename = vi.spyOn(fs, "rename").mockImplementationOnce(async () => {
      if (mode === "改写") {
        await fs.writeFile(target, "keep", { flag: "r+" });
      } else {
        await move(target, `${target}.parked`);
        await fs.writeFile(target, "", { flag: "wx" });
      }
      throw new Error("synthetic busy");
    });
    await stream.handleVideoCompleted();

    expect(rename).toHaveBeenCalledOnce();
    expect(unlink).not.toHaveBeenCalled();
    expect(await fs.readFile(target, "utf8")).toBe(mode === "改写" ? "keep" : "");
    expect(completed.mock.calls[0][0].filename).toBe(path.join(path.dirname(target), "a.ts"));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("分段收尾归档瞬间阻止并发独占创建，完成前占位句柄已关闭", async () => {
    const { stream, start } = await parts();
    await start("a");
    const target = `${stream.recordSavePath}.ts`;
    const opens = vi.spyOn(fs, "open");
    const move = fs.rename.bind(fs);
    let conflict: unknown;
    vi.spyOn(fs, "rename").mockImplementationOnce(async (from, to) => {
      try {
        await fs.writeFile(target, "keep", { flag: "wx" });
      } catch (error) {
        conflict = error;
      }
      return move(from, to);
    });
    await stream.handleVideoCompleted();

    expect(conflict).toMatchObject({ code: "EEXIST" });
    expect(opens.mock.calls.filter(([name]) => name === target)).toEqual([[target, "wx"]]);
    for (const result of opens.mock.results) expect((await result.value).fd).toBe(-1);
    expect(await fs.readFile(target, "utf8")).toBe("a");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("XML 首写路径冲突仅影响当前段，下一段沿用正常名称和起点", async () => {
    const { stream, start, add, xml, buckets } = await parts();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await start("a");
    const base = stream.recordSavePath;
    await fs.writeFile(`${base}.xml`, "保留", { flag: "wx" });
    add("甲", 101_000);
    vi.setSystemTime(130_000);
    await start("b");
    add("乙", 132_000);
    await stream.handleVideoCompleted();

    expect(await xml(100_000)).toBe("保留");
    const first = await fs.readFile(`${base}.recovered.xml`, "utf8");
    const next = await xml(130_000);
    expect(first).toMatch(/<d p="1,[^>]*>甲<\/d>/);
    expect(next).toMatch(/<d p="2,[^>]*>乙<\/d>/);
    expect(buckets()).toEqual([[1], [1]]);
    expect(warn).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["ffmpeg", "等长异文"],
    ["bililive", "逐字相同的副本"],
    ["mesio", "移走"],
  ] as const)("%s 分段交付复核：重命名重试期间 XML 被%s", async (type, change) => {
    const { stream, start, add, xml, buckets } = await parts(type);
    const file = `${stream.recordSavePath}.xml`;
    const moved = `${file}.moved`;
    const events: string[] = [];
    const errors: string[] = [];
    stream.on("DebugLog", ({ type, text }) => {
      if (type === "error") {
        errors.push(text);
        events.push("error");
      }
    });
    stream.on("videoFileCompleted", ({ filename }) => events.push(path.basename(filename)));
    await start("a");
    const old = stream.getExtraDataController()!;
    add("甲");
    const move = fs.rename.bind(fs);
    const rename = vi.spyOn(fs, "rename").mockRejectedValueOnce(new Error("synthetic busy"));
    vi.setSystemTime(130_000);
    const next = start("b");
    add("乙");
    await waitForIo(() => rename.mock.calls.length === 1 && vi.getTimerCount() === 1);
    // 旧段已在收尾，等待同一个 flush，确保改动发生在 XML 关闭和重命名重试之间。
    await old.flush();
    const original = await xml(100_000);
    expect(XMLValidator.validate(original)).toBe(true);
    expect(original).toContain(">甲</d>");
    await move(file, moved);
    const replacement = change === "等长异文" ? original.replace(">甲</d>", ">丙</d>") : original;
    if (change !== "移走") await fs.writeFile(file, replacement, { flag: "wx" });
    await vi.advanceTimersByTimeAsync(999);
    expect(events).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await next;
    await Promise.all([stream.handleVideoCompleted(), stream.handleVideoCompleted()]);

    expect(await fs.readFile(moved, "utf8")).toBe(original);
    if (change === "移走") await expect(xml(100_000)).rejects.toMatchObject({ code: "ENOENT" });
    else expect(await xml(100_000)).toBe(replacement);
    expect(await xml(130_000)).toMatch(/<d p="0,[^>]*>乙<\/d>/);
    expect(buckets()).toEqual([[1], [1]]);
    expect(rename).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
    const ext = type === "ffmpeg" ? "ts" : "flv";
    expect(events).toEqual(["error", `100000.${ext}`, `130000.${ext}`]);
    expect(errors[0]).toContain("XML");
    expect(errors[0]).not.toContain(path.dirname(file));
  });

  it.each(["原件不变", "原件归位", "截短", "增长", "另存件被替换"])(
    "分段交付复核：周期写入后等待视频归档，%s",
    async (mode) => {
      const { stream, start, add, buckets } = await parts();
      const requested = `${stream.recordSavePath}.xml`;
      const recovered = mode === "另存件被替换" || mode === "原件不变";
      const file = recovered ? `${stream.recordSavePath}.recovered.xml` : requested;
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const errors: string[] = [];
      stream.on("DebugLog", ({ type, text }) => {
        if (type === "error") errors.push(text);
      });
      await start("a");
      if (recovered) await fs.writeFile(requested, "保留", { flag: "wx" });
      const old = stream.getExtraDataController()!;
      add("首批");
      await vi.advanceTimersByTimeAsync(10_000);
      add("尾批");
      const move = fs.rename.bind(fs);
      const pause = barrier();
      const rename = vi.spyOn(fs, "rename").mockImplementationOnce(async (from, to) => {
        await pause.gate;
        return move(from, to);
      });
      const stop = stream.handleVideoCompleted();
      let expected: string;
      try {
        await waitForIo(() => rename.mock.calls.length === 1);
        await old.flush();
        const original = await fs.readFile(file);
        expected = original.toString();
        expect(XMLValidator.validate(expected)).toBe(true);
        expect(expected.match(/(首|尾)批/g)).toEqual(["首批", "尾批"]);
        if (mode === "截短") {
          expected = expected.slice(0, -1);
          await fs.truncate(file, original.length - 1);
        } else if (mode === "增长") {
          expected += "x";
          await fs.appendFile(file, "x");
        } else if (mode === "另存件被替换" || mode === "原件归位") {
          await move(file, `${file}.moved`);
          if (mode === "原件归位") await move(`${file}.moved`, file);
          else await fs.writeFile(file, original, { flag: "wx" });
        }
        expect(buckets()).toEqual([]);
      } finally {
        pause.release();
        await Promise.all([stop, stream.handleVideoCompleted()]);
      }

      expect(await fs.readFile(file, "utf8")).toBe(expected);
      if (recovered) expect(await fs.readFile(requested, "utf8")).toBe("保留");
      expect(warn).toHaveBeenCalledTimes(recovered ? 1 : 0);
      expect(buckets()).toEqual([[1, 1]]);
      expect(vi.getTimerCount()).toBe(0);
      expect(errors).toHaveLength(mode === "原件不变" || mode === "原件归位" ? 0 : 1);
    },
  );

  it("分段交付复核：两次停录等待同一次核对，权限错误不带路径且先于完成", async () => {
    const { stream, start, add, xml, buckets } = await parts();
    await start("a");
    add("末条");
    const file = `${stream.recordSavePath}.xml`;
    const events: string[] = [];
    stream.on("DebugLog", ({ type, text }) => {
      if (type === "error") events.push(text);
    });
    stream.on("videoFileCompleted", () => events.push("completed"));
    const pause = barrier();
    const lstat = fs.lstat.bind(fs);
    let checks = 0;
    vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
      if (args[0] === file && ++checks === 2) {
        await pause.gate;
        throw Object.assign(new Error(`synthetic EACCES ${file}`), { code: "EACCES" });
      }
      return lstat(...args);
    });
    const stopped = vi.fn();
    const first = stream.handleVideoCompleted().then(stopped);
    const again = stream.handleVideoCompleted().then(stopped);
    try {
      await waitForIo(() => checks === 2 || stopped.mock.calls.length > 0);
      expect(stopped).not.toHaveBeenCalled();
      expect(events).toEqual([]);
      expect(await fs.readFile(`${stream.recordSavePath}.ts`, "utf8")).toBe("a");
    } finally {
      pause.release();
      await Promise.all([first, again]);
    }
    expect(checks).toBe(2);
    expect(stopped).toHaveBeenCalledTimes(2);
    expect(events).toEqual([expect.stringContaining("XML"), "completed"]);
    expect(events[0]).not.toContain(path.basename(file));
    expect(events[0]).not.toContain(path.dirname(file));
    expect(await xml(100_000)).toContain(">末条</d>");
    expect(buckets()).toEqual([[1]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("分段交付复核：尾批写入已失败，不再核对或重复报错", async () => {
    const { stream, start, add, buckets } = await parts();
    await start("a");
    add("首批");
    await writeFirstBatch();
    const file = `${stream.recordSavePath}.xml`;
    await fs.appendFile(file, "x");
    add("尾批");
    const failure = vi.spyOn(console, "error").mockImplementation(() => {});
    const checks = vi.spyOn(fs, "lstat");
    const errors: string[] = [];
    stream.on("DebugLog", ({ type, text }) => {
      if (type === "error") errors.push(text);
    });
    await stream.handleVideoCompleted();

    expect(failure).toHaveBeenCalledOnce();
    expect(errors).toEqual([]);
    expect(checks.mock.calls.some(([name]) => name === file)).toBe(false);
    expect(buckets()).toEqual([[1, 1]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("切段通知后同步到达的弹幕不应留在上一段", async () => {
    const { stream, start, add, xml, buckets } = await parts();
    await start("a");
    add("a");
    vi.setSystemTime(130_000);
    const next = start("b");
    add("b");
    await next;
    await stream.handleVideoCompleted();
    expect(buckets()).toEqual([[1], [1]]);
    expect(await xml(100_000)).not.toContain(">b</d>");
    expect(await xml(130_000)).toMatch(/<d p="0,[^>]*>b<\/d>/);
  });

  it("周期写入后更新整场元数据不能让同一段出现两个时间起点", async () => {
    const { stream, start, add, xml, buckets } = await parts();
    await start("a");
    vi.setSystemTime(130_000);
    await start("b");
    const controller = stream.getExtraDataController()!;
    add("early", 130_500);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(controller.data.pendingMessages).toHaveLength(0);
    await controller.setMeta({ recordStartTimestamp: 100_000, title: "更新" });
    add("late");
    await stream.handleVideoCompleted();
    const b = await xml(130_000);
    expect(b).toContain("<video_start_time>130000</video_start_time>");
    expect(b).toMatch(/<d p="0\.5,[^>]*>early<\/d>/);
    expect(b).toMatch(/<d p="10,[^>]*>late<\/d>/);
    expect(buckets()).toEqual([[], [1, 1]]);
  });

  it("新段收到整场起点时保留段起点，普通弹幕、礼物、醒目留言和上船共用相对秒", async () => {
    const { stream, start, add, xml, buckets } = await parts("bililive");
    await start("a");
    vi.setSystemTime(130_000);
    await start("b");
    const controller = stream.getExtraDataController()!;
    add("before", 129_999);
    await controller.setMeta({
      recordStartTimestamp: 100_000,
      liveStartTimestamp: 80_000,
      title: "第二段",
    });
    const timestamp = 132_125;
    add("now", timestamp);
    const gift = { timestamp, name: "gift", count: 1, price: 1 };
    controller.addMessage({ type: "give_gift", ...gift });
    controller.addMessage({ type: "guard", ...gift, level: 1 });
    controller.addMessage({ type: "super_chat", timestamp, text: "sc", price: 1 });
    await stream.handleVideoCompleted();
    const b = await xml(130_000);
    expect(b).toContain("<video_start_time>130000</video_start_time>");
    expect(b).toContain("<live_start_time>80000</live_start_time>");
    expect(b).toContain("<room_title>第二段</room_title>");
    expect(b).toMatch(/<d p="0,[^>]*>before<\/d>/);
    expect(b).toMatch(/<d p="2\.125,[^>]*>now<\/d>/);
    for (const tag of ["gift", "guard", "sc"]) expect(b).toContain(`<${tag} ts="2.125"`);
    expect(b.match(/timestamp="132125"/g)).toHaveLength(4);
    expect(buckets()).toEqual([[], [2]]);
  });

  it("非分段录制仍可显式设置起点", async () => {
    const { stream, controller, file } = await setup();
    await controller.setMeta({ recordStartTimestamp: 0 });
    controller.addMessage({ type: "comment", timestamp: 12_345, text: "custom" });
    await stream.handleVideoCompleted();
    const content = await fs.readFile(file, "utf8");
    expect(content).toContain("<video_start_time>0</video_start_time>");
    expect(content).toMatch(/<d p="12\.345,[^>]*>custom<\/d>/);
  });

  it("等待新段标题时到达的弹幕应写入新段", async () => {
    const pause = barrier();
    const pending = barrier();
    let count = 0;
    const { stream, start, add, xml, buckets } = await parts("mesio", async () => {
      if (++count === 2) {
        pending.release();
        await pause.gate;
      }
      return {};
    });
    await start("a");
    vi.setSystemTime(130_000);
    const next = start("b");
    await pending.gate;
    vi.setSystemTime(131_250);
    add("during");
    vi.setSystemTime(135_000);
    pause.release();
    await next;
    add("after");
    await stream.handleVideoCompleted();
    expect(buckets()).toEqual([[], [2]]);
    const b = await xml(130_000);
    expect(b).toMatch(/<d p="1\.25,[^>]*>during<\/d>/);
    expect(b).toMatch(/<d p="5,[^>]*>after<\/d>/);
  });

  it("旧段重命名阻塞时连续切段，重复通知不重置，三段统计和消息分别保留", async () => {
    const { stream, start, add, xml, buckets } = await parts("bililive");
    await start("a");
    add("a");
    const rename = fs.rename;
    const entered = barrier();
    const resume = barrier();
    vi.spyOn(fs, "rename").mockImplementationOnce(async (from, to) => {
      entered.release();
      await resume.gate;
      return rename(from, to);
    });
    vi.setSystemTime(130_000);
    const second = start("b");
    await entered.gate;
    add("b1");
    const b = stream.getExtraDataController();
    vi.setSystemTime(150_000);
    const duplicate = start("b");
    expect(stream.getExtraDataController()).toBe(b);
    add("b2");
    vi.setSystemTime(160_000);
    const third = start("c");
    add("c");
    const stop = stream.handleVideoCompleted();
    resume.release();
    await Promise.all([second, duplicate, third, stop]);
    expect(buckets()).toEqual([[1], [1, 0, 1], [1]]);
    expect(await xml(130_000)).toMatch(/<d p="20,[^>]*>b2<\/d>/);
    expect(await xml(160_000)).toMatch(/<d p="0,[^>]*>c<\/d>/);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("首段标题挂起后排队停录，实时弹幕和创建回调分别归属各自的段", async () => {
    const { stream, start, add, xml, buckets } = await parts("mesio", () => new Promise(() => {}));
    stream.on("videoFileCreated", ({ rawFilename }) => add(path.basename(rawFilename)));
    const first = start("a");
    add("first");
    await vi.advanceTimersByTimeAsync(12_000);
    expect(vi.getTimerCount()).toBe(0);
    const second = start("b");
    add("second");
    const stop = stream.handleVideoCompleted();
    await vi.advanceTimersByTimeAsync(10_000);
    await Promise.all([first, second, stop]);
    expect(buckets()).toEqual([[1, 0, 1], [1, 1]]);
    const a = await xml(100_000);
    const b = await xml(112_000);
    expect(a).toMatch(/<d p="0,[^>]*>first<\/d>/);
    expect(a).toMatch(/<d p="22,[^>]*>a\.flv<\/d>/);
    expect(b).toMatch(/<d p="0,[^>]*>second<\/d>/);
    expect(b).toMatch(/<d p="10,[^>]*>b\.flv<\/d>/);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("中间段路径失败只释放自身的未写消息，后续段独立计时", async () => {
    const { stream, start, add, xml, buckets } = await parts("ffmpeg", undefined, (time) => {
      if (time === 130_000) throw new Error("missing path");
      return String(time);
    });
    await start("a");
    vi.setSystemTime(130_000);
    const second = start("b");
    add("failed");
    const failed = stream.getExtraDataController()!;
    vi.setSystemTime(140_000);
    const third = start("c");
    add("ok");
    await Promise.all([second, third]);
    failed.addMessage({ type: "comment", text: "late", timestamp: Date.now() });
    expect(failed.data.pendingMessages).toEqual([]);
    expect(failed.getStats().danmaStats.danmaTimeline.data).toEqual([]);
    add("after", 150_000);
    await stream.handleVideoCompleted();
    expect(buckets()).toEqual([[], [1, 1]]);
    await expect(xml(130_000)).rejects.toMatchObject({ code: "ENOENT" });
    const c = await xml(140_000);
    expect(c).not.toContain("failed");
    expect(c).toMatch(/<d p="0,[^>]*>ok<\/d>/);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("连续排队时同步完成回调应读到已完成段的起点", async () => {
    const { stream, start, add, buckets } = await parts();
    const times: number[] = [];
    stream.on("videoFileCompleted", () => {
      const controller = stream.getExtraDataController()!;
      times.push(controller.data.meta.recordStartTimestamp);
      // 已收尾的段应忽略迟到消息。
      controller.addMessage({ type: "comment", text: "late", timestamp: Date.now() });
    });
    const first = start("a");
    add("a");
    vi.setSystemTime(130_000);
    const second = start("b");
    add("b");
    await Promise.all([first, second, stream.handleVideoCompleted()]);
    expect(times).toEqual([100_000, 130_000]);
    expect(buckets()).toEqual([[1], [1]]);
  });
});

describe("XML 首写路径冲突", () => {
  it.each(["等长异文", "逐字相同"])("停录首写交付：写完返回前被%s文件替换，独占另存原批", async (mode) => {
    const { stream, add, file, dir, controller, completed } = await setup();
    const started = mode === "等长异文";
    if (started) await stream.handleVideoStarted("frame=1 fps=1");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const moved = path.join(dir, "moved.xml");
    const target = path.join(dir, "out.recovered.xml");
    const open = vi.spyOn(fs, "open");
    const write = fs.writeFile.bind(fs);
    const writes = vi.spyOn(fs, "writeFile").mockImplementationOnce(async (handle, bytes) => {
      if (!(bytes instanceof Uint8Array)) throw new Error("预期 XML 字节");
      await write(handle, bytes);
      await fs.rename(file, moved);
      const other = bytes.slice();
      if (mode === "等长异文") other[0] ^= 1;
      await write(file, other, { flag: "wx" });
    });
    add("第一批");
    await vi.advanceTimersByTimeAsync(9_999);
    add("第二批");
    await Promise.all([stream.handleVideoCompleted(), stream.handleVideoCompleted()]);

    const original = await fs.readFile(moved);
    const other = new Uint8Array(original);
    if (mode === "等长异文") other[0] ^= 1;
    expect((await fs.readFile(file)).equals(other)).toBe(true);
    expect((await fs.readdir(dir)).sort()).toEqual(["moved.xml", "out.recovered.xml", "out.xml"]);
    const saved = await fs.readFile(target);
    expect(saved.equals(original)).toBe(true);
    const xml = saved.toString("utf8");
    expect(XMLValidator.validate(xml)).toBe(true);
    expect(xml.match(/第.批/g)).toEqual(["第一批", "第二批"]);
    expect(xml.match(/<\/i>/g)).toHaveLength(1);
    expect(writes).toHaveBeenCalledTimes(2);
    expect(open.mock.calls).toEqual([[file, "wx"], [target, "wx"]]);
    for (const result of open.mock.results) expect((await result.value).fd).toBe(-1);
    expect(error).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("另存"), ".recovered.xml");
    expect(completed).toHaveBeenCalledTimes(started ? 1 : 0);
    if (started) expect(completed.mock.calls[0][0].stats.danmaNum).toBe(2);
    expect(controller.data.pendingMessages).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["移走", "截短"])("停录首写交付：关闭时文件被%s，避开已有另存文件", async (mode) => {
    const { stream, file, dir, add } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const occupied = path.join(dir, "out.recovered.xml");
    await fs.writeFile(occupied, "保留", { flag: "wx" });
    const open = fs.open.bind(fs);
    const opens = vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        if (mode === "移走") await fs.rename(file, path.join(dir, "moved.xml"));
        else await fs.truncate(file, 5);
      };
      return handle;
    });
    add("第一批");
    await stream.handleVideoCompleted();

    const target = path.join(dir, "out.recovered_1.xml");
    expect(opens.mock.calls).toEqual([[file, "wx"], [occupied, "wx"], [target, "wx"]]);
    expect(await fs.readFile(occupied, "utf8")).toBe("保留");
    const xml = await fs.readFile(target, "utf8");
    expect(XMLValidator.validate(xml)).toBe(true);
    expect(xml.match(/第一批/g)).toHaveLength(1);
    if (mode === "移走") {
      expect(await fs.readFile(path.join(dir, "moved.xml"), "utf8")).toBe(xml);
      await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    } else {
      expect(await fs.readFile(file, "utf8")).toBe("<?xml");
    }
    expect(error).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("另存"), ".recovered_1.xml");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("停录首写交付：另存又被替换时只报告一次失败，不反复复制或推荐替换件", async () => {
    const { stream, file, dir, add, completed } = await setup();
    await stream.handleVideoStarted("frame=1 fps=1");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const target = path.join(dir, "out.recovered.xml");
    const write = fs.writeFile.bind(fs);
    const opens = vi.spyOn(fs, "open");
    const replace = (name: string) => async (...args: Parameters<typeof fs.writeFile>) => {
      await write(...args);
      await fs.rename(name, name + ".moved");
      await write(name, "保留", { flag: "wx" });
    };
    const writes = vi
      .spyOn(fs, "writeFile")
      .mockImplementationOnce(replace(file))
      .mockImplementationOnce(replace(target));
    add("第一批");
    await Promise.all([stream.handleVideoCompleted(), stream.handleVideoCompleted()]);

    expect(writes).toHaveBeenCalledTimes(2);
    expect(opens.mock.calls).toEqual([[file, "wx"], [target, "wx"]]);
    for (const result of opens.mock.results) expect((await result.value).fd).toBe(-1);
    expect(await fs.readFile(file, "utf8")).toBe("保留");
    expect(await fs.readFile(target, "utf8")).toBe("保留");
    const xml = await fs.readFile(file + ".moved", "utf8");
    expect(XMLValidator.validate(xml)).toBe(true);
    expect(await fs.readFile(target + ".moved", "utf8")).toBe(xml);
    expect(error).toHaveBeenCalledOnce();
    expect(warn).not.toHaveBeenCalled();
    expect(completed).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("停录首写交付：另存时断写，两次停录均等待补齐和关闭", async () => {
    const { stream, file, dir, controller, add, completed } = await setup();
    await stream.handleVideoStarted("frame=1 fps=1");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const moved = path.join(dir, "moved.xml");
    const target = path.join(dir, "out.recovered.xml");
    const pause = barrier();
    const opens = vi.spyOn(fs, "open");
    const write = fs.writeFile.bind(fs);
    const writes = vi
      .spyOn(fs, "writeFile")
      .mockImplementationOnce(async (...args) => {
        await write(...args);
        await fs.rename(file, moved);
        await write(file, "保留", { flag: "wx" });
      })
      .mockImplementationOnce(async (handle, bytes) => {
        if (!(bytes instanceof Uint8Array)) throw new Error("预期 XML 字节");
        await pause.gate;
        await write(handle, bytes.subarray(0, 100));
        throw new Error("synthetic EIO");
      });
    add("第一批");
    const stopped = vi.fn();
    const first = stream.handleVideoCompleted().then(stopped);
    const again = stream.handleVideoCompleted().then(stopped);
    try {
      await waitForIo(() => writes.mock.calls.length === 2 || stopped.mock.calls.length > 0);
      expect(stopped).not.toHaveBeenCalled();
      expect(completed).not.toHaveBeenCalled();
      add("停止后");
    } finally {
      pause.release();
      await Promise.all([first, again]);
    }

    expect(await fs.readFile(file, "utf8")).toBe("保留");
    const xml = await fs.readFile(target, "utf8");
    expect(xml).toBe(await fs.readFile(moved, "utf8"));
    expect(XMLValidator.validate(xml)).toBe(true);
    expect(xml.match(/第一批/g)).toHaveLength(1);
    expect(xml).not.toContain("停止后");
    expect(opens.mock.calls.map(([name]) => name)).toEqual([file, target, target]);
    for (const result of opens.mock.results) expect((await result.value).fd).toBe(-1);
    expect(error).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("另存"), ".recovered.xml");
    expect(completed).toHaveBeenCalledOnce();
    expect(stopped).toHaveBeenCalledTimes(2);
    expect(controller.data.pendingMessages).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("停录首写交付：路径复核权限不足时保留原件并报错，不盲目复制", async () => {
    const { stream, add, file, dir } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fault = Object.assign(new Error("synthetic lstat failure"), { code: "EACCES" });
    vi.spyOn(fs, "lstat").mockRejectedValueOnce(fault);
    add("第一批");
    await stream.handleVideoCompleted();
    expect(error).toHaveBeenCalledOnce();
    expect(error.mock.calls[0][1]).toBe(fault);
    expect(warn).not.toHaveBeenCalled();
    expect(await fs.readdir(dir)).toEqual(["out.xml"]);
    const xml = await fs.readFile(file, "utf8");
    expect(XMLValidator.validate(xml)).toBe(true);
    expect(xml.match(/第一批/g)).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  const busy = () => Object.assign(new Error("synthetic busy"), { code: "EBUSY" });

  it.each([false, true])("停录独占创建临时忙：首帧已到=%s，完整保存短录制", async (started) => {
    const { stream, controller, add, file, dir, completed } = await setup();
    if (started) await stream.handleVideoStarted("frame=1 fps=1");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const pause = barrier();
    const open = fs.open.bind(fs);
    const opens = vi
      .spyOn(fs, "open")
      .mockRejectedValueOnce(busy())
      .mockImplementationOnce(async (...args) => {
        await pause.gate;
        return open(...args);
      });
    add("第一批");
    await vi.advanceTimersByTimeAsync(9_999);
    add("第二批");
    const stopped = vi.fn();
    const first = stream.handleVideoCompleted().then(stopped);
    const again = stream.handleVideoCompleted().then(stopped);
    try {
      await waitForIo(() => opens.mock.calls.length === 2 || stopped.mock.calls.length > 0);
      expect(completed).not.toHaveBeenCalled();
      expect(stopped).not.toHaveBeenCalled();
      add("停止后");
    } finally {
      pause.release();
      await Promise.all([first, again]);
    }
    expect(stopped).toHaveBeenCalledTimes(2);

    expect(await fs.readdir(dir)).toEqual(["out.xml"]);
    const xml = await fs.readFile(file, "utf8");
    expect(XMLValidator.validate(xml)).toBe(true);
    expect(xml.match(/第.批/g)).toEqual(["第一批", "第二批"]);
    expect(xml).not.toContain("停止后");
    expect(xml.match(/<\/i>/g)).toHaveLength(1);
    expect(opens.mock.calls).toEqual([[file, "wx"], [file, "wx"]]);
    expect((await opens.mock.results[1].value).fd).toBe(-1);
    expect(completed).toHaveBeenCalledTimes(started ? 1 : 0);
    if (started) expect(completed.mock.calls[0][0].stats.danmaNum).toBe(2);
    expect(error).not.toHaveBeenCalled();
    expect(controller.data.pendingMessages).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("停录独占创建临时忙：重试前路径被抢占，原件不变并另存完整首批", async () => {
    const { stream, add, file, dir } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const other = "<?xml";
    const target = path.join(dir, "out.recovered.xml");
    const opens = vi.spyOn(fs, "open").mockImplementationOnce(async () => {
      await fs.writeFile(file, other, { flag: "wx" });
      throw busy();
    });
    add("第一批");
    await stream.handleVideoCompleted();

    expect(await fs.readFile(file, "utf8")).toBe(other);
    expect((await fs.readdir(dir)).sort()).toEqual(["out.recovered.xml", "out.xml"]);
    const xml = await fs.readFile(target, "utf8");
    expect(XMLValidator.validate(xml)).toBe(true);
    expect(xml.match(/第.批/g)).toEqual(["第一批"]);
    expect(opens.mock.calls).toEqual([[file, "wx"], [file, "wx"], [target, "wx"]]);
    expect((await opens.mock.results[2].value).fd).toBe(-1);
    expect(warn).toHaveBeenCalledOnce();
    expect(error).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["EBUSY", "EACCES"])("停录独占创建临时忙：持续 %s 有限退出且不生成残片", async (code) => {
    const { stream, controller, add, dir, file, completed } = await setup();
    await stream.handleVideoStarted("frame=1 fps=1");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const fault = Object.assign(new Error("synthetic open failure"), { code });
    const opens = vi.spyOn(fs, "open").mockRejectedValue(fault);
    add("第一批");
    await Promise.all([stream.handleVideoCompleted(), stream.handleVideoCompleted()]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(opens).toHaveBeenCalledTimes(code === "EBUSY" ? 2 : 1);
    for (const call of opens.mock.calls) expect(call).toEqual([file, "wx"]);
    expect(error).toHaveBeenCalledOnce();
    expect(error.mock.calls[0][1]).toBe(fault);
    expect(await fs.readdir(dir)).toEqual([]);
    expect(completed).toHaveBeenCalledOnce();
    expect(controller.data.pendingMessages).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("停录独占创建临时忙：周期首写仍等下个周期，停录重建保留积压", async () => {
    const { stream, add, file } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const opens = vi.spyOn(fs, "open").mockRejectedValueOnce(busy()).mockRejectedValueOnce(busy());
    add("第一批");
    await vi.advanceTimersByTimeAsync(10_000);
    await waitForIo(() => error.mock.calls.length === 1);
    add("第二批");
    await vi.advanceTimersByTimeAsync(9_999);
    expect(opens).toHaveBeenCalledOnce();
    await stream.handleVideoCompleted();
    expect(opens.mock.calls.slice(0, 3)).toEqual([[file, "wx"], [file, "wx"], [file, "wx"]]);
    for (const result of opens.mock.results.slice(2)) expect((await result.value).fd).toBe(-1);
    const xml = await fs.readFile(file, "utf8");
    expect(XMLValidator.validate(xml)).toBe(true);
    expect(xml.match(/第.批/g)).toEqual(["第一批", "第二批"]);
    expect(error).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("停录独占创建临时忙：已有首写身份时只核对原件，不另建空文件", async () => {
    const { stream, add, file, dir } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const write = fs.writeFile.bind(fs);
    vi.spyOn(fs, "writeFile").mockImplementationOnce(async (target, bytes) => {
      if (!(bytes instanceof Uint8Array)) throw new Error("预期 XML 字节");
      await write(target, bytes.subarray(0, 100));
      throw new Error("synthetic partial write");
    });
    add("第一批");
    await vi.advanceTimersByTimeAsync(10_000);
    await waitForIo(() => error.mock.calls.length === 1);
    const opens = vi.spyOn(fs, "open").mockRejectedValueOnce(busy());
    add("第二批");
    await stream.handleVideoCompleted();
    expect(opens.mock.calls.filter(([, flag]) => flag === "wx")).toEqual([[file, "wx"]]);
    for (const result of opens.mock.results.slice(1)) expect((await result.value).fd).toBe(-1);
    expect(await fs.readdir(dir)).toEqual(["out.xml"]);
    const xml = await fs.readFile(file, "utf8");
    expect(XMLValidator.validate(xml)).toBe(true);
    expect(xml.match(/第.批/g)).toEqual(["第一批", "第二批"]);
    expect(error).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["短录制", "周期写入"])("%s前同名文件出现，保留原件并另存全部弹幕", async (phase) => {
    const { stream, completed, controller, add, file, dir } = await setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await stream.handleVideoStarted("frame=1 fps=1");
    add("第一批");
    const original = "<i><d>旧内容</d></i>";
    await fs.writeFile(file, original, { flag: "wx" });
    const periodic = phase === "周期写入";
    if (periodic) {
      await vi.advanceTimersByTimeAsync(10_000);
      add("第二批");
    }
    await Promise.all([stream.handleVideoCompleted(), stream.handleVideoCompleted()]);

    expect(await fs.readFile(file, "utf8")).toBe(original);
    const xml = await fs.readFile(path.join(dir, "out.recovered.xml"), "utf8");
    expect(XMLValidator.validate(xml)).toBe(true);
    expect(xml.match(/第.批/g)).toEqual(periodic ? ["第一批", "第二批"] : ["第一批"]);
    expect(xml).not.toContain("旧内容");
    expect(warn).toHaveBeenCalledOnce();
    expect(error).not.toHaveBeenCalled();
    expect(completed).toHaveBeenCalledExactlyOnceWith({
      filename: stream.videoFilePath,
      stats: expect.objectContaining({ danmaNum: periodic ? 2 : 1 }),
    });
    expect(controller.data.pendingMessages).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["", "<?xml"])("已有空文件或相同文件头 %j 不能被当作本次断写", async (original) => {
    const { stream, add, file, dir } = await setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await fs.writeFile(file, original, { flag: "wx" });
    await fs.writeFile(path.join(dir, "out.recovered.xml"), "保留", { flag: "wx" });
    const open = vi.spyOn(fs, "open");
    add("首帧前");
    await vi.advanceTimersByTimeAsync(10_000);
    await stream.handleVideoCompleted();

    expect(await fs.readFile(file, "utf8")).toBe(original);
    expect(await fs.readFile(path.join(dir, "out.recovered.xml"), "utf8")).toBe("保留");
    const xml = await fs.readFile(path.join(dir, "out.recovered_1.xml"), "utf8");
    expect(xml).toContain(">首帧前</d>");
    expect(XMLValidator.validate(xml)).toBe(true);
    const recovery = path.join(dir, "out.recovered_1.xml");
    expect(open.mock.calls.map(([name]) => name)).toEqual([
      file,
      path.join(dir, "out.recovered.xml"),
      recovery,
      recovery,
    ]);
    for (const index of [0, 1]) {
      expect(open.mock.calls[index][1]).toBe("wx");
      await expect(open.mock.results[index].value).rejects.toMatchObject({ code: "EEXIST" });
    }
    for (const index of [2, 3]) expect((await open.mock.results[index].value).fd).toBe(-1);
    expect(warn).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([false, true])("另存首批中途断写，只补齐新文件，收尾首写=%s", async (final) => {
    const { stream, add, file, dir } = await setup();
    const recovery = path.join(dir, "out.recovered.xml");
    await fs.writeFile(file, "<?xml", { flag: "wx" });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const write = fs.writeFile.bind(fs);
    const writes = vi.spyOn(fs, "writeFile").mockImplementationOnce(async (target, bytes) => {
      if (!(bytes instanceof Uint8Array)) throw new Error("预期 XML 字节");
      await write(target, bytes.subarray(0, 100));
      throw new Error("synthetic ENOSPC");
    });
    const opens = vi.spyOn(fs, "open");
    add("第一批");
    if (!final) {
      await vi.advanceTimersByTimeAsync(10_000);
      add("第二批");
    }
    await stream.handleVideoCompleted();

    expect(await fs.readFile(file, "utf8")).toBe("<?xml");
    expect(opens.mock.calls[0]).toEqual([file, "wx"]);
    await expect(opens.mock.results[0].value).rejects.toMatchObject({ code: "EEXIST" });
    expect(opens.mock.calls[1]).toEqual([recovery, "wx"]);
    expect(writes).toHaveBeenCalledOnce();
    expect(writes.mock.calls[0][0]).toBe(await opens.mock.results[1].value);
    expect(opens).toHaveBeenCalledTimes(final ? 3 : 5);
    for (let i = 1; i < opens.mock.calls.length; i++) {
      expect(opens.mock.calls[i][0]).toBe(recovery);
      if (!final && i === 2) {
        await expect(opens.mock.results[i].value).rejects.toMatchObject({ code: "EEXIST" });
      } else {
        expect((await opens.mock.results[i].value).fd).toBe(-1);
      }
    }
    const xml = await fs.readFile(recovery, "utf8");
    expect(XMLValidator.validate(xml)).toBe(true);
    expect(xml.match(/第.批/g)).toEqual(final ? ["第一批"] : ["第一批", "第二批"]);
    expect(error).toHaveBeenCalledTimes(final ? 0 : 1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("另存"), ".recovered.xml");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("两个控制器同时收尾，各自独占一份完整 XML", async () => {
    const { stream, file, dir, add } = await setup();
    const other = createRecordExtraDataController(file);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    add("甲");
    other.addMessage({ type: "comment", timestamp: Date.now(), text: "乙" });
    await Promise.all([stream.handleVideoCompleted(), other.flush()]);

    const files = await fs.readdir(dir);
    expect(files.sort()).toEqual(["out.recovered.xml", "out.xml"]);
    const rows: string[] = [];
    for (const name of files) {
      const xml = await fs.readFile(path.join(dir, name), "utf8");
      expect(XMLValidator.validate(xml)).toBe(true);
      expect(xml.match(/<d /g)).toHaveLength(1);
      rows.push(new XMLParser().parse(xml).i.d);
    }
    expect(rows).toEqual(expect.arrayContaining(["甲", "乙"]));
    expect(warn).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("写入失败与剩余资源回收", () => {
  async function startedStream() {
    const fixture = await setup();
    await fixture.stream.handleVideoStarted("frame=1 fps=1");
    fixture.add("第一批");
    await writeFirstBatch();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    return { ...fixture, error };
  }

  it.each(["停录", "周期", "补写"])("XML 首写后同长度替换，%s不能误写其他文件", async (phase) => {
    const { stream, add, file, completed, controller, error } =
      phase === "补写" ? await failedPeriodicAppend() : await startedStream();
    const size = (await fs.stat(file)).size;
    const original = `${file}.original`;
    await fs.rename(file, original);
    const marker = await fs.readFile(original);
    marker[0] ^= 1;
    await fs.writeFile(file, marker, { flag: "wx" });
    add("尾批");
    if (phase === "周期") await vi.advanceTimersByTimeAsync(10_000);
    await Promise.all([stream.handleVideoCompleted(), stream.handleVideoCompleted()]);

    expect((await fs.readFile(file)).equals(marker)).toBe(true);
    expect((await fs.stat(original)).size).toBe(size);
    expect(error).toHaveBeenCalledTimes(phase === "停录" ? 1 : 2);
    expect(completed).toHaveBeenCalledOnce();
    expect(controller.data.pendingMessages).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("XML 首写后同长度替换，原件归位后按序补齐积压和尾批", async () => {
    const { stream, add, file, error } = await startedStream();
    const original = `${file}.original`;
    const marker = new Uint8Array((await fs.stat(file)).size).fill(65);
    await fs.rename(file, original);
    await fs.writeFile(file, marker, { flag: "wx" });
    add("第二批");
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(error).toHaveBeenCalledOnce());
    await fs.rename(file, `${file}.other`);
    await fs.rename(original, file);
    add("第三批");
    await stream.handleVideoCompleted();

    expect((await fs.readFile(`${file}.other`)).equals(marker)).toBe(true);
    const xml = await fs.readFile(file, "utf8");
    expect(xml.match(/第.批/g)).toEqual(["第一批", "第二批", "第三批"]);
    expect(XMLValidator.validate(xml)).toBe(true);
    expect(error).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["周期首写", "周期断写", "收尾断写"])(
    "首批句柄身份：%s返回前文件被逐字节复制替换，不能追加或补写副本",
    async (phase) => {
      const { stream, add, file, completed, controller } = await setup();
      await stream.handleVideoStarted("frame=1 fps=1");
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const opens = vi.spyOn(fs, "open");
      const original = `${file}.original`;
      const write = fs.writeFile.bind(fs);
      const writes = vi.spyOn(fs, "writeFile").mockImplementationOnce(async (target, bytes) => {
        if (!(bytes instanceof Uint8Array)) throw new Error("预期 XML 字节");
        const prefix = phase === "周期首写" ? bytes : bytes.subarray(0, 100);
        await write(target, prefix);
        await fs.rename(file, original);
        await write(file, prefix, { flag: "wx" });
        if (phase !== "周期首写") throw new Error("synthetic EIO");
      });

      add("首批");
      if (phase !== "收尾断写") {
        await vi.advanceTimersByTimeAsync(10_000);
        add("尾批");
      }
      await Promise.all([stream.handleVideoCompleted(), stream.handleVideoCompleted()]);

      const saved = await fs.readFile(original);
      const batch = writes.mock.calls[0][1];
      if (!(batch instanceof Uint8Array)) throw new Error("预期 XML 字节");
      expect(saved.equals(phase === "周期首写" ? batch : batch.subarray(0, 100))).toBe(true);
      expect((await fs.readFile(file)).equals(saved)).toBe(true);
      expect(error).toHaveBeenCalledTimes(phase === "周期断写" ? 2 : 1);
      expect(warn).not.toHaveBeenCalled();
      expect(completed).toHaveBeenCalledOnce();
      expect(controller.data.pendingMessages).toHaveLength(0);
      const handles = await Promise.allSettled(opens.mock.results.map((result) => result.value));
      const opened = handles.filter((h) => h.status === "fulfilled");
      expect(opened.map((handle) => handle.value.fd)).toEqual([-1, -1]);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  async function failedFirstOpen() {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tail-"));
    tempDirs.push(dir);
    vi.useFakeTimers({ now: 1_234 });
    const folder = path.join(dir, "missing");
    const file = path.join(folder, "retry.xml");
    const controller = createRecordExtraDataController(file);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const add = (text: string) =>
      controller.addMessage({ type: "comment", timestamp: Date.now(), text });
    add("第一批");
    await vi.advanceTimersByTimeAsync(10_000);
    await waitForIo(() => error.mock.calls.length === 1);
    expect(error.mock.calls[0][1]).toMatchObject({ code: "ENOENT" });
    await fs.mkdir(folder);
    return { controller, file, error, add };
  }

  it.each(["", "<?xml"])("首批句柄身份：首次未能建文件，重试不能接管后来出现的 %j", async (other) => {
    const { controller, file, error } = await failedFirstOpen();
    await fs.writeFile(file, other, { flag: "wx" });
    await controller.flush();
    expect(await fs.readFile(file, "utf8")).toBe(other);
    expect(error).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("首批句柄身份：重建中断后拒绝相同前缀副本，原件归位可继续补齐", async () => {
    const { controller, file, error, add } = await failedFirstOpen();
    const original = `${file}.original`;
    const copy = `${file}.copy`;
    const write = fs.writeFile.bind(fs);
    vi.spyOn(fs, "writeFile").mockImplementationOnce(async (target, bytes) => {
      if (!(bytes instanceof Uint8Array)) throw new Error("预期 XML 字节");
      await write(target, bytes.subarray(0, 100));
      throw new Error("synthetic EIO");
    });
    await vi.advanceTimersByTimeAsync(10_000);
    await waitForIo(() => error.mock.calls.length === 2);
    expect(error.mock.calls[1][1]).toMatchObject({ message: "synthetic EIO" });
    await fs.rename(file, original);
    const prefix = await fs.readFile(original);
    expect(prefix.length).toBe(100);
    await write(file, prefix, { flag: "wx" });
    add("第二批");
    await vi.advanceTimersByTimeAsync(10_000);
    await waitForIo(() => error.mock.calls.length === 3 || !controller.data.pendingMessages.length);
    expect(error.mock.calls[2]?.[1]).toMatchObject({ message: expect.stringContaining("替换") });
    expect(controller.data.pendingMessages).toHaveLength(1);

    await fs.rename(file, copy);
    await fs.rename(original, file);
    add("第三批");
    await controller.flush();
    expect((await fs.readFile(copy)).equals(prefix)).toBe(true);
    const xml = await fs.readFile(file, "utf8");
    expect(XMLValidator.validate(xml)).toBe(true);
    expect(xml.match(/第.批/g)).toEqual(["第一批", "第二批", "第三批"]);
    expect(error).toHaveBeenCalledTimes(3);
    expect(controller.data.pendingMessages).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  function failFirstStat(failures = 1) {
    const open = fs.open.bind(fs);
    return vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      const stat = vi.spyOn(handle, "stat");
      for (let i = 0; i < failures; i++) {
        stat.mockRejectedValueOnce(new Error("synthetic stat EIO"));
      }
      return handle;
    });
  }

  it.each(["周期首写", "停录首写"])("首批身份读取失败：%s短暂报错后仍能完整保存", async (phase) => {
    const { stream, controller, completed, add, file, dir } = await setup();
    await stream.handleVideoStarted("frame=1 fps=1");
    const opens = failFirstStat();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    add("第一批");
    if (phase === "周期首写") await vi.advanceTimersByTimeAsync(10_000);
    add("第二批");
    await Promise.all([stream.handleVideoCompleted(), stream.handleVideoCompleted()]);

    const first = await opens.mock.results[0].value;
    expect(opens.mock.calls[0]).toEqual([file, "wx"]);
    expect(first.fd).toBe(-1);
    expect(await fs.readdir(dir)).toEqual(["out.xml"]);
    const xml = await fs.readFile(file, "utf8");
    expect(xml.match(/第.批/g)).toEqual(["第一批", "第二批"]);
    expect(XMLValidator.validate(xml)).toBe(true);
    expect(xml.match(/<\/i>/g)).toHaveLength(1);
    expect(completed).toHaveBeenCalledOnce();
    expect(completed.mock.calls[0][0].stats.danmaNum).toBe(2);
    expect(first.stat).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledTimes(phase === "周期首写" ? 1 : 0);
    expect(controller.data.pendingMessages).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("首批身份读取失败：首次打开失败，停录独占重建也能恢复首批和积压", async () => {
    const { controller, file, error, add } = await failedFirstOpen();
    const opens = failFirstStat();
    add("第二批");
    await controller.flush();

    expect(opens.mock.calls[0]).toEqual([file, "wx"]);
    for (const result of opens.mock.results) expect((await result.value).fd).toBe(-1);
    const xml = await fs.readFile(file, "utf8");
    expect(xml.match(/第.批/g)).toEqual(["第一批", "第二批"]);
    expect(XMLValidator.validate(xml)).toBe(true);
    expect(error).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("首批身份读取失败：跨两个周期后按原周期补齐积压，停录只闭合一次", async () => {
    const { stream, add, file, controller, completed } = await setup();
    await stream.handleVideoStarted("frame=1 fps=1");
    const opens = failFirstStat(2);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    add("第一批");
    for (let i = 1; i <= 2; i++) {
      await vi.advanceTimersByTimeAsync(10_000);
      await waitForIo(() => error.mock.calls.length === i);
      expect((await fs.stat(file)).size).toBe(0);
      add(i === 1 ? "第二批" : "第三批");
    }
    const queued = controller.data.pendingMessages.length;
    await vi.advanceTimersByTimeAsync(10_000);
    await waitForIo(() => error.mock.calls.length === 3 || !controller.data.pendingMessages.length);
    const recovered = controller.data.pendingMessages.length === 0;
    add("第四批");
    await stream.handleVideoCompleted();

    expect(queued).toBe(2);
    const xml = await fs.readFile(file, "utf8");
    expect(xml.match(/第.批/g)).toEqual(["第一批", "第二批", "第三批", "第四批"]);
    expect(recovered).toBe(true);
    expect(XMLValidator.validate(xml)).toBe(true);
    expect(xml.match(/<\/i>/g)).toHaveLength(1);
    expect(error).toHaveBeenCalledTimes(2);
    expect(completed).toHaveBeenCalledOnce();
    expect(completed.mock.calls[0][0].stats.danmaNum).toBe(4);
    const handles = await Promise.allSettled(opens.mock.results.map((result) => result.value));
    for (const handle of handles) {
      if (handle.status === "fulfilled") expect(handle.value.fd).toBe(-1);
      else expect(handle.reason).toMatchObject({ code: "EEXIST" });
    }
    expect(controller.data.pendingMessages).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  async function waitingForIdentity() {
    const fixture = await setup();
    const opens = failFirstStat();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    fixture.add("第一批");
    await vi.advanceTimersByTimeAsync(10_000);
    await waitForIo(() => error.mock.calls.length === 1);
    return { ...fixture, opens, error };
  }

  it("首批身份读取失败：等待时同名空文件不能接管，原件归位后继续", async () => {
    const { stream, add, file, controller, opens, error } = await waitingForIdentity();
    const original = file + ".original";
    const other = file + ".other";
    await fs.rename(file, original);
    await fs.writeFile(file, "", { flag: "wx" });
    add("第二批");
    await vi.advanceTimersByTimeAsync(10_000);
    await waitForIo(() => error.mock.calls.length === 2 || !controller.data.pendingMessages.length);
    const queued = controller.data.pendingMessages.length;
    const size = (await fs.stat(original)).size;
    await fs.rename(file, other);
    await fs.rename(original, file);
    add("第三批");
    await stream.handleVideoCompleted();

    expect(queued).toBe(1);
    expect(size).toBe(0);
    expect((await fs.stat(other)).size).toBe(0);
    const xml = await fs.readFile(file, "utf8");
    expect(xml.match(/第.批/g)).toEqual(["第一批", "第二批", "第三批"]);
    expect(XMLValidator.validate(xml)).toBe(true);
    expect(error).toHaveBeenCalledTimes(2);
    expect(error.mock.calls[1][1]).toMatchObject({ message: expect.stringContaining("替换") });
    expect((await opens.mock.results[0].value).fd).toBe(-1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("首批身份读取失败：等待期间原件移走且路径空闲，停录仍可独占重建", async () => {
    const { stream, add, file, opens, error } = await waitingForIdentity();
    const original = file + ".original";
    await fs.rename(file, original);
    add("第二批");
    await stream.handleVideoCompleted();

    expect((await fs.stat(original)).size).toBe(0);
    const xml = await fs.readFile(file, "utf8");
    expect(xml.match(/第.批/g)).toEqual(["第一批", "第二批"]);
    expect(XMLValidator.validate(xml)).toBe(true);
    expect(opens.mock.calls[1]).toEqual([file, "wx"]);
    for (const result of opens.mock.results) expect((await result.value).fd).toBe(-1);
    expect(error).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("首批身份读取失败：等待期间原件被写入相同前缀，不能当作自己的断写", async () => {
    const { stream, file, opens, error } = await waitingForIdentity();
    await fs.appendFile(file, "<?xml");
    await stream.handleVideoCompleted();

    expect(await fs.readFile(file, "utf8")).toBe("<?xml");
    expect(error).toHaveBeenCalledTimes(2);
    expect((await opens.mock.results[0].value).fd).toBe(-1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("首批身份读取失败：持续报错只保留一个句柄，重复停录后关闭且不再重试", async () => {
    const { stream, controller, add, file, dir } = await setup();
    const opens = failFirstStat(5);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    add("第一批");
    for (let i = 1; i <= 3; i++) {
      await vi.advanceTimersByTimeAsync(10_000);
      await waitForIo(() => error.mock.calls.length === i);
    }
    add("第二批");
    await Promise.all([stream.handleVideoCompleted(), stream.handleVideoCompleted()]);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(opens).toHaveBeenCalledOnce();
    const first = await opens.mock.results[0].value;
    expect(first.stat).toHaveBeenCalledTimes(5);
    expect(first.fd).toBe(-1);
    expect(error).toHaveBeenCalledTimes(4);
    expect(error.mock.calls[3][1]).toMatchObject({ message: "synthetic stat EIO" });
    expect(await fs.readdir(dir)).toEqual(["out.xml"]);
    expect((await fs.stat(file)).size).toBe(0);
    expect(controller.data.pendingMessages).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  type WriteExtent = "零字节" | "半个汉字" | "全部落盘";

  function failAppend(mode: WriteExtent) {
    const append = fs.appendFile.bind(fs);
    return vi.spyOn(fs, "appendFile").mockImplementationOnce(async (target, data) => {
      if (mode !== "零字节") {
        const encoder = new TextEncoder();
        const bytes = typeof data === "string" ? encoder.encode(data) : data;
        const end = mode === "全部落盘" ? bytes.length : bytes.indexOf(encoder.encode("第")[0]) + 1;
        if (!end) throw new Error("未找到切分位置");
        await append(target, bytes.subarray(0, end));
      }
      throw new Error("synthetic ENOSPC");
    });
  }

  async function failedPeriodicAppend() {
    const fixture = await startedStream();
    const appends = failAppend("半个汉字");
    fixture.add("第二批");
    await vi.advanceTimersByTimeAsync(10_000);
    await waitForIo(() => fixture.error.mock.calls.length > 0);
    await expect(appends.mock.results[0].value).rejects.toThrow("synthetic ENOSPC");
    return fixture;
  }

  const extents: WriteExtent[] = ["零字节", "半个汉字", "全部落盘"];
  it.each(extents)("周期追加在%s后报错，停录按字节补全且不重放", async (mode) => {
    const { stream, controller, completed, add, error, file } = await startedStream();
    const appends = failAppend(mode);
    add("第二批");
    controller.addMessage({ type: "super_chat", timestamp: Date.now(), text: "留言", price: 1 });
    await vi.advanceTimersByTimeAsync(10_000);
    await waitForIo(() => error.mock.calls.length > 0);
    await expect(appends.mock.results[0].value).rejects.toThrow("synthetic ENOSPC");
    add("第三批");
    await Promise.all([stream.handleVideoCompleted(), stream.handleVideoCompleted()]);
    const xml = await fs.readFile(file, "utf8");
    expect({
      records: xml.match(/<d |<sc /g)?.length,
      messages: Array.from(xml.matchAll(/>(第.批|留言)</g), (match) => match[1]),
      broken: xml.includes("\uFFFD"),
      closed: xml.match(/<\/i>/g)?.length,
    }).toEqual({
      records: 4,
      messages: ["第一批", "第二批", "留言", "第三批"],
      broken: false,
      closed: 1,
    });
    expect(error).toHaveBeenCalledTimes(1);
    expect(completed).toHaveBeenCalledExactlyOnceWith({
      filename: stream.videoFilePath,
      stats: expect.objectContaining({ danmaNum: 3, scNum: 1 }),
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["部分", "全部"])("持续故障：停录补写旧批次%s落盘后报错，仍须保留积压", async (extent) => {
    const { stream, completed, controller, add, file, error } = await failedPeriodicAppend();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const open = fs.open.bind(fs);
    const opens = vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      const append = handle.appendFile.bind(handle);
      vi.spyOn(handle, "appendFile").mockImplementationOnce(async (data) => {
        if (!(data instanceof Uint8Array)) throw new Error("应按字节补写");
        await append(extent === "部分" ? data.subarray(0, 1) : data);
        throw new Error("synthetic retry EIO");
      });
      return handle;
    });
    add("第三批");
    await Promise.all([stream.handleVideoCompleted(), stream.handleVideoCompleted()]);
    const xml = await fs.readFile(file, "utf8");
    expect({
      messages: xml.match(/第.批/g),
      closed: xml.endsWith("</i>"),
      broken: xml.includes("\uFFFD"),
    }).toEqual({ messages: ["第一批", "第二批", "第三批"], closed: true, broken: false });
    expect(XMLValidator.validate(xml)).toBe(true);
    expect(completed).toHaveBeenCalledOnce();
    expect(completed.mock.calls[0][0].stats.danmaNum).toBe(3);
    expect(error).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
    for (const result of opens.mock.results) expect((await result.value).fd).toBe(-1);
    expect(controller.data.pendingMessages).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["部分", "全部"])("持续故障：首批独占重建时%s落盘再报错，核对后追加尾批", async (extent) => {
    const { stream, add, file } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const write = fs.writeFile.bind(fs);
    const opens = vi.spyOn(fs, "open").mockRejectedValueOnce(new Error("synthetic ENOSPC"));
    const writes = vi.spyOn(fs, "writeFile").mockImplementationOnce(async (target, bytes) => {
      if (!(bytes instanceof Uint8Array)) throw new Error("预期 XML 字节");
      await write(target, extent === "部分" ? bytes.subarray(0, 100) : bytes);
      throw new Error("synthetic retry EIO");
    });
    add("第一批");
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(opens.mock.results[0].value).rejects.toThrow("synthetic ENOSPC");
    add("第二批");
    await stream.handleVideoCompleted();
    expect(opens.mock.calls[1]).toEqual([file, "wx"]);
    expect(writes.mock.calls[0][0]).toBe(await opens.mock.results[1].value);
    for (const result of opens.mock.results.slice(1)) expect((await result.value).fd).toBe(-1);
    const xml = await fs.readFile(file, "utf8");
    expect(xml.match(/第.批/g)).toEqual(["第一批", "第二批"]);
    expect(XMLValidator.validate(xml)).toBe(true);
    expect(error).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  function interceptFinalRecovery(
    backlog: boolean,
    write: (
      bytes: Uint8Array,
      append: (part: Uint8Array) => Promise<void>,
      attempt: number,
    ) => Promise<void>,
  ) {
    const open = fs.open.bind(fs);
    const opens = vi.spyOn(fs, "open");
    // 两种路径均在一个汉字中间断开。旧批在停录时先遇到一次临时占用。
    if (backlog) {
      opens.mockRejectedValueOnce(new Error("synthetic EBUSY"));
    } else {
      failAppend("半个汉字");
      opens.mockImplementationOnce(open);
    }
    let attempts = 0;
    opens.mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      const append = handle.appendFile.bind(handle);
      vi.spyOn(handle, "appendFile").mockImplementation(async (data) => {
        if (!(data instanceof Uint8Array)) throw new Error("应按字节补写");
        await write(data, append, ++attempts);
      });
      return handle;
    });
    return async (expected: number) => {
      expect(attempts).toBe(expected);
      for (const result of opens.mock.results.slice(backlog ? 1 : 0)) {
        expect((await result.value).fd).toBe(-1);
      }
      expect(vi.getTimerCount()).toBe(0);
    };
  }

  it.each([
    ["尾批", "部分"],
    ["尾批", "全部"],
    ["旧批", "部分"],
    ["旧批", "全部"],
  ])("停录恢复追加再次报错：%s%s落盘后仍按序交付完整 XML", async (batch, extent) => {
    const backlog = batch === "旧批";
    const { stream, controller, add, completed, file, error } = backlog
      ? await failedPeriodicAppend()
      : await startedStream();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const checkWrites = interceptFinalRecovery(backlog, async (bytes, append, attempt) => {
      if (attempt > 1) return append(bytes);
      await append(extent === "部分" ? bytes.subarray(0, 1) : bytes);
      throw new Error("synthetic recovery EIO");
    });

    add(backlog ? "第三批" : "第二批");
    await Promise.all([stream.handleVideoCompleted(), stream.handleVideoCompleted()]);
    const xml = await fs.readFile(file, "utf8");
    const messages = backlog ? ["第一批", "第二批", "第三批"] : ["第一批", "第二批"];
    expect({
      messages: xml.match(/第.批/g),
      closed: xml.match(/<\/i>/g)?.length ?? 0,
      broken: xml.includes("\uFFFD"),
    }).toEqual({ messages, closed: 1, broken: false });
    expect(XMLValidator.validate(xml)).toBe(true);
    expect(completed).toHaveBeenCalledOnce();
    expect(completed.mock.calls[0][0].stats.danmaNum).toBe(messages.length);
    expect(error).toHaveBeenCalledTimes(backlog ? 1 : 0);
    expect(warn).toHaveBeenCalledOnce();
    expect(controller.data.pendingMessages).toHaveLength(0);
    await checkWrites(extent === "部分" ? 2 : 1);
  });

  it("停录恢复追加再次报错：最后一次写完才报错，重复停止均等到核对结束", async () => {
    const { stream, add, completed, file, error } = await startedStream();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const pause = barrier();
    let waiting = false;
    const checkWrites = interceptFinalRecovery(false, async (bytes, append, attempt) => {
      if (attempt === 1) {
        await append(bytes.subarray(0, 1));
      } else {
        waiting = true;
        await pause.gate;
        await append(bytes);
      }
      throw new Error("synthetic late EIO");
    });
    const tail = "第二批" + "长".repeat(25_000);
    add(tail);
    const stopped = vi.fn();
    const stops = [
      stream.handleVideoCompleted().then(stopped),
      stream.handleVideoCompleted().then(stopped),
    ];
    try {
      await waitForIo(() => waiting || stopped.mock.calls.length > 0);
      expect(completed).not.toHaveBeenCalled();
      expect(stopped).not.toHaveBeenCalled();
    } finally {
      pause.release();
      await Promise.all(stops);
    }
    const xml = await fs.readFile(file, "utf8");
    expect(xml).toContain(`>${tail}</d>`);
    expect(xml.match(/<d /g)).toHaveLength(2);
    expect(XMLValidator.validate(xml)).toBe(true);
    expect(error).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
    expect(completed).toHaveBeenCalledOnce();
    expect(stopped).toHaveBeenCalledTimes(2);
    await checkWrites(2);
  });

  it.each(["零进展", "持续短写", "字节不符", "同名替换", "校验后变长"])(
    "停录恢复追加再次报错：%s时有界退出，不覆盖或误报成功",
    async (mode) => {
      const { stream, add, completed, file, error } = await startedStream();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const original = `${file}.original`;
      let expected!: Uint8Array;
      const checkWrites = interceptFinalRecovery(false, async (bytes, append) => {
        if (mode !== "零进展") {
          await append(mode === "字节不符" ? new Uint8Array([0]) : bytes.subarray(0, 1));
        }
        expected = await fs.readFile(file);
        if (mode === "同名替换") {
          await fs.rename(file, original);
          await fs.writeFile(file, expected, { flag: "wx" });
        } else if (mode === "校验后变长") {
          const stat = fs.stat.bind(fs);
          vi.spyOn(fs, "stat").mockImplementationOnce(async (...args) => {
            await append(new Uint8Array([0]));
            expected = await fs.readFile(file);
            return stat(...args);
          });
        }
        throw new Error("synthetic recovery EIO");
      });
      add("第二批");
      await stream.handleVideoCompleted();
      await checkWrites(mode === "持续短写" ? 2 : 1);
      expect((await fs.readFile(file)).equals(expected)).toBe(true);
      if (mode === "同名替换") expect((await fs.readFile(original)).equals(expected)).toBe(true);
      expect(error).toHaveBeenCalledOnce();
      expect(error.mock.calls[0][1]).toBeInstanceOf(AggregateError);
      expect(warn).not.toHaveBeenCalled();
      expect(completed).toHaveBeenCalledOnce();
    },
  );

  it("持续故障：旧批次校验不符时立刻停止，不能重新打开可能已被替换的文件", async () => {
    const { stream, add, file, error } = await failedPeriodicAppend();
    await fs.appendFile(file, "other");
    const before = await fs.readFile(file);
    const opens = vi.spyOn(fs, "open");
    add("第三批");
    await stream.handleVideoCompleted();
    expect(await fs.readFile(file)).toEqual(before);
    expect(opens).toHaveBeenCalledOnce();
    expect((await opens.mock.results[0].value).fd).toBe(-1);
    expect(error).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("持续故障：停录补写一直报错只复核一次，两次句柄全部关闭", async () => {
    const { stream, controller, completed, add, file, error } = await failedPeriodicAppend();
    const before = await fs.readFile(file);
    const open = fs.open.bind(fs);
    const opens = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      vi.spyOn(handle, "appendFile").mockRejectedValue(new Error("synthetic EIO"));
      return handle;
    });
    add("第三批");
    await stream.handleVideoCompleted();
    expect(opens).toHaveBeenCalledTimes(2);
    for (const result of opens.mock.results) expect((await result.value).fd).toBe(-1);
    expect(await fs.readFile(file)).toEqual(before);
    expect(completed).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledTimes(2);
    expect(error.mock.calls[1][1]).toBeInstanceOf(AggregateError);
    expect(controller.data.pendingMessages).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  // 常规回归每种工况两轮，显式开放 GC 时每种六十轮，持续使用同一份 XML。
  it("持续故障：反复断写和暂时占用解除后，每轮清空积压并关闭补写句柄", async () => {
    const { stream, controller, completed, file, add, error } = await startedStream();
    const gc = globalThis.gc;
    const rounds = gc ? 60 : 2;
    const append = fs.appendFile.bind(fs);
    const writes = vi.spyOn(fs, "appendFile");
    const { opens, waitForClose } = observeFileCloses();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fault = new Error("synthetic ENOSPC");
    const busy = new Error("synthetic EBUSY");
    let messages = 0;
    const send = () => add(`m${++messages}`);
    for (const blocked of [0, 2, 4]) {
      const started = vi.getRealSystemTime();
      let peak = 0;
      let errors = 0;
      for (let i = 0; i < rounds; i++) {
        writes.mockImplementationOnce(async (target, bytes) => {
          if (!(bytes instanceof Uint8Array)) throw new Error("预期 XML 字节");
          await append(target, bytes.subarray(0, bytes.length - 3));
          throw fault;
        });
        send();
        await vi.advanceTimersByTimeAsync(10_000);
        await waitForIo(() => error.mock.calls.length > 0);
        await expect(writes.mock.results[0].value).rejects.toBe(fault);
        for (let j = 0; j < blocked; j++) {
          opens.mockRejectedValueOnce(busy);
          send();
          await vi.advanceTimersByTimeAsync(10_000);
          expect(controller.data.pendingMessages).toHaveLength(j + 1);
        }
        const done = barrier();
        writes.mockImplementationOnce(async (...args) => {
          try {
            await append(...args);
          } finally {
            done.release();
          }
        });
        send();
        peak = Math.max(peak, controller.data.pendingMessages.length);
        await vi.advanceTimersByTimeAsync(10_000);
        await done.gate;
        await writes.mock.results[1].value;
        await waitForClose();
        expect(error).toHaveBeenCalledTimes(blocked + 1);
        errors += error.mock.calls.length;
        expect(opens).toHaveBeenCalledTimes(blocked + 3);
        for (const index of [0, blocked + 1, blocked + 2]) {
          const handle = await opens.mock.results[index].value;
          expect(handle.fd).toBe(-1);
        }
        expect(writes).toHaveBeenCalledTimes(2);
        expect(controller.data.pendingMessages).toHaveLength(0);
        expect(vi.getTimerCount()).toBe(1);
        error.mockClear();
        opens.mockClear();
        writes.mockClear();
      }
      const content = await fs.readFile(file, "utf8");
      const rows = [...content.matchAll(/>m(\d+)<\/d>/g)];
      expect(rows).toHaveLength(messages);
      expect(rows.every((row, i) => Number(row[1]) === i + 1)).toBe(true);
      expect(warn).not.toHaveBeenCalled();
      if (gc) {
        gc();
        const { heapUsed, rss } = globalThis.process.memoryUsage();
        const wallMs = vi.getRealSystemTime() - started;
        const sample = { blocked, messages, errors, peak, wallMs, heapUsed, rss };
        console.info("RECOVERY", JSON.stringify(sample));
      }
    }
    await stream.handleVideoCompleted();
    expect(error).not.toHaveBeenCalled();
    expect(completed).toHaveBeenCalledOnce();
    expect(completed.mock.calls[0][0].stats.danmaNum).toBe(messages + 1);
    expect(XMLValidator.validate(await fs.readFile(file, "utf8"))).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  }, 30_000);

  it("无新消息也按原周期补写，再次部分失败仍能收尾并关闭两次打开的句柄", async () => {
    const { stream, error, file } = await failedPeriodicAppend();
    const open = fs.open.bind(fs);
    const opens = vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      const append = handle.appendFile.bind(handle);
      vi.spyOn(handle, "appendFile").mockImplementationOnce(async (data) => {
        if (!(data instanceof Uint8Array)) throw new Error("应按字节补写");
        await append(data.subarray(0, 1));
        throw new Error("synthetic second ENOSPC");
      });
      return handle;
    });
    await vi.advanceTimersByTimeAsync(10_000);
    const attempts = opens.mock.calls.length;
    await stream.handleVideoCompleted();
    expect(attempts).toBe(1);
    expect(opens).toHaveBeenCalledTimes(3);
    for (const result of opens.mock.results) expect((await result.value).fd).toBe(-1);
    const xml = await fs.readFile(file, "utf8");
    expect(xml.match(/第.批/g)).toEqual(["第一批", "第二批"]);
    expect(xml.endsWith("</i>")).toBe(true);
    expect(error).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([true, false])("首帧前仅收到一批消息，首次写文件中断发生在收尾=%s", async (final) => {
    const { stream, add, file } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const recovered = vi.spyOn(console, "warn").mockImplementation(() => {});
    const write = fs.writeFile.bind(fs);
    const writes = vi.spyOn(fs, "writeFile").mockImplementationOnce(async (target, data) => {
      const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
      if (!(bytes instanceof Uint8Array)) throw new Error("预期 XML 字节");
      await write(target, bytes.subarray(0, bytes.length - 2));
      throw new Error("synthetic ENOSPC");
    });
    add("第一批" + "长".repeat(25_000));
    if (!final) {
      await vi.advanceTimersByTimeAsync(10_000);
      await waitForIo(() => error.mock.calls.length > 0);
      await expect(writes.mock.results[0].value).rejects.toThrow("synthetic ENOSPC");
    }
    await stream.handleVideoCompleted();
    const xml = await fs.readFile(file, "utf8");
    const original = writes.mock.calls[0][1];
    if (!(original instanceof Uint8Array)) throw new Error("预期 XML 字节");
    expect(xml).toBe(new TextDecoder().decode(original) + (final ? "" : "</i>"));
    expect(error).toHaveBeenCalledTimes(final ? 0 : 1);
    expect(recovered).toHaveBeenCalledTimes(final ? 1 : 0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("失败后 XML 消失时不重建残片，收尾释放同名输出", async () => {
    const { stream, error, file, dir } = await failedPeriodicAppend();
    await fs.unlink(file);
    await stream.handleVideoCompleted();
    const next = new StreamManager(() => path.join(dir, "out"), false, false, "ffmpeg", "ts");
    await next.handleVideoCompleted();
    expect(next.videoFilePath).toBe(stream.videoFilePath);
    expect(await fs.readdir(dir)).toEqual([]);
    expect(error).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["换成等长异文", "换成逐字相同的副本", "移走"])(
    "停录尾批交付：追加返回前原件被%s，不得静默完成或写入替换件",
    async (mode) => {
      const { stream, file, dir, completed, add, controller, error } = await startedStream();
      const moved = path.join(dir, "moved.xml");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const opens = vi.spyOn(fs, "open");
      const append = fs.appendFile.bind(fs);
      vi.spyOn(fs, "appendFile").mockImplementationOnce(async (...args) => {
        await append(...args);
        await fs.rename(file, moved);
        if (mode !== "移走") {
          const other = await fs.readFile(moved);
          if (mode === "换成等长异文") other[0] ^= 1;
          await fs.writeFile(file, other, { flag: "wx" });
        }
      });
      add("第二批");
      await Promise.all([stream.handleVideoCompleted(), stream.handleVideoCompleted()]);

      const original = await fs.readFile(moved);
      const xml = original.toString("utf8");
      expect(XMLValidator.validate(xml)).toBe(true);
      expect(xml.match(/第.批/g)).toEqual(["第一批", "第二批"]);
      if (mode === "移走") {
        expect(await fs.readdir(dir)).toEqual(["moved.xml"]);
      } else {
        expect((await fs.readdir(dir)).sort()).toEqual(["moved.xml", "out.xml"]);
        if (mode === "换成等长异文") original[0] ^= 1;
        expect((await fs.readFile(file)).equals(original)).toBe(true);
      }
      expect(error).toHaveBeenCalledOnce();
      expect(error.mock.calls[0][1].message).not.toContain(file);
      expect(error.mock.invocationCallOrder[0]).toBeLessThan(completed.mock.invocationCallOrder[0]);
      expect(warn).not.toHaveBeenCalled();
      expect(opens).toHaveBeenCalledOnce();
      expect((await opens.mock.results[0].value).fd).toBe(-1);
      expect(completed).toHaveBeenCalledOnce();
      expect(completed.mock.calls[0][0].stats.danmaNum).toBe(2);
      expect(controller.data.pendingMessages).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["替换", "再次截短"])(
    "停录尾批交付：补写成功后原件被%s，不再重试或提示已恢复",
    async (mode) => {
      const { stream, file, add, completed, error } = await startedStream();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const moved = file + ".moved";
      const checkWrites = interceptFinalRecovery(false, async (bytes, append) => {
        await append(bytes);
        if (mode === "替换") {
          await fs.rename(file, moved);
          await fs.writeFile(file, "保留", { flag: "wx" });
        } else {
          await fs.truncate(file, (await fs.stat(file)).size - 1);
        }
      });
      add("第二批");
      await stream.handleVideoCompleted();
      await checkWrites(1);
      if (mode === "替换") {
        const xml = await fs.readFile(moved, "utf8");
        expect(XMLValidator.validate(xml)).toBe(true);
        expect(xml.match(/第.批/g)).toEqual(["第一批", "第二批"]);
        expect(await fs.readFile(file, "utf8")).toBe("保留");
      } else {
        expect((await fs.readFile(file, "utf8")).endsWith("</i")).toBe(true);
      }
      expect(error).toHaveBeenCalledOnce();
      expect(warn).not.toHaveBeenCalled();
      expect(completed).toHaveBeenCalledOnce();
    },
  );

  it("停录尾批交付：路径无权复核时不重开、不输出文件名", async () => {
    const { stream, file, add, completed, error } = await startedStream();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const opens = vi.spyOn(fs, "open");
    const fault = Object.assign(new Error("synthetic EACCES " + file), { code: "EACCES" });
    vi.spyOn(fs, "lstat").mockRejectedValueOnce(fault);
    add("第二批");
    await stream.handleVideoCompleted();
    expect(opens).toHaveBeenCalledOnce();
    expect((await opens.mock.results[0].value).fd).toBe(-1);
    expect(error).toHaveBeenCalledOnce();
    expect(error.mock.calls[0].join(" ")).not.toContain(file);
    expect(warn).not.toHaveBeenCalled();
    const xml = await fs.readFile(file, "utf8");
    expect(XMLValidator.validate(xml)).toBe(true);
    expect(xml.match(/第.批/g)).toEqual(["第一批", "第二批"]);
    expect(completed).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  function afterAppendClosed(change: () => Promise<void>) {
    const open = fs.open.bind(fs);
    return vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        await change();
      };
      return handle;
    });
  }

  it.each(["半个汉字", "整个尾批", "仅结束标签"])(
    "停录尾批交付：关闭时截断（%s），按已写前缀只补齐缺口",
    async (mode) => {
      const { stream, file, completed, add, error } = await startedStream();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const offset = (await fs.stat(file)).size;
      let expected!: Uint8Array;
      const opens = afterAppendClosed(async () => {
        expected = await fs.readFile(file);
        const end =
          mode === "半个汉字" ? expected.indexOf(new TextEncoder().encode("第")[0], offset) + 1 : offset;
        await fs.truncate(file, end);
      });
      if (mode !== "仅结束标签") add("第二批");
      await Promise.all([stream.handleVideoCompleted(), stream.handleVideoCompleted()]);
      const saved = await fs.readFile(file);
      expect(saved.equals(expected)).toBe(true);
      const xml = saved.toString("utf8");
      expect(XMLValidator.validate(xml)).toBe(true);
      expect(xml.match(/<\/i>/g)).toHaveLength(1);
      expect(xml.match(/第.批/g)).toEqual(mode === "仅结束标签" ? ["第一批"] : ["第一批", "第二批"]);
      expect(opens).toHaveBeenCalledTimes(2);
      for (const result of opens.mock.results) expect((await result.value).fd).toBe(-1);
      expect(error).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledOnce();
      expect(completed).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["损及前批", "额外字节", "尾批前缀不符"])(
    "停录尾批交付：关闭时发现%s，保持现场且不提示已恢复",
    async (mode) => {
      const { stream, file, completed, add, error } = await startedStream();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const offset = (await fs.stat(file)).size;
      let expected!: Uint8Array;
      const opens = afterAppendClosed(async () => {
        if (mode === "额外字节") {
          await fs.appendFile(file, "X");
        } else {
          await fs.truncate(file, mode === "损及前批" ? offset - 1 : offset);
          if (mode === "尾批前缀不符") await fs.appendFile(file, "X");
        }
        expected = await fs.readFile(file);
      });
      add("第二批");
      await stream.handleVideoCompleted();
      expect((await fs.readFile(file)).equals(expected)).toBe(true);
      expect(error).toHaveBeenCalledOnce();
      expect(warn).not.toHaveBeenCalled();
      expect(opens).toHaveBeenCalledTimes(mode === "尾批前缀不符" ? 2 : 1);
      for (const result of opens.mock.results) expect((await result.value).fd).toBe(-1);
      expect(completed).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("停录尾批交付：只在收尾检查路径，两次停录都等待检查返回", async () => {
    const { stream, file, add, error, completed } = await startedStream();
    const pause = barrier();
    const lstat = fs.lstat.bind(fs);
    const checks = vi.spyOn(fs, "lstat").mockImplementationOnce(async (...args) => {
      await pause.gate;
      return lstat(...args);
    });
    const { opens, waitForClose } = observeFileCloses();
    add("第二批");
    await vi.advanceTimersByTimeAsync(10_000);
    await waitForClose();
    expect(checks).not.toHaveBeenCalled();
    add("第三批");
    const stopped = vi.fn();
    const first = stream.handleVideoCompleted().then(stopped);
    const again = stream.handleVideoCompleted().then(stopped);
    try {
      await waitForIo(() => checks.mock.calls.length > 0 || stopped.mock.calls.length > 0);
      expect(stopped).not.toHaveBeenCalled();
      expect(completed).not.toHaveBeenCalled();
      expect(opens).toHaveBeenCalledTimes(2);
      for (const result of opens.mock.results) expect((await result.value).fd).toBe(-1);
      add("停止后");
    } finally {
      pause.release();
      await Promise.all([first, again]);
    }
    expect(checks).toHaveBeenCalledExactlyOnceWith(file, { bigint: true });
    expect(stopped).toHaveBeenCalledTimes(2);
    expect(completed).toHaveBeenCalledOnce();
    expect(completed.mock.calls[0][0].stats.danmaNum).toBe(3);
    const xml = await fs.readFile(file, "utf8");
    expect(XMLValidator.validate(xml)).toBe(true);
    expect(xml.match(/第.批/g)).toEqual(["第一批", "第二批", "第三批"]);
    expect(xml).not.toContain("停止后");
    expect(error).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("停录尾批交付：发现缺口后、打开补写前换成相同前缀的副本，拒绝续写", async () => {
    const { stream, file, add, error, completed } = await startedStream();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const moved = file + ".moved";
    const open = fs.open.bind(fs);
    const opens = afterAppendClosed(async () => {
      await fs.truncate(file, (await fs.stat(file)).size - 2);
    });
    opens.mockImplementationOnce(async (...args) => {
      await fs.rename(file, moved);
      await fs.writeFile(file, await fs.readFile(moved), { flag: "wx" });
      return open(...args);
    });
    add("第二批");
    await stream.handleVideoCompleted();
    const original = await fs.readFile(moved, "utf8");
    expect(original.endsWith("</")).toBe(true);
    expect(await fs.readFile(file, "utf8")).toBe(original);
    expect(opens).toHaveBeenCalledTimes(2);
    for (const result of opens.mock.results) expect((await result.value).fd).toBe(-1);
    expect(error).toHaveBeenCalledOnce();
    expect(warn).not.toHaveBeenCalled();
    expect(completed).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("最终追加写到半个汉字才失败时补全本批和结束标签", async () => {
    const { stream, completed, add, file, error } = await startedStream();
    const recovered = vi.spyOn(console, "warn").mockImplementation(() => {});
    failAppend("半个汉字");
    add("第二批");
    await stream.handleVideoCompleted();
    const xml = await fs.readFile(file, "utf8");
    expect(xml).toContain(">第二批</d>");
    expect(xml).not.toContain("\uFFFD");
    expect(xml.match(/<d /g)).toHaveLength(2);
    expect(xml.endsWith("</i>")).toBe(true);
    expect(error).not.toHaveBeenCalled();
    expect(recovered).toHaveBeenCalledOnce();
    expect(completed).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("最终追加句柄 stat 临时失败后仍补齐尾批和结束标签", async () => {
    const { stream, completed, add, file, error } = await startedStream();
    const open = fs.open.bind(fs);
    let failStat = true;
    const opens = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (failStat) {
        failStat = false;
        vi.spyOn(handle, "stat").mockRejectedValueOnce(new Error("synthetic stat EIO"));
      }
      return handle;
    });
    const recovered = vi.spyOn(console, "warn").mockImplementation(() => {});
    add("第二批");
    await stream.handleVideoCompleted();
    const xml = await fs.readFile(file, "utf8");
    expect(xml.match(/<d /g)).toHaveLength(2);
    expect(xml).toContain(">第二批</d>");
    expect(xml.endsWith("</i>")).toBe(true);
    expect(XMLValidator.validate(xml)).toBe(true);
    expect(error).not.toHaveBeenCalled();
    expect(completed).toHaveBeenCalledOnce();
    expect(recovered).toHaveBeenCalledOnce();
    expect(opens).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("首次周期写入失败后原路径被占用时不能覆盖另一份文件", async () => {
    const { stream, add, file } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const opens = vi.spyOn(fs, "open").mockRejectedValueOnce(new Error("synthetic EIO"));
    add("第一批");
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(opens.mock.results[0].value).rejects.toThrow("synthetic EIO");
    await fs.writeFile(file, "other", { flag: "wx" });
    await stream.handleVideoCompleted();
    expect(await fs.readFile(file, "utf8")).toBe("other");
    expect(error).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("周期追加报错后文件尾部不符时保留原样，不拼接新批次", async () => {
    const { stream, add, file, error } = await failedPeriodicAppend();
    await fs.appendFile(file, "foreign");
    const before = await fs.readFile(file);
    const opens = vi.spyOn(fs, "open");
    add("第三批");
    await stream.handleVideoCompleted();
    expect((await fs.readFile(file)).equals(before)).toBe(true);
    expect((await opens.mock.results[0].value).fd).toBe(-1);
    expect(error).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("周期写入成功后文件丢失，收尾不再单独创建结束标签", async () => {
    const { stream, file, dir, error, completed } = await startedStream();
    await fs.unlink(file);
    await stream.handleVideoCompleted();
    expect(await fs.readdir(dir)).toEqual([]);
    expect(error).toHaveBeenCalledOnce();
    expect(completed).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("最终追加零字节失败后按身份补写并释放资源", async () => {
    const { stream, controller, completed, add, error, file } = await startedStream();
    vi.spyOn(fs, "appendFile").mockRejectedValueOnce(new Error("synthetic disk full"));
    const recovered = vi.spyOn(console, "warn").mockImplementation(() => {});
    add("第二批");
    await stream.handleVideoCompleted();
    add("停录后");
    expect(completed.mock.calls[0][0].stats.danmaStats.danmaTimeline.data).toEqual([1, 1]);
    expect(controller.data.pendingMessages).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    expect(controller.getStats().danmaStats.danmaTimeline.data).toEqual([]);
    const xml = await fs.readFile(file, "utf8");
    expect(xml).toContain(">第二批</d>");
    expect(xml.endsWith("</i>")).toBe(true);
    expect(XMLValidator.validate(xml)).toBe(true);
    expect(error).not.toHaveBeenCalled();
    expect(recovered).toHaveBeenCalledOnce();
  });

  it("切段时尾部补写也失败，关闭句柄并继续下一段", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "xml-parts-"));
    tempDirs.push(dir);
    vi.useFakeTimers();
    const base = path.join(dir, "part");
    const stream = new StreamManager(() => base, true, false, "ffmpeg", "ts");
    const first = path.join(dir, "a.ts");
    const next = path.join(dir, "b.ts");
    await fs.writeFile(first, "a");
    await fs.writeFile(next, "b");
    const completed = vi.fn();
    stream.on("videoFileCompleted", completed);
    await stream.handleVideoStarted(`Opening '${first}' for writing`);
    const old = stream.getExtraDataController()!;
    const add = (text: string) =>
      stream.getExtraDataController()!.addMessage({ type: "comment", timestamp: Date.now(), text });
    add("第一批");
    await writeFirstBatch();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    failAppend("半个汉字");
    const open = fs.open.bind(fs);
    const opens = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (args[0] === `${base}.xml`) {
        vi.spyOn(handle, "appendFile").mockRejectedValueOnce(new Error("synthetic EIO"));
      }
      return handle;
    });
    add("第二批");
    await stream.handleVideoStarted(`Opening '${next}' for writing`);
    add("第三批");
    await stream.handleVideoCompleted();
    expect(error).toHaveBeenCalledOnce();
    expect(error.mock.calls[0][1]).toBeInstanceOf(AggregateError);
    for (const result of opens.mock.results) expect((await result.value).fd).toBe(-1);
    expect(old.data.pendingMessages).toEqual([]);
    expect(old.getStats().danmaStats.danmaTimeline.data).toEqual([]);
    expect(completed.mock.calls.map(([event]) => event.stats.danmaNum)).toEqual([2, 1]);
    expect(await fs.readFile(`${base}.ts`, "utf8")).toBe("a");
    expect(await fs.readFile(`${base}_1.ts`, "utf8")).toBe("b");
    const xml = await fs.readFile(`${base}_1.xml`, "utf8");
    expect(xml.match(/第.批/g)).toEqual(["第三批"]);
    expect(xml.endsWith("</i>")).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("空文件与尾段完整性", () => {
  it.each([false, true])("首次周期写入未决时停止，已收到首帧=%s", async (started) => {
    const { stream, completed, add, file } = await setup();
    if (started) await stream.handleVideoStarted("frame=1 fps=1");
    const { gate, release } = barrier();
    const write = fs.writeFile.bind(fs);
    const writes = vi.spyOn(fs, "writeFile").mockImplementationOnce(async (...args) => {
      await gate;
      await write(...args);
    });
    add("tail-a");
    await vi.advanceTimersByTimeAsync(10_000);
    await waitForIo(() => writes.mock.calls.length > 0);
    expect(writes).toHaveBeenCalledOnce();
    if (started) add("tail-b");
    let stopped = false;
    const stop = stream.handleVideoCompleted().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    const early = { stopped, writes: writes.mock.calls.length };
    release();
    await Promise.all([stop, writes.mock.results[0].value]);
    expect(early).toEqual({ stopped: false, writes: 1 });
    const xml = await fs.readFile(file, "utf8");
    expect(xml.match(/tail-\w/g)).toEqual(started ? ["tail-a", "tail-b"] : ["tail-a"]);
    expect(xml.match(/<\/i>/g)).toHaveLength(1);
    expect(xml.endsWith("</i>")).toBe(true);
    expect(completed).toHaveBeenCalledTimes(started ? 1 : 0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("尾段追加跨过下次周期，停止仍按顺序保存全部消息后再完成", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tail-"));
    tempDirs.push(dir);
    vi.useFakeTimers();
    const raw = path.join(dir, "part.ts");
    await fs.writeFile(raw, "v");
    const base = path.join(dir, "final");
    const stream = new StreamManager(() => base, true, false, "ffmpeg", "ts");
    const completed = vi.fn();
    stream.on("videoFileCompleted", completed);
    await stream.handleVideoStarted(`Opening '${raw}' for writing`);
    const add = (text: string) =>
      stream.getExtraDataController()!.addMessage({
        type: "comment",
        timestamp: Date.now(),
        text,
        sender: { name: "u", uid: "1" },
      });
    add("tail-a");
    await writeFirstBatch();
    const { gate, release } = barrier();
    const append = fs.appendFile.bind(fs);
    const appends = vi.spyOn(fs, "appendFile").mockImplementationOnce(async (...args) => {
      await gate;
      await append(...args);
    });
    add("tail-b");
    await vi.advanceTimersByTimeAsync(10_000);
    add("tail-c");
    await vi.advanceTimersByTimeAsync(10_000);
    add("tail-d");
    const stop = stream.handleVideoCompleted();
    await vi.advanceTimersByTimeAsync(0);
    await waitForIo(() => appends.mock.calls.length > 0);
    const count = appends.mock.calls.length;
    release();
    await Promise.all([stop, ...appends.mock.results.map((result) => result.value)]);
    const xml = await fs.readFile(`${base}.xml`, "utf8");
    expect({ count, messages: xml.match(/tail-\w/g), closed: xml.endsWith("</i>") }).toEqual({
      count: 1,
      messages: ["tail-a", "tail-b", "tail-c", "tail-d"],
      closed: true,
    });
    expect(xml.match(/<\/i>/g)).toHaveLength(1);
    expect(completed).toHaveBeenCalledExactlyOnceWith({
      filename: `${base}.ts`,
      stats: expect.objectContaining({ danmaNum: 4 }),
    });
    expect(await fs.readFile(`${base}.ts`, "utf8")).toBe("v");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("周期写入失败回填后再收尾，两次 flush 都须等待且只关闭一次", async () => {
    const { controller, stream, add, file } = await setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { gate, release } = barrier();
    vi.spyOn(fs, "writeFile").mockImplementationOnce(async () => {
      await gate;
      throw new Error("synthetic periodic failure");
    });
    add("tail-a");
    await vi.advanceTimersByTimeAsync(10_000);
    add("tail-b");
    const done = vi.fn();
    const first = controller.flush().then(done);
    const again = controller.flush().then(done);
    add("tail-c");
    await vi.advanceTimersByTimeAsync(0);
    const early = done.mock.calls.length;
    release();
    await Promise.all([first, again, stream.handleVideoCompleted()]);
    const xml = await fs.readFile(file, "utf8");
    expect({ early, messages: xml.match(/tail-\w/g) }).toEqual({
      early: 0,
      messages: ["tail-a", "tail-b"],
    });
    expect(xml.match(/<\/i>/g)).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("最后一次文件头写入失败不能再新建只有结束标签的文件", async () => {
    const { dir, stream, add } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(fs, "open").mockRejectedValueOnce(new Error("synthetic write failure"));
    add("tail-a");
    await stream.handleVideoCompleted();
    expect(error).toHaveBeenCalled();
    expect(await fs.readdir(dir)).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("零字节诊断触发重复停录时共享同一次完成", async () => {
    const { stream, completed } = await setup();
    await fs.writeFile(stream.videoFilePath, "");
    await stream.handleVideoStarted("frame=1 fps=1");
    let again: Promise<void> | undefined;
    stream.once("DebugLog", () => {
      again = stream.handleVideoCompleted();
    });
    const stop = stream.handleVideoCompleted();
    await stop;
    await again;
    expect(again).toBe(stop);
    expect(completed).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("最后一段为空时保留上一段，并闭合尾段已经落盘的弹幕", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tail-"));
    tempDirs.push(dir);
    vi.useFakeTimers();
    const base = path.join(dir, "out");
    const stream = new StreamManager(() => base, true, false, "mesio", "ts");
    const first = stream.videoFilePath.replace("%i", "1");
    const last = stream.videoFilePath.replace("%i", "2");
    await fs.writeFile(first, "a");
    await fs.writeFile(last, "");
    const completed: string[] = [];
    stream.on("videoFileCompleted", ({ filename }) => completed.push(filename));
    await stream.handleVideoStarted(`Opening segment path=${first}\nOpening segment path=${last}`);
    const previous = await fs.readFile(`${base}.xml`, "utf8");
    stream.getExtraDataController()!.addMessage({
      type: "comment",
      timestamp: Date.now(),
      text: "tail-f",
      sender: { name: "u", uid: "1" },
    });
    await writeFirstBatch();
    await stream.handleVideoCompleted();
    expect(completed).toEqual([`${base}.ts`, `${base}_1.ts`]);
    expect(await fs.readFile(completed[0], "utf8")).toBe("a");
    expect(await fs.readFile(completed[1], "utf8")).toBe("");
    expect(await fs.readFile(`${base}.xml`, "utf8")).toBe(previous);
    const tail = await fs.readFile(`${base}_1.xml`, "utf8");
    expect(tail.match(/tail-f/g)).toHaveLength(1);
    expect(tail.endsWith("</i>")).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { segmented: false, marker: "", comment: false },
    { segmented: true, marker: "", comment: false },
    { segmented: true, marker: "", comment: true },
    { segmented: true, marker: "v", comment: false },
  ])("实测尾段字节数，分段=$segmented 标记=$marker 弹幕=$comment", async ({
    segmented,
    marker,
    comment,
  }) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tail-"));
    tempDirs.push(dir);
    vi.useFakeTimers();
    const base = path.join(dir, "final");
    const stream = new StreamManager(() => base, segmented, false, "ffmpeg", "ts");
    const raw = stream.videoFilePath.replace("%03d", "000");
    await fs.writeFile(raw, marker);
    const events: string[] = [];
    const errors: string[] = [];
    stream.on("DebugLog", ({ type, text }) => {
      if (type === "error") errors.push(text);
    });
    stream.on("videoFileCreated", ({ filename }) => events.push(filename));
    stream.on("videoFileCompleted", ({ filename }) => events.push(filename));
    await stream.handleVideoStarted(segmented ? `Opening '${raw}' for writing` : "frame=1 fps=1");
    if (comment) {
      stream.getExtraDataController()!.addMessage({
        type: "comment",
        timestamp: Date.now(),
        text: "tail-e",
        sender: { name: "u", uid: "1" },
      });
    }
    await Promise.all([stream.handleVideoCompleted(), stream.handleVideoCompleted()]);
    expect(events).toEqual([`${base}.ts`, `${base}.ts`]);
    expect(await fs.readFile(events[1], "utf8")).toBe(marker);
    const files = await fs.readdir(dir);
    expect({ files: files.sort(), errors: errors.length }).toEqual({
      files: marker || comment ? ["final.ts", "final.xml"] : ["final.ts"],
      errors: marker ? 0 : 1,
    });
    if (!marker) expect(errors[0]).toContain("0 bytes");
    if (marker || comment) {
      const xml = await fs.readFile(`${base}.xml`, "utf8");
      if (comment) expect(xml).toContain("tail-e");
      expect(xml.endsWith("</i>")).toBe(true);
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    "frame=    0 fps=0.0 size= 0KiB time=N/A bitrate=N/A speed=N/A",
    "frame=0 fps=0 size=0kB time=00:00:00.00 speed=0x",
    "frame=0 fps=0",
  ])("只有零帧零进度日志时不创建空 XML 或文件事件，%s", async (line) => {
    const { dir, stream, completed } = await setup();
    const created = vi.fn();
    stream.on("videoFileCreated", created);
    await stream.handleVideoStarted(line);
    await stream.handleVideoCompleted();
    expect({
      created: created.mock.calls.length,
      completed: completed.mock.calls.length,
      files: await fs.readdir(dir),
    }).toEqual({ created: 0, completed: 0, files: [] });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    "frame=1 fps=0.0 size=0KiB time=N/A speed=N/A",
    "size=1KiB time=00:00:00.30 speed=1x",
    "frame=0 fps=0 size=1KiB time=00:00:00.30 speed=1x",
    "frame=0 fps=0 size=0KiB time=00:00:00.01 speed=1x",
    "frame=0 fps=0 Lsize=1KiB time=N/A speed=N/A",
  ])("零进度后仍接受有效视频或音频进度，%s", async (line) => {
    const { stream, completed, file, add } = await setup();
    const created = vi.fn();
    stream.on("videoFileCreated", created);
    await stream.handleVideoStarted("frame=0 fps=0");
    const early = created.mock.calls.length;
    add("tail-a");
    await stream.handleVideoStarted(line);
    await stream.handleVideoStarted(line);
    await stream.handleVideoCompleted();
    expect(early).toBe(0);
    expect(created).toHaveBeenCalledOnce();
    expect(completed).toHaveBeenCalledOnce();
    expect(await fs.readFile(file, "utf8")).toContain("tail-a");
    expect(vi.getTimerCount()).toBe(0);
  });
});

it("首帧前停止不遗留弹幕定时器，不产生空 XML 或文件事件", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "xml-stream-controller-"));
  tempDirs.push(dir);
  vi.useFakeTimers();
  const stream = new StreamManager(() => path.join(dir, "empty"), false, false, "ffmpeg", "ts");
  const onFile = vi.fn();
  stream.on("videoFileCreated", onFile);
  stream.on("videoFileCompleted", onFile);
  await stream.handleVideoCompleted();
  await stream.handleVideoStarted("frame=1 fps=1");
  await stream.handleVideoCompleted();

  expect(vi.getTimerCount()).toBe(0);
  expect(await fs.readdir(dir)).toEqual([]);
  expect(onFile).not.toHaveBeenCalled();
});

it("首帧前已有弹幕时仍保存内容并且只关闭一次 XML", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "xml-stream-controller-"));
  tempDirs.push(dir);
  vi.useFakeTimers();
  const stream = new StreamManager(() => path.join(dir, "early"), false, false, "ffmpeg", "ts");
  stream.getExtraDataController()!.addMessage({
    type: "comment",
    timestamp: Date.now(),
    text: "early message",
    sender: { name: "u", uid: "1" },
  });
  await Promise.all([stream.handleVideoCompleted(), stream.handleVideoCompleted()]);
  const xml = await fs.readFile(path.join(dir, "early.xml"), "utf8");
  expect(xml).toContain("early message");
  expect(xml.match(/<\/i>/g)).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("离线后恢复录制保留首帧前已经落盘的弹幕", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "xml-stream-controller-"));
  tempDirs.push(dir);
  vi.useFakeTimers({ now: 1_234 });
  const open = () =>
    new StreamManager(
      ({ extraMs }) => path.join(dir, extraMs ? "room_234" : "room"),
      false,
      false,
      "ffmpeg",
      "m4s",
    );
  const addComment = (stream: StreamManager, text: string) =>
    stream.getExtraDataController()!.addMessage({
      type: "comment",
      timestamp: Date.now(),
      text,
      sender: { name: "u", uid: "1" },
    });
  const interrupted = open();
  addComment(interrupted, "before offline");
  await interrupted.handleVideoCompleted();
  const oldXml = path.join(dir, "room.xml");
  const original = await fs.readFile(oldXml, "utf8");
  expect(original).toContain("before offline");
  expect(await fs.readdir(dir)).toEqual(["room.xml"]);

  await vi.advanceTimersByTimeAsync(60_000);
  const resumed = open();
  await resumed.handleVideoStarted("frame=1 fps=1");
  addComment(resumed, "after recovery");
  await resumed.handleVideoCompleted();

  const saved = await fs.readFile(oldXml, "utf8");
  expect({
    unchanged: saved === original,
    before: saved.includes("before offline"),
    after: saved.includes("after recovery"),
  }).toEqual({ unchanged: true, before: true, after: false });
  expect(resumed.videoFilePath).toBe(path.join(dir, "room_234.m4s"));
  const recovered = await fs.readFile(path.join(dir, "room_234.xml"), "utf8");
  expect(recovered).toContain("after recovery");
  expect(recovered).not.toContain("before offline");
  expect(recovered.match(/<\/i>/g)).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  { disableDanma: false, expected: "room_234_2.ts" },
  { disableDanma: true, expected: "room_234.ts" },
])("离线后恢复录制仅在写弹幕时避开已有 XML，禁用弹幕=$disableDanma", async ({
  disableDanma,
  expected,
}) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "xml-stream-controller-"));
  tempDirs.push(dir);
  vi.useFakeTimers({ now: 1_234 });
  const existing = ["room.ts", "room_234.xml", "room_234_1.ts"];
  for (const name of existing) await fs.writeFile(path.join(dir, name), "a");
  const getSavePath = vi.fn(({ extraMs }: { extraMs?: boolean }) =>
    path.join(dir, extraMs ? "room_234" : "room"),
  );
  const stream = new StreamManager(getSavePath, false, disableDanma, "ffmpeg", "ts");
  expect(stream.videoFilePath).toBe(path.join(dir, expected));
  expect(getSavePath.mock.calls).toEqual([
    [{ startTime: 1_234 }],
    [{ startTime: 1_234, extraMs: true }],
  ]);
  await stream.handleVideoStarted("frame=1 fps=1");
  await stream.handleVideoCompleted();
  for (const name of existing) expect(await fs.readFile(path.join(dir, name), "utf8")).toBe("a");
  expect(vi.getTimerCount()).toBe(0);
});

it.each([true, false])(
  "中断后遗留分段不被新录制覆盖，恢复只完成新文件一次，弹幕=%s",
  async (disableDanma) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "segment-recovery-"));
    tempDirs.push(dir);
    vi.useFakeTimers();
    const base = path.join(dir, "room");
    const orphan = `${base}-PART000.ts`;
    await fs.writeFile(orphan, "completed-before-interruption", { flag: "wx" });
    if (!disableDanma) await fs.writeFile(`${base}.xml`, "old-xml", { flag: "wx" });

    const getSavePath = ({ extraMs }: { extraMs?: boolean }) =>
      path.join(dir, extraMs ? "room_234" : "room");
    const stream = new StreamManager(getSavePath, true, disableDanma, "ffmpeg", "ts");
    const events: string[] = [];
    stream.on("videoFileCreated", ({ filename }) => events.push(`created ${filename}`));
    stream.on("videoFileCompleted", ({ filename }) => events.push(`completed ${filename}`));

    expect(stream.videoFilePath).toBe(path.join(dir, "room_234-PART%03d.ts"));
    const current = stream.videoFilePath.replace("%03d", "000");
    await fs.writeFile(current, "after-recovery", { flag: "wx" });
    await stream.handleVideoStarted(`Opening '${current}' for writing`);
    await Promise.all([stream.handleVideoCompleted(), stream.handleVideoCompleted()]);

    expect(events).toEqual([
      `created ${path.join(dir, disableDanma ? "room.ts" : "room_234.ts")}`,
      `completed ${path.join(dir, disableDanma ? "room.ts" : "room_234.ts")}`,
    ]);
    expect(await fs.readFile(orphan, "utf8")).toBe("completed-before-interruption");
    const finalVideo = path.join(dir, disableDanma ? "room.ts" : "room_234.ts");
    expect(await fs.readFile(finalVideo, "utf8")).toBe("after-recovery");
    const files = (await fs.readdir(dir)).sort();
    expect(files).toEqual(
      disableDanma
        ? ["room-PART000.ts", "room.ts"]
        : ["room-PART000.ts", "room.xml", "room_234.ts", "room_234.xml"],
    );
    if (!disableDanma) {
      expect(await fs.readFile(`${base}.xml`, "utf8")).toBe("old-xml");
      expect((await fs.readFile(path.join(dir, "room_234.xml"), "utf8")).endsWith("</i>")).toBe(true);
    }
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("多房间并行隔离：等价路径共用占用记录，首帧前停止可以复用", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rooms-"));
  tempDirs.push(dir);
  const open = (base: string) => new StreamManager(() => base, false, true, "ffmpeg", "ts");
  const first = open(path.join(dir, "room"));
  const name = path.sep === "\\" ? "ROOM" : "room";
  const alias = `${path.relative(".", dir)}/./${name}`;
  const second = open(alias);
  await first.handleVideoCompleted();
  const third = open(alias);
  await Promise.all([second.handleVideoCompleted(), third.handleVideoCompleted()]);
  expect(second.videoFilePath).toBe(`${alias}_1.ts`);
  expect(third.videoFilePath).toBe(`${alias}.ts`);
  expect(await fs.readdir(dir)).toEqual([]);
});

it("多房间并行隔离：视频扩展名不同时仅避让实际要写的 XML", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rooms-"));
  tempDirs.push(dir);
  vi.useFakeTimers({ now: 1_234 });
  const open = (ext: "ts" | "m4s", disableDanma = false) =>
    new StreamManager(
      ({ extraMs }) => path.join(dir, extraMs ? "room_234" : "room"),
      false,
      disableDanma,
      "ffmpeg",
      ext,
    );
  const first = open("ts");
  const second = open("m4s");
  const noXml = open("m4s", true);
  for (const [index, stream] of [first, second].entries()) {
    stream.getExtraDataController()!.addMessage({
      type: "comment",
      timestamp: Date.now(),
      text: `room-${index}`,
      sender: { name: "u", uid: "1" },
    });
  }
  await noXml.handleVideoCompleted();
  await second.handleVideoCompleted();
  await first.handleVideoCompleted();
  expect([first, second, noXml].map((stream) => path.basename(stream.videoFilePath))).toEqual([
    "room.ts",
    "room_234.m4s",
    "room.m4s",
  ]);
  const contents = [];
  for (const base of ["room", "room_234"]) {
    const xml = await fs.readFile(path.join(dir, `${base}.xml`), "utf8");
    contents.push(xml.match(/room-\d/g));
  }
  expect(contents).toEqual([["room-0"], ["room-1"]]);
  expect(vi.getTimerCount()).toBe(0);
});

it("多房间并行隔离：不同源文件在切段时选中相同标题，各自保留视频和弹幕", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rooms-"));
  tempDirs.push(dir);
  vi.useFakeTimers({ now: 1_234 });
  const rooms = ["a", "b"].map((name) => {
    const stream = new StreamManager(
      ({ title, extraMs }) => path.join(dir, (title ?? name) + (extraMs ? "_234" : "")),
      true,
      false,
      "mesio",
      "ts",
      { onUpdateLiveInfo: async () => ({ title: "shared" }) },
    );
    const raw = stream.videoFilePath.replace("%i", "1");
    const created = vi.fn();
    const completed = vi.fn();
    stream.on("videoFileCreated", created);
    stream.on("videoFileCompleted", completed);
    return { name, stream, raw, created, completed };
  });

  for (const { name, raw } of rooms) await fs.writeFile(raw, name, { flag: "wx" });
  // 两边都已发出创建事件，但尚未重命名或写入 XML。
  await Promise.all(
    rooms.map(({ stream, raw }) => stream.handleVideoStarted(`Opening segment path=${raw}`)),
  );
  for (const { name, stream } of rooms) {
    stream.getExtraDataController()!.addMessage({
      type: "comment",
      timestamp: Date.now(),
      text: `only-${name}`,
      sender: { name, uid: "1" },
    });
  }
  for (const { stream } of rooms) await stream.handleVideoCompleted();

  const saved = [];
  for (const { raw, created, completed } of rooms) {
    const [{ filename }] = completed.mock.calls[0];
    expect(created).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ filename, rawFilename: raw }),
    );
    expect(completed).toHaveBeenCalledExactlyOnceWith({
      filename,
      stats: expect.objectContaining({ danmaNum: 1 }),
    });
    const xml = await fs.readFile(filename.replace(/\.ts$/, ".xml"), "utf8");
    const marker = await fs.readFile(filename, "utf8");
    saved.push([path.basename(filename), marker, xml.match(/only-\w/g)]);
  }
  expect(saved).toEqual([
    ["shared.ts", "a", ["only-a"]],
    ["shared_234.ts", "b", ["only-b"]],
  ]);
  expect(vi.getTimerCount()).toBe(0);
});

it("重复分段日志不能提前移走在录文件或拆开同一段的弹幕", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "xml-stream-controller-"));
  tempDirs.push(dir);
  vi.useFakeTimers();
  const raw = path.join(dir, "raw.flv");
  await fs.writeFile(raw, "a");
  const stream = new StreamManager(() => path.join(dir, "out"), true, false, "bililive", "flv");
  const completed = vi.fn();
  stream.on("videoFileCompleted", completed);
  const comment = (text: string) =>
    stream.getExtraDataController()!.addMessage({
      type: "comment",
      timestamp: Date.now(),
      text,
      sender: { name: "u", uid: "1" },
    });
  await stream.handleVideoStarted(`[1] 创建录制文件 '${raw}'`);
  comment("before duplicate");
  await stream.handleVideoStarted(`[2] 创建录制文件 '${raw}'`);
  expect(await fs.readdir(dir)).toEqual(["raw.flv"]);
  expect(completed).not.toHaveBeenCalled();
  comment("after duplicate");
  await Promise.all([stream.handleVideoCompleted(), stream.handleVideoCompleted()]);
  expect(completed).toHaveBeenCalledExactlyOnceWith({
    filename: path.join(dir, "out.flv"),
    stats: expect.objectContaining({ danmaNum: 2 }),
  });
  expect(await fs.readFile(path.join(dir, "out.flv"), "utf8")).toBe("a");
  const xml = await fs.readFile(path.join(dir, "out.xml"), "utf8");
  expect(xml).toContain("before duplicate");
  expect(xml).toContain("after duplicate");
  expect(xml.match(/<\/i>/g)).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("标题延迟回退后，同一毫秒入队的同名分段应各自保留文件和 XML", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "xml-stream-controller-"));
  tempDirs.push(dir);
  const parts = ["a", "b", "c", "d"];
  for (const part of parts) {
    await fs.writeFile(path.join(dir, `${part}.ts`), part);
  }
  const existingXml = path.join(dir, "base_234_2.xml");
  await fs.writeFile(existingXml, "keep");
  vi.useFakeTimers();
  vi.setSystemTime(1234);
  const stream = new StreamManager(
    ({ title, startTime, extraMs }) =>
      path.join(dir, (title ?? "base") + (extraMs ? `_${startTime % 1000}` : "")),
    true,
    false,
    "mesio",
    "ts",
    {
      onUpdateLiveInfo: vi
        .fn()
        .mockImplementationOnce(
          () => new Promise((_, reject) => setTimeout(() => reject(new Error("no title")), 50)),
        )
        .mockRejectedValue(new Error("no title")),
    },
  );
  const created: string[] = [];
  const completed: string[] = [];
  stream.on("videoFileCreated", ({ filename, rawFilename }) => {
    created.push(filename);
    stream.getExtraDataController()!.addMessage({
      type: "comment",
      timestamp: Date.now(),
      text: path.basename(rawFilename),
      sender: { name: "u", uid: "1" },
    });
  });
  stream.on("videoFileCompleted", ({ filename }) => completed.push(filename));
  const chunk = parts.map((part) => `Opening segment path=${path.join(dir, part)}.ts`).join("\n");
  const starting = stream.handleVideoStarted(chunk);
  const stopping = stream.handleVideoCompleted();
  await vi.advanceTimersByTimeAsync(50);
  await Promise.all([starting, stopping]);

  expect(completed).toEqual(created);
  const contents = await Promise.all(completed.map((file) => fs.readFile(file, "utf8")));
  expect(contents).toEqual(parts);
  expect(completed.map((file) => path.basename(file))).toEqual([
    "base.ts",
    "base_234.ts",
    "base_234_1.ts",
    "base_234_3.ts",
  ]);
  expect(await fs.readFile(existingXml, "utf8")).toBe("keep");
  for (const [index, file] of completed.entries()) {
    const xml = await fs.readFile(file.replace(/\.ts$/, ".xml"), "utf8");
    expect(xml).toContain(`>${parts[index]}.ts<`);
    expect(xml.match(/<\/i>/g)).toHaveLength(1);
  }
  expect(vi.getTimerCount()).toBe(0);
});

describe("createRecordExtraDataController", () => {
  it("should aggregate danma count and 10-second buckets from comment messages", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "xml-stream-controller-"));
    tempDirs.push(tempDir);

    const controller = createRecordExtraDataController(path.join(tempDir, "record.xml"));
    const startTimestamp = controller.data.meta.recordStartTimestamp;

    controller.addMessage({
      type: "comment",
      timestamp: startTimestamp,
      text: "first",
      sender: { name: "u1", uid: "1" },
    });
    controller.addMessage({
      type: "comment",
      timestamp: startTimestamp + 9_999,
      text: "second",
      sender: { name: "u2", uid: "2" },
    });
    controller.addMessage({
      type: "comment",
      timestamp: startTimestamp + 10_000,
      text: "third",
      sender: { name: "u1", uid: "1" },
    });
    controller.addMessage({
      type: "comment",
      timestamp: startTimestamp + 22_000,
      text: "fourth",
      sender: { name: "u3", uid: "3" },
    });

    expect(controller.getStats()).toEqual({
      danmaNum: 4,
      uniqMember: 3,
      scNum: 0,
      guardNum: 0,
      danmaStats: {
        danmaTimeline: {
          interval: 10,
          data: [2, 1, 1],
        },
      },
    });

    await controller.flush();
  });
});
