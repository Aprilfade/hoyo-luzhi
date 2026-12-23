import { readFile, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";

import { analyzeAssWorkload, analyzeAssWorkloadAndWindows } from "../src/task/parallelBurn.js";

const fixturePaths = (process.env.ASS_BENCH_FIXTURES ?? process.env.ASS_BENCH_FIXTURE ?? "")
  .split(";")
  .map((value) => value.trim())
  .filter(Boolean)
  .map((value) => resolve(value));
const warmupRuns = Math.max(0, Number(process.env.ASS_BENCH_WARMUPS ?? 2));
const measuredRuns = Math.max(3, Number(process.env.ASS_BENCH_ITERATIONS ?? 7));
const durationSeconds = Number(process.env.ASS_BENCH_DURATION_SECONDS ?? 0);
const windowSeconds = Math.max(1, Number(process.env.ASS_BENCH_WINDOW_SECONDS ?? 30));

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
}

function percentile(values: number[], percentileValue: number): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * percentileValue) - 1)];
}

function memorySnapshot() {
  const usage = process.memoryUsage();
  return { heapUsed: usage.heapUsed, rss: usage.rss };
}

describe("manual ASS workload parser benchmark", () => {
  it.skipIf(fixturePaths.length === 0)("measures real ASS fixtures without exposing their contents", async () => {
    if (fixturePaths.length === 0) {
      throw new Error(
        "Set ASS_BENCH_FIXTURE or ASS_BENCH_FIXTURES to one or more local .ass paths (semicolon-separated on Windows).",
      );
    }

    const reports: Record<string, unknown>[] = [];
    for (const fixturePath of fixturePaths) {
      const fileStat = await stat(fixturePath);
      const readStarted = performance.now();
      const assContent = await readFile(fixturePath, "utf8");
      const readElapsedMs = performance.now() - readStarted;

      const baseline = analyzeAssWorkload(assContent);
      expect(baseline.eventCount).toBeGreaterThan(0);

      for (let run = 0; run < warmupRuns; run += 1) {
        analyzeAssWorkload(assContent);
      }

      const gc = (globalThis as typeof globalThis & { gc?: () => void }).gc;
      gc?.();
      const memoryBefore = memorySnapshot();
      const durations: number[] = [];
      let lastResult = baseline;

      for (let run = 0; run < measuredRuns; run += 1) {
        const started = performance.now();
        lastResult = analyzeAssWorkload(assContent);
        durations.push(performance.now() - started);
      }

      const memoryAfter = memorySnapshot();
      expect(lastResult.eventCount).toBe(baseline.eventCount);
      expect(lastResult.characterSeconds).toBe(baseline.characterSeconds);

      let combinedWindowReport: Record<string, unknown> | null = null;
      if (Number.isFinite(durationSeconds) && durationSeconds > 0) {
        const durationBoundedBaseline = analyzeAssWorkload(assContent, durationSeconds);
        const combinedWarmup = analyzeAssWorkloadAndWindows(assContent, durationSeconds, windowSeconds);
        for (let run = 0; run < warmupRuns; run += 1) {
          analyzeAssWorkloadAndWindows(assContent, durationSeconds, windowSeconds);
        }
        const combinedDurations: number[] = [];
        let combinedResult = combinedWarmup;
        for (let run = 0; run < measuredRuns; run += 1) {
          const started = performance.now();
          combinedResult = analyzeAssWorkloadAndWindows(assContent, durationSeconds, windowSeconds);
          combinedDurations.push(performance.now() - started);
        }
        expect(combinedResult.workload).toEqual(durationBoundedBaseline);
        combinedWindowReport = {
          durationSeconds,
          windowSeconds,
          windowCount: combinedResult.windows.length,
          combinedParseAndWindowsMedianMs: Number(median(combinedDurations).toFixed(3)),
          combinedParseAndWindowsP95Ms: Number(percentile(combinedDurations, 0.95).toFixed(3)),
          peakWindowConcurrent: Math.max(0, ...combinedResult.windows.map((window) => window.workload.maxActive)),
        };
      }

      reports.push({
        fixture: basename(fixturePath),
        inputBytes: fileStat.size,
        dialogueEvents: lastResult.eventCount,
        characterSeconds: lastResult.characterSeconds,
        readElapsedMs: Number(readElapsedMs.toFixed(3)),
        warmupRuns,
        measuredRuns,
        parseOnlyMedianMs: Number(median(durations).toFixed(3)),
        parseOnlyP95Ms: Number(percentile(durations, 0.95).toFixed(3)),
        parseOnlyMinMs: Number(Math.min(...durations).toFixed(3)),
        parseOnlyMaxMs: Number(Math.max(...durations).toFixed(3)),
        heapUsedDeltaBytes: memoryAfter.heapUsed - memoryBefore.heapUsed,
        rssDeltaBytes: memoryAfter.rss - memoryBefore.rss,
        explicitGcAvailable: typeof gc === "function",
        combinedParseAndWindows: combinedWindowReport,
      });
    }

    console.log("\nASS_WORKLOAD_BENCHMARK " + JSON.stringify({
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      reports,
    }));
  }, 120_000);
});
