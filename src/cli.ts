import { statSync } from "node:fs";
import {
  PluginCliError,
  cliCommand,
  defineCli,
  type PluginCliContext,
  type PluginCliRegistration,
  type PluginCliResult,
} from "@get-bb/plugin-sdk";
import { ZodError } from "zod";
import type { DriftMonitor, DriftSnapshot } from "./drift.js";
import { runSmartDoctor, type SmartDoctorReport } from "./health.js";
import { buildDynamicInstructions } from "./instructions.js";
import type { RemoteSkillMirror } from "./mirror.js";
import type { WorkerPool } from "./pool.js";
import { RPC_TAG_STATE, RPC_TAG_WORKERS } from "./rpc-contract.js";
import type { StateMutationEvent } from "./rpc.js";
import {
  buildSkillCribInvocation,
  discoverRegisteredLibraries,
  runSkillCribCommand,
  type OneShotResult,
} from "./runner.js";
import {
  SKILL_CRIB_TOOL_NAMES,
  absolutePathSchema,
  buildAdvertisedToolParameters,
  instructionsNoteSchema,
  lexiconsArraySchema,
  libraryBindingEntrySchema,
  libraryConfigSchema,
  libraryIdSchema,
  scopesArraySchema,
  type LibraryBindingEntry,
  type LibraryConfig,
  type PluginRuntimeSettings,
} from "./schema.js";
import {
  getAliasesOverrideWarning,
  resolveSkillRootMode,
  type BindingTarget,
  type ConfigStore,
} from "./store.js";

export interface CliDependencies {
  store: ConfigStore;
  pool: WorkerPool;
  drift: DriftMonitor;
  mirror: RemoteSkillMirror;
  getSettings: () => PluginRuntimeSettings;
  getPrimaryHostId: () => Promise<string | null>;
  listRemoteHosts: (
    signal?: AbortSignal,
  ) => Promise<Array<{ id: string; name: string; status: string }>>;
  getThreadInfo: (
    threadId: string,
    signal?: AbortSignal,
  ) => Promise<{ projectId: string | null; hostId: string | null }>;
  onMutate?: (event: StateMutationEvent) => void;
  runCommand?: typeof runSkillCribCommand;
}

function reply(json: boolean, payload: unknown, text: string, exitCode = 0): PluginCliResult {
  return {
    exitCode,
    stdout: json ? JSON.stringify(payload, null, 2) : text,
  };
}

function formatZodIssue(error: ZodError): string {
  const first = error.issues[0];
  if (!first) return error.message;
  const path = first.path.length > 0 ? `${first.path.join(".")}: ` : "";
  return `${path}${first.message}`;
}

function wrapValidationError(error: unknown): never {
  if (error instanceof PluginCliError) throw error;
  if (error instanceof ZodError) {
    throw new PluginCliError(formatZodIssue(error), { code: "invalid_value" });
  }
  if (error instanceof Error) {
    throw new PluginCliError(error.message, { code: "invalid_value" });
  }
  throw new PluginCliError(String(error), { code: "invalid_value" });
}

function requireTarget(
  options: { project?: string; thread?: string },
  ctx: PluginCliContext,
  commandName: string,
): BindingTarget {
  if (options.thread) return { kind: "thread", id: options.thread };
  if (options.project) return { kind: "project", id: options.project };

  const hints: string[] = [];
  if (ctx.projectId) hints.push(`--project ${ctx.projectId}`);
  if (ctx.threadId) hints.push(`--thread ${ctx.threadId}`);
  const hint =
    hints.length > 0
      ? `Pass ${hints.join(" or ")} to specify the target for \`bb skill-crib ${commandName}\`.`
      : `Pass --project <project-id> or --thread <thread-id>.`;

  throw new PluginCliError("Missing target: pass either --project <id> or --thread <id>.", {
    code: "missing_required",
    hint,
  });
}

function dirExists(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function formatLibraryRow(lib: LibraryConfig, bindingCount: number): string {
  const status = dirExists(lib.path) ? "ok" : "missing";
  const parts = [`${lib.id}  [${status}]  ${lib.path}`];
  if (lib.defaultScopes && lib.defaultScopes.length > 0) {
    parts.push(`scopes=${lib.defaultScopes.join(",")}`);
  }
  if (lib.sourcesPath) {
    parts.push(`sources=${lib.sourcesPath}`);
  }
  if (lib.defaultExposeSkillRoot) {
    parts.push("expose_skill_root=default");
  }
  if (lib.hostId) {
    parts.push(`host=${lib.hostId}`);
  }
  parts.push(`bindings=${bindingCount}`);
  return parts.join("  ");
}

function formatEntrySummary(entry: LibraryBindingEntry): string {
  const details: string[] = [entry.library];
  if (entry.scopes && entry.scopes.length > 0) {
    details.push(`scopes=[${entry.scopes.join(", ")}]`);
  } else if (entry.scopes === null) {
    details.push("scopes=<cleared>");
  }
  if (entry.aliases) details.push(`aliases=${entry.aliases}`);
  if (entry.lexicons && entry.lexicons.length > 0) {
    details.push(`lexicons=[${entry.lexicons.join(", ")}]`);
  }
  if (entry.exposeSkillRoot === true) details.push("expose_skill_root=on");
  else if (entry.exposeSkillRoot === false) details.push("expose_skill_root=off");
  if (entry.instructionsNote) details.push(`note=${JSON.stringify(entry.instructionsNote)}`);
  return details.join(" ");
}

function formatOneShotResult(
  commandLabel: string,
  result: OneShotResult,
  json: boolean,
): PluginCliResult {
  if (json) {
    return {
      exitCode: result.exitCode,
      stdout: JSON.stringify(
        {
          command: commandLabel,
          exitCode: result.exitCode,
          status: result.status,
          timedOut: result.timedOut,
          stdout: result.stdout,
          stderr: result.stderr,
          stdoutTruncated: result.stdoutTruncated,
          stderrTruncated: result.stderrTruncated,
        },
        null,
        2,
      ),
    };
  }
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.trimEnd(),
    stderr: result.stderr.trimEnd(),
  };
}

export function createSkillCribCli(deps: CliDependencies): PluginCliRegistration {
  const execCommand = deps.runCommand ?? runSkillCribCommand;

  return defineCli({
    name: "skill-crib",
    summary: "Manage skill-crib libraries, project/thread bindings, indexes, and pooled workers",
    description:
      "Library paths live on the BB server host where skill-crib workers run. " +
      "Tool and instruction changes take effect on the next agent session start or resume.",
    commands: {
      "library list": cliCommand({
        summary: "List registered skill libraries",
        options: {
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        run(input) {
          const libs = deps.store.listLibraries();
          const enriched = libs.map((lib) => ({
            ...lib,
            existsOnDisk: dirExists(lib.path),
            bindings: deps.store.listBindingsForLibrary(lib.id),
          }));
          const text =
            enriched.length === 0
              ? "No skill libraries registered. Run `bb skill-crib library discover` or `bb skill-crib library add <id> --path <dir>`."
              : enriched
                  .map((item) => formatLibraryRow(item, item.bindings.length))
                  .join("\n");
          return reply(input.options.json, { libraries: enriched }, text);
        },
      }),

      "library add": cliCommand({
        summary: "Register or update a local skill library on the BB server host (preserves unspecified fields on update)",
        positionals: [
          {
            name: "id",
            description: "Library slug matching ^[a-z0-9][a-z0-9_-]{0,63}$",
            required: true,
          },
        ],
        options: {
          path: {
            type: "string",
            description: "Absolute path to the skill library directory on the BB server host (required when creating a new library)",
          },
          description: {
            type: "string",
            description: "Short library summary (<=240 chars)",
          },
          "clear-description": {
            type: "boolean",
            description: "Clear stored description on update",
          },
          scope: {
            type: "string",
            repeatable: true,
            split: ",",
            aliases: ["scopes"],
            description: "Default NFC skill-id prefix scope (repeatable or comma-separated)",
          },
          "clear-scopes": {
            type: "boolean",
            description: "Clear stored defaultScopes on update",
          },
          aliases: {
            type: "string",
            description: "Default absolute path to an aliases.json file",
          },
          "clear-aliases": {
            type: "boolean",
            description: "Clear stored defaultAliases on update",
          },
          lexicon: {
            type: "string",
            repeatable: true,
            split: ",",
            aliases: ["lexicons"],
            description: "Default language pack tag or .json path (repeatable)",
          },
          "clear-lexicons": {
            type: "boolean",
            description: "Clear stored defaultLexicons on update",
          },
          "instructions-note": {
            type: "string",
            aliases: ["note"],
            description: "Default single-line operator note (1..300 chars)",
          },
          "clear-instructions-note": {
            type: "boolean",
            description: "Clear stored defaultInstructionsNote on update",
          },
          sources: {
            type: "string",
            description: "Absolute path to sources.json for `bb skill-crib check`",
          },
          "clear-sources": {
            type: "boolean",
            description: "Clear stored sourcesPath on update",
          },
          "expose-skill-root": {
            type: "boolean",
            description: "Enable --expose-skill-root by default for this library (still gated by same-host check)",
          },
          "no-expose-skill-root": {
            type: "boolean",
            description: "Disable default --expose-skill-root on update",
          },
          host: {
            type: "string",
            aliases: ["host-id"],
            description: "Explicit BB hostId where this library resides (defaults to server primaryHostId)",
          },
          "clear-host": {
            type: "boolean",
            description: "Clear explicit hostId so the library falls back to server primaryHostId",
          },
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        constraints: [
          { kind: "at-most-one", options: ["description", "clear-description"] },
          { kind: "at-most-one", options: ["scope", "clear-scopes"] },
          { kind: "at-most-one", options: ["aliases", "clear-aliases"] },
          { kind: "at-most-one", options: ["lexicon", "clear-lexicons"] },
          { kind: "at-most-one", options: ["instructions-note", "clear-instructions-note"] },
          { kind: "at-most-one", options: ["sources", "clear-sources"] },
          { kind: "at-most-one", options: ["expose-skill-root", "no-expose-skill-root"] },
          { kind: "at-most-one", options: ["host", "clear-host"] },
        ],
        async run(input) {
          const existing = deps.store.getLibrary(input.positionals.id);
          const resolvedPath =
            input.options.path !== undefined ? input.options.path : existing?.path;
          if (resolvedPath === undefined) {
            throw new PluginCliError(
              `Missing required option --path <dir> when registering new library ${JSON.stringify(input.positionals.id)}.`,
              { code: "missing_required" },
            );
          }

          const merged: Record<string, unknown> = {
            ...(existing ? { ...existing } : {}),
            id: input.positionals.id,
            path: resolvedPath,
          };

          if (input.options["clear-host"]) {
            delete merged.hostId;
          } else if (input.options.host !== undefined) {
            merged.hostId = input.options.host;
          }

          if (input.options["clear-description"]) {
            delete merged.description;
          } else if (input.options.description !== undefined) {
            merged.description = input.options.description;
          }

          if (input.options["clear-scopes"]) {
            delete merged.defaultScopes;
          } else if (input.options.scope.length > 0) {
            merged.defaultScopes = input.options.scope;
          }

          if (input.options["clear-aliases"]) {
            delete merged.defaultAliases;
          } else if (input.options.aliases !== undefined) {
            merged.defaultAliases = input.options.aliases;
          }

          if (input.options["clear-lexicons"]) {
            delete merged.defaultLexicons;
          } else if (input.options.lexicon.length > 0) {
            merged.defaultLexicons = input.options.lexicon;
          }

          if (input.options["clear-instructions-note"]) {
            delete merged.defaultInstructionsNote;
          } else if (input.options["instructions-note"] !== undefined) {
            merged.defaultInstructionsNote = input.options["instructions-note"];
          }

          if (input.options["clear-sources"]) {
            delete merged.sourcesPath;
          } else if (input.options.sources !== undefined) {
            merged.sourcesPath = input.options.sources;
          }

          if (input.options["no-expose-skill-root"]) {
            delete merged.defaultExposeSkillRoot;
          } else if (input.options["expose-skill-root"]) {
            merged.defaultExposeSkillRoot = true;
          }

          let record: LibraryConfig;
          try {
            record = libraryConfigSchema.parse(merged);
          } catch (error) {
            wrapValidationError(error);
          }

          const { previous, library } = await deps.store.upsertLibrary(record);
          const invalidatedWorkers = previous ? await deps.pool.invalidateLibrary(library.id) : 0;
          if (
            previous?.sourcesPath &&
            (previous.sourcesPath !== library.sourcesPath || previous.path !== library.path)
          ) {
            await deps.drift.removeLibrarySnapshot(library.id);
          }
          deps.onMutate?.({
            tags: invalidatedWorkers > 0 ? [RPC_TAG_STATE, RPC_TAG_WORKERS] : [RPC_TAG_STATE],
            libraryId: library.id,
          });
          const exists = dirExists(library.path);
          const action = previous ? "Updated" : "Added";
          const warning = exists ? "" : "\nWarning: directory does not currently exist on disk.";
          return reply(
            input.options.json,
            {
              action: previous ? "updated" : "added",
              library,
              existsOnDisk: exists,
              invalidatedWorkers,
            },
            `${action} library ${library.id} -> ${library.path}${warning}`,
          );
        },
      }),

      "library remove": cliCommand({
        summary: "Remove a registered skill library",
        positionals: [{ name: "id", description: "Registered library id", required: true }],
        options: {
          force: {
            type: "boolean",
            description: "Also remove references to this library from existing bindings",
          },
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        async run(input) {
          const id = input.positionals.id;
          let outcome;
          try {
            outcome = await deps.store.removeLibrary(id, { force: input.options.force });
          } catch (error) {
            throw new PluginCliError(
              error instanceof Error ? error.message : String(error),
              {
                code: "library_in_use",
                hint: `Pass --force to remove ${id} and clean up its bindings.`,
              },
            );
          }

          if (!outcome.removed) {
            throw new PluginCliError(`Unknown library ${JSON.stringify(id)}.`, {
              code: "library_not_found",
              hint: "Run `bb skill-crib library list` to see registered libraries.",
            });
          }

          const closedWorkers = await deps.pool.invalidateLibrary(id);
          await deps.drift.removeLibrarySnapshot(id);
          deps.onMutate?.({
            tags: [RPC_TAG_STATE, RPC_TAG_WORKERS],
            libraryId: id,
          });
          return reply(
            input.options.json,
            {
              removed: true,
              id,
              cleanedTargets: outcome.cleanedTargets,
              closedWorkers,
            },
            `Removed library ${id}` +
              (outcome.cleanedTargets.length > 0
                ? ` and cleaned ${outcome.cleanedTargets.length} binding(s)`
                : "") +
              ".",
          );
        },
      }),

      "library discover": cliCommand({
        summary: "Read-only discovery of libraries in skill-crib's config.json (optionally --import)",
        options: {
          import: {
            type: "boolean",
            description: "Register discovered libraries not already present in the plugin",
          },
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        async run(input) {
          const discovery = discoverRegisteredLibraries(deps.getSettings());
          if (discovery.error) {
            throw new PluginCliError(
              `Failed to read ${discovery.configPath}: ${discovery.error}`,
              { code: "registry_unreadable" },
            );
          }

          const existingByPath = new Map(
            deps.store.listLibraries().map((lib) => [lib.path, lib.id]),
          );
          const imported: LibraryConfig[] = [];

          if (input.options.import) {
            for (const item of discovery.libraries) {
              if (existingByPath.has(item.path)) continue;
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
                wrapValidationError(error);
              }
              const { library } = await deps.store.upsertLibrary(parsed);
              imported.push(library);
              existingByPath.set(library.path, library.id);
            }
          }

          if (imported.length > 0) {
            deps.onMutate?.({ tags: [RPC_TAG_STATE] });
          }

          const rows = discovery.libraries.map((item) => ({
            ...item,
            registeredAs: existingByPath.get(item.path) ?? null,
          }));

          const text = !discovery.exists
            ? `No skill-crib config.json found at ${discovery.configPath}.`
            : rows.length === 0
              ? `No libraries found in ${discovery.configPath}.`
              : [
                  ...rows.map(
                    (row) =>
                      `${row.suggestedId}  [${row.existsOnDisk ? "ok" : "missing"}]  ${row.path}` +
                      (row.registeredAs ? `  (registered as ${row.registeredAs})` : "  (not registered)"),
                  ),
                  ...(imported.length > 0
                    ? [`Imported ${imported.length} library(ies): ${imported.map((l) => l.id).join(", ")}.`]
                    : []),
                ].join("\n");

          return reply(
            input.options.json,
            {
              stateRoot: discovery.stateRoot,
              configPath: discovery.configPath,
              exists: discovery.exists,
              discovered: rows,
              imported,
            },
            text,
          );
        },
      }),

      bindings: cliCommand({
        summary: "List project and thread library bindings",
        options: {
          project: {
            type: "string",
            aliases: ["project-id"],
            description: "Filter bindings by projectId",
          },
          thread: {
            type: "string",
            aliases: ["thread-id"],
            description: "Filter bindings by threadId",
          },
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        constraints: [{ kind: "at-most-one", options: ["project", "thread"] }],
        run(input) {
          let projects = deps.store.listProjectBindings();
          let threads = deps.store.listThreadBindings();
          if (input.options.project !== undefined) {
            projects = projects.filter((p) => p.projectId === input.options.project);
            threads = [];
          } else if (input.options.thread !== undefined) {
            threads = threads.filter((t) => t.threadId === input.options.thread);
            projects = [];
          }

          const lines: string[] = [];
          for (const item of projects) {
            const summary = item.binding.disabled
              ? "[disabled]"
              : item.binding.entries.map(formatEntrySummary).join(" | ");
            lines.push(`project:${item.projectId}  ->  ${summary}`);
          }
          for (const item of threads) {
            const summary = item.binding.disabled
              ? "[disabled]"
              : item.binding.entries.map(formatEntrySummary).join(" | ");
            lines.push(`thread:${item.threadId}  ->  ${summary}`);
          }

          const defaultAccessMode = deps.store.getDefaultAccessMode();
          const defaultLine =
            defaultAccessMode === "all"
              ? `Global default: all registered libraries (${deps.store.listLibraries().map((l) => l.id).join(", ") || "none"})`
              : "Global default: explicit bindings only (zero overhead on unbound projects)";

          return reply(
            input.options.json,
            { defaultAccessMode, projects, threads },
            lines.length === 0
              ? `${defaultLine}\nNo explicit project or thread bindings configured.`
              : `${defaultLine}\n${lines.join("\n")}`,
          );
        },
      }),

      default: cliCommand({
        summary: "Inspect or toggle global default access for sessions without explicit bindings",
        options: {
          all: {
            type: "boolean",
            description: "Expose all registered libraries by default to sessions without an explicit binding",
          },
          explicit: {
            type: "boolean",
            description: "Require explicit project or thread bindings (zero token overhead on unbound projects)",
          },
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        constraints: [{ kind: "at-most-one", options: ["all", "explicit"] }],
        async run(input) {
          const libraries = deps.store.listLibraries().map((l) => l.id);
          if (!input.options.all && !input.options.explicit) {
            const mode = deps.store.getDefaultAccessMode();
            const text =
              mode === "all"
                ? `Default access: all registered libraries (${libraries.join(", ") || "none registered"}).`
                : "Default access: explicit bindings only (unbound projects have zero token overhead).";
            return reply(input.options.json, { mode, libraries }, text);
          }

          const nextMode = input.options.all ? "all" : "explicit";
          const { previous, mode } = await deps.store.setDefaultAccessMode(nextMode);
          if (previous !== mode) {
            deps.onMutate?.({ tags: [RPC_TAG_STATE] });
          }

          const text =
            mode === "all"
              ? `Enabled global default access to all registered libraries (${libraries.join(", ") || "none registered"}).\nUse \`bb skill-crib bind --project <id> --disable\` to opt specific projects out. Changes apply on next session start/resume.`
              : "Switched default access back to explicit bindings only.\nChanges apply on next session start/resume.";
          return reply(input.options.json, { previous, mode, libraries }, text);
        },
      }),

      bind: cliCommand({
        summary: "Bind a registered skill library and optional scopes to a project or thread",
        options: {
          library: {
            type: "string",
            aliases: ["lib"],
            description: "Registered library id (required unless --disable is passed)",
          },
          project: {
            type: "string",
            aliases: ["project-id"],
            description: "Target BB projectId",
          },
          thread: {
            type: "string",
            aliases: ["thread-id"],
            description: "Target BB threadId (overrides project binding for this thread)",
          },
          scope: {
            type: "string",
            repeatable: true,
            split: ",",
            aliases: ["scopes"],
            description: "NFC skill-id prefix scope (repeatable or comma-separated)",
          },
          "clear-scopes": {
            type: "boolean",
            description: "Explicitly clear library defaultScopes so the whole library is exposed",
          },
          aliases: {
            type: "string",
            description: "Absolute path to an aliases.json file for this binding",
          },
          "clear-aliases": {
            type: "boolean",
            description: "Explicitly clear library defaultAliases",
          },
          lexicon: {
            type: "string",
            repeatable: true,
            split: ",",
            aliases: ["lexicons"],
            description: "Language pack tag or .json path (repeatable)",
          },
          "clear-lexicons": {
            type: "boolean",
            description: "Explicitly clear library defaultLexicons",
          },
          "instructions-note": {
            type: "string",
            aliases: ["note"],
            description: "Single-line operator note appended to instructions (1..300 chars)",
          },
          "clear-instructions-note": {
            type: "boolean",
            description: "Explicitly clear library defaultInstructionsNote",
          },
          "expose-skill-root": {
            type: "boolean",
            description: "Opt-in to expose absolute skill_root when thread host matches library host",
          },
          "no-expose-skill-root": {
            type: "boolean",
            description: "Explicitly disable expose_skill_root for this binding (overrides library defaultExposeSkillRoot)",
          },
          append: {
            type: "boolean",
            description: "Add/update this library alongside existing bound libraries on the target",
          },
          disable: {
            type: "boolean",
            description: "Explicitly disable skills on this target (useful to opt one thread or project out of inherited/global bindings)",
          },
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        constraints: [
          { kind: "at-most-one", options: ["project", "thread"] },
          { kind: "at-most-one", options: ["scope", "clear-scopes"] },
          { kind: "at-most-one", options: ["aliases", "clear-aliases"] },
          { kind: "at-most-one", options: ["lexicon", "clear-lexicons"] },
          { kind: "at-most-one", options: ["instructions-note", "clear-instructions-note"] },
          { kind: "at-most-one", options: ["expose-skill-root", "no-expose-skill-root"] },
          { kind: "at-most-one", options: ["disable", "library"] },
          { kind: "at-most-one", options: ["disable", "append"] },
          { kind: "at-most-one", options: ["disable", "scope"] },
          { kind: "at-most-one", options: ["disable", "clear-scopes"] },
          { kind: "at-most-one", options: ["disable", "aliases"] },
          { kind: "at-most-one", options: ["disable", "clear-aliases"] },
          { kind: "at-most-one", options: ["disable", "lexicon"] },
          { kind: "at-most-one", options: ["disable", "clear-lexicons"] },
          { kind: "at-most-one", options: ["disable", "instructions-note"] },
          { kind: "at-most-one", options: ["disable", "clear-instructions-note"] },
          { kind: "at-most-one", options: ["disable", "expose-skill-root"] },
          { kind: "at-most-one", options: ["disable", "no-expose-skill-root"] },
        ],
        async run(input, ctx) {
          const target = requireTarget(input.options, ctx, "bind");

          if (input.options.disable) {
            const { binding, affectedLibraryIds } = await deps.store.disableBinding(target);
            for (const libId of affectedLibraryIds) {
              await deps.pool.invalidateLibrary(libId);
            }
            deps.onMutate?.({
              tags: [RPC_TAG_STATE, RPC_TAG_WORKERS],
              ...(target.kind === "thread" ? { threadId: target.id } : { projectId: target.id }),
            });
            return reply(
              input.options.json,
              { target, binding, warnings: [] },
              `Disabled skill-crib bindings for ${target.kind}:${target.id}. Changes apply on next session start/resume.`,
            );
          }

          if (input.options.library === undefined) {
            throw new PluginCliError("Missing required option --library <id>.", {
              code: "missing_required",
              hint: "Run `bb skill-crib library list` to see available library ids, or pass --disable.",
            });
          }

          let entry: LibraryBindingEntry;
          try {
            const raw: Record<string, unknown> = {
              library: libraryIdSchema.parse(input.options.library),
            };
            if (input.options["clear-scopes"]) {
              raw.scopes = null;
            } else if (input.options.scope.length > 0) {
              raw.scopes = scopesArraySchema.parse(input.options.scope);
            }
            if (input.options["clear-aliases"]) {
              raw.aliases = null;
            } else if (input.options.aliases !== undefined) {
              raw.aliases = input.options.aliases;
            }
            if (input.options["clear-lexicons"]) {
              raw.lexicons = null;
            } else if (input.options.lexicon.length > 0) {
              raw.lexicons = lexiconsArraySchema.parse(input.options.lexicon);
            }
            if (input.options["clear-instructions-note"]) {
              raw.instructionsNote = null;
            } else if (input.options["instructions-note"] !== undefined) {
              raw.instructionsNote = instructionsNoteSchema.parse(
                input.options["instructions-note"],
              );
            }
            if (input.options["expose-skill-root"]) {
              raw.exposeSkillRoot = true;
            } else if (input.options["no-expose-skill-root"]) {
              raw.exposeSkillRoot = false;
            }
            entry = libraryBindingEntrySchema.parse(raw);
          } catch (error) {
            wrapValidationError(error);
          }

          let result;
          try {
            result = await deps.store.bindLibrary(target, entry, {
              append: input.options.append,
            });
          } catch (error) {
            throw new PluginCliError(
              error instanceof Error ? error.message : String(error),
              {
                code: "library_not_found",
                hint: "Run `bb skill-crib library list` to see registered libraries.",
              },
            );
          }

          for (const libId of result.affectedLibraryIds) {
            await deps.pool.invalidateLibrary(libId);
          }
          deps.onMutate?.({
            tags: [RPC_TAG_STATE, RPC_TAG_WORKERS],
            ...(target.kind === "thread" ? { threadId: target.id } : { projectId: target.id }),
          });

          const boundLib = deps.store.getLibrary(entry.library);
          const aliasWarning = boundLib ? getAliasesOverrideWarning(boundLib, entry) : null;
          const warnings = aliasWarning ? [aliasWarning] : [];

          const summary = result.binding.entries.map(formatEntrySummary).join(" | ");
          const textLines = [
            `Bound ${target.kind}:${target.id} -> ${summary}.`,
            ...warnings.map((w) => `Warning: ${w}`),
            "Changes take effect when the provider session next starts or resumes.",
          ];
          return reply(
            input.options.json,
            { target, binding: result.binding, warnings },
            textLines.join("\n"),
          );
        },
      }),

      unbind: cliCommand({
        summary: "Remove a project or thread binding (or detach one library from a multi-library binding)",
        options: {
          project: {
            type: "string",
            aliases: ["project-id"],
            description: "Target BB projectId",
          },
          thread: {
            type: "string",
            aliases: ["thread-id"],
            description: "Target BB threadId",
          },
          library: {
            type: "string",
            aliases: ["lib"],
            description: "Optional single library id to detach from the target binding",
          },
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        constraints: [{ kind: "at-most-one", options: ["project", "thread"] }],
        async run(input, ctx) {
          const target = requireTarget(input.options, ctx, "unbind");
          const result = await deps.store.unbind(target, input.options.library);
          if (!result.removed) {
            throw new PluginCliError(
              input.options.library
                ? `No binding for library ${JSON.stringify(input.options.library)} on ${target.kind}:${target.id}.`
                : `No binding configured for ${target.kind}:${target.id}.`,
              { code: "binding_not_found" },
            );
          }
          for (const libId of result.affectedLibraryIds) {
            await deps.pool.invalidateLibrary(libId);
          }
          deps.onMutate?.({
            tags: [RPC_TAG_STATE, RPC_TAG_WORKERS],
            ...(target.kind === "thread" ? { threadId: target.id } : { projectId: target.id }),
          });
          return reply(
            input.options.json,
            { target, removed: true, remaining: result.remaining },
            result.remaining
              ? `Detached ${input.options.library} from ${target.kind}:${target.id}; remaining: ${result.remaining.entries.map((e) => e.library).join(", ")}.`
              : `Unbound ${target.kind}:${target.id}.`,
          );
        },
      }),

      resolve: cliCommand({
        summary: "Inspect the effective tools, scopes, expose_skill_root gate, and instructions for a project/thread",
        options: {
          project: {
            type: "string",
            aliases: ["project-id"],
            description: "ProjectId to inspect (defaults to current BB_PROJECT_ID)",
          },
          thread: {
            type: "string",
            aliases: ["thread-id"],
            description: "ThreadId to inspect (defaults to current BB_THREAD_ID)",
          },
          host: {
            type: "string",
            aliases: ["host-id"],
            description: "Simulated or explicit calling thread hostId for expose_skill_root check",
          },
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        async run(input, ctx) {
          const hasExplicitProject = input.options.project !== undefined;
          const hasExplicitThread = input.options.thread !== undefined;

          let projectId: string | null;
          let threadId: string | null;
          if (!hasExplicitProject && !hasExplicitThread) {
            projectId = ctx.projectId ?? null;
            threadId = ctx.threadId ?? null;
          } else {
            projectId = input.options.project ?? null;
            threadId = input.options.thread ?? null;
          }

          if (!projectId && !threadId) {
            throw new PluginCliError(
              "No projectId or threadId provided and no active BB thread context found.",
              {
                code: "missing_required",
                hint: "Pass --project <project-id> and/or --thread <thread-id>.",
              },
            );
          }

          const threadInfo = threadId ? await deps.getThreadInfo(threadId, ctx.signal) : null;
          if (!projectId && threadInfo?.projectId) {
            projectId = threadInfo.projectId;
          }

          const resolved = deps.store.resolveBinding({ threadId, projectId });
          const primaryHostId = await deps.getPrimaryHostId();
          const threadHostId = input.options.host ?? threadInfo?.hostId ?? null;

          const activeEntries = resolved && !resolved.disabled ? resolved.entries : [];
          const boundIds = activeEntries.map((e) => e.library.id);
          const tools =
            boundIds.length === 0
              ? []
              : SKILL_CRIB_TOOL_NAMES.map((name) => ({
                  name,
                  parameters: buildAdvertisedToolParameters(name, boundIds),
                }));
          const skills = boundIds.length === 0 ? [] : ["skill-crib"];
          const instructions = buildDynamicInstructions(resolved);

          const settings = deps.getSettings();
          const entriesView = activeEntries.map((entry) => {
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
              scopes: entry.scopes,
              aliases: entry.aliases,
              lexicons: entry.lexicons,
              instructionsNote: entry.instructionsNote,
              exposeSkillRootRequested: entry.exposeSkillRootRequested,
              effectiveExposeSkillRoot: skillRootMode !== "off",
              skillRootMode,
              libraryHostId,
              threadHostId,
            };
          });

          const payload = {
            projectId,
            threadId,
            bound: activeEntries.length > 0,
            source: resolved?.source ?? null,
            defaultAccessMode: deps.store.getDefaultAccessMode(),
            disabled: resolved?.disabled ?? false,
            missingLibraryIds: resolved?.missingLibraryIds ?? [],
            tools: tools.map((t) => t.name),
            toolSchemas: tools,
            skills,
            instructions,
            entries: entriesView,
          };

          const lines: string[] = [
            `Target: project=${projectId ?? "(none)"} thread=${threadId ?? "(none)"}`,
            `State: ${
              resolved?.disabled
                ? `disabled (${resolved.source}:${resolved.targetId})`
                : activeEntries.length > 0
                  ? resolved!.source === "default"
                    ? `bound via default (${boundIds.join(", ")})`
                    : `bound via ${resolved!.source}:${resolved!.targetId} (${boundIds.join(", ")})`
                  : "unbound (tools: [], skills: [], instructions: null)"
            }`,
          ];
          for (const e of entriesView) {
            const rootLabel =
              e.skillRootMode === "mirrored"
                ? "mirrored"
                : e.skillRootMode === "local"
                  ? "local"
                  : "off";
            lines.push(
              `  - ${e.libraryId}: ${e.path}` +
                (e.scopes ? ` scopes=[${e.scopes.join(", ")}]` : " scopes=<all>") +
                ` expose_skill_root=${rootLabel}` +
                (e.exposeSkillRootRequested && !e.effectiveExposeSkillRoot
                  ? " (requested, gated off by host mismatch/unknown or disabled remote mirror)"
                  : ""),
            );
          }
          if (instructions) {
            lines.push(`Instructions (${instructions.length} chars): ${instructions}`);
          }

          return reply(input.options.json, payload, lines.join("\n"));
        },
      }),

      index: cliCommand({
        summary: "Rebuild the search index for a registered library via `skill-crib index`",
        positionals: [{ name: "library", description: "Registered library id", required: true }],
        options: {
          "allow-unavailable": {
            type: "boolean",
            description: "Build index even if some skills cannot be parsed",
          },
          aliases: {
            type: "string",
            description: "Override aliases.json path (defaults to library defaultAliases if set)",
          },
          lexicon: {
            type: "string",
            repeatable: true,
            split: ",",
            aliases: ["lexicons"],
            description: "Override language pack selections (defaults to library defaultLexicons)",
          },
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        async run(input, ctx) {
          const lib = deps.store.getLibrary(input.positionals.library);
          if (!lib) {
            throw new PluginCliError(`Unknown library ${JSON.stringify(input.positionals.library)}.`, {
              code: "library_not_found",
              hint: "Run `bb skill-crib library list` to see registered libraries.",
            });
          }

          let aliases: string | null = lib.defaultAliases ?? null;
          let lexicons: string[] = lib.defaultLexicons ?? [];
          try {
            if (input.options.aliases !== undefined) {
              aliases = absolutePathSchema.parse(input.options.aliases);
            }
            if (input.options.lexicon.length > 0) {
              lexicons = lexiconsArraySchema.parse(input.options.lexicon);
            }
          } catch (error) {
            wrapValidationError(error);
          }

          const args = ["index", `--library=${lib.path}`];
          if (input.options["allow-unavailable"]) args.push("--allow-unavailable");
          if (aliases) args.push(`--aliases=${aliases}`);
          for (const lex of lexicons) args.push(`--lexicon=${lex}`);

          const invocation = buildSkillCribInvocation(deps.getSettings(), args);
          const res = await execCommand(invocation, { signal: ctx.signal, timeoutMs: 120_000 });
          if (res.exitCode === 0) {
            const closed = await deps.pool.invalidateLibrary(lib.id);
            deps.onMutate?.({
              tags: closed > 0 ? [RPC_TAG_WORKERS] : [],
              libraryId: lib.id,
            });
          }
          return formatOneShotResult("index", res, input.options.json);
        },
      }),

      doctor: cliCommand({
        summary: "Inspect library and state health via `skill-crib doctor`",
        positionals: [
          {
            name: "library",
            description: "Optional registered library id (omit for global doctor check)",
            required: false,
          },
        ],
        options: {
          aliases: {
            type: "string",
            description: "Override aliases.json path (requires a library argument)",
          },
          lexicon: {
            type: "string",
            repeatable: true,
            split: ",",
            aliases: ["lexicons"],
            description: "Language pack selections to check",
          },
          prune: {
            type: "boolean",
            description: "Remove eligible residue under skill-crib state root",
          },
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        async run(input, ctx) {
          const libId = input.positionals.library;
          let lib: LibraryConfig | null = null;
          if (libId) {
            lib = deps.store.getLibrary(libId);
            if (!lib) {
              throw new PluginCliError(`Unknown library ${JSON.stringify(libId)}.`, {
                code: "library_not_found",
                hint: "Run `bb skill-crib library list` to see registered libraries.",
              });
            }
          } else if (input.options.aliases !== undefined) {
            throw new PluginCliError("--aliases requires a library argument.", {
              code: "invalid_value",
            });
          }

          let aliases: string | null | undefined = undefined;
          let lexicons: string[] | undefined = undefined;
          try {
            if (input.options.aliases !== undefined) {
              aliases = absolutePathSchema.parse(input.options.aliases);
            }
            if (input.options.lexicon.length > 0) {
              lexicons = lexiconsArraySchema.parse(input.options.lexicon);
            }
          } catch (error) {
            wrapValidationError(error);
          }

          const report = await runSmartDoctor(
            {
              store: deps.store,
              getSettings: deps.getSettings,
              runCommand: execCommand,
            },
            {
              libraryId: lib?.id ?? null,
              prune: Boolean(input.options.prune),
              aliases,
              lexicons,
              signal: ctx.signal,
              timeoutMs: 60_000,
            },
          );

          if (input.options.json) {
            return reply(true, report, "", report.exitCode);
          }

          const formatSmartDoctorText = (r: SmartDoctorReport): string => {
            const out: string[] = [];
            out.push(
              `skill-crib doctor (${r.scope}${r.pruned ? ", pruned" : ""}): ${r.healthy ? "healthy" : "unhealthy"}`,
            );
            if (r.scope === "global") {
              if (r.stateRootFindings.length > 0) {
                out.push("State root findings:");
                for (const f of r.stateRootFindings) out.push(`  - ${f}`);
              }
              if (r.stateRootInputErrors.length > 0) {
                out.push("State root input errors:");
                for (const e of r.stateRootInputErrors) out.push(`  - ${e}`);
              }
              if (r.suppressedFalseStaleCount > 0) {
                out.push(
                  `  (suppressed ${r.suppressedFalseStaleCount} false global index-stale notice(s) verified healthy by per-library doctor)`,
                );
              }
            }
            for (const lr of r.libraries) {
              out.push(`Library ${lr.libraryId}: ${lr.healthy ? "healthy" : `unhealthy (exit ${lr.exitCode})`}`);
              for (const f of lr.findings) out.push(`  - ${f}`);
              for (const e of lr.inputErrors) out.push(`  - [input] ${e}`);
              if (lr.parseError) out.push(`  - ${lr.parseError}`);
            }
            if (r.parseError && (r.scope === "global" || r.libraries.length === 0)) {
              out.push(r.parseError);
            }
            return out.join("\n");
          };

          return reply(false, report, formatSmartDoctorText(report), report.exitCode);
        },
      }),

      check: cliCommand({
        summary: "Check upstream source drift for a registered library via `skill-crib check --json`",
        positionals: [{ name: "library", description: "Registered library id", required: true }],
        options: {
          sources: {
            type: "string",
            description: "Path to sources.json (defaults to the library's configured sourcesPath)",
          },
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        async run(input, ctx) {
          const lib = deps.store.getLibrary(input.positionals.library);
          if (!lib) {
            throw new PluginCliError(`Unknown library ${JSON.stringify(input.positionals.library)}.`, {
              code: "library_not_found",
              hint: "Run `bb skill-crib library list` to see registered libraries.",
            });
          }

          let sourcesOverride: string | null = null;
          try {
            if (input.options.sources !== undefined) {
              sourcesOverride = absolutePathSchema.parse(input.options.sources);
            }
          } catch (error) {
            wrapValidationError(error);
          }

          if (!sourcesOverride && !lib.sourcesPath) {
            throw new PluginCliError(
              `No sources.json configured for library ${JSON.stringify(lib.id)}.`,
              {
                code: "missing_required",
                hint: `Pass --sources <file> or set it with \`bb skill-crib library add ${lib.id} --sources <file>\`.`,
              },
            );
          }

          const outcome = await deps.drift.checkLibrary(lib.id, {
            sourcesPathOverride: sourcesOverride,
            notify: false,
            signal: ctx.signal,
          });
          if (input.options.json) {
            return {
              exitCode: outcome.raw.exitCode,
              stdout: JSON.stringify(
                {
                  command: "check",
                  exitCode: outcome.raw.exitCode,
                  status: outcome.raw.status,
                  timedOut: outcome.raw.timedOut,
                  snapshot: outcome.snapshot,
                  stdout: outcome.raw.stdout,
                  stderr: outcome.raw.stderr,
                  stdoutTruncated: outcome.raw.stdoutTruncated,
                  stderrTruncated: outcome.raw.stderrTruncated,
                },
                null,
                2,
              ),
            };
          }

          const snap = outcome.snapshot;
          const lines: string[] = [
            `check ${lib.id}: ${snap.status} (exit ${snap.exitCode}, ${snap.durationMs}ms)`,
          ];
          for (const src of snap.sources) {
            const rev =
              src.lockedRevision && src.remoteRevision && src.lockedRevision !== src.remoteRevision
                ? ` ${src.lockedRevision.slice(0, 8)} -> ${src.remoteRevision.slice(0, 8)}`
                : src.lockedRevision
                  ? ` @ ${src.lockedRevision.slice(0, 8)}`
                  : "";
            lines.push(`  - ${src.status}: ${src.id}${rev}${src.detail ? ` (${src.detail})` : ""}`);
          }
          for (const err of snap.errors) lines.push(`  ! ${err}`);
          if (snap.parseError && snap.sources.length === 0 && outcome.raw.stdout.trim()) {
            lines.push(outcome.raw.stdout.trim());
          }
          return {
            exitCode: outcome.raw.exitCode,
            stdout: lines.join("\n"),
            stderr: outcome.raw.stderr.trimEnd(),
          };
        },
      }),

      drift: cliCommand({
        summary: "Inspect stored drift monitor snapshots or run checks immediately",
        positionals: [
          {
            name: "library",
            description: "Optional registered library id",
            required: false,
          },
        ],
        options: {
          check: {
            type: "boolean",
            description: "Run `skill-crib check --json` immediately instead of reading cached snapshots",
          },
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        async run(input, ctx) {
          const settings = deps.getSettings();
          const libId = input.positionals.library;
          if (libId && !deps.store.getLibrary(libId)) {
            throw new PluginCliError(`Unknown library ${JSON.stringify(libId)}.`, {
              code: "library_not_found",
              hint: "Run `bb skill-crib library list` to see registered libraries.",
            });
          }

          const formatSnapshotLine = (snap: DriftSnapshot): string => {
            const drifted = snap.sources.filter(
              (s) => s.status === "drift" || s.status === "not-imported",
            ).length;
            const when = new Date(snap.checkedAt).toISOString();
            const suffix =
              snap.status === "drift"
                ? `${drifted}/${snap.sources.length} drifted`
                : snap.status === "up-to-date"
                  ? `${snap.sources.length} up-to-date`
                  : `error (exit ${snap.exitCode})`;
            return `  - ${snap.libraryId}: ${snap.status} (${suffix}, checked ${when})`;
          };

          if (input.options.check) {
            if (libId) {
              const lib = deps.store.getLibrary(libId)!;
              if (!lib.sourcesPath) {
                throw new PluginCliError(
                  `No sources.json configured for library ${JSON.stringify(lib.id)}.`,
                  { code: "missing_required" },
                );
              }
              const outcome = await deps.drift.checkLibrary(lib.id, {
                notify: false,
                signal: ctx.signal,
              });
              const payload = {
                checked: [outcome.snapshot],
                skipped: [] as string[],
                failed: [] as Array<{ libraryId: string; error: string }>,
              };
              return reply(
                input.options.json,
                payload,
                `Checked 1 library:\n${formatSnapshotLine(outcome.snapshot)}`,
                outcome.snapshot.status === "drift" ? 3 : outcome.snapshot.status === "error" ? outcome.snapshot.exitCode || 1 : 0,
              );
            }

            const result = await deps.drift.checkAll({
              respectInterval: false,
              notify: false,
              signal: ctx.signal,
            });
            const hasDrift = result.checked.some((s) => s.status === "drift");
            const hasError =
              result.failed.length > 0 || result.checked.some((s) => s.status === "error");
            const exitCode = hasError ? 4 : hasDrift ? 3 : 0;
            const lines = [
              `Checked ${result.checked.length} library(ies)` +
                (result.failed.length > 0 ? `, ${result.failed.length} failed` : "") +
                (result.skipped.length > 0 ? ` (skipped without sourcesPath: ${result.skipped.join(", ")})` : "") +
                ":",
              ...result.checked.map(formatSnapshotLine),
              ...result.failed.map((f) => `  ! ${f.libraryId}: ${f.error}`),
            ];
            return reply(input.options.json, result, lines.join("\n"), exitCode);
          }

          const snapshots = libId
            ? (() => {
                const snap = deps.drift.getSnapshot(libId);
                return snap ? [snap] : [];
              })()
            : deps.drift.listSnapshots();

          const payload = {
            schedule: {
              enabled: settings.driftCheckEnabled,
              intervalHours: settings.driftCheckIntervalHours,
              notify: settings.driftCheckNotify,
              timeoutMs: settings.driftCheckTimeoutMs,
            },
            snapshots,
          };

          const lines = [
            `Drift monitor: ${
              settings.driftCheckEnabled
                ? `enabled (every ${settings.driftCheckIntervalHours}h, notify=${settings.driftCheckNotify ? "on" : "off"})`
                : "disabled (manual checks only)"
            }`,
            ...(snapshots.length === 0
              ? ["No drift snapshots recorded yet. Run `bb skill-crib drift --check`."]
              : snapshots.map(formatSnapshotLine)),
          ];
          return reply(input.options.json, payload, lines.join("\n"));
        },
      }),

      status: cliCommand({
        summary: "Show plugin settings, binding counts, and active pooled workers",
        options: {
          ping: {
            type: "boolean",
            description: "Send JSON-RPC ping to every active pooled worker to verify liveness",
          },
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        async run(input, ctx) {
          const settings = deps.getSettings();
          const primaryHostId = await deps.getPrimaryHostId();
          const libraries = deps.store.listLibraries();
          const projectBindings = deps.store.listProjectBindings();
          const threadBindings = deps.store.listThreadBindings();
          const workers = deps.pool.listStats();
          const pings = input.options.ping ? await deps.pool.pingAll(ctx.signal) : null;
          const pingByKey = new Map((pings ?? []).map((p) => [p.profileKey, p]));

          const defaultAccessMode = deps.store.getDefaultAccessMode();
          const payload = {
            settings,
            primaryHostId,
            defaultAccessMode,
            counts: {
              libraries: libraries.length,
              projectBindings: projectBindings.length,
              threadBindings: threadBindings.length,
              activeWorkers: workers.length,
            },
            workers: workers.map((w) => ({
              ...w,
              ...(pings ? { ping: pingByKey.get(w.profileKey) ?? null } : {}),
            })),
          };

          const lines = [
            `Runner: ${settings.command}${settings.packageSpec ? ` (${settings.packageSpec})` : ""}`,
            `Primary host: ${primaryHostId ?? "(unknown)"}`,
            `Default access: ${defaultAccessMode === "all" ? "all registered libraries" : "explicit bindings only"}`,
            `Libraries: ${libraries.length} | Project bindings: ${projectBindings.length} | Thread bindings: ${threadBindings.length}`,
            `Active workers: ${workers.length} / ${settings.maxWorkers}`,
          ];
          for (const w of workers) {
            const p = pingByKey.get(w.profileKey);
            const pingSuffix = p
              ? p.ok
                ? ` ping=${p.latencyMs}ms`
                : ` ping=FAIL(${p.error})`
              : "";
            const ver = w.serverInfo ? `${w.serverInfo.name}@${w.serverInfo.version}` : "starting";
            lines.push(
              `  - [${w.state}] ${w.libraryId} pid=${w.pid ?? "?"} ${ver} calls=${w.requestCount} queued=${w.queued}${pingSuffix}`,
            );
          }

          return reply(input.options.json, payload, lines.join("\n"));
        },
      }),

      restart: cliCommand({
        summary: "Gracefully stop and reset active pooled skill-crib serve workers",
        positionals: [
          {
            name: "library",
            description: "Optional library id to restart only that library's workers",
            required: false,
          },
        ],
        options: {
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        async run(input) {
          const libId = input.positionals.library;
          const closed = libId
            ? await deps.pool.invalidateLibrary(libId)
            : await deps.pool.invalidateAll();
          deps.onMutate?.({ tags: [RPC_TAG_WORKERS], ...(libId ? { libraryId: libId } : {}) });
          return reply(
            input.options.json,
            { scope: libId ?? "all", closedWorkers: closed },
            libId
              ? `Restarted ${closed} active worker(s) for library ${libId}.`
              : `Restarted ${closed} active worker(s).`,
          );
        },
      }),

      "mirror status": cliCommand({
        summary: "Inspect mirrored skill revisions on one or all connected remote hosts",
        positionals: [
          {
            name: "host",
            description: "Optional remote hostId (defaults to all connected non-primary hosts)",
            required: false,
          },
        ],
        options: {
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        async run(input, ctx) {
          const settings = deps.getSettings();
          const primaryHostId = await deps.getPrimaryHostId();
          const explicitHost = input.positionals.host?.trim();

          if (explicitHost && primaryHostId && explicitHost === primaryHostId) {
            throw new PluginCliError(
              `Host ${JSON.stringify(explicitHost)} is the primary BB server host; remote mirrors apply only to other hosts.`,
              { code: "invalid_value" },
            );
          }

          const targetHosts = explicitHost
            ? [{ id: explicitHost, name: explicitHost, status: "connected" }]
            : (await deps.listRemoteHosts(ctx.signal)).filter(
                (h) => h.status === "connected",
              );

          const hosts: Array<{
            hostId: string;
            name: string;
            ok: boolean;
            platform: string | null;
            rootDir: string | null;
            totalRevisions: number;
            totalBytes: number;
            entries: Array<{
              libraryId: string;
              skillId: string;
              revision: string;
              fileCount: number;
              totalBytes: number;
              path: string;
            }>;
            error: string | null;
          }> = [];

          for (const h of targetHosts) {
            try {
              const st = await deps.mirror.getHostStatus(h.id, ctx.signal);
              hosts.push({
                hostId: h.id,
                name: h.name,
                ok: true,
                platform: st.platform,
                rootDir: st.rootDir,
                totalRevisions: st.totalRevisions,
                totalBytes: st.totalBytes,
                entries: st.entries,
                error: null,
              });
            } catch (error) {
              hosts.push({
                hostId: h.id,
                name: h.name,
                ok: false,
                platform: null,
                rootDir: null,
                totalRevisions: 0,
                totalBytes: 0,
                entries: [],
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }

          const payload = {
            enabled: settings.remoteMirrorEnabled,
            maxMb: settings.remoteMirrorMaxMb,
            timeoutMs: settings.remoteMirrorTimeoutMs,
            hosts,
          };

          const lines = [
            `Remote skill mirror: ${
              settings.remoteMirrorEnabled
                ? `enabled (max ${settings.remoteMirrorMaxMb} MiB, timeout ${Math.round(settings.remoteMirrorTimeoutMs / 1000)}s)`
                : "disabled"
            }`,
          ];
          if (hosts.length === 0) {
            lines.push("No connected remote hosts found.");
          } else {
            for (const h of hosts) {
              if (!h.ok) {
                lines.push(`  - ${h.name} (${h.hostId}): error (${h.error})`);
                continue;
              }
              const kb = Math.round(h.totalBytes / 1024);
              lines.push(
                `  - ${h.name} (${h.hostId}, ${h.platform}): ${h.totalRevisions} revision(s), ${kb} KiB`,
              );
              for (const e of h.entries) {
                lines.push(
                  `      ${e.libraryId}/${e.skillId} [${e.revision}] (${e.fileCount} files, ${Math.round(e.totalBytes / 1024)} KiB)`,
                );
              }
            }
          }

          const anyError = hosts.some((h) => !h.ok);
          return reply(input.options.json, payload, lines.join("\n"), anyError ? 1 : 0);
        },
      }),

      "mirror clear": cliCommand({
        summary: "Clear mirrored skill revisions on one or all connected remote hosts",
        positionals: [
          {
            name: "host",
            description: "Optional remote hostId (defaults to all connected non-primary hosts)",
            required: false,
          },
        ],
        options: {
          library: {
            type: "string",
            aliases: ["lib"],
            description: "Optional library id filter",
          },
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        async run(input, ctx) {
          const primaryHostId = await deps.getPrimaryHostId();
          const explicitHost = input.positionals.host?.trim();
          if (explicitHost && primaryHostId && explicitHost === primaryHostId) {
            throw new PluginCliError(
              `Host ${JSON.stringify(explicitHost)} is the primary BB server host; remote mirrors apply only to other hosts.`,
              { code: "invalid_value" },
            );
          }

          let libraryId: string | null = null;
          if (input.options.library !== undefined) {
            try {
              libraryId = libraryIdSchema.parse(input.options.library);
            } catch (error) {
              wrapValidationError(error);
            }
          }

          const targetHosts = explicitHost
            ? [{ id: explicitHost, name: explicitHost, status: "connected" }]
            : (await deps.listRemoteHosts(ctx.signal)).filter(
                (h) => h.status === "connected",
              );

          const results: Array<{
            hostId: string;
            name: string;
            ok: boolean;
            removedRevisions: number;
            skippedBusy: number;
            freedBytes: number;
            error: string | null;
          }> = [];

          for (const h of targetHosts) {
            try {
              const res = await deps.mirror.clearHostMirrors(h.id, {
                libraryId,
                signal: ctx.signal,
              });
              results.push({
                hostId: h.id,
                name: h.name,
                ok: true,
                removedRevisions: res.removedRevisions,
                skippedBusy: res.skippedBusy,
                freedBytes: res.freedBytes,
                error: null,
              });
            } catch (error) {
              results.push({
                hostId: h.id,
                name: h.name,
                ok: false,
                removedRevisions: 0,
                skippedBusy: 0,
                freedBytes: 0,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }

          const lines =
            results.length === 0
              ? ["No connected remote hosts found."]
              : results.map((r) =>
                  r.ok
                    ? `Cleared ${r.removedRevisions} revision(s) (${Math.round(r.freedBytes / 1024)} KiB) on ${r.name} (${r.hostId})${r.skippedBusy > 0 ? `, ${r.skippedBusy} busy skipped` : ""}.`
                    : `Failed to clear mirrors on ${r.name} (${r.hostId}): ${r.error}`,
                );

          const anyError = results.some((r) => !r.ok);
          return reply(
            input.options.json,
            { libraryId, results },
            lines.join("\n"),
            anyError ? 1 : 0,
          );
        },
      }),
    },
  });
}
