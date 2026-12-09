import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { CommandInvocation } from "./runner.js";
import { PLUGIN_VERSION, type SkillCribToolName } from "./schema.js";

const MCP_PROTOCOL_VERSION = "2025-11-25";
const MAX_STDOUT_LINE_BYTES = 16 * 1024 * 1024; // 16 MiB
const MAX_STDERR_LINES = 50;
const MAX_STDERR_CARRY_CHARS = 16 * 1024; // 16 KiB
const DRAIN_GRACE_MS = 2_000;
const CLOSE_EOF_GRACE_MS = 1_500;
const CLOSE_TERM_GRACE_MS = 1_000;

export type WorkerState = "starting" | "ready" | "closing" | "closed";

export interface WorkerLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface WorkerToolCallResult {
  content: Array<{ type: "text"; text: string }>;
  isError: boolean;
}

export interface WorkerStats {
  profileKey: string;
  libraryId: string;
  pid: number | null;
  state: WorkerState;
  startedAt: number;
  lastUsedAt: number;
  requestCount: number;
  inFlight: boolean;
  queued: number;
  serverInfo: { name: string; version: string } | null;
  recentStderr: string[];
}

export class WorkerError extends Error {
  readonly kind: "crashed" | "timeout" | "aborted" | "closed" | "protocol";
  readonly beforeWrite: boolean;

  constructor(
    kind: "crashed" | "timeout" | "aborted" | "closed" | "protocol",
    message: string,
    options?: { beforeWrite?: boolean; cause?: unknown },
  ) {
    super(message, options?.cause ? { cause: options.cause } : undefined);
    this.name = "WorkerError";
    this.kind = kind;
    this.beforeWrite = Boolean(options?.beforeWrite);
  }
}

interface QueuedRequest {
  method: string;
  params: Record<string, unknown>;
  timeoutMs: number;
  signal?: AbortSignal;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  cleanupAbort?: () => void;
}

interface ActiveRequest {
  id: number;
  method: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  cleanupAbort?: () => void;
  draining: boolean;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class SkillCribWorker {
  readonly profileKey: string;
  readonly libraryId: string;
  readonly startedAt: number = Date.now();

  private readonly child: ChildProcessWithoutNullStreams;
  private readonly log: WorkerLogger;
  private readonly onUnexpectedExit?: (worker: SkillCribWorker, reason: string) => void;

  private state: WorkerState = "starting";
  private lastUsedAt: number = this.startedAt;
  private requestCount = 0;
  private nextId = 0;
  private serverInfo: { name: string; version: string } | null = null;
  private readonly recentStderr: string[] = [];

  private stdoutBuffer: Buffer = Buffer.alloc(0);
  private stderrCarry = "";

  private readonly queue: QueuedRequest[] = [];
  private active: ActiveRequest | null = null;
  private readonly readyPromise: Promise<void>;
  private closePromise: Promise<void> | null = null;

  constructor(args: {
    profileKey: string;
    libraryId: string;
    invocation: CommandInvocation;
    startupTimeoutMs: number;
    log: WorkerLogger;
    onUnexpectedExit?: (worker: SkillCribWorker, reason: string) => void;
  }) {
    this.profileKey = args.profileKey;
    this.libraryId = args.libraryId;
    this.log = args.log;
    this.onUnexpectedExit = args.onUnexpectedExit;

    this.child = spawn(args.invocation.command, args.invocation.args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: args.invocation.env,
      windowsHide: true,
    });

    this.child.stdout.on("data", (chunk: Buffer) => this.handleStdoutChunk(chunk));
    this.child.stderr.on("data", (chunk: Buffer) => this.handleStderrChunk(chunk));
    this.child.stdin.on("error", (err) => {
      if (this.state === "closing" || this.state === "closed") return;
      this.handleFatalFailure("crashed", `stdin write error: ${err.message}`);
    });
    this.child.once("error", (err) => {
      if (this.state === "closing" || this.state === "closed") return;
      this.handleFatalFailure("crashed", `spawn error: ${err.message}`);
    });
    this.child.once("close", (code, sig) => {
      this.flushStderrCarry();
      const wasClosing = this.state === "closing" || this.state === "closed";
      if (wasClosing) {
        this.state = "closed";
        return;
      }
      const desc =
        sig !== null ? `killed by signal ${sig}` : `exited with code ${code ?? "unknown"}`;
      this.handleFatalFailure("crashed", `skill-crib serve ${desc}`);
      this.state = "closed";
    });

    this.readyPromise = this.performHandshake(args.startupTimeoutMs);
    // Attach a no-op rejection handler so an unhandled startup failure does not crash Node before callers await it.
    this.readyPromise.catch(() => {});
  }

  get currentState(): WorkerState {
    return this.state;
  }

  get isIdle(): boolean {
    return this.state === "ready" && this.active === null && this.queue.length === 0;
  }

  get lastActivityAt(): number {
    return this.lastUsedAt;
  }

  get lastStderrLine(): string | null {
    return this.recentStderr.length > 0 ? this.recentStderr[this.recentStderr.length - 1]! : null;
  }

  stats(): WorkerStats {
    return {
      profileKey: this.profileKey,
      libraryId: this.libraryId,
      pid: this.child.pid ?? null,
      state: this.state,
      startedAt: this.startedAt,
      lastUsedAt: this.lastUsedAt,
      requestCount: this.requestCount,
      inFlight: this.active !== null,
      queued: this.queue.length,
      serverInfo: this.serverInfo,
      recentStderr: [...this.recentStderr],
    };
  }

  private async performHandshake(timeoutMs: number): Promise<void> {
    const result = await this.enqueueInternal(
      "initialize",
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: {
          name: "bb-plugin-skill-crib",
          version: PLUGIN_VERSION,
        },
      },
      timeoutMs,
      undefined,
      true,
    );

    if (!isObject(result)) {
      this.handleFatalFailure("protocol", "Invalid initialize response from skill-crib serve");
      throw new WorkerError("protocol", "Invalid initialize response from skill-crib serve");
    }

    const capabilities = result.capabilities;
    if (!isObject(capabilities) || !isObject(capabilities.tools)) {
      this.handleFatalFailure("protocol", "skill-crib serve did not declare tools capability");
      throw new WorkerError("protocol", "skill-crib serve did not declare tools capability");
    }

    const info = result.serverInfo;
    if (isObject(info) && typeof info.name === "string" && typeof info.version === "string") {
      this.serverInfo = { name: info.name, version: info.version };
    }

    // Send notifications/initialized (no id, no reply expected).
    try {
      const notification =
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n";
      if (this.state !== "starting" || this.child.stdin.destroyed || !this.child.stdin.writable) {
        this.handleFatalFailure("crashed", "Worker stdin closed before initialized notification");
        throw new WorkerError("crashed", "Worker stdin closed before initialized notification");
      }
      this.child.stdin.write(notification, "utf8");
    } catch (error) {
      if (error instanceof WorkerError) throw error;
      this.handleFatalFailure("crashed", "Failed to write notifications/initialized to worker");
      throw new WorkerError("crashed", "Failed to write notifications/initialized to worker", {
        cause: error,
      });
    }

    if (this.state === "starting") {
      this.state = "ready";
      this.lastUsedAt = Date.now();
    }
  }

  async waitReady(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new WorkerError("aborted", "Request aborted while worker was starting", {
        beforeWrite: true,
      });
    }
    if (!signal) {
      await this.readyPromise;
      return;
    }

    let onAbort: (() => void) | null = null;
    try {
      await Promise.race([
        this.readyPromise,
        new Promise<never>((_, reject) => {
          onAbort = () => {
            reject(
              new WorkerError("aborted", "Request aborted while worker was starting", {
                beforeWrite: true,
              }),
            );
          };
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    }
  }

  async callTool(
    toolName: SkillCribToolName,
    args: Record<string, unknown>,
    options: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<WorkerToolCallResult> {
    await this.waitReady(options.signal);
    const raw = await this.enqueueInternal(
      "tools/call",
      { name: toolName, arguments: args },
      options.timeoutMs,
      options.signal,
      false,
    );

    if (!isObject(raw) || !Array.isArray(raw.content)) {
      throw new WorkerError("protocol", "Unexpected tools/call result shape from skill-crib");
    }

    const content: Array<{ type: "text"; text: string }> = [];
    for (const part of raw.content) {
      if (isObject(part) && part.type === "text" && typeof part.text === "string") {
        content.push({ type: "text", text: part.text });
      }
    }
    if (content.length === 0) {
      content.push({ type: "text", text: JSON.stringify(raw.structuredContent ?? raw) });
    }

    return {
      content,
      isError: Boolean(raw.isError),
    };
  }

  async ping(options: { timeoutMs: number; signal?: AbortSignal }): Promise<{ latencyMs: number }> {
    await this.waitReady(options.signal);
    const start = Date.now();
    await this.enqueueInternal("ping", {}, options.timeoutMs, options.signal, false);
    return { latencyMs: Date.now() - start };
  }

  private enqueueInternal(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    allowWhileStarting: boolean,
  ): Promise<unknown> {
    if (this.state === "closing" || this.state === "closed") {
      return Promise.reject(
        new WorkerError("closed", "Worker is closed", { beforeWrite: true }),
      );
    }
    if (!allowWhileStarting && this.state !== "ready") {
      return Promise.reject(
        new WorkerError("crashed", "Worker is not ready", { beforeWrite: true }),
      );
    }
    if (signal?.aborted) {
      return Promise.reject(
        new WorkerError("aborted", "Request aborted", { beforeWrite: true }),
      );
    }

    return new Promise<unknown>((resolve, reject) => {
      const entry: QueuedRequest = {
        method,
        params,
        timeoutMs,
        signal,
        resolve,
        reject,
      };

      if (signal) {
        const onAbortWhileQueued = () => {
          const idx = this.queue.indexOf(entry);
          if (idx >= 0) {
            this.queue.splice(idx, 1);
            entry.cleanupAbort?.();
            reject(new WorkerError("aborted", "Request aborted while queued", { beforeWrite: true }));
          }
        };
        signal.addEventListener("abort", onAbortWhileQueued, { once: true });
        entry.cleanupAbort = () => signal.removeEventListener("abort", onAbortWhileQueued);
      }

      this.queue.push(entry);
      this.pumpQueue();
    });
  }

  private pumpQueue(): void {
    if (this.active !== null) return;
    if (this.state === "closing" || this.state === "closed") return;

    while (this.queue.length > 0) {
      const next = this.queue.shift()!;
      next.cleanupAbort?.();
      next.cleanupAbort = undefined;

      if (next.signal?.aborted) {
        next.reject(new WorkerError("aborted", "Request aborted before send", { beforeWrite: true }));
        continue;
      }

      const id = ++this.nextId;
      let serialized: string;
      try {
        serialized =
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: next.method,
            params: next.params,
          }) + "\n";
      } catch (error) {
        next.reject(
          new WorkerError("protocol", "Failed to serialize JSON-RPC request", {
            beforeWrite: true,
            cause: error,
          }),
        );
        continue;
      }

      const timer = setTimeout(() => {
        if (this.active?.id !== id) return;
        this.handleFatalFailure(
          "timeout",
          `Request ${next.method} timed out after ${next.timeoutMs}ms`,
        );
      }, next.timeoutMs);
      timer.unref();

      const active: ActiveRequest = {
        id,
        method: next.method,
        timer,
        resolve: next.resolve,
        reject: next.reject,
        draining: false,
      };

      if (next.signal) {
        const onAbortInFlight = () => {
          if (this.active !== active || active.draining) return;
          active.draining = true;
          clearTimeout(active.timer);
          active.cleanupAbort?.();
          active.cleanupAbort = undefined;
          active.reject(new WorkerError("aborted", "Request aborted while in flight"));
          // Give the fast local worker a short window to flush its reply so we keep the warm process if healthy.
          active.timer = setTimeout(() => {
            if (this.active !== active) return;
            this.handleFatalFailure(
              "timeout",
              `Aborted request ${active.method} did not drain within ${DRAIN_GRACE_MS}ms`,
            );
          }, DRAIN_GRACE_MS);
          active.timer.unref();
        };
        next.signal.addEventListener("abort", onAbortInFlight, { once: true });
        active.cleanupAbort = () => next.signal!.removeEventListener("abort", onAbortInFlight);
      }

      this.active = active;
      this.lastUsedAt = Date.now();
      if (next.method === "tools/call") {
        this.requestCount += 1;
      }

      try {
        if (this.child.stdin.destroyed || !this.child.stdin.writable) {
          this.active = null;
          clearTimeout(active.timer);
          active.cleanupAbort?.();
          next.reject(new WorkerError("crashed", "Worker stdin is not writable", { beforeWrite: true }));
          this.handleFatalFailure("crashed", "Worker stdin is not writable");
          return;
        }
        this.child.stdin.write(serialized, "utf8");
      } catch (error) {
        this.active = null;
        clearTimeout(active.timer);
        active.cleanupAbort?.();
        next.reject(
          new WorkerError("crashed", "Failed to write to worker stdin", {
            beforeWrite: true,
            cause: error,
          }),
        );
        this.handleFatalFailure("crashed", "Failed to write to worker stdin");
        return;
      }
      return;
    }
  }

  private isStopping(): boolean {
    return this.state === "closing" || this.state === "closed";
  }

  private handleStdoutChunk(chunk: Buffer): void {
    if (this.isStopping()) return;
    this.stdoutBuffer =
      this.stdoutBuffer.length === 0 ? chunk : Buffer.concat([this.stdoutBuffer, chunk]);

    let newlineIdx = this.stdoutBuffer.indexOf(0x0a);
    while (newlineIdx >= 0) {
      if (newlineIdx > MAX_STDOUT_LINE_BYTES) {
        this.handleFatalFailure(
          "protocol",
          `Stdout JSON-RPC frame exceeded ${MAX_STDOUT_LINE_BYTES} bytes`,
        );
        return;
      }
      const lineBytes = this.stdoutBuffer.subarray(0, newlineIdx);
      this.stdoutBuffer =
        newlineIdx + 1 === this.stdoutBuffer.length
          ? Buffer.alloc(0)
          : this.stdoutBuffer.subarray(newlineIdx + 1);
      const line = lineBytes.toString("utf8").replace(/\r$/, "");
      if (line.length > 0) {
        this.handleStdoutLine(line);
        if (this.isStopping()) return;
      }
      newlineIdx = this.stdoutBuffer.indexOf(0x0a);
    }

    if (this.stdoutBuffer.length > MAX_STDOUT_LINE_BYTES) {
      this.handleFatalFailure(
        "protocol",
        `Stdout JSON-RPC buffer exceeded ${MAX_STDOUT_LINE_BYTES} bytes without newline`,
      );
    }
  }

  private handleStdoutLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.handleFatalFailure("protocol", "Received non-JSON output on worker stdout");
      return;
    }

    if (!isObject(message)) {
      this.handleFatalFailure("protocol", "Received non-object JSON-RPC message on worker stdout");
      return;
    }

    // Ignore server notifications if any ever arrive.
    if (!("id" in message) && typeof message.method === "string") {
      return;
    }

    const active = this.active;
    if (!active || message.id !== active.id) {
      this.handleFatalFailure("protocol", "Received out-of-order or unmatched JSON-RPC response id");
      return;
    }

    this.active = null;
    clearTimeout(active.timer);
    active.cleanupAbort?.();
    this.lastUsedAt = Date.now();

    if (!active.draining) {
      if (isObject(message.error)) {
        const errMsg =
          typeof message.error.message === "string"
            ? message.error.message
            : "JSON-RPC protocol error";
        const errCode = typeof message.error.code === "number" ? message.error.code : -32603;
        active.reject(new WorkerError("protocol", `JSON-RPC error ${errCode}: ${errMsg}`));
      } else if ("result" in message) {
        active.resolve(message.result);
      } else {
        active.reject(new WorkerError("protocol", "JSON-RPC response missing both result and error"));
      }
    }

    this.pumpQueue();
  }

  private recordStderrLine(raw: string): void {
    const line = raw.trim();
    if (!line) return;
    this.recentStderr.push(line);
    if (this.recentStderr.length > MAX_STDERR_LINES) {
      this.recentStderr.shift();
    }
    if (line.includes("unavailable") || line.includes("invalid") || line.includes("error")) {
      this.log.warn(`[worker:${this.libraryId}] ${line}`);
    } else {
      this.log.info(`[worker:${this.libraryId}] ${line}`);
    }
  }

  private flushStderrCarry(): void {
    if (this.stderrCarry.length === 0) return;
    const remainder = this.stderrCarry;
    this.stderrCarry = "";
    this.recordStderrLine(remainder);
  }

  private handleStderrChunk(chunk: Buffer): void {
    this.stderrCarry += chunk.toString("utf8");
    const lines = this.stderrCarry.split(/\r?\n/);
    this.stderrCarry = lines.pop() ?? "";
    for (const raw of lines) {
      this.recordStderrLine(raw);
    }
    if (this.stderrCarry.length > MAX_STDERR_CARRY_CHARS) {
      const truncated = `${this.stderrCarry.slice(0, MAX_STDERR_CARRY_CHARS)} [truncated]`;
      this.stderrCarry = "";
      this.recordStderrLine(truncated);
    }
  }

  private handleFatalFailure(
    kind: "crashed" | "timeout" | "protocol",
    reason: string,
  ): void {
    const alreadyClosing = this.state === "closing" || this.state === "closed";
    if (!alreadyClosing) {
      this.state = "closing";
    }

    const active = this.active;
    if (active) {
      this.active = null;
      clearTimeout(active.timer);
      active.cleanupAbort?.();
      if (!active.draining) {
        active.reject(new WorkerError(kind, reason));
      }
    }

    while (this.queue.length > 0) {
      const queued = this.queue.shift()!;
      queued.cleanupAbort?.();
      queued.reject(new WorkerError(kind, reason, { beforeWrite: true }));
    }

    if (!alreadyClosing) {
      this.log.warn(`[worker:${this.libraryId}] terminating worker: ${reason}`);
      this.onUnexpectedExit?.(this, reason);
    }

    void this.close();
  }

  /** Gracefully stops the worker: stdin EOF -> 1.5s grace -> SIGTERM -> 1s grace -> SIGKILL. */
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;

    if (this.state !== "closed") {
      this.state = "closing";
    }

    const active = this.active;
    if (active) {
      this.active = null;
      clearTimeout(active.timer);
      active.cleanupAbort?.();
      if (!active.draining) {
        active.reject(new WorkerError("closed", "Worker closed"));
      }
    }

    while (this.queue.length > 0) {
      const queued = this.queue.shift()!;
      queued.cleanupAbort?.();
      queued.reject(new WorkerError("closed", "Worker closed", { beforeWrite: true }));
    }

    this.closePromise = new Promise<void>((resolve) => {
      if (
        this.child.pid === undefined ||
        this.child.exitCode !== null ||
        this.child.signalCode !== null
      ) {
        this.state = "closed";
        resolve();
        return;
      }

      let done = false;
      let termTimer: ReturnType<typeof setTimeout> | null = null;
      let killTimer: ReturnType<typeof setTimeout> | null = null;
      let postKillTimer: ReturnType<typeof setTimeout> | null = null;

      const finish = () => {
        if (done) return;
        done = true;
        if (termTimer) clearTimeout(termTimer);
        if (killTimer) clearTimeout(killTimer);
        if (postKillTimer) clearTimeout(postKillTimer);
        this.state = "closed";
        resolve();
      };

      this.child.once("close", finish);
      this.child.once("exit", finish);

      // Step 1: Close stdin so `skill-crib serve` exits cleanly with code 0.
      try {
        if (!this.child.stdin.destroyed) {
          this.child.stdin.end();
        }
      } catch {
        // Proceed to SIGTERM timer.
      }

      // Step 2: Escalate to SIGTERM after EOF grace.
      termTimer = setTimeout(() => {
        if (done) return;
        try {
          this.child.kill("SIGTERM");
        } catch {
          finish();
          return;
        }
        // Step 3: Escalate to SIGKILL if still alive.
        killTimer = setTimeout(() => {
          if (done) return;
          try {
            this.child.kill("SIGKILL");
          } catch {
            finish();
            return;
          }
          postKillTimer = setTimeout(finish, 300);
          postKillTimer.unref();
        }, CLOSE_TERM_GRACE_MS);
        killTimer.unref();
      }, CLOSE_EOF_GRACE_MS);
      termTimer.unref();
    });

    return this.closePromise;
  }
}
