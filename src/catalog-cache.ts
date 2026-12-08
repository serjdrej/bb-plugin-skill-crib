import {
  buildSkillCribInvocation,
  runSkillCribCommand,
  type OneShotResult,
} from "./runner.js";
import { stripAbsolutePaths, type PluginRuntimeSettings } from "./schema.js";
import { parseListJsonResult } from "./v022.js";

const DEFAULT_CATALOG_TTL_MS = 60_000;
const DEGRADED_CATALOG_TTL_MS = 15_000;
const DEFAULT_LIST_TIMEOUT_MS = 10_000;
const MAX_CATALOG_ENTRIES = 128;

export interface CatalogSkillItem {
  id: string;
  name: string;
  description: string;
  skillBytes: number;
}

export interface CatalogSnapshot {
  libraryId: string;
  skills: CatalogSkillItem[];
  unavailableSkillIds: string[];
  scopePrefixes: string[];
  fetchedAt: number;
  degradedReason: string | null;
  unsupportedVersion: boolean;
}

interface CacheEntry {
  libraryId: string;
  snapshot: CatalogSnapshot;
  expiresAt: number;
}

export interface CatalogCacheDependencies {
  getSettings: () => PluginRuntimeSettings;
  runCommand?: typeof runSkillCribCommand;
  ttlMs?: number;
  timeoutMs?: number;
}

function buildCatalogCacheKey(args: {
  libraryId: string;
  libraryPath: string;
  scopes: readonly string[] | null;
  settings: PluginRuntimeSettings;
}): string {
  return JSON.stringify({
    libraryId: args.libraryId,
    libraryPath: args.libraryPath,
    scopes: args.scopes && args.scopes.length > 0 ? [...args.scopes] : null,
    command: args.settings.command.trim(),
    packageSpec: args.settings.packageSpec.trim(),
    stateHome: args.settings.stateHome.trim(),
  });
}

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new Error("Catalog lookup aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new Error("Catalog lookup aborted"));
    };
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
 * Read-only in-memory cache over `skill-crib list --library <dir> [--scope ...] --json`.
 * Never touches `~/.skill-crib` or spawns long-lived `serve` workers.
 */
export class SkillCatalogCache {
  private readonly getSettings: () => PluginRuntimeSettings;
  private readonly execCommand: typeof runSkillCribCommand;
  private readonly ttlMs: number;
  private readonly timeoutMs: number;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, { libraryId: string; promise: Promise<CatalogSnapshot> }>();
  private readonly disposeController = new AbortController();
  private globalGeneration = 0;
  private readonly libraryGenerations = new Map<string, number>();

  private currentGenerationFor(libraryId: string): { globalGen: number; libGen: number } {
    return {
      globalGen: this.globalGeneration,
      libGen: this.libraryGenerations.get(libraryId) ?? 0,
    };
  }

  constructor(deps: CatalogCacheDependencies) {
    this.getSettings = deps.getSettings;
    this.execCommand = deps.runCommand ?? runSkillCribCommand;
    this.ttlMs = deps.ttlMs ?? DEFAULT_CATALOG_TTL_MS;
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_LIST_TIMEOUT_MS;
  }

  async getCatalog(args: {
    libraryId: string;
    libraryPath: string;
    scopes: readonly string[] | null;
    signal?: AbortSignal;
    forceRefresh?: boolean;
  }): Promise<CatalogSnapshot> {
    if (this.disposeController.signal.aborted) {
      throw new Error("SkillCatalogCache is disposed");
    }

    const settings = this.getSettings();
    const key = buildCatalogCacheKey({
      libraryId: args.libraryId,
      libraryPath: args.libraryPath,
      scopes: args.scopes,
      settings,
    });

    const now = Date.now();
    if (!args.forceRefresh) {
      const hit = this.cache.get(key);
      if (hit && hit.expiresAt > now) {
        // Touch LRU
        this.cache.delete(key);
        this.cache.set(key, hit);
        return hit.snapshot;
      }
    }

    const existing = this.inFlight.get(key);
    if (existing) {
      return raceWithSignal(existing.promise, args.signal);
    }

    const startedGen = this.currentGenerationFor(args.libraryId);
    const fetchPromise = this.fetchFresh(
      key,
      startedGen,
      args.libraryId,
      args.libraryPath,
      args.scopes,
      settings,
    );
    this.inFlight.set(key, { libraryId: args.libraryId, promise: fetchPromise });
    const cleanup = () => {
      const current = this.inFlight.get(key);
      if (current?.promise === fetchPromise) {
        this.inFlight.delete(key);
      }
    };
    void fetchPromise.then(cleanup, cleanup);

    return raceWithSignal(fetchPromise, args.signal);
  }

  private async fetchFresh(
    key: string,
    startedGen: { globalGen: number; libGen: number },
    libraryId: string,
    libraryPath: string,
    scopes: readonly string[] | null,
    settings: PluginRuntimeSettings,
  ): Promise<CatalogSnapshot> {
    const cliArgs = ["list", `--library=${libraryPath}`];
    if (scopes && scopes.length > 0) {
      for (const scope of scopes) {
        cliArgs.push(`--scope=${scope}`);
      }
    }
    cliArgs.push("--json");

    let res: OneShotResult;
    try {
      const invocation = buildSkillCribInvocation(settings, cliArgs);
      res = await this.execCommand(invocation, {
        signal: this.disposeController.signal,
        timeoutMs: this.timeoutMs,
      });
    } catch (error) {
      const snapshot: CatalogSnapshot = {
        libraryId,
        skills: [],
        unavailableSkillIds: [],
        scopePrefixes: [],
        fetchedAt: Date.now(),
        degradedReason: stripAbsolutePaths(
          error instanceof Error ? error.message : String(error),
        ),
        unsupportedVersion: false,
      };
      this.storeEntry(key, startedGen, libraryId, snapshot, DEGRADED_CATALOG_TTL_MS);
      return snapshot;
    }

    const parsed = parseListJsonResult(res);
    if (!parsed.ok) {
      const snapshot: CatalogSnapshot = {
        libraryId,
        skills: [],
        unavailableSkillIds: [],
        scopePrefixes: [],
        fetchedAt: Date.now(),
        degradedReason: parsed.reason,
        unsupportedVersion: parsed.unsupportedVersion,
      };
      this.storeEntry(
        key,
        startedGen,
        libraryId,
        snapshot,
        parsed.unsupportedVersion ? this.ttlMs : DEGRADED_CATALOG_TTL_MS,
      );
      return snapshot;
    }

    const snapshot: CatalogSnapshot = {
      libraryId,
      skills: parsed.data.skills.map((item) => ({
        id: item.id,
        name: item.name,
        description: item.description,
        skillBytes: item.skill_bytes,
      })),
      unavailableSkillIds: [...parsed.data.unavailable_skill_ids],
      scopePrefixes: [...parsed.data.scope_prefixes],
      fetchedAt: Date.now(),
      degradedReason: null,
      unsupportedVersion: false,
    };
    this.storeEntry(key, startedGen, libraryId, snapshot, this.ttlMs);
    return snapshot;
  }

  private storeEntry(
    key: string,
    startedGen: { globalGen: number; libGen: number },
    libraryId: string,
    snapshot: CatalogSnapshot,
    ttlMs: number,
  ): void {
    const current = this.currentGenerationFor(libraryId);
    if (
      this.disposeController.signal.aborted ||
      startedGen.globalGen !== current.globalGen ||
      startedGen.libGen !== current.libGen
    ) {
      return;
    }
    this.cache.delete(key);
    this.cache.set(key, {
      libraryId,
      snapshot,
      expiresAt: Date.now() + ttlMs,
    });
    while (this.cache.size > MAX_CATALOG_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  invalidate(libraryId?: string): void {
    if (!libraryId) {
      this.globalGeneration += 1;
      this.cache.clear();
      this.inFlight.clear();
      return;
    }
    this.libraryGenerations.set(libraryId, (this.libraryGenerations.get(libraryId) ?? 0) + 1);
    for (const [key, entry] of [...this.cache.entries()]) {
      if (entry.libraryId === libraryId) {
        this.cache.delete(key);
      }
    }
    for (const [key, entry] of [...this.inFlight.entries()]) {
      if (entry.libraryId === libraryId) {
        this.inFlight.delete(key);
      }
    }
  }

  dispose(): void {
    this.cache.clear();
    this.inFlight.clear();
    this.disposeController.abort();
  }
}
