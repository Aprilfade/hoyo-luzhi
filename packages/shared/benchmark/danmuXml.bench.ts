import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { XMLParser } from "fast-xml-parser";
import { afterAll, beforeAll, bench, describe } from "vitest";

import { parseXmlObj } from "../src/danmu/index.js";
import { generateMergedXmlContent, processXmlItems } from "../src/task/danmu.js";

const itemCount = Math.max(100, Number(process.env.DANMU_XML_BENCH_COUNT ?? 10_000));
const rawPayloadBytes = Math.max(0, Number(process.env.DANMU_XML_BENCH_RAW_BYTES ?? 128));
const rawPayload = "x".repeat(rawPayloadBytes);
const parser = new XMLParser({
  ignoreAttributes: ["raw"],
  parseTagValue: false,
  isArray: (name) => ["d", "gift", "guard", "sc"].includes(name),
});

let workspace = "";
let xmlPathSingleLine = "";
let xmlPathMultiLine = "";
let xml = "";
let parsed: Awaited<ReturnType<typeof parseXmlObj>>;
let events: { sourceType: "danmu" | "sc" | "guard" | "gift"; item: Record<string, any> }[] = [];

const writeChunk = async (stream: ReturnType<typeof createWriteStream>, chunk: string) => {
  if (!stream.write(chunk)) await once(stream, "drain");
};

async function writeSyntheticXml(path: string, multiline: boolean) {
  const stream = createWriteStream(path, { encoding: "utf8" });
  const separator = multiline ? "\\n" : "";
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
      await writeChunk(
        stream,
        `<sc ts="${timestamp.toFixed(3)}" user="${user}" price="30"${raw}>sc-${index}</sc>${separator}`,
      );
      await writeChunk(
        stream,
        `<gift ts="${timestamp.toFixed(3)}" user="${user}" giftname="gift" giftcount="1"${raw}/>${separator}`,
      );
      await writeChunk(
        stream,
        `<guard ts="${timestamp.toFixed(3)}" user="${user}" giftname="guard"${raw}/>${separator}`,
      );
    }
    await writeChunk(stream, `</i>${separator}`);
    stream.end();
    await once(stream, "finish");
  } catch (error) {
    stream.destroy();
    throw error;
  }
}

async function readByLegacyLineAccumulation(path: string) {
  let data = "";
  const lines = createInterface({
    input: createReadStream(path, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  try {
    for await (const line of lines) {
      // Mirrors processRawStream() in src/danmu/index.ts.
      data += line.replace(/raw=".*?"/, "") + "\\n";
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

describe("Danmu XML profiling (synthetic; not a correctness test)", () => {
  beforeAll(async () => {
    workspace = await mkdtemp(join(tmpdir(), "bililive-danmu-xml-bench-"));
    xmlPathSingleLine = join(workspace, "synthetic-single-line.xml");
    xmlPathMultiLine = join(workspace, "synthetic-multi-line.xml");
    await writeSyntheticXml(xmlPathSingleLine, false);
    await writeSyntheticXml(xmlPathMultiLine, true);

    // Single-line XML is common in recorder output and makes readline yield
    // one very large string; multi-line input represents the contrasting case.
    xml = await readByLegacyLineAccumulation(xmlPathSingleLine);
    parsed = await parseXmlObj(xml);
    events = [
      ...parsed.danmuku.map((item) => ({ sourceType: "danmu" as const, item })),
      ...parsed.sc.map((item) => ({ sourceType: "sc" as const, item })),
      ...parsed.guard.map((item) => ({ sourceType: "guard" as const, item })),
      ...parsed.gift.map((item) => ({ sourceType: "gift" as const, item })),
    ];

    console.info("[danmu-xml-profile] fixture", {
      itemCountPerType: itemCount,
      rawPayloadBytesPerRecord: rawPayloadBytes,
      parsedInputBytes: Buffer.byteLength(xml),
      singleLineFileBytes: (await stat(xmlPathSingleLine)).size,
      multiLineFileBytes: (await stat(xmlPathMultiLine)).size,
      counts: {
        danmu: parsed.danmuku.length,
        sc: parsed.sc.length,
        guard: parsed.guard.length,
        gift: parsed.gift.length,
      },
      heapUsedMiB: Number((process.memoryUsage().heapUsed / 1024 / 1024).toFixed(1)),
      rssMiB: Number((process.memoryUsage().rss / 1024 / 1024).toFixed(1)),
    });
  });

  afterAll(async () => {
    if (workspace) await rm(workspace, { recursive: true, force: true });
  });

  bench("file read + raw attribute stripping (single-line)", async () => {
    const source = await readFile(xmlPathSingleLine, "utf8");
    return source.replace(/raw=".*?"/g, "");
  });

  bench("legacy line-stream accumulation (single-line)", async () => {
    return readByLegacyLineAccumulation(xmlPathSingleLine);
  });

  bench("legacy line-stream accumulation (multi-line)", async () => {
    return readByLegacyLineAccumulation(xmlPathMultiLine);
  });

  bench("fast-xml-parser parse only", () => parser.parse(xml));

  bench("parseXmlObj (parser + current recursive extraction)", async () => parseXmlObj(xml));

  bench("processXmlItems (default bucket pass)", () => processXmlItems(events, ""));

  bench("processXmlItems (custom filter)", () => processXmlItems(events, eventFilter));

  bench("generateMergedXmlContent (filtered XML serialization)", () => {
    const buckets = processXmlItems(events, eventFilter);
    return generateMergedXmlContent(
      buckets.danmu as any,
      buckets.gift,
      buckets.sc,
      buckets.guard,
      { user_name: "benchmark", room_id: "0" },
    );
  });
});
