import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { join, sep } from "node:path";
import { gzipSync } from "node:zlib";
import {
  MIRROR_MAX_ARCHIVE_BASE64_BYTES,
  MIRROR_MAX_FILES,
  MIRROR_MAX_UNCOMPRESSED_BYTES,
  MIRROR_SCHEMA_VERSION,
  computeBundleTreeDigest,
  validateBundleRelativePath,
  type MirrorArchivePayload,
} from "./host-contract.js";

const SKIPPED_DIR_NAMES = new Set(["__pycache__"]);
const MAX_WALK_DEPTH = 32;

export interface ScannedSkillFile {
  path: string;
  exec: boolean;
  size: number;
  sha256: string;
  content: Buffer;
}

export interface ScannedSkillTree {
  digest: string;
  fileCount: number;
  totalBytes: number;
  files: ScannedSkillFile[];
  skippedSymlinks: number;
  skippedInnerSkills: number;
}

export class SkillBundleLimitError extends Error {
  readonly code: "too_large" | "too_many_files" | "invalid_root" | "invalid_path";

  constructor(
    code: "too_large" | "too_many_files" | "invalid_root" | "invalid_path",
    message: string,
  ) {
    super(message);
    this.name = "SkillBundleLimitError";
    this.code = code;
  }
}

function readRegularFileNoFollow(filePath: string, remainingBudget: number): {
  content: Buffer;
  size: number;
  exec: boolean;
} | null {
  let fd: number | null = null;
  try {
    const preStat = lstatSync(filePath);
    if (preStat.isSymbolicLink()) return null;
    const flags =
      fsConstants.O_RDONLY |
      (fsConstants.O_NOFOLLOW ?? 0) |
      (fsConstants.O_NONBLOCK ?? 0);
    fd = openSync(filePath, flags);
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    if (st.size > remainingBudget) {
      throw new SkillBundleLimitError(
        "too_large",
        `Skill directory exceeds remote mirror size limit (${st.size} bytes needed, ${remainingBudget} bytes remaining).`,
      );
    }
    const content = readFileSync(fd);
    if (content.byteLength > remainingBudget) {
      throw new SkillBundleLimitError(
        "too_large",
        "Skill directory exceeds remote mirror size limit.",
      );
    }
    const exec = process.platform !== "win32" && (st.mode & 0o111) !== 0;
    return { content, size: content.byteLength, exec };
  } catch (error) {
    if (error instanceof SkillBundleLimitError) throw error;
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ELOOP" || code === "EMLINK" || code === "ENOENT") {
      return null;
    }
    throw error;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

/**
 * Strictly read-only scan of one skill directory for cross-host mirroring.
 * Respects `skill-crib`'s servable-tree boundaries:
 * - Skips all symlinks (never traverses outside the skill root).
 * - Skips dotted entries (`.git`, `.env`, `.DS_Store`, etc.) and `__pycache__`.
 * - Skips nested inner skill directories (subdirectories containing a direct `SKILL.md`).
 * - Enforces file count and uncompressed byte limits before buffering content.
 */
export function scanSkillTree(
  serverSkillRoot: string,
  options?: { maxBytes?: number; maxFiles?: number },
): ScannedSkillTree {
  const maxBytes = Math.min(
    Math.max(1, options?.maxBytes ?? MIRROR_MAX_UNCOMPRESSED_BYTES),
    MIRROR_MAX_UNCOMPRESSED_BYTES,
  );
  const maxFiles = Math.min(
    Math.max(1, options?.maxFiles ?? MIRROR_MAX_FILES),
    MIRROR_MAX_FILES,
  );

  let resolvedRoot: string;
  try {
    resolvedRoot = realpathSync(serverSkillRoot);
    const rootStat = lstatSync(resolvedRoot);
    if (!rootStat.isDirectory()) {
      throw new SkillBundleLimitError("invalid_root", "Skill root is not a directory.");
    }
  } catch (error) {
    if (error instanceof SkillBundleLimitError) throw error;
    throw new SkillBundleLimitError(
      "invalid_root",
      "Skill root directory could not be inspected.",
    );
  }

  const files: ScannedSkillFile[] = [];
  let totalBytes = 0;
  let skippedSymlinks = 0;
  let skippedInnerSkills = 0;

  const resolvedRootPrefix = resolvedRoot.endsWith(sep) ? resolvedRoot : `${resolvedRoot}${sep}`;

  function walk(absDir: string, relPrefix: string, depth: number): void {
    if (depth > MAX_WALK_DEPTH) {
      throw new SkillBundleLimitError(
        "invalid_path",
        `Skill directory nesting exceeds maximum depth of ${MAX_WALK_DEPTH}.`,
      );
    }

    const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );

    if (depth > 0) {
      const hasInnerSkillMd = entries.some((entry) => entry.name === "SKILL.md");
      if (hasInnerSkillMd) {
        skippedInnerSkills += 1;
        return;
      }
    }

    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (entry.isSymbolicLink()) {
        skippedSymlinks += 1;
        continue;
      }

      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const absPath = join(absDir, entry.name);

      // Resolve file type reliably even on filesystems that return DT_UNKNOWN.
      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      if (!isDir && !isFile) {
        try {
          const st = lstatSync(absPath);
          if (st.isSymbolicLink()) {
            skippedSymlinks += 1;
            continue;
          }
          isDir = st.isDirectory();
          isFile = st.isFile();
        } catch {
          continue;
        }
      }

      if (isDir) {
        if (SKIPPED_DIR_NAMES.has(entry.name)) continue;
        // Guard against TOCTOU symlink swaps and Windows directory junctions escaping resolvedRoot.
        let realChild: string;
        try {
          const dirStat = lstatSync(absPath);
          if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
            skippedSymlinks += 1;
            continue;
          }
          realChild = realpathSync(absPath);
        } catch {
          continue;
        }
        if (!realChild.startsWith(resolvedRootPrefix)) {
          skippedSymlinks += 1;
          continue;
        }
        walk(realChild, relPath, depth + 1);
        continue;
      }

      if (!isFile) continue;

      const pathError = validateBundleRelativePath(relPath);
      if (pathError) {
        throw new SkillBundleLimitError("invalid_path", pathError);
      }

      if (files.length >= maxFiles) {
        throw new SkillBundleLimitError(
          "too_many_files",
          `Skill directory exceeds remote mirror limit of ${maxFiles} files.`,
        );
      }

      const fileData = readRegularFileNoFollow(absPath, maxBytes - totalBytes);
      if (!fileData) {
        skippedSymlinks += 1;
        continue;
      }

      totalBytes += fileData.size;
      const sha256 = createHash("sha256").update(fileData.content).digest("hex");
      files.push({
        path: relPath,
        exec: fileData.exec,
        size: fileData.size,
        sha256,
        content: fileData.content,
      });
    }
  }

  walk(resolvedRoot, "", 0);

  if (files.length === 0) {
    throw new SkillBundleLimitError("invalid_root", "Skill directory contains no mirrorable files.");
  }

  const digest = computeBundleTreeDigest(files);
  return {
    digest,
    fileCount: files.length,
    totalBytes,
    files,
    skippedSymlinks,
    skippedInnerSkills,
  };
}

/** Packs a scanned skill tree into one gzipped base64 JSON bundle bounded under BB's host RPC cap. */
export function packSkillBundle(scanned: ScannedSkillTree): {
  archiveGzipBase64: string;
  compressedBytes: number;
} {
  const payload: MirrorArchivePayload = {
    v: MIRROR_SCHEMA_VERSION,
    files: scanned.files.map((file) => ({
      p: file.path,
      x: file.exec,
      b: file.content.toString("base64"),
    })),
  };
  const jsonBuf = Buffer.from(JSON.stringify(payload), "utf8");
  const compressed = gzipSync(jsonBuf, { level: 6 });
  const archiveGzipBase64 = compressed.toString("base64");
  if (archiveGzipBase64.length > MIRROR_MAX_ARCHIVE_BASE64_BYTES) {
    throw new SkillBundleLimitError(
      "too_large",
      `Compressed skill archive (${archiveGzipBase64.length} base64 bytes) exceeds transport limit.`,
    );
  }
  return {
    archiveGzipBase64,
    compressedBytes: compressed.byteLength,
  };
}
