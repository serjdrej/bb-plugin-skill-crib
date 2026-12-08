import type { PluginStorage } from "@get-bb/plugin-sdk";
import {
  bindingConfigSchema,
  libraryConfigSchema,
  type BindingConfig,
  type LibraryBindingEntry,
  type LibraryConfig,
} from "./schema.js";

const LIBRARY_PREFIX = "library:";
const PROJECT_BINDING_PREFIX = "binding:project:";
const THREAD_BINDING_PREFIX = "binding:thread:";

export type BindingTarget =
  | { kind: "project"; id: string }
  | { kind: "thread"; id: string };

export interface ResolvedLibraryEntry {
  library: LibraryConfig;
  scopes: string[] | null;
  aliases: string | null;
  lexicons: string[];
  instructionsNote: string | null;
  exposeSkillRootRequested: boolean;
}

export interface ResolvedBinding {
  source: "project" | "thread";
  targetId: string;
  disabled: boolean;
  entries: ResolvedLibraryEntry[];
  missingLibraryIds: string[];
}

export interface ConfigStoreLogger {
  warn(message: string): void;
}

export class LibraryInUseError extends Error {
  readonly libraryId: string;
  readonly targets: readonly BindingTarget[];

  constructor(libraryId: string, targets: readonly BindingTarget[]) {
    const summary = targets.map((t) => `${t.kind}:${t.id}`).join(", ");
    super(`Library ${JSON.stringify(libraryId)} is still bound to ${summary}. Unbind first or pass --force.`);
    this.name = "LibraryInUseError";
    this.libraryId = libraryId;
    this.targets = targets;
  }
}

export class LibraryNotFoundError extends Error {
  readonly libraryId: string;

  constructor(libraryId: string) {
    super(`Unknown library ${JSON.stringify(libraryId)}. Register it first with \`bb skill-crib library add\`.`);
    this.name = "LibraryNotFoundError";
    this.libraryId = libraryId;
  }
}

function bindingKvKey(target: BindingTarget): string {
  return target.kind === "project"
    ? `${PROJECT_BINDING_PREFIX}${target.id}`
    : `${THREAD_BINDING_PREFIX}${target.id}`;
}

export function resolveEffectiveExposeSkillRoot(args: {
  requested: boolean;
  threadHostId: string | null;
  libraryHostId: string | null;
}): boolean {
  if (!args.requested) return false;
  if (!args.threadHostId || !args.libraryHostId) return false;
  return args.threadHostId === args.libraryHostId;
}

export function mergeLibraryEntry(
  library: LibraryConfig,
  entry: LibraryBindingEntry,
): ResolvedLibraryEntry {
  const scopes =
    entry.scopes === undefined
      ? (library.defaultScopes ? [...library.defaultScopes] : null)
      : entry.scopes === null
        ? null
        : [...entry.scopes];

  const aliases =
    entry.aliases === undefined
      ? (library.defaultAliases ?? null)
      : entry.aliases;

  const lexicons =
    entry.lexicons === undefined
      ? (library.defaultLexicons ? [...library.defaultLexicons] : [])
      : entry.lexicons === null
        ? []
        : [...entry.lexicons];

  const instructionsNote =
    entry.instructionsNote === undefined
      ? (library.defaultInstructionsNote ?? null)
      : entry.instructionsNote;

  return {
    library,
    scopes,
    aliases,
    lexicons,
    instructionsNote,
    exposeSkillRootRequested: Boolean(entry.exposeSkillRoot),
  };
}

export class ConfigStore {
  private readonly kv: PluginStorage["kv"];
  private readonly log: ConfigStoreLogger;
  private readonly libraries = new Map<string, LibraryConfig>();
  private readonly projectBindings = new Map<string, BindingConfig>();
  private readonly threadBindings = new Map<string, BindingConfig>();
  private writeChain: Promise<void> = Promise.resolve();

  constructor(kv: PluginStorage["kv"], log: ConfigStoreLogger) {
    this.kv = kv;
    this.log = log;
  }

  /** Hydrates all persisted libraries and bindings into synchronous in-memory Maps. */
  async hydrate(): Promise<void> {
    this.libraries.clear();
    this.projectBindings.clear();
    this.threadBindings.clear();

    const [libKeys, projKeys, threadKeys] = await Promise.all([
      this.kv.list(LIBRARY_PREFIX),
      this.kv.list(PROJECT_BINDING_PREFIX),
      this.kv.list(THREAD_BINDING_PREFIX),
    ]);

    const [libValues, projValues, threadValues] = await Promise.all([
      Promise.all(libKeys.map(async (key) => ({ key, value: await this.kv.get<unknown>(key) }))),
      Promise.all(projKeys.map(async (key) => ({ key, value: await this.kv.get<unknown>(key) }))),
      Promise.all(threadKeys.map(async (key) => ({ key, value: await this.kv.get<unknown>(key) }))),
    ]);

    for (const item of libValues) {
      const id = item.key.slice(LIBRARY_PREFIX.length);
      const parsed = libraryConfigSchema.safeParse(item.value);
      if (!parsed.success || parsed.data.id !== id) {
        this.log.warn(`Skipping invalid persisted library record ${JSON.stringify(item.key)}`);
        continue;
      }
      this.libraries.set(id, parsed.data);
    }

    for (const item of projValues) {
      const projectId = item.key.slice(PROJECT_BINDING_PREFIX.length);
      if (!projectId) continue;
      const parsed = bindingConfigSchema.safeParse(item.value);
      if (!parsed.success) {
        this.log.warn(`Skipping invalid persisted project binding ${JSON.stringify(item.key)}`);
        continue;
      }
      this.projectBindings.set(projectId, parsed.data);
    }

    for (const item of threadValues) {
      const threadId = item.key.slice(THREAD_BINDING_PREFIX.length);
      if (!threadId) continue;
      const parsed = bindingConfigSchema.safeParse(item.value);
      if (!parsed.success) {
        this.log.warn(`Skipping invalid persisted thread binding ${JSON.stringify(item.key)}`);
        continue;
      }
      this.threadBindings.set(threadId, parsed.data);
    }
  }

  private runExclusive<T>(task: () => Promise<T>): Promise<T> {
    const next = this.writeChain.then(task, task);
    this.writeChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  // --- Synchronous reads (safe for configure & contributeInstructions) ---

  getLibrary(id: string): LibraryConfig | null {
    return this.libraries.get(id) ?? null;
  }

  listLibraries(): LibraryConfig[] {
    return [...this.libraries.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  getBinding(target: BindingTarget): BindingConfig | null {
    const map = target.kind === "project" ? this.projectBindings : this.threadBindings;
    return map.get(target.id) ?? null;
  }

  listProjectBindings(): Array<{ projectId: string; binding: BindingConfig }> {
    return [...this.projectBindings.entries()]
      .map(([projectId, binding]) => ({ projectId, binding }))
      .sort((a, b) => a.projectId.localeCompare(b.projectId));
  }

  listThreadBindings(): Array<{ threadId: string; binding: BindingConfig }> {
    return [...this.threadBindings.entries()]
      .map(([threadId, binding]) => ({ threadId, binding }))
      .sort((a, b) => a.threadId.localeCompare(b.threadId));
  }

  listBindingsForLibrary(libraryId: string): BindingTarget[] {
    const targets: BindingTarget[] = [];
    for (const [projectId, binding] of this.projectBindings.entries()) {
      if (binding.entries.some((entry) => entry.library === libraryId)) {
        targets.push({ kind: "project", id: projectId });
      }
    }
    for (const [threadId, binding] of this.threadBindings.entries()) {
      if (binding.entries.some((entry) => entry.library === libraryId)) {
        targets.push({ kind: "thread", id: threadId });
      }
    }
    return targets;
  }

  /**
   * Synchronously resolves the active binding for `{ threadId, projectId }`.
   * Precedence: thread binding (including explicit `disabled: true`) > project binding > unbound (`null`).
   */
  resolveBinding(context: {
    threadId?: string | null;
    projectId?: string | null;
  }): ResolvedBinding | null {
    const threadId = context.threadId ?? null;
    const projectId = context.projectId ?? null;

    if (threadId && this.threadBindings.has(threadId)) {
      const binding = this.threadBindings.get(threadId)!;
      return this.materialize("thread", threadId, binding);
    }

    if (projectId && this.projectBindings.has(projectId)) {
      const binding = this.projectBindings.get(projectId)!;
      return this.materialize("project", projectId, binding);
    }

    return null;
  }

  private materialize(
    source: "project" | "thread",
    targetId: string,
    binding: BindingConfig,
  ): ResolvedBinding {
    if (binding.disabled) {
      return {
        source,
        targetId,
        disabled: true,
        entries: [],
        missingLibraryIds: [],
      };
    }

    const entries: ResolvedLibraryEntry[] = [];
    const missingLibraryIds: string[] = [];
    for (const entry of binding.entries) {
      const lib = this.libraries.get(entry.library);
      if (!lib) {
        missingLibraryIds.push(entry.library);
        continue;
      }
      entries.push(mergeLibraryEntry(lib, entry));
    }

    return {
      source,
      targetId,
      disabled: false,
      entries,
      missingLibraryIds,
    };
  }

  // --- Serialized mutations ---

  upsertLibrary(input: LibraryConfig): Promise<{ previous: LibraryConfig | null; library: LibraryConfig }> {
    const parsed = libraryConfigSchema.parse(input);
    return this.runExclusive(async () => {
      const previous = this.libraries.get(parsed.id) ?? null;
      await this.kv.set(`${LIBRARY_PREFIX}${parsed.id}`, parsed);
      this.libraries.set(parsed.id, parsed);
      return { previous, library: parsed };
    });
  }

  removeLibrary(
    id: string,
    options?: { force?: boolean },
  ): Promise<{ removed: boolean; previous: LibraryConfig | null; cleanedTargets: BindingTarget[] }> {
    return this.runExclusive(async () => {
      const previous = this.libraries.get(id) ?? null;
      if (!previous) {
        return { removed: false, previous: null, cleanedTargets: [] };
      }

      const referencing = this.listBindingsForLibrary(id);
      if (referencing.length > 0 && !options?.force) {
        throw new LibraryInUseError(id, referencing);
      }

      const cleanedTargets: BindingTarget[] = [];
      for (const target of referencing) {
        const map = target.kind === "project" ? this.projectBindings : this.threadBindings;
        const current = map.get(target.id);
        if (!current) continue;
        const remaining = current.entries.filter((entry) => entry.library !== id);
        if (remaining.length === 0 && !current.disabled) {
          await this.kv.delete(bindingKvKey(target));
          map.delete(target.id);
        } else {
          const updated: BindingConfig = {
            ...current,
            entries: remaining,
          };
          await this.kv.set(bindingKvKey(target), updated);
          map.set(target.id, updated);
        }
        cleanedTargets.push(target);
      }

      await this.kv.delete(`${LIBRARY_PREFIX}${id}`);
      this.libraries.delete(id);
      return { removed: true, previous, cleanedTargets };
    });
  }

  bindLibrary(
    target: BindingTarget,
    entry: LibraryBindingEntry,
    options?: { append?: boolean },
  ): Promise<{ binding: BindingConfig; affectedLibraryIds: string[] }> {
    return this.runExclusive(async () => {
      if (!this.libraries.has(entry.library)) {
        throw new LibraryNotFoundError(entry.library);
      }

      const map = target.kind === "project" ? this.projectBindings : this.threadBindings;
      const existing = map.get(target.id);
      const affected = new Set<string>([entry.library]);
      if (existing) {
        for (const item of existing.entries) affected.add(item.library);
      }

      let nextEntries: LibraryBindingEntry[];
      if (options?.append && existing && !existing.disabled) {
        const idx = existing.entries.findIndex((item) => item.library === entry.library);
        if (idx >= 0) {
          nextEntries = existing.entries.map((item, i) => (i === idx ? entry : item));
        } else {
          nextEntries = [...existing.entries, entry];
        }
      } else {
        nextEntries = [entry];
      }

      const validated = bindingConfigSchema.parse({ entries: nextEntries });
      await this.kv.set(bindingKvKey(target), validated);
      map.set(target.id, validated);
      return { binding: validated, affectedLibraryIds: [...affected] };
    });
  }

  disableBinding(target: BindingTarget): Promise<{ binding: BindingConfig; affectedLibraryIds: string[] }> {
    return this.runExclusive(async () => {
      const map = target.kind === "project" ? this.projectBindings : this.threadBindings;
      const existing = map.get(target.id);
      const affected = existing ? existing.entries.map((item) => item.library) : [];
      const validated = bindingConfigSchema.parse({ entries: [], disabled: true });
      await this.kv.set(bindingKvKey(target), validated);
      map.set(target.id, validated);
      return { binding: validated, affectedLibraryIds: affected };
    });
  }

  unbind(
    target: BindingTarget,
    libraryId?: string,
  ): Promise<{ removed: boolean; remaining: BindingConfig | null; affectedLibraryIds: string[] }> {
    return this.runExclusive(async () => {
      const map = target.kind === "project" ? this.projectBindings : this.threadBindings;
      const existing = map.get(target.id);
      if (!existing) {
        return { removed: false, remaining: null, affectedLibraryIds: [] };
      }

      if (!libraryId) {
        const affected = existing.entries.map((item) => item.library);
        await this.kv.delete(bindingKvKey(target));
        map.delete(target.id);
        return { removed: true, remaining: null, affectedLibraryIds: affected };
      }

      const remainingEntries = existing.entries.filter((item) => item.library !== libraryId);
      if (remainingEntries.length === existing.entries.length) {
        return { removed: false, remaining: existing, affectedLibraryIds: [] };
      }

      if (remainingEntries.length === 0 && !existing.disabled) {
        await this.kv.delete(bindingKvKey(target));
        map.delete(target.id);
        return { removed: true, remaining: null, affectedLibraryIds: [libraryId] };
      }

      const updated = bindingConfigSchema.parse({
        ...existing,
        entries: remainingEntries,
      });
      await this.kv.set(bindingKvKey(target), updated);
      map.set(target.id, updated);
      return { removed: true, remaining: updated, affectedLibraryIds: [libraryId] };
    });
  }

  cleanupDeletedThread(threadId: string): Promise<boolean> {
    return this.unbind({ kind: "thread", id: threadId }).then((res) => res.removed);
  }
}
