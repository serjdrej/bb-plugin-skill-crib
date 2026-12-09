import type { ExperimentalHostClient } from "@get-bb/plugin-sdk";
import {
  buildMirrorSkillKey,
  type MirrorEntryStatus,
  type SkillCribHostContract,
} from "./host-contract.js";
import { stripAbsolutePaths, type PluginRuntimeSettings } from "./schema.js";
import { packSkillBundle, scanSkillTree } from "./skill-bundle.js";
import type { WorkerToolCallResult } from "./worker.js";

const DEFAULT_VERIFY_TTL_MS = 60_000;
const MAX_CACHE_ENTRIES = 512;

export interface RemoteSkillMirrorLogger {
  info(message: string): void;
  warn(message: string): void;
}

export interface RemoteSkillMirrorDeps {
  hostClient: ExperimentalHostClient<SkillCribHostContract>;
  getSettings: () => PluginRuntimeSettings;
  log: RemoteSkillMirrorLogger;
  verifyTtlMs?: number;
}

export interface MirrorSyncResult {
  remotePath: string;
  platform: string;
  skillKey: string;
  digest: string;
  fileCount: number;
  totalBytes: number;
  source: "cache" | "remote-hit" | "uploaded";
}

export interface HostMirrorStatusResult {
  hostId: string;
  platform: string;
  rootDir: string;
  totalRevisions: number;
  totalBytes: number;
  entries: MirrorEntryStatus[];
}

export interface HostMirrorClearResult {
  hostId: string;
  removedRevisions: number;
  skippedBusy: number;
  freedBytes: number;
}

interface MirrorCacheEntry {
  hostId: string;
  libraryId: string;
  skillKey: string;
  digest: string;
  remotePath: string;
  platform: string;
  fileCount: number;
  totalBytes: number;
  verifiedAt: number;
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new Error("Remote skill mirror operation aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("Remote skill mirror operation aborted"));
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

/**
 * Coordinates lazy, content-addressed skill directory mirroring to remote BB execution hosts
 * via `bb.hosts.experimental_client`.
 */
export class RemoteSkillMirror {
  private readonly hostClient: ExperimentalHostClient<SkillCribHostContract>;
  private readonly getSettings: () => PluginRuntimeSettings;
  private readonly log: RemoteSkillMirrorLogger;
  private readonly verifyTtlMs: number;

  private readonly cache = new Map<string, MirrorCacheEntry>();
  private readonly inFlight = new Map<
    string,
    { hostId: string; libraryId: string; promise: Promise<MirrorSyncResult> }
  >();
  private readonly disposeController = new AbortController();

  private globalGen = 0;
  private readonly hostGens = new Map<string, number>();
  private readonly libraryGens = new Map<string, number>();
  private uploadChain: Promise<void> = Promise.resolve();

  private runSerializedUpload<T>(task: () => Promise<T>): Promise<T> {
    const next = this.uploadChain.then(task, task);
    this.uploadChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  constructor(deps: RemoteSkillMirrorDeps) {
    this.hostClient = deps.hostClient;
    this.getSettings = deps.getSettings;
    this.log = deps.log;
    this.verifyTtlMs = deps.verifyTtlMs ?? DEFAULT_VERIFY_TTL_MS;
  }

  private captureGen(hostId: string, libraryId: string) {
    return {
      globalGen: this.globalGen,
      hostGen: this.hostGens.get(hostId) ?? 0,
      libGen: this.libraryGens.get(libraryId) ?? 0,
    };
  }

  private isGenCurrent(
    hostId: string,
    libraryId: string,
    snap: { globalGen: number; hostGen: number; libGen: number },
  ): boolean {
    return (
      !this.disposeController.signal.aborted &&
      snap.globalGen === this.globalGen &&
      snap.hostGen === (this.hostGens.get(hostId) ?? 0) &&
      snap.libGen === (this.libraryGens.get(libraryId) ?? 0)
    );
  }

  private storeCache(
    key: string,
    entry: MirrorCacheEntry,
    genSnap: { globalGen: number; hostGen: number; libGen: number },
  ): void {
    if (!this.isGenCurrent(entry.hostId, entry.libraryId, genSnap)) return;
    this.cache.delete(key);
    this.cache.set(key, entry);
    while (this.cache.size > MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  /**
   * Ensures the servable file tree under `serverSkillRoot` is materialized on `hostId`
   * and returns the native remote directory path on that host.
   */
  async ensureSkillMirrored(args: {
    hostId: string;
    libraryId: string;
    skillId: string;
    serverSkillRoot: string;
    signal?: AbortSignal;
  }): Promise<MirrorSyncResult> {
    if (this.disposeController.signal.aborted) {
      throw new Error("RemoteSkillMirror is disposed");
    }
    if (args.signal?.aborted) {
      throw new Error("Remote skill mirror operation aborted");
    }

    const settings = this.getSettings();
    if (!settings.remoteMirrorEnabled) {
      throw new Error("Remote skill mirroring is disabled in plugin settings");
    }

    const maxBytes = settings.remoteMirrorMaxMb * 1024 * 1024;
    const scanned = scanSkillTree(args.serverSkillRoot, { maxBytes });
    const skillKey = buildMirrorSkillKey(args.libraryId, args.skillId);
    const cacheKey = `${args.hostId}\0${skillKey}\0${scanned.digest}`;

    const now = Date.now();
    const cached = this.cache.get(cacheKey);
    if (cached && now - cached.verifiedAt < this.verifyTtlMs) {
      this.cache.delete(cacheKey);
      this.cache.set(cacheKey, cached);
      return {
        remotePath: cached.remotePath,
        platform: cached.platform,
        skillKey,
        digest: scanned.digest,
        fileCount: scanned.fileCount,
        totalBytes: scanned.totalBytes,
        source: "cache",
      };
    }

    const active = this.inFlight.get(cacheKey);
    if (active) {
      return raceAbort(active.promise, args.signal);
    }

    const genSnap = this.captureGen(args.hostId, args.libraryId);
    const timeoutMs = settings.remoteMirrorTimeoutMs;

    const syncPromise = (async (): Promise<MirrorSyncResult> => {
      const checkRes = await this.hostClient.call(
        "checkMirror",
        { skillKey, digest: scanned.digest },
        {
          hostId: args.hostId,
          signal: this.disposeController.signal,
          timeoutMs,
        },
      );

      if (checkRes.exists && checkRes.path && this.isGenCurrent(args.hostId, args.libraryId, genSnap)) {
        this.storeCache(
          cacheKey,
          {
            hostId: args.hostId,
            libraryId: args.libraryId,
            skillKey,
            digest: scanned.digest,
            remotePath: checkRes.path,
            platform: checkRes.platform,
            fileCount: checkRes.fileCount ?? scanned.fileCount,
            totalBytes: checkRes.totalBytes ?? scanned.totalBytes,
            verifiedAt: Date.now(),
          },
          genSnap,
        );
        return {
          remotePath: checkRes.path,
          platform: checkRes.platform,
          skillKey,
          digest: scanned.digest,
          fileCount: checkRes.fileCount ?? scanned.fileCount,
          totalBytes: checkRes.totalBytes ?? scanned.totalBytes,
          source: "remote-hit",
        };
      }

      const packed = packSkillBundle(scanned);
      const putRes = await this.runSerializedUpload(() => {
        if (this.disposeController.signal.aborted) {
          return Promise.reject(new Error("RemoteSkillMirror is disposed"));
        }
        return this.hostClient.call(
          "putMirror",
          {
            skillKey,
            libraryId: args.libraryId,
            skillId: args.skillId,
            digest: scanned.digest,
            fileCount: scanned.fileCount,
            totalBytes: scanned.totalBytes,
            archiveGzipBase64: packed.archiveGzipBase64,
          },
          {
            hostId: args.hostId,
            signal: this.disposeController.signal,
            timeoutMs,
          },
        );
      });

      this.storeCache(
        cacheKey,
        {
          hostId: args.hostId,
          libraryId: args.libraryId,
          skillKey,
          digest: scanned.digest,
          remotePath: putRes.path,
          platform: putRes.platform,
          fileCount: putRes.fileCount,
          totalBytes: putRes.totalBytes,
          verifiedAt: Date.now(),
        },
        genSnap,
      );

      this.log.info(
        `[mirror:${args.hostId}] synced ${args.libraryId}/${args.skillId} ` +
          `(${putRes.fileCount} files, ${putRes.totalBytes} B raw, ${packed.compressedBytes} B gz` +
          `${putRes.prunedRevisions > 0 ? `, pruned ${putRes.prunedRevisions}` : ""})`,
      );

      return {
        remotePath: putRes.path,
        platform: putRes.platform,
        skillKey,
        digest: scanned.digest,
        fileCount: putRes.fileCount,
        totalBytes: putRes.totalBytes,
        source: putRes.reused ? "remote-hit" : "uploaded",
      };
    })();

    this.inFlight.set(cacheKey, {
      hostId: args.hostId,
      libraryId: args.libraryId,
      promise: syncPromise,
    });
    const cleanup = () => {
      const current = this.inFlight.get(cacheKey);
      if (current?.promise === syncPromise) {
        this.inFlight.delete(cacheKey);
      }
    };
    void syncPromise.then(cleanup, cleanup);

    return raceAbort(syncPromise, args.signal);
  }

  async getHostStatus(hostId: string, signal?: AbortSignal): Promise<HostMirrorStatusResult> {
    const timeoutMs = this.getSettings().remoteMirrorTimeoutMs;
    const callSignal = signal
      ? AbortSignal.any([this.disposeController.signal, signal])
      : this.disposeController.signal;
    const res = await this.hostClient.call("mirrorStatus", {}, { hostId, signal: callSignal, timeoutMs });
    return {
      hostId,
      platform: res.platform,
      rootDir: res.rootDir,
      totalRevisions: res.totalRevisions,
      totalBytes: res.totalBytes,
      entries: res.entries,
    };
  }

  async clearHostMirrors(
    hostId: string,
    options?: { libraryId?: string | null; skillKey?: string | null; signal?: AbortSignal },
  ): Promise<HostMirrorClearResult> {
    const invalidate = () => {
      if (options?.libraryId) {
        this.invalidateLibrary(options.libraryId);
      } else {
        this.invalidateHost(hostId);
      }
    };

    // Invalidate BEFORE clearing so concurrent read_skill calls cannot serve paths being deleted,
    // and invalidate again in finally even if clearMirrors partially succeeded before failing.
    invalidate();

    const timeoutMs = this.getSettings().remoteMirrorTimeoutMs;
    const callSignal = options?.signal
      ? AbortSignal.any([this.disposeController.signal, options.signal])
      : this.disposeController.signal;
    try {
      const res = await this.hostClient.call(
        "clearMirrors",
        {
          ...(options?.libraryId ? { libraryId: options.libraryId } : {}),
          ...(options?.skillKey ? { skillKey: options.skillKey } : {}),
        },
        { hostId, signal: callSignal, timeoutMs },
      );

      return {
        hostId,
        removedRevisions: res.removedRevisions,
        skippedBusy: res.skippedBusy,
        freedBytes: res.freedBytes,
      };
    } finally {
      invalidate();
    }
  }

  invalidateHost(hostId: string): void {
    this.hostGens.set(hostId, (this.hostGens.get(hostId) ?? 0) + 1);
    for (const [key, entry] of [...this.cache.entries()]) {
      if (entry.hostId === hostId) this.cache.delete(key);
    }
    for (const [key, entry] of [...this.inFlight.entries()]) {
      if (entry.hostId === hostId) this.inFlight.delete(key);
    }
  }

  invalidateLibrary(libraryId: string): void {
    this.libraryGens.set(libraryId, (this.libraryGens.get(libraryId) ?? 0) + 1);
    for (const [key, entry] of [...this.cache.entries()]) {
      if (entry.libraryId === libraryId) this.cache.delete(key);
    }
    for (const [key, entry] of [...this.inFlight.entries()]) {
      if (entry.libraryId === libraryId) this.inFlight.delete(key);
    }
  }

  invalidateAll(): void {
    this.globalGen += 1;
    this.cache.clear();
    this.inFlight.clear();
  }

  dispose(): void {
    this.invalidateAll();
    this.disposeController.abort();
  }
}

/**
 * Fail-closed `read_skill` response rewriter for remote execution hosts.
 * Always deletes the server host's `skill_root` before attempting remote sync;
 * attaches the remote host's mirrored path only on verified success.
 */
export async function rewriteRemoteReadSkillResult(args: {
  result: WorkerToolCallResult;
  mirror: RemoteSkillMirror;
  hostId: string;
  libraryId: string;
  skillId: string;
  signal?: AbortSignal;
  log: RemoteSkillMirrorLogger;
}): Promise<WorkerToolCallResult> {
  if (args.result.isError || args.result.content.length === 0) {
    return args.result;
  }

  const sanitizeExtraBlocks = (
    blocks: WorkerToolCallResult["content"],
  ): WorkerToolCallResult["content"] =>
    blocks.map((block) =>
      block.type === "text" ? { type: "text", text: stripAbsolutePaths(block.text) } : block,
    );

  const first = args.result.content[0];
  if (!first || first.type !== "text" || typeof first.text !== "string") {
    return args.result;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(first.text);
  } catch {
    return {
      ...args.result,
      content: sanitizeExtraBlocks(args.result.content),
    };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      ...args.result,
      content: sanitizeExtraBlocks(args.result.content),
    };
  }

  const record = parsed as Record<string, unknown>;
  if (typeof record.skill_root !== "string" || record.skill_root.length === 0) {
    return args.result.content.length > 1
      ? {
          ...args.result,
          content: [first, ...sanitizeExtraBlocks(args.result.content.slice(1))],
        }
      : args.result;
  }

  const serverSkillRoot = record.skill_root;
  // Fail-closed: strip the server host path immediately before any async work.
  delete record.skill_root;

  const effectiveSkillId =
    typeof record.id === "string" && record.id.length > 0 ? record.id : args.skillId;

  if (effectiveSkillId) {
    try {
      const synced = await args.mirror.ensureSkillMirrored({
        hostId: args.hostId,
        libraryId: args.libraryId,
        skillId: effectiveSkillId,
        serverSkillRoot,
        signal: args.signal,
      });
      record.skill_root = synced.remotePath;
    } catch (error) {
      const detail = stripAbsolutePaths(
        error instanceof Error ? error.message : String(error),
      );
      args.log.warn(
        `[mirror:${args.hostId}] unable to mirror ${args.libraryId}/${effectiveSkillId}; returning read_skill without skill_root: ${detail}`,
      );
    }
  }

  return {
    ...args.result,
    content: [
      { type: "text", text: JSON.stringify(record) },
      ...sanitizeExtraBlocks(args.result.content.slice(1)),
    ],
  };
}
