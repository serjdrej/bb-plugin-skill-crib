import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const RPC_TAG_STATE = "skill-crib:state";
export const RPC_TAG_WORKERS = "skill-crib:workers";
export const RPC_TAG_DRIFT = "skill-crib:drift";

export const fieldOverrideModeSchema = z.enum(["inherit", "override", "clear"]);
export type FieldOverrideMode = z.infer<typeof fieldOverrideModeSchema>;

export const exposeSkillRootModeSchema = z.enum(["inherit", "on", "off"]);
export type ExposeSkillRootMode = z.infer<typeof exposeSkillRootModeSchema>;

export const defaultAccessModeSchema = z.enum(["explicit", "all"]);
export type DefaultAccessMode = z.infer<typeof defaultAccessModeSchema>;

export const libraryDtoSchema = z.object({
  id: z.string(),
  path: z.string(),
  hostId: z.string().nullable(),
  description: z.string().nullable(),
  defaultScopes: z.array(z.string()).nullable(),
  defaultAliases: z.string().nullable(),
  defaultLexicons: z.array(z.string()),
  defaultInstructionsNote: z.string().nullable(),
  defaultExposeSkillRoot: z.boolean(),
  sourcesPath: z.string().nullable(),
  existsOnDisk: z.boolean(),
  bindingCount: z.number().int(),
});
export type LibraryDto = z.infer<typeof libraryDtoSchema>;

export const bindingEntryDtoSchema = z.object({
  library: z.string(),
  scopesMode: fieldOverrideModeSchema,
  scopes: z.array(z.string()).nullable(),
  aliasesMode: fieldOverrideModeSchema,
  aliases: z.string().nullable(),
  lexiconsMode: fieldOverrideModeSchema,
  lexicons: z.array(z.string()).nullable(),
  instructionsNoteMode: fieldOverrideModeSchema,
  instructionsNote: z.string().nullable(),
  exposeSkillRootMode: exposeSkillRootModeSchema,
  exposeSkillRoot: z.boolean(),
});
export type BindingEntryDto = z.infer<typeof bindingEntryDtoSchema>;

export const bindingConfigDtoSchema = z.object({
  entries: z.array(bindingEntryDtoSchema),
  disabled: z.boolean(),
});
export type BindingConfigDto = z.infer<typeof bindingConfigDtoSchema>;

export const workerStatsDtoSchema = z.object({
  profileKey: z.string(),
  libraryId: z.string(),
  pid: z.number().int().nullable(),
  state: z.enum(["starting", "ready", "closing", "closed"]),
  startedAt: z.number(),
  lastUsedAt: z.number(),
  requestCount: z.number().int(),
  inFlight: z.boolean(),
  queued: z.number().int(),
  serverName: z.string().nullable(),
  serverVersion: z.string().nullable(),
  recentStderr: z.array(z.string()),
});
export type WorkerStatsDto = z.infer<typeof workerStatsDtoSchema>;

export const skillRootModeSchema = z.enum(["local", "mirrored", "off"]);
export type SkillRootModeDto = z.infer<typeof skillRootModeSchema>;

export const resolvedEntryDtoSchema = z.object({
  libraryId: z.string(),
  path: z.string(),
  scopes: z.array(z.string()).nullable(),
  aliases: z.string().nullable(),
  lexicons: z.array(z.string()),
  instructionsNote: z.string().nullable(),
  exposeSkillRootRequested: z.boolean(),
  effectiveExposeSkillRoot: z.boolean(),
  skillRootMode: skillRootModeSchema,
  libraryHostId: z.string().nullable(),
  threadHostId: z.string().nullable(),
});
export type ResolvedEntryDto = z.infer<typeof resolvedEntryDtoSchema>;

export const remoteHostSummaryDtoSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: z.string(),
});
export type RemoteHostSummaryDto = z.infer<typeof remoteHostSummaryDtoSchema>;

export const mirrorEntryDtoSchema = z.object({
  skillKey: z.string(),
  libraryId: z.string(),
  skillId: z.string(),
  digest: z.string(),
  revision: z.string(),
  path: z.string(),
  fileCount: z.number().int(),
  totalBytes: z.number().int(),
  createdAt: z.number(),
  lastUsedAt: z.number(),
});
export type MirrorEntryDto = z.infer<typeof mirrorEntryDtoSchema>;

export const hostMirrorStatusDtoSchema = z.object({
  hostId: z.string(),
  platform: z.string(),
  rootDir: z.string(),
  totalRevisions: z.number().int(),
  totalBytes: z.number().int(),
  entries: z.array(mirrorEntryDtoSchema),
});
export type HostMirrorStatusDto = z.infer<typeof hostMirrorStatusDtoSchema>;

export const oneShotDtoSchema = z.object({
  command: z.enum(["index", "doctor", "check"]),
  exitCode: z.number().int(),
  status: z.string(),
  timedOut: z.boolean(),
  stdout: z.string(),
  stderr: z.string(),
  stdoutTruncated: z.boolean(),
  stderrTruncated: z.boolean(),
});
export type OneShotDto = z.infer<typeof oneShotDtoSchema>;

export const discoveredLibraryDtoSchema = z.object({
  registryKey: z.string(),
  path: z.string(),
  canonicalIdentity: z.string(),
  existsOnDisk: z.boolean(),
  suggestedId: z.string(),
  registeredAs: z.string().nullable(),
});
export type DiscoveredLibraryDto = z.infer<typeof discoveredLibraryDtoSchema>;

export const skillSearchHitDtoSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  skillBytes: z.number().int(),
});
export type SkillSearchHitDto = z.infer<typeof skillSearchHitDtoSchema>;

export const skillResourceEntryDtoSchema = z.object({
  relativePath: z.string(),
  sizeBytes: z.number().int(),
});
export type SkillResourceEntryDto = z.infer<typeof skillResourceEntryDtoSchema>;

export const driftSourceStatusSchema = z.enum([
  "up-to-date",
  "drift",
  "not-imported",
  "refused-policy",
  "remote-error",
  "local-state-error",
]);
export type DriftSourceStatusDto = z.infer<typeof driftSourceStatusSchema>;

export const driftSourceDtoSchema = z.object({
  id: z.string(),
  status: driftSourceStatusSchema,
  exitCode: z.number().int(),
  detail: z.string().nullable(),
  lockedRevision: z.string().nullable(),
  remoteRevision: z.string().nullable(),
});
export type DriftSourceDto = z.infer<typeof driftSourceDtoSchema>;

export const driftSnapshotDtoSchema = z.object({
  libraryId: z.string(),
  checkedAt: z.number(),
  durationMs: z.number().int(),
  exitCode: z.number().int(),
  status: z.enum(["up-to-date", "drift", "error"]),
  sources: z.array(driftSourceDtoSchema),
  errors: z.array(z.string()),
  parseError: z.string().nullable(),
  timedOut: z.boolean(),
  notifiedFingerprint: z.string().nullable(),
});
export type DriftSnapshotDto = z.infer<typeof driftSnapshotDtoSchema>;

export const libraryDoctorDtoSchema = z.object({
  libraryId: z.string(),
  exitCode: z.number().int(),
  status: z.string(),
  healthy: z.boolean(),
  findings: z.array(z.string()),
  inputErrors: z.array(z.string()),
  parseError: z.string().nullable(),
  unsupportedVersion: z.boolean(),
  stdout: z.string(),
  stderr: z.string(),
  timedOut: z.boolean(),
});
export type LibraryDoctorDto = z.infer<typeof libraryDoctorDtoSchema>;

export const smartDoctorDtoSchema = z.object({
  scope: z.string(),
  pruned: z.boolean(),
  healthy: z.boolean(),
  exitCode: z.number().int(),
  stateRootFindings: z.array(z.string()),
  stateRootInputErrors: z.array(z.string()),
  suppressedFalseStaleCount: z.number().int(),
  libraries: z.array(libraryDoctorDtoSchema),
  parseError: z.string().nullable(),
  unsupportedVersion: z.boolean(),
  rawStdout: z.string(),
  rawStderr: z.string(),
  timedOut: z.boolean(),
});
export type SmartDoctorDto = z.infer<typeof smartDoctorDtoSchema>;

export const skillCribRpc = defineRpcContract({
  overview: {
    experimental_description: "Read registered libraries, bindings, runtime settings, and pooled workers.",
    input: z.object({}),
    output: z.object({
      primaryHostId: z.string().nullable(),
      defaultAccessMode: defaultAccessModeSchema,
      settings: z.object({
        command: z.string(),
        packageSpec: z.string(),
        requestTimeoutMs: z.number().int(),
        startupTimeoutMs: z.number().int(),
        workerIdleTtlMs: z.number().int(),
        maxWorkers: z.number().int(),
        stateHome: z.string(),
        driftCheckEnabled: z.boolean(),
        driftCheckIntervalHours: z.number().int(),
        driftCheckNotify: z.boolean(),
        driftCheckTimeoutMs: z.number().int(),
        remoteMirrorEnabled: z.boolean(),
        remoteMirrorMaxMb: z.number().int(),
        remoteMirrorTimeoutMs: z.number().int(),
      }),
      remoteHosts: z.array(remoteHostSummaryDtoSchema),
      libraries: z.array(libraryDtoSchema),
      projectBindings: z.array(
        z.object({
          projectId: z.string(),
          binding: bindingConfigDtoSchema,
        }),
      ),
      threadBindings: z.array(
        z.object({
          threadId: z.string(),
          binding: bindingConfigDtoSchema,
        }),
      ),
      workers: z.array(workerStatsDtoSchema),
      driftSnapshots: z.array(driftSnapshotDtoSchema),
    }),
    tags: () => [RPC_TAG_STATE, RPC_TAG_WORKERS, RPC_TAG_DRIFT],
  },

  default_access_set: {
    experimental_description: "Set global default access mode for sessions without an explicit project or thread binding.",
    input: z.object({
      mode: defaultAccessModeSchema,
    }),
    output: z.object({
      previous: defaultAccessModeSchema,
      mode: defaultAccessModeSchema,
    }),
  },

  library_discover: {
    experimental_description: "Inspect skill-crib config.json read-only to discover local libraries.",
    input: z.object({}),
    output: z.object({
      stateRoot: z.string(),
      configPath: z.string(),
      exists: z.boolean(),
      error: z.string().nullable(),
      discovered: z.array(discoveredLibraryDtoSchema),
    }),
    tags: () => [RPC_TAG_STATE],
  },

  library_import_discovered: {
    experimental_description: "Register discovered libraries from skill-crib config.json.",
    input: z.object({
      paths: z.array(z.string().min(1)).nullable().optional(),
    }),
    output: z.object({
      imported: z.array(libraryDtoSchema),
      skippedCount: z.number().int(),
    }),
  },

  library_upsert: {
    experimental_description: "Register or update a skill library (preserves omitted fields on update).",
    input: z.object({
      id: z.string().min(1),
      path: z.string().min(1).optional(),
      description: z.string().nullable().optional(),
      hostId: z.string().nullable().optional(),
      defaultScopes: z.array(z.string()).nullable().optional(),
      defaultAliases: z.string().nullable().optional(),
      defaultLexicons: z.array(z.string()).nullable().optional(),
      defaultInstructionsNote: z.string().nullable().optional(),
      defaultExposeSkillRoot: z.boolean().optional(),
      sourcesPath: z.string().nullable().optional(),
    }),
    output: z.object({
      action: z.enum(["added", "updated"]),
      library: libraryDtoSchema,
      invalidatedWorkers: z.number().int(),
    }),
  },

  library_remove: {
    experimental_description: "Remove a registered skill library (refuses with conflict if bound unless force is true).",
    input: z.object({
      id: z.string().min(1),
      force: z.boolean().optional(),
    }),
    output: z.object({
      removed: z.boolean(),
      id: z.string(),
      cleanedCount: z.number().int(),
      closedWorkers: z.number().int(),
    }),
  },

  binding_bind: {
    experimental_description: "Bind a library (or disable skills) for a project or thread.",
    input: z.object({
      targetKind: z.enum(["project", "thread"]),
      targetId: z.string().min(1),
      disable: z.boolean().optional(),
      append: z.boolean().optional(),
      library: z.string().min(1).optional(),
      scopesMode: fieldOverrideModeSchema.optional(),
      scopes: z.array(z.string()).nullable().optional(),
      aliasesMode: fieldOverrideModeSchema.optional(),
      aliases: z.string().nullable().optional(),
      lexiconsMode: fieldOverrideModeSchema.optional(),
      lexicons: z.array(z.string()).nullable().optional(),
      instructionsNoteMode: fieldOverrideModeSchema.optional(),
      instructionsNote: z.string().nullable().optional(),
      exposeSkillRootMode: exposeSkillRootModeSchema.optional(),
      exposeSkillRoot: z.boolean().optional(),
    }),
    output: z.object({
      binding: bindingConfigDtoSchema,
      invalidatedWorkers: z.number().int(),
      warnings: z.array(z.string()),
    }),
  },

  binding_unbind: {
    experimental_description: "Remove a project or thread binding, or detach one library from a multi-library binding.",
    input: z.object({
      targetKind: z.enum(["project", "thread"]),
      targetId: z.string().min(1),
      library: z.string().min(1).nullable().optional(),
    }),
    output: z.object({
      removed: z.boolean(),
      remaining: bindingConfigDtoSchema.nullable(),
      invalidatedWorkers: z.number().int(),
    }),
  },

  binding_resolve: {
    experimental_description: "Preview effective binding, scopes, tools, expose_skill_root gate, and instructions.",
    input: z.object({
      projectId: z.string().nullable().optional(),
      threadId: z.string().nullable().optional(),
      hostId: z.string().nullable().optional(),
    }),
    output: z.object({
      projectId: z.string().nullable(),
      threadId: z.string().nullable(),
      bound: z.boolean(),
      source: z.enum(["project", "thread", "default"]).nullable(),
      defaultAccessMode: defaultAccessModeSchema,
      targetId: z.string().nullable(),
      disabled: z.boolean(),
      missingLibraryIds: z.array(z.string()),
      tools: z.array(z.string()),
      skills: z.array(z.string()),
      instructions: z.string().nullable(),
      entries: z.array(resolvedEntryDtoSchema),
      threadBinding: bindingConfigDtoSchema.nullable(),
      projectBinding: bindingConfigDtoSchema.nullable(),
    }),
    tags: () => [RPC_TAG_STATE],
  },

  skills_catalog: {
    experimental_description: "List available skills and scope prefixes via read-only `skill-crib list --json` (cached).",
    input: z.object({
      libraryId: z.string().min(1),
      scopes: z.array(z.string()).nullable().optional(),
      threadId: z.string().nullable().optional(),
      projectId: z.string().nullable().optional(),
      forceRefresh: z.boolean().optional(),
    }),
    output: z.object({
      libraryId: z.string(),
      skills: z.array(skillSearchHitDtoSchema),
      unavailableSkillIds: z.array(z.string()),
      scopePrefixes: z.array(z.string()),
      fetchedAt: z.number(),
      degradedReason: z.string().nullable(),
      unsupportedVersion: z.boolean(),
    }),
  },

  skills_search: {
    experimental_description: "Search skills in a registered library via the pooled skill-crib worker.",
    input: z.object({
      libraryId: z.string().min(1),
      query: z.string(),
      limit: z.number().int().min(1).max(100).optional(),
      scopes: z.array(z.string()).nullable().optional(),
      threadId: z.string().nullable().optional(),
      projectId: z.string().nullable().optional(),
    }),
    output: z.object({
      libraryId: z.string(),
      skills: z.array(skillSearchHitDtoSchema),
      unavailableSkillIds: z.array(z.string()),
      error: z.string().nullable(),
    }),
  },

  skills_read: {
    experimental_description: "Read a skill's body, outline, or section via the pooled skill-crib worker.",
    input: z.object({
      libraryId: z.string().min(1),
      skillId: z.string().min(1),
      mode: z.enum(["auto", "outline", "full"]).optional(),
      section: z.string().min(1).nullable().optional(),
      scopes: z.array(z.string()).nullable().optional(),
      threadId: z.string().nullable().optional(),
      projectId: z.string().nullable().optional(),
    }),
    output: z.object({
      libraryId: z.string(),
      id: z.string(),
      content: z.string(),
      skillBytes: z.number().int(),
      unavailablePaths: z.array(z.string()),
      resources: z.array(skillResourceEntryDtoSchema).nullable(),
      hiddenTestFiles: z.number().int().nullable(),
    }),
  },

  skills_read_resource: {
    experimental_description: "Read a companion file inside a skill directory via the pooled skill-crib worker.",
    input: z.object({
      libraryId: z.string().min(1),
      skillId: z.string().min(1),
      relativePath: z.string().min(1),
      mode: z.enum(["full", "outline"]).optional(),
      section: z.string().min(1).nullable().optional(),
      scopes: z.array(z.string()).nullable().optional(),
      threadId: z.string().nullable().optional(),
      projectId: z.string().nullable().optional(),
    }),
    output: z.object({
      libraryId: z.string(),
      skillId: z.string(),
      relativePath: z.string(),
      content: z.string(),
    }),
  },

  ops_index: {
    experimental_description: "Run one-shot `skill-crib index` for a library (capped at 60s).",
    input: z.object({
      libraryId: z.string().min(1),
      allowUnavailable: z.boolean().optional(),
    }),
    output: oneShotDtoSchema,
  },

  ops_doctor: {
    experimental_description: "Run one-shot `skill-crib doctor` (capped at 60s).",
    input: z.object({
      libraryId: z.string().min(1).nullable().optional(),
      prune: z.boolean().optional(),
    }),
    output: oneShotDtoSchema,
  },

  ops_doctor_smart: {
    experimental_description: "Run structured `skill-crib doctor --json` with smart per-library aggregation and false-stale filtering.",
    input: z.object({
      libraryId: z.string().min(1).nullable().optional(),
      prune: z.boolean().optional(),
    }),
    output: smartDoctorDtoSchema,
  },

  ops_check: {
    experimental_description: "Run one-shot `skill-crib check --json` against sources.json and update drift snapshot.",
    input: z.object({
      libraryId: z.string().min(1),
      sourcesPath: z.string().min(1).nullable().optional(),
    }),
    output: oneShotDtoSchema.extend({
      snapshot: driftSnapshotDtoSchema.nullable(),
    }),
  },

  drift_check_now: {
    experimental_description: "Run immediate `skill-crib check --json` for one library or all libraries with sourcesPath.",
    input: z.object({
      libraryId: z.string().min(1).nullable().optional(),
    }),
    output: z.object({
      checked: z.array(driftSnapshotDtoSchema),
      skipped: z.array(z.string()),
      failed: z.array(
        z.object({
          libraryId: z.string(),
          error: z.string(),
        }),
      ),
    }),
  },

  workers_ping: {
    experimental_description: "Send JSON-RPC ping to all active pooled workers.",
    input: z.object({}),
    output: z.object({
      results: z.array(
        z.object({
          profileKey: z.string(),
          libraryId: z.string(),
          ok: z.boolean(),
          latencyMs: z.number().nullable(),
          error: z.string().nullable(),
        }),
      ),
    }),
  },

  workers_restart: {
    experimental_description: "Gracefully stop and reset active pooled workers.",
    input: z.object({
      libraryId: z.string().min(1).nullable().optional(),
    }),
    output: z.object({
      scope: z.string(),
      closedWorkers: z.number().int(),
    }),
  },

  mirror_status: {
    experimental_description: "Inspect materialized skill mirrors on one connected remote host.",
    input: z.object({
      hostId: z.string().min(1),
    }),
    output: hostMirrorStatusDtoSchema,
  },

  mirror_clear: {
    experimental_description: "Clear materialized skill mirrors on one connected remote host.",
    input: z.object({
      hostId: z.string().min(1),
      libraryId: z.string().min(1).nullable().optional(),
    }),
    output: z.object({
      hostId: z.string(),
      removedRevisions: z.number().int(),
      skippedBusy: z.number().int(),
      freedBytes: z.number().int(),
    }),
  },
});

export type SkillCribRpcContract = typeof skillCribRpc;
