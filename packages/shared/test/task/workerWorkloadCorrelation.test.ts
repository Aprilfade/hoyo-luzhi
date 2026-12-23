import { describe, expect, it } from "vitest";
import { summarizeWorkerWorkloadBalance } from "./workerWorkloadCorrelation.js";

describe("summarizeWorkerWorkloadBalance", () => {
  it("reports zero distribution distance when estimated work shares match elapsed shares", () => {
    const result = summarizeWorkerWorkloadBalance([[
      { estimatedCharacterSeconds: 10, elapsedMs: 100 },
      { estimatedCharacterSeconds: 30, elapsedMs: 300 },
    ]]);

    expect(result.validRunCount).toBe(1);
    expect(result.medianNormalizedDistributionDistance).toBe(0);
    expect(result.runs[0].estimatedMaxToMeanRatio).toBe(1.5);
    expect(result.runs[0].elapsedMaxToMeanRatio).toBe(1.5);
  });

  it("measures a mismatch between predicted work and measured worker time", () => {
    const result = summarizeWorkerWorkloadBalance([[
      { estimatedCharacterSeconds: 10, elapsedMs: 300 },
      { estimatedCharacterSeconds: 30, elapsedMs: 100 },
    ]]);

    expect(result.validRunCount).toBe(1);
    expect(result.medianNormalizedDistributionDistance).toBe(0.5);
    expect(result.medianEstimatedLoadCoefficientOfVariation).toBe(0.5);
    expect(result.medianElapsedTimeCoefficientOfVariation).toBe(0.5);
  });

  it("keeps runs separate and ignores invalid or undersized runs", () => {
    const result = summarizeWorkerWorkloadBalance([
      [
        { estimatedCharacterSeconds: 1, elapsedMs: 10 },
        { estimatedCharacterSeconds: 1, elapsedMs: 10 },
      ],
      [{ estimatedCharacterSeconds: 1, elapsedMs: 10 }],
      [
        { estimatedCharacterSeconds: Number.NaN, elapsedMs: 10 },
        { estimatedCharacterSeconds: 1, elapsedMs: 10 },
      ],
    ]);

    expect(result.validRunCount).toBe(1);
    expect(result.runs[0].runIndex).toBe(0);
    expect(result.medianNormalizedDistributionDistance).toBe(0);
  });

  it("returns null aggregate metrics when predicted work is entirely zero", () => {
    const result = summarizeWorkerWorkloadBalance([[
      { estimatedCharacterSeconds: 0, elapsedMs: 10 },
      { estimatedCharacterSeconds: 0, elapsedMs: 20 },
    ]]);

    expect(result.validRunCount).toBe(0);
    expect(result.medianNormalizedDistributionDistance).toBeNull();
  });
});
