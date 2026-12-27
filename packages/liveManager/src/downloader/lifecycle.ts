import type { EventEmitter } from "node:events";
import type { Writable } from "node:stream";
import type { StreamManager } from "./streamManager.js";

type ReportError = (error: unknown) => void;
type Pipe = EventEmitter & { readonly closed?: boolean };
type OutputPipe = Pipe & { readonly readableEncoding?: string | null };
type PipeState = { lastError?: string };

// 多次切段和停止共用同一监听器。即使已报过错，管道关闭前仍可能收到 error。
const pipeStates = new WeakMap<Pipe, PipeState>();

function isRepeatedError(state: PipeState, error: unknown) {
  // 按 DebugLog 实际显示的文本合并连续重复错误，切段和停录的不同故障仍分别报告。
  const text = String(error);
  if (state.lastError === text) return true;
  state.lastError = text;
  return false;
}

function watchPipe(pipe: Pipe, report: ReportError) {
  const existing = pipeStates.get(pipe);
  if (existing) return existing;

  const state: PipeState = {};
  const onError = (error: unknown) => {
    if (!isRepeatedError(state, error)) report(error);
  };
  pipeStates.set(pipe, state);
  pipe.on?.("error", onError);
  pipe.once?.("close", () => {
    pipe.off("error", onError);
    pipeStates.delete(pipe);
  });
  return state;
}

// 子进程的 error 不会接收管道自身的错误。管道报错只记诊断，退出原因仍由命令报告。
export function watchProcessPipes(
  child: Partial<Record<"stdin" | "stdout" | "stderr", Pipe | null>> | undefined,
  report: ReportError,
) {
  if (!child) return;
  for (const pipe of [child.stdin, child.stdout, child.stderr]) {
    if (pipe && !pipe.closed) watchPipe(pipe, report);
  }
}

// 给长路径和日志字段留出空间，同时限制异常输出长时间不换行时的缓存。
const MAX_OUTPUT_LINE_LENGTH = 64 * 1024;

// stdout 和 stderr 各自分行。一次读取可能停在多字节字符或文件名中间，
// 即使前半段看起来像完整路径，也不能提前通知 StreamManager。
export function readProcessLines(
  child: { stdout: OutputPipe | null; stderr: OutputPipe | null },
  onLine: (line: string) => void,
  report?: ReportError,
  onData?: () => void,
) {
  function listen(pipe: OutputPipe | null) {
    if (!pipe) return;
    const decoder = new TextDecoder();
    // null 表示已溢出，跳过整行，不能从中间重新解析文件名。
    let pending: string | null = "";
    let finished = false;

    const finish = () => {
      if (finished) return;
      finished = true;
      pipe.off("data", read);
      pipe.off("end", finish);
      pipe.off("close", finish);
      const tail = pending === null ? "" : pending + decoder.decode();
      pending = "";
      if (tail) onLine(tail);
    };

    const read = (chunk: Uint8Array | string) => {
      if (finished) return;
      onData?.();
      const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      const parts = text.split(/[\r\n]/);
      // Node 流即使已解码也会分块。兼容非流事件源按条发送的无换行字符串。
      if (typeof chunk === "string" && pipe.readableEncoding === undefined) parts.push("");
      for (const [index, part] of parts.entries()) {
        if (pending !== null) {
          if (pending.length + part.length > MAX_OUTPUT_LINE_LENGTH) {
            pending = null;
            report?.(new Error("Downloader output line too long"));
          } else {
            pending += part;
          }
        }
        if (index < parts.length - 1) {
          const line = pending;
          pending = "";
          if (line) onLine(line);
        }
      }
    };
    pipe.on("data", read);
    pipe.on("end", finish);
    pipe.on("close", finish);
    return finish;
  }

  const stdout = listen(child.stdout);
  const stderr = listen(child.stderr);
  return () => {
    stdout?.();
    stderr?.();
  };
}

export function writeCut(stdin: Writable | null | undefined, report?: ReportError) {
  if (!stdin || stdin.closed) return;
  if (report) watchPipe(stdin, report);
  stdin.write("s\n");
}

export function writeStop(stdin: Writable | null | undefined, input: string, report?: ReportError) {
  if (!stdin || stdin.closed) return;
  const state = report && watchPipe(stdin, report);
  try {
    stdin.write(input);
  } catch (err) {
    // 同步抛错交给原停止逻辑报告，随后到达的 error 仍接收但不重复报告。
    if (state && isRepeatedError(state, err)) return;
    throw err;
  }
}

export function createDownloaderLifecycle(
  downloader: EventEmitter,
  onEnd: (...args: unknown[]) => void,
  timeout?: { stop(): void },
) {
  let runRequested = false;
  let endRequested = false;
  let needsSignal = true;
  let completion: Promise<void> | undefined;

  function report(error: unknown) {
    downloader.emit("DebugLog", { type: "error", text: String(error) });
  }

  function claimEnd() {
    if (endRequested) return false;
    endRequested = true;
    timeout?.stop();
    return true;
  }

  return {
    report,
    get ended() {
      return endRequested;
    },
    get runRequested() {
      return runRequested;
    },
    // 构造抛错时调用方拿不到实例，不能依赖后续 stop。run 抛错仍允许原实例重试。
    buildCommand<T>(stream: StreamManager, build: () => T): T {
      try {
        return build();
      } catch (error) {
        claimEnd();
        stream.abortInitialization();
        throw error;
      }
    },
    // 一轮录制只持有一个命令。重复启动会覆盖仍在运行的进程句柄。
    run(start: () => void) {
      if (runRequested || endRequested) return;
      runRequested = true;
      try {
        start();
      } catch (err) {
        runRequested = false;
        throw err;
      }
    },
    // 命令已经结束，无需再向关闭中的管道写入。保留 error 原有的参数和接收者。
    onError(this: unknown, ...args: unknown[]) {
      needsSignal = false;
      if (claimEnd()) onEnd.apply(this, args);
    },
    onEnd() {
      needsSignal = false;
      if (claimEnd()) onEnd.call(downloader, "finished");
    },
    // 无效流和超时也会要求结束，此时命令可能仍在运行。
    interrupt(reason: string, terminate?: () => void) {
      if (!claimEnd()) return;
      if (terminate) {
        try {
          terminate();
          needsSignal = false;
        } catch (err) {
          // 强制中断失败时仍允许 stop 尝试正常退出。
          report(err);
        }
      }
      onEnd.call(downloader, reason);
    },
    stop(signal: (report: ReportError) => void, complete: () => Promise<void>) {
      // 先标记手停，再发指令，避免同步触发的退出事件重新进入上层停止逻辑。
      claimEnd();
      if (needsSignal) {
        needsSignal = false;
        try {
          signal(report);
        } catch (err) {
          report(err);
        }
      }
      // 指令失败也要等待重命名和 XML 收尾。
      return (completion ??= complete().catch(report));
    },
  };
}
