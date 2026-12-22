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
const rustEnginePath = process.env.DANMU_RUST_ENGINE_PATH;\nconst reportPath = process.env.DANMU_XML_BENCH_REPORT_PATH;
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
let events: { sourceType: "danmu" | "sc" | "guard" | "gift"; item: Record<string, any> }[] = [];\nlet benchmarkEnvironment: Record<string, unknown> = {};\nconst benchmarkResults: Record<string, unknown>[] = [];\nlet finalMemory: ReturnType<typeof memorySnapshot> | undefined;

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
      await writeChunk(stream, `<d p="${timestamp.toFixed(3)},1,25,16777215,1730000000000,0,${index},${index},0" user="${user}"${raw}>danmu-${index}</d>${separator}`);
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
  const lines = createInterface({ input: createReadStream(filePath, { encoding: "utf8" }), crlfDelay: Infinity });
  try {
    for await (const line of lines) data += line.replace(/raw=".*?"/, "") + "\n";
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



async function runRustXmlStream(filePath: string) {
  if (!rustEnginePath) throw new Error("DANMU_RUST_ENGINE_PATH is not configured");

  const child = spawn(rustEnginePath, [], {
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    },
  );

  const counts = { danmu: 0, sc: 0, gift: 0, guard: 0 };
  let summary:
    | {
        counts?: Record<string, number>;
        processMemory?: Record<string, number> | null;
      }
    | undefined;
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });

  child.stdin.end(
    JSON.stringify({
      operation: "streamXmlEvents",
      inputPath: filePath,
      parseRaw: false,
    }),
  );

  try {
    for await (const line of lines) {
      if (!line) continue;
      const record = JSON.parse(line) as {
        type?: string;
        counts?: Record<string, number>;
        processMemory?: Record<string, number> | null;
      };
      if (record.type === "summary") {
        summary = record;
        continue;
      }
      const key = record.type === "d" ? "danmu" : record.type;
      if (key !== "danmu" && key !== "sc" && key !== "gift" && key !== "guard") {
        throw new Error(`Unexpected Rust XML event type: ${record.type}`);
      }
      counts[key] += 1;
    }
  } catch (error) {
    child.kill();
    throw error;
  }

  const { code, signal } = await exit;
  if (code !== 0) {
    throw new Error(`Rust XML sidecar exited with code ${code} (signal ${signal}): ${stderr}`);
  }
  if (!summary || JSON.stringify(summary.counts) !== JSON.stringify(counts)) {
    throw new Error(`Rust XML sidecar summary mismatch: ${JSON.stringify({ counts, summary })}`);
  }
  if (!summary.processMemory) {
    throw new Error("Rust XML sidecar did not report Windows process memory metrics");
  }

  const expected = { danmu: itemCount, sc: itemCount, gift: itemCount, guard: itemCount };
  if (JSON.stringify(counts) !== JSON.stringify(expected)) {
    throw new Error(`Rust XML sidecar event count mismatch: ${JSON.stringify({ counts, expected })}`);
  }

  return { counts, processMemory: summary.processMemory };
}

function memorySnapshot() {
  const usage = process.memoryUsage();
  return {
    heapUsedMiB: Number((usage.heapUsed / 1024 / 1024).toFixed(1)),
    rssMiB: Number((usage.rss / 1024 / 1024).toFixed(1)),
  };
}

async function measure(name: string, operation: () => unknown | Promise<unknown>) {
  const samples: number[] = [];
  const processMemorySamples: Record<string, number>[] = [];
  for (let index = 0; index < iterations + 1; index++) {
    if (global.gc) global.gc();
    const started = performance.now();
    const result = await operation();
    const elapsed = performance.now() - started;
    if (index > 0) {
      samples.push(elapsed);
      if (result && typeof result === "object" && "processMemory" in result) {
        const memory = (result as { processMemory?: unknown }).processMemory;
        if (memory && typeof memory === "object") {
          processMemorySamples.push(memory as Record<string, number>);
        }
      }
    }
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const processMemoryMedianMiB = processMemorySamples.length
    ? Object.fromEntries(
        ["workingSetBytes", "peakWorkingSetBytes", "privateBytes", "peakPagefileBytes"].map((key) => {
          const values = processMemorySamples
            .map((sample) => sample[key])
            .filter((value): value is number => Number.isFinite(value))
            .sort((a, b) => a - b);
          return [
            key,
            values.length
              ? Number((values[Math.floor(values.length / 2)] / 1024 / 1024).toFixed(1))
              : null,
          ];
        }),
      )
    : undefined;
  return {
    name,
    samples: samples.length,
    medianMs: Number(sorted[Math.floor(sorted.length / 2)].toFixed(3)),
    minMs: Number(sorted[0].toFixed(3)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(3)),
    ...(processMemoryMedianMiB ? { processMemoryMedianMiB } : {}),
  };
}

describe.skipIf(!process.argv.some((arg) => arg.endsWith("danmuXml.test.ts")) )(
  "Danmu XML profiling (synthetic; no production behavior changes)",
  () => {
    beforeAll(async () => {
      workspace = await mkdtemp(join(tmpdir(), "bililive-danmu-xml-profile-"));
      singleLinePath = join(workspace, "synthetic-single-line.xml");
      multiLinePath = join(workspace, "synthetic-multi-line.xml");
      if (rustEnginePath) await stat(rustEnginePath);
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
      benchmarkEnvironment = {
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
      };
      console.info("[danmu-xml-profile] environment", benchmarkEnvironment);
    });

    afterAll(async () => {
      finalMemory = memorySnapshot();
      if (reportPath) {
        await writeFile(
          reportPath,
          JSON.stringify(
            {
              environment: benchmarkEnvironment,
              results: benchmarkResults,
              finalMemory,
            },
            null,
            2,
          ),
          "utf8",
        );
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
      ...(rustEnginePath
        ? [
            ["Rust quick-xml NDJSON stream (single-line; spawn + parse + IPC)", () => runRustXmlStream(singleLinePath)] as [string, () => unknown | Promise<unknown>],
            ["Rust quick-xml NDJSON stream (multi-line; spawn + parse + IPC)", () => runRustXmlStream(multiLinePath)] as [string, () => unknown | Promise<unknown>],
          ]
        : []),
      ["parseXmlObj parser + recursive extraction", () => parseXmlObj(xml)],
      ["processXmlItems default bucketing", () => processXmlItems(events, "")],
      ["processXmlItems custom filter", () => processXmlItems(events, eventFilter)],
      ["generateMergedXmlContent serialization", () => {
        const buckets = processXmlItems(events, eventFilter);
        return generateMergedXmlContent(buckets.danmu, buckets.gift, buckets.sc, buckets.guard, {
          user_name: "benchmark",
          room_id: "0",
        });
      }],
    ];

    for (const [name, operation] of cases) {
      it(`profiles: ${name}`, async () => {
        const result = await measure(name, operation);\n        benchmarkResults.push(result);\n        console.info("[danmu-xml-profile] result", result);
      });
    }

    it("reports final memory snapshot", () => {
      finalMemory = memorySnapshot();\n      console.info("[danmu-xml-profile] memory after measurements", finalMemory);
    });
  },
);
