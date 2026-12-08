import type {
  BbPluginApi,
  PluginAgentToolContext,
  PluginAgentToolResult,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { createSkillCribCli } from "./src/cli.js";
import { buildDynamicInstructions } from "./src/instructions.js";
import {
  CircuitOpenError,
  WorkerPool,
  type InvocationBuilder,
  type WorkerProfile,
} from "./src/pool.js";
import type { runSkillCribCommand } from "./src/runner.js";
import {
  DEFAULT_RUNTIME_SETTINGS,
  SKILL_CRIB_TOOL_NAMES,
  TOOL_DESCRIPTIONS,
  buildAdvertisedToolParameters,
  readSkillResourceZodSchema,
  readSkillZodSchema,
  searchSkillsZodSchema,
  stripAbsolutePaths,
  type PluginRuntimeSettings,
  type SkillCribToolName,
} from "./src/schema.js";
import {
  ConfigStore,
  resolveEffectiveExposeSkillRoot,
  type ResolvedLibraryEntry,
} from "./src/store.js";
import { WorkerError } from "./src/worker.js";

const MAX_THREAD_HOST_CACHE = 512;

export interface SkillCribPluginOptions {
  buildInvocation?: InvocationBuilder;
  runCommand?: typeof runSkillCribCommand;
}

function makeToolError(code: string, message: string): PluginAgentToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ code, message }) }],
  };
}

function toRuntimeSettings(raw: {
  command: string;
  packageSpec: string;
  requestTimeoutMs: number;
  startupTimeoutMs: number;
  workerIdleTtlMs: number;
  maxWorkers: number;
  stateHome: string;
}): PluginRuntimeSettings {
  return {
    command: raw.command.trim() || DEFAULT_RUNTIME_SETTINGS.command,
    packageSpec: raw.packageSpec.trim(),
    requestTimeoutMs: raw.requestTimeoutMs,
    startupTimeoutMs: raw.startupTimeoutMs,
    workerIdleTtlMs: raw.workerIdleTtlMs,
    maxWorkers: raw.maxWorkers,
    stateHome: raw.stateHome.trim(),
  };
}

export function createSkillCribPlugin(options?: SkillCribPluginOptions) {
  return async function plugin(bb: BbPluginApi): Promise<void> {
    const settingsHandle = bb.settings.define({
      command: {
        type: "string",
        label: "skill-crib runner command",
        default: DEFAULT_RUNTIME_SETTINGS.command,
        experimental_schema: z.string().refine((v) => v.trim().length > 0, "Command cannot be blank"),
      },
      packageSpec: {
        type: "string",
        label: "uvx package spec (used when command is uvx)",
        default: DEFAULT_RUNTIME_SETTINGS.packageSpec,
        experimental_schema: z
          .string()
          .max(256)
          .refine((v) => !v.trim().startsWith("-"), "packageSpec cannot start with '-'"),
      },
      requestTimeoutMs: {
        type: "number",
        label: "Per-call timeout (ms)",
        default: DEFAULT_RUNTIME_SETTINGS.requestTimeoutMs,
        experimental_schema: z.number().int().min(1_000).max(120_000),
      },
      startupTimeoutMs: {
        type: "number",
        label: "Worker startup timeout (ms)",
        default: DEFAULT_RUNTIME_SETTINGS.startupTimeoutMs,
        experimental_schema: z.number().int().min(2_000).max(120_000),
      },
      workerIdleTtlMs: {
        type: "number",
        label: "Idle worker TTL (ms, 0 = disabled)",
        default: DEFAULT_RUNTIME_SETTINGS.workerIdleTtlMs,
        experimental_schema: z.number().int().min(0).max(86_400_000),
      },
      maxWorkers: {
        type: "number",
        label: "Max pooled skill-crib workers",
        default: DEFAULT_RUNTIME_SETTINGS.maxWorkers,
        experimental_schema: z.number().int().min(1).max(32),
      },
      stateHome: {
        type: "string",
        label: "Optional SKILL_CRIB_HOME override",
        default: DEFAULT_RUNTIME_SETTINGS.stateHome,
        experimental_schema: z.string().max(1024),
      },
    });

    let currentSettings = toRuntimeSettings(await settingsHandle.get());

    const store = new ConfigStore(bb.storage.kv, bb.log);
    await store.hydrate();

    const pool = new WorkerPool({
      settings: currentSettings,
      log: bb.log,
      buildInvocation: options?.buildInvocation,
    });

    const threadHostCache = new Map<string, string>();
    let cachedPrimaryHostId: string | null = null;

    function rememberThreadHost(threadId: string, hostId: string): void {
      if (!threadId || !hostId) return;
      threadHostCache.delete(threadId);
      threadHostCache.set(threadId, hostId);
      while (threadHostCache.size > MAX_THREAD_HOST_CACHE) {
        const oldest = threadHostCache.keys().next().value;
        if (oldest === undefined) break;
        threadHostCache.delete(oldest);
      }
    }

    async function getPrimaryHostId(): Promise<string | null> {
      if (cachedPrimaryHostId !== null) return cachedPrimaryHostId;
      try {
        const config = await bb.sdk.system.config();
        if (typeof config.primaryHostId === "string" && config.primaryHostId.length > 0) {
          cachedPrimaryHostId = config.primaryHostId;
          return cachedPrimaryHostId;
        }
        return null;
      } catch {
        // Fail closed if server config is temporarily unreachable or unstubbed in unit tests.
        return null;
      }
    }

    async function getThreadInfo(
      threadId: string,
      options?: { signal?: AbortSignal; fresh?: boolean },
    ): Promise<{ projectId: string | null; hostId: string | null }> {
      try {
        const thread = await bb.sdk.threads.get({ threadId, signal: options?.signal });
        const projectId = typeof thread.projectId === "string" ? thread.projectId : null;
        const envId = thread.environmentId;
        if (!envId) {
          if (options?.fresh) threadHostCache.delete(threadId);
          return { projectId, hostId: null };
        }
        const env = await bb.sdk.environments.get({
          environmentId: envId,
          signal: options?.signal,
        });
        const hostId = typeof env.hostId === "string" && env.hostId.length > 0 ? env.hostId : null;
        if (hostId) {
          rememberThreadHost(threadId, hostId);
        } else if (options?.fresh) {
          threadHostCache.delete(threadId);
        }
        return { projectId, hostId };
      } catch {
        return { projectId: null, hostId: null };
      }
    }

    async function getThreadHostId(
      threadId: string,
      options?: { signal?: AbortSignal; fresh?: boolean },
    ): Promise<string | null> {
      if (!options?.fresh) {
        const cached = threadHostCache.get(threadId);
        if (cached) return cached;
      }
      const info = await getThreadInfo(threadId, options);
      return info.hostId;
    }

    function selectEntryForCall(
      entries: readonly ResolvedLibraryEntry[],
      requestedLibrary: string | undefined,
    ): { ok: true; entry: ResolvedLibraryEntry } | { ok: false; error: PluginAgentToolResult } {
      if (entries.length === 1) {
        const only = entries[0]!;
        if (requestedLibrary !== undefined && requestedLibrary !== only.library.id) {
          return {
            ok: false,
            error: makeToolError(
              "invalid_parameters",
              `Library "${requestedLibrary}" is not bound to this session; the active library is "${only.library.id}".`,
            ),
          };
        }
        return { ok: true, entry: only };
      }

      const validIds = entries.map((e) => e.library.id);
      if (!requestedLibrary) {
        return {
          ok: false,
          error: makeToolError(
            "invalid_parameters",
            `Multiple libraries are bound to this session; specify library as one of: ${validIds.join(", ")}.`,
          ),
        };
      }
      const match = entries.find((e) => e.library.id === requestedLibrary);
      if (!match) {
        return {
          ok: false,
          error: makeToolError(
            "invalid_parameters",
            `Library "${requestedLibrary}" is not bound to this session; choose one of: ${validIds.join(", ")}.`,
          ),
        };
      }
      return { ok: true, entry: match };
    }

    async function executeSkillCribTool(
      toolName: SkillCribToolName,
      rawParams: Record<string, unknown>,
      ctx: PluginAgentToolContext,
    ): Promise<PluginAgentToolResult> {
      const resolved = store.resolveBinding({
        threadId: ctx.threadId,
        projectId: ctx.projectId,
      });
      if (!resolved || resolved.disabled || resolved.entries.length === 0) {
        return makeToolError(
          "library_unavailable",
          "No skill library is bound to this project or thread",
        );
      }

      const { library: requestedLibrary, ...forwardedArgs } = rawParams;
      const selection = selectEntryForCall(
        resolved.entries,
        typeof requestedLibrary === "string" ? requestedLibrary : undefined,
      );
      if (!selection.ok) {
        return selection.error;
      }

      const entry = selection.entry;
      let exposeSkillRoot = false;
      if (entry.exposeSkillRootRequested) {
        const [threadHostId, libraryHostId] = await Promise.all([
          getThreadHostId(ctx.threadId, { signal: ctx.signal }),
          entry.library.hostId ? Promise.resolve(entry.library.hostId) : getPrimaryHostId(),
        ]);
        exposeSkillRoot = resolveEffectiveExposeSkillRoot({
          requested: true,
          threadHostId,
          libraryHostId,
        });
      }

      const profile: WorkerProfile = {
        libraryId: entry.library.id,
        libraryPath: entry.library.path,
        scopes: entry.scopes,
        aliases: entry.aliases,
        lexicons: entry.lexicons,
        exposeSkillRoot,
      };

      try {
        return await pool.callTool(profile, toolName, forwardedArgs, ctx.signal);
      } catch (error) {
        if (error instanceof CircuitOpenError) {
          bb.log.error(`[tool:${toolName}] ${error.message}`);
          return makeToolError("library_unavailable", stripAbsolutePaths(error.message));
        }
        if (error instanceof WorkerError) {
          if (error.kind === "aborted") {
            return makeToolError("library_unavailable", "Tool call was cancelled");
          }
          bb.log.error(`[tool:${toolName}] worker ${error.kind}: ${error.message}`);
          const code =
            error.kind === "protocol" ? "internal_error" : "library_unavailable";
          return makeToolError(code, stripAbsolutePaths(error.message));
        }
        const message = error instanceof Error ? error.message : String(error);
        bb.log.error(`[tool:${toolName}] unexpected failure: ${message}`);
        return makeToolError("internal_error", "Unexpected failure calling skill-crib");
      }
    }

    // 1. Register the 3 native agent tools matching skill-crib's closed MCP surface.
    bb.agents.registerTool({
      name: "search_skills",
      description: TOOL_DESCRIPTIONS.search_skills,
      presentation: {
        label: {
          pending: "Searching skills",
          completed: "Searched skills",
        },
      },
      parameters: searchSkillsZodSchema,
      execute: (params, ctx) => executeSkillCribTool("search_skills", params, ctx),
    });

    bb.agents.registerTool({
      name: "read_skill",
      description: TOOL_DESCRIPTIONS.read_skill,
      presentation: {
        label: {
          pending: "Reading skill",
          completed: "Read skill",
        },
      },
      parameters: readSkillZodSchema,
      execute: (params, ctx) => executeSkillCribTool("read_skill", params, ctx),
    });

    bb.agents.registerTool({
      name: "read_skill_resource",
      description: TOOL_DESCRIPTIONS.read_skill_resource,
      presentation: {
        label: {
          pending: "Reading skill resource",
          completed: "Read skill resource",
        },
      },
      parameters: readSkillResourceZodSchema,
      execute: (params, ctx) => executeSkillCribTool("read_skill_resource", params, ctx),
    });

    // 2. Synchronous per-session tool/skill selection & parameter schema narrowing.
    bb.agents.configure((context) => {
      rememberThreadHost(context.thread.id, context.host.id);

      const resolved = store.resolveBinding({
        threadId: context.thread.id,
        projectId: context.project.id,
      });

      if (!resolved || resolved.disabled || resolved.entries.length === 0) {
        return { tools: [], skills: [] };
      }

      const boundLibraryIds = resolved.entries.map((entry) => entry.library.id);
      return {
        tools: SKILL_CRIB_TOOL_NAMES.map((name) => ({
          name,
          parameters: buildAdvertisedToolParameters(name, boundLibraryIds),
        })),
        skills: ["skill-crib"],
      };
    });

    // 3. Synchronous dynamic instructions (returns null when unbound — zero overhead).
    bb.agents.contributeInstructions(({ threadId, projectId }) => {
      const resolved = store.resolveBinding({ threadId, projectId });
      return buildDynamicInstructions(resolved);
    });

    // 4. Declarative CLI (`bb skill-crib ...`).
    bb.cli.register(
      createSkillCribCli({
        store,
        pool,
        getSettings: () => currentSettings,
        getPrimaryHostId,
        getThreadInfo: (threadId, signal) => getThreadInfo(threadId, { signal, fresh: true }),
        runCommand: options?.runCommand,
      }),
    );

    // 5. React to live settings edits without requiring plugin reload.
    settingsHandle.onChange((next) => {
      currentSettings = toRuntimeSettings(next);
      void pool.updateSettings(currentSettings).catch((error) => {
        bb.log.warn(
          `Failed to apply updated settings to worker pool: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    });

    // 6. Clean up thread-scoped bindings & host cache on thread/environment lifecycle changes.
    bb.events.on("thread.deleted", ({ thread }) => {
      threadHostCache.delete(thread.id);
      void store.cleanupDeletedThread(thread.id).catch((error) => {
        bb.log.warn(
          `Failed to clean up binding for deleted thread ${thread.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    });
    bb.events.on("thread.archived", ({ thread }) => {
      threadHostCache.delete(thread.id);
    });
    bb.events.on("thread.unarchived", ({ thread }) => {
      threadHostCache.delete(thread.id);
    });
    bb.events.on("experimental_environment.removed", () => {
      threadHostCache.clear();
    });

    // 7. Dispose all pooled worker processes cleanly on unload/reload/shutdown.
    bb.onDispose(async () => {
      threadHostCache.clear();
      await pool.dispose();
      bb.log.info("disposed");
    });

    bb.log.info(
      `loaded (${store.listLibraries().length} libraries, ${store.listProjectBindings().length} project bindings, ${store.listThreadBindings().length} thread bindings)`,
    );
  };
}

export default createSkillCribPlugin();
