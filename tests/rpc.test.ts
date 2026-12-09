import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createFakePluginHost,
  experimental_trackChildProcesses,
  makeHostResponse,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSkillCribPlugin } from "../server.js";
import type { InvocationBuilder } from "../src/pool.js";
import { RPC_TAG_STATE, RPC_TAG_WORKERS } from "../src/rpc-contract.js";
import { buildServeArgs, type OneShotResult } from "../src/runner.js";

const FAKE_SCRIPT = resolve(import.meta.dirname, "fixtures", "fake-skill-crib.mjs");
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const fakeInvocationBuilder: InvocationBuilder = (profile) => ({
  command: process.execPath,
  args: [FAKE_SCRIPT, ...buildServeArgs(profile)],
  env: { ...process.env },
});

function createHarness(options?: {
  runCommand?: (inv: { command: string; args: string[] }) => Promise<OneShotResult>;
}) {
  const { bb, harness } = createFakePluginHost({
    pluginId: "skill-crib",
    agentSkillIds: ["skill-crib"],
    sdk: {
      system: {
        config: async () => ({ primaryHostId: "host_server" }),
      },
      threads: {
        get: async ({ threadId }: { threadId: string }) => ({
          id: threadId,
          projectId: "proj_1",
          environmentId: "env_1",
        }),
      },
      environments: {
        get: async ({ environmentId }: { environmentId: string }) => ({
          id: environmentId,
          hostId: "host_server",
        }),
      },
    },
  });

  const plugin = createSkillCribPlugin({
    buildInvocation: fakeInvocationBuilder,
    ...(options?.runCommand ? { runCommand: async (inv) => options.runCommand!(inv) } : {}),
  });

  return { bb, harness, plugin };
}

describe("skill-crib live RPC contract & invalidation", () => {
  it("manages libraries, bindings, discovery/import, skill reads, workers, and emits tagged invalidations", async () => {
    const tracker = experimental_trackChildProcesses();
    const { bb, harness, plugin } = createHarness();
    await plugin(bb);

    try {
      let invalidationCount = 0;
      harness.inspection.experimental_onRpcInvalidation(() => {
        invalidationCount += 1;
      });

      // 1) Initial overview passes strict JSON output validation
      const initial = (await harness.behavior.callRpc("overview", {})) as {
        primaryHostId: string | null;
        libraries: unknown[];
        projectBindings: unknown[];
        threadBindings: unknown[];
        workers: unknown[];
      };
      expect(initial.primaryHostId).toBe("host_server");
      expect(initial.libraries).toEqual([]);

      // 2) Upsert library + merge-update preserving omitted fields + null clears optional field
      const added = (await harness.behavior.callRpc("library_upsert", {
        id: "legal",
        path: "/srv/legal",
        description: "Legal library",
        defaultScopes: ["ru/contracts"],
        defaultInstructionsNote: "Cite statutory articles.",
      })) as { action: string; library: { id: string; defaultScopes: string[] | null; sourcesPath: string | null } };
      expect(added.action).toBe("added");
      expect(added.library.defaultScopes).toEqual(["ru/contracts"]);
      expect(invalidationCount).toBeGreaterThanOrEqual(1);
      expect(harness.inspection.experimental_rpcInvalidations.at(-1)).toContain(RPC_TAG_STATE);

      const updated = (await harness.behavior.callRpc("library_upsert", {
        id: "legal",
        sourcesPath: "/srv/legal/sources.json",
      })) as {
        action: string;
        library: { defaultScopes: string[] | null; defaultInstructionsNote: string | null; sourcesPath: string | null };
      };
      expect(updated.action).toBe("updated");
      expect(updated.library.defaultScopes).toEqual(["ru/contracts"]);
      expect(updated.library.defaultInstructionsNote).toBe("Cite statutory articles.");
      expect(updated.library.sourcesPath).toBe("/srv/legal/sources.json");

      const clearedNote = (await harness.behavior.callRpc("library_upsert", {
        id: "legal",
        defaultInstructionsNote: null,
      })) as { library: { defaultInstructionsNote: string | null } };
      expect(clearedNote.library.defaultInstructionsNote).toBeNull();

      // 3) Bind project + resolve + conflict refusal on library_remove without force
      await harness.behavior.callRpc("binding_bind", {
        targetKind: "project",
        targetId: "proj_1",
        library: "legal",
        scopesMode: "override",
        scopes: ["ru/contracts"],
        exposeSkillRoot: true,
      });

      const resolved = (await harness.behavior.callRpc("binding_resolve", {
        threadId: "thr_1",
      })) as {
        bound: boolean;
        projectId: string | null;
        tools: string[];
        entries: Array<{ libraryId: string; effectiveExposeSkillRoot: boolean }>;
      };
      expect(resolved.bound).toBe(true);
      expect(resolved.projectId).toBe("proj_1");
      expect(resolved.tools).toEqual(["search_skills", "read_skill", "read_skill_resource"]);
      expect(resolved.entries[0]!.effectiveExposeSkillRoot).toBe(true);

      await expect(
        harness.behavior.callRpc("library_remove", { id: "legal" }),
      ).rejects.toMatchObject({ code: "conflict" });

      // 4) Search, read skill, read resource via RPC (never exposes skill_root)
      // Lazy worker spawn should also invalidate RPC_TAG_WORKERS!
      const invalidationsBeforeSpawn = harness.inspection.experimental_rpcInvalidations.length;
      const searchRes = (await harness.behavior.callRpc("skills_search", {
        libraryId: "legal",
        query: "nda",
        threadId: "thr_1",
      })) as { skills: Array<{ id: string }>; error: string | null };
      expect(searchRes.error).toBeNull();
      expect(searchRes.skills[0]!.id).toBe("ru/contracts/demo-skill");
      expect(
        harness.inspection.experimental_rpcInvalidations
          .slice(invalidationsBeforeSpawn)
          .some((tags) => tags?.includes(RPC_TAG_WORKERS)),
      ).toBe(true);

      const readRes = (await harness.behavior.callRpc("skills_read", {
        libraryId: "legal",
        skillId: "ru/contracts/demo-skill",
        mode: "full",
        threadId: "thr_1",
      })) as { id: string; content: string; resources: Array<{ relativePath: string }> | null };
      expect(readRes.content).toContain("Mode=full");
      expect(readRes.resources?.[0]?.relativePath).toBe("ref.md");

      const resourceRes = (await harness.behavior.callRpc("skills_read_resource", {
        libraryId: "legal",
        skillId: "ru/contracts/demo-skill",
        relativePath: "ref.md",
      })) as { content: string };
      expect(resourceRes.content).toBe("resource:ru/contracts/demo-skill:ref.md");

      // 5) Worker ping & restart emit RPC_TAG_WORKERS invalidation
      const pingRes = (await harness.behavior.callRpc("workers_ping", {})) as {
        results: Array<{ ok: boolean; libraryId: string }>;
      };
      expect(pingRes.results).toHaveLength(1);
      expect(pingRes.results[0]!.ok).toBe(true);

      const restartRes = (await harness.behavior.callRpc("workers_restart", {
        libraryId: "legal",
      })) as { closedWorkers: number };
      expect(restartRes.closedWorkers).toBe(1);
      expect(harness.inspection.experimental_rpcInvalidations.at(-1)).toContain(RPC_TAG_WORKERS);

      // 6) library_discover + library_import_discovered
      const dir = mkdtempSync(join(tmpdir(), "sc-rpc-discover-"));
      tempDirs.push(dir);
      const discLib = join(dir, "design-kit");
      mkdirSync(discLib, { recursive: true });
      writeFileSync(
        join(dir, "config.json"),
        JSON.stringify({
          schema_version: 1,
          libraries: {
            "design-kit-abcdef": {
              canonical_identity: discLib,
              resolved_path: discLib,
            },
          },
        }),
        "utf8",
      );
      await harness.behavior.setSettings({ stateHome: dir });

      const discovered = (await harness.behavior.callRpc("library_discover", {})) as {
        exists: boolean;
        discovered: Array<{ suggestedId: string; path: string; registeredAs: string | null }>;
      };
      expect(discovered.exists).toBe(true);
      expect(discovered.discovered[0]!.suggestedId).toBe("design-kit");

      const imported = (await harness.behavior.callRpc("library_import_discovered", {
        paths: [discLib],
      })) as { imported: Array<{ id: string }> };
      expect(imported.imported.map((l) => l.id)).toEqual(["design-kit"]);

      // 7) Thread override blocks skills_search even when scopes are passed, and thread.deleted invalidates state
      await harness.behavior.callRpc("binding_bind", {
        targetKind: "thread",
        targetId: "thr_temp",
        disable: true,
      });
      await expect(
        harness.behavior.callRpc("skills_search", {
          libraryId: "legal",
          query: "nda",
          threadId: "thr_temp",
          scopes: ["ru/contracts"],
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
      const countBeforeDelete = harness.inspection.experimental_rpcInvalidations.length;
      await harness.behavior.emitThreadEvent("thread.deleted", {
        thread: makeThreadResponse({ id: "thr_temp", projectId: "proj_1" }),
      });
      await vi.waitFor(() => {
        expect(harness.inspection.experimental_rpcInvalidations.length).toBeGreaterThan(
          countBeforeDelete,
        );
      });

      // experimental_host.deleted runs cleanly without throwing
      await harness.behavior.emitThreadEvent("experimental_host.deleted", {
        host: makeHostResponse({ id: "host_server", name: "Server" }),
      });

      const forced = (await harness.behavior.callRpc("library_remove", {
        id: "legal",
        force: true,
      })) as { removed: boolean; cleanedCount: number };
      expect(forced.removed).toBe(true);
      expect(forced.cleanedCount).toBe(1);

      await harness.lifecycle.dispose();
      await tracker.waitForExit();
      expect(tracker.running()).toHaveLength(0);
    } finally {
      await harness.lifecycle.dispose();
      tracker.dispose();
    }
  });

  it("handles ops_index, ops_doctor, ops_check (drift + refusal) and validates stateHome setting", async () => {
    const { bb, harness, plugin } = createHarness({
      runCommand: async (inv) => {
        if (inv.args.includes("check")) {
          return {
            exitCode: 3,
            status: "drift",
            stdout: "upstream drift detected\n",
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
            timedOut: false,
          };
        }
        return {
          exitCode: 0,
          status: "ok",
          stdout: "ok\n",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
        };
      },
    });
    await plugin(bb);

    await harness.behavior.callRpc("library_upsert", {
      id: "docs",
      path: "/srv/docs",
    });

    // ops_check without sourcesPath refuses with invalid
    await expect(
      harness.behavior.callRpc("ops_check", { libraryId: "docs" }),
    ).rejects.toMatchObject({ code: "invalid" });

    // ops_check with explicit sourcesPath preserves exitCode 3 drift
    const chk = (await harness.behavior.callRpc("ops_check", {
      libraryId: "docs",
      sourcesPath: "/srv/sources.json",
    })) as { exitCode: number; status: string };
    expect(chk.exitCode).toBe(3);
    expect(chk.status).toBe("drift");

    const idx = (await harness.behavior.callRpc("ops_index", {
      libraryId: "docs",
      allowUnavailable: true,
    })) as { exitCode: number };
    expect(idx.exitCode).toBe(0);

    const doc = (await harness.behavior.callRpc("ops_doctor", {
      libraryId: null,
    })) as { exitCode: number };
    expect(doc.exitCode).toBe(0);

    // Relative stateHome rejected by setting schema
    await expect(
      harness.behavior.setSettings({ stateHome: "relative/state/home" }),
    ).rejects.toThrow();

    await harness.lifecycle.dispose();
  });

  it("supports default_access_set, library defaultExposeSkillRoot, aliases mismatch warnings, and auto-invalidates workers on ops_index", async () => {
    const tracker = experimental_trackChildProcesses();
    const { bb, harness, plugin } = createHarness({
      runCommand: async () => ({
        exitCode: 0,
        status: "ok",
        stdout: "ok\n",
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
      }),
    });
    await plugin(bb);

    try {
      await harness.behavior.callRpc("library_upsert", {
        id: "legal",
        path: "/srv/legal",
        defaultAliases: "/srv/legal/aliases.json",
        defaultExposeSkillRoot: true,
      });

      const toggled = (await harness.behavior.callRpc("default_access_set", {
        mode: "all",
      })) as { previous: string; mode: string };
      expect(toggled).toEqual({ previous: "explicit", mode: "all" });

      const overview = (await harness.behavior.callRpc("overview", {})) as {
        defaultAccessMode: string;
        libraries: Array<{ id: string; defaultExposeSkillRoot: boolean }>;
      };
      expect(overview.defaultAccessMode).toBe("all");
      expect(overview.libraries[0]!.defaultExposeSkillRoot).toBe(true);

      const resolved = (await harness.behavior.callRpc("binding_resolve", {
        projectId: "proj_unbound",
        hostId: "host_server",
      })) as {
        bound: boolean;
        source: string | null;
        defaultAccessMode: string;
        entries: Array<{ libraryId: string; effectiveExposeSkillRoot: boolean }>;
      };
      expect(resolved.bound).toBe(true);
      expect(resolved.source).toBe("default");
      expect(resolved.defaultAccessMode).toBe("all");
      expect(resolved.entries[0]!.effectiveExposeSkillRoot).toBe(true);

      // Warm up a worker via skills_search, then run ops_index -> worker should be automatically closed
      await harness.behavior.callRpc("skills_search", {
        libraryId: "legal",
        query: "nda",
      });
      const beforeIdx = (await harness.behavior.callRpc("overview", {})) as {
        workers: unknown[];
      };
      expect(beforeIdx.workers).toHaveLength(1);

      const idxRes = (await harness.behavior.callRpc("ops_index", {
        libraryId: "legal",
      })) as { exitCode: number };
      expect(idxRes.exitCode).toBe(0);

      const afterIdx = (await harness.behavior.callRpc("overview", {})) as {
        workers: unknown[];
      };
      expect(afterIdx.workers).toHaveLength(0);

      // Binding with a different aliases path returns a non-blocking index-stale warning
      const bindRes = (await harness.behavior.callRpc("binding_bind", {
        targetKind: "project",
        targetId: "proj_custom",
        library: "legal",
        aliasesMode: "override",
        aliases: "/srv/other/aliases.json",
        exposeSkillRootMode: "off",
      })) as {
        binding: { entries: Array<{ exposeSkillRootMode: string; exposeSkillRoot: boolean }> };
        warnings: string[];
      };
      expect(bindRes.warnings).toHaveLength(1);
      expect(bindRes.warnings[0]).toMatch(/index-stale/);
      expect(bindRes.binding.entries[0]!.exposeSkillRootMode).toBe("off");
      expect(bindRes.binding.entries[0]!.exposeSkillRoot).toBe(false);

      // Legacy boolean `exposeSkillRoot: false` without `exposeSkillRootMode` also maps to "off"
      const legacyFalse = (await harness.behavior.callRpc("binding_bind", {
        targetKind: "project",
        targetId: "proj_legacy_false",
        library: "legal",
        exposeSkillRoot: false,
      })) as {
        binding: { entries: Array<{ exposeSkillRootMode: string; exposeSkillRoot: boolean }> };
      };
      expect(legacyFalse.binding.entries[0]!.exposeSkillRootMode).toBe("off");
      expect(legacyFalse.binding.entries[0]!.exposeSkillRoot).toBe(false);

      await harness.lifecycle.dispose();
      await tracker.waitForExit();
      expect(tracker.running()).toHaveLength(0);
    } finally {
      await harness.lifecycle.dispose();
      tracker.dispose();
    }
  });

  it("keeps warm workers alive across bind/unbind and blocks unbound libraries in explorer RPC for bound threads", async () => {
    const tracker = experimental_trackChildProcesses();
    const { bb, harness, plugin } = createHarness();
    await plugin(bb);

    try {
      await harness.behavior.callRpc("library_upsert", { id: "alpha", path: "/srv/alpha" });
      await harness.behavior.callRpc("library_upsert", { id: "beta", path: "/srv/beta" });
      await harness.behavior.callRpc("binding_bind", {
        targetKind: "project",
        targetId: "proj_1",
        library: "alpha",
      });

      // Warm up worker for alpha
      const first = (await harness.behavior.callRpc("skills_search", {
        libraryId: "alpha",
        query: "first",
        threadId: "thr_1",
      })) as { skills: Array<{ description: string }> };
      const pidMatch1 = first.skills[0]!.description.match(/pid=(\d+)/);
      expect(pidMatch1).not.toBeNull();

      // Binding/unbinding another project to alpha must NOT invalidate or restart alpha's warm worker
      const bindOther = (await harness.behavior.callRpc("binding_bind", {
        targetKind: "project",
        targetId: "proj_2",
        library: "alpha",
      })) as { invalidatedWorkers: number };
      expect(bindOther.invalidatedWorkers).toBe(0);

      const unbindOther = (await harness.behavior.callRpc("binding_unbind", {
        targetKind: "project",
        targetId: "proj_2",
        library: "alpha",
      })) as { invalidatedWorkers: number };
      expect(unbindOther.invalidatedWorkers).toBe(0);

      const second = (await harness.behavior.callRpc("skills_search", {
        libraryId: "alpha",
        query: "second",
        threadId: "thr_1",
      })) as { skills: Array<{ description: string }> };
      expect(second.skills[0]!.description).toContain(`pid=${pidMatch1![1]}`);

      // Bound project/thread CANNOT bypass its binding to inspect unbound library `beta`
      await expect(
        harness.behavior.callRpc("skills_search", {
          libraryId: "beta",
          query: "secret",
          threadId: "thr_1",
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
      await expect(
        harness.behavior.callRpc("skills_read", {
          libraryId: "beta",
          skillId: "core/guide",
          projectId: "proj_1",
        }),
      ).rejects.toMatchObject({ code: "forbidden" });

      // Global explorer (no projectId/threadId) can still browse `beta`
      const globalBeta = (await harness.behavior.callRpc("skills_search", {
        libraryId: "beta",
        query: "ok",
      })) as { error: string | null };
      expect(globalBeta.error).toBeNull();

      await harness.lifecycle.dispose();
      await tracker.waitForExit();
      expect(tracker.running()).toHaveLength(0);
    } finally {
      await harness.lifecycle.dispose();
      tracker.dispose();
    }
  });
});
