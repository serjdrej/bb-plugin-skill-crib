import type { PluginStorage } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  buildSkillCribInvocation,
  runSkillCribCommand,
  type OneShotResult,
} from "./runner.js";
import { stripAbsolutePaths, type PluginRuntimeSettings } from "./schema.js";
import type { ConfigStore } from "./store.js";
import { parseCheckJsonResult, v022CheckSourceStatusSchema } from "./v022.js";

const DRIFT_KV_PREFIX = "drift:library:";
const MAX_PUSH_TITLE = 80;
const MAX_PUSH_BODY = 180;

export const driftSourceItemSchema = z.object({
  id: z.string(),
  status: v022CheckSourceStatusSchema,
  exitCode: z.number().int(),
  detail: z.string().nullable(),
  lockedRevision: z.string().nullable(),
  remoteRevision: z.string().nullable(),
});
export type DriftSourceItem = z.infer<typeof driftSourceItemSchema>;

export const driftSnapshotSchema = z.object({
  libraryId: z.string(),
  checkedAt: z.number(),
  durationMs: z.number().int().nonnegative(),
  exitCode: z.number().int(),
  status: z.enum(["up-to-date", "drift", "error"]),
  sources: z.array(driftSourceItemSchema),
  errors: z.array(z.string()),
  parseError: z.string().nullable(),
  timedOut: z.boolean(),
  notifiedFingerprint: z.string().nullable(),
});
export type DriftSnapshot = z.infer<typeof driftSnapshotSchema>;

export interface DriftMonitorLogger {
  info(message: string): void;
  warn(message: string): void;
}

export interface DriftMonitorDeps {
  kv: PluginStorage["kv"];
  store: ConfigStore;
  getSettings: () => PluginRuntimeSettings;
  log: DriftMonitorLogger;
  runCommand?: typeof runSkillCribCommand;
  /** Returns `false` if notification was not delivered to any channel (so retry can happen). */
  notifyDrift?: (args: { title: string; body: string }) => Promise<boolean | void>;
  onDriftUpdated?: (libraryId: string) => void;
}

export interface DriftCheckOutcome {
  snapshot: DriftSnapshot;
  raw: OneShotResult;
  notified: boolean;
}

function truncateText(text: string, maxChars: number): string {
  const chars = [...text];
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, Math.max(0, maxChars - 1)).join("").trimEnd()}…`;
}

export function computeDriftFingerprint(sources: readonly DriftSourceItem[]): string | null {
  const drifted = sources
    .filter((s) => s.status === "drift" || s.status === "not-imported")
    .sort((a, b) => a.id.localeCompare(b.id));
  if (drifted.length === 0) return null;
  return drifted
    .map((s) => `${s.id}:${s.status}:${s.lockedRevision ?? ""}->${s.remoteRevision ?? ""}`)
    .join("|");
}

function formatDriftNotification(
  libraryId: string,
  sources: readonly DriftSourceItem[],
): { title: string; body: string } {
  const drifted = sources.filter((s) => s.status === "drift" || s.status === "not-imported");
  if (drifted.length === 0) {
    return {
      title: truncateText(`Skill Crib drift: ${libraryId}`, MAX_PUSH_TITLE),
      body: truncateText(
        "Upstream updates detected. Run skill-crib check/build to review.",
        MAX_PUSH_BODY,
      ),
    };
  }
  const title = truncateText(
    `Skill Crib drift: ${libraryId} (${drifted.length})`,
    MAX_PUSH_TITLE,
  );
  const names = drifted.slice(0, 4).map((s) => s.id);
  const more = drifted.length > names.length ? ` (+${drifted.length - names.length} more)` : "";
  const body = truncateText(
    `Sources with upstream updates: ${names.join(", ")}${more}. Run skill-crib build/check to review.`,
    MAX_PUSH_BODY,
  );
  return { title, body };
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new Error("Drift check aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("Drift check aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export class DriftMonitor {
  private readonly kv: PluginStorage["kv"];
  private readonly store: ConfigStore;
  private readonly getSettings: () => PluginRuntimeSettings;
  private readonly log: DriftMonitorLogger;
  private readonly execCommand: typeof runSkillCribCommand;
  private readonly notifyDrift?: (args: { title: string; body: string }) => Promise<boolean | void>;
  private readonly onDriftUpdated?: (libraryId: string) => void;

  private readonly snapshots = new Map<string, DriftSnapshot>();
  private readonly inFlightByLibrary = new Map<string, Promise<DriftCheckOutcome>>();
  private readonly disposeController = new AbortController();
  private writeChain: Promise<void> = Promise.resolve();

  constructor(deps: DriftMonitorDeps) {
    this.kv = deps.kv;
    this.store = deps.store;
    this.getSettings = deps.getSettings;
    this.log = deps.log;
    this.execCommand = deps.runCommand ?? runSkillCribCommand;
    this.notifyDrift = deps.notifyDrift;
    this.onDriftUpdated = deps.onDriftUpdated;
  }

  private runExclusive<T>(task: () => Promise<T>): Promise<T> {
    const next = this.writeChain.then(task, task);
    this.writeChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async hydrate(): Promise<void> {
    this.snapshots.clear();
    const keys = await this.kv.list(DRIFT_KV_PREFIX);
    const items = await Promise.all(
      keys.map(async (key) => ({ key, value: await this.kv.get<unknown>(key) })),
    );
    for (const item of items) {
      const id = item.key.slice(DRIFT_KV_PREFIX.length);
      if (!id) continue;
      const parsed = driftSnapshotSchema.safeParse(item.value);
      if (!parsed.success || parsed.data.libraryId !== id) {
        this.log.warn(`Skipping invalid persisted drift snapshot ${JSON.stringify(item.key)}`);
        continue;
      }
      this.snapshots.set(id, parsed.data);
    }
  }

  getSnapshot(libraryId: string): DriftSnapshot | null {
    return this.snapshots.get(libraryId) ?? null;
  }

  listSnapshots(): DriftSnapshot[] {
    return [...this.snapshots.values()].sort((a, b) => a.libraryId.localeCompare(b.libraryId));
  }

  isRunning(libraryId?: string): boolean {
    if (libraryId) return this.inFlightByLibrary.has(libraryId);
    return this.inFlightByLibrary.size > 0;
  }

  async removeLibrarySnapshot(libraryId: string): Promise<void> {
    await this.runExclusive(async () => {
      if (!this.snapshots.has(libraryId)) return;
      await this.kv.delete(`${DRIFT_KV_PREFIX}${libraryId}`);
      this.snapshots.delete(libraryId);
    });
    this.onDriftUpdated?.(libraryId);
  }

  /**
   * Runs `skill-crib check --library <dir> --sources <file> --json` for a library.
   * Deduplicates concurrent checks for the same library when using its configured `sourcesPath`.
   */
  async checkLibrary(
    libraryId: string,
    options?: {
      sourcesPathOverride?: string | null;
      notify?: boolean;
      signal?: AbortSignal;
      timeoutMs?: number;
    },
  ): Promise<DriftCheckOutcome> {
    const lib = this.store.getLibrary(libraryId);
    if (!lib) {
      throw new Error(`Unknown library "${libraryId}".`);
    }

    const customSources = options?.sourcesPathOverride?.trim() || null;
    const sourcesPath = customSources ?? lib.sourcesPath ?? null;
    if (!sourcesPath) {
      throw new Error(`No sources.json configured for library "${libraryId}".`);
    }

    const persist = customSources === null;
    if (persist) {
      const active = this.inFlightByLibrary.get(libraryId);
      if (active) {
        return raceAbort(active, options?.signal);
      }
    }

    const task = this.executeCheck({
      libraryId: lib.id,
      libraryPath: lib.path,
      sourcesPath,
      persist,
      notify: Boolean(options?.notify),
      signal: persist ? undefined : options?.signal,
      timeoutMs: options?.timeoutMs,
    });

    if (persist) {
      this.inFlightByLibrary.set(libraryId, task);
      const cleanup = () => {
        if (this.inFlightByLibrary.get(libraryId) === task) {
          this.inFlightByLibrary.delete(libraryId);
        }
      };
      void task.then(cleanup, cleanup);
      return raceAbort(task, options?.signal);
    }

    return task;
  }

  private async executeCheck(args: {
    libraryId: string;
    libraryPath: string;
    sourcesPath: string;
    persist: boolean;
    notify: boolean;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<DriftCheckOutcome> {
    const settings = this.getSettings();
    const timeoutMs = args.timeoutMs ?? settings.driftCheckTimeoutMs;
    const startedAt = Date.now();
    const signal = args.signal
      ? AbortSignal.any([this.disposeController.signal, args.signal])
      : this.disposeController.signal;

    const cliArgs = [
      "check",
      `--library=${args.libraryPath}`,
      `--sources=${args.sourcesPath}`,
      "--json",
    ];
    const invocation = buildSkillCribInvocation(settings, cliArgs);
    const raw = await this.execCommand(invocation, { signal, timeoutMs });
    const checkedAt = Date.now();
    const durationMs = Math.max(0, checkedAt - startedAt);
    const parsed = parseCheckJsonResult(raw);

    const previous = this.snapshots.get(args.libraryId) ?? null;

    let sources: DriftSourceItem[] = [];
    let errors: string[] = [];
    let parseError: string | null = null;
    let status: "up-to-date" | "drift" | "error";

    if (parsed.ok) {
      sources = parsed.data.sources.map((src) => ({
        id: src.id,
        status: src.status,
        exitCode: src.exit_code,
        detail: src.detail ? stripAbsolutePaths(src.detail) : null,
        lockedRevision: src.locked_revision ?? null,
        remoteRevision: src.remote_revision ?? null,
      }));
      errors = parsed.data.errors.map(stripAbsolutePaths);
      if (raw.exitCode === 0) {
        status = "up-to-date";
      } else if (raw.exitCode === 3) {
        status = "drift";
      } else {
        status = "error";
      }
    } else {
      parseError = parsed.reason;
      const errText = stripAbsolutePaths(raw.stderr.trim());
      if (errText) errors = errText.split(/\r?\n/).filter((l) => l.length > 0);
      if (raw.exitCode === 0 && !raw.timedOut) {
        status = "up-to-date";
      } else if (raw.exitCode === 3 && !raw.timedOut) {
        status = "drift";
      } else {
        status = "error";
      }
    }

    const fingerprint =
      status === "drift"
        ? (computeDriftFingerprint(sources) ??
          `exit:3:${stripAbsolutePaths(raw.stdout.trim()).slice(0, 120)}`)
        : null;

    let notified = false;
    let nextNotifiedFingerprint = previous?.notifiedFingerprint ?? null;
    if (status === "up-to-date") {
      nextNotifiedFingerprint = null;
    } else if (
      status === "drift" &&
      fingerprint !== null &&
      fingerprint !== previous?.notifiedFingerprint &&
      args.notify &&
      this.notifyDrift &&
      !this.disposeController.signal.aborted
    ) {
      const msg = formatDriftNotification(args.libraryId, sources);
      try {
        const delivered = (await this.notifyDrift(msg)) !== false;
        if (delivered) {
          notified = true;
          nextNotifiedFingerprint = fingerprint;
        }
      } catch (error) {
        this.log.warn(
          `[drift:${args.libraryId}] push notification delivery failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    const snapshot: DriftSnapshot = {
      libraryId: args.libraryId,
      checkedAt,
      durationMs,
      exitCode: raw.exitCode,
      status,
      sources,
      errors,
      parseError,
      timedOut: raw.timedOut,
      notifiedFingerprint: nextNotifiedFingerprint,
    };

    if (args.persist && !this.disposeController.signal.aborted) {
      const written = await this.runExclusive(async () => {
        const currentLib = this.store.getLibrary(args.libraryId);
        if (
          !currentLib ||
          currentLib.path !== args.libraryPath ||
          currentLib.sourcesPath !== args.sourcesPath
        ) {
          return false;
        }
        await this.kv.set(`${DRIFT_KV_PREFIX}${args.libraryId}`, snapshot);
        this.snapshots.set(args.libraryId, snapshot);
        return true;
      });
      if (written) {
        this.onDriftUpdated?.(args.libraryId);
      }
    }

    return { snapshot, raw, notified };
  }

  /**
   * Checks all registered libraries that configure `sourcesPath` sequentially.
   * When `respectInterval` is true (cron sweep), skips libraries checked more recently
   * than `driftCheckIntervalHours` and returns immediately if `driftCheckEnabled` is false.
   */
  async checkAll(options?: {
    respectInterval?: boolean;
    notify?: boolean;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<{
    checked: DriftSnapshot[];
    skipped: string[];
    failed: Array<{ libraryId: string; error: string }>;
  }> {
    const settings = this.getSettings();
    const respectInterval = Boolean(options?.respectInterval);

    if (respectInterval && !settings.driftCheckEnabled) {
      return { checked: [], skipped: [], failed: [] };
    }

    const intervalMs = Math.max(1, settings.driftCheckIntervalHours) * 3_600_000;
    const libraries = this.store.listLibraries();
    const checked: DriftSnapshot[] = [];
    const skipped: string[] = [];
    const failed: Array<{ libraryId: string; error: string }> = [];

    for (const lib of libraries) {
      if (this.disposeController.signal.aborted || options?.signal?.aborted) {
        break;
      }
      if (!lib.sourcesPath) {
        skipped.push(lib.id);
        continue;
      }
      if (respectInterval) {
        const prev = this.snapshots.get(lib.id);
        if (prev && Date.now() - prev.checkedAt < intervalMs) {
          skipped.push(lib.id);
          continue;
        }
      }
      try {
        const outcome = await this.checkLibrary(lib.id, {
          notify: options?.notify ?? settings.driftCheckNotify,
          signal: options?.signal,
          timeoutMs: options?.timeoutMs,
        });
        checked.push(outcome.snapshot);
      } catch (error) {
        const msg = stripAbsolutePaths(error instanceof Error ? error.message : String(error));
        failed.push({ libraryId: lib.id, error: msg });
        this.log.warn(`[drift:${lib.id}] check failed: ${msg}`);
      }
    }

    return { checked, skipped, failed };
  }

  dispose(): void {
    this.disposeController.abort();
  }
}
