import { stripAbsolutePaths } from "./schema.js";
import type { WorkerToolCallResult } from "./worker.js";

export interface SearchSkillHit {
  id: string;
  name: string;
  description: string;
  skill_bytes: number;
}

export interface SearchSkillsPayload {
  skills: SearchSkillHit[];
  unavailable_skill_ids: string[];
}

export interface ReadSkillResourceEntry {
  relative_path: string;
  size_bytes: number;
}

export interface ReadSkillPayload {
  id: string;
  content: string;
  skill_bytes: number;
  unavailable_paths: string[];
  resources: ReadSkillResourceEntry[] | null;
  hidden_test_files: number | null;
  skill_root: string | null;
}

export interface ReadSkillResourcePayload {
  content: string;
}

export type ParsedToolResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: string; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toNonNegativeInt(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.trunc(value));
}

/**
 * Extracts a clean display title from skill Markdown or a `skill-crib` outline:
 * - ignores lines inside fenced code blocks (matching `skill-crib`'s parser)
 * - requires column-0 `#` heading
 * - strips trailing outline byte-size suffix ` [123 B]`
 */
export function extractSkillTitle(content: string, fallbackSkillId: string): string {
  const lines = content.split(/\r\n|\n|\r/);
  let fence: string | null = null;
  for (const line of lines) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch) {
      const run = fenceMatch[1]!;
      const rest = fenceMatch[2] ?? "";
      if (fence === null) {
        fence = run;
      } else if (run[0] === fence[0] && run.length >= fence.length && rest.trim() === "") {
        fence = null;
      }
      continue;
    }
    if (fence !== null) continue;
    const headingMatch = /^#{1,6} (.+)$/.exec(line);
    if (headingMatch) {
      const cleaned = headingMatch[1]!.trim().replace(/ \[\d+ B\]$/, "").trim();
      if (cleaned.length > 0) return cleaned;
    }
  }
  return fallbackSkillId.split("/").pop() || fallbackSkillId;
}

function parseRawToolJson(
  result: WorkerToolCallResult,
): { ok: true; value: unknown } | { ok: false; code: string; message: string } {
  const text = result.content[0]?.text ?? "";
  let parsed: unknown = null;
  try {
    parsed = text.length > 0 ? JSON.parse(text) : null;
  } catch {
    if (result.isError) {
      return {
        ok: false,
        code: "tool_error",
        message: stripAbsolutePaths(text.trim() || "skill-crib tool call failed"),
      };
    }
    return {
      ok: false,
      code: "invalid_payload",
      message: "skill-crib returned non-JSON tool output",
    };
  }

  if (result.isError) {
    if (isRecord(parsed)) {
      const code = typeof parsed.code === "string" && parsed.code.length > 0 ? parsed.code : "tool_error";
      const message =
        typeof parsed.message === "string" && parsed.message.length > 0
          ? stripAbsolutePaths(parsed.message)
          : "skill-crib tool call failed";
      return { ok: false, code, message };
    }
    return {
      ok: false,
      code: "tool_error",
      message: stripAbsolutePaths(text.trim() || "skill-crib tool call failed"),
    };
  }

  return { ok: true, value: parsed };
}

export function parseSearchSkillsResult(
  result: WorkerToolCallResult,
): ParsedToolResult<SearchSkillsPayload> {
  const raw = parseRawToolJson(result);
  if (!raw.ok) return raw;
  if (!isRecord(raw.value) || !Array.isArray(raw.value.skills)) {
    return { ok: false, code: "invalid_payload", message: "Unexpected search_skills response shape" };
  }

  const skills: SearchSkillHit[] = [];
  for (const item of raw.value.skills) {
    if (!isRecord(item)) continue;
    if (typeof item.id !== "string" || item.id.length === 0) continue;
    skills.push({
      id: item.id,
      name: typeof item.name === "string" ? item.name : item.id,
      description: typeof item.description === "string" ? item.description : "",
      skill_bytes: toNonNegativeInt(item.skill_bytes, 0),
    });
  }

  const unavailable = Array.isArray(raw.value.unavailable_skill_ids)
    ? raw.value.unavailable_skill_ids.filter((v): v is string => typeof v === "string")
    : [];

  return {
    ok: true,
    data: {
      skills,
      unavailable_skill_ids: unavailable,
    },
  };
}

export function parseReadSkillResult(
  result: WorkerToolCallResult,
): ParsedToolResult<ReadSkillPayload> {
  const raw = parseRawToolJson(result);
  if (!raw.ok) return raw;
  if (!isRecord(raw.value) || typeof raw.value.content !== "string") {
    return { ok: false, code: "invalid_payload", message: "Unexpected read_skill response shape" };
  }

  let resources: ReadSkillResourceEntry[] | null = null;
  if (Array.isArray(raw.value.resources)) {
    resources = [];
    for (const item of raw.value.resources) {
      if (!isRecord(item) || typeof item.relative_path !== "string") continue;
      resources.push({
        relative_path: item.relative_path,
        size_bytes: toNonNegativeInt(item.size_bytes, 0),
      });
    }
  }

  const unavailablePaths = Array.isArray(raw.value.unavailable_paths)
    ? raw.value.unavailable_paths.filter((v): v is string => typeof v === "string")
    : [];

  return {
    ok: true,
    data: {
      id: typeof raw.value.id === "string" ? raw.value.id : "",
      content: raw.value.content,
      skill_bytes: toNonNegativeInt(
        raw.value.skill_bytes,
        Buffer.byteLength(raw.value.content, "utf8"),
      ),
      unavailable_paths: unavailablePaths,
      resources,
      hidden_test_files:
        typeof raw.value.hidden_test_files === "number" && Number.isFinite(raw.value.hidden_test_files)
          ? Math.max(0, Math.trunc(raw.value.hidden_test_files))
          : null,
      skill_root: typeof raw.value.skill_root === "string" ? raw.value.skill_root : null,
    },
  };
}

export function parseReadSkillResourceResult(
  result: WorkerToolCallResult,
): ParsedToolResult<ReadSkillResourcePayload> {
  const raw = parseRawToolJson(result);
  if (!raw.ok) return raw;
  if (!isRecord(raw.value) || typeof raw.value.content !== "string") {
    return {
      ok: false,
      code: "invalid_payload",
      message: "Unexpected read_skill_resource response shape",
    };
  }
  return {
    ok: true,
    data: { content: raw.value.content },
  };
}
