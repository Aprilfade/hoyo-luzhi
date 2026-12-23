export interface FFmpegBenchmarkStats {
  cpuUserSeconds: number | null;
  cpuSystemSeconds: number | null;
  realSeconds: number | null;
  maxRssKb: number | null;
}

function parseMetric(line: string, name: string, unit: string): number | null {
  const match = line.match(new RegExp(`\\b${name}=([0-9]+(?:\\.[0-9]+)?)${unit}`));
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/** Parse FFmpeg's opt-in -benchmark summary from stderr. */
export function parseFFmpegBenchmarkStats(stderr: string): FFmpegBenchmarkStats | null {
  const lines = stderr.split(/\r?\n/);
  const timingLine = lines.find((line) => /\bbench:\s*utime=/.test(line));
  const memoryLine = lines.find((line) => /\bbench:\s*maxrss=/.test(line));
  if (!timingLine && !memoryLine) return null;
  const stats = {
    cpuUserSeconds: timingLine ? parseMetric(timingLine, "utime", "s") : null,
    cpuSystemSeconds: timingLine ? parseMetric(timingLine, "stime", "s") : null,
    realSeconds: timingLine ? parseMetric(timingLine, "rtime", "s") : null,
    maxRssKb: memoryLine ? parseMetric(memoryLine, "maxrss", "kB") : null,
  };
  return Object.values(stats).some((value) => value !== null) ? stats : null;
}
