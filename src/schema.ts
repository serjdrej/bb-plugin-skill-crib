import { isAbsolute } from "node:path";
import { z } from "zod";

export const PLUGIN_VERSION = "0.1.2";
export const LIBRARY_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const MAX_INSTRUCTIONS_NOTE_CHARS = 300;
export const SKILL_CRIB_TOOL_NAMES = [
  "search_skills",
  "read_skill",
  "read_skill_resource",
] as const;

export type SkillCribToolName = (typeof SKILL_CRIB_TOOL_NAMES)[number];

const FORBIDDEN_UNICODE_RE = /[\p{C}\p{Zl}\p{Zp}]/u;
const SKILL_ID_PATTERN =
  // eslint-disable-next-line no-control-regex
  /^(?!\/)(?![A-Za-z]:)(?!.*\\)(?!.*(?:^|\/)\.\.(?:\/|$))[^\x00-\x1F\x7F]+$/;
const WINDOWS_ABSOLUTE_RE = /^[A-Za-z]:[\\/]|^\\\\[^\\]/;

/** True when a JS UTF-16 string contains any unpaired surrogate (Unicode category Cs). */
export function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/** True when text contains control, format, private-use, line/paragraph separator, or lone surrogate chars. */
export function hasForbiddenControlChar(text: string): boolean {
  return hasLoneSurrogate(text) || FORBIDDEN_UNICODE_RE.test(text);
}

/** Count Unicode scalar values (matches Python `len(str)`). */
export function scalarLength(text: string): number {
  let count = 0;
  for (const _ of text) {
    count += 1;
  }
  return count;
}

/** Matches `skill_crib.catalog.is_valid_scope`. */
export function isValidScope(scope: string): boolean {
  if (typeof scope !== "string" || scope.length === 0 || scope === ".") {
    return false;
  }
  if (hasForbiddenControlChar(scope)) {
    return false;
  }
  if (!SKILL_ID_PATTERN.test(scope)) {
    return false;
  }
  if (scope.normalize("NFC") !== scope) {
    return false;
  }
  for (const segment of scope.split("/")) {
    if (segment === "" || segment === "." || segment === "..") {
      return false;
    }
  }
  return true;
}

/** Validates and deduplicates scopes in first-use order. Rejects empty arrays. */
export function normalizeScopes(scopes: readonly string[]): string[] {
  if (!Array.isArray(scopes) || scopes.length === 0) {
    throw new Error("Scopes must be a non-empty list of NFC skill-id prefixes.");
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of scopes) {
    if (!isValidScope(raw)) {
      throw new Error(
        `Invalid scope ${JSON.stringify(raw)}: must be a non-empty NFC relative POSIX skill-id prefix without ".", "..", backslashes, or control characters.`,
      );
    }
    if (!seen.has(raw)) {
      seen.add(raw);
      normalized.push(raw);
    }
  }
  return normalized;
}

/** Matches `skill_crib.protocol.validate_instructions_note`. */
export function validateInstructionsNote(note: string): string {
  if (typeof note !== "string") {
    throw new Error("Instructions note must be a string.");
  }
  if (hasForbiddenControlChar(note)) {
    throw new Error(
      "Instructions note must be single-line text without control, format, or surrogate characters.",
    );
  }
  const cleaned = note.trim();
  const len = scalarLength(cleaned);
  if (len < 1 || len > MAX_INSTRUCTIONS_NOTE_CHARS) {
    throw new Error(
      `Instructions note must be between 1 and ${MAX_INSTRUCTIONS_NOTE_CHARS} characters after trimming.`,
    );
  }
  return cleaned;
}

export function isValidAbsolutePath(value: string): boolean {
  if (typeof value !== "string" || value.length === 0) return false;
  if (value.includes("\0") || hasLoneSurrogate(value)) return false;
  return isAbsolute(value) || WINDOWS_ABSOLUTE_RE.test(value);
}

export function isValidLexiconSelection(value: string): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed !== value) return false;
  if (value.startsWith("-")) return false;
  if (value.includes("\0") || hasForbiddenControlChar(value)) return false;
  return true;
}

const PATH_REDACTION_RE =
  /https?:\/\/[^\s"'`)\]},;]+|file:\/\/[^\s"'`)\]},;]+|\\\\[^\\\s"'`)\]},;]+(?:\\[^\s"'`)\]},;]+)+|[A-Za-z]:[\\/][^\s"'`)\]},;]*|(^|[\s"'`([{:;,=])\/[^\s"'`)\]},;]+/g;

/**
 * Redacts absolute filesystem paths (POSIX, file://, Windows drive with / or \, UNC)
 * while preserving relative skill IDs (e.g. `core/api`) and `http(s)://` URLs.
 */
export function stripAbsolutePaths(text: string): string {
  return text.replace(PATH_REDACTION_RE, (match, prefix?: string) => {
    if (match.startsWith("http://") || match.startsWith("https://")) {
      return match;
    }
    if (prefix !== undefined) {
      return `${prefix}<path>`;
    }
    return "<path>";
  });
}

export function normalizeLexicons(lexicons: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of lexicons) {
    if (!isValidLexiconSelection(item)) {
      throw new Error(
        `Invalid lexicon selection ${JSON.stringify(item)}: expected a language tag or .json path without control characters.`,
      );
    }
    if (!seen.has(item)) {
      seen.add(item);
      result.push(item);
    }
  }
  return result;
}

export function suggestLibrarySlug(input: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[-_]+$/, "")
    .slice(0, 64)
    .replace(/[-_]+$/, "");
  return cleaned.length > 0 ? cleaned : "library";
}

// ---------------------------------------------------------------------------
// Persisted domain schemas (validated at KV & CLI boundaries)
// ---------------------------------------------------------------------------

export const libraryIdSchema = z
  .string()
  .regex(
    LIBRARY_ID_PATTERN,
    "Library id must match ^[a-z0-9][a-z0-9_-]{0,63}$",
  );

export const absolutePathSchema = z
  .string()
  .refine(isValidAbsolutePath, "Expected a non-empty absolute path without NUL or lone surrogates");

export const scopeSchema = z
  .string()
  .refine(isValidScope, "Invalid scope: expected a non-empty NFC skill-id prefix");

export const scopesArraySchema = z
  .array(scopeSchema)
  .min(1, "Scopes list cannot be empty; omit scopes to expose the whole library")
  .transform((items) => normalizeScopes(items));

export const lexiconsArraySchema = z
  .array(
    z
      .string()
      .refine(
        isValidLexiconSelection,
        "Invalid lexicon selection: expected a language tag or .json file path",
      ),
  )
  .transform((items) => normalizeLexicons(items));

export const instructionsNoteSchema = z
  .string()
  .refine((val) => {
    try {
      validateInstructionsNote(val);
      return true;
    } catch {
      return false;
    }
  }, `Instructions note must be single-line text (1..${MAX_INSTRUCTIONS_NOTE_CHARS} chars) without control characters`)
  .transform((val) => validateInstructionsNote(val));

export const defaultAccessModeSchema = z.enum(["explicit", "all"]);
export type DefaultAccessMode = z.infer<typeof defaultAccessModeSchema>;

export const defaultAccessConfigSchema = z
  .object({
    mode: defaultAccessModeSchema,
  })
  .strict();

export type DefaultAccessConfig = z.infer<typeof defaultAccessConfigSchema>;

export const libraryConfigSchema = z
  .object({
    id: libraryIdSchema,
    path: absolutePathSchema,
    hostId: z.string().min(1).nullable().optional(),
    description: z
      .string()
      .max(240)
      .refine((v) => !hasForbiddenControlChar(v), "Description cannot contain control characters")
      .optional(),
    defaultScopes: scopesArraySchema.optional(),
    defaultAliases: absolutePathSchema.nullable().optional(),
    defaultLexicons: lexiconsArraySchema.optional(),
    defaultInstructionsNote: instructionsNoteSchema.nullable().optional(),
    defaultExposeSkillRoot: z.boolean().optional(),
    sourcesPath: absolutePathSchema.nullable().optional(),
  })
  .strict();

export type LibraryConfig = z.infer<typeof libraryConfigSchema>;

export const libraryBindingEntrySchema = z
  .object({
    library: libraryIdSchema,
    /** Explicit scopes list, `null` to clear library defaultScopes, or `undefined` to inherit defaultScopes. */
    scopes: scopesArraySchema.nullable().optional(),
    /** Explicit aliases file path, `null` to clear library defaultAliases, or `undefined` to inherit defaultAliases. */
    aliases: absolutePathSchema.nullable().optional(),
    /** Explicit lexicon selections, `null` to clear library defaultLexicons, or `undefined` to inherit defaultLexicons. */
    lexicons: lexiconsArraySchema.nullable().optional(),
    /** Explicit note, `null` to clear library defaultInstructionsNote, or `undefined` to inherit. */
    instructionsNote: instructionsNoteSchema.nullable().optional(),
    /** Opt-in to expose skill_root directly on same host or lazily mirrored onto remote hosts via bb.host. */
    exposeSkillRoot: z.boolean().optional(),
  })
  .strict();

export type LibraryBindingEntry = z.infer<typeof libraryBindingEntrySchema>;

export const bindingConfigSchema = z
  .object({
    entries: z.array(libraryBindingEntrySchema),
    disabled: z.boolean().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < value.entries.length; i += 1) {
      const lib = value.entries[i]!.library;
      if (seen.has(lib)) {
        ctx.addIssue({
          code: "custom",
          path: ["entries", i, "library"],
          message: `Duplicate library binding ${JSON.stringify(lib)}`,
        });
      }
      seen.add(lib);
    }
    if (!value.disabled && value.entries.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["entries"],
        message: "Binding must contain at least one library entry unless disabled is true",
      });
    }
  });

export type BindingConfig = z.infer<typeof bindingConfigSchema>;

// ---------------------------------------------------------------------------
// Plugin runtime settings
// ---------------------------------------------------------------------------

export interface PluginRuntimeSettings {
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
}

export const DEFAULT_RUNTIME_SETTINGS: PluginRuntimeSettings = {
  command: "uvx",
  packageSpec: "skill-crib>=0.2.2,<0.3",
  requestTimeoutMs: 15_000,
  startupTimeoutMs: 25_000,
  workerIdleTtlMs: 600_000,
  maxWorkers: 8,
  stateHome: "",
  driftCheckEnabled: false,
  driftCheckIntervalHours: 24,
  driftCheckNotify: true,
  driftCheckTimeoutMs: 180_000,
  remoteMirrorEnabled: true,
  remoteMirrorMaxMb: 16,
  remoteMirrorTimeoutMs: 30_000,
};

// ---------------------------------------------------------------------------
// Agent tool schemas (Zod 4 for registerTool + flat JSON schemas for configure)
// ---------------------------------------------------------------------------

export const TOOL_DESCRIPTIONS: Record<SkillCribToolName, string> = {
  search_skills:
    "Find skills by words that describe the task. Search matches names and descriptions, and uses indexed aliases and content when current. Best matches come first, 10 by default, up to 100. Each result has its id, name, description and size in bytes; use the size to choose between reading the whole skill and its outline first. Also returns the ids of skills that cannot be served. An empty list means no word matched: retry with the words the skill itself would use.",
  read_skill:
    'Read one skill by the id search_skills returned. By default a small skill comes back whole; a large one with headings comes back as its outline when that is smaller, every heading with its size, after a first line saying so. Pass mode="full" for the whole body, mode="outline" for the outline, or section=<a heading, or an outline line as given> for one part; outline and section together are an error. Except for a section reply, the result also lists the skill\'s files for read_skill_resource and counts the test files left out of that list; those can still be read by their exact path.',
  read_skill_resource:
    'Read one file of a skill by the skill\'s id and the file\'s path relative to the skill, as read_skill lists it. Returns its text. For a Markdown file only, mode="outline" returns its headings with sizes and section=<heading> returns one part. A path that leaves the skill, or names a file or folder whose name starts with a dot, is refused.',
};

export const searchSkillsZodSchema = z
  .object({
    library: z.string().min(1).optional(),
    query: z.string(),
    limit: z.number().int().optional(),
  })
  .strict();

export const readSkillZodSchema = z
  .object({
    library: z.string().min(1).optional(),
    skill_id: z.string().min(1),
    mode: z.enum(["full", "outline", "auto"]).optional(),
    section: z.string().min(1).optional(),
  })
  .strict();

export const readSkillResourceZodSchema = z
  .object({
    library: z.string().min(1).optional(),
    skill_id: z.string().min(1),
    relative_path: z.string().min(1),
    mode: z.enum(["full", "outline"]).optional(),
    section: z.string().min(1).optional(),
  })
  .strict();

export type SearchSkillsParams = z.infer<typeof searchSkillsZodSchema>;
export type ReadSkillParams = z.infer<typeof readSkillZodSchema>;
export type ReadSkillResourceParams = z.infer<typeof readSkillResourceZodSchema>;

const CANONICAL_TOOL_JSON_SCHEMAS: Record<
  SkillCribToolName,
  { required: readonly string[]; properties: Record<string, Record<string, unknown>> }
> = {
  search_skills: {
    required: ["query"],
    properties: {
      query: {
        type: "string",
        description:
          "Words that describe the skill you are looking for: a topic, a task or a domain. Search matches skill names and descriptions. A current index also matches aliases and skill body content.",
      },
      limit: {
        type: "integer",
        default: 10,
        description:
          "The most skills to return: a whole number from 1 to 100. Default 10. A number outside that range is refused.",
      },
    },
  },
  read_skill: {
    required: ["skill_id"],
    properties: {
      skill_id: {
        type: "string",
        minLength: 1,
        description:
          "The id of the skill, exactly as search_skills returned it: the skill's directory relative to the library root, for example skills/example-skill.",
      },
      mode: {
        type: "string",
        enum: ["full", "outline", "auto"],
        default: "auto",
        description:
          "How much of the skill to return. full: the whole body. outline: only the headings, to find the section you need. auto (the default): the outline when the body is over 4096 bytes, has headings, and the framed outline is strictly smaller than the body in UTF-8 bytes, the whole body otherwise. outline cannot be combined with section.",
      },
      section: {
        type: "string",
        minLength: 1,
        description:
          "The heading of one section of the skill to return, as the outline lists it. Cannot be combined with mode outline.",
      },
    },
  },
  read_skill_resource: {
    required: ["skill_id", "relative_path"],
    properties: {
      skill_id: {
        type: "string",
        minLength: 1,
        description:
          "The id of the skill that holds the file, exactly as search_skills returned it, for example skills/example-skill.",
      },
      relative_path: {
        type: "string",
        minLength: 1,
        description:
          "The file to read, as a path inside the skill's directory, written with forward slashes, for example reference/guide.md. A path that leaves the skill's directory is refused.",
      },
      mode: {
        type: "string",
        enum: ["full", "outline"],
        default: "full",
        description:
          "full (the default) returns the whole file. outline returns the headings of a Markdown file. outline cannot be combined with section.",
      },
      section: {
        type: "string",
        minLength: 1,
        description:
          "The heading of one Markdown section of the file to return, as its outline lists it. Only for Markdown files; cannot be combined with mode outline.",
      },
    },
  },
};

/**
 * Builds flat JSON Schema overrides (no `$ref`) for `bb.agents.configure`.
 * - Single library: hides `library` completely for 100% parity with skill-crib.
 * - Multiple libraries: exposes `library` as a required enum of the bound library IDs.
 */
export function buildAdvertisedToolParameters(
  toolName: SkillCribToolName,
  boundLibraryIds: readonly string[],
): Record<string, unknown> {
  const base = CANONICAL_TOOL_JSON_SCHEMAS[toolName];
  if (boundLibraryIds.length <= 1) {
    return {
      type: "object",
      additionalProperties: false,
      required: [...base.required],
      properties: structuredClone(base.properties),
    };
  }
  return {
    type: "object",
    additionalProperties: false,
    required: ["library", ...base.required],
    properties: {
      library: {
        type: "string",
        enum: [...boundLibraryIds],
        description:
          "The bound skill library to query. Required because multiple libraries are bound to this session.",
      },
      ...structuredClone(base.properties),
    },
  };
}
