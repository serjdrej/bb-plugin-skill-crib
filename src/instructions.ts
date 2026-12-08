import type { ResolvedBinding, ResolvedLibraryEntry } from "./store.js";

/** Exact base instruction text from skill-crib v0.2.1 (`src/skill_crib/protocol.py`). */
export const SKILL_CRIB_BASE_INSTRUCTIONS =
  "skill-crib serves a read-only library of skills. Before a task a skill might cover, " +
  "call search_skills with a few words about the task. Read the best match with read_skill: " +
  "a long skill arrives as an outline when that is smaller than the body, so pass " +
  'section="<heading>" for one part or mode="full" for all of it. The files that belong ' +
  "to a skill are listed under resources; read one with read_skill_resource. " +
  "Nothing here writes to the library or runs a file.";

const MAX_INSTRUCTIONS_CHARS = 32_000;

function formatSingleLibraryInstructions(entry: ResolvedLibraryEntry): string {
  const parts = [SKILL_CRIB_BASE_INSTRUCTIONS];
  if (entry.scopes && entry.scopes.length > 0) {
    parts.push(`Active scopes: ${entry.scopes.join(", ")}.`);
  }
  if (entry.instructionsNote) {
    parts.push(entry.instructionsNote);
  }
  return parts.join(" ");
}

function formatMultiLibraryInstructions(entries: readonly ResolvedLibraryEntry[]): string {
  const lines: string[] = [
    SKILL_CRIB_BASE_INSTRUCTIONS,
    "Multiple skill libraries are bound to this session; pass the required `library` parameter on every search_skills, read_skill, and read_skill_resource call:",
  ];

  for (const entry of entries) {
    const segments: string[] = [`- ${entry.library.id}`];
    if (entry.library.description) {
      segments.push(`— ${entry.library.description}`);
    }
    if (entry.scopes && entry.scopes.length > 0) {
      segments.push(`(active scopes: ${entry.scopes.join(", ")})`);
    }
    let line = segments.join(" ");
    if (entry.instructionsNote) {
      line += line.endsWith(".")
        ? ` ${entry.instructionsNote}`
        : `. ${entry.instructionsNote}`;
    }
    lines.push(line);
  }

  const combined = lines.join("\n");
  return combined.length <= MAX_INSTRUCTIONS_CHARS
    ? combined
    : combined.slice(0, MAX_INSTRUCTIONS_CHARS);
}

/**
 * Synchronous instruction builder for `bb.agents.contributeInstructions`.
 * Returns `null` when unbound or disabled (zero token overhead).
 */
export function buildDynamicInstructions(resolved: ResolvedBinding | null): string | null {
  if (!resolved || resolved.disabled || resolved.entries.length === 0) {
    return null;
  }
  if (resolved.entries.length === 1) {
    return formatSingleLibraryInstructions(resolved.entries[0]!);
  }
  return formatMultiLibraryInstructions(resolved.entries);
}
