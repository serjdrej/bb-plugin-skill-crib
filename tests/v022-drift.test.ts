import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { createSkillCribPlugin } from "../server.js";
import { runSmartDoctor } from "../src/health.js";
import type { InvocationBuilder } from "../src/pool.js";
import { ConfigStore } from "../src/store.js";
import { RPC_TAG_DRIFT } from "../src/rpc-contract.js";
import {
  buildServeArgs,
  discoverRegisteredLibraries,
  type OneShotResult,
} from "../src/runner.js";
import {
  DEFAULT_RUNTIME_SETTINGS,
  isValidScope,
  validateInstructionsNote,
} from "../src/schema.js";
import {
  parseCheckJsonResult,
  parseDoctorJsonResult,
  parseListJsonResult,
} from "../src/v022.js";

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

function makeOneShot(overrides: Partial<OneShotResult>): OneShotResult {
  return {
    exitCode: 0,
    status: "ok",
    stdout: "",
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut: false,
    ...overrides,
  };
}

describe("skill-crib v0.2.2 parsers and contract hardening", () => {
  it("parses v0.2.2 list/doctor/check JSON outputs and detects older <0.2.2 binaries cleanly", () => {
    const listOk = parseListJsonResult(
      makeOneShot({
        stdout: JSON.stringify({
          schema_version: 1,
          skills: [{ id: "core/ui", name: "UI", description: "Desc", skill_bytes: 120 }],
          unavailable_skill_ids: ["core/broken"],
          scope_prefixes: ["core"],
        }),
      }),
    );
    expect(listOk.ok).toBe(true);
    if (listOk.ok) {
      expect(listOk.data.scope_prefixes).toEqual(["core"]);
      expect(listOk.data.skills[0]!.skill_bytes).toBe(120);
    }

    const oldList = parseListJsonResult(
      makeOneShot({
        exitCode: 2,
        status: "policy_refused",
        stderr: "skill-crib: error: argument command: invalid choice: 'list'",
      }),
    );
    expect(oldList.ok).toBe(false);
    if (!oldList.ok) {
      expect(oldList.unsupportedVersion).toBe(true);
    }

    // doctor exit 1 with user LexiconLoadError still emits valid JSON
    const docLexErr = parseDoctorJsonResult(
      makeOneShot({
        exitCode: 1,
        status: "invalid_input",
        stdout: JSON.stringify({
          schema_version: 1,
          healthy: false,
          findings: [],
          input_errors: ["bad lexicon json"],
        }),
        stderr: "bad lexicon json\n",
      }),
    );
    expect(docLexErr.ok).toBe(true);
    if (docLexErr.ok) {
      expect(docLexErr.data.healthy).toBe(false);
      expect(docLexErr.data.input_errors).toEqual(["bad lexicon json"]);
    }

    // doctor exit 130 (interrupted) writes no JSON
    const docInterrupted = parseDoctorJsonResult(
      makeOneShot({ exitCode: 130, status: "interrupted" }),
    );
    expect(docInterrupted.ok).toBe(false);

    // check exit 3 (drift) parses structured sources
    const chkDrift = parseCheckJsonResult(
      makeOneShot({
        exitCode: 3,
        status: "drift",
        stdout: JSON.stringify({
          schema_version: 1,
          exit_code: 3,
          sources: [
            {
              id: "alpha",
              status: "drift",
              exit_code: 3,
              locked_revision: "1111aaaa",
              remote_revision: "2222bbbb",
            },
          ],
          errors: [],
        }),
      }),
    );
    expect(chkDrift.ok).toBe(true);
    if (chkDrift.ok) {
      expect(chkDrift.data.sources[0]!.status).toBe("drift");
    }
  });

  it("rejects Unicode unassigned (Cn) code points and symlinked config.json per skill-crib contract", () => {
    // U+0378 is Unicode category Cn (unassigned)
    expect(isValidScope("core/\u0378bad")).toBe(false);
    expect(() => validateInstructionsNote("Note with \u0378 unassigned")).toThrow();

    const dir = mkdtempSync(join(tmpdir(), "sc-symlink-"));
    tempDirs.push(dir);
    const realTarget = join(dir, "real-config.json");
    writeFileSync(realTarget, JSON.stringify({ schema_version: 1, libraries: {} }), "utf8");
    symlinkSync(realTarget, join(dir, "config.json"));

    const discovery = discoverRegisteredLibraries({
      ...DEFAULT_RUNTIME_SETTINGS,
      stateHome: dir,
    });
    expect(discovery.exists).toBe(true);
    expect(discovery.error).toMatch(/symbolic link/i);
    expect(discovery.libraries).toEqual([]);

    // Dangling symlink must also be rejected rather than silently treated as missing
    const danglingDir = mkdtempSync(join(tmpdir(), "sc-dangling-"));
    tempDirs.push(danglingDir);
    symlinkSync(join(danglingDir, "does-not-exist.json"), join(danglingDir, "config.json"));
    const danglingDiscovery = discoverRegisteredLibraries({
      ...DEFAULT_RUNTIME_SETTINGS,
      stateHome: danglingDir,
    });
    expect(danglingDiscovery.exists).toBe(true);
    expect(danglingDiscovery.error).toMatch(/symbolic link/i);
    expect(danglingDiscovery.libraries).toEqual([]);
  });
});

describe("Phase 2.1 (catalog + smart Global doctor) and Phase 3 (scheduled drift monitor)", () => {
  it("populates empty @skill mentions from cached `list --json` and invalidates cache on index", async () => {
    let listCalls = 0;
    const { bb, harness } = createFakePluginHost({
      pluginId: "skill-crib",
      agentSkillIds: ["skill-crib"],
      sdk: {
        system: { config: async () => ({ primaryHostId: "host_server" }) },
        threads: {
          get: async ({ threadId }: { threadId: string }) => ({
            id: threadId,
            projectId: "proj_1",
            environmentId: null,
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

    const instance = createSkillCribPlugin({
      buildInvocation: fakeInvocationBuilder,
      runCommand: async (inv) => {
        if (inv.args.includes("list")) {
          listCalls += 1;
          return makeOneShot({
            stdout: JSON.stringify({
              schema_version: 1,
              skills: [
                {
                  id: "core/design-md",
                  name: "Design MD",
                  description: "Write DESIGN.md specs",
                  skill_bytes: 512,
                },
              ],
              unavailable_skill_ids: [],
              scope_prefixes: ["core"],
            }),
          });
        }
        return makeOneShot({ stdout: "ok\n" });
      },
    });
    await instance(bb);

    try {
      await harness.behavior.callRpc("library_upsert", {
        id: "design",
        path: "/srv/design",
      });

      const provider = harness.registrations.mentionProviders.find((p) => p.id === "skill")!;
      // Empty `@` query pulls catalog via `skill-crib list --json`
      const items1 = await provider.search({
        trigger: "@",
        query: "",
        projectId: "proj_1",
        threadId: "thr_1",
        experimental_signal: new AbortController().signal,
      });
      expect(items1).toHaveLength(1);
      expect(items1[0]!.title).toBe("Design MD");
      expect(listCalls).toBe(1);

      // Second call hits 60s in-memory cache -> zero extra subprocess spawns
      const items2 = await provider.search({
        trigger: "@",
        query: "design:",
        projectId: "proj_1",
        threadId: "thr_1",
        experimental_signal: new AbortController().signal,
      });
      expect(items2).toHaveLength(1);
      expect(listCalls).toBe(1);

      // RPC skills_catalog returns cached scopePrefixes too
      const cat = (await harness.behavior.callRpc("skills_catalog", {
        libraryId: "design",
      })) as { scopePrefixes: string[]; skills: Array<{ id: string }> };
      expect(cat.scopePrefixes).toEqual(["core"]);
      expect(cat.skills[0]!.id).toBe("core/design-md");
      expect(listCalls).toBe(1);

      // Running ops_index invalidates the catalog cache
      await harness.behavior.callRpc("ops_index", { libraryId: "design" });
      await harness.behavior.callRpc("skills_catalog", { libraryId: "design" });
      expect(listCalls).toBe(2);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("filters false global index-stale findings only for healthy profiled libraries while preserving real state-root issues", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "sc-doctor-"));
    tempDirs.push(stateDir);
    const libPath = join(stateDir, "design-lib");
    mkdirSync(libPath, { recursive: true });
    writeFileSync(
      join(stateDir, "config.json"),
      JSON.stringify({
        schema_version: 1,
        libraries: {
          "library-aaaa1111": {
            canonical_identity: libPath.toLowerCase(),
            resolved_path: libPath,
          },
        },
      }),
      "utf8",
    );

    let includeRealStateIssue = false;
    let simulatePrunedOk = false;
    let simulateTruncatedZero = false;

    const { bb, harness } = createFakePluginHost({
      pluginId: "skill-crib",
      agentSkillIds: ["skill-crib"],
      sdk: {
        system: { config: async () => ({ primaryHostId: "host_server" }) },
      },
    });

    const instance = createSkillCribPlugin({
      buildInvocation: fakeInvocationBuilder,
      runCommand: async (inv) => {
        const isProfiled = inv.args.some((a) => a.startsWith("--library="));
        if (isProfiled) {
          return makeOneShot({
            exitCode: 0,
            stdout: JSON.stringify({
              schema_version: 1,
              healthy: true,
              findings: [],
              input_errors: [],
            }),
          });
        }
        if (simulateTruncatedZero) {
          return makeOneShot({
            exitCode: 0,
            status: "ok",
            stdout: "{not-valid-json",
          });
        }
        if (simulatePrunedOk) {
          return makeOneShot({
            exitCode: 0,
            status: "ok",
            stdout: JSON.stringify({
              schema_version: 1,
              healthy: true,
              findings: ["orphan-deadbeef: orphaned library state pruned"],
              input_errors: [],
            }),
          });
        }
        // Global doctor without --aliases/--lexicon reports false index-stale for library-aaaa1111
        const findings = ["library-aaaa1111: index-stale: rebuild with skill-crib index"];
        if (includeRealStateIssue) {
          findings.push("orphan-deadbeef: orphaned library state");
        }
        return makeOneShot({
          exitCode: 5,
          status: "local_state_error",
          stdout: JSON.stringify({
            schema_version: 1,
            healthy: false,
            findings,
            input_errors: [],
          }),
        });
      },
    });
    await instance(bb);

    try {
      await harness.behavior.setSettings({ stateHome: stateDir });
      await harness.behavior.callRpc("library_upsert", {
        id: "design",
        path: libPath,
        defaultAliases: join(stateDir, "aliases.json"),
        defaultLexicons: ["ru"],
      });

      // Only the false index-stale was present -> smart Global doctor reports healthy=true!
      const clean = (await harness.behavior.callRpc("ops_doctor_smart", {
        libraryId: null,
      })) as {
        healthy: boolean;
        exitCode: number;
        suppressedFalseStaleCount: number;
        stateRootFindings: string[];
      };
      expect(clean.healthy).toBe(true);
      expect(clean.exitCode).toBe(0);
      expect(clean.suppressedFalseStaleCount).toBe(1);
      expect(clean.stateRootFindings).toEqual([]);

      // When a real state-root finding is also present -> preserved and healthy=false!
      includeRealStateIssue = true;
      const dirty = (await harness.behavior.callRpc("ops_doctor_smart", {
        libraryId: null,
      })) as {
        healthy: boolean;
        exitCode: number;
        suppressedFalseStaleCount: number;
        stateRootFindings: string[];
      };
      expect(dirty.healthy).toBe(false);
      expect(dirty.exitCode).toBe(5);
      expect(dirty.suppressedFalseStaleCount).toBe(1);
      expect(dirty.stateRootFindings).toEqual(["orphan-deadbeef: orphaned library state"]);

      // Successful `doctor --prune --json` emits informational "* pruned" entries in `findings` with healthy=true, exit 0
      includeRealStateIssue = false;
      simulatePrunedOk = true;
      const pruned = (await harness.behavior.callRpc("ops_doctor_smart", {
        libraryId: null,
        prune: true,
      })) as {
        healthy: boolean;
        exitCode: number;
        stateRootFindings: string[];
      };
      expect(pruned.healthy).toBe(true);
      expect(pruned.exitCode).toBe(0);
      expect(pruned.stateRootFindings).toEqual(["orphan-deadbeef: orphaned library state pruned"]);

      // Non-JSON stdout on exit 0 must NOT report healthy=true
      simulatePrunedOk = false;
      simulateTruncatedZero = true;
      const badJson = (await harness.behavior.callRpc("ops_doctor_smart", {
        libraryId: null,
      })) as {
        healthy: boolean;
        exitCode: number;
        parseError: string | null;
      };
      expect(badJson.healthy).toBe(false);
      expect(badJson.exitCode).toBe(5);
      expect(badJson.parseError).toMatch(/non-JSON/i);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("runs scheduled drift-check, skips libraries without sourcesPath, deduplicates push notifications, and exposes CLI drift", async () => {
    const pushCalls: Array<{ title: string; body: string }> = [];
    let checkPhase: "up-to-date" | "drift-v1" | "drift-v2" = "drift-v1";
    let checkCallCount = 0;

    const { bb, harness } = createFakePluginHost({
      pluginId: "skill-crib",
      agentSkillIds: ["skill-crib"],
      sdk: {
        system: { config: async () => ({ primaryHostId: "host_server" }) },
        plugins: {
          callRpc: async (args) => {
            if (args.pluginId === "push-notifications" && args.method === "notifications.send") {
              pushCalls.push(args.input as { title: string; body: string });
              return { ok: true, channels: ["web"] };
            }
            throw new Error(`Unexpected plugin RPC ${args.pluginId}.${args.method}`);
          },
        },
      },
    });

    const instance = createSkillCribPlugin({
      buildInvocation: fakeInvocationBuilder,
      runCommand: async (inv) => {
        if (!inv.args.includes("check")) {
          return makeOneShot({ stdout: "ok\n" });
        }
        checkCallCount += 1;
        if (checkPhase === "up-to-date") {
          return makeOneShot({
            exitCode: 0,
            status: "ok",
            stdout: JSON.stringify({
              schema_version: 1,
              exit_code: 0,
              sources: [
                {
                  id: "src-a",
                  status: "up-to-date",
                  exit_code: 0,
                  locked_revision: "aaaa1111",
                  remote_revision: "aaaa1111",
                },
              ],
              errors: [],
            }),
          });
        }
        const remoteRev = checkPhase === "drift-v1" ? "bbbb2222" : "cccc3333";
        return makeOneShot({
          exitCode: 3,
          status: "drift",
          stdout: JSON.stringify({
            schema_version: 1,
            exit_code: 3,
            sources: [
              {
                id: "src-a",
                status: "drift",
                exit_code: 3,
                locked_revision: "aaaa1111",
                remote_revision: remoteRev,
              },
            ],
            errors: [],
          }),
        });
      },
    });
    await instance(bb);

    try {
      await harness.behavior.callRpc("library_upsert", {
        id: "with-sources",
        path: "/srv/with-sources",
        sourcesPath: "/srv/with-sources/sources.json",
      });
      await harness.behavior.callRpc("library_upsert", {
        id: "no-sources",
        path: "/srv/no-sources",
      });

      // Default driftCheckEnabled is false -> schedule run is a no-op
      await harness.behavior.runSchedule("drift-check");
      expect(checkCallCount).toBe(0);
      expect(pushCalls).toHaveLength(0);

      // Enable drift monitor -> first run checks with-sources, skips no-sources, sends 1 push
      await harness.behavior.setSettings({
        driftCheckEnabled: true,
        driftCheckIntervalHours: 1,
        driftCheckNotify: true,
      });
      const invBefore = harness.inspection.experimental_rpcInvalidations.length;
      await harness.behavior.runSchedule("drift-check");
      expect(checkCallCount).toBe(1);
      expect(pushCalls).toHaveLength(1);
      expect(pushCalls[0]!.title).toContain("with-sources");
      expect(
        harness.inspection.experimental_rpcInvalidations
          .slice(invBefore)
          .some((tags) => tags?.includes(RPC_TAG_DRIFT)),
      ).toBe(true);

      // Immediate second schedule run respects intervalHours -> 0 additional checks
      await harness.behavior.runSchedule("drift-check");
      expect(checkCallCount).toBe(1);

      // CLI `bb skill-crib drift --json` returns stored snapshot
      const cliCached = await harness.behavior.runCli(["drift", "--json"]);
      expect(cliCached.exitCode).toBe(0);
      const cachedJson = JSON.parse(cliCached.stdout);
      expect(cachedJson.schedule.enabled).toBe(true);
      expect(cachedJson.snapshots).toHaveLength(1);
      expect(cachedJson.snapshots[0].status).toBe("drift");

      // Manual check with same drift fingerprint does NOT duplicate push notification
      const cliCheckSame = await harness.behavior.runCli(["drift", "--check", "--json"]);
      expect(cliCheckSame.exitCode).toBe(3);
      expect(pushCalls).toHaveLength(1);

      // New drift revision + forced scheduled sweep (simulate expired checkedAt via KV) -> sends 2nd push
      checkPhase = "drift-v2";
      const oldSnap = await bb.storage.kv.get<Record<string, unknown>>(
        "drift:library:with-sources",
      );
      await bb.storage.kv.set("drift:library:with-sources", {
        ...oldSnap,
        checkedAt: Date.now() - 2 * 3_600_000,
      });
      // Re-run via manual notify-enabled check by expiring in-memory snapshot: restart fresh plugin instance!
      await harness.lifecycle.dispose();

      const { bb: bb2, harness: harness2 } = createFakePluginHost({
        pluginId: "skill-crib",
        agentSkillIds: ["skill-crib"],
        sdk: {
          system: { config: async () => ({ primaryHostId: "host_server" }) },
          plugins: {
            callRpc: async (args) => {
              if (args.pluginId === "push-notifications" && args.method === "notifications.send") {
                pushCalls.push(args.input as { title: string; body: string });
                return { ok: true, channels: ["web"] };
              }
              throw new Error(`Unexpected plugin RPC ${args.pluginId}.${args.method}`);
            },
          },
        },
      });
      await bb2.storage.kv.set("library:with-sources", {
        id: "with-sources",
        path: "/srv/with-sources",
        sourcesPath: "/srv/with-sources/sources.json",
      });
      await bb2.storage.kv.set("drift:library:with-sources", {
        ...oldSnap,
        checkedAt: Date.now() - 2 * 3_600_000,
      });
      const instance2 = createSkillCribPlugin({
        buildInvocation: fakeInvocationBuilder,
        runCommand: async () =>
          makeOneShot({
            exitCode: 3,
            status: "drift",
            stdout: JSON.stringify({
              schema_version: 1,
              exit_code: 3,
              sources: [
                {
                  id: "src-a",
                  status: "drift",
                  exit_code: 3,
                  locked_revision: "aaaa1111",
                  remote_revision: "cccc3333",
                },
              ],
              errors: [],
            }),
          }),
      });
      await instance2(bb2);
      await harness2.behavior.setSettings({
        driftCheckEnabled: true,
        driftCheckIntervalHours: 1,
        driftCheckNotify: true,
      });
      await harness2.behavior.runSchedule("drift-check");
      expect(pushCalls).toHaveLength(2);

      // Updating sourcesPath clears the stale drift snapshot
      await harness2.behavior.callRpc("library_upsert", {
        id: "with-sources",
        sourcesPath: "/srv/with-sources/sources-v2.json",
      });
      const afterSourceChange = await harness2.behavior.runCli(["drift", "--json"]);
      expect(JSON.parse(afterSourceChange.stdout).snapshots).toEqual([]);

      await harness2.lifecycle.dispose();
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("does not lock notifiedFingerprint when push-notifications delivers to zero channels and reports checkAll spawn failures", async () => {
    let pushChannels: string[] = [];
    let pushAttempts = 0;
    let shouldThrowSpawn = false;

    const { bb, harness } = createFakePluginHost({
      pluginId: "skill-crib",
      agentSkillIds: ["skill-crib"],
      sdk: {
        system: { config: async () => ({ primaryHostId: "host_server" }) },
        plugins: {
          callRpc: async (args) => {
            if (args.pluginId === "push-notifications" && args.method === "notifications.send") {
              pushAttempts += 1;
              return { ok: true, channels: pushChannels };
            }
            throw new Error(`Unexpected plugin RPC ${args.pluginId}.${args.method}`);
          },
        },
      },
    });

    const instance = createSkillCribPlugin({
      buildInvocation: fakeInvocationBuilder,
      runCommand: async () => {
        if (shouldThrowSpawn) {
          throw new Error("spawn uvx ENOENT");
        }
        return makeOneShot({
          exitCode: 3,
          status: "drift",
          stdout: JSON.stringify({
            schema_version: 1,
            exit_code: 3,
            sources: [
              {
                id: "src-a",
                status: "drift",
                exit_code: 3,
                locked_revision: "aaaa1111",
                remote_revision: "bbbb2222",
              },
            ],
            errors: [],
          }),
        });
      },
    });
    await instance(bb);

    try {
      await harness.behavior.callRpc("library_upsert", {
        id: "docs",
        path: "/srv/docs",
        sourcesPath: "/srv/docs/sources.json",
      });
      await harness.behavior.setSettings({
        driftCheckEnabled: true,
        driftCheckIntervalHours: 1,
        driftCheckNotify: true,
      });

      // channels: [] -> attempted delivery, but notifiedFingerprint stays null
      await harness.behavior.runSchedule("drift-check");
      expect(pushAttempts).toBe(1);
      const snapAfterZero = await bb.storage.kv.get<{ notifiedFingerprint: string | null }>(
        "drift:library:docs",
      );
      expect(snapAfterZero?.notifiedFingerprint).toBeNull();

      // Spawn error surfaces explicitly in `drift_check_now.failed` and CLI non-zero exit code
      shouldThrowSpawn = true;
      const rpcCheckAll = (await harness.behavior.callRpc("drift_check_now", {
        libraryId: null,
      })) as { checked: unknown[]; failed: Array<{ libraryId: string; error: string }> };
      expect(rpcCheckAll.checked).toEqual([]);
      expect(rpcCheckAll.failed).toEqual([
        { libraryId: "docs", error: expect.stringMatching(/ENOENT/) },
      ]);

      const cliCheckAll = await harness.behavior.runCli(["drift", "--check", "--json"]);
      expect(cliCheckAll.exitCode).toBe(4);
      expect(JSON.parse(cliCheckAll.stdout).failed).toHaveLength(1);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("marks smart Global doctor unhealthy + timedOut when total deadline budget is exhausted across libraries", async () => {
    const { bb } = createFakePluginHost({
      pluginId: "skill-crib",
      agentSkillIds: ["skill-crib"],
    });
    const store = new ConfigStore(bb.storage.kv, { warn: () => {} });
    await store.hydrate();
    await store.upsertLibrary({ id: "lib-a", path: "/srv/lib-a" });
    await store.upsertLibrary({ id: "lib-b", path: "/srv/lib-b" });

    let profiledCalls = 0;
    const report = await runSmartDoctor(
      {
        store,
        getSettings: () => ({ ...DEFAULT_RUNTIME_SETTINGS, stateHome: "/nonexistent-sc-state" }),
        runCommand: async (inv) => {
          const isProfiled = inv.args.some((a) => a.startsWith("--library="));
          if (!isProfiled) {
            await new Promise((r) => setTimeout(r, 40));
            return makeOneShot({
              exitCode: 0,
              stdout: JSON.stringify({
                schema_version: 1,
                healthy: true,
                findings: [],
                input_errors: [],
              }),
            });
          }
          profiledCalls += 1;
          await new Promise((r) => setTimeout(r, 40));
          return makeOneShot({
            exitCode: 0,
            stdout: JSON.stringify({
              schema_version: 1,
              healthy: true,
              findings: [],
              input_errors: [],
            }),
          });
        },
      },
      { timeoutMs: 25 },
    );

    expect(profiledCalls).toBe(0);
    expect(report.timedOut).toBe(true);
    expect(report.healthy).toBe(false);
    expect(report.exitCode).toBe(5);
  });
});
