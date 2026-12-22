import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { XMLParser } from "fast-xml-parser";
import { afterAll, beforeAll, bench, describe } from "vitest";

import { parseXmlObj } from "../src/danmu/index.js";
import {
  generateMergedXmlContent,
  processXmlItems,
} from "../src/task/danmu.js";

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
  if (!stream.write(chunk)) {
    await once(stream, "drain");
  }
};

async function writeSyntheticXml(path: string) {
  const stream = createWriteStream(path, { encoding: "utf8" });
  try {
    await writeChunk(stream, '<?xml version="1.0" encoding="utf-8"?>\n<i>\n');
    for (let index = 0; index < itemCount; index++) {
      const timestamp = (index % 86_400) + 0.125;
      const user = `user-${index % 2_000}`;
      const raw = rawPayload ? ` raw="${rawPayload}"` : "";
      await writeChunk(
        stream,
        `<d p="${timestamp.toFixed(3)},1,25,16777215,1730000000000,0,${index},${index},0" user="${user}"${raw}>danmu-${index}</d>\n`,
      );
      await writeChunk(stream, `<sc ts="${timestamp.toFixed(3)}" user="${user}" price="30"${raw}>sc-${index}</sc>\n`);
      await writeChunk(stream, `<gift ts="${timestamp.toFixed(3)}" user="${user}" giftname="gift" giftcount="1"${raw}/>\n`);
      await writeChunk(stream, `<guard ts="${timestamp.toFixed(3)}" user="${user}" giftname="guard"${raw}/>\n`);
    }
    await writeChunk(stream, "</i>\n");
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
      // This mirrors processRawStream() in src/danmu/index.ts.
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

describe("Danmu XML profiling (synthetic; not a correctness test)", () => {
  beforeAll(async () => {
    workspace = await mkdtemp(join(tmpdir(), "bililive-danmu-xml-bench-"));
    xmlPathSingleLine = join(workspace, "synthetic-single-line.xml");
    xmlPathMultiLine = join(workspace, "synthetic-multi-line.xml");
    await writeSyntheticXml(xmlPathSingleLine, false);
    await writeSyntheticXml(xmlPathMultiLine, true);

    // Single-line XML is common in recorder output and stresses readline's
    // worst case: the entire document is yielded as one very large line.
    xml = await readByLegacyLineAccumulation(xmlPathSingleLine);
    parsed = await parseXmlObj(xml);

    events = [
      ...parsed.danmuku.map((item) => ({ sourceType: "danmu" as const, item })),
      ...parsed.sc.map((item) => ({ sourceType: "sc" as const, item })),
      ...parsed.guard.map((item) => ({ sourceType: "guard" as const, item })),
      ...parsed.gift.map((item) => ({ sourceType: "gift" as const, item })),
    ];

    const counts = {
      danmu: parsed.danmuku.length,
      sc: parsed.sc.length,
      guard: parsed.guard.length,
      gift: parsed.gift.length,
    };
    console.info("[danmu-xml-profile] fixture", {
      itemCountPerType: itemCount,
      rawPayloadBytesPerRecord: rawPayloadBytes,
      inputBytes: Buffer.byteLength(xml),
      singleLineFileBytes: (await (await import("node:fs/promises")).stat(xmlPathSingleLine)).size,
      multiLineFileBytes: (await (await import("node:fs/promises")).stat(xmlPathMultiLine)).size,
      counts,
      heapUsedMiB: Number((process.memoryUsage().heapUsed / 1024 / 1024).toFixed(1)),
      rssMiB: Number((process.memoryUsage().rss / 1024 / 1024).toFixed(1)),
    });
  });

  afterAll(async () => {
    if (workspace) await rm(workspace, { recursive: true, force: true });
  });

  bench("file read + raw attribute stripping (single-line)", async () => {
    const source = await (await import("node:fs/promises")).readFile(xmlPathSingleLine, "utf8");
    return source.replace(/raw=".*?"/g, "");
  });

  bench("legacy line-stream accumulation (single-line)", async () => {
    return readByLegacyLineAccumulation(xmlPathSingleLine);
  });

  bench("legacy line-stream accumulation (multi-line)", async () => {
    return readByLegacyLineAccumulation(xmlPathMultiLine);
  });

  bench("fast-xml-parser parse only", () => {
    return parser.parse(xml);
  });

  bench("parseXmlObj (parser + current recursive extraction)", async () => {
    return parseXmlObj(xml);
  });

  bench("processXmlItems (default bucket pass)", () => {
    return processXmlItems(events, "");
  });

  bench("processXmlItems (custom filter)", () => {
    return processXmlItems(events, eventFilter);
  });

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
