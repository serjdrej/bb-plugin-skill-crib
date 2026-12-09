import { createHash } from "node:crypto";
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

/**
 * Shared runtime contract and validation helpers for the `bb.host` skill mirror worker.
 * Imported by both `server.ts` and `host.ts` — must stay free of server-only or private imports.
 */

export const MIRROR_SCHEMA_VERSION = 1;
export const MIRROR_MAX_FILES = 2000;
export const MIRROR_MAX_UNCOMPRESSED_BYTES = 24 * 1024 * 1024;
export const MIRROR_MAX_ARCHIVE_BASE64_BYTES = 24 * 1024 * 1024;
export const MIRROR_MAX_REVISIONS_PER_SKILL = 2;

export const MIRROR_LIBRARY_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const MIRROR_SKILL_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,38}-[a-f0-9]{8}$/;
export const MIRROR_DIGEST_RE = /^[a-f0-9]{64}$/;

const FORBIDDEN_PATH_CHARS_RE = /[\p{C}]/u;
const WINDOWS_FORBIDDEN_CHARS_RE = /[<>:"|?*]/;
const WINDOWS_RESERVED_NAME_RE =
  /^(?:CON|PRN|AUX|NUL|COM[0-9\u00b2\u00b3\u00b9]|LPT[0-9\u00b2\u00b3\u00b9])(?:\s*\.|$)/i;

function hasLoneSurrogate(text: string): boolean {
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

/**
 * Validates one POSIX relative file path inside a mirrored skill bundle.
 * Returns `null` when valid, or a descriptive error reason when unsafe.
 */
export function validateBundleRelativePath(
  relPath: string,
  options?: { strictWindows?: boolean },
): string | null {
  if (typeof relPath !== "string" || relPath.length === 0) {
    return "Relative path must be non-empty";
  }
  if (relPath.length > 240) {
    return `Relative path exceeds 240 characters: ${relPath.slice(0, 40)}...`;
  }
  if (hasLoneSurrogate(relPath) || FORBIDDEN_PATH_CHARS_RE.test(relPath)) {
    return "Relative path contains forbidden control or surrogate characters";
  }
  if (relPath.startsWith("/") || relPath.endsWith("/") || relPath.includes("\\")) {
    return `Relative path must use normalized relative POSIX separators: ${relPath}`;
  }

  const segments = relPath.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      return `Relative path contains invalid segment: ${relPath}`;
    }
    if (segment.startsWith(".")) {
      return `Relative path must not contain dotted components: ${relPath}`;
    }
    if (options?.strictWindows) {
      if (WINDOWS_FORBIDDEN_CHARS_RE.test(segment)) {
        return `Path segment contains Windows-forbidden characters: ${segment}`;
      }
      if (segment.endsWith(".") || segment.endsWith(" ")) {
        return `Path segment ends with dot or space (invalid on Windows): ${segment}`;
      }
      if (WINDOWS_RESERVED_NAME_RE.test(segment)) {
        return `Path segment uses Windows reserved device name: ${segment}`;
      }
    }
  }
  return null;
}

/**
 * Builds a short, deterministic, collision-free, cross-platform directory key for `(libraryId, skillId)`.
 * The `-<8hex>` suffix guarantees uniqueness and avoids Windows reserved device names.
 */
export function buildMirrorSkillKey(libraryId: string, skillId: string): string {
  const leaf = skillId.split("/").filter(Boolean).pop() ?? "skill";
  const slug = leaf
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+|[-_]+$/g, "")
    .slice(0, 24);
  const safeSlug = slug.length > 0 ? slug : "skill";
  const hash = createHash("sha256")
    .update(`${libraryId}\0${skillId}`, "utf8")
    .digest("hex")
    .slice(0, 8);
  return `${safeSlug}-${hash}`;
}

export interface BundleDigestEntry {
  path: string;
  exec: boolean;
  sha256: string;
}

/** Deterministic SHA-256 tree digest across all mirrored files (path, exec bit, file SHA-256). */
export function computeBundleTreeDigest(entries: readonly BundleDigestEntry[]): string {
  const sorted = [...entries].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  const hasher = createHash("sha256");
  hasher.update("skill-crib-mirror-v1\n", "utf8");
  for (const entry of sorted) {
    hasher.update(`${entry.path}\0${entry.exec ? "1" : "0"}\0${entry.sha256}\n`, "utf8");
  }
  return hasher.digest("hex");
}

export const mirrorArchiveFileSchema = z
  .object({
    p: z.string().min(1).max(240),
    x: z.boolean(),
    b: z.string(),
  })
  .strict();

export const mirrorArchivePayloadSchema = z
  .object({
    v: z.literal(MIRROR_SCHEMA_VERSION),
    files: z.array(mirrorArchiveFileSchema).max(MIRROR_MAX_FILES),
  })
  .strict();

export type MirrorArchivePayload = z.infer<typeof mirrorArchivePayloadSchema>;

export const mirrorEntryStatusSchema = z
  .object({
    skillKey: z.string(),
    libraryId: z.string(),
    skillId: z.string(),
    digest: z.string(),
    revision: z.string(),
    path: z.string(),
    fileCount: z.number().int().nonnegative(),
    totalBytes: z.number().int().nonnegative(),
    createdAt: z.number(),
    lastUsedAt: z.number(),
  })
  .strict();

export type MirrorEntryStatus = z.infer<typeof mirrorEntryStatusSchema>;

export const skillCribHostContract = defineRpcContract({
  checkMirror: {
    experimental_description:
      "Check whether a content-addressed skill revision is already materialized on this host.",
    experimental_retryable: true,
    input: z
      .object({
        skillKey: z.string().regex(MIRROR_SKILL_KEY_RE),
        digest: z.string().regex(MIRROR_DIGEST_RE),
      })
      .strict(),
    output: z
      .object({
        exists: z.boolean(),
        path: z.string().nullable(),
        platform: z.string(),
        fileCount: z.number().int().nonnegative().nullable(),
        totalBytes: z.number().int().nonnegative().nullable(),
      })
      .strict(),
  },

  putMirror: {
    experimental_description:
      "Atomically materialize a gzip-compressed skill directory snapshot on this host and prune stale revisions.",
    input: z
      .object({
        skillKey: z.string().regex(MIRROR_SKILL_KEY_RE),
        libraryId: z.string().regex(MIRROR_LIBRARY_ID_RE),
        skillId: z.string().min(1).max(512),
        digest: z.string().regex(MIRROR_DIGEST_RE),
        fileCount: z.number().int().min(1).max(MIRROR_MAX_FILES),
        totalBytes: z.number().int().min(1).max(MIRROR_MAX_UNCOMPRESSED_BYTES),
        archiveGzipBase64: z.string().min(1).max(MIRROR_MAX_ARCHIVE_BASE64_BYTES),
      })
      .strict(),
    output: z
      .object({
        path: z.string(),
        platform: z.string(),
        reused: z.boolean(),
        fileCount: z.number().int().nonnegative(),
        totalBytes: z.number().int().nonnegative(),
        prunedRevisions: z.number().int().nonnegative(),
      })
      .strict(),
  },

  mirrorStatus: {
    experimental_description: "List materialized skill mirrors and disk usage on this host.",
    experimental_retryable: true,
    input: z.object({}).strict(),
    output: z
      .object({
        platform: z.string(),
        rootDir: z.string(),
        totalRevisions: z.number().int().nonnegative(),
        totalBytes: z.number().int().nonnegative(),
        entries: z.array(mirrorEntryStatusSchema),
      })
      .strict(),
  },

  clearMirrors: {
    experimental_description:
      "Remove mirrored skill revisions on this host (optionally filtered by libraryId or skillKey).",
    input: z
      .object({
        libraryId: z.string().regex(MIRROR_LIBRARY_ID_RE).nullable().optional(),
        skillKey: z.string().regex(MIRROR_SKILL_KEY_RE).nullable().optional(),
      })
      .strict(),
    output: z
      .object({
        removedRevisions: z.number().int().nonnegative(),
        skippedBusy: z.number().int().nonnegative(),
        freedBytes: z.number().int().nonnegative(),
      })
      .strict(),
  },
});

export type SkillCribHostContract = typeof skillCribHostContract;
