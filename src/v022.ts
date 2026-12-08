import { z } from "zod";
import type { OneShotResult } from "./runner.js";
import { stripAbsolutePaths } from "./schema.js";

/**
 * Strict parsers for `skill-crib>=0.2.2` structured CLI `--json` contracts
 * (`docs/contracts.md`: `list --json`, `doctor --json`, `check --json`).
 */

export const v022SkillEntrySchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  skill_bytes: z.number().nonnegative().transform((n) => Math.trunc(n)),
});

export const v022ListOutputSchema = z.object({
  schema_version: z.literal(1),
  skills: z.array(v022SkillEntrySchema),
  unavailable_skill_ids: z.array(z.string()),
  scope_prefixes: z.array(z.string()),
});
export type V022ListOutput = z.infer<typeof v022ListOutputSchema>;

export const v022DoctorOutputSchema = z.object({
  schema_version: z.literal(1),
  healthy: z.boolean(),
  findings: z.array(z.string()),
  input_errors: z.array(z.string()),
});
export type V022DoctorOutput = z.infer<typeof v022DoctorOutputSchema>;

export const v022CheckSourceStatusSchema = z.enum([
  "up-to-date",
  "drift",
  "not-imported",
  "refused-policy",
  "remote-error",
  "local-state-error",
]);
export type V022CheckSourceStatus = z.infer<typeof v022CheckSourceStatusSchema>;

export const v022CheckSourceSchema = z.object({
  id: z.string(),
  status: v022CheckSourceStatusSchema,
  exit_code: z.number().int(),
  detail: z.string().optional(),
  locked_revision: z.string().optional(),
  remote_revision: z.string().optional(),
});
export type V022CheckSource = z.infer<typeof v022CheckSourceSchema>;

export const v022CheckOutputSchema = z.object({
  schema_version: z.literal(1),
  exit_code: z.number().int(),
  sources: z.array(v022CheckSourceSchema),
  errors: z.array(z.string()),
});
export type V022CheckOutput = z.infer<typeof v022CheckOutputSchema>;

export type ParsedV022Result<T> =
  | { ok: true; data: T }
  | { ok: false; unsupportedVersion: boolean; reason: string };

const UNSUPPORTED_V022_RE =
  /invalid choice:\s*'list'|unrecognized arguments:\s*[^\n]*--json/i;

export function isUnsupportedV022Output(res: OneShotResult): boolean {
  if (res.timedOut) return false;
  return (res.exitCode === 1 || res.exitCode === 2) && UNSUPPORTED_V022_RE.test(res.stderr);
}

function tryParseJsonLine<T>(
  res: OneShotResult,
  schema: z.ZodType<T>,
  commandLabel: string,
): ParsedV022Result<T> {
  if (res.timedOut) {
    return {
      ok: false,
      unsupportedVersion: false,
      reason: `skill-crib ${commandLabel} timed out.`,
    };
  }
  if (isUnsupportedV022Output(res)) {
    return {
      ok: false,
      unsupportedVersion: true,
      reason: `Installed skill-crib binary does not support v0.2.2 \`${commandLabel} --json\`. Update packageSpec to skill-crib>=0.2.2,<0.3.`,
    };
  }
  const trimmed = res.stdout.trim();
  if (!trimmed) {
    const errText = stripAbsolutePaths(res.stderr.trim());
    return {
      ok: false,
      unsupportedVersion: false,
      reason: errText || `skill-crib ${commandLabel} exited with code ${res.exitCode} without JSON output.`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      ok: false,
      unsupportedVersion: false,
      reason: `skill-crib ${commandLabel} returned non-JSON output (exit ${res.exitCode}).`,
    };
  }
  const validated = schema.safeParse(parsed);
  if (!validated.success) {
    return {
      ok: false,
      unsupportedVersion: false,
      reason: `skill-crib ${commandLabel} JSON schema mismatch: ${validated.error.issues[0]?.message ?? "invalid payload"}`,
    };
  }
  return { ok: true, data: validated.data };
}

/** Parses `skill-crib list --json` output (valid only on exitCode 0). */
export function parseListJsonResult(res: OneShotResult): ParsedV022Result<V022ListOutput> {
  if (!res.timedOut && isUnsupportedV022Output(res)) {
    return {
      ok: false,
      unsupportedVersion: true,
      reason:
        "Installed skill-crib binary does not support v0.2.2 `list --json`. Update packageSpec to skill-crib>=0.2.2,<0.3.",
    };
  }
  if (res.exitCode !== 0) {
    const errText = stripAbsolutePaths(res.stderr.trim());
    return {
      ok: false,
      unsupportedVersion: false,
      reason: res.timedOut
        ? "skill-crib list timed out."
        : errText || `skill-crib list exited with code ${res.exitCode}.`,
    };
  }
  return tryParseJsonLine(res, v022ListOutputSchema, "list");
}

/**
 * Parses `skill-crib doctor --json` output.
 * Per v0.2.2 contract: exit 0, 5, and user lexicon input errors (exit 1) emit JSON;
 * usage errors (`--aliases` without `--library`), internal pack defects (exit 7),
 * and interruptions (exit 130) write no JSON.
 */
export function parseDoctorJsonResult(res: OneShotResult): ParsedV022Result<V022DoctorOutput> {
  if (res.exitCode === 130) {
    return { ok: false, unsupportedVersion: false, reason: "skill-crib doctor was interrupted." };
  }
  return tryParseJsonLine(res, v022DoctorOutputSchema, "doctor");
}

/**
 * Parses `skill-crib check --json` output.
 * Per v0.2.2 contract: exit 0 (`up-to-date`), 3 (`drift`/`not-imported`), and non-interrupted
 * structured errors emit JSON on stdout; exit 130 writes no JSON.
 */
export function parseCheckJsonResult(res: OneShotResult): ParsedV022Result<V022CheckOutput> {
  if (res.exitCode === 130) {
    return { ok: false, unsupportedVersion: false, reason: "skill-crib check was interrupted." };
  }
  return tryParseJsonLine(res, v022CheckOutputSchema, "check");
}
