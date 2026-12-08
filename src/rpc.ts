import { statSync } from "node:fs";
import {
  experimental_PluginRpcRefusal,
  type ExperimentalPluginRpcHandlersWithContext,
} from "@get-bb/plugin-sdk";
import { ZodError } from "zod";
import type { SkillCatalogCache } from "./catalog-cache.js";
import type { DriftMonitor } from "./drift.js";
import { runSmartDoctor } from "./health.js";
import { buildDynamicInstructions } from "./instructions.js";
import {
  resolveMentionTarget,
  type SkillMentionController,
  type ThreadProjectLookupResult,
} from "./mentions.js";
import type { RemoteSkillMirror } from "./mirror.js";
import { CircuitOpenError, type WorkerPool, type WorkerProfile } from "./pool.js";
import {
  RPC_TAG_STATE,
  RPC_TAG_WORKERS,
  type BindingConfigDto,
  type BindingEntryDto,
  type FieldOverrideMode,
  type LibraryDto,
  type OneShotDto,
  type SkillCribRpcContract,
  type WorkerStatsDto,
} from "./rpc-contract.js";
import {
  buildSkillCribInvocation,
  discoverRegisteredLibraries,
  runSkillCribCommand,
  type OneShotResult,
} from "./runner.js";
import {
  SKILL_CRIB_TOOL_NAMES,
  absolutePathSchema,
  instructionsNoteSchema,
  lexiconsArraySchema,
  libraryBindingEntrySchema,
  libraryConfigSchema,
  libraryIdSchema,
  scopesArraySchema,
  stripAbsolutePaths,
  type BindingConfig,
  type LibraryBindingEntry,
  type LibraryConfig,
  type PluginRuntimeSettings,
} from "./schema.js";
import {
  LibraryInUseError,
  LibraryNotFoundError,
  getAliasesOverrideWarning,
  mergeLibraryEntry,
  resolveSkillRootMode,
  type BindingTarget,
  type ConfigStore,
  type ResolvedLibraryEntry,
} from "./store.js";
import {
  extractSkillTitle,
  parseReadSkillResourceResult,
  parseReadSkillResult,
  parseSearchSkillsResult,
} from "./tool-payload.js";
import { WorkerError, type WorkerStats } from "./worker.js";

const RPC_ONE_SHOT_TIMEOUT_MS = 60_000;

export interface StateMutationEvent {
  tags: readonly string[];
  libraryId?: string;
  threadId?: string;
  projectId?: string;
}

export interface RpcDependencies {
  store: ConfigStore;
  pool: WorkerPool;
  catalog: SkillCatalogCache;
  drift: DriftMonitor;
  mirror: RemoteSkillMirror;
  mentions: SkillMentionController;
  getSettings: () => PluginRuntimeSettings;
  getPrimaryHostId: () => Promise<string | null>;
  listRemoteHosts: (
    signal?: AbortSignal,
  ) => Promise<Array<{ id: string; name: string; status: string }>>;
  getThreadInfo: (
    threadId: string,
    signal?: AbortSignal,
  ) => Promise<{ projectId: string | null; hostId: string | null }>;
  getThreadProjectId: (
    threadId: string,
    signal?: AbortSignal,
  ) => Promise<ThreadProjectLookupResult>;
  onMutate: (event: StateMutationEvent) => void;
  runCommand?: typeof runSkillCribCommand;
}

function dirExists(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function formatZodError(error: ZodError): string {
  const first = error.issues[0];
  if (!first) return error.message;
  const path = first.path.length > 0 ? `${first.path.join(".")}: ` : "";
  return `${path}${first.message}`;
}

function throwInvalidRefusal(error: unknown): never {
  if (error instanceof experimental_PluginRpcRefusal) throw error;
  if (error instanceof ZodError) {
    throw new experimental_PluginRpcRefusal({
      code: "invalid",
      message: formatZodError(error),
    });
  }
  throw new experimental_PluginRpcRefusal({
    code: "invalid",
    message: error instanceof Error ? error.message : String(error),
  });
}

function toLibraryDto(store: ConfigStore, lib: LibraryConfig): LibraryDto {
  return {
    id: lib.id,
    path: lib.path,
    hostId: lib.hostId ?? null,
    description: lib.description ?? null,
    defaultScopes: lib.defaultScopes ? [...lib.defaultScopes] : null,
    defaultAliases: lib.defaultAliases ?? null,
    defaultLexicons: lib.defaultLexicons ? [...lib.defaultLexicons] : [],
    defaultInstructionsNote: lib.defaultInstructionsNote ?? null,
    defaultExposeSkillRoot: Boolean(lib.defaultExposeSkillRoot),
    sourcesPath: lib.sourcesPath ?? null,
    existsOnDisk: dirExists(lib.path),
    bindingCount: store.listBindingsForLibrary(lib.id).length,
  };
}

function fieldMode<T>(value: T | null | undefined): FieldOverrideMode {
  if (value === undefined) return "inherit";
  if (value === null) return "clear";
  return "override";
}

function toBindingEntryDto(entry: LibraryBindingEntry): BindingEntryDto {
  return {
    library: entry.library,
    scopesMode: fieldMode(entry.scopes),
    scopes: entry.scopes ? [...entry.scopes] : null,
    aliasesMode: fieldMode(entry.aliases),
    aliases: entry.aliases ?? null,
    lexiconsMode: fieldMode(entry.lexicons),
    lexicons: entry.lexicons ? [...entry.lexicons] : null,
    instructionsNoteMode: fieldMode(entry.instructionsNote),
    instructionsNote: entry.instructionsNote ?? null,
    exposeSkillRootMode:
      entry.exposeSkillRoot === undefined
        ? "inherit"
        : entry.exposeSkillRoot
          ? "on"
          : "off",
    exposeSkillRoot: Boolean(entry.exposeSkillRoot),
  };
}

function toBindingConfigDto(binding: BindingConfig): BindingConfigDto {
  return {
    entries: binding.entries.map(toBindingEntryDto),
    disabled: Boolean(binding.disabled),
  };
}

function toWorkerStatsDto(stats: WorkerStats): WorkerStatsDto {
  return {
    profileKey: stats.profileKey,
    libraryId: stats.libraryId,
    pid: stats.pid,
    state: stats.state,
    startedAt: stats.startedAt,
    lastUsedAt: stats.lastUsedAt,
    requestCount: stats.requestCount,
    inFlight: stats.inFlight,
    queued: stats.queued,
    serverName: stats.serverInfo?.name ?? null,
    serverVersion: stats.serverInfo?.version ?? null,
    recentStderr: [...stats.recentStderr],
  };
}

function toOneShotDto(command: "index" | "doctor" | "check", result: OneShotResult): OneShotDto {
  return {
    command,
    exitCode: result.exitCode,
    status: result.status,
    timedOut: result.timedOut,
    stdout: result.stdout,
    stderr: result.stderr,
    stdoutTruncated: result.stdoutTruncated,
    stderrTruncated: result.stderrTruncated,
  };
}

function mapToolFailureToRefusal(code: string, message: string): experimental_PluginRpcRefusal {
  const safe = stripAbsolutePaths(message);
  if (code === "unknown_skill" || code === "unknown_resource" || code === "unknown_section") {
    return new experimental_PluginRpcRefusal({ code: "not_found", message: safe });
  }
  if (code === "resource_outside_skill") {
    return new experimental_PluginRpcRefusal({ code: "forbidden", message: safe });
  }
  return new experimental_PluginRpcRefusal({ code: "invalid", message: safe });
}

function mapWorkerErrorToRefusal(error: unknown): experimental_PluginRpcRefusal {
  if (error instanceof experimental_PluginRpcRefusal) return error;
  if (error instanceof CircuitOpenError || error instanceof WorkerError) {
    return new experimental_PluginRpcRefusal({
      code: "invalid",
      message: stripAbsolutePaths(error.message),
    });
  }
  return new experimental_PluginRpcRefusal({
    code: "invalid",
    message: stripAbsolutePaths(error instanceof Error ? error.message : String(error)),
  });
}

export function createSkillCribRpcHandlers(
  deps: RpcDependencies,
): ExperimentalPluginRpcHandlersWithContext<SkillCribRpcContract> {
  const execCommand = deps.runCommand ?? runSkillCribCommand;

  async function resolveExplorerProfile(args: {
    libraryId: string;
    scopes?: string[] | null;
    threadId?: string | null;
    projectId?: string | null;
    signal?: AbortSignal;
  }): Promise<WorkerProfile> {
    const lib = deps.store.getLibrary(args.libraryId);
    if (!lib) {
      throw new experimental_PluginRpcRefusal({
        code: "not_found",
        message: `Unknown library "${args.libraryId}".`,
      });
    }

    let entry: ResolvedLibraryEntry | null = null;
    if (args.threadId || args.projectId) {
      let projectId = args.projectId ?? null;
      if (args.threadId && !projectId && !deps.store.getBinding({ kind: "thread", id: args.threadId })) {
        const lookup = await deps.getThreadProjectId(args.threadId, args.signal);
        if (!lookup.ok) {
          throw new experimental_PluginRpcRefusal({
            code: "invalid",
            message: "Could not verify thread project binding; retry shortly.",
          });
        }
        projectId = lookup.projectId;
      }
      const resolved = deps.store.resolveBinding({
        threadId: args.threadId ?? null,
        projectId,
      });
      if (resolved?.disabled) {
        throw new experimental_PluginRpcRefusal({
          code: "forbidden",
          message: "Skills are disabled for this target.",
        });
      }
      if (resolved && !resolved.disabled && resolved.entries.length > 0) {
        entry = resolved.entries.find((item) => item.library.id === args.libraryId) ?? null;
      }
    }

    const base = entry ?? mergeLibraryEntry(lib, { library: lib.id });
    let effectiveScopes = base.scopes;
    if (args.scopes !== undefined) {
      if (args.scopes === null || args.scopes.length === 0) {
        effectiveScopes = null;
      } else {
        try {
          effectiveScopes = scopesArraySchema.parse(args.scopes);
        } catch (error) {
          throwInvalidRefusal(error);
        }
      }
    }

    return {
      libraryId: lib.id,
      libraryPath: lib.path,
      scopes: effectiveScopes,
      aliases: base.aliases,
      lexicons: base.lexicons,
      exposeSkillRoot: false,
    };
  }

  return {
    async overview(_input, ctx) {
      const settings = deps.getSettings();
      const [primaryHostId, remoteHosts] = await Promise.all([
        deps.getPrimaryHostId(),
        deps.listRemoteHosts(ctx.experimental_signal),
      ]);
      const libraries = deps.store.listLibraries().map((lib) => toLibraryDto(deps.store, lib));
      const projectBindings = deps.store.listProjectBindings().map((item) => ({
        projectId: item.projectId,
        binding: toBindingConfigDto(item.binding),
      }));
      const threadBindings = deps.store.listThreadBindings().map((item) => ({
        threadId: item.threadId,
        binding: toBindingConfigDto(item.binding),
      }));
      const workers = deps.pool.listStats().map(toWorkerStatsDto);

      return {
        primaryHostId,
        defaultAccessMode: deps.store.getDefaultAccessMode(),
        settings: {
          command: settings.command,
          packageSpec: settings.packageSpec,
          requestTimeoutMs: settings.requestTimeoutMs,
          startupTimeoutMs: settings.startupTimeoutMs,
          workerIdleTtlMs: settings.workerIdleTtlMs,
          maxWorkers: settings.maxWorkers,
          stateHome: settings.stateHome,
          driftCheckEnabled: settings.driftCheckEnabled,
          driftCheckIntervalHours: settings.driftCheckIntervalHours,
          driftCheckNotify: settings.driftCheckNotify,
          driftCheckTimeoutMs: settings.driftCheckTimeoutMs,
          remoteMirrorEnabled: settings.remoteMirrorEnabled,
          remoteMirrorMaxMb: settings.remoteMirrorMaxMb,
          remoteMirrorTimeoutMs: settings.remoteMirrorTimeoutMs,
        },
        remoteHosts,
        libraries,
        projectBindings,
        threadBindings,
        workers,
        driftSnapshots: deps.drift.listSnapshots(),
      };
    },

    async default_access_set(input) {
      const { previous, mode } = await deps.store.setDefaultAccessMode(input.mode);
      if (previous !== mode) {
        deps.onMutate({ tags: [RPC_TAG_STATE] });
      }
      return { previous, mode };
    },

    async library_discover() {
      const discovery = discoverRegisteredLibraries(deps.getSettings());
      const existingByPath = new Map(
        deps.store.listLibraries().map((lib) => [lib.path, lib.id]),
      );

      return {
        stateRoot: discovery.stateRoot,
        configPath: discovery.configPath,
        exists: discovery.exists,
        error: discovery.error ?? null,
        discovered: discovery.libraries.map((item) => ({
          registryKey: item.registryKey,
          path: item.path,
          canonicalIdentity: item.canonicalIdentity,
          existsOnDisk: item.existsOnDisk,
          suggestedId: item.suggestedId,
          registeredAs: existingByPath.get(item.path) ?? null,
        })),
      };
    },

    async library_import_discovered(input) {
      const discovery = discoverRegisteredLibraries(deps.getSettings());
      if (discovery.error) {
        throw new experimental_PluginRpcRefusal({
          code: "invalid",
          message: `Failed to read skill-crib config.json: ${discovery.error}`,
        });
      }

      const pathFilter =
        input.paths && input.paths.length > 0 ? new Set(input.paths) : null;
      const existingByPath = new Map(
        deps.store.listLibraries().map((lib) => [lib.path, lib.id]),
      );

      const imported: LibraryDto[] = [];
      let skippedCount = 0;

      for (const item of discovery.libraries) {
        if (pathFilter && !pathFilter.has(item.path)) {
          continue;
        }
        if (existingByPath.has(item.path)) {
          skippedCount += 1;
          continue;
        }

        let candidateId = item.suggestedId;
        let suffix = 2;
        while (deps.store.getLibrary(candidateId) !== null) {
          candidateId = `${item.suggestedId.slice(0, 60)}-${suffix}`;
          suffix += 1;
        }

        let parsed: LibraryConfig;
        try {
          parsed = libraryConfigSchema.parse({
            id: candidateId,
            path: item.path,
          });
        } catch (error) {
          throwInvalidRefusal(error);
        }

        const { library } = await deps.store.upsertLibrary(parsed);
        existingByPath.set(library.path, library.id);
        imported.push(toLibraryDto(deps.store, library));
      }

      if (imported.length > 0) {
        deps.onMutate({ tags: [RPC_TAG_STATE] });
      }

      return { imported, skippedCount };
    },

    async library_upsert(input) {
      let id: string;
      try {
        id = libraryIdSchema.parse(input.id.trim());
      } catch (error) {
        throwInvalidRefusal(error);
      }

      const existing = deps.store.getLibrary(id);
      const resolvedPath =
        input.path !== undefined ? input.path.trim() : existing?.path;
      if (!resolvedPath) {
        throw new experimental_PluginRpcRefusal({
          code: "invalid",
          message: `Path is required when registering new library "${id}".`,
        });
      }

      const merged: Record<string, unknown> = {
        ...(existing ? { ...existing } : {}),
        id,
        path: resolvedPath,
      };

      if (input.hostId === null) {
        delete merged.hostId;
      } else if (input.hostId !== undefined) {
        const trimmed = input.hostId.trim();
        if (trimmed.length === 0) delete merged.hostId;
        else merged.hostId = trimmed;
      }

      if (input.description === null) {
        delete merged.description;
      } else if (input.description !== undefined) {
        const trimmed = input.description.trim();
        if (trimmed.length === 0) delete merged.description;
        else merged.description = trimmed;
      }

      if (input.defaultScopes === null) {
        delete merged.defaultScopes;
      } else if (input.defaultScopes !== undefined) {
        if (input.defaultScopes.length === 0) {
          delete merged.defaultScopes;
        } else {
          merged.defaultScopes = input.defaultScopes;
        }
      }

      if (input.defaultAliases === null) {
        delete merged.defaultAliases;
      } else if (input.defaultAliases !== undefined) {
        const trimmed = input.defaultAliases.trim();
        if (trimmed.length === 0) delete merged.defaultAliases;
        else merged.defaultAliases = trimmed;
      }

      if (input.defaultLexicons === null) {
        delete merged.defaultLexicons;
      } else if (input.defaultLexicons !== undefined) {
        if (input.defaultLexicons.length === 0) {
          delete merged.defaultLexicons;
        } else {
          merged.defaultLexicons = input.defaultLexicons;
        }
      }

      if (input.defaultInstructionsNote === null) {
        delete merged.defaultInstructionsNote;
      } else if (input.defaultInstructionsNote !== undefined) {
        const trimmed = input.defaultInstructionsNote.trim();
        if (trimmed.length === 0) delete merged.defaultInstructionsNote;
        else merged.defaultInstructionsNote = trimmed;
      }

      if (input.defaultExposeSkillRoot === true) {
        merged.defaultExposeSkillRoot = true;
      } else if (input.defaultExposeSkillRoot === false) {
        delete merged.defaultExposeSkillRoot;
      }

      if (input.sourcesPath === null) {
        delete merged.sourcesPath;
      } else if (input.sourcesPath !== undefined) {
        const trimmed = input.sourcesPath.trim();
        if (trimmed.length === 0) delete merged.sourcesPath;
        else merged.sourcesPath = trimmed;
      }

      let record: LibraryConfig;
      try {
        record = libraryConfigSchema.parse(merged);
      } catch (error) {
        throwInvalidRefusal(error);
      }

      const { previous, library } = await deps.store.upsertLibrary(record);
      const invalidatedWorkers = previous ? await deps.pool.invalidateLibrary(library.id) : 0;
      if (
        previous?.sourcesPath &&
        (previous.sourcesPath !== library.sourcesPath || previous.path !== library.path)
      ) {
        await deps.drift.removeLibrarySnapshot(library.id);
      }

      deps.onMutate({
        tags: invalidatedWorkers > 0 ? [RPC_TAG_STATE, RPC_TAG_WORKERS] : [RPC_TAG_STATE],
        libraryId: library.id,
      });

      return {
        action: previous ? "updated" : "added",
        library: toLibraryDto(deps.store, library),
        invalidatedWorkers,
      };
    },

    async library_remove(input) {
      const existing = deps.store.getLibrary(input.id);
      if (!existing) {
        throw new experimental_PluginRpcRefusal({
          code: "not_found",
          message: `Unknown library "${input.id}".`,
        });
      }

      let outcome;
      try {
        outcome = await deps.store.removeLibrary(input.id, { force: input.force });
      } catch (error) {
        if (error instanceof LibraryInUseError) {
          throw new experimental_PluginRpcRefusal({
            code: "conflict",
            message: error.message,
          });
        }
        throw error;
      }

      const closedWorkers = await deps.pool.invalidateLibrary(input.id);
      await deps.drift.removeLibrarySnapshot(input.id);
      deps.onMutate({
        tags: [RPC_TAG_STATE, RPC_TAG_WORKERS],
        libraryId: input.id,
      });

      return {
        removed: outcome.removed,
        id: input.id,
        cleanedCount: outcome.cleanedTargets.length,
        closedWorkers,
      };
    },

    async binding_bind(input) {
      const target: BindingTarget = { kind: input.targetKind, id: input.targetId.trim() };
      if (!target.id) {
        throw new experimental_PluginRpcRefusal({
          code: "invalid",
          message: "targetId cannot be empty.",
        });
      }

      if (input.disable) {
        const { binding, affectedLibraryIds } = await deps.store.disableBinding(target);
        let invalidatedWorkers = 0;
        for (const libId of affectedLibraryIds) {
          invalidatedWorkers += await deps.pool.invalidateLibrary(libId);
        }
        deps.onMutate({
          tags: invalidatedWorkers > 0 ? [RPC_TAG_STATE, RPC_TAG_WORKERS] : [RPC_TAG_STATE],
          ...(target.kind === "thread" ? { threadId: target.id } : { projectId: target.id }),
        });
        return {
          binding: toBindingConfigDto(binding),
          invalidatedWorkers,
          warnings: [],
        };
      }

      if (!input.library) {
        throw new experimental_PluginRpcRefusal({
          code: "invalid",
          message: "library is required unless disable is true.",
        });
      }

      let entry: LibraryBindingEntry;
      try {
        const raw: Record<string, unknown> = {
          library: libraryIdSchema.parse(input.library.trim()),
        };

        if (input.scopesMode === "clear") {
          raw.scopes = null;
        } else if (input.scopesMode === "override" || (input.scopesMode === undefined && input.scopes && input.scopes.length > 0)) {
          if (!input.scopes || input.scopes.length === 0) {
            throw new Error("Provide at least one scope or choose inherit/clear.");
          }
          raw.scopes = scopesArraySchema.parse(input.scopes);
        }

        if (input.aliasesMode === "clear") {
          raw.aliases = null;
        } else if (input.aliasesMode === "override" || (input.aliasesMode === undefined && typeof input.aliases === "string" && input.aliases.trim().length > 0)) {
          const val = input.aliases?.trim() ?? "";
          if (!val) throw new Error("Provide an absolute aliases path or choose inherit/clear.");
          raw.aliases = absolutePathSchema.parse(val);
        }

        if (input.lexiconsMode === "clear") {
          raw.lexicons = null;
        } else if (input.lexiconsMode === "override" || (input.lexiconsMode === undefined && input.lexicons && input.lexicons.length > 0)) {
          if (!input.lexicons || input.lexicons.length === 0) {
            throw new Error("Provide at least one lexicon or choose inherit/clear.");
          }
          raw.lexicons = lexiconsArraySchema.parse(input.lexicons);
        }

        if (input.instructionsNoteMode === "clear") {
          raw.instructionsNote = null;
        } else if (input.instructionsNoteMode === "override" || (input.instructionsNoteMode === undefined && typeof input.instructionsNote === "string" && input.instructionsNote.trim().length > 0)) {
          const val = input.instructionsNote ?? "";
          raw.instructionsNote = instructionsNoteSchema.parse(val);
        }

        if (input.exposeSkillRootMode === "on") {
          raw.exposeSkillRoot = true;
        } else if (input.exposeSkillRootMode === "off") {
          raw.exposeSkillRoot = false;
        } else if (
          input.exposeSkillRootMode === undefined &&
          typeof input.exposeSkillRoot === "boolean"
        ) {
          raw.exposeSkillRoot = input.exposeSkillRoot;
        }

        entry = libraryBindingEntrySchema.parse(raw);
      } catch (error) {
        throwInvalidRefusal(error);
      }

      let result;
      try {
        result = await deps.store.bindLibrary(target, entry, { append: input.append });
      } catch (error) {
        if (error instanceof LibraryNotFoundError) {
          throw new experimental_PluginRpcRefusal({
            code: "not_found",
            message: error.message,
          });
        }
        throw error;
      }

      let invalidatedWorkers = 0;
      for (const libId of result.affectedLibraryIds) {
        invalidatedWorkers += await deps.pool.invalidateLibrary(libId);
      }

      deps.onMutate({
        tags: invalidatedWorkers > 0 ? [RPC_TAG_STATE, RPC_TAG_WORKERS] : [RPC_TAG_STATE],
        ...(target.kind === "thread" ? { threadId: target.id } : { projectId: target.id }),
      });

      const boundLib = deps.store.getLibrary(entry.library);
      const aliasWarning = boundLib ? getAliasesOverrideWarning(boundLib, entry) : null;
      const warnings = aliasWarning ? [aliasWarning] : [];

      return {
        binding: toBindingConfigDto(result.binding),
        invalidatedWorkers,
        warnings,
      };
    },

    async binding_unbind(input) {
      const target: BindingTarget = { kind: input.targetKind, id: input.targetId.trim() };
      if (!target.id) {
        throw new experimental_PluginRpcRefusal({
          code: "invalid",
          message: "targetId cannot be empty.",
        });
      }

      const result = await deps.store.unbind(target, input.library ?? undefined);
      let invalidatedWorkers = 0;
      if (result.removed) {
        for (const libId of result.affectedLibraryIds) {
          invalidatedWorkers += await deps.pool.invalidateLibrary(libId);
        }
        deps.onMutate({
          tags: invalidatedWorkers > 0 ? [RPC_TAG_STATE, RPC_TAG_WORKERS] : [RPC_TAG_STATE],
          ...(target.kind === "thread" ? { threadId: target.id } : { projectId: target.id }),
        });
      }

      return {
        removed: result.removed,
        remaining: result.remaining ? toBindingConfigDto(result.remaining) : null,
        invalidatedWorkers,
      };
    },

    async binding_resolve(input, ctx) {
      const threadId = input.threadId ?? null;
      let projectId = input.projectId ?? null;
      const threadInfo = threadId
        ? await deps.getThreadInfo(threadId, ctx.experimental_signal)
        : null;

      if (!projectId && threadInfo?.projectId) {
        projectId = threadInfo.projectId;
      }

      const resolved = deps.store.resolveBinding({ threadId, projectId });
      const primaryHostId = await deps.getPrimaryHostId();
      const threadHostId = input.hostId ?? threadInfo?.hostId ?? null;

      const activeEntries = resolved && !resolved.disabled ? resolved.entries : [];
      const bound = activeEntries.length > 0;
      const tools = bound ? [...SKILL_CRIB_TOOL_NAMES] : [];
      const skills = bound ? ["skill-crib"] : [];
      const instructions = buildDynamicInstructions(resolved);

      const settings = deps.getSettings();
      const entries = activeEntries.map((entry) => {
        const libraryHostId = entry.library.hostId ?? primaryHostId;
        const skillRootMode = resolveSkillRootMode({
          requested: entry.exposeSkillRootRequested,
          threadHostId,
          libraryHostId,
          primaryHostId,
          remoteMirrorEnabled: settings.remoteMirrorEnabled,
        });
        return {
          libraryId: entry.library.id,
          path: entry.library.path,
          scopes: entry.scopes ? [...entry.scopes] : null,
          aliases: entry.aliases ?? null,
          lexicons: [...entry.lexicons],
          instructionsNote: entry.instructionsNote ?? null,
          exposeSkillRootRequested: entry.exposeSkillRootRequested,
          effectiveExposeSkillRoot: skillRootMode !== "off",
          skillRootMode,
          libraryHostId,
          threadHostId,
        };
      });

      const rawThreadBinding = threadId ? deps.store.getBinding({ kind: "thread", id: threadId }) : null;
      const rawProjectBinding = projectId ? deps.store.getBinding({ kind: "project", id: projectId }) : null;

      return {
        projectId,
        threadId,
        bound,
        source: resolved?.source ?? null,
        defaultAccessMode: deps.store.getDefaultAccessMode(),
        targetId: resolved?.targetId ?? null,
        disabled: resolved?.disabled ?? false,
        missingLibraryIds: resolved ? [...resolved.missingLibraryIds] : [],
        tools,
        skills,
        instructions,
        entries,
        threadBinding: rawThreadBinding ? toBindingConfigDto(rawThreadBinding) : null,
        projectBinding: rawProjectBinding ? toBindingConfigDto(rawProjectBinding) : null,
      };
    },

    async skills_catalog(input, ctx) {
      const profile = await resolveExplorerProfile({
        libraryId: input.libraryId,
        scopes: input.scopes,
        threadId: input.threadId,
        projectId: input.projectId,
        signal: ctx.experimental_signal,
      });

      const snapshot = await deps.catalog.getCatalog({
        libraryId: profile.libraryId,
        libraryPath: profile.libraryPath,
        scopes: profile.scopes,
        signal: ctx.experimental_signal,
        forceRefresh: Boolean(input.forceRefresh),
      });

      return {
        libraryId: snapshot.libraryId,
        skills: snapshot.skills,
        unavailableSkillIds: snapshot.unavailableSkillIds,
        scopePrefixes: snapshot.scopePrefixes,
        fetchedAt: snapshot.fetchedAt,
        degradedReason: snapshot.degradedReason,
        unsupportedVersion: snapshot.unsupportedVersion,
      };
    },

    async skills_search(input, ctx) {
      const profile = await resolveExplorerProfile({
        libraryId: input.libraryId,
        scopes: input.scopes,
        threadId: input.threadId,
        projectId: input.projectId,
        signal: ctx.experimental_signal,
      });

      try {
        const raw = await deps.pool.callTool(
          profile,
          "search_skills",
          {
            query: input.query,
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
          },
          ctx.experimental_signal,
        );
        const parsed = parseSearchSkillsResult(raw);
        if (!parsed.ok) {
          return {
            libraryId: input.libraryId,
            skills: [],
            unavailableSkillIds: [],
            error: stripAbsolutePaths(parsed.message),
          };
        }
        return {
          libraryId: input.libraryId,
          skills: parsed.data.skills.map((hit) => ({
            id: hit.id,
            name: hit.name,
            description: hit.description,
            skillBytes: hit.skill_bytes,
          })),
          unavailableSkillIds: parsed.data.unavailable_skill_ids,
          error: null,
        };
      } catch (error) {
        throw mapWorkerErrorToRefusal(error);
      }
    },

    async skills_read(input, ctx) {
      const profile = await resolveExplorerProfile({
        libraryId: input.libraryId,
        scopes: input.scopes,
        threadId: input.threadId,
        projectId: input.projectId,
        signal: ctx.experimental_signal,
      });

      const args: Record<string, unknown> = {
        skill_id: input.skillId,
      };
      if (input.section) {
        args.section = input.section;
      } else if (input.mode) {
        args.mode = input.mode;
      }

      let raw;
      try {
        raw = await deps.pool.callTool(profile, "read_skill", args, ctx.experimental_signal);
      } catch (error) {
        throw mapWorkerErrorToRefusal(error);
      }

      const parsed = parseReadSkillResult(raw);
      if (!parsed.ok) {
        throw mapToolFailureToRefusal(parsed.code, parsed.message);
      }

      if (input.threadId || input.projectId) {
        deps.mentions.recordRecentSkill(
          resolveMentionTarget({ threadId: input.threadId, projectId: input.projectId }),
          {
            libraryId: input.libraryId,
            skillId: input.skillId,
            title: extractSkillTitle(parsed.data.content, input.skillId),
            description: "",
          },
        );
      }

      return {
        libraryId: input.libraryId,
        id: parsed.data.id || input.skillId,
        content: parsed.data.content,
        skillBytes: parsed.data.skill_bytes,
        unavailablePaths: parsed.data.unavailable_paths,
        resources: parsed.data.resources
          ? parsed.data.resources.map((r) => ({
              relativePath: r.relative_path,
              sizeBytes: r.size_bytes,
            }))
          : null,
        hiddenTestFiles: parsed.data.hidden_test_files,
      };
    },

    async skills_read_resource(input, ctx) {
      const profile = await resolveExplorerProfile({
        libraryId: input.libraryId,
        scopes: input.scopes,
        threadId: input.threadId,
        projectId: input.projectId,
        signal: ctx.experimental_signal,
      });

      const args: Record<string, unknown> = {
        skill_id: input.skillId,
        relative_path: input.relativePath,
      };
      if (input.section) {
        args.section = input.section;
      } else if (input.mode) {
        args.mode = input.mode;
      }

      let raw;
      try {
        raw = await deps.pool.callTool(
          profile,
          "read_skill_resource",
          args,
          ctx.experimental_signal,
        );
      } catch (error) {
        throw mapWorkerErrorToRefusal(error);
      }

      const parsed = parseReadSkillResourceResult(raw);
      if (!parsed.ok) {
        throw mapToolFailureToRefusal(parsed.code, parsed.message);
      }

      return {
        libraryId: input.libraryId,
        skillId: input.skillId,
        relativePath: input.relativePath,
        content: parsed.data.content,
      };
    },

    async ops_index(input, ctx) {
      const lib = deps.store.getLibrary(input.libraryId);
      if (!lib) {
        throw new experimental_PluginRpcRefusal({
          code: "not_found",
          message: `Unknown library "${input.libraryId}".`,
        });
      }

      const args = ["index", `--library=${lib.path}`];
      if (input.allowUnavailable) args.push("--allow-unavailable");
      if (lib.defaultAliases) args.push(`--aliases=${lib.defaultAliases}`);
      for (const lex of lib.defaultLexicons ?? []) args.push(`--lexicon=${lex}`);

      const invocation = buildSkillCribInvocation(deps.getSettings(), args);
      let res: OneShotResult;
      try {
        res = await execCommand(invocation, {
          signal: ctx.experimental_signal,
          timeoutMs: RPC_ONE_SHOT_TIMEOUT_MS,
        });
      } catch (error) {
        throw new experimental_PluginRpcRefusal({
          code: "invalid",
          message: `Failed to execute skill-crib index: ${stripAbsolutePaths(error instanceof Error ? error.message : String(error))}`,
        });
      }
      if (res.exitCode === 0) {
        const closed = await deps.pool.invalidateLibrary(lib.id);
        deps.onMutate({
          tags: closed > 0 ? [RPC_TAG_WORKERS] : [],
          libraryId: lib.id,
        });
      }
      return toOneShotDto("index", res);
    },

    async ops_doctor(input, ctx) {
      const args = ["doctor"];
      let lib: LibraryConfig | null = null;
      if (input.libraryId) {
        lib = deps.store.getLibrary(input.libraryId);
        if (!lib) {
          throw new experimental_PluginRpcRefusal({
            code: "not_found",
            message: `Unknown library "${input.libraryId}".`,
          });
        }
        args.push(`--library=${lib.path}`);
      }
      if (input.prune) args.push("--prune");
      if (lib?.defaultAliases) args.push(`--aliases=${lib.defaultAliases}`);
      for (const lex of lib?.defaultLexicons ?? []) args.push(`--lexicon=${lex}`);

      const invocation = buildSkillCribInvocation(deps.getSettings(), args);
      let res: OneShotResult;
      try {
        res = await execCommand(invocation, {
          signal: ctx.experimental_signal,
          timeoutMs: RPC_ONE_SHOT_TIMEOUT_MS,
        });
      } catch (error) {
        throw new experimental_PluginRpcRefusal({
          code: "invalid",
          message: `Failed to execute skill-crib doctor: ${stripAbsolutePaths(error instanceof Error ? error.message : String(error))}`,
        });
      }
      return toOneShotDto("doctor", res);
    },

    async ops_doctor_smart(input, ctx) {
      if (input.libraryId && !deps.store.getLibrary(input.libraryId)) {
        throw new experimental_PluginRpcRefusal({
          code: "not_found",
          message: `Unknown library "${input.libraryId}".`,
        });
      }
      try {
        return await runSmartDoctor(
          {
            store: deps.store,
            getSettings: deps.getSettings,
            runCommand: execCommand,
          },
          {
            libraryId: input.libraryId ?? null,
            prune: Boolean(input.prune),
            signal: ctx.experimental_signal,
            timeoutMs: RPC_ONE_SHOT_TIMEOUT_MS,
          },
        );
      } catch (error) {
        throw new experimental_PluginRpcRefusal({
          code: "invalid",
          message: `Failed to execute skill-crib doctor: ${stripAbsolutePaths(error instanceof Error ? error.message : String(error))}`,
        });
      }
    },

    async ops_check(input, ctx) {
      const lib = deps.store.getLibrary(input.libraryId);
      if (!lib) {
        throw new experimental_PluginRpcRefusal({
          code: "not_found",
          message: `Unknown library "${input.libraryId}".`,
        });
      }

      let sourcesOverride: string | null = null;
      if (input.sourcesPath) {
        try {
          sourcesOverride = absolutePathSchema.parse(input.sourcesPath.trim());
        } catch (error) {
          throwInvalidRefusal(error);
        }
      }
      if (!sourcesOverride && !lib.sourcesPath) {
        throw new experimental_PluginRpcRefusal({
          code: "invalid",
          message: `No sources.json configured for library "${lib.id}". Set sourcesPath on the library first.`,
        });
      }

      const rpcTimeoutMs = Math.min(deps.getSettings().driftCheckTimeoutMs, 120_000);
      try {
        const outcome = await deps.drift.checkLibrary(lib.id, {
          sourcesPathOverride: sourcesOverride,
          notify: false,
          signal: ctx.experimental_signal,
          timeoutMs: rpcTimeoutMs,
        });
        return {
          ...toOneShotDto("check", outcome.raw),
          snapshot: outcome.snapshot,
        };
      } catch (error) {
        throw new experimental_PluginRpcRefusal({
          code: "invalid",
          message: `Failed to execute skill-crib check: ${stripAbsolutePaths(error instanceof Error ? error.message : String(error))}`,
        });
      }
    },

    async drift_check_now(input, ctx) {
      const libId = input.libraryId ?? null;
      const rpcTimeoutMs = Math.min(deps.getSettings().driftCheckTimeoutMs, 120_000);

      if (libId) {
        const lib = deps.store.getLibrary(libId);
        if (!lib) {
          throw new experimental_PluginRpcRefusal({
            code: "not_found",
            message: `Unknown library "${libId}".`,
          });
        }
        if (!lib.sourcesPath) {
          throw new experimental_PluginRpcRefusal({
            code: "invalid",
            message: `No sources.json configured for library "${lib.id}".`,
          });
        }
        try {
          const outcome = await deps.drift.checkLibrary(lib.id, {
            notify: false,
            signal: ctx.experimental_signal,
            timeoutMs: rpcTimeoutMs,
          });
          return { checked: [outcome.snapshot], skipped: [], failed: [] };
        } catch (error) {
          throw new experimental_PluginRpcRefusal({
            code: "invalid",
            message: `Failed to check drift for "${lib.id}": ${stripAbsolutePaths(error instanceof Error ? error.message : String(error))}`,
          });
        }
      }

      return deps.drift.checkAll({
        respectInterval: false,
        notify: false,
        signal: ctx.experimental_signal,
        timeoutMs: rpcTimeoutMs,
      });
    },

    async workers_ping(_input, ctx) {
      const results = await deps.pool.pingAll(ctx.experimental_signal);
      return {
        results: results.map((item) => ({
          profileKey: item.profileKey,
          libraryId: item.libraryId,
          ok: item.ok,
          latencyMs: item.latencyMs ?? null,
          error: item.error ? stripAbsolutePaths(item.error) : null,
        })),
      };
    },

    async workers_restart(input) {
      const libId = input.libraryId ?? null;
      const closedWorkers = libId
        ? await deps.pool.invalidateLibrary(libId)
        : await deps.pool.invalidateAll();
      deps.onMutate({ tags: [RPC_TAG_WORKERS], ...(libId ? { libraryId: libId } : {}) });
      return {
        scope: libId ?? "all",
        closedWorkers,
      };
    },

    async mirror_status(input, ctx) {
      const hostId = input.hostId.trim();
      if (!hostId) {
        throw new experimental_PluginRpcRefusal({
          code: "invalid",
          message: "hostId cannot be blank.",
        });
      }
      const primaryHostId = await deps.getPrimaryHostId();
      if (primaryHostId && hostId === primaryHostId) {
        throw new experimental_PluginRpcRefusal({
          code: "invalid",
          message: "Mirroring applies only to remote hosts, not the primary BB server host.",
        });
      }
      try {
        return await deps.mirror.getHostStatus(hostId, ctx.experimental_signal);
      } catch (error) {
        throw new experimental_PluginRpcRefusal({
          code: "invalid",
          message: `Failed to inspect remote mirrors on host ${hostId}: ${stripAbsolutePaths(error instanceof Error ? error.message : String(error))}`,
        });
      }
    },

    async mirror_clear(input, ctx) {
      const hostId = input.hostId.trim();
      if (!hostId) {
        throw new experimental_PluginRpcRefusal({
          code: "invalid",
          message: "hostId cannot be blank.",
        });
      }
      const primaryHostId = await deps.getPrimaryHostId();
      if (primaryHostId && hostId === primaryHostId) {
        throw new experimental_PluginRpcRefusal({
          code: "invalid",
          message: "Mirroring applies only to remote hosts, not the primary BB server host.",
        });
      }
      let libraryId: string | null = null;
      if (input.libraryId) {
        try {
          libraryId = libraryIdSchema.parse(input.libraryId.trim());
        } catch (error) {
          throwInvalidRefusal(error);
        }
      }
      try {
        return await deps.mirror.clearHostMirrors(hostId, {
          libraryId,
          signal: ctx.experimental_signal,
        });
      } catch (error) {
        throw new experimental_PluginRpcRefusal({
          code: "invalid",
          message: `Failed to clear remote mirrors on host ${hostId}: ${stripAbsolutePaths(error instanceof Error ? error.message : String(error))}`,
        });
      }
    },
  };
}
