import { randomUUID } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";

export interface DanmuSidecarRequest {
  operation: string;
  [key: string]: unknown;
}

export interface DanmuSidecarEvent {
  eventType: string;
  item: unknown;
}

export interface DanmuSidecarRequestOptions {
  timeoutMs?: number;
  onEvent?: (event: DanmuSidecarEvent) => void;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  onEvent?: (event: DanmuSidecarEvent) => void;
  timeout: NodeJS.Timeout;
}

interface SidecarRecord {
  requestId?: string | null;
  type?: "result" | "event" | "summary" | "error" | string;
  result?: unknown;
  eventType?: string;
  item?: unknown;
  counts?: unknown;
  error?: string;
}

/**
 * Client for the experimental persistent Rust sidecar protocol.
 *
 * The Rust process serializes requests. This client allows callers to enqueue
 * multiple requests and correlates streamed events/results by requestId.
 * It deliberately does not claim cancellation: a timeout only stops waiting
 * on the caller side; the Rust operation may continue until it completes.
 */
export class PersistentDanmuSidecar {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly lines: ReadlineInterface;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  private closed = false;
  private protocolFailure?: Error;

  constructor(
    executablePath: string,
    private readonly options: {
      onStderr?: (chunk: string) => void;
      defaultTimeoutMs?: number;
    } = {},
  ) {
    this.child = spawn(executablePath, ["--server"], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.lines = createInterface({ input: this.child.stdout });
    this.exitPromise = new Promise((resolve) => {
      this.child.once("exit", (code, signal) => resolve({ code, signal }));
    });

    this.lines.on("line", (line) => this.handleLine(line));
    this.child.stderr.on("data", (chunk: Buffer | string) => {
      this.options.onStderr?.(String(chunk));
    });
    this.child.stdin.on("error", (error) => this.failAll(error));
    this.child.on("error", (error) => {
      this.closed = true;
      this.failAll(error);
    });
    this.child.on("exit", (code, signal) => {
      this.closed = true;
      const reason = this.protocolFailure ?? new Error(
        `Rust sidecar exited (code=${code ?? "null"}, signal=${signal ?? "null"})`,
      );
      this.failAll(reason);
    });
  }

  request<T = unknown>(
    request: DanmuSidecarRequest,
    requestOptions: DanmuSidecarRequestOptions = {},
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error("Rust sidecar is not running"));
    }
    if (!request || typeof request.operation !== "string" || !request.operation) {
      return Promise.reject(new TypeError("A sidecar operation is required"));
    }

    const requestId = randomUUID();
    const timeoutMs = requestOptions.timeoutMs ?? this.options.defaultTimeoutMs ?? 60_000;

    return new Promise<T>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`Rust sidecar request timed out after ${timeoutMs} ms`));
      }, timeoutMs);

      this.pending.set(requestId, {
        resolve: (value) => resolve(value as T),
        reject,
        onEvent: requestOptions.onEvent,
        timeout,
      });

      const line = `${JSON.stringify({ ...request, requestId })}\n`;
      this.child.stdin.write(line, (error) => {
        if (!error) return;
        const pending = this.pending.get(requestId);
        if (!pending) return;
        clearTimeout(pending.timeout);
        this.pending.delete(requestId);
        pending.reject(error);
      });
    });
  }

  async close(timeoutMs = 3_000): Promise<void> {
    if (this.closed) return;

    try {
      await this.request<{ stopped: boolean }>(
        { operation: "shutdown" },
        { timeoutMs },
      );
    } catch {
      // If the server is unhealthy, continue to the bounded forced-shutdown path.
    }

    this.child.stdin.end();
    if (this.closed) return;

    let timeout: NodeJS.Timeout | undefined;
    await Promise.race([
      this.exitPromise,
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, timeoutMs);
      }),
    ]);
    if (timeout) clearTimeout(timeout);

    if (!this.closed) {
      this.child.kill();
      await this.exitPromise;
    }
  }

  private handleLine(line: string): void {
    let record: SidecarRecord;
    try {
      record = JSON.parse(line) as SidecarRecord;
    } catch (error) {
      this.protocolFailure = new Error(
        `Invalid JSON from Rust sidecar: ${error instanceof Error ? error.message : String(error)}`,
      );
      this.failAll(this.protocolFailure);
      this.child.kill();
      return;
    }

    const requestId = record.requestId;
    if (typeof requestId !== "string") return;
    const pending = this.pending.get(requestId);
    if (!pending) return;

    if (record.type === "event") {
      try {
        pending.onEvent?.({
          eventType: record.eventType ?? "unknown",
          item: record.item,
        });
      } catch (error) {
        clearTimeout(pending.timeout);
        this.pending.delete(requestId);
        pending.reject(error instanceof Error ? error : new Error(String(error)));
      }
      return;
    }

    if (record.type === "result") {
      clearTimeout(pending.timeout);
      this.pending.delete(requestId);
      pending.resolve(record.result);
      return;
    }

    if (record.type === "summary") {
      clearTimeout(pending.timeout);
      this.pending.delete(requestId);
      pending.resolve({ counts: record.counts });
      return;
    }

    if (record.type === "error") {
      clearTimeout(pending.timeout);
      this.pending.delete(requestId);
      pending.reject(new Error(record.error ?? "Rust sidecar request failed"));
    }
  }

  private failAll(error: Error): void {
    for (const [requestId, pending] of this.pending) {
      clearTimeout(pending.timeout);
      pending.reject(error);
      this.pending.delete(requestId);
    }
  }
}
