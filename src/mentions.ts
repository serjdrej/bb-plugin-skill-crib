import type {
  PluginMentionItem,
  PluginMentionProviderRegistration,
  PluginMentionSearchContext,
} from "@get-bb/plugin-sdk";
import type { SkillCatalogCache } from "./catalog-cache.js";
import {
  SKILL_MENTION_PROVIDER_ID,
  decodeSkillMentionItemId,
  encodeSkillMentionItemId,
  resolveMentionTarget,
  type DecodedMentionItemId,
  type MentionItemTarget,
} from "./mention-id.js";
import { CircuitOpenError, type WorkerPool, type WorkerProfile } from "./pool.js";
import { stripAbsolutePaths } from "./schema.js";
import {
  mergeLibraryEntry,
  type ConfigStore,
  type ResolvedLibraryEntry,
} from "./store.js";
import {
  extractSkillTitle,
  parseReadSkillResult,
  parseSearchSkillsResult,
  type ReadSkillResourceEntry,
} from "./tool-payload.js";
import { WorkerError } from "./worker.js";

export {
  SKILL_MENTION_PROVIDER_ID,
  decodeSkillMentionItemId,
  encodeSkillMentionItemId,
  resolveMentionTarget,
  type DecodedMentionItemId,
  type MentionItemTarget,
} from "./mention-id.js";

export const MENTION_SEARCH_BUDGET_MS = 1_700;
export const MAX_MENTION_CONTENT_BYTES = 24 * 1024; // 24 KiB hard cap
const MAX_SEARCH_RESULTS_TOTAL = 15;
const MAX_RECENT_PER_TARGET = 12;
const MAX_RECENT_TARGETS = 64;
const MAX_SUBTITLE_DESC_CHARS = 96;
const MAX_MENTION_RESOURCES = 20;
const MAX_MENTION_RESOURCES_BYTES = 1_536;
const LIBRARY_PREFIX_RE = /^([a-z0-9][a-z0-9_-]{0,63}):(.*)$/i;

export type ThreadProjectLookupResult =
  | { ok: true; projectId: string | null }
  | { ok: false };

export interface RecentSkillRecord {
  libraryId: string;
  skillId: string;
  title: string;
  description: string;
}

export interface MentionProviderLogger {
  warn(message: string): void;
}

export interface SkillMentionProviderDependencies {
  store: ConfigStore;
  pool: WorkerPool;
  catalog?: SkillCatalogCache;
  log: MentionProviderLogger;
  getThreadProjectId: (threadId: string) => Promise<ThreadProjectLookupResult>;
  rememberThreadProject?: (threadId: string, projectId: string) => void;
}

export interface SkillMentionController {
  registration: PluginMentionProviderRegistration;
  recordRecentSkill(target: MentionItemTarget, record: RecentSkillRecord): void;
  invalidate(options?: { libraryId?: string; threadId?: string; projectId?: string }): void;
}

function targetCacheKey(target: MentionItemTarget): string {
  switch (target.kind) {
    case "thread":
      return `t:${target.threadId}`;
    case "project":
      return `p:${target.projectId}`;
    case "global":
      return "g";
  }
}

/** Matches `skill_crib.catalog.in_scopes` segment-prefix semantics. */
export function isSkillInScopes(skillId: string, scopes: readonly string[] | null): boolean {
  if (!scopes || scopes.length === 0) return true;
  return scopes.some((scope) => skillId === scope || skillId.startsWith(`${scope}/`));
}

function escapeXmlAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeClosingMentionTag(content: string): string {
  return content.replace(/<(\/?skill-crib-mention\b)/gi, "&lt;$1");
}

function formatBoundedResourcesSection(
  resources: readonly ReadSkillResourceEntry[] | null,
): string {
  if (!resources || resources.length === 0) return "";
  const prefix = `\n\nResources (${resources.length}): `;
  const rendered: string[] = [];
  let usedBytes = Buffer.byteLength(prefix, "utf8");

  for (let i = 0; i < resources.length && i < MAX_MENTION_RESOURCES; i += 1) {
    const item = resources[i]!;
    const safePath = escapeClosingMentionTag(item.relative_path);
    const piece = `${safePath} (${item.size_bytes} B)`;
    const sep = rendered.length > 0 ? ", " : "";
    const remainingCount = resources.length - (i + 1);
    const moreReserve = remainingCount > 0 ? Buffer.byteLength(`, … (+${remainingCount} more)`, "utf8") : 0;
    const pieceBytes = Buffer.byteLength(sep + piece, "utf8");
    if (usedBytes + pieceBytes + moreReserve > MAX_MENTION_RESOURCES_BYTES) {
      break;
    }
    rendered.push(piece);
    usedBytes += pieceBytes;
  }

  const omitted = resources.length - rendered.length;
  if (rendered.length === 0) {
    return `\n\nResources (${resources.length} files; use read_skill to list paths)`;
  }
  const suffix = omitted > 0 ? `, … (+${omitted} more)` : "";
  return `${prefix}${rendered.join(", ")}${suffix}`;
}

/** Slices text to at most `maxBytes` UTF-8 bytes without splitting code points. */
export function truncateUtf8(
  text: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return { text, truncated: false };
  }
  let used = 0;
  let out = "";
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (used + chBytes > maxBytes) break;
    out += ch;
    used += chBytes;
  }
  return { text: out, truncated: true };
}

function compactText(text: string, maxChars: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  if (single.length <= maxChars) return single;
  let count = 0;
  let out = "";
  for (const ch of single) {
    if (count >= maxChars - 1) break;
    out += ch;
    count += 1;
  }
  return `${out.trimEnd()}…`;
}

function buildMentionSubtitle(
  libraryId: string,
  skillId: string,
  description: string,
  showLibraryPrefix: boolean,
): string {
  const prefix = showLibraryPrefix ? `[${libraryId}] ` : "";
  const trimmedDesc = description.trim();
  if (!trimmedDesc) {
    return `${prefix}${skillId}`;
  }
  return `${prefix}${skillId} — ${compactText(trimmedDesc, MAX_SUBTITLE_DESC_CHARS)}`;
}

function toWorkerProfile(entry: ResolvedLibraryEntry): WorkerProfile {
  return {
    libraryId: entry.library.id,
    libraryPath: entry.library.path,
    scopes: entry.scopes,
    aliases: entry.aliases,
    lexicons: entry.lexicons,
    // Mentions inject content directly into prompt context; never leak server host paths.
    exposeSkillRoot: false,
  };
}

function resolveAllRegisteredEntries(store: ConfigStore): ResolvedLibraryEntry[] {
  return store.listLibraries().map((lib) => mergeLibraryEntry(lib, { library: lib.id }));
}

export function createSkillMentionProvider(
  deps: SkillMentionProviderDependencies,
): SkillMentionController {
  // Per-target LRU map of recently resolved/previewed skills for empty `@` queries.
  const recentByTarget = new Map<string, RecentSkillRecord[]>();

  function recordRecentSkill(target: MentionItemTarget, record: RecentSkillRecord): void {
    const key = targetCacheKey(target);
    const existing = recentByTarget.get(key) ?? [];
    const prevMatch = existing.find(
      (item) => item.libraryId === record.libraryId && item.skillId === record.skillId,
    );
    const deduped = existing.filter(
      (item) => !(item.libraryId === record.libraryId && item.skillId === record.skillId),
    );
    deduped.unshift({
      libraryId: record.libraryId,
      skillId: record.skillId,
      title: record.title || prevMatch?.title || record.skillId,
      description: record.description || prevMatch?.description || "",
    });
    if (deduped.length > MAX_RECENT_PER_TARGET) {
      deduped.length = MAX_RECENT_PER_TARGET;
    }
    recentByTarget.delete(key);
    recentByTarget.set(key, deduped);

    while (recentByTarget.size > MAX_RECENT_TARGETS) {
      const oldest = recentByTarget.keys().next().value;
      if (oldest === undefined) break;
      recentByTarget.delete(oldest);
    }
  }

  function invalidate(options?: {
    libraryId?: string;
    threadId?: string;
    projectId?: string;
  }): void {
    if (!options || (!options.libraryId && !options.threadId && !options.projectId)) {
      recentByTarget.clear();
      return;
    }
    if (options.threadId) {
      recentByTarget.delete(`t:${options.threadId}`);
    }
    if (options.projectId) {
      recentByTarget.delete(`p:${options.projectId}`);
      // Threads under this project may inherit project binding changes, so clear thread buckets too.
      for (const key of [...recentByTarget.keys()]) {
        if (key.startsWith("t:")) recentByTarget.delete(key);
      }
    }
    if (options.libraryId) {
      for (const [key, list] of [...recentByTarget.entries()]) {
        const remaining = list.filter((item) => item.libraryId !== options.libraryId);
        if (remaining.length === 0) {
          recentByTarget.delete(key);
        } else {
          recentByTarget.set(key, remaining);
        }
      }
    }
  }

  function resolveSearchEntries(context: {
    threadId: string | null;
    projectId: string | null;
  }): { disabled: boolean; entries: ResolvedLibraryEntry[] } {
    const resolved = deps.store.resolveBinding({
      threadId: context.threadId,
      projectId: context.projectId,
    });

    if (resolved?.disabled) {
      return { disabled: true, entries: [] };
    }

    if (resolved && (resolved.entries.length > 0 || resolved.missingLibraryIds.length > 0)) {
      return { disabled: false, entries: resolved.entries };
    }

    // Unbound project/thread or projectless compose -> fall back to all registered libraries with their defaults.
    return { disabled: false, entries: resolveAllRegisteredEntries(deps.store) };
  }

  async function resolveEntryForMention(
    decoded: DecodedMentionItemId,
  ): Promise<ResolvedLibraryEntry> {
    if (decoded.target.kind === "global") {
      const lib = deps.store.getLibrary(decoded.libraryId);
      if (!lib) {
        throw new Error(`Skill library "${decoded.libraryId}" is no longer registered.`);
      }
      return mergeLibraryEntry(lib, { library: lib.id });
    }

    let threadId: string | null = null;
    let projectId: string | null = null;
    if (decoded.target.kind === "thread") {
      threadId = decoded.target.threadId;
      // Only fetch the thread's projectId when there is no explicit thread-level binding.
      if (!deps.store.getBinding({ kind: "thread", id: threadId })) {
        const lookup = await deps.getThreadProjectId(threadId);
        if (!lookup.ok) {
          throw new Error(
            "Could not verify thread binding for this skill mention; retry shortly.",
          );
        }
        projectId = lookup.projectId;
      }
    } else {
      projectId = decoded.target.projectId;
    }

    const resolved = deps.store.resolveBinding({ threadId, projectId });
    if (resolved?.disabled) {
      throw new Error(`Skill mentions are disabled for this ${decoded.target.kind}.`);
    }

    if (resolved && (resolved.entries.length > 0 || resolved.missingLibraryIds.length > 0)) {
      const match = resolved.entries.find((entry) => entry.library.id === decoded.libraryId);
      if (!match) {
        throw new Error(
          `Skill library "${decoded.libraryId}" is not bound to this ${decoded.target.kind}.`,
        );
      }
      return match;
    }

    const lib = deps.store.getLibrary(decoded.libraryId);
    if (!lib) {
      throw new Error(`Skill library "${decoded.libraryId}" is no longer registered.`);
    }
    return mergeLibraryEntry(lib, { library: lib.id });
  }

  const registration: PluginMentionProviderRegistration = {
    id: SKILL_MENTION_PROVIDER_ID,
    label: "Skills",
    triggers: ["@"],

    async search(ctx: PluginMentionSearchContext): Promise<PluginMentionItem[]> {
      if (ctx.experimental_signal.aborted) return [];

      if (ctx.threadId && ctx.projectId) {
        deps.rememberThreadProject?.(ctx.threadId, ctx.projectId);
      }

      const { disabled, entries: activeEntries } = resolveSearchEntries({
        threadId: ctx.threadId,
        projectId: ctx.projectId,
      });
      if (disabled || activeEntries.length === 0) {
        return [];
      }

      const target = resolveMentionTarget({
        threadId: ctx.threadId,
        projectId: ctx.projectId,
      });
      const showLibraryPrefix = activeEntries.length > 1;

      const trimmedQuery = ctx.query.trim();
      let targetEntries = activeEntries;
      let effectiveQuery = trimmedQuery;

      const prefixMatch = LIBRARY_PREFIX_RE.exec(trimmedQuery);
      if (prefixMatch) {
        const candidateLib = prefixMatch[1]!.toLowerCase();
        const matched = activeEntries.find((entry) => entry.library.id === candidateLib);
        if (matched) {
          targetEntries = [matched];
          effectiveQuery = prefixMatch[2]!.trim();
        }
      }

      if (effectiveQuery.length === 0) {
        const bucket = recentByTarget.get(targetCacheKey(target)) ?? [];
        const allowedByLib = new Map(targetEntries.map((entry) => [entry.library.id, entry]));
        const items: PluginMentionItem[] = [];
        const seen = new Set<string>();

        for (const rec of bucket) {
          const entry = allowedByLib.get(rec.libraryId);
          if (!entry) continue;
          if (!isSkillInScopes(rec.skillId, entry.scopes)) continue;
          const dedupeKey = `${rec.libraryId}\0${rec.skillId}`;
          if (seen.has(dedupeKey)) continue;
          seen.add(dedupeKey);
          items.push({
            id: encodeSkillMentionItemId(target, rec.libraryId, rec.skillId),
            title: rec.title,
            subtitle: buildMentionSubtitle(
              rec.libraryId,
              rec.skillId,
              rec.description,
              showLibraryPrefix,
            ),
            icon: "skill-crib/mark",
          });
          if (items.length >= MAX_SEARCH_RESULTS_TOTAL) return items;
        }

        if (!deps.catalog || ctx.experimental_signal.aborted) {
          return items;
        }

        const catalogBudget = AbortSignal.any([
          ctx.experimental_signal,
          AbortSignal.timeout(MENTION_SEARCH_BUDGET_MS),
        ]);
        const catalogSettled = await Promise.allSettled(
          targetEntries.map((entry) =>
            deps.catalog!.getCatalog({
              libraryId: entry.library.id,
              libraryPath: entry.library.path,
              scopes: entry.scopes,
              signal: catalogBudget,
            }),
          ),
        );
        if (ctx.experimental_signal.aborted) {
          return [];
        }

        const catalogLists: PluginMentionItem[][] = [];
        for (let i = 0; i < catalogSettled.length; i += 1) {
          const outcome = catalogSettled[i]!;
          if (outcome.status !== "fulfilled") continue;
          const snap = outcome.value;
          if (snap.skills.length === 0) continue;
          const mapped: PluginMentionItem[] = [];
          for (const skill of snap.skills) {
            const dedupeKey = `${snap.libraryId}\0${skill.id}`;
            if (seen.has(dedupeKey)) continue;
            seen.add(dedupeKey);
            mapped.push({
              id: encodeSkillMentionItemId(target, snap.libraryId, skill.id),
              title: skill.name || skill.id,
              subtitle: buildMentionSubtitle(
                snap.libraryId,
                skill.id,
                skill.description,
                showLibraryPrefix,
              ),
              icon: "skill-crib/mark",
            });
          }
          if (mapped.length > 0) {
            catalogLists.push(mapped);
          }
        }

        // Round-robin interleave across active libraries after recents.
        let round = 0;
        while (items.length < MAX_SEARCH_RESULTS_TOTAL) {
          let added = false;
          for (const list of catalogLists) {
            if (round < list.length) {
              items.push(list[round]!);
              added = true;
              if (items.length >= MAX_SEARCH_RESULTS_TOTAL) break;
            }
          }
          if (!added) break;
          round += 1;
        }

        return items;
      }

      const budgetSignal = AbortSignal.any([
        ctx.experimental_signal,
        AbortSignal.timeout(MENTION_SEARCH_BUDGET_MS),
      ]);

      const perLibraryLimit =
        targetEntries.length === 1
          ? Math.min(10, MAX_SEARCH_RESULTS_TOTAL)
          : Math.max(5, Math.ceil(MAX_SEARCH_RESULTS_TOTAL / targetEntries.length) + 2);

      const settled = await Promise.allSettled(
        targetEntries.map(async (entry) => {
          const raw = await deps.pool.callTool(
            toWorkerProfile(entry),
            "search_skills",
            { query: effectiveQuery, limit: perLibraryLimit },
            budgetSignal,
          );
          const parsed = parseSearchSkillsResult(raw);
          if (!parsed.ok) {
            return { entry, hits: [] as PluginMentionItem[] };
          }
          return {
            entry,
            hits: parsed.data.skills.map((hit) => ({
              id: encodeSkillMentionItemId(target, entry.library.id, hit.id),
              title: hit.name || hit.id,
              subtitle: buildMentionSubtitle(
                entry.library.id,
                hit.id,
                hit.description,
                showLibraryPrefix,
              ),
              icon: "skill-crib/mark",
            })),
          };
        }),
      );

      if (ctx.experimental_signal.aborted) {
        return [];
      }

      const lists: PluginMentionItem[][] = [];
      for (let i = 0; i < settled.length; i += 1) {
        const outcome = settled[i]!;
        if (outcome.status === "fulfilled") {
          if (outcome.value.hits.length > 0) {
            lists.push(outcome.value.hits);
          }
          continue;
        }
        const reason = outcome.reason;
        const isAbort =
          budgetSignal.aborted ||
          (reason instanceof WorkerError && (reason.kind === "aborted" || reason.kind === "timeout")) ||
          (reason instanceof Error && reason.name === "AbortError");
        if (!isAbort) {
          const libId = targetEntries[i]!.library.id;
          const msg = reason instanceof Error ? reason.message : String(reason);
          deps.log.warn(`[mention:search:${libId}] ${stripAbsolutePaths(msg)}`);
        }
      }

      if (lists.length === 0) return [];
      if (lists.length === 1) {
        return lists[0]!.slice(0, MAX_SEARCH_RESULTS_TOTAL);
      }

      // Interleave top hits across bound libraries so every library surfaces fairly.
      const combined: PluginMentionItem[] = [];
      let rank = 0;
      while (combined.length < MAX_SEARCH_RESULTS_TOTAL) {
        let addedAny = false;
        for (const list of lists) {
          if (rank < list.length) {
            combined.push(list[rank]!);
            addedAny = true;
            if (combined.length >= MAX_SEARCH_RESULTS_TOTAL) break;
          }
        }
        if (!addedAny) break;
        rank += 1;
      }
      return combined;
    },

    async resolve(itemId: string): Promise<{ context: string }> {
      const decoded = decodeSkillMentionItemId(itemId);
      if (!decoded) {
        throw new Error("Invalid skill mention identifier.");
      }

      const entry = await resolveEntryForMention(decoded);
      const profile = toWorkerProfile(entry);

      let rawResult;
      try {
        rawResult = await deps.pool.callTool(profile, "read_skill", {
          skill_id: decoded.skillId,
          mode: "auto",
        });
      } catch (error) {
        if (error instanceof CircuitOpenError || error instanceof WorkerError) {
          throw new Error(stripAbsolutePaths(error.message));
        }
        throw new Error(`Failed to read skill "${decoded.skillId}" from library "${decoded.libraryId}".`);
      }

      const parsed = parseReadSkillResult(rawResult);
      if (!parsed.ok) {
        throw new Error(
          `Could not resolve skill "${decoded.skillId}" in library "${decoded.libraryId}": ${stripAbsolutePaths(parsed.message)}`,
        );
      }

      const openTag = `<skill-crib-mention library="${escapeXmlAttribute(decoded.libraryId)}" skill_id="${escapeXmlAttribute(decoded.skillId)}" skill_bytes="${parsed.data.skill_bytes}">\n`;
      const closeTag = "\n</skill-crib-mention>";
      const resourcesSection = escapeClosingMentionTag(
        formatBoundedResourcesSection(parsed.data.resources),
      );
      const safeRawBody = escapeClosingMentionTag(parsed.data.content);
      const shortSkillId = compactText(decoded.skillId, 120);
      const truncationNotice = escapeClosingMentionTag(
        `\n\n[Truncated at 24 KiB for mention context. Use read_skill(skill_id=${JSON.stringify(shortSkillId)}, mode="outline") or pass section=... to read specific sections.]`,
      );

      const envelopeBytes =
        Buffer.byteLength(openTag, "utf8") +
        Buffer.byteLength(resourcesSection, "utf8") +
        Buffer.byteLength(closeTag, "utf8");

      let inner: string;
      if (envelopeBytes + Buffer.byteLength(safeRawBody, "utf8") <= MAX_MENTION_CONTENT_BYTES) {
        inner = `${safeRawBody}${resourcesSection}`;
      } else {
        const bodyBudget = Math.max(
          0,
          MAX_MENTION_CONTENT_BYTES - envelopeBytes - Buffer.byteLength(truncationNotice, "utf8"),
        );
        const { text: cappedBody } = truncateUtf8(safeRawBody, bodyBudget);
        inner = `${cappedBody}${truncationNotice}${resourcesSection}`;
      }

      const context = `${openTag}${inner}${closeTag}`;

      recordRecentSkill(decoded.target, {
        libraryId: decoded.libraryId,
        skillId: decoded.skillId,
        title: extractSkillTitle(parsed.data.content, decoded.skillId),
        description: "",
      });

      return { context };
    },
  };

  return {
    registration,
    recordRecentSkill,
    invalidate,
  };
}
