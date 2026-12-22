import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PersistentDanmuSidecar, RestartingDanmuSidecar, SidecarProcessExitError } from "../../src/task/danmuEngineSidecar.js";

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
    expect(config.args).toEqual(["--fontsize 40", "--resolution 1920x1080"]);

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


it("does not restart an in-flight request after manager shutdown begins", async () => {
  const manager = new RestartingDanmuSidecar("unused-sidecar.exe");
  let rejectFirst!: (error: Error) => void;
  let requestCalls = 0;
  let clientLookups = 0;
  const simulatedExit = new SidecarProcessExitError("simulated process exit");
  const fakeClient = {
    request: () => {
      requestCalls += 1;
      if (requestCalls === 1) {
        return new Promise<never>((_resolve, reject) => {
          rejectFirst = reject;
        });
      }
      return Promise.reject(simulatedExit);
    },
    close: async () => {},
  };
  const internals = manager as unknown as {
    client?: typeof fakeClient;
    getClient: () => typeof fakeClient;
  };
  internals.client = fakeClient;
  internals.getClient = () => {
    if (internals.client) return internals.client;
    clientLookups += 1;
    return fakeClient;
  };

  const pending = manager.request(
    { operation: "genDanmuArgs" },
    { retryOnCrash: true },
  );
  await manager.close();
  rejectFirst(simulatedExit);

  await expect(pending).rejects.toThrow("simulated process exit");
  expect(requestCalls).toBe(1);
  expect(clientLookups).toBe(0);
});


integrationTest("restarts a crashed Windows sidecar once and coalesces concurrent recovery requests", async () => {
  const manager = new RestartingDanmuSidecar(enginePath!, {
    defaultTimeoutMs: 10_000,
  });

  try {
    const before = await manager.request<{ args: string[] }>({
      operation: "genDanmuArgs",
      fontsize: 34,
    });
    expect(before.args).toEqual(["--fontsize 34"]);

    const internals = manager as unknown as {
      client?: {
        child: {
          kill(signal?: NodeJS.Signals): boolean;
          once(event: "exit", listener: (...args: unknown[]) => void): unknown;
        };
      };
    };
    const crashedChild = internals.client?.child;
    expect(crashedChild).toBeDefined();

    const exited = new Promise<void>((resolve) => {
      crashedChild!.once("exit", () => resolve());
    });
    crashedChild!.kill();
    await exited;

    // Recovery is opt-in. The first request observes the dead process and
    // rejects rather than silently replaying work.
    await expect(manager.request({ operation: "genDanmuArgs" }))
      .rejects.toThrow("Rust sidecar is not running");

    const originalGetClient = (manager as unknown as {
      getClient: () => unknown;
    }).getClient.bind(manager);
    let replacementProcessCreations = 0;
    (manager as unknown as { getClient: () => unknown }).getClient = () => {
      const before = (manager as unknown as { client?: unknown }).client;
      const client = originalGetClient();
      if (client !== before) replacementProcessCreations += 1;
      return client;
    };

    // Both calls initially observe the dead client. Recovery must converge on
    // one replacement process rather than spawning one child per caller.
    const [first, second] = await Promise.all([
      manager.request<{ args: string[] }>(
        { operation: "genDanmuArgs", fontsize: 36 },
        { retryOnCrash: true },
      ),
      manager.request<{ args: string[] }>(
        { operation: "genDanmuArgs", fontsize: 38 },
        { retryOnCrash: true },
      ),
    ]);

    expect(first.args).toEqual(["--fontsize 36"]);
    expect(second.args).toEqual(["--fontsize 38"]);
    expect(internals.client).toBeDefined();
    expect(internals.client!.child).not.toBe(crashedChild);
    expect(replacementProcessCreations).toBe(1);
  } finally {
    await manager.close();
  }
});


integrationTest("does not replay a stream after an event was delivered before a sidecar crash", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bililive-sidecar-partial-stream-"));
  const xmlPath = join(directory, "many-events.xml");
  const eventCount = 20_000;
  const xml = `<i>${Array.from(
    { length: eventCount },
    (_, index) => `<d p="${index},1" user="u">event-${index}</d>`,
  ).join("")}</i>`;
  await writeFile(xmlPath, xml, "utf8");

  const manager = new RestartingDanmuSidecar(enginePath!, {
    defaultTimeoutMs: 20_000,
  });
  let getClientCalls = 0;
  const originalGetClient = (manager as unknown as {
    getClient: () => unknown;
  }).getClient.bind(manager);
  (manager as unknown as { getClient: () => unknown }).getClient = () => {
    getClientCalls += 1;
    return originalGetClient();
  };

  const events: unknown[] = [];
  try {
    await expect(manager.request(
      { operation: "streamXmlEvents", inputPath: xmlPath, parseRaw: false },
      {
        retryOnCrash: true,
        onEvent: (event) => {
          events.push(event);
          if (events.length === 1) {
            const child = (manager as unknown as {
              client: { child: { kill(): boolean } };
            }).client.child;
            child.kill();
          }
        },
      },
    )).rejects.toBeInstanceOf(SidecarProcessExitError);

    // The child is killed from the first event callback. The pipe may
    // already contain a few flushed records, but it must not complete the
    // entire source stream or restart and replay the prefix.
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events.length).toBeLessThan(eventCount);
    const deliveredTexts = events.map((event) =>
      (event as { item?: { "#text"?: string } }).item?.["#text"],
    );
    expect(deliveredTexts[0]).toBe("event-0");
    expect(new Set(deliveredTexts).size).toBe(deliveredTexts.length);
    expect(getClientCalls).toBe(1);
  } finally {
    await manager.close();
    await rm(directory, { recursive: true, force: true });
  }
});
