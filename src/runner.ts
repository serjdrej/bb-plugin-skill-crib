import { spawn } from "node:child_process";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { isValidAbsolutePath, suggestLibrarySlug, type PluginRuntimeSettings } from "./schema.js";

export interface CommandInvocation {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

export interface ServeProfileArgs {
  libraryPath: string;
  scopes: readonly string[] | null;
  aliases: string | null;
  lexicons: readonly string[];
  exposeSkillRoot: boolean;
}

export interface OneShotResult {
  exitCode: number;
  status: SkillCribExitStatus;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  timedOut: boolean;
}

export type SkillCribExitStatus =
  | "ok"
  | "invalid_input"
  | "policy_refused"
  | "drift"
  | "remote_or_host_failure"
  | "local_state_error"
  | "partial_success"
  | "internal_error"
  | "interrupted"
  | "unknown";

export interface DiscoveredLibrary {
  registryKey: string;
  path: string;
  canonicalIdentity: string;
  existsOnDisk: boolean;
  suggestedId: string;
}

export interface DiscoveryResult {
  stateRoot: string;
  configPath: string;
  exists: boolean;
  libraries: DiscoveredLibrary[];
  error?: string;
}

const MAX_CAPTURE_BYTES = 1024 * 1024; // 1 MiB per stream
const MAX_CONFIG_JSON_BYTES = 1024 * 1024; // 1 MiB
const GENERIC_DIR_NAMES = new Set(["library", "libraries", "skills", "skill-library"]);

export function isUvxCommand(command: string): boolean {
  const base = basename(command.trim()).replace(/\.exe$/i, "").toLowerCase();
  return base === "uvx";
}

export function buildChildEnv(settings: PluginRuntimeSettings): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key.startsWith("BB_")) continue;
    env[key] = value;
  }
  env.PYTHONUTF8 = "1";
  const stateHome = settings.stateHome.trim();
  if (stateHome.length > 0) {
    env.SKILL_CRIB_HOME = stateHome;
  }
  return env;
}

export function buildSkillCribInvocation(
  settings: PluginRuntimeSettings,
  subcommandArgs: readonly string[],
): CommandInvocation {
  const command = settings.command.trim() || "uvx";
  const env = buildChildEnv(settings);
  if (isUvxCommand(command)) {
    const spec = settings.packageSpec.trim();
    if (spec.startsWith("-")) {
      throw new Error("Invalid packageSpec: cannot start with '-'.");
    }
    const args =
      spec.length > 0
        ? [`--from=${spec}`, "skill-crib", ...subcommandArgs]
        : ["skill-crib", ...subcommandArgs];
    return { command, args, env };
  }
  return { command, args: [...subcommandArgs], env };
}

export function buildServeArgs(profile: ServeProfileArgs): string[] {
  const args: string[] = ["serve", `--library=${profile.libraryPath}`];
  for (const lexicon of profile.lexicons) {
    args.push(`--lexicon=${lexicon}`);
  }
  if (profile.scopes) {
    for (const scope of profile.scopes) {
      args.push(`--scope=${scope}`);
    }
  }
  if (profile.aliases) {
    args.push(`--aliases=${profile.aliases}`);
  }
  if (profile.exposeSkillRoot) {
    args.push("--expose-skill-root");
  }
  return args;
}

export function classifyExitCode(exitCode: number): SkillCribExitStatus {
  switch (exitCode) {
    case 0:
      return "ok";
    case 1:
      return "invalid_input";
    case 2:
      return "policy_refused";
    case 3:
      return "drift";
    case 4:
      return "remote_or_host_failure";
    case 5:
      return "local_state_error";
    case 6:
      return "partial_success";
    case 7:
      return "internal_error";
    case 130:
      return "interrupted";
    default:
      return "unknown";
  }
}

export function resolveSkillCribStateRoot(settings: PluginRuntimeSettings): string {
  const explicit = settings.stateHome.trim();
  if (explicit.length > 0) return explicit;
  const envHome = process.env.SKILL_CRIB_HOME?.trim();
  if (envHome) return envHome;
  const xdg = process.env.XDG_DATA_HOME?.trim();
  if (xdg) return join(xdg, "skill-crib");
  return join(homedir(), ".skill-crib");
}

function suggestIdFromPath(libraryPath: string, registryKey: string): string {
  const leaf = basename(libraryPath);
  if (GENERIC_DIR_NAMES.has(leaf.toLowerCase())) {
    const parent = basename(dirname(libraryPath));
    if (parent && parent !== "/" && parent !== ".") {
      return suggestLibrarySlug(parent);
    }
  }
  if (leaf && leaf !== "/" && leaf !== ".") {
    return suggestLibrarySlug(leaf);
  }
  return suggestLibrarySlug(registryKey);
}

/** Read-only inspection of `<state_root>/config.json`. Never creates or modifies files. */
export function discoverRegisteredLibraries(settings: PluginRuntimeSettings): DiscoveryResult {
  const stateRoot = resolveSkillCribStateRoot(settings);
  const configPath = join(stateRoot, "config.json");

  let parsed: unknown;
  let fd: number | null = null;
  try {
    const preStat = lstatSync(configPath);
    if (preStat.isSymbolicLink()) {
      return {
        stateRoot,
        configPath,
        exists: true,
        libraries: [],
        error: "config.json must not be a symbolic link",
      };
    }
    const openFlags =
      fsConstants.O_RDONLY |
      (fsConstants.O_NOFOLLOW ?? 0) |
      (fsConstants.O_NONBLOCK ?? 0);
    fd = openSync(configPath, openFlags);
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return {
        stateRoot,
        configPath,
        exists: true,
        libraries: [],
        error: "config.json is not a regular file",
      };
    }
    if (st.size > MAX_CONFIG_JSON_BYTES) {
      return {
        stateRoot,
        configPath,
        exists: true,
        libraries: [],
        error: `config.json exceeds maximum size of ${MAX_CONFIG_JSON_BYTES} bytes`,
      };
    }
    const raw = readFileSync(fd, "utf8");
    parsed = JSON.parse(raw);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      return { stateRoot, configPath, exists: false, libraries: [] };
    }
    if (code === "ELOOP" || code === "EMLINK") {
      return {
        stateRoot,
        configPath,
        exists: true,
        libraries: [],
        error: "config.json must not be a symbolic link",
      };
    }
    return {
      stateRoot,
      configPath,
      exists: true,
      libraries: [],
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }

  const rawLibraries =
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>).libraries
      : null;

  if (typeof rawLibraries !== "object" || rawLibraries === null || Array.isArray(rawLibraries)) {
    return {
      stateRoot,
      configPath,
      exists: true,
      libraries: [],
      error: "config.json does not contain a valid libraries object",
    };
  }

  const libsObj = rawLibraries as Record<string, unknown>;
  const usedIds = new Set<string>();
  const discovered: DiscoveredLibrary[] = [];

  for (const [registryKey, rawEntry] of Object.entries(libsObj)) {
    if (typeof rawEntry !== "object" || rawEntry === null || Array.isArray(rawEntry)) continue;
    const entry = rawEntry as Record<string, unknown>;
    const candidates = [entry.resolved_path, entry.original_path, entry.canonical_identity];
    let resolvedPath: string | null = null;
    for (const candidate of candidates) {
      if (typeof candidate === "string" && isValidAbsolutePath(candidate)) {
        resolvedPath = candidate;
        break;
      }
    }
    if (!resolvedPath) continue;

    const canonicalIdentity =
      typeof entry.canonical_identity === "string" ? entry.canonical_identity : resolvedPath;

    let existsOnDisk = false;
    try {
      existsOnDisk = statSync(resolvedPath).isDirectory();
    } catch {
      existsOnDisk = false;
    }

    const baseId = suggestIdFromPath(resolvedPath, registryKey);
    let suggestedId = baseId;
    let suffix = 2;
    while (usedIds.has(suggestedId)) {
      suggestedId = `${baseId.slice(0, 60)}-${suffix}`;
      suffix += 1;
    }
    usedIds.add(suggestedId);

    discovered.push({
      registryKey,
      path: resolvedPath,
      canonicalIdentity,
      existsOnDisk,
      suggestedId,
    });
  }

  discovered.sort((a, b) => a.suggestedId.localeCompare(b.suggestedId));
  return { stateRoot, configPath, exists: true, libraries: discovered };
}

export async function runSkillCribCommand(
  invocation: CommandInvocation,
  options?: { timeoutMs?: number; signal?: AbortSignal; maxCaptureBytes?: number },
): Promise<OneShotResult> {
  const timeoutMs = options?.timeoutMs ?? 120_000;
  const maxCaptureBytes = options?.maxCaptureBytes ?? MAX_CAPTURE_BYTES;
  const signal = options?.signal;

  if (signal?.aborted) {
    return {
      exitCode: 130,
      status: "interrupted",
      stdout: "",
      stderr: "Aborted before command start.",
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: false,
    };
  }

  return new Promise<OneShotResult>((resolve, reject) => {
    const child = spawn(invocation.command, invocation.args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: invocation.env,
      windowsHide: true,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const terminateChild = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore already-exited errors.
      }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          killTimer = null;
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {
              // Ignore already-exited errors.
            }
          }
        }, 1500);
        killTimer.unref();
      }
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminateChild();
    }, timeoutMs);
    timeoutTimer.unref();

    const onAbort = () => {
      terminateChild();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      signal?.removeEventListener("abort", onAbort);
    };

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= maxCaptureBytes) {
        stdoutTruncated = true;
        return;
      }
      const remaining = maxCaptureBytes - stdoutBytes;
      if (chunk.length <= remaining) {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      } else {
        stdoutChunks.push(chunk.subarray(0, remaining));
        stdoutBytes += remaining;
        stdoutTruncated = true;
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= maxCaptureBytes) {
        stderrTruncated = true;
        return;
      }
      const remaining = maxCaptureBytes - stderrBytes;
      if (chunk.length <= remaining) {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      } else {
        stderrChunks.push(chunk.subarray(0, remaining));
        stderrBytes += remaining;
        stderrTruncated = true;
      }
    });

    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });

    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const exitCode =
        timedOut
          ? 4
          : signal?.aborted
            ? 130
            : typeof code === "number"
              ? code
              : 1;
      const stderrText = Buffer.concat(stderrChunks).toString("utf8");
      const finalStderr = timedOut
        ? `${stderrText}${stderrText.endsWith("\n") || stderrText.length === 0 ? "" : "\n"}Command timed out after ${timeoutMs}ms.`
        : stderrText;
      resolve({
        exitCode,
        status: classifyExitCode(exitCode),
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: finalStderr,
        stdoutTruncated,
        stderrTruncated,
        timedOut,
      });
    });
  });
}
