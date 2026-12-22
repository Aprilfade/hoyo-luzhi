import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PersistentDanmuSidecar, RestartingDanmuSidecar } from "../../src/task/danmuEngineSidecar.js";

const enginePath = process.env.DANMU_RUST_ENGINE_PATH;
const integrationTest = enginePath ? it : it.skip;

integrationTest("persistent Rust sidecar correlates results, streams events, and recovers from request errors", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bililive-sidecar-client-"));
  const xmlPath = join(directory, "events.xml");
  await writeFile(
    xmlPath,
    '<i><d p="1,1" user="a">hello</d><sc ts="2">paid</sc><gift ts="3"/><guard ts="4"/></i>',
    "utf8",
  );

  const sidecar = new PersistentDanmuSidecar(enginePath!, {
    defaultTimeoutMs: 10_000,
  });

  try {
    const config = await sidecar.request<{ args: string[] }>({
      operation: "genDanmuArgs",
      resolution: [1920, 1080],
      fontsize: 40,
    });
    expect(config.args).toEqual(["--resolution 1920x1080", "--fontsize 40"]);

    const events: Array<{ eventType: string; item: unknown }> = [];
    const streamed = await sidecar.request<{ counts: Record<string, number> }>(
      {
        operation: "streamXmlEvents",
        inputPath: xmlPath,
        parseRaw: false,
      },
      { onEvent: (event) => events.push(event) },
    );
    expect(events.map((event) => event.eventType)).toEqual(["d", "sc", "gift", "guard"]);
    expect(streamed.counts).toEqual({ danmu: 1, sc: 1, gift: 1, guard: 1 });

    await expect(
      sidecar.request({ operation: "parseXmlMetadata", inputPath: join(directory, "missing.xml") }),
    ).rejects.toThrow("failed to open XML input");

    const afterError = await sidecar.request<{ args: string[] }>({
      operation: "genDanmuArgs",
      fontsize: 42,
    });
    expect(afterError.args).toEqual(["--fontsize 42"]);
  } finally {
    await sidecar.close();
    await rm(directory, { recursive: true, force: true });
  }
});


integrationTest("sidecar validates protocol limits and manager reuses a healthy process", async () => {
  const sidecar = new PersistentDanmuSidecar(enginePath!, {
    defaultTimeoutMs: 10_000,
  });
  const manager = new RestartingDanmuSidecar(enginePath!, {
    defaultTimeoutMs: 10_000,
  });

  try {
    await expect(sidecar.request({ operation: "genDanmuArgs" }, { timeoutMs: 0 }))
      .rejects.toThrow("timeoutMs must be a positive finite number");
    await expect(sidecar.request({
      operation: "genDanmuArgs",
      oversized: "x".repeat(8 * 1024 * 1024),
    })).rejects.toThrow("8 MiB protocol limit");

    const first = await manager.request<{ args: string[] }>(
      { operation: "genDanmuArgs", fontsize: 36 },
      { retryOnCrash: true },
    );
    const second = await manager.request<{ args: string[] }>(
      { operation: "genDanmuArgs", fontsize: 38 },
      { retryOnCrash: true },
    );
    expect(first.args).toEqual(["--fontsize 36"]);
    expect(second.args).toEqual(["--fontsize 38"]);
  } finally {
    await sidecar.close();
    await manager.close();
  }
});
