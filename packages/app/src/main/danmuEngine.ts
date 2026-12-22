import { existsSync } from "node:fs";
import { app } from "electron";

import { RestartingDanmuSidecar } from "@biliLive-tools/shared/task/danmuEngineSidecar.js";

import { resolveDanmuEngineExecutablePath } from "./danmuEnginePath";

let sidecar: RestartingDanmuSidecar | undefined;

/**
 * Return the persistent Rust worker, starting it only on the first request.
 * The caller still decides when the experimental engine is appropriate; this
 * module only owns executable discovery and process lifetime.
 */
export function getDanmuEngineSidecar(): RestartingDanmuSidecar {
  if (process.platform !== "win32") {
    throw new Error("The Rust danmaku sidecar is currently supported only on Windows.");
  }

  if (sidecar) return sidecar;

  const executablePath = resolveDanmuEngineExecutablePath({
    platform: process.platform,
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
  });

  if (!executablePath || !existsSync(executablePath)) {
    throw new Error(
      `Rust danmaku sidecar was not found. Build or reinstall the Windows x64 package. Path: ${executablePath ?? "unsupported platform"}`,
    );
  }

  sidecar = new RestartingDanmuSidecar(executablePath, {
    onStderr: (chunk) => console.warn("[danmu-engine]", chunk.trimEnd()),
    defaultTimeoutMs: 60_000,
  });
  return sidecar;
}

/** Stop the worker during application shutdown; safe when it was never started. */
export async function closeDanmuEngineSidecar(timeoutMs = 3_000): Promise<void> {
  const current = sidecar;
  sidecar = undefined;
  await current?.close(timeoutMs);
}
