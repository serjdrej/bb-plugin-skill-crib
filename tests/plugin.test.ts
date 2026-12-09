import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createFakePluginHost,
  experimental_scanPublicSdkOnly,
  experimental_trackChildProcesses,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSkillCribPlugin } from "../server.js";
import { SKILL_CRIB_BASE_INSTRUCTIONS } from "../src/instructions.js";
import { buildServeArgs, type OneShotResult } from "../src/runner.js";
import type { InvocationBuilder } from "../src/pool.js";

const PACKAGE_ROOT = resolve(import.meta.dirname, "..");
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
  primaryHostId?: string | null;
  getPrimaryHostId?: () => string | null;
  threadHostById?: Record<string, string>;
  threadProjectById?: Record<string, string>;
  runCommand?: (inv: { command: string; args: string[] }) => Promise<OneShotResult>;
}) {
  const resolvePrimary =
    options?.getPrimaryHostId ??
    (() => (options && "primaryHostId" in options ? (options.primaryHostId ?? null) : "host_server"));
  const threadHostById = options?.threadHostById ?? {};
  const threadProjectById = options?.threadProjectById ?? {};

  const { bb, harness } = createFakePluginHost({
    pluginId: "skill-crib",
    agentSkillIds: ["skill-crib"],
    sdk: {
      system: {
        config: async () => ({ primaryHostId: resolvePrimary() }),
      },
      threads: {
        get: async ({ threadId }: { threadId: string }) => ({
          id: threadId,
          projectId: threadProjectById[threadId] ?? null,
          environmentId: threadHostById[threadId] ? `env_${threadId}` : null,
        }),
      },
      environments: {
        get: async ({ environmentId }: { environmentId: string }) => {
          const threadId = environmentId.replace(/^env_/, "");
          return {
            id: environmentId,
            hostId: threadHostById[threadId] ?? null,
          };
        },
      },
    },
  });

  const plugin = createSkillCribPlugin({
    buildInvocation: fakeInvocationBuilder,
    ...(options?.runCommand
      ? {
          runCommand: async (inv) => options.runCommand!(inv),
        }
      : {}),
  });

  return { bb, harness, plugin };
}

describe("bb-plugin-skill-crib end-to-end via createFakePluginHost", () => {
  it("uses public SDK imports only (no private @bb/* dependencies)", () => {
    const scan = experimental_scanPublicSdkOnly(PACKAGE_ROOT, {
      allow: [
        /^vitest$/,
        /^react(\/.*)?$/,
        /^react-dom(\/.*)?$/,
        /^@testing-library\/react$/,
        /^@radix-ui\/react-dialog$/,
        /^@radix-ui\/react-select$/,
        /^sonner$/,
        /\.css$/,
      ],
    });
    expect(scan.violations).toEqual([]);
    expect(scan.privateDependencies).toEqual([]);
  });

  it("gives unbound projects strictly zero tools, zero skills, and null instructions", async () => {
    const { bb, harness, plugin } = createHarness();
    await plugin(bb);

    const ctx = makePluginAgentConfigurationContext({
      project: { id: "proj_unbound", kind: "standard", name: "Unbound", gitRemoteUrl: null },
      thread: { id: "thr_unbound", title: null, parentThreadId: null, sourceThreadId: null },
      host: { id: "host_server", name: "ServerHost" },
    });

    const config = await harness.behavior.resolveAgentConfiguration(ctx);
    expect(config.tools).toEqual([]);
    expect(config.skills).toEqual([]);

    const instructions = harness.registrations.instructionProvider!({
      threadId: "thr_unbound",
      projectId: "proj_unbound",
    });
    expect(instructions).toBeNull();

    // Direct tool call on an unbound thread returns structured library_unavailable error.
    const toolRes = await harness.behavior.callAgentTool(
      "search_skills",
      { query: "anything" },
      { threadId: "thr_unbound", projectId: "proj_unbound" },
    );
    expect(typeof toolRes).toBe("object");
    const structured = toolRes as { isError?: boolean; content: Array<{ type: string; text: string }> };
    expect(structured.isError).toBe(true);
    expect(JSON.parse(structured.content[0]!.text).code).toBe("library_unavailable");

    await harness.lifecycle.dispose();
  });

  it("binds single and multiple libraries, narrows schemas, routes calls, and respects cross-machine expose_skill_root", async () => {
    const tracker = experimental_trackChildProcesses();
    const { bb, harness, plugin } = createHarness({
      primaryHostId: "host_server",
      threadHostById: {
        thr_remote_uncached: "host_remote",
      },
    });
    await plugin(bb);

    try {
      // Register two libraries via CLI
      const addA = await harness.behavior.runCli([
        "library",
        "add",
        "legal",
        "--path",
        "/srv/legal",
        "--scope",
        "ru/contracts",
        "--json",
      ]);
      expect(addA.exitCode).toBe(0);

      const addB = await harness.behavior.runCli([
        "library",
        "add",
        "design",
        "--path",
        "/srv/design",
        "--description",
        "UI design patterns",
        "--json",
      ]);
      expect(addB.exitCode).toBe(0);

      // Bind single library with --expose-skill-root to proj_1
      const bindSingle = await harness.behavior.runCli([
        "bind",
        "--project",
        "proj_1",
        "--library",
        "legal",
        "--instructions-note",
        "Check legal skills before drafting.",
        "--expose-skill-root",
        "--json",
      ]);
      expect(bindSingle.exitCode).toBe(0);

      // 1) Local host configure -> 3 narrowed tools WITHOUT `library` + `skills: ["skill-crib"]`
      const localCtx = makePluginAgentConfigurationContext({
        project: { id: "proj_1", kind: "standard", name: "Contracts", gitRemoteUrl: null },
        thread: { id: "thr_local", title: null, parentThreadId: null, sourceThreadId: null },
        host: { id: "host_server", name: "ServerHost" },
      });
      const singleConfig = await harness.behavior.resolveAgentConfiguration(localCtx);
      expect(singleConfig.skills).toEqual(["skill-crib"]);
      expect(singleConfig.tools).toHaveLength(3);
      for (const entry of singleConfig.tools) {
        const schema = entry.inputSchema as Record<string, unknown>;
        expect(schema.type).toBe("object");
        expect(schema.additionalProperties).toBe(false);
        expect((schema.properties as Record<string, unknown>).library).toBeUndefined();
      }

      // Dynamic instructions match skill-crib exact formula
      const singleInstr = harness.registrations.instructionProvider!({
        threadId: "thr_local",
        projectId: "proj_1",
      });
      expect(singleInstr).toBe(
        `${SKILL_CRIB_BASE_INSTRUCTIONS} Active scopes: ru/contracts. Check legal skills before drafting.`,
      );

      // Same-host call gets skill_root exposed!
      const macRead = (await harness.behavior.callAgentTool(
        "read_skill",
        { skill_id: "ru/contracts/nda" },
        { threadId: "thr_local", projectId: "proj_1" },
      )) as { isError?: boolean; content: Array<{ type: string; text: string }> };
      expect(macRead.isError).toBe(false);
      expect(JSON.parse(macRead.content[0]!.text).skill_root).toBe("/srv/legal/ru/contracts/nda");

      // Remote-host thread gets NO skill_root (fail-closed, separate worker without --expose-skill-root)
      const remoteCtx = makePluginAgentConfigurationContext({
        project: { id: "proj_1", kind: "standard", name: "Contracts", gitRemoteUrl: null },
        thread: { id: "thr_remote", title: null, parentThreadId: null, sourceThreadId: null },
        host: { id: "host_remote", name: "RemoteHost" },
      });
      await harness.behavior.resolveAgentConfiguration(remoteCtx);
      const winRead = (await harness.behavior.callAgentTool(
        "read_skill",
        { skill_id: "ru/contracts/nda" },
        { threadId: "thr_remote", projectId: "proj_1" },
      )) as { isError?: boolean; content: Array<{ type: string; text: string }> };
      expect(winRead.isError).toBe(false);
      expect(JSON.parse(winRead.content[0]!.text).skill_root).toBeUndefined();

      // Uncached remote thread resolves host via SDK fallback and still stays fail-closed
      const uncachedRead = (await harness.behavior.callAgentTool(
        "read_skill",
        { skill_id: "ru/contracts/nda" },
        { threadId: "thr_remote_uncached", projectId: "proj_1" },
      )) as { isError?: boolean; content: Array<{ type: string; text: string }> };
      expect(JSON.parse(uncachedRead.content[0]!.text).skill_root).toBeUndefined();

      // 2) Append second library -> multi-library mode requires `library` enum
      const bindAppend = await harness.behavior.runCli([
        "bind",
        "--project",
        "proj_1",
        "--library",
        "design",
        "--scope",
        "tokens",
        "--append",
        "--json",
      ]);
      expect(bindAppend.exitCode).toBe(0);

      const multiConfig = await harness.behavior.resolveAgentConfiguration(localCtx);
      expect(multiConfig.tools).toHaveLength(3);
      for (const entry of multiConfig.tools) {
        const schema = entry.inputSchema as Record<string, unknown>;
        expect(schema.required).toContain("library");
        expect(
          (schema.properties as Record<string, Record<string, unknown>>).library,
        ).toMatchObject({ type: "string", enum: ["legal", "design"] });
      }

      // Calling without `library` returns invalid_parameters error
      const missingLibCall = (await harness.behavior.callAgentTool(
        "search_skills",
        { query: "buttons" },
        { threadId: "thr_local", projectId: "proj_1" },
      )) as { isError?: boolean; content: Array<{ type: string; text: string }> };
      expect(missingLibCall.isError).toBe(true);
      expect(JSON.parse(missingLibCall.content[0]!.text).code).toBe("invalid_parameters");

      // Calling with `library: "design"` strips `library` before calling skill-crib!
      const designCall = (await harness.behavior.callAgentTool(
        "search_skills",
        { library: "design", query: "buttons" },
        { threadId: "thr_local", projectId: "proj_1" },
      )) as { isError?: boolean; content: Array<{ type: string; text: string }> };
      expect(designCall.isError).toBe(false);
      const designPayload = JSON.parse(designCall.content[0]!.text);
      expect(designPayload._debug.libraryPath).toBe("/srv/design");
      expect(designPayload._debug.scopes).toEqual(["tokens"]);
      expect(designPayload._debug.receivedKeys).toEqual(["query"]); // `library` stripped!

      // 3) Thread opt-out (`--disable`) + thread.deleted cleanup
      const disableRes = await harness.behavior.runCli([
        "bind",
        "--thread",
        "thr_local",
        "--disable",
      ]);
      expect(disableRes.exitCode).toBe(0);
      const disabledConfig = await harness.behavior.resolveAgentConfiguration(localCtx);
      expect(disabledConfig.tools).toEqual([]);
      expect(disabledConfig.skills).toEqual([]);

      await harness.behavior.emitThreadEvent("thread.deleted", {
        thread: makeThreadResponse({ id: "thr_local", projectId: "proj_1" }),
      });
      await vi.waitFor(async () => {
        const afterDeleteConfig = await harness.behavior.resolveAgentConfiguration(localCtx);
        expect(afterDeleteConfig.tools).toHaveLength(3); // Back to project binding!
      });

      // 4) Status --ping and restart CLI
      const statusRes = await harness.behavior.runCli(["status", "--ping", "--json"]);
      expect(statusRes.exitCode).toBe(0);
      const statusJson = JSON.parse(statusRes.stdout);
      expect(statusJson.counts.libraries).toBe(2);
      expect(statusJson.workers.length).toBeGreaterThanOrEqual(1);
      expect(statusJson.workers.every((w: { ping?: { ok: boolean } }) => w.ping?.ok)).toBe(true);

      const restartRes = await harness.behavior.runCli(["restart", "--json"]);
      expect(restartRes.exitCode).toBe(0);
      expect(JSON.parse(restartRes.stdout).closedWorkers).toBeGreaterThanOrEqual(1);

      await harness.lifecycle.dispose();
      await tracker.waitForExit();
      expect(tracker.running()).toHaveLength(0);
    } finally {
      await harness.lifecycle.dispose();
      tracker.dispose();
    }
  });

  it("delegates index, doctor, check (preserving exit 3 drift) and hints ctx.projectId on missing target", async () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const { bb, harness, plugin } = createHarness({
      runCommand: async (inv) => {
        calls.push(inv);
        if (inv.args.includes("check")) {
          return {
            exitCode: 3,
            status: "drift",
            stdout: "source-a: drift\n",
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
            timedOut: false,
          };
        }
        return {
          exitCode: 0,
          status: "ok",
          stdout: "skill-crib: ok\n",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
        };
      },
    });
    await plugin(bb);

    await harness.behavior.runCli([
      "library",
      "add",
      "docs",
      "--path",
      "/srv/docs",
      "--sources",
      "/srv/docs-sources.json",
    ]);

    // Missing --project/--thread produces helpful hint with ctx.projectId
    const missingTarget = await harness.behavior.runCli(["bind", "--library", "docs"], {
      projectId: "proj_ctx_99",
    });
    expect(missingTarget.exitCode).toBe(1);
    expect(missingTarget.stderr).toContain("--project proj_ctx_99");

    // index
    const idx = await harness.behavior.runCli(["index", "docs", "--allow-unavailable", "--json"]);
    expect(idx.exitCode).toBe(0);
    expect(calls[0]!.args).toContain("index");
    expect(calls[0]!.args).toContain("--allow-unavailable");

    // doctor
    const doc = await harness.behavior.runCli(["doctor", "docs", "--json"]);
    expect(doc.exitCode).toBe(0);
    expect(calls[1]!.args).toContain("doctor");

    // check preserves exit code 3 (drift)
    const chk = await harness.behavior.runCli(["check", "docs", "--json"]);
    expect(chk.exitCode).toBe(3);
    expect(JSON.parse(chk.stdout).status).toBe("drift");
    expect(calls[2]!.args).toEqual(
      expect.arrayContaining([
        "check",
        "--library=/srv/docs",
        "--sources=/srv/docs-sources.json",
      ]),
    );

    // Relative --aliases / --sources in index/check are rejected
    const badIndex = await harness.behavior.runCli(["index", "docs", "--aliases", "rel/a.json"]);
    expect(badIndex.exitCode).toBe(1);
    const badCheck = await harness.behavior.runCli(["check", "docs", "--sources", "rel/s.json"]);
    expect(badCheck.exitCode).toBe(1);

    // resolve works with ctx.projectId
    await harness.behavior.runCli(["bind", "--project", "proj_ctx_99", "--library", "docs"]);
    const resolved = await harness.behavior.runCli(["resolve", "--json"], {
      projectId: "proj_ctx_99",
    });
    expect(resolved.exitCode).toBe(0);
    const parsedResolved = JSON.parse(resolved.stdout);
    expect(parsedResolved.bound).toBe(true);
    expect(parsedResolved.tools).toEqual(["search_skills", "read_skill", "read_skill_resource"]);

    await harness.lifecycle.dispose();
  });

  it("resets workers automatically when runner settings change via settings.onChange", async () => {
    const tracker = experimental_trackChildProcesses();
    const { bb, harness, plugin } = createHarness();
    await plugin(bb);

    try {
      await harness.behavior.runCli(["library", "add", "demo", "--path", "/srv/demo"]);
      await harness.behavior.runCli(["bind", "--project", "proj_1", "--library", "demo"]);

      const r1 = (await harness.behavior.callAgentTool(
        "search_skills",
        { query: "before-change" },
        { threadId: "thr_1", projectId: "proj_1" },
      )) as { content: Array<{ type: string; text: string }> };
      const pid1 = JSON.parse(r1.content[0]!.text)._debug.pid;

      // Change stateHome setting -> triggers settings.onChange -> pool resets workers!
      await harness.behavior.setSettings({ stateHome: "/tmp/alt-skill-crib-home" });
      await vi.waitFor(async () => {
        const st = await harness.behavior.runCli(["status", "--json"]);
        expect(JSON.parse(st.stdout).workers).toHaveLength(0);
      });

      const r2 = (await harness.behavior.callAgentTool(
        "search_skills",
        { query: "after-change" },
        { threadId: "thr_1", projectId: "proj_1" },
      )) as { content: Array<{ type: string; text: string }> };
      const pid2 = JSON.parse(r2.content[0]!.text)._debug.pid;
      expect(pid2).not.toBe(pid1);

      await harness.lifecycle.dispose();
      await tracker.waitForExit();
      expect(tracker.running()).toHaveLength(0);
    } finally {
      await harness.lifecycle.dispose();
      tracker.dispose();
    }
  });

  it("preserves unspecified library fields on update, isolates resolve context, and refreshes primaryHostId/threadHostCache", async () => {
    const tracker = experimental_trackChildProcesses();
    let currentPrimary: string | null = null;
    const threadHostById: Record<string, string> = {
      thr_a: "host_server",
      thr_b: "host_remote",
    };
    const threadProjectById: Record<string, string> = {
      thr_a: "proj_a",
      thr_b: "proj_b",
    };

    const { bb, harness, plugin } = createHarness({
      getPrimaryHostId: () => currentPrimary,
      threadHostById,
      threadProjectById,
    });
    await plugin(bb);

    try {
      // 1) library add merges with existing fields instead of wiping defaultScopes/notes
      await harness.behavior.runCli([
        "library",
        "add",
        "docs",
        "--path",
        "/srv/docs",
        "--scope",
        "core",
        "--instructions-note",
        "Keep core rules.",
      ]);
      const updated = await harness.behavior.runCli([
        "library",
        "add",
        "docs",
        "--sources",
        "/srv/docs-sources.json",
        "--json",
      ]);
      expect(updated.exitCode).toBe(0);
      const updatedLib = JSON.parse(updated.stdout).library;
      expect(updatedLib.defaultScopes).toEqual(["core"]);
      expect(updatedLib.defaultInstructionsNote).toBe("Keep core rules.");
      expect(updatedLib.sourcesPath).toBe("/srv/docs-sources.json");

      // Empty string flags fail validation instead of being silently ignored
      const emptyAlias = await harness.behavior.runCli([
        "library",
        "add",
        "docs",
        "--aliases",
        "",
      ]);
      expect(emptyAlias.exitCode).toBe(1);

      // Explicit --clear-scopes clears defaultScopes
      const cleared = await harness.behavior.runCli([
        "library",
        "add",
        "docs",
        "--clear-scopes",
        "--json",
      ]);
      expect(cleared.exitCode).toBe(0);
      expect(JSON.parse(cleared.stdout).library.defaultScopes).toBeUndefined();

      // 2) resolve --project proj_b inside thr_a (disabled) does NOT mix ctx.threadId
      await harness.behavior.runCli(["bind", "--project", "proj_a", "--library", "docs"]);
      await harness.behavior.runCli(["bind", "--thread", "thr_a", "--disable"]);
      await harness.behavior.runCli([
        "bind",
        "--project",
        "proj_b",
        "--library",
        "docs",
        "--expose-skill-root",
      ]);

      const resolveProjB = await harness.behavior.runCli(
        ["resolve", "--project", "proj_b", "--json"],
        { projectId: "proj_a", threadId: "thr_a" },
      );
      expect(resolveProjB.exitCode).toBe(0);
      const parsedB = JSON.parse(resolveProjB.stdout);
      expect(parsedB.bound).toBe(true);
      expect(parsedB.source).toBe("project");
      expect(parsedB.threadId).toBeNull();

      // resolve --thread thr_b inside proj_a resolves thr_b's real projectId (proj_b)
      const resolveThrB = await harness.behavior.runCli(
        ["resolve", "--thread", "thr_b", "--json"],
        { projectId: "proj_a", threadId: "thr_a" },
      );
      expect(resolveThrB.exitCode).toBe(0);
      const parsedThrB = JSON.parse(resolveThrB.stdout);
      expect(parsedThrB.projectId).toBe("proj_b");
      expect(parsedThrB.bound).toBe(true);

      // bindings --project and --thread together rejected by constraint
      const badBindings = await harness.behavior.runCli([
        "bindings",
        "--project",
        "proj_a",
        "--thread",
        "thr_a",
      ]);
      expect(badBindings.exitCode).toBe(1);

      // 3) primaryHostId=null is NOT permanently cached; once available, expose_skill_root activates,
      // and moving thread to remote host + archiving invalidates threadHostCache!
      const localCtx = makePluginAgentConfigurationContext({
        project: { id: "proj_b", kind: "standard", name: "B", gitRemoteUrl: null },
        thread: { id: "thr_a", title: null, parentThreadId: null, sourceThreadId: null },
        host: { id: "host_server", name: "Server" },
      });
      await harness.behavior.runCli(["unbind", "--thread", "thr_a"]);
      await harness.behavior.resolveAgentConfiguration(localCtx);

      // While primaryHostId is null -> fail closed (no skill_root)
      const readWhileNull = (await harness.behavior.callAgentTool(
        "read_skill",
        { skill_id: "core/guide" },
        { threadId: "thr_a", projectId: "proj_b" },
      )) as { content: Array<{ type: string; text: string }> };
      expect(JSON.parse(readWhileNull.content[0]!.text).skill_root).toBeUndefined();

      // Now primaryHostId initializes -> same-host call exposes skill_root
      currentPrimary = "host_server";
      const readAfterInit = (await harness.behavior.callAgentTool(
        "read_skill",
        { skill_id: "core/guide" },
        { threadId: "thr_a", projectId: "proj_b" },
      )) as { content: Array<{ type: string; text: string }> };
      expect(JSON.parse(readAfterInit.content[0]!.text).skill_root).toBe("/srv/docs/core/guide");

      // Thread archived & environment moved to host_remote -> cache invalidated -> fail closed!
      threadHostById.thr_a = "host_remote";
      await harness.behavior.emitThreadEvent("thread.archived", {
        thread: makeThreadResponse({ id: "thr_a", projectId: "proj_b" }),
      });
      const readAfterMove = (await harness.behavior.callAgentTool(
        "read_skill",
        { skill_id: "core/guide" },
        { threadId: "thr_a", projectId: "proj_b" },
      )) as { content: Array<{ type: string; text: string }> };
      expect(JSON.parse(readAfterMove.content[0]!.text).skill_root).toBeUndefined();

      // 4) library discover --import + unbind --library + library remove --force
      const dir = mkdtempSync(join(tmpdir(), "sc-import-"));
      tempDirs.push(dir);
      const discoveredLib = join(dir, "imported-lib");
      mkdirSync(discoveredLib, { recursive: true });
      writeFileSync(
        join(dir, "config.json"),
        JSON.stringify({
          schema_version: 1,
          libraries: {
            "imported-lib-1234567890abcdef": {
              canonical_identity: discoveredLib.toLowerCase(),
              resolved_path: discoveredLib,
            },
          },
        }),
        "utf8",
      );
      await harness.behavior.setSettings({ stateHome: dir });
      const imp = await harness.behavior.runCli(["library", "discover", "--import", "--json"]);
      expect(imp.exitCode).toBe(0);
      expect(JSON.parse(imp.stdout).imported.map((l: { id: string }) => l.id)).toEqual([
        "imported-lib",
      ]);

      await harness.behavior.runCli([
        "bind",
        "--project",
        "proj_b",
        "--library",
        "imported-lib",
        "--append",
      ]);
      const detach = await harness.behavior.runCli([
        "unbind",
        "--project",
        "proj_b",
        "--library",
        "imported-lib",
        "--json",
      ]);
      expect(detach.exitCode).toBe(0);
      expect(JSON.parse(detach.stdout).remaining.entries.map((e: { library: string }) => e.library)).toEqual([
        "docs",
      ]);

      const rmForce = await harness.behavior.runCli(["library", "remove", "docs", "--force", "--json"]);
      expect(rmForce.exitCode).toBe(0);
      expect(JSON.parse(rmForce.stdout).removed).toBe(true);

      await harness.lifecycle.dispose();
      await tracker.waitForExit();
      expect(tracker.running()).toHaveLength(0);
    } finally {
      await harness.lifecycle.dispose();
      tracker.dispose();
    }
  });

  it("exposes all libraries globally via `default --all`, honors library defaultExposeSkillRoot with host gating, and resets workers on `index`", async () => {
    const tracker = experimental_trackChildProcesses();
    const { bb, harness, plugin } = createHarness({
      threadHostById: {
        thr_local: "host_server",
        thr_remote: "host_remote",
      },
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
      await harness.behavior.runCli([
        "library",
        "add",
        "legal",
        "--path",
        "/srv/legal",
        "--expose-skill-root",
      ]);
      await harness.behavior.runCli([
        "library",
        "add",
        "design",
        "--path",
        "/srv/design",
        "--aliases",
        "/srv/design/aliases.json",
      ]);

      // Before enabling global default: unbound session gets zero tools
      const unboundCtx = makePluginAgentConfigurationContext({
        thread: { id: "thr_local" },
        project: { id: "proj_any" },
        host: { id: "host_server" },
      });
      expect((await harness.behavior.resolveAgentConfiguration(unboundCtx)).tools).toEqual([]);

      // Enable global default
      const defOn = await harness.behavior.runCli(["default", "--all", "--json"]);
      expect(defOn.exitCode).toBe(0);
      expect(JSON.parse(defOn.stdout).mode).toBe("all");

      // Unbound session now gets all 3 tools with library enum ["design", "legal"]
      const globalCfg = await harness.behavior.resolveAgentConfiguration(unboundCtx);
      expect(globalCfg.tools).toHaveLength(3);
      expect(globalCfg.skills).toEqual(["skill-crib"]);
      const searchSchema = globalCfg.tools[0]!.inputSchema as {
        properties?: { library?: { enum?: string[] } };
      };
      expect(searchSchema.properties?.library?.enum).toEqual(["design", "legal"]);

      // Same-host read_skill on legal exposes skill_root via library defaultExposeSkillRoot; design does not
      const legalRead = (await harness.behavior.callAgentTool(
        "read_skill",
        { library: "legal", skill_id: "core/guide" },
        { threadId: "thr_local", projectId: "proj_any" },
      )) as { isError?: boolean; content: Array<{ type: string; text: string }> };
      expect(legalRead.isError).toBe(false);
      expect(JSON.parse(legalRead.content[0]!.text).skill_root).toBe("/srv/legal/core/guide");

      // Remote host still gates off skill_root even when library defaultExposeSkillRoot is true
      const remoteRead = (await harness.behavior.callAgentTool(
        "read_skill",
        { library: "legal", skill_id: "core/guide" },
        { threadId: "thr_remote", projectId: "proj_any" },
      )) as { isError?: boolean; content: Array<{ type: string; text: string }> };
      expect(remoteRead.isError).toBe(false);
      expect(JSON.parse(remoteRead.content[0]!.text).skill_root).toBeUndefined();

      // `bb skill-crib index legal` resets active workers for legal automatically
      const statusBefore = JSON.parse(
        (await harness.behavior.runCli(["status", "--json"])).stdout,
      );
      expect(statusBefore.defaultAccessMode).toBe("all");
      expect(statusBefore.workers.some((w: { libraryId: string }) => w.libraryId === "legal")).toBe(
        true,
      );

      const indexRes = await harness.behavior.runCli(["index", "legal", "--json"]);
      expect(indexRes.exitCode).toBe(0);
      const statusAfter = JSON.parse(
        (await harness.behavior.runCli(["status", "--json"])).stdout,
      );
      expect(statusAfter.workers.some((w: { libraryId: string }) => w.libraryId === "legal")).toBe(
        false,
      );

      // Project opt-out disable overrides global default and returns warnings: [] in JSON
      const disableProj = await harness.behavior.runCli([
        "bind",
        "--project",
        "proj_any",
        "--disable",
        "--json",
      ]);
      expect(disableProj.exitCode).toBe(0);
      expect(JSON.parse(disableProj.stdout).warnings).toEqual([]);
      expect((await harness.behavior.resolveAgentConfiguration(unboundCtx)).tools).toEqual([]);

      // CLI --no-expose-skill-root overrides library defaultExposeSkillRoot on bind and clears it on library add
      const noRootBind = await harness.behavior.runCli([
        "bind",
        "--project",
        "proj_no_root",
        "--library",
        "legal",
        "--no-expose-skill-root",
        "--json",
      ]);
      expect(noRootBind.exitCode).toBe(0);
      expect(JSON.parse(noRootBind.stdout).binding.entries[0].exposeSkillRoot).toBe(false);

      const clearLibRoot = await harness.behavior.runCli([
        "library",
        "add",
        "legal",
        "--no-expose-skill-root",
        "--json",
      ]);
      expect(clearLibRoot.exitCode).toBe(0);
      expect(JSON.parse(clearLibRoot.stdout).library.defaultExposeSkillRoot).toBeUndefined();

      // Aliases mismatch warning on CLI bind
      const bindWarn = await harness.behavior.runCli([
        "bind",
        "--project",
        "proj_warn",
        "--library",
        "design",
        "--clear-aliases",
        "--json",
      ]);
      expect(bindWarn.exitCode).toBe(0);
      expect(JSON.parse(bindWarn.stdout).warnings[0]).toMatch(/index-stale/);

      await harness.lifecycle.dispose();
      await tracker.waitForExit();
      expect(tracker.running()).toHaveLength(0);
    } finally {
      await harness.lifecycle.dispose();
      tracker.dispose();
    }
  });
});
