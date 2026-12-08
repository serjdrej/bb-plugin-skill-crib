import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost, experimental_trackChildProcesses } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { runSmartDoctor } from "../src/health.js";
import { WorkerPool } from "../src/pool.js";
import { buildSkillCribInvocation, runSkillCribCommand } from "../src/runner.js";
import { DEFAULT_RUNTIME_SETTINGS } from "../src/schema.js";
import { ConfigStore } from "../src/store.js";
import { parseDoctorJsonResult, parseListJsonResult } from "../src/v022.js";

function hasLiveSkillCrib(): boolean {
  try {
    const out = execFileSync(
      "uvx",
      ["--from", DEFAULT_RUNTIME_SETTINGS.packageSpec, "skill-crib", "--version"],
      { encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "ignore"] },
    );
    return out.trim().startsWith("skill-crib 0.2.");
  } catch {
    return false;
  }
}

const LIVE_AVAILABLE = hasLiveSkillCrib();
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe.skipIf(!LIVE_AVAILABLE)("live integration with real skill-crib>=0.2.2,<0.3", () => {
  it(
    "indexes a synthetic library, serves scoped searches, reads sections/resources, gates skill_root, and disposes cleanly",
    async () => {
      const tracker = experimental_trackChildProcesses();
      const root = mkdtempSync(join(tmpdir(), "bb-sc-live-"));
      tempDirs.push(root);

      const libDir = join(root, "library");
      const stateHome = join(root, "state");
      mkdirSync(join(libDir, "core", "api-design", "references"), { recursive: true });
      mkdirSync(join(libDir, "private", "secret-skill"), { recursive: true });
      mkdirSync(stateHome, { recursive: true });

      const longBody =
        "## Overview\n" +
        "Design consistent REST APIs.\n\n" +
        "## Pagination\n" +
        "Use cursor-based pagination for stable results.\n" +
        "Padding text. ".repeat(350) +
        "\n";

      writeFileSync(
        join(libDir, "core", "api-design", "SKILL.md"),
        `---\nname: API Design Guide\ndescription: Best practices for REST endpoints and pagination\n---\n${longBody}`,
        "utf8",
      );
      writeFileSync(
        join(libDir, "core", "api-design", "references", "errors.md"),
        "# Error Codes\n\nAlways return structured error objects.\n",
        "utf8",
      );
      writeFileSync(
        join(libDir, "private", "secret-skill", "SKILL.md"),
        `---\nname: Private Internal Skill\ndescription: Should be hidden when scoped to core\n---\nPrivate content.\n`,
        "utf8",
      );

      const settings = {
        ...DEFAULT_RUNTIME_SETTINGS,
        stateHome,
      };

      // 1) Build index via one-shot runner (with external aliases to verify smart global doctor)
      const aliasesPath = join(root, "aliases.json");
      writeFileSync(
        aliasesPath,
        JSON.stringify({ schema_version: 1, aliases: { rest: ["api"] } }),
        "utf8",
      );
      const idxRes = await runSkillCribCommand(
        buildSkillCribInvocation(settings, [
          "index",
          "--library",
          libDir,
          "--aliases",
          aliasesPath,
        ]),
        { timeoutMs: 30_000 },
      );
      expect(idxRes.exitCode).toBe(0);

      // 2) Structured v0.2.2 `list --json` and `doctor --json` + smart global doctor
      const listAllRes = await runSkillCribCommand(
        buildSkillCribInvocation(settings, ["list", "--library", libDir, "--json"]),
        { timeoutMs: 30_000 },
      );
      const parsedListAll = parseListJsonResult(listAllRes);
      expect(parsedListAll.ok).toBe(true);
      if (parsedListAll.ok) {
        expect(parsedListAll.data.skills.map((s) => s.id)).toEqual([
          "core/api-design",
          "private/secret-skill",
        ]);
        expect(parsedListAll.data.scope_prefixes).toEqual(["core", "private"]);
      }

      const listScopedRes = await runSkillCribCommand(
        buildSkillCribInvocation(settings, [
          "list",
          "--library",
          libDir,
          "--scope",
          "core",
          "--json",
        ]),
        { timeoutMs: 30_000 },
      );
      const parsedListScoped = parseListJsonResult(listScopedRes);
      expect(parsedListScoped.ok).toBe(true);
      if (parsedListScoped.ok) {
        expect(parsedListScoped.data.skills.map((s) => s.id)).toEqual(["core/api-design"]);
        expect(parsedListScoped.data.scope_prefixes).toEqual(["core"]);
      }

      const docRes = await runSkillCribCommand(
        buildSkillCribInvocation(settings, [
          "doctor",
          "--library",
          libDir,
          "--aliases",
          aliasesPath,
          "--json",
        ]),
        { timeoutMs: 30_000 },
      );
      expect(docRes.exitCode).toBe(0);
      const parsedDoc = parseDoctorJsonResult(docRes);
      expect(parsedDoc.ok).toBe(true);
      if (parsedDoc.ok) {
        expect(parsedDoc.data.healthy).toBe(true);
        expect(parsedDoc.data.findings).toEqual([]);
      }

      // Smart global doctor suppresses the expected global `index-stale` caused by external aliases
      const { bb: fakeBb } = createFakePluginHost({ pluginId: "skill-crib" });
      const liveStore = new ConfigStore(fakeBb.storage.kv, { warn: () => {} });
      await liveStore.hydrate();
      await liveStore.upsertLibrary({
        id: "fixture",
        path: libDir,
        defaultAliases: aliasesPath,
      });
      const smartReport = await runSmartDoctor({
        store: liveStore,
        getSettings: () => settings,
      });
      expect(smartReport.healthy).toBe(true);
      expect(smartReport.exitCode).toBe(0);
      expect(smartReport.suppressedFalseStaleCount).toBe(1);
      expect(smartReport.stateRootFindings).toEqual([]);
      expect(smartReport.libraries).toHaveLength(1);
      expect(smartReport.libraries[0]!.healthy).toBe(true);

      // 3) Serve via WorkerPool with scope=["core"]
      const pool = new WorkerPool({
        settings,
        log: { info: () => {}, warn: () => {}, error: () => {} },
      });

      try {
        const scopedProfile = {
          libraryId: "fixture",
          libraryPath: libDir,
          scopes: ["core"],
          aliases: aliasesPath,
          lexicons: [],
          exposeSkillRoot: false,
        };

        // Search finds in-scope skill
        const searchOk = await pool.callTool(scopedProfile, "search_skills", {
          query: "pagination REST",
        });
        expect(searchOk.isError).toBe(false);
        const searchJson = JSON.parse(searchOk.content[0]!.text);
        expect(searchJson.skills.map((s: { id: string }) => s.id)).toEqual(["core/api-design"]);

        // Out-of-scope skill is hidden from search and refused by read_skill
        const searchHidden = await pool.callTool(scopedProfile, "search_skills", {
          query: "Private Internal",
        });
        expect(JSON.parse(searchHidden.content[0]!.text).skills).toEqual([]);

        const readHidden = await pool.callTool(scopedProfile, "read_skill", {
          skill_id: "private/secret-skill",
        });
        expect(readHidden.isError).toBe(true);
        expect(JSON.parse(readHidden.content[0]!.text).code).toBe("unknown_skill");

        // Auto mode returns outline for >4096B body + omits skill_root when exposeSkillRoot=false
        const readAuto = await pool.callTool(scopedProfile, "read_skill", {
          skill_id: "core/api-design",
        });
        expect(readAuto.isError).toBe(false);
        const autoPayload = JSON.parse(readAuto.content[0]!.text);
        expect(autoPayload.content).toContain("Over 4096 B of body");
        expect(autoPayload.skill_root).toBeUndefined();
        expect(autoPayload.resources).toEqual([
          { relative_path: "references/errors.md", size_bytes: expect.any(Number) },
        ]);

        // Section read works
        const readSection = await pool.callTool(scopedProfile, "read_skill", {
          skill_id: "core/api-design",
          section: "Overview",
        });
        expect(readSection.isError).toBe(false);
        expect(JSON.parse(readSection.content[0]!.text).content).toContain(
          "Design consistent REST APIs.",
        );

        // Resource read works
        const readRes = await pool.callTool(scopedProfile, "read_skill_resource", {
          skill_id: "core/api-design",
          relative_path: "references/errors.md",
        });
        expect(readRes.isError).toBe(false);
        expect(JSON.parse(readRes.content[0]!.text).content).toContain("structured error objects");

        // exposeSkillRoot=true returns real skill_root
        const readWithRoot = await pool.callTool(
          { ...scopedProfile, exposeSkillRoot: true },
          "read_skill",
          { skill_id: "core/api-design", section: "Overview" },
        );
        expect(readWithRoot.isError).toBe(false);
        expect(JSON.parse(readWithRoot.content[0]!.text).skill_root).toContain("api-design");

        // Ping all workers
        const pings = await pool.pingAll();
        expect(pings).toHaveLength(2);
        expect(pings.every((p) => p.ok)).toBe(true);

        await pool.dispose();
        await tracker.waitForExit();
        expect(tracker.running()).toHaveLength(0);
      } finally {
        await pool.dispose();
        tracker.dispose();
      }
    },
    60_000,
  );
});
