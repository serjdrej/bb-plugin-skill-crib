import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { gunzipSync } from "node:zlib";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { z } from "zod";
import {
  MIRROR_DIGEST_RE,
  MIRROR_LIBRARY_ID_RE,
  MIRROR_MAX_FILES,
  MIRROR_MAX_REVISIONS_PER_SKILL,
  MIRROR_MAX_UNCOMPRESSED_BYTES,
  MIRROR_SCHEMA_VERSION,
  MIRROR_SKILL_KEY_RE,
  computeBundleTreeDigest,
  mirrorArchivePayloadSchema,
  skillCribHostContract,
  validateBundleRelativePath,
  type BundleDigestEntry,
  type MirrorEntryStatus,
} from "./src/host-contract.js";

const REVISION_LEN = 12;
const REVISION_DIR_RE = /^[a-f0-9]{12}$/;
const STALE_TMP_AGE_MS = 10 * 60_000;
const MAX_GUNZIP_BYTES = Math.ceil((MIRROR_MAX_UNCOMPRESSED_BYTES * 4) / 3) + 4 * 1024 * 1024;
const BUSY_ERRNO_CODES = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"]);
const WIN_RENAME_RETRY_DELAYS_MS = [25, 75, 150];

const revisionMetaSchema = z
  .object({
    schemaVersion: z.literal(MIRROR_SCHEMA_VERSION),
    skillKey: z.string().regex(MIRROR_SKILL_KEY_RE),
    libraryId: z.string().regex(MIRROR_LIBRARY_ID_RE),
    skillId: z.string().min(1).max(512),
    digest: z.string().regex(MIRROR_DIGEST_RE),
    revision: z.string().regex(/^[a-f0-9]{12}$/),
    fileCount: z.number().int().min(1).max(MIRROR_MAX_FILES),
    totalBytes: z.number().int().min(1).max(MIRROR_MAX_UNCOMPRESSED_BYTES),
    createdAt: z.number(),
    lastUsedAt: z.number(),
  })
  .strict();

type RevisionMeta = z.infer<typeof revisionMetaSchema>;

function mirrorRootDir(dataDir: string): string {
  return join(dataDir, "m");
}

function metaFilePath(skillDir: string, revision: string): string {
  return join(skillDir, `${revision}.meta.json`);
}

function readMeta(filePath: string): RevisionMeta | null {
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = revisionMetaSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function renameWithWinRetry(
  from: string,
  to: string,
  targetPlatform: NodeJS.Platform,
): Promise<void> {
  let attempt = 0;
  while (true) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      const delayMs =
        targetPlatform === "win32" && code && BUSY_ERRNO_CODES.has(code)
          ? WIN_RENAME_RETRY_DELAYS_MS[attempt]
          : undefined;
      if (delayMs === undefined) throw error;
      attempt += 1;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

async function writeMetaAtomic(
  filePath: string,
  meta: RevisionMeta,
  targetPlatform: NodeJS.Platform,
): Promise<void> {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.tmp-meta-${randomBytes(4).toString("hex")}.json`);
  try {
    writeFileSync(tmpPath, JSON.stringify(meta), "utf8");
    await renameWithWinRetry(tmpPath, filePath, targetPlatform);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors.
    }
    throw error;
  }
}

async function touchMetaBestEffort(
  filePath: string,
  meta: RevisionMeta,
  targetPlatform: NodeJS.Platform,
): Promise<void> {
  try {
    await writeMetaAtomic(filePath, { ...meta, lastUsedAt: Date.now() }, targetPlatform);
  } catch {
    // Non-fatal on read-only check (e.g. concurrent Windows lock).
  }
}

function directoryExistsNoFollow(dirPath: string): boolean {
  try {
    const st = lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function isNonEmptyDirectoryNoFollow(dirPath: string): boolean {
  try {
    const st = lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    return readdirSync(dirPath).length > 0;
  } catch {
    return false;
  }
}

function tryRemoveTree(targetPath: string): "removed" | "busy" {
  try {
    rmSync(targetPath, { recursive: true, force: true });
    return "removed";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code && BUSY_ERRNO_CODES.has(code)) {
      return "busy";
    }
    throw error;
  }
}

function sweepStaleTemps(skillDir: string, now: number): void {
  let entries: string[];
  try {
    entries = readdirSync(skillDir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.startsWith(".tmp-")) continue;
    const full = join(skillDir, name);
    try {
      const st = lstatSync(full);
      if (now - st.mtimeMs < STALE_TMP_AGE_MS) continue;
      rmSync(full, { recursive: true, force: true });
    } catch {
      // Ignore locked or already-removed temp entries.
    }
  }
}

function listSkillRevisions(
  skillDir: string,
  options: { cleanupOrphans: boolean },
): Array<{ meta: RevisionMeta; metaPath: string; revDir: string; nonEmpty: boolean }> {
  let entries: string[];
  try {
    entries = readdirSync(skillDir);
  } catch {
    return [];
  }
  const results: Array<{
    meta: RevisionMeta;
    metaPath: string;
    revDir: string;
    nonEmpty: boolean;
  }> = [];
  for (const name of entries) {
    if (!name.endsWith(".meta.json")) continue;
    const metaPath = join(skillDir, name);
    const meta = readMeta(metaPath);
    if (!meta) continue;
    const revDir = join(skillDir, meta.revision);
    if (!directoryExistsNoFollow(revDir)) {
      // Only unlink orphaned metadata during mutating operations under withSkillLock.
      if (options.cleanupOrphans) {
        try {
          unlinkSync(metaPath);
        } catch {
          // Ignore cleanup errors.
        }
      }
      continue;
    }
    results.push({
      meta,
      metaPath,
      revDir,
      nonEmpty: isNonEmptyDirectoryNoFollow(revDir),
    });
  }
  return results;
}

function pruneOldRevisions(skillDir: string, keepRevision: string): number {
  const revisions = listSkillRevisions(skillDir, { cleanupOrphans: true });
  // Empty leftover directories from prior Windows EBUSY deletions should always be retried first.
  const sorted = [...revisions].sort((a, b) => {
    if (a.meta.revision === keepRevision) return -1;
    if (b.meta.revision === keepRevision) return 1;
    if (a.nonEmpty !== b.nonEmpty) return a.nonEmpty ? -1 : 1;
    return b.meta.lastUsedAt - a.meta.lastUsedAt;
  });

  let pruned = 0;
  for (let i = 0; i < sorted.length; i += 1) {
    const item = sorted[i]!;
    if (item.meta.revision === keepRevision) continue;
    const shouldPrune = !item.nonEmpty || i >= MIRROR_MAX_REVISIONS_PER_SKILL;
    if (!shouldPrune) continue;

    // Delete the directory first; keep .meta.json if Windows reports EBUSY/EPERM so future GC retries.
    const outcome = tryRemoveTree(item.revDir);
    if (outcome === "removed") {
      try {
        unlinkSync(item.metaPath);
      } catch {
        // Ignore cleanup errors.
      }
      pruned += 1;
    }
  }
  return pruned;
}

function isCaseInsensitivePlatform(platform: NodeJS.Platform): boolean {
  return platform === "win32" || platform === "darwin";
}

function assertNotAborted(signal: AbortSignal, lifecycleSignal: AbortSignal): void {
  if (signal.aborted || lifecycleSignal.aborted) {
    throw new Error("Host mirror operation aborted");
  }
}

export function createSkillCribHostEntry(options?: { platform?: NodeJS.Platform }) {
  const targetPlatform = options?.platform ?? process.platform;
  const skillLocks = new Map<string, Promise<void>>();

  async function withSkillLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = skillLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => gate, () => gate);
    skillLocks.set(key, chained);

    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (skillLocks.get(key) === chained) {
        skillLocks.delete(key);
      }
    }
  }

  return experimental_defineHostEntry({
    contract: skillCribHostContract,
    handlers: {
      async checkMirror(input, context) {
        assertNotAborted(context.signal, context.lifecycle.signal);
        const root = mirrorRootDir(context.experimental_paths.dataDir);
        const skillDir = join(root, input.skillKey);
        const revision = input.digest.slice(0, REVISION_LEN);
        const mPath = metaFilePath(skillDir, revision);
        const revDir = join(skillDir, revision);

        return withSkillLock(input.skillKey, async () => {
          assertNotAborted(context.signal, context.lifecycle.signal);
          const meta = readMeta(mPath);
          if (
            meta &&
            meta.skillKey === input.skillKey &&
            meta.digest === input.digest &&
            isNonEmptyDirectoryNoFollow(revDir)
          ) {
            await touchMetaBestEffort(mPath, meta, targetPlatform);
            return {
              exists: true,
              path: revDir,
              platform: targetPlatform,
              fileCount: meta.fileCount,
              totalBytes: meta.totalBytes,
            };
          }

          return {
            exists: false,
            path: null,
            platform: targetPlatform,
            fileCount: null,
            totalBytes: null,
          };
        });
      },

      async putMirror(input, context) {
        assertNotAborted(context.signal, context.lifecycle.signal);
        const root = mirrorRootDir(context.experimental_paths.dataDir);
        const skillDir = join(root, input.skillKey);
        const revision = input.digest.slice(0, REVISION_LEN);
        const revDir = join(skillDir, revision);
        const mPath = metaFilePath(skillDir, revision);

        return withSkillLock(input.skillKey, async () => {
          assertNotAborted(context.signal, context.lifecycle.signal);

          // Fast reuse when another concurrent call already materialized this exact revision.
          const existing = readMeta(mPath);
          if (
            existing &&
            existing.skillKey === input.skillKey &&
            existing.digest === input.digest &&
            isNonEmptyDirectoryNoFollow(revDir)
          ) {
            await touchMetaBestEffort(mPath, existing, targetPlatform);
            return {
              path: revDir,
              platform: targetPlatform,
              reused: true,
              fileCount: existing.fileCount,
              totalBytes: existing.totalBytes,
              prunedRevisions: 0,
            };
          }

          // Decode, decompress with bomb guard, and verify full integrity BEFORE touching disk.
          const gzBuf = Buffer.from(input.archiveGzipBase64, "base64");
          const jsonBuf = gunzipSync(gzBuf, { maxOutputLength: MAX_GUNZIP_BYTES });
          const decoded = mirrorArchivePayloadSchema.parse(JSON.parse(jsonBuf.toString("utf8")));

          if (decoded.files.length !== input.fileCount) {
            throw new Error(
              `Mirror archive file count mismatch (expected ${input.fileCount}, got ${decoded.files.length}).`,
            );
          }

          const strictWindows = targetPlatform === "win32";
          const checkCaseCollision = isCaseInsensitivePlatform(targetPlatform);
          const normalizeKey = (p: string) =>
            checkCaseCollision ? p.normalize("NFC").toLowerCase() : p;
          const seenPaths = new Set<string>();
          const seenFolded = new Set<string>();
          const seenDirKeys = new Set<string>();
          const materialized: Array<{ path: string; exec: boolean; content: Buffer }> = [];
          const digestEntries: BundleDigestEntry[] = [];
          let actualTotalBytes = 0;

          for (const file of decoded.files) {
            const pathErr = validateBundleRelativePath(file.p, { strictWindows });
            if (pathErr) {
              throw new Error(`Unsafe mirror file path rejected: ${pathErr}`);
            }
            if (seenPaths.has(file.p)) {
              throw new Error(`Duplicate path in mirror archive: ${file.p}`);
            }
            seenPaths.add(file.p);

            const fileKey = normalizeKey(file.p);
            if (checkCaseCollision && seenFolded.has(fileKey)) {
              throw new Error(
                `Case-insensitive path collision on ${targetPlatform}: ${file.p}`,
              );
            }
            if (seenDirKeys.has(fileKey)) {
              throw new Error(`File/directory path collision in mirror archive: ${file.p}`);
            }
            const parts = file.p.split("/");
            for (let i = 1; i < parts.length; i += 1) {
              const dirKey = normalizeKey(parts.slice(0, i).join("/"));
              if (seenFolded.has(dirKey)) {
                throw new Error(`File/directory path collision in mirror archive: ${file.p}`);
              }
              seenDirKeys.add(dirKey);
            }
            seenFolded.add(fileKey);

            const content = Buffer.from(file.b, "base64");
            actualTotalBytes += content.byteLength;
            if (actualTotalBytes > MIRROR_MAX_UNCOMPRESSED_BYTES) {
              throw new Error(
                `Mirror archive exceeds maximum uncompressed size of ${MIRROR_MAX_UNCOMPRESSED_BYTES} bytes.`,
              );
            }

            const sha256 = createHash("sha256").update(content).digest("hex");
            digestEntries.push({ path: file.p, exec: file.x, sha256 });
            materialized.push({ path: file.p, exec: file.x, content });
          }

          if (actualTotalBytes !== input.totalBytes) {
            throw new Error(
              `Mirror archive byte total mismatch (expected ${input.totalBytes}, got ${actualTotalBytes}).`,
            );
          }

          const computedDigest = computeBundleTreeDigest(digestEntries);
          if (computedDigest !== input.digest) {
            throw new Error("Mirror archive SHA-256 tree digest verification failed.");
          }

          assertNotAborted(context.signal, context.lifecycle.signal);

          // Stage on the same volume as `skillDir` for atomic rename.
          mkdirSync(skillDir, { recursive: true });
          const stageDir = join(
            skillDir,
            `.tmp-${revision}-${randomBytes(4).toString("hex")}`,
          );

          let stageMoved = false;
          try {
            mkdirSync(stageDir, { recursive: true });
            for (const file of materialized) {
              const targetPath = join(stageDir, ...file.path.split("/"));
              const rel = relative(stageDir, targetPath);
              if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
                throw new Error(`Resolved mirror path escapes staging directory: ${file.path}`);
              }
              mkdirSync(dirname(targetPath), { recursive: true });
              writeFileSync(targetPath, file.content);
              if (targetPlatform !== "win32") {
                chmodSync(targetPath, file.exec ? 0o755 : 0o644);
              }
            }

            assertNotAborted(context.signal, context.lifecycle.signal);

            // If a crashed prior attempt left an unverified entry (even a dangling symlink) at `revDir`, clean it first.
            let revDirPresent = false;
            try {
              lstatSync(revDir);
              revDirPresent = true;
            } catch {
              revDirPresent = false;
            }
            if (revDirPresent) {
              const verified = readMeta(mPath);
              if (
                verified &&
                verified.digest === input.digest &&
                isNonEmptyDirectoryNoFollow(revDir)
              ) {
                await touchMetaBestEffort(mPath, verified, targetPlatform);
                return {
                  path: revDir,
                  platform: targetPlatform,
                  reused: true,
                  fileCount: verified.fileCount,
                  totalBytes: verified.totalBytes,
                  prunedRevisions: 0,
                };
              }
              rmSync(revDir, { recursive: true, force: true });
            }

            await renameWithWinRetry(stageDir, revDir, targetPlatform);
            stageMoved = true;

            const now = Date.now();
            await writeMetaAtomic(
              mPath,
              {
                schemaVersion: MIRROR_SCHEMA_VERSION,
                skillKey: input.skillKey,
                libraryId: input.libraryId,
                skillId: input.skillId,
                digest: input.digest,
                revision,
                fileCount: input.fileCount,
                totalBytes: input.totalBytes,
                createdAt: now,
                lastUsedAt: now,
              },
              targetPlatform,
            );
          } finally {
            if (!stageMoved) {
              try {
                rmSync(stageDir, { recursive: true, force: true });
              } catch {
                // Ignore temp cleanup errors.
              }
            }
          }

          sweepStaleTemps(skillDir, Date.now());
          const prunedRevisions = pruneOldRevisions(skillDir, revision);

          return {
            path: revDir,
            platform: targetPlatform,
            reused: false,
            fileCount: input.fileCount,
            totalBytes: input.totalBytes,
            prunedRevisions,
          };
        });
      },

      async mirrorStatus(_input, context) {
        assertNotAborted(context.signal, context.lifecycle.signal);
        const root = mirrorRootDir(context.experimental_paths.dataDir);
        const entries: MirrorEntryStatus[] = [];

        if (existsSync(root)) {
          let skillDirs: string[];
          try {
            skillDirs = readdirSync(root).sort();
          } catch {
            skillDirs = [];
          }
          for (const key of skillDirs) {
            if (!MIRROR_SKILL_KEY_RE.test(key)) continue;
            const skillDir = join(root, key);
            try {
              if (!lstatSync(skillDir).isDirectory()) continue;
            } catch {
              continue;
            }
            for (const item of listSkillRevisions(skillDir, { cleanupOrphans: false })) {
              if (!item.nonEmpty) continue;
              entries.push({
                skillKey: item.meta.skillKey,
                libraryId: item.meta.libraryId,
                skillId: item.meta.skillId,
                digest: item.meta.digest,
                revision: item.meta.revision,
                path: item.revDir,
                fileCount: item.meta.fileCount,
                totalBytes: item.meta.totalBytes,
                createdAt: item.meta.createdAt,
                lastUsedAt: item.meta.lastUsedAt,
              });
            }
          }
        }

        entries.sort(
          (a, b) =>
            a.libraryId.localeCompare(b.libraryId) ||
            a.skillId.localeCompare(b.skillId) ||
            b.lastUsedAt - a.lastUsedAt,
        );

        const totalBytes = entries.reduce((sum, item) => sum + item.totalBytes, 0);
        return {
          platform: targetPlatform,
          rootDir: root,
          totalRevisions: entries.length,
          totalBytes,
          entries,
        };
      },

      async clearMirrors(input, context) {
        assertNotAborted(context.signal, context.lifecycle.signal);
        const root = mirrorRootDir(context.experimental_paths.dataDir);
        if (!existsSync(root)) {
          return { removedRevisions: 0, skippedBusy: 0, freedBytes: 0 };
        }

        const filterLibrary = input.libraryId ?? null;
        const filterSkillKey = input.skillKey ?? null;

        let skillKeys: string[];
        try {
          skillKeys = readdirSync(root).sort();
        } catch {
          return { removedRevisions: 0, skippedBusy: 0, freedBytes: 0 };
        }

        let removedRevisions = 0;
        let skippedBusy = 0;
        let freedBytes = 0;

        for (const key of skillKeys) {
          assertNotAborted(context.signal, context.lifecycle.signal);
          if (!MIRROR_SKILL_KEY_RE.test(key)) continue;
          if (filterSkillKey && key !== filterSkillKey) continue;
          const skillDir = join(root, key);
          try {
            if (!lstatSync(skillDir).isDirectory()) continue;
          } catch {
            continue;
          }

          await withSkillLock(key, async () => {
            sweepStaleTemps(skillDir, Date.now());
            const trackedRevisions = new Set<string>();
            for (const item of listSkillRevisions(skillDir, { cleanupOrphans: true })) {
              trackedRevisions.add(item.meta.revision);
              if (filterLibrary && item.meta.libraryId !== filterLibrary) continue;
              const outcome = tryRemoveTree(item.revDir);
              if (outcome === "removed") {
                try {
                  unlinkSync(item.metaPath);
                } catch {
                  // Ignore metadata cleanup errors.
                }
                removedRevisions += 1;
                freedBytes += item.meta.totalBytes;
              } else {
                skippedBusy += 1;
              }
            }

            // On unfiltered clear, also reclaim orphaned revision dirs left without a .meta.json.
            if (!filterLibrary && !filterSkillKey) {
              let dirEntries: string[];
              try {
                dirEntries = readdirSync(skillDir);
              } catch {
                dirEntries = [];
              }
              for (const name of dirEntries) {
                if (!REVISION_DIR_RE.test(name) || trackedRevisions.has(name)) continue;
                const orphanDir = join(skillDir, name);
                if (!directoryExistsNoFollow(orphanDir)) continue;
                const outcome = tryRemoveTree(orphanDir);
                if (outcome === "removed") {
                  removedRevisions += 1;
                } else {
                  skippedBusy += 1;
                }
              }
            }

            try {
              if (readdirSync(skillDir).length === 0) {
                rmSync(skillDir, { recursive: true, force: true });
              }
            } catch {
              // Non-fatal if directory is still busy or non-empty.
            }
          });
        }

        return { removedRevisions, skippedBusy, freedBytes };
      },
    },
  });
}

export default createSkillCribHostEntry();
