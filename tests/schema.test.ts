import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_INSTRUCTIONS_CHARS,
  buildDynamicInstructions,
} from "../src/instructions.js";
import {
  buildServeArgs,
  buildSkillCribInvocation,
  discoverRegisteredLibraries,
} from "../src/runner.js";
import {
  DEFAULT_RUNTIME_SETTINGS,
  PLUGIN_VERSION,
  SKILL_CRIB_TOOL_NAMES,
  buildAdvertisedToolParameters,
  hasLoneSurrogate,
  isValidLexiconSelection,
  isValidScope,
  normalizeScopes,
  stripAbsolutePaths,
  suggestLibrarySlug,
  validateInstructionsNote,
} from "../src/schema.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("schema validation matching skill-crib contracts", () => {
  it("validates NFC scopes and deduplicates in first-use order", () => {
    expect(isValidScope("core")).toBe(true);
    expect(isValidScope("domain/sub-topic")).toBe(true);
    expect(isValidScope("caf\u00e9/guide")).toBe(true); // NFC
    expect(isValidScope("skills/\u{1F680}")).toBe(true); // valid astral scalar

    // Invalid scopes per skill-crib rules
    expect(isValidScope("")).toBe(false);
    expect(isValidScope(".")).toBe(false);
    expect(isValidScope("..")).toBe(false);
    expect(isValidScope("/leading")).toBe(false);
    expect(isValidScope("trailing/")).toBe(false);
    expect(isValidScope("double//slash")).toBe(false);
    expect(isValidScope("a/../b")).toBe(false);
    expect(isValidScope("a/./b")).toBe(false);
    expect(isValidScope("a\\b")).toBe(false);
    expect(isValidScope("C:foo")).toBe(false);
    expect(isValidScope("cafe\u0301/guide")).toBe(false); // NFD
    expect(isValidScope("bad\nscope")).toBe(false);
    expect(isValidScope("bad\u200bscope")).toBe(false); // Cf format char
    expect(isValidScope("bad\uD800scope")).toBe(false); // lone surrogate

    expect(normalizeScopes(["b/x", "a", "b/x", "c"])).toEqual(["b/x", "a", "c"]);
    expect(() => normalizeScopes([])).toThrow();
  });

  it("detects lone surrogates while accepting valid astral surrogate pairs", () => {
    expect(hasLoneSurrogate("hello")).toBe(false);
    expect(hasLoneSurrogate("🚀✨")).toBe(false);
    expect(hasLoneSurrogate("bad\uD800")).toBe(true);
    expect(hasLoneSurrogate("bad\uDC00")).toBe(true);
    expect(hasLoneSurrogate("\uDC00\uD800")).toBe(true);
  });

  it("validates instructions_note up to 300 Unicode scalar values", () => {
    expect(validateInstructionsNote("  Prefer core skills first.  ")).toBe(
      "Prefer core skills first.",
    );
    expect(validateInstructionsNote("🚀".repeat(300))).toBe("🚀".repeat(300));
    expect(() => validateInstructionsNote("🚀".repeat(301))).toThrow();
    expect(() => validateInstructionsNote("   ")).toThrow();
    expect(() => validateInstructionsNote("line1\nline2")).toThrow();
    expect(() => validateInstructionsNote("tab\there")).toThrow();
    expect(() => validateInstructionsNote("zero\u200bwidth")).toThrow();
    expect(() => validateInstructionsNote("surrogate\uD800")).toThrow();
  });

  it("builds flat tool schemas without $ref and narrows single vs multi-library", () => {
    for (const toolName of SKILL_CRIB_TOOL_NAMES) {
      const single = buildAdvertisedToolParameters(toolName, ["only-lib"]);
      expect(single.type).toBe("object");
      expect(single.additionalProperties).toBe(false);
      expect(JSON.stringify(single)).not.toContain("$ref");
      expect((single.properties as Record<string, unknown>).library).toBeUndefined();
      expect(single.required as string[]).not.toContain("library");

      const multi = buildAdvertisedToolParameters(toolName, ["lib-a", "lib-b"]);
      expect(multi.type).toBe("object");
      expect(multi.additionalProperties).toBe(false);
      expect(JSON.stringify(multi)).not.toContain("$ref");
      expect((multi.properties as Record<string, Record<string, unknown>>).library).toMatchObject({
        type: "string",
        enum: ["lib-a", "lib-b"],
      });
      expect(multi.required as string[]).toContain("library");
    }
  });

  it("builds uvx and direct invocations and serve argv with --flag=value and rejects leading dashes", () => {
    const uvxInv = buildSkillCribInvocation(DEFAULT_RUNTIME_SETTINGS, ["--version"]);
    expect(uvxInv.command).toBe("uvx");
    expect(uvxInv.args).toEqual(["--from=skill-crib>=0.2.2,<0.3", "skill-crib", "--version"]);
    expect(uvxInv.env.PYTHONUTF8).toBe("1");

    expect(() =>
      buildSkillCribInvocation({ ...DEFAULT_RUNTIME_SETTINGS, packageSpec: "--offline" }, [
        "--version",
      ]),
    ).toThrow(/packageSpec/);
    expect(isValidLexiconSelection("--expose-skill-root")).toBe(false);
    expect(isValidLexiconSelection("ru")).toBe(true);

    const directInv = buildSkillCribInvocation(
      { ...DEFAULT_RUNTIME_SETTINGS, command: "/usr/local/bin/skill-crib", stateHome: "/tmp/sc" },
      ["doctor"],
    );
    expect(directInv.command).toBe("/usr/local/bin/skill-crib");
    expect(directInv.args).toEqual(["doctor"]);
    expect(directInv.env.SKILL_CRIB_HOME).toBe("/tmp/sc");

    const serveArgs = buildServeArgs({
      libraryPath: "/srv/skills",
      scopes: ["core", "web"],
      aliases: "/srv/aliases.json",
      lexicons: ["ru"],
      exposeSkillRoot: true,
    });
    expect(serveArgs).toEqual([
      "serve",
      "--library=/srv/skills",
      "--lexicon=ru",
      "--scope=core",
      "--scope=web",
      "--aliases=/srv/aliases.json",
      "--expose-skill-root",
    ]);
  });

  it("redacts all absolute path forms while preserving relative skill IDs and http(s) URLs", () => {
    expect(stripAbsolutePaths("failed reading /Users/alice/skills/foo")).toBe(
      "failed reading <path>",
    );
    expect(stripAbsolutePaths("err: path=/srv/lib --library=/var/data [/tmp] {\"p\":\"/etc\"}")).toBe(
      "err: path=<path> --library=<path> [<path>] {\"p\":\"<path>\"}",
    );
    expect(stripAbsolutePaths("file:///Users/alice/lib and C:/Users/alice/lib")).toBe(
      "<path> and <path>",
    );
    expect(stripAbsolutePaths("C:\\Users\\alice\\lib and \\\\server\\share\\skills")).toBe(
      "<path> and <path>",
    );
    expect(
      stripAbsolutePaths(
        "skill core/api-design docs at https://github.com/serjdrej/skill-crib (0/3)",
      ),
    ).toBe("skill core/api-design docs at https://github.com/serjdrej/skill-crib (0/3)");
  });

  it("discovers libraries read-only from stateHome config.json with clean slugs", () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-discover-"));
    tempDirs.push(dir);
    const libA = join(dir, "legal-kit");
    const libB = join(dir, "ui-kit", "library");
    mkdirSync(libA, { recursive: true });
    mkdirSync(libB, { recursive: true });

    const stateHome = join(dir, "state");
    mkdirSync(stateHome, { recursive: true });
    writeFileSync(
      join(stateHome, "config.json"),
      JSON.stringify({
        schema_version: 1,
        libraries: {
          "legal-kit-1111222233334444": {
            canonical_identity: libA.toLowerCase(),
            original_path: libA,
          },
          "library-aaaa1111bbbb2222": {
            canonical_identity: libB.toLowerCase(),
            original_path: libB,
            resolved_path: libB,
          },
          "relative-entry": {
            canonical_identity: "relative/not-abs",
            original_path: "./relative",
          },
        },
      }),
      "utf8",
    );

    const found = discoverRegisteredLibraries({ ...DEFAULT_RUNTIME_SETTINGS, stateHome });
    expect(found.exists).toBe(true);
    expect(found.error).toBeUndefined();
    expect(found.libraries.map((l) => [l.suggestedId, l.path, l.existsOnDisk])).toEqual([
      ["legal-kit", libA, true],
      ["ui-kit", libB, true],
    ]);
    expect(suggestLibrarySlug("My Cool Library!!")).toBe("my-cool-library");

    // Array `libraries` is rejected cleanly instead of crashing
    writeFileSync(join(stateHome, "config.json"), JSON.stringify({ libraries: [] }), "utf8");
    const bad = discoverRegisteredLibraries({ ...DEFAULT_RUNTIME_SETTINGS, stateHome });
    expect(bad.error).toContain("valid libraries object");
  });

  it("keeps PLUGIN_VERSION synced with package.json and truncates instructions on surrogate-safe boundaries", () => {
    const pkg = JSON.parse(
      readFileSync(resolve(import.meta.dirname, "..", "package.json"), "utf8"),
    ) as { version: string };
    expect(PLUGIN_VERSION).toBe(pkg.version);

    // Construct multi-library instructions whose boundary at MAX_INSTRUCTIONS_CHARS falls mid-surrogate-pair
    const emojiChunk = "🚀".repeat(120); // 240 UTF-16 code units, all surrogate pairs
    const entries = Array.from({ length: 160 }, (_, idx) => ({
      library: {
        id: `lib-${String(idx).padStart(3, "0")}`,
        path: `/srv/lib-${idx}`,
        description: idx === 0 ? "a" : emojiChunk,
      },
      scopes: null,
      aliases: null,
      lexicons: [] as string[],
      instructionsNote: null,
      exposeSkillRootRequested: false,
    }));

    // Try both parities (0 and 1 extra char on entry 0) to guarantee at least one hits a high surrogate exactly at MAX_INSTRUCTIONS_CHARS - 1
    for (const pad of ["", "x"]) {
      entries[0]!.library.description = pad;
      const out = buildDynamicInstructions({
        disabled: false,
        source: "project",
        targetId: "proj_1",
        entries,
        missingLibraryIds: [],
      });
      expect(out).not.toBeNull();
      expect(out!.length).toBeLessThanOrEqual(MAX_INSTRUCTIONS_CHARS);
      expect(hasLoneSurrogate(out!)).toBe(false);
    }
  });
});
