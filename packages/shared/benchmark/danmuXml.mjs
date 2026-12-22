import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import { XMLParser } from "fast-xml-parser";
import { parseXmlObj } from "../lib/danmu/index.js";
import { generateMergedXmlContent, processXmlItems } from "../lib/task/danmu.js";

const itemCount = Math.max(100, Number(process.env.DANMU_XML_BENCH_COUNT ?? 10_000));
const rawPayloadBytes = Math.max(0, Number(process.env.DANMU_XML_BENCH_RAW_BYTES ?? 128));
const iterations = Math.max(1, Number(process.env.DANMU_XML_BENCH_ITERATIONS ?? 5));
const warmupIterations = 1;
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
let parsed;
let events = [];

const writeChunk = async (stream, chunk) => {
  if (!stream.write(chunk)) await once(stream, "drain");
};

async function writeSyntheticXml(filePath, multiline) {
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

async function readByLegacyLineAccumulation(filePath) {
  let data = "";
  const lines = createInterface({
    input: createReadStream(filePath, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  try {
    for await (const line of lines) {
      // Mirrors processRawStream() in src/danmu/index.ts.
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

async function measure(name, operation) {
  const samples = [];
  for (let index = 0; index < warmupIterations + iterations; index++) {
    if (global.gc) global.gc();
    const started = performance.now();
    const result = await operation();
    const elapsed = performance.now() - started;
    if (index >= warmupIterations) samples.push(elapsed);
    // Drop large return values before the next sample.
    void result;
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  return {
    name,
    samples: samples.length,
    medianMs: Number(median.toFixed(3)),
    minMs: Number(sorted[0].toFixed(3)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(3)),
  };
}

async function main() {
  workspace = await mkdtemp(join(tmpdir(), "bililive-danmu-xml-profile-"));
  singleLinePath = join(workspace, "synthetic-single-line.xml");
  multiLinePath = join(workspace, "synthetic-multi-line.xml");
  await writeSyntheticXml(singleLinePath, false);
  await writeSyntheticXml(multiLinePath, true);

  xml = await readByLegacyLineAccumulation(singleLinePath);
  parsed = await parseXmlObj(xml);
  events = [
    ...parsed.danmuku.map((item) => ({ sourceType: "danmu", item })),
    ...parsed.sc.map((item) => ({ sourceType: "sc", item })),
    ...parsed.guard.map((item) => ({ sourceType: "guard", item })),
    ...parsed.gift.map((item) => ({ sourceType: "gift", item })),
  ];

  const counts = {
    danmu: parsed.danmuku.length,
    sc: parsed.sc.length,
    guard: parsed.guard.length,
    gift: parsed.gift.length,
  };
  console.log("[danmu-xml-profile] environment", {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    itemCountPerType: itemCount,
    rawPayloadBytesPerRecord: rawPayloadBytes,
    iterations,
    singleLineFileBytes: (await stat(singleLinePath)).size,
    multiLineFileBytes: (await stat(multiLinePath)).size,
    parsedInputBytes: Buffer.byteLength(xml),
    counts,
    memoryAfterFixtureParse: memorySnapshot(),
  });

  const results = [];
  results.push(await measure("file read + global raw stripping (single-line)", async () => {
    const source = await readFile(singleLinePath, "utf8");
    return source.replace(/raw=".*?"/g, "");
  }));
  results.push(await measure("legacy readline accumulation (single-line)", () => readByLegacyLineAccumulation(singleLinePath)));
  results.push(await measure("legacy readline accumulation (multi-line)", () => readByLegacyLineAccumulation(multiLinePath)));
  results.push(await measure("fast-xml-parser parse only", () => parser.parse(xml)));
  results.push(await measure("parseXmlObj parser + recursive extraction", () => parseXmlObj(xml)));
  results.push(await measure("processXmlItems default bucketing", () => processXmlItems(events, "")));
  results.push(await measure("processXmlItems custom filter", () => processXmlItems(events, eventFilter)));
  const filteredBuckets = processXmlItems(events, eventFilter);
  results.push(await measure("generateMergedXmlContent serialization", () =>
    generateMergedXmlContent(
      filteredBuckets.danmu,
      filteredBuckets.gift,
      filteredBuckets.sc,
      filteredBuckets.guard,
      { user_name: "benchmark", room_id: "0" },
    ),
  ));

  console.log("[danmu-xml-profile] results (median of measured samples)");
  console.table(results);
  console.log("[danmu-xml-profile] memory after measurements", memorySnapshot());
}

main()
  .catch((error) => {
    console.error("[danmu-xml-profile] failed", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (workspace) await rm(workspace, { recursive: true, force: true });
  });
