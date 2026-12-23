export type WorkerWorkloadCorrelationObservation = {
  estimatedCharacterSeconds: number;
  estimatedCharSecPerSec: number;
  elapsedMs: number;
  sourceDurationSeconds: number;
};

function pearsonCorrelation(pairs: Array<{ x: number; y: number }>): number | null {
  if (pairs.length < 2) return null;
  const meanX = pairs.reduce((sum, pair) => sum + pair.x, 0) / pairs.length;
  const meanY = pairs.reduce((sum, pair) => sum + pair.y, 0) / pairs.length;
  let covariance = 0;
  let varianceX = 0;
  let varianceY = 0;
  for (const pair of pairs) {
    const deltaX = pair.x - meanX;
    const deltaY = pair.y - meanY;
    covariance += deltaX * deltaY;
    varianceX += deltaX ** 2;
    varianceY += deltaY ** 2;
  }
  const denominator = Math.sqrt(varianceX * varianceY);
  return denominator > 0 ? Number((covariance / denominator).toFixed(4)) : null;
}

export function summarizeWorkerWorkloadCorrelation(
  input: WorkerWorkloadCorrelationObservation[],
) {
  const observations = input.filter((item) =>
    Number.isFinite(item.estimatedCharacterSeconds) &&
    item.estimatedCharacterSeconds >= 0 &&
    Number.isFinite(item.estimatedCharSecPerSec) &&
    item.estimatedCharSecPerSec >= 0 &&
    Number.isFinite(item.elapsedMs) &&
    item.elapsedMs > 0 &&
    Number.isFinite(item.sourceDurationSeconds) &&
    item.sourceDurationSeconds > 0,
  );
  return {
    sampleCount: observations.length,
    estimatedCharacterSecondsVsElapsedMs: pearsonCorrelation(
      observations.map((item) => ({
        x: item.estimatedCharacterSeconds,
        y: item.elapsedMs,
      })),
    ),
    estimatedCharSecPerSecVsElapsedMsPerSourceSecond: pearsonCorrelation(
      observations.map((item) => ({
        x: item.estimatedCharSecPerSec,
        y: item.elapsedMs / item.sourceDurationSeconds,
      })),
    ),
    interpretation:
      "Exploratory Pearson correlations across worker observations; small sample counts and shared hardware conditions do not establish causality or a production scheduling rule.",
  };
}

 
export type WorkerWorkloadBalanceObservation = {
  estimatedCharacterSeconds: number;
  elapsedMs: number;
};

function coefficientOfVariation(values: number[]): number | null {
  if (values.length < 2) return null;
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  if (mean <= 0) return null;
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
  return Number((Math.sqrt(variance) / mean).toFixed(4));
}

function medianValue(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
  return Number(value.toFixed(4));
}

/**
 * Compare predicted ASS work distribution with measured worker wall time per run.
 * Each run is kept separate so between-run thermal / system variation does not
 * masquerade as a within-run workload relationship.
 */
export function summarizeWorkerWorkloadBalance(
  input: WorkerWorkloadBalanceObservation[][],
) {
  const runs = input.flatMap((run, runIndex) => {
    const observations = run.filter((item) =>
      Number.isFinite(item.estimatedCharacterSeconds) &&
      item.estimatedCharacterSeconds >= 0 &&
      Number.isFinite(item.elapsedMs) &&
      item.elapsedMs > 0,
    );
    if (observations.length < 2) return [];

    const estimatedTotal = observations.reduce((sum, item) => sum + item.estimatedCharacterSeconds, 0);
    const elapsedTotal = observations.reduce((sum, item) => sum + item.elapsedMs, 0);
    if (estimatedTotal <= 0 || elapsedTotal <= 0) return [];

    const estimated = observations.map((item) => item.estimatedCharacterSeconds);
    const elapsed = observations.map((item) => item.elapsedMs);
    const estimatedShares = estimated.map((value) => value / estimatedTotal);
    const elapsedShares = elapsed.map((value) => value / elapsedTotal);
    const distributionDistance = 0.5 * estimatedShares.reduce(
      (sum, value, index) => sum + Math.abs(value - elapsedShares[index]),
      0,
    );

    return [{
      runIndex,
      workerCount: observations.length,
      estimatedLoadCoefficientOfVariation: coefficientOfVariation(estimated),
      elapsedTimeCoefficientOfVariation: coefficientOfVariation(elapsed),
      estimatedMaxToMeanRatio: estimatedTotal > 0
        ? Number((Math.max(...estimated) / (estimatedTotal / estimated.length)).toFixed(4))
        : null,
      elapsedMaxToMeanRatio: Number((Math.max(...elapsed) / (elapsedTotal / elapsed.length)).toFixed(4)),
      normalizedDistributionDistance: Number(distributionDistance.toFixed(4)),
    }];
  });

  return {
    validRunCount: runs.length,
    medianEstimatedLoadCoefficientOfVariation: medianValue(
      runs.map((run) => run.estimatedLoadCoefficientOfVariation).filter((value): value is number => value !== null),
    ),
    medianElapsedTimeCoefficientOfVariation: medianValue(
      runs.map((run) => run.elapsedTimeCoefficientOfVariation).filter((value): value is number => value !== null),
    ),
    medianNormalizedDistributionDistance: medianValue(runs.map((run) => run.normalizedDistributionDistance)),
    runs,
    interpretation:
      "Within-run diagnostic comparing ASS character-second workload shares with worker elapsed-time shares. Distance is 0 for identical distributions and approaches 1 for strongly different distributions. This is descriptive only: worker elapsed time also includes decode, encode, startup, scheduling and I/O costs, so it must not be treated as a pure subtitle-cost model or production scheduling rule.",
  };
}
