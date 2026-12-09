import {
  buildServeArgs,
  buildSkillCribInvocation,
  type CommandInvocation,
} from "./runner.js";
import type { PluginRuntimeSettings, SkillCribToolName } from "./schema.js";
import {
  SkillCribWorker,
  WorkerError,
  type WorkerLogger,
  type WorkerStats,
  type WorkerToolCallResult,
} from "./worker.js";

const CIRCUIT_WINDOW_MS = 10_000;
const CIRCUIT_MAX_CRASHES = 3;

export interface WorkerProfile {
  libraryId: string;
  libraryPath: string;
  scopes: string[] | null;
  aliases: string | null;
  lexicons: string[];
  exposeSkillRoot: boolean;
}

export type InvocationBuilder = (
  profile: WorkerProfile,
  settings: PluginRuntimeSettings,
) => CommandInvocation;

export class CircuitOpenError extends Error {
  readonly recentStderr: string | null;

  constructor(libraryId: string, recentStderr: string | null) {
    super(
      recentStderr
        ? `Worker for library "${libraryId}" crashed repeatedly (${recentStderr}).`
        : `Worker for library "${libraryId}" crashed repeatedly; retry shortly.`,
    );
    this.name = "CircuitOpenError";
    this.recentStderr = recentStderr;
  }
}

export function buildWorkerProfileKey(
  profile: WorkerProfile,
  settings: PluginRuntimeSettings,
): string {
  // Note: `instructionsNote` is intentionally excluded because it never affects `tools/call`.
  return JSON.stringify({
    libraryPath: profile.libraryPath,
    scopes: profile.scopes,
    aliases: profile.aliases,
    lexicons: profile.lexicons,
    exposeSkillRoot: profile.exposeSkillRoot,
    command: settings.command.trim(),
    packageSpec: settings.packageSpec.trim(),
    stateHome: settings.stateHome.trim(),
  });
}

function defaultInvocationBuilder(
  profile: WorkerProfile,
  settings: PluginRuntimeSettings,
): CommandInvocation {
  return buildSkillCribInvocation(settings, buildServeArgs(profile));
}

export class WorkerPool {
  private settings: PluginRuntimeSettings;
  private readonly log: WorkerLogger;
  private readonly buildInvocation: InvocationBuilder;
  private readonly onWorkersChanged?: () => void;
  private readonly workers = new Map<string, SkillCribWorker>();
  private readonly crashHistory = new Map<string, { timestamps: number[]; lastStderr: string | null }>();
  private idleSweepTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  constructor(args: {
    settings: PluginRuntimeSettings;
    log: WorkerLogger;
    buildInvocation?: InvocationBuilder;
    onWorkersChanged?: () => void;
  }) {
    this.settings = { ...args.settings };
    this.log = args.log;
    this.buildInvocation = args.buildInvocation ?? defaultInvocationBuilder;
    this.onWorkersChanged = args.onWorkersChanged;
    this.resetIdleSweepTimer();
  }

  private notifyWorkersChanged(): void {
    if (this.disposed || !this.onWorkersChanged) return;
    try {
      this.onWorkersChanged();
    } catch {
      // Never allow listener failures to break pool operations.
    }
  }

  get currentSettings(): PluginRuntimeSettings {
    return { ...this.settings };
  }

  private resetIdleSweepTimer(): void {
    if (this.idleSweepTimer) {
      clearInterval(this.idleSweepTimer);
      this.idleSweepTimer = null;
    }
    if (this.disposed || this.settings.workerIdleTtlMs <= 0) return;

    const intervalMs = Math.min(60_000, Math.max(1_000, Math.floor(this.settings.workerIdleTtlMs / 2)));
    this.idleSweepTimer = setInterval(() => {
      this.sweepIdleWorkers();
    }, intervalMs);
    this.idleSweepTimer.unref();
  }

  private touchLru(key: string, worker: SkillCribWorker): void {
    if (this.workers.get(key) === worker) {
      this.workers.delete(key);
      this.workers.set(key, worker);
    }
  }

  private pruneCrashHistory(key: string, now: number): number[] {
    const entry = this.crashHistory.get(key);
    if (!entry) return [];
    entry.timestamps = entry.timestamps.filter((ts) => now - ts <= CIRCUIT_WINDOW_MS);
    if (entry.timestamps.length === 0) {
      this.crashHistory.delete(key);
      return [];
    }
    return entry.timestamps;
  }

  private isCircuitOpen(key: string): { open: boolean; lastStderr: string | null } {
    const now = Date.now();
    const recent = this.pruneCrashHistory(key, now);
    if (recent.length >= CIRCUIT_MAX_CRASHES) {
      return { open: true, lastStderr: this.crashHistory.get(key)?.lastStderr ?? null };
    }
    return { open: false, lastStderr: null };
  }

  private recordCrash(key: string, lastStderr: string | null): void {
    const now = Date.now();
    const entry = this.crashHistory.get(key) ?? { timestamps: [], lastStderr: null };
    entry.timestamps = entry.timestamps.filter((ts) => now - ts <= CIRCUIT_WINDOW_MS);
    entry.timestamps.push(now);
    if (lastStderr) {
      entry.lastStderr = lastStderr;
    }
    this.crashHistory.set(key, entry);
  }

  private evictExcessIdleWorkers(reserveSlot: boolean): void {
    const limit = reserveSlot
      ? Math.max(0, this.settings.maxWorkers - 1)
      : this.settings.maxWorkers;
    if (this.workers.size <= limit) return;

    let evicted = 0;
    for (const [key, worker] of this.workers.entries()) {
      if (this.workers.size <= limit) break;
      if (worker.isIdle) {
        this.workers.delete(key);
        void worker.close();
        evicted += 1;
      }
    }
    if (evicted > 0) {
      this.notifyWorkersChanged();
    }
  }

  sweepIdleWorkers(now = Date.now()): number {
    for (const key of [...this.crashHistory.keys()]) {
      this.pruneCrashHistory(key, now);
    }
    if (this.settings.workerIdleTtlMs <= 0) return 0;
    let evicted = 0;
    for (const [key, worker] of this.workers.entries()) {
      if (worker.isIdle && now - worker.lastActivityAt >= this.settings.workerIdleTtlMs) {
        this.workers.delete(key);
        void worker.close();
        evicted += 1;
      }
    }
    if (evicted > 0) {
      this.notifyWorkersChanged();
    }
    return evicted;
  }

  private getOrCreateWorker(profile: WorkerProfile): { key: string; worker: SkillCribWorker } {
    if (this.disposed) {
      throw new WorkerError("closed", "Worker pool has been disposed", { beforeWrite: true });
    }

    const key = buildWorkerProfileKey(profile, this.settings);
    const existing = this.workers.get(key);
    if (existing && (existing.currentState === "starting" || existing.currentState === "ready")) {
      this.touchLru(key, existing);
      return { key, worker: existing };
    }

    const circuit = this.isCircuitOpen(key);
    if (circuit.open) {
      throw new CircuitOpenError(profile.libraryId, circuit.lastStderr);
    }

    this.evictExcessIdleWorkers(true);

    const invocation = this.buildInvocation(profile, this.settings);
    const worker = new SkillCribWorker({
      profileKey: key,
      libraryId: profile.libraryId,
      invocation,
      startupTimeoutMs: this.settings.startupTimeoutMs,
      log: this.log,
      onUnexpectedExit: (failedWorker) => {
        if (this.workers.get(key) === failedWorker) {
          this.workers.delete(key);
          this.notifyWorkersChanged();
        }
        this.recordCrash(key, failedWorker.lastStderrLine);
      },
    });

    this.workers.set(key, worker);
    this.notifyWorkersChanged();
    return { key, worker };
  }

  async callTool(
    profile: WorkerProfile,
    toolName: SkillCribToolName,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<WorkerToolCallResult> {
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const { key, worker } = this.getOrCreateWorker(profile);
        try {
          const result = await worker.callTool(toolName, args, {
            timeoutMs: this.settings.requestTimeoutMs,
            signal,
          });
          this.touchLru(key, worker);
          return result;
        } catch (error) {
          if (
            this.workers.get(key) === worker &&
            (worker.currentState === "closing" || worker.currentState === "closed")
          ) {
            this.workers.delete(key);
            this.notifyWorkersChanged();
          }
          const retriableFailure =
            attempt === 0 &&
            !this.disposed &&
            !signal?.aborted &&
            error instanceof WorkerError &&
            (error.kind === "crashed" ||
              error.kind === "closed" ||
              (error.beforeWrite &&
                (error.kind === "timeout" || error.kind === "protocol")));

          if (retriableFailure && !this.isCircuitOpen(key).open) {
            this.log.warn(
              `[pool:${profile.libraryId}] retrying ${toolName} once after worker ${error.kind}`,
            );
            continue;
          }
          throw error;
        }
      }

      throw new WorkerError("crashed", "Worker retry loop exited unexpectedly");
    } finally {
      this.evictExcessIdleWorkers(false);
    }
  }

  async pingAll(signal?: AbortSignal): Promise<Array<{ profileKey: string; libraryId: string; ok: boolean; latencyMs?: number; error?: string }>> {
    const snapshot = [...this.workers.entries()];
    return Promise.all(
      snapshot.map(async ([profileKey, worker]) => {
        try {
          const { latencyMs } = await worker.ping({
            timeoutMs: Math.min(5_000, this.settings.requestTimeoutMs),
            signal,
          });
          return { profileKey, libraryId: worker.libraryId, ok: true, latencyMs };
        } catch (error) {
          return {
            profileKey,
            libraryId: worker.libraryId,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }),
    );
  }

  listStats(): WorkerStats[] {
    return [...this.workers.values()].map((worker) => worker.stats());
  }

  async invalidateLibrary(libraryId: string): Promise<number> {
    const targets: SkillCribWorker[] = [];
    for (const [key, worker] of this.workers.entries()) {
      if (worker.libraryId === libraryId) {
        this.workers.delete(key);
        this.crashHistory.delete(key);
        targets.push(worker);
      }
    }
    await Promise.allSettled(targets.map((worker) => worker.close()));
    return targets.length;
  }

  async invalidateAll(): Promise<number> {
    const targets = [...this.workers.values()];
    this.workers.clear();
    this.crashHistory.clear();
    await Promise.allSettled(targets.map((worker) => worker.close()));
    return targets.length;
  }

  async updateSettings(next: PluginRuntimeSettings): Promise<void> {
    const runnerChanged =
      next.command.trim() !== this.settings.command.trim() ||
      next.packageSpec.trim() !== this.settings.packageSpec.trim() ||
      next.stateHome.trim() !== this.settings.stateHome.trim();

    this.settings = { ...next };
    this.resetIdleSweepTimer();

    if (runnerChanged) {
      await this.invalidateAll();
    } else {
      this.evictExcessIdleWorkers(false);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.idleSweepTimer) {
      clearInterval(this.idleSweepTimer);
      this.idleSweepTimer = null;
    }
    await this.invalidateAll();
  }
}
