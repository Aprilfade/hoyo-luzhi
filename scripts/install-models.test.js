import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { getRetryDelayMs, installModel, verifyModel } from "./install-models.js";
import verifyPackagedModel from "../packages/app/build/verify-model.cjs";

let directory;
beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "yamnet-build-test-"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

it("fails after HTTP retries without leaving a model or partial file", async () => {
  const download = vi.fn(async () => new Response("unavailable", { status: 503 }));
  vi.stubGlobal("fetch", download);
  await expect(
    installModel(path.join(directory, "yamnet.onnx"), { sleep: async () => {} }),
  ).rejects.toThrow("HTTP 503");
  expect(download).toHaveBeenCalledTimes(3);
  expect(await readdir(directory)).toEqual([]);
});

it("does not publish invalid downloads or overwrite an existing model before verification", async () => {
  const target = path.join(directory, "yamnet.onnx");
  await writeFile(target, "existing invalid model");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("corrupt download")),
  );
  await expect(installModel(target)).rejects.toThrow("SHA-256");
  expect(await readFile(target, "utf8")).toBe("existing invalid model");
  expect(await readdir(directory)).toEqual(["yamnet.onnx"]);
  await expect(verifyModel(target)).rejects.toThrow("SHA-256");
});

it.each(["win32", "linux", "darwin"])(
  "rejects a %s package missing the unpacked model",
  async (platform) => {
    await expect(
      verifyPackagedModel({
        appOutDir: directory,
        electronPlatformName: platform,
        packager: { appInfo: { productFilename: "biliLive-tools" } },
      }),
    ).rejects.toThrow("打包产物中的 YAMNet 模型缺失或损坏");
  },
);

it("waits for Retry-After between HTTP 429 model download attempts", async () => {
  const delays = [];
  const download = vi.fn(async () =>
    new Response("rate limited", {
      status: 429,
      headers: { "retry-after": "3" },
    }),
  );
  vi.stubGlobal("fetch", download);

  await expect(
    installModel(path.join(directory, "yamnet.onnx"), {
      sleep: async (ms) => {
        delays.push(ms);
      },
    }),
  ).rejects.toThrow("HTTP 429");

  expect(download).toHaveBeenCalledTimes(3);
  expect(delays).toEqual([3_000, 3_000]);
  expect(await readdir(directory)).toEqual([]);
});

it("uses Retry-After for rate-limited model downloads", () => {
  const now = Date.parse("2026-12-22T00:00:00Z");
  expect(getRetryDelayMs("7", 1, now)).toBe(7_000);
  expect(getRetryDelayMs("Tue, 22 Dec 2026 00:00:12 GMT", 1, now)).toBe(12_000);
});

it("backs off when a model host omits Retry-After", () => {
  expect(getRetryDelayMs(null, 1)).toBe(5_000);
  expect(getRetryDelayMs(null, 2)).toBe(10_000);
  expect(getRetryDelayMs(null, 3)).toBe(20_000);
  expect(getRetryDelayMs("999999", 1)).toBe(300_000);
});
