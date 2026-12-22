import { createReadStream, createWriteStream } from "node:fs";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import { XMLParser } from "fast-xml-parser";
import { afterAll, beforeAll, describe, it } from "vitest";

import { parseXmlObj } from "../src/danmu/index.js";
import { generateMergedXmlContent, processXmlItems } from "../src/task/danmu.js";

const itemCount = Math.max(100, Number(process.env.DANMU_XML_BENCH_COUNT ?? 10_000));
const rawPayloadBytes = Math.max(0, Number(process.env.DANMU_XML_BENCH_RAW_BYTES ?? 128));
const iterations = Math.max(1, Number(process.env.DANMU_XML_BENCH_ITERATIONS ?? 5));
const rawPayload = "x".repeat(rawPayloadBytes);
const parser = new XMLParser({
  ignoreAttributes: ["raw"],
  parseTagValue: false,
  isArray: (name) => ["d", "gift", "guard", "sc"].includes(name),
});

let workspace = "";
let singleLinePath = "";
let multiLinePath = "";
let xml = "";
let parsed: Awaited<ReturnType<typeof parseXmlObj>>;
let events: { sourceType: "danmu" | "sc" | "guard" | "gift"; item: Record<string, any> }[] = [];
const profileResults: Record<string, unknown>[] = [];
let memoryBeforeMeasurements: ReturnType<typeof memorySnapshot> | null = null;
const rustEnginePath = process.env.DANMU_RUST_ENGINE_PATH;

async function runRustStreamingSidecar() {
  if (!rustEnginePath) throw new Error("DANMU_RUST_ENGINE_PATH is required for Rust profiling");
  const child = spawn(rustEnginePath, [], {
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
    if (stderr.length > 16 * 1024) stderr = stderr.slice(-16 * 1024);
  });

  const exitPromise = new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? -1));
  });
  const lines = createInterface({ input: child.stdout });
  const counts = { danmu: 0, sc: 0, gift: 0, guard: 0 };
  let processMemory: Record<string, number> | null = null;
  let summaryCounts: typeof counts | null = null;
  let summarySeen = false;

  child.stdin.end(JSON.stringify({
    operation: "streamXmlEvents",
    inputPath: singleLinePath,
    parseRaw: false,
  }));

  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const item = JSON.parse(line) as {
        type?: string;
        counts?: typeof counts;
        processMemory?: Record<string, number> | null;
      };
      if (item.type === "summary") {
        summarySeen = true;
        summaryCounts = item.counts ?? null;
        processMemory = item.processMemory ?? null;
      } else if (item.type === "d") {
        counts.danmu += 1;
      } else if (item.type === "sc" || item.type === "gift" || item.type === "guard") {
        counts[item.type] += 1;
      }
    }
  } finally {
    lines.close();
  }

  const exitCode = await exitPromise;
  if (exitCode !== 0) {
    throw new Error(`Rust sidecar exited with code ${exitCode}: ${stderr}`);
  }
  const expected = { danmu: itemCount, sc: itemCount, gift: itemCount, guard: itemCount };
  if (!summarySeen || JSON.stringify(summaryCounts) !== JSON.stringify(expected)) {
    throw new Error(`Rust summary counts mismatch: ${JSON.stringify({ summaryCounts, expected })}`);
  }
  if (process.platform === "win32") {
    const memoryKeys = ["workingSetBytes", "peakWorkingSetBytes", "privateBytes", "peakPagefileBytes"];
    if (!processMemory || memoryKeys.some((key) => !Number.isFinite(processMemory?.[key]) || (processMemory?.[key] ?? 0) <= 0)) {
      throw new Error(`Rust Windows process memory counters missing or invalid: ${JSON.stringify(processMemory)}`);
    }
  }
  if (JSON.stringify(counts) !== JSON.stringify(expected)) {
    throw new Error(`Rust event counts mismatch: ${JSON.stringify({ counts, expected })}`);
  }
  return { counts, processMemory };
}

const writeChunk = async (stream: ReturnType<typeof createWriteStream>, chunk: string) => {
  if (!stream.write(chunk)) await once(stream, "drain");
};

async function writeSyntheticXml(filePath: string, multiline: boolean) {
  const stream = createWriteStream(filePath, { encoding: "utf8" });
  const separator = multiline ? "\n" : "";
  try {
    await writeChunk(stream, `<?xml version="1.0" encoding="utf-8"?>${separator}<i>${separator}`);
    for (let index = 0; index < itemCount; index++) {
      const timestamp = (index % 86_400) + 0.125;
      const user = `user-${index % 2_000}`;
      const raw = rawPayload ? ` raw="${rawPayload}"` : "";
      await writeChunk(
        stream,
        `<d p="${timestamp.toFixed(3)},1,25,16777215,1730000000000,0,${index},${index},0" user="${user}"${raw}>danmu-${index}</d>${separator}`,
      );
      await writeChunk(stream, `<sc ts="${timestamp.toFixed(3)}" user="${user}" price="30"${raw}>sc-${index}</sc>${separator}`);
      await writeChunk(stream, `<gift ts="${timestamp.toFixed(3)}" user="${user}" giftname="gift" giftcount="1"${raw}/>${separator}`);
      await writeChunk(stream, `<guard ts="${timestamp.toFixed(3)}" user="${user}" giftname="guard"${raw}/>${separator}`);
    }
    await writeChunk(stream, `</i>${separator}`);
    stream.end();
    await once(stream, "finish");
  } catch (error) {
    stream.destroy();
    throw error;
  }
}

async function readByLegacyLineAccumulation(filePath: string) {
  let data = "";
  const lines = createInterface({
    input: createReadStream(filePath, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  try {
    for await (const line of lines) {
      data += line.replace(/raw=".*?"/, "") + "\n";
    }
  } finally {
    lines.close();
  }
  return data;
}

const eventFilter = `
function filter(type, item) {
  const timestamp = type === "danmu"
    ? Number(item["@_p"].split(",")[0])
    : Number(item["@_ts"]);
  return timestamp % 2 < 1;
}
`;

function memorySnapshot() {
  const usage = process.memoryUsage();
  return {
    heapUsedMiB: Number((usage.heapUsed / 1024 / 1024).toFixed(1)),
    rssMiB: Number((usage.rss / 1024 / 1024).toFixed(1)),
  };
}

async function measure(name: string, operation: () => unknown | Promise<unknown>) {
  const samples: number[] = [];
  for (let index = 0; index < iterations + 1; index++) {
    if (global.gc) global.gc();
    const started = performance.now();
    await operation();
    const elapsed = performance.now() - started;
    if (index > 0) samples.push(elapsed);
  }
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    name,
    samples: samples.length,
    medianMs: Number(sorted[Math.floor(sorted.length / 2)].toFixed(3)),
    minMs: Number(sorted[0].toFixed(3)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(3)),
  };
}

describe("Danmu XML profiling (synthetic; no production behavior changes)", () => {
  beforeAll(async () => {
    workspace = await mkdtemp(join(tmpdir(), "bililive-danmu-xml-profile-"));
    singleLinePath = join(workspace, "synthetic-single-line.xml");
    multiLinePath = join(workspace, "synthetic-multi-line.xml");
    await writeSyntheticXml(singleLinePath, false);
    await writeSyntheticXml(multiLinePath, true);
    xml = await readByLegacyLineAccumulation(singleLinePath);
    parsed = await parseXmlObj(xml);
    events = [
      ...parsed.danmuku.map((item) => ({ sourceType: "danmu" as const, item })),
      ...parsed.sc.map((item) => ({ sourceType: "sc" as const, item })),
      ...parsed.guard.map((item) => ({ sourceType: "guard" as const, item })),
      ...parsed.gift.map((item) => ({ sourceType: "gift" as const, item })),
    ];
    memoryBeforeMeasurements = memorySnapshot();
    console.info("[danmu-xml-profile] environment", {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      itemCountPerType: itemCount,
      rawPayloadBytesPerRecord: rawPayloadBytes,
      iterations,
      singleLineFileBytes: (await stat(singleLinePath)).size,
      multiLineFileBytes: (await stat(multiLinePath)).size,
      parsedInputBytes: Buffer.byteLength(xml),
      counts: {
        danmu: parsed.danmuku.length,
        sc: parsed.sc.length,
        guard: parsed.guard.length,
        gift: parsed.gift.length,
      },
      memoryAfterFixtureParse: memorySnapshot(),
    });
  });

  afterAll(async () => {
    const reportPath = process.env.DANMU_XML_BENCH_REPORT_PATH;
    if (reportPath) {
      await writeFile(reportPath, JSON.stringify({
        environment: {
          node: process.version,
          platform: process.platform,
          arch: process.arch,
          itemCountPerType: itemCount,
          rawPayloadBytesPerRecord: rawPayloadBytes,
          iterations,
          singleLineFileBytes: singleLinePath ? (await stat(singleLinePath)).size : 0,
          multiLineFileBytes: multiLinePath ? (await stat(multiLinePath)).size : 0,
        },
        memory: {
          afterFixtureParse: memoryBeforeMeasurements,
          afterMeasurements: memorySnapshot(),
        },
        profiles: profileResults,
      }, null, 2), "utf8");
      console.info("[danmu-xml-profile] report written", reportPath);
    }
    if (workspace) await rm(workspace, { recursive: true, force: true });
  });

  const cases: [string, () => unknown | Promise<unknown>][] = [
    ["file read + global raw stripping (single-line)", async () => {
      const source = await readFile(singleLinePath, "utf8");
      return source.replace(/raw=".*?"/g, "");
    }],
    ["legacy readline accumulation (single-line)", () => readByLegacyLineAccumulation(singleLinePath)],
    ["legacy readline accumulation (multi-line)", () => readByLegacyLineAccumulation(multiLinePath)],
    ["fast-xml-parser parse only", () => parser.parse(xml)],
    ["parseXmlObj parser + recursive extraction", () => parseXmlObj(xml)],
    ["TypeScript end-to-end (legacy file read + raw stripping + parseXmlObj)", async () => {
      const source = await readByLegacyLineAccumulation(singleLinePath);
      return parseXmlObj(source);
    }],
    ["processXmlItems default bucketing", () => processXmlItems(events, "")],
    ["processXmlItems custom filter", () => processXmlItems(events, eventFilter)],
    ["generateMergedXmlContent serialization", () => {
      const buckets = processXmlItems(events, eventFilter);
      return generateMergedXmlContent(
        buckets.danmu,
        buckets.gift,
        buckets.sc,
        buckets.guard,
        { user_name: "benchmark", room_id: "0" },
      );
    }],
  ];

  for (const [name, operation] of cases) {
    it(`profiles: ${name}`, async () => {
      const result = await measure(name, operation);
      profileResults.push(result);
      console.info("[danmu-xml-profile] result", result);
    }, 60_000);
  }

  if (rustEnginePath) {
    it("profiles Rust streaming sidecar end-to-end (startup + XML + NDJSON IPC)", async () => {
      const runs: Awaited<ReturnType<typeof runRustStreamingSidecar>>[] = [];
      const result = await measure("Rust streamXmlEvents end-to-end", async () => {
        runs.push(await runRustStreamingSidecar());
      });
      const measuredRuns = runs.slice(1);
      const memoryFields = ["workingSetBytes", "peakWorkingSetBytes", "privateBytes", "peakPagefileBytes"] as const;
      const memoryMedian: Record<string, number | null> = {};
      for (const field of memoryFields) {
        const values = measuredRuns
          .map((run) => run.processMemory?.[field])
          .filter((value): value is number => typeof value === "number")
          .sort((a, b) => a - b);
        memoryMedian[field] = values.length ? values[Math.floor(values.length / 2)] : null;
      }
      const profile = {
        ...result,
        counts: measuredRuns[0]?.counts,
        processMemoryMedianBytes: memoryMedian,
        measuredRuns: measuredRuns.length,
      };
      profileResults.push(profile);
      console.info("[danmu-xml-profile] Rust sidecar result", profile);
    }, 60_000);
  } else {
    it.skip("profiles Rust streaming sidecar (set DANMU_RUST_ENGINE_PATH)", () => {});
  }

  it("reports final memory snapshot", () => {
    console.info("[danmu-xml-profile] memory after measurements", memorySnapshot());
  });
});
