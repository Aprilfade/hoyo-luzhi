export interface FFmpegBenchmarkStats {
  cpuUserSeconds: number | null;
  cpuSystemSeconds: number | null;
  realSeconds: number | null;
  maxRssKb: number | null;
}

function parseMetric(line: string, name: string, unit: string, aliases: string[] = []): number | null {
  const acceptedUnits = [unit, ...aliases].join("|");
  const match = line.match(new RegExp(`\\b${name}=([0-9]+(?:\\.[0-9]+)?)(?:${acceptedUnits})`));
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Enable FFmpeg's `-benchmark` summary without losing it to `-loglevel error`.
 * FFmpeg emits benchmark timing/RSS lines at AV_LOG_INFO.
 */
export function withFFmpegBenchmarkEnabled(args: string[]): string[] {
  const result: string[] = ["-benchmark"];
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "-loglevel" && args[index + 1] === "error") {
      result.push("-loglevel", "info");
      index++;
      continue;
    }
    result.push(args[index]);
  }
  return result;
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
    maxRssKb: memoryLine ? parseMetric(memoryLine, "maxrss", "kB", ["KiB"]) : null,
  };
  return Object.values(stats).some((value) => value !== null) ? stats : null;
}
