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
