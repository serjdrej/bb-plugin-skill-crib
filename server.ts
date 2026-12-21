import type {
  BbPluginApi,
  PluginAgentToolContext,
  PluginAgentToolResult,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { SkillCatalogCache } from "./src/catalog-cache.js";
import { createSkillCribCli } from "./src/cli.js";
import { DriftMonitor } from "./src/drift.js";
import { skillCribHostContract } from "./src/host-contract.js";
import { buildDynamicInstructions } from "./src/instructions.js";
import { createSkillMentionProvider, type ThreadProjectLookupResult } from "./src/mentions.js";
import { RemoteSkillMirror, rewriteRemoteReadSkillResult } from "./src/mirror.js";
import {
  CircuitOpenError,
  WorkerPool,
  type InvocationBuilder,
  type WorkerProfile,
} from "./src/pool.js";
import { RPC_TAG_DRIFT, RPC_TAG_STATE, RPC_TAG_WORKERS, skillCribRpc } from "./src/rpc-contract.js";
import { createSkillCribRpcHandlers, type StateMutationEvent } from "./src/rpc.js";
import type { runSkillCribCommand } from "./src/runner.js";
import {
  DEFAULT_RUNTIME_SETTINGS,
  SKILL_CRIB_TOOL_NAMES,
  TOOL_DESCRIPTIONS,
  buildAdvertisedToolParameters,
  isValidAbsolutePath,
  readSkillResourceZodSchema,
  readSkillZodSchema,
  searchSkillsZodSchema,
  stripAbsolutePaths,
  type PluginRuntimeSettings,
  type SkillCribToolName,
} from "./src/schema.js";
import {
  ConfigStore,
  resolveSkillRootMode,
  type ResolvedLibraryEntry,
  type SkillRootMode,
} from "./src/store.js";
import { WorkerError } from "./src/worker.js";

const MAX_THREAD_CACHE = 512;

const pushNotificationSendOutputSchema = z.object({
  ok: z.literal(true),
  channels: z.array(z.enum(["web", "desktop", "mobile"])),
});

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
  driftCheckEnabled: boolean;
  driftCheckIntervalHours: number;
  driftCheckNotify: boolean;
  driftCheckTimeoutMs: number;
  remoteMirrorEnabled: boolean;
  remoteMirrorMaxMb: number;
  remoteMirrorTimeoutMs: number;
}): PluginRuntimeSettings {
  return {
    command: raw.command.trim() || DEFAULT_RUNTIME_SETTINGS.command,
    packageSpec: raw.packageSpec.trim(),
    requestTimeoutMs: raw.requestTimeoutMs,
    startupTimeoutMs: raw.startupTimeoutMs,
    workerIdleTtlMs: raw.workerIdleTtlMs,
    maxWorkers: raw.maxWorkers,
    stateHome: raw.stateHome.trim(),
    driftCheckEnabled: Boolean(raw.driftCheckEnabled),
    driftCheckIntervalHours: raw.driftCheckIntervalHours,
    driftCheckNotify: Boolean(raw.driftCheckNotify),
    driftCheckTimeoutMs: raw.driftCheckTimeoutMs,
    remoteMirrorEnabled: Boolean(raw.remoteMirrorEnabled),
    remoteMirrorMaxMb: raw.remoteMirrorMaxMb,
    remoteMirrorTimeoutMs: raw.remoteMirrorTimeoutMs,
  };
}

function setBoundedCache(cache: Map<string, string>, key: string, value: string): void {
  if (!key || !value) return;
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > MAX_THREAD_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export function createSkillCribPlugin(options?: SkillCribPluginOptions) {
  return async function plugin(bb: BbPluginApi): Promise<void> {
    const settingsHandle = bb.settings.define({
      command: {
        type: "string",
        label: "Runner command",
        description: "Executable used to launch skill-crib (for example `uvx` or an absolute path to `skill-crib`).",
        default: DEFAULT_RUNTIME_SETTINGS.command,
        experimental_schema: z.string().refine((v) => v.trim().length > 0, "Command cannot be blank"),
      },
      packageSpec: {
        type: "string",
        label: "uvx package spec",
        description: "Package requirement passed to `uvx --from=<spec> skill-crib` when Runner command is `uvx`.",
        default: DEFAULT_RUNTIME_SETTINGS.packageSpec,
        experimental_schema: z
          .string()
          .max(256)
          .refine((v) => !v.trim().startsWith("-"), "packageSpec cannot start with '-'"),
      },
      requestTimeoutMs: {
        type: "number",
        label: "Per-call timeout (ms)",
        description: "Timeout in milliseconds for each `search_skills`, `read_skill`, or `read_skill_resource` call.",
        default: DEFAULT_RUNTIME_SETTINGS.requestTimeoutMs,
        experimental_schema: z.number().int().min(1_000).max(120_000),
      },
      startupTimeoutMs: {
        type: "number",
        label: "Worker startup timeout (ms)",
        description: "Timeout in milliseconds while spawning and initializing a pooled `skill-crib serve` worker.",
        default: DEFAULT_RUNTIME_SETTINGS.startupTimeoutMs,
        experimental_schema: z.number().int().min(2_000).max(120_000),
      },
      workerIdleTtlMs: {
        type: "number",
        label: "Idle worker TTL (ms)",
        description: "Milliseconds before an idle pooled worker is closed automatically. Set to 0 to disable idle eviction.",
        default: DEFAULT_RUNTIME_SETTINGS.workerIdleTtlMs,
        experimental_schema: z.number().int().min(0).max(86_400_000),
      },
      maxWorkers: {
        type: "number",
        label: "Max pooled workers",
        description: "Maximum number of concurrent pooled `skill-crib serve` worker processes kept alive.",
        default: DEFAULT_RUNTIME_SETTINGS.maxWorkers,
        experimental_schema: z.number().int().min(1).max(32),
      },
      stateHome: {
        type: "string",
        label: "SKILL_CRIB_HOME override",
        description: "Optional absolute directory path forwarded as `SKILL_CRIB_HOME` to `skill-crib` processes. Leave blank for the default location.",
        default: DEFAULT_RUNTIME_SETTINGS.stateHome,
        experimental_schema: z
          .string()
          .max(1024)
          .refine(
            (v) => v.trim().length === 0 || isValidAbsolutePath(v.trim()),
            "Expected an empty string or a valid absolute path",
          ),
      },
      driftCheckEnabled: {
        type: "boolean",
        label: "Scheduled drift checks",
        description: "Periodically run read-only `skill-crib check --json` for registered libraries that configure sources.json.",
        default: DEFAULT_RUNTIME_SETTINGS.driftCheckEnabled,
      },
      driftCheckIntervalHours: {
        type: "number",
        label: "Drift check interval (hours)",
        description: "Minimum hours between automatic drift checks for each library (checked hourly without overlap).",
        default: DEFAULT_RUNTIME_SETTINGS.driftCheckIntervalHours,
        experimental_schema: z.number().int().min(1).max(168),
      },
      driftCheckNotify: {
        type: "boolean",
        label: "Notify on new drift",
        description: "Send a BB push notification when a scheduled drift check discovers new upstream changes (deduplicated per revision).",
        default: DEFAULT_RUNTIME_SETTINGS.driftCheckNotify,
      },
      driftCheckTimeoutMs: {
        type: "number",
        label: "Drift check timeout (ms)",
        description: "Per-library timeout in milliseconds for `skill-crib check` (increase for libraries with many remote git sources).",
        default: DEFAULT_RUNTIME_SETTINGS.driftCheckTimeoutMs,
        experimental_schema: z.number().int().min(10_000).max(600_000),
      },
      remoteMirrorEnabled: {
        type: "boolean",
        label: "Mirror skill_root to remote hosts",
        description: "Lazily mirror opt-in `exposeSkillRoot` skill directories onto remote BB execution hosts via `bb.host` so local scripts run cross-machine.",
        default: DEFAULT_RUNTIME_SETTINGS.remoteMirrorEnabled,
      },
      remoteMirrorMaxMb: {
        type: "number",
        label: "Remote mirror max skill size (MiB)",
        description: "Maximum uncompressed size of a single skill directory allowed to mirror to a remote host (1–24 MiB).",
        default: DEFAULT_RUNTIME_SETTINGS.remoteMirrorMaxMb,
        experimental_schema: z.number().int().min(1).max(24),
      },
      remoteMirrorTimeoutMs: {
        type: "number",
        label: "Remote mirror timeout (ms)",
        description: "Timeout in milliseconds for `bb.host` mirror sync RPC calls to remote execution hosts.",
        default: DEFAULT_RUNTIME_SETTINGS.remoteMirrorTimeoutMs,
        experimental_schema: z.number().int().min(5_000).max(120_000),
      },
    });

    let currentSettings = toRuntimeSettings(await settingsHandle.get());

    const store = new ConfigStore(bb.storage.kv, bb.log);
    await store.hydrate();

    const catalogCache = new SkillCatalogCache({
      getSettings: () => currentSettings,
      runCommand: options?.runCommand,
    });

    const driftMonitor = new DriftMonitor({
      kv: bb.storage.kv,
      store,
      getSettings: () => currentSettings,
      log: bb.log,
      runCommand: options?.runCommand,
      notifyDrift: async ({ title, body }) => {
        const res = await bb.sdk.plugins.callRpc({
          pluginId: "push-notifications",
          method: "notifications.send",
          input: { title, body },
          outputSchema: pushNotificationSendOutputSchema,
        });
        return res.channels.length > 0;
      },
      onDriftUpdated: () => {
        bb.rpc.experimental_invalidate([RPC_TAG_DRIFT]);
      },
    });
    await driftMonitor.hydrate();

    const hostClient = bb.hosts.experimental_client({
      contract: skillCribHostContract,
    });

    const remoteMirror = new RemoteSkillMirror({
      hostClient,
      getSettings: () => currentSettings,
      log: bb.log,
    });

    const unsubscribeHostWorkerExit = hostClient.experimental_onWorkerExit(({ hostId }) => {
      remoteMirror.invalidateHost(hostId);
    });

    const pool = new WorkerPool({
      settings: currentSettings,
      log: bb.log,
      buildInvocation: options?.buildInvocation,
      onWorkersChanged: () => {
        bb.rpc.experimental_invalidate([RPC_TAG_WORKERS]);
      },
    });

    const threadHostCache = new Map<string, string>();
    const threadProjectCache = new Map<string, string>();
    let cachedPrimaryHostId: string | null = null;

    function rememberThreadHost(threadId: string, hostId: string): void {
      setBoundedCache(threadHostCache, threadId, hostId);
    }

    function rememberThreadProject(threadId: string, projectId: string): void {
      setBoundedCache(threadProjectCache, threadId, projectId);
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
      opts?: { signal?: AbortSignal; fresh?: boolean },
    ): Promise<{ projectId: string | null; hostId: string | null }> {
      try {
        const thread = await bb.sdk.threads.get({ threadId, signal: opts?.signal });
        const projectId = typeof thread.projectId === "string" ? thread.projectId : null;
        if (projectId) {
          rememberThreadProject(threadId, projectId);
        }
        const envId = thread.environmentId;
        if (!envId) {
          if (opts?.fresh) threadHostCache.delete(threadId);
          return { projectId, hostId: null };
        }
        const env = await bb.sdk.environments.get({
          environmentId: envId,
          signal: opts?.signal,
        });
        const hostId = typeof env.hostId === "string" && env.hostId.length > 0 ? env.hostId : null;
        if (hostId) {
          rememberThreadHost(threadId, hostId);
        } else if (opts?.fresh) {
          threadHostCache.delete(threadId);
        }
        return { projectId, hostId };
      } catch {
        return {
          projectId: threadProjectCache.get(threadId) ?? null,
          hostId: opts?.fresh ? null : (threadHostCache.get(threadId) ?? null),
        };
      }
    }

    async function getThreadHostId(
      threadId: string,
      opts?: { signal?: AbortSignal; fresh?: boolean },
    ): Promise<string | null> {
      if (!opts?.fresh) {
        const cached = threadHostCache.get(threadId);
        if (cached) return cached;
      }
      const info = await getThreadInfo(threadId, opts);
      return info.hostId;
    }

    async function getThreadProjectId(
      threadId: string,
      signal?: AbortSignal,
    ): Promise<ThreadProjectLookupResult> {
      try {
        const thread = await bb.sdk.threads.get({ threadId, signal });
        const projectId = typeof thread.projectId === "string" ? thread.projectId : null;
        if (projectId) {
          rememberThreadProject(threadId, projectId);
        }
        return { ok: true, projectId };
      } catch {
        const cached = threadProjectCache.get(threadId);
        if (cached !== undefined) {
          return { ok: true, projectId: cached };
        }
        return { ok: false };
      }
    }

    async function listRemoteHosts(
      signal?: AbortSignal,
    ): Promise<Array<{ id: string; name: string; status: string }>> {
      try {
        const [hosts, primaryHostId] = await Promise.all([
          bb.sdk.hosts.list({ signal }),
          getPrimaryHostId(),
        ]);
        return hosts
          .filter((h) => h.id !== primaryHostId)
          .map((h) => ({
            id: h.id,
            name: h.name,
            status: h.status,
          }));
      } catch {
        return [];
      }
    }

    const mentionController = createSkillMentionProvider({
      store,
      pool,
      catalog: catalogCache,
      log: bb.log,
      getThreadProjectId,
      rememberThreadProject,
    });

    function notifyStateMutation(event: StateMutationEvent): void {
      catalogCache.invalidate(event.libraryId);
      if (event.libraryId) {
        remoteMirror.invalidateLibrary(event.libraryId);
      } else {
        remoteMirror.invalidateAll();
      }
      mentionController.invalidate({
        libraryId: event.libraryId,
        threadId: event.threadId,
        projectId: event.projectId,
      });
      if (event.tags.length > 0) {
        bb.rpc.experimental_invalidate(event.tags);
      }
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
      let threadHostId: string | null = null;
      let libraryHostId: string | null = null;
      let skillRootMode: SkillRootMode = "off";

      if (entry.exposeSkillRootRequested) {
        const [resolvedThreadHostId, primaryHostId] = await Promise.all([
          getThreadHostId(ctx.threadId, { signal: ctx.signal }),
          getPrimaryHostId(),
        ]);
        threadHostId = resolvedThreadHostId;
        libraryHostId = entry.library.hostId ?? primaryHostId;
        skillRootMode = resolveSkillRootMode({
          requested: true,
          threadHostId,
          libraryHostId,
          primaryHostId,
          remoteMirrorEnabled: currentSettings.remoteMirrorEnabled,
        });
      }

      // Reuse the same warm `--expose-skill-root` worker on the server host for both local
      // and remote-mirrored sessions; `read_skill` strips & rewrites `skill_root` fail-closed
      // before returning to any non-local host.
      const exposeSkillRoot = skillRootMode === "local" || skillRootMode === "mirrored";

      const profile: WorkerProfile = {
        libraryId: entry.library.id,
        libraryPath: entry.library.path,
        scopes: entry.scopes,
        aliases: entry.aliases,
        lexicons: entry.lexicons,
        exposeSkillRoot,
      };

      try {
        const toolResult = await pool.callTool(profile, toolName, forwardedArgs, ctx.signal);
        if (toolName === "read_skill" && skillRootMode === "mirrored" && threadHostId) {
          const skillId =
            typeof forwardedArgs.skill_id === "string" ? forwardedArgs.skill_id : "";
          return await rewriteRemoteReadSkillResult({
            result: toolResult,
            mirror: remoteMirror,
            hostId: threadHostId,
            libraryId: entry.library.id,
            skillId,
            signal: ctx.signal,
            log: bb.log,
          });
        }
        return toolResult;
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
      if (context.host) {
        rememberThreadHost(context.thread.id, context.host.id);
      }
      rememberThreadProject(context.thread.id, context.project.id);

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

    // 4. Register `@skill` composer mention provider.
    bb.ui.registerMentionProvider(mentionController.registration);

    // 5. Register live typed RPC surface for the plugin UI.
    bb.rpc.register(
      skillCribRpc,
      createSkillCribRpcHandlers({
        store,
        pool,
        catalog: catalogCache,
        drift: driftMonitor,
        mirror: remoteMirror,
        mentions: mentionController,
        getSettings: () => currentSettings,
        getPrimaryHostId,
        listRemoteHosts,
        getThreadInfo: (threadId, signal) => getThreadInfo(threadId, { signal, fresh: true }),
        getThreadProjectId,
        onMutate: notifyStateMutation,
        runCommand: options?.runCommand,
      }),
      {
        experimental_description: "Manage skill-crib libraries, bindings, skill browsing, operations, drift monitoring, and pooled workers.",
      },
    );

    // 6. Declarative CLI (`bb skill-crib ...`).
    bb.cli.register(
      createSkillCribCli({
        store,
        pool,
        drift: driftMonitor,
        mirror: remoteMirror,
        getSettings: () => currentSettings,
        getPrimaryHostId,
        listRemoteHosts,
        getThreadInfo: (threadId, signal) => getThreadInfo(threadId, { signal, fresh: true }),
        onMutate: notifyStateMutation,
        runCommand: options?.runCommand,
      }),
    );

    // 6b. Durable hourly drift-monitor sweep (no-op unless driftCheckEnabled is true).
    bb.background.schedule("drift-check", "0 * * * *", async () => {
      await driftMonitor.checkAll({ respectInterval: true });
    });

    // 7. React to live settings edits without requiring plugin reload.
    settingsHandle.onChange((next) => {
      currentSettings = toRuntimeSettings(next);
      catalogCache.invalidate();
      remoteMirror.invalidateAll();
      void pool
        .updateSettings(currentSettings)
        .then(() => {
          notifyStateMutation({ tags: [RPC_TAG_STATE, RPC_TAG_WORKERS, RPC_TAG_DRIFT] });
        })
        .catch((error) => {
          bb.log.warn(
            `Failed to apply updated settings to worker pool: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
    });

    // 8. Clean up thread-scoped bindings & host caches on lifecycle changes.
    bb.events.on("thread.deleted", ({ thread }) => {
      threadHostCache.delete(thread.id);
      threadProjectCache.delete(thread.id);
      mentionController.invalidate({ threadId: thread.id });
      void store
        .cleanupDeletedThread(thread.id)
        .then((removed) => {
          if (removed) {
            bb.rpc.experimental_invalidate([RPC_TAG_STATE]);
          }
        })
        .catch((error) => {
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
    bb.events.on("experimental_host.deleted", ({ host }) => {
      remoteMirror.invalidateHost(host.id);
      if (cachedPrimaryHostId === host.id) {
        cachedPrimaryHostId = null;
      }
      for (const [threadId, hostId] of [...threadHostCache.entries()]) {
        if (hostId === host.id) {
          threadHostCache.delete(threadId);
        }
      }
    });

    // 9. Dispose all background work and pooled worker processes cleanly on unload/reload/shutdown.
    bb.onDispose(async () => {
      unsubscribeHostWorkerExit();
      threadHostCache.clear();
      threadProjectCache.clear();
      catalogCache.dispose();
      driftMonitor.dispose();
      remoteMirror.dispose();
      mentionController.invalidate();
      await pool.dispose();
      bb.log.info("disposed");
    });

    bb.log.info(
      `loaded (${store.listLibraries().length} libraries, ${store.listProjectBindings().length} project bindings, ${store.listThreadBindings().length} thread bindings)`,
    );
  };
}

export default createSkillCribPlugin();
