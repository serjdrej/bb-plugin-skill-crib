import { realpathSync } from "node:fs";
import {
  buildSkillCribInvocation,
  discoverRegisteredLibraries,
  runSkillCribCommand,
  type OneShotResult,
} from "./runner.js";
import type { LibraryConfig, PluginRuntimeSettings } from "./schema.js";
import type { ConfigStore } from "./store.js";
import { parseDoctorJsonResult } from "./v022.js";

export interface LibraryDoctorReport {
  libraryId: string;
  exitCode: number;
  status: string;
  healthy: boolean;
  findings: string[];
  inputErrors: string[];
  parseError: string | null;
  unsupportedVersion: boolean;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface SmartDoctorReport {
  scope: string;
  pruned: boolean;
  healthy: boolean;
  exitCode: number;
  stateRootFindings: string[];
  stateRootInputErrors: string[];
  suppressedFalseStaleCount: number;
  libraries: LibraryDoctorReport[];
  parseError: string | null;
  unsupportedVersion: boolean;
  rawStdout: string;
  rawStderr: string;
  timedOut: boolean;
}

export interface SmartDoctorDeps {
  store: ConfigStore;
  getSettings: () => PluginRuntimeSettings;
  runCommand?: typeof runSkillCribCommand;
}

function normalizePathForMatch(p: string): string {
  let normalized: string;
  try {
    normalized = realpathSync(p).replace(/\\/g, "/");
  } catch {
    normalized = p.replace(/\\/g, "/");
  }
  while (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  const nfc = normalized.normalize("NFC");
  return process.platform === "darwin" || process.platform === "win32"
    ? nfc.toLowerCase()
    : nfc;
}

function buildLibraryDoctorArgs(
  lib: LibraryConfig,
  options?: { prune?: boolean; aliases?: string | null; lexicons?: readonly string[] },
): string[] {
  const args = ["doctor", `--library=${lib.path}`];
  const aliases = options?.aliases !== undefined ? options.aliases : (lib.defaultAliases ?? null);
  const lexicons =
    options?.lexicons !== undefined ? options.lexicons : (lib.defaultLexicons ?? []);
  if (options?.prune) args.push("--prune");
  if (aliases) args.push(`--aliases=${aliases}`);
  for (const lex of lexicons) args.push(`--lexicon=${lex}`);
  args.push("--json");
  return args;
}

async function runSingleLibraryDoctor(args: {
  lib: LibraryConfig;
  settings: PluginRuntimeSettings;
  execCommand: typeof runSkillCribCommand;
  prune?: boolean;
  aliases?: string | null;
  lexicons?: readonly string[];
  signal?: AbortSignal;
  timeoutMs: number;
}): Promise<LibraryDoctorReport> {
  const cliArgs = buildLibraryDoctorArgs(args.lib, {
    prune: args.prune,
    aliases: args.aliases,
    lexicons: args.lexicons,
  });
  const invocation = buildSkillCribInvocation(args.settings, cliArgs);
  const res: OneShotResult = await args.execCommand(invocation, {
    signal: args.signal,
    timeoutMs: args.timeoutMs,
  });

  const parsed = parseDoctorJsonResult(res);
  if (parsed.ok) {
    return {
      libraryId: args.lib.id,
      exitCode: res.exitCode,
      status: res.status,
      healthy: parsed.data.healthy && res.exitCode === 0,
      findings: [...parsed.data.findings],
      inputErrors: [...parsed.data.input_errors],
      parseError: null,
      unsupportedVersion: false,
      stdout: res.stdout,
      stderr: res.stderr,
      timedOut: res.timedOut,
    };
  }

  return {
    libraryId: args.lib.id,
    exitCode: res.exitCode,
    status: res.status,
    healthy: false,
    findings: [],
    inputErrors: [],
    parseError: parsed.reason,
    unsupportedVersion: parsed.unsupportedVersion,
    stdout: res.stdout,
    stderr: res.stderr,
    timedOut: res.timedOut,
  };
}

/**
 * Runs structured `skill-crib doctor --json` for one library or smart-aggregated global health.
 *
 * For global checks, combines:
 * 1. Global `skill-crib doctor [--prune] --json` (state root locks, journals, orphans, unregistered dirs).
 * 2. Per-library profiled `skill-crib doctor --library ... [--aliases ...] [--lexicon ...] --json`.
 * 3. Suppresses ONLY the exact `<registryKey>: index-stale: rebuild with skill-crib index` false-positive
 *    from global findings when that library has external `defaultAliases`/`defaultLexicons` AND its profiled
 *    doctor returned `healthy: true`. All other global findings are preserved verbatim.
 */
export async function runSmartDoctor(
  deps: SmartDoctorDeps,
  options?: {
    libraryId?: string | null;
    prune?: boolean;
    aliases?: string | null;
    lexicons?: readonly string[];
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): Promise<SmartDoctorReport> {
  const settings = deps.getSettings();
  const execCommand = deps.runCommand ?? runSkillCribCommand;
  const timeoutMs = options?.timeoutMs ?? 60_000;
  const prune = Boolean(options?.prune);

  if (options?.libraryId) {
    const lib = deps.store.getLibrary(options.libraryId);
    if (!lib) {
      throw new Error(`Unknown library "${options.libraryId}".`);
    }
    const libReport = await runSingleLibraryDoctor({
      lib,
      settings,
      execCommand,
      prune,
      aliases: options.aliases,
      lexicons: options.lexicons,
      signal: options.signal,
      timeoutMs,
    });
    return {
      scope: lib.id,
      pruned: prune,
      healthy: libReport.healthy,
      exitCode: libReport.exitCode,
      stateRootFindings: [],
      stateRootInputErrors: [],
      suppressedFalseStaleCount: 0,
      libraries: [libReport],
      parseError: libReport.parseError,
      unsupportedVersion: libReport.unsupportedVersion,
      rawStdout: libReport.stdout,
      rawStderr: libReport.stderr,
      timedOut: libReport.timedOut,
    };
  }

  // Global state-root doctor first (applies --prune once if requested), sharing one overall deadline.
  const deadline = Date.now() + timeoutMs;
  const globalArgs = ["doctor"];
  if (prune) globalArgs.push("--prune");
  if (options?.lexicons) {
    for (const lex of options.lexicons) {
      globalArgs.push(`--lexicon=${lex}`);
    }
  }
  globalArgs.push("--json");

  const globalInvocation = buildSkillCribInvocation(settings, globalArgs);
  const globalRes = await execCommand(globalInvocation, {
    signal: options?.signal,
    timeoutMs,
  });
  const globalParsed = parseDoctorJsonResult(globalRes);

  // Short-circuit if global doctor timed out, hit an unsupported <0.2.2 binary, or was aborted.
  if (
    globalRes.timedOut ||
    options?.signal?.aborted ||
    (!globalParsed.ok && globalParsed.unsupportedVersion)
  ) {
    const aborted = Boolean(options?.signal?.aborted);
    return {
      scope: "global",
      pruned: prune,
      healthy: false,
      exitCode: aborted ? 130 : globalRes.exitCode !== 0 ? globalRes.exitCode : 5,
      stateRootFindings: [],
      stateRootInputErrors: [],
      suppressedFalseStaleCount: 0,
      libraries: [],
      parseError: globalParsed.ok ? null : globalParsed.reason,
      unsupportedVersion: !globalParsed.ok && globalParsed.unsupportedVersion,
      rawStdout: globalRes.stdout,
      rawStderr: globalRes.stderr,
      timedOut: globalRes.timedOut,
    };
  }

  // Per-library profiled doctors (sequential to avoid lock/CPU spikes, sharing remaining deadline).
  const registeredLibraries = deps.store.listLibraries();
  const libraryReports: LibraryDoctorReport[] = [];
  let budgetExhausted = false;
  for (const lib of registeredLibraries) {
    if (options?.signal?.aborted) break;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      budgetExhausted = true;
      break;
    }
    const report = await runSingleLibraryDoctor({
      lib,
      settings,
      execCommand,
      prune: false,
      signal: options?.signal,
      timeoutMs: remainingMs,
    });
    libraryReports.push(report);
    if (report.timedOut) {
      budgetExhausted = true;
      break;
    }
  }

  // Map normalized library paths to state-root registry keys for exact false-stale filtering.
  const discovery = discoverRegisteredLibraries(settings);
  const keyByNormalizedPath = new Map<string, string>();
  for (const item of discovery.libraries) {
    keyByNormalizedPath.set(normalizePathForMatch(item.path), item.registryKey);
    keyByNormalizedPath.set(normalizePathForMatch(item.canonicalIdentity), item.registryKey);
  }

  const suppressExactFindings = new Set<string>();
  for (const lib of registeredLibraries) {
    const hasProfileInputs =
      Boolean(lib.defaultAliases) || (lib.defaultLexicons && lib.defaultLexicons.length > 0);
    if (!hasProfileInputs) continue;
    const libReport = libraryReports.find((r) => r.libraryId === lib.id);
    if (!libReport || !libReport.healthy || libReport.parseError !== null) continue;
    const registryKey = keyByNormalizedPath.get(normalizePathForMatch(lib.path));
    if (registryKey) {
      suppressExactFindings.add(`${registryKey}: index-stale: rebuild with skill-crib index`);
    }
  }

  let stateRootFindings: string[] = [];
  let stateRootInputErrors: string[] = [];
  let suppressedFalseStaleCount = 0;

  if (globalParsed.ok) {
    for (const finding of globalParsed.data.findings) {
      if (suppressExactFindings.has(finding)) {
        suppressedFalseStaleCount += 1;
      } else {
        stateRootFindings.push(finding);
      }
    }
    stateRootInputErrors = [...globalParsed.data.input_errors];
  }

  const allLibsChecked = libraryReports.length === registeredLibraries.length;
  const allLibsHealthy = allLibsChecked && libraryReports.every((r) => r.healthy);
  // Note: `doctor --prune --json` intentionally records informational "* pruned" lines inside
  // `findings` while returning `healthy: true` and `exitCode: 0`.
  const globalClean = globalParsed.ok
    ? (globalParsed.data.healthy && globalRes.exitCode === 0) ||
      (stateRootFindings.length === 0 &&
        stateRootInputErrors.length === 0 &&
        globalRes.exitCode === 5 &&
        suppressedFalseStaleCount > 0)
    : false;

  const timedOut =
    globalRes.timedOut || budgetExhausted || libraryReports.some((r) => r.timedOut);
  const aborted = Boolean(options?.signal?.aborted);
  const healthy = globalClean && allLibsHealthy && !timedOut && !aborted;
  let effectiveExitCode = 0;
  if (!healthy) {
    if (aborted) {
      effectiveExitCode = 130;
    } else if (!globalClean) {
      effectiveExitCode = globalRes.exitCode !== 0 ? globalRes.exitCode : 5;
    } else {
      const firstFailingLib = libraryReports.find((r) => !r.healthy && r.exitCode !== 0);
      effectiveExitCode = firstFailingLib?.exitCode ?? (globalRes.exitCode || 5);
    }
  }

  return {
    scope: "global",
    pruned: prune,
    healthy,
    exitCode: effectiveExitCode,
    stateRootFindings,
    stateRootInputErrors,
    suppressedFalseStaleCount,
    libraries: libraryReports,
    parseError: globalParsed.ok ? null : globalParsed.reason,
    unsupportedVersion:
      (!globalParsed.ok && globalParsed.unsupportedVersion) ||
      libraryReports.some((r) => r.unsupportedVersion),
    rawStdout: globalRes.stdout,
    rawStderr: globalRes.stderr,
    timedOut,
  };
}
