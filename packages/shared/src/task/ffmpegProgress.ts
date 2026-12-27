/** 串行压制、分片与拼接共用进度协议。统计保留最近帧数，完整性校验只采信最终块。 */
export function createFFmpegProgress(onTime?: (seconds: number) => void) {
  let buffer = "";
  let frameCount = 0;
  let sawFrame = false;
  let blockFrames: number | undefined;
  let finalFrameCount: number | undefined;
  let ended = false;

  function readLine(line: string) {
    ended = line === "progress=end";
    const separator = line.indexOf("=");
    if (separator === -1) return;
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    if (key === "frame") {
      const parsed = /^\d+$/.test(value) ? Number(value) : NaN;
      const frames = Number.isSafeInteger(parsed) ? parsed : undefined;
      if (frames !== undefined) frameCount = frames;
      // 只有一路视频，同一个进度块出现多次 frame 时不能据此确认帧数。
      blockFrames = sawFrame ? undefined : frames;
      sawFrame = true;
    } else if (key === "progress") {
      finalFrameCount = ended ? blockFrames : undefined;
      blockFrames = undefined;
      sawFrame = false;
    } else if (onTime && (key === "out_time_us" || key === "out_time_ms")) {
      const microseconds = Number(value);
      if (Number.isFinite(microseconds)) onTime(microseconds / 1_000_000);
    }
  }

  function push(chunk: string) {
    const lines = (buffer + chunk).split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) readLine(line);
    // 超长行不能将截断后的尾部当作独立字段。
    if (buffer.length > 8192) buffer = "ignored=";
  }

  function finish() {
    if (buffer) readLine(buffer);
    return { ended, frameCount, finalFrameCount: ended ? finalFrameCount : undefined };
  }

  return { push, finish };
}
