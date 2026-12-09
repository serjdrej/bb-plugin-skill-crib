import { resolve } from "node:path";
import {
  createFakePluginHost,
  experimental_trackChildProcesses,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { createSkillCribPlugin } from "../server.js";
import {
  MAX_MENTION_CONTENT_BYTES,
  createSkillMentionProvider,
  decodeSkillMentionItemId,
  encodeSkillMentionItemId,
  isSkillInScopes,
  truncateUtf8,
} from "../src/mentions.js";
import type { InvocationBuilder } from "../src/pool.js";
import { buildServeArgs, type OneShotResult } from "../src/runner.js";
import { extractSkillTitle } from "../src/tool-payload.js";

const FAKE_SCRIPT = resolve(import.meta.dirname, "fixtures", "fake-skill-crib.mjs");

const fakeInvocationBuilder: InvocationBuilder = (profile) => ({
  command: process.execPath,
  args: [FAKE_SCRIPT, ...buildServeArgs(profile)],
  env: { ...process.env },
});

function createHarness(options?: {
  threadProjectById?: Record<string, string>;
  failingThreadIds?: readonly string[];
  runCommand?: (inv: { command: string; args: string[] }) => Promise<OneShotResult>;
}) {
  const threadProjectById = options?.threadProjectById ?? {};
  const failing = new Set(options?.failingThreadIds ?? []);
  const defaultRunCommand = async (): Promise<OneShotResult> => ({
    exitCode: 5,
    status: "local_state_error",
    stdout: "",
    stderr: "simulated unavailable catalog for LRU-only test\n",
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut: false,
  });
  const { bb, harness } = createFakePluginHost({
    pluginId: "skill-crib",
    agentSkillIds: ["skill-crib"],
    sdk: {
      system: {
        config: async () => ({ primaryHostId: "host_server" }),
      },
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          if (failing.has(threadId)) {
            throw new Error("Simulated transient threads.get failure");
          }
          return {
            id: threadId,
            projectId: threadProjectById[threadId] ?? null,
            environmentId: null,
          };
        },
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
    runCommand: options?.runCommand
      ? async (inv) => options.runCommand!(inv)
      : defaultRunCommand,
  });

  return { bb, harness, plugin };
}

describe("mention item id encoding & helpers", () => {
  it("encodes thread, project, and global targets with zero ':' characters and round-trips", () => {
    const cases = [
      { target: { kind: "thread", threadId: "thr_1" } as const, lib: "ru-legal", skill: "ru/contracts/nda" },
      { target: { kind: "project", projectId: "proj_9" } as const, lib: "design", skill: "tokens/color:dark" },
      { target: { kind: "global" } as const, lib: "core", skill: "guide/intro" },
    ];

    for (const c of cases) {
      const encoded = encodeSkillMentionItemId(c.target, c.lib, c.skill);
      expect(encoded).not.toContain(":");
      expect(decodeSkillMentionItemId(encoded)).toEqual({
        target: c.target,
        libraryId: c.lib,
        skillId: c.skill,
      });
    }
  });

  it("rejects malformed or path-traversal item ids", () => {
    expect(decodeSkillMentionItemId("")).toBeNull();
    expect(decodeSkillMentionItemId("x/bad/lib/skill")).toBeNull();
    expect(decodeSkillMentionItemId("g/INVALID_UPPER/skill")).toBeNull();
    expect(decodeSkillMentionItemId("g/legal/../../etc/passwd")).toBeNull();
    expect(decodeSkillMentionItemId("t/thr_1/legal/%E0%A4%A")).toBeNull();
  });

  it("checks segment-prefix scopes and truncates UTF-8 without splitting code points", () => {
    expect(isSkillInScopes("ru/contracts/nda", ["ru/contracts"])).toBe(true);
    expect(isSkillInScopes("ru/contracts", ["ru/contracts"])).toBe(true);
    expect(isSkillInScopes("ru/contracts-extra/nda", ["ru/contracts"])).toBe(false);
    expect(isSkillInScopes("anything", null)).toBe(true);

    const sample = "Привет мир 🚀".repeat(5);
    const { text, truncated } = truncateUtf8(sample, 15);
    expect(truncated).toBe(true);
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(15);
    expect(Buffer.from(text, "utf8").toString("utf8")).toBe(text);
  });

  it("extracts clean titles from outlines and ignores fenced code comments", () => {
    expect(
      extractSkillTitle("2 sections, 5120 B\n# Contract Review [5120 B]\n## Clause [1024 B]", "ru/nda"),
    ).toBe("Contract Review");
    expect(
      extractSkillTitle("```bash\n# install deps\n```\n## Real Heading\nbody", "core/setup"),
    ).toBe("Real Heading");
  });
});

describe("@skill mention provider end-to-end", () => {
  it("searches bound libraries, falls back to all libraries on unbound targets, enforces --disable, and supports <lib>: prefix", async () => {
    const tracker = experimental_trackChildProcesses();
    const { bb, harness, plugin } = createHarness({
      threadProjectById: {
        thr_bound: "proj_bound",
        thr_unbound: "proj_unbound",
      },
    });
    await plugin(bb);

    try {
      const provider = harness.registrations.mentionProviders.find((p) => p.id === "skill");
      expect(provider).toBeDefined();
      expect(provider!.triggers).toEqual(["@"]);

      await harness.behavior.runCli([
        "library",
        "add",
        "legal",
        "--path",
        "/srv/legal",
        "--scope",
        "ru/contracts",
      ]);
      await harness.behavior.runCli([
        "library",
        "add",
        "design",
        "--path",
        "/srv/design",
        "--scope",
        "tokens",
      ]);
      await harness.behavior.runCli([
        "bind",
        "--project",
        "proj_bound",
        "--library",
        "legal",
        "--expose-skill-root",
      ]);

      // 1) Bound thread -> searches ONLY bound library (`legal`)
      const boundHits = await provider!.search({
        trigger: "@",
        query: "nda",
        projectId: "proj_bound",
        threadId: "thr_bound",
        experimental_signal: new AbortController().signal,
      });
      expect(boundHits).toHaveLength(1);
      expect(boundHits[0]!.id).toBe("t/thr_bound/legal/ru/contracts/demo-skill");
      expect(boundHits[0]!.subtitle).not.toContain("[legal]");

      // 2) Unbound thread -> falls back to ALL registered libraries with library prefix in subtitle
      const unboundHits = await provider!.search({
        trigger: "@",
        query: "audit",
        projectId: "proj_unbound",
        threadId: "thr_unbound",
        experimental_signal: new AbortController().signal,
      });
      expect(unboundHits).toHaveLength(2);
      const ids = unboundHits.map((h) => h.id);
      expect(ids).toContain("t/thr_unbound/legal/ru/contracts/demo-skill");
      expect(ids).toContain("t/thr_unbound/design/tokens/demo-skill");
      expect(unboundHits.every((h) => h.subtitle?.startsWith("["))).toBe(true);

      // 3) Projectless global compose -> encodes `g/<lib>/<skill>`
      const globalHits = await provider!.search({
        trigger: "@",
        query: "audit",
        projectId: null,
        threadId: null,
        experimental_signal: new AbortController().signal,
      });
      expect(globalHits.map((h) => h.id)).toContain("g/design/tokens/demo-skill");

      // 4) `<lib>:` prefix narrows search to that library; unknown `http:` does not
      const prefixedHits = await provider!.search({
        trigger: "@",
        query: "design:button",
        projectId: "proj_unbound",
        threadId: "thr_unbound",
        experimental_signal: new AbortController().signal,
      });
      expect(prefixedHits).toHaveLength(1);
      expect(prefixedHits[0]!.id).toBe("t/thr_unbound/design/tokens/demo-skill");

      const nonLibPrefixHits = await provider!.search({
        trigger: "@",
        query: "http:headers",
        projectId: "proj_unbound",
        threadId: "thr_unbound",
        experimental_signal: new AbortController().signal,
      });
      expect(nonLibPrefixHits).toHaveLength(2);

      // 5) Thread `--disable` suppresses search AND blocks resolve of previously returned itemId!
      await harness.behavior.runCli(["bind", "--thread", "thr_bound", "--disable"]);
      const disabledHits = await provider!.search({
        trigger: "@",
        query: "nda",
        projectId: "proj_bound",
        threadId: "thr_bound",
        experimental_signal: new AbortController().signal,
      });
      expect(disabledHits).toEqual([]);

      await expect(provider!.resolve(boundHits[0]!.id)).rejects.toThrow(/disabled/i);

      // 6) Aborted search returns [] cleanly
      const aborted = new AbortController();
      aborted.abort();
      const abortedHits = await provider!.search({
        trigger: "@",
        query: "slow:500",
        projectId: "proj_unbound",
        threadId: "thr_unbound",
        experimental_signal: aborted.signal,
      });
      expect(abortedHits).toEqual([]);

      await harness.lifecycle.dispose();
      await tracker.waitForExit();
      expect(tracker.running()).toHaveLength(0);
    } finally {
      await harness.lifecycle.dispose();
      tracker.dispose();
    }
  });

  it("resolves mode=auto with 24 KiB cap, XML escaping, exposeSkillRoot=false, and invalidates empty-query LRU cache", async () => {
    const tracker = experimental_trackChildProcesses();
    const { bb, harness, plugin } = createHarness({
      threadProjectById: { thr_1: "proj_1" },
    });
    await plugin(bb);

    try {
      const provider = harness.registrations.mentionProviders.find((p) => p.id === "skill")!;
      await harness.behavior.runCli(["library", "add", "docs", "--path", "/srv/docs"]);
      await harness.behavior.runCli([
        "bind",
        "--project",
        "proj_1",
        "--library",
        "docs",
        "--expose-skill-root",
      ]);

      // Normal resolve: mode=auto, resources listed, NO skill_root leaked
      const normalId = encodeSkillMentionItemId(
        { kind: "thread", threadId: "thr_1" },
        "docs",
        "core/guide",
      );
      const normal = await provider.resolve(normalId);
      expect(normal.context).toContain('<skill-crib-mention library="docs" skill_id="core/guide"');
      expect(normal.context).toContain("Mode=auto");
      expect(normal.context).toContain("Resources (1): ref.md (12 B)");
      expect(normal.context).not.toContain("/srv/docs");

      // Empty query now returns the recently resolved skill from LRU cache
      const recent = await provider.search({
        trigger: "@",
        query: "",
        projectId: "proj_1",
        threadId: "thr_1",
        experimental_signal: new AbortController().signal,
      });
      expect(recent).toHaveLength(1);
      expect(recent[0]!.id).toBe(normalId);

      // Narrowing binding scopes invalidates/filters stale recents!
      await harness.behavior.runCli([
        "bind",
        "--project",
        "proj_1",
        "--library",
        "docs",
        "--scope",
        "other/scope",
      ]);
      const recentAfterNarrow = await provider.search({
        trigger: "@",
        query: "",
        projectId: "proj_1",
        threadId: "thr_1",
        experimental_signal: new AbortController().signal,
      });
      expect(recentAfterNarrow).toEqual([]);

      // Unbind so all skills in `docs` are accessible for edge-case resolve checks
      await harness.behavior.runCli(["unbind", "--project", "proj_1"]);

      // 24 KiB hard cap applies to the entire mention envelope (including body + suffix + resources)
      const hugeId = encodeSkillMentionItemId(
        { kind: "global" },
        "docs",
        "huge/no-headings",
      );
      const huge = await provider.resolve(hugeId);
      expect(huge.context).toContain("[Truncated at 24 KiB for mention context.");
      expect(Buffer.byteLength(huge.context, "utf8")).toBeLessThanOrEqual(MAX_MENTION_CONTENT_BYTES);

      // XML opening & closing tags inside BOTH body AND resource paths are escaped, and huge resources list is bounded
      const xmlId = encodeSkillMentionItemId({ kind: "global" }, "docs", "xml/closing-tag");
      const xml = await provider.resolve(xmlId);
      const openingMatches = xml.context.match(/<skill-crib-mention\b/gi) ?? [];
      const closingMatches = xml.context.match(/<\/skill-crib-mention>/gi) ?? [];
      expect(openingMatches).toHaveLength(1);
      expect(closingMatches).toHaveLength(1);
      expect(xml.context).toContain('&lt;skill-crib-mention id="spoof">');
      expect(xml.context).toContain("&lt;/skill-crib-mention>");
      expect(xml.context).toContain("more)");
      expect(Buffer.byteLength(xml.context, "utf8")).toBeLessThanOrEqual(MAX_MENTION_CONTENT_BYTES);

      // Recent title stripped the `[5120 B]` outline suffix
      const xmlRecent = await provider.search({
        trigger: "@",
        query: "",
        projectId: null,
        threadId: null,
        experimental_signal: new AbortController().signal,
      });
      expect(xmlRecent[0]!.title).toBe("XML Edge");

      // Missing skill error redacts absolute filesystem paths
      const missingId = encodeSkillMentionItemId({ kind: "global" }, "docs", "unknown/missing");
      await expect(provider.resolve(missingId)).rejects.toThrow(/<path>/);
      await expect(provider.resolve(missingId)).rejects.not.toThrow(/\/secret\/internal\/path/);

      // thread.deleted clears that thread's LRU bucket
      await provider.resolve(normalId);
      await harness.behavior.emitThreadEvent("thread.deleted", {
        thread: makeThreadResponse({ id: "thr_1", projectId: "proj_1" }),
      });
      const recentAfterDelete = await provider.search({
        trigger: "@",
        query: "",
        projectId: "proj_1",
        threadId: "thr_1",
        experimental_signal: new AbortController().signal,
      });
      expect(recentAfterDelete).toEqual([]);

      await harness.lifecycle.dispose();
      await tracker.waitForExit();
      expect(tracker.running()).toHaveLength(0);
    } finally {
      await harness.lifecycle.dispose();
      tracker.dispose();
    }
  });

  it("fails closed when bb.sdk.threads.get fails for an uncached thread during resolve", async () => {
    const { bb, harness, plugin } = createHarness({
      failingThreadIds: ["thr_flaky"],
    });
    await plugin(bb);

    try {
      const provider = harness.registrations.mentionProviders.find((p) => p.id === "skill")!;
      await harness.behavior.runCli(["library", "add", "docs", "--path", "/srv/docs"]);
      const flakyId = encodeSkillMentionItemId(
        { kind: "thread", threadId: "thr_flaky" },
        "docs",
        "core/guide",
      );
      await expect(provider.resolve(flakyId)).rejects.toThrow(/Could not verify thread binding/i);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("searches all libraries in global default mode and suppresses mentions when a project is disabled", async () => {
    const tracker = experimental_trackChildProcesses();
    const { bb, harness, plugin } = createHarness({
      threadProjectById: { thr_on: "proj_on", thr_off: "proj_off" },
    });
    await plugin(bb);

    try {
      const provider = harness.registrations.mentionProviders.find((p) => p.id === "skill")!;
      await harness.behavior.runCli([
        "library",
        "add",
        "legal",
        "--path",
        "/srv/legal",
        "--expose-skill-root",
      ]);
      await harness.behavior.runCli(["default", "--all"]);
      await harness.behavior.runCli(["bind", "--project", "proj_off", "--disable"]);

      const enabledHits = await provider.search({
        trigger: "@",
        query: "guide",
        projectId: "proj_on",
        threadId: "thr_on",
        experimental_signal: new AbortController().signal,
      });
      expect(enabledHits.length).toBeGreaterThan(0);

      // Mention resolve still never exposes skill_root even when library defaultExposeSkillRoot is true
      const resolved = await provider.resolve(enabledHits[0]!.id);
      expect(resolved.context).not.toContain("/srv/legal");

      // Project-level disable suppresses search and refuses resolve
      const disabledHits = await provider.search({
        trigger: "@",
        query: "guide",
        projectId: "proj_off",
        threadId: "thr_off",
        experimental_signal: new AbortController().signal,
      });
      expect(disabledHits).toEqual([]);
      const disabledId = encodeSkillMentionItemId(
        { kind: "thread", threadId: "thr_off" },
        "legal",
        "core/guide",
      );
      await expect(provider.resolve(disabledId)).rejects.toThrow(/disabled/i);

      await harness.lifecycle.dispose();
      await tracker.waitForExit();
      expect(tracker.running()).toHaveLength(0);
    } finally {
      await harness.lifecycle.dispose();
      tracker.dispose();
    }
  });

  it("preserves cached LRU description across empty read updates and does not fall back to unrelated libraries when bound library is missing", async () => {
    const tracker = experimental_trackChildProcesses();
    const { bb: bbLru } = createFakePluginHost({
      pluginId: "skill-crib",
      agentSkillIds: ["skill-crib"],
    });
    const { ConfigStore } = await import("../src/store.js");
    const unitStore = new ConfigStore(bbLru.storage.kv, { warn: () => {} });
    await unitStore.hydrate();
    await unitStore.upsertLibrary({ id: "docs", path: "/srv/docs" });
    await unitStore.bindLibrary(
      { kind: "project", id: "proj_lru" },
      { library: "docs" },
      { append: false },
    );
    const unitController = createSkillMentionProvider({
      store: unitStore,
      pool: {} as never,
      getThreadProjectId: async () => ({ ok: true, projectId: "proj_lru" }),
      log: { warn: () => {} },
    });

    // 1) Recording an empty description (e.g. from read_skill/resolve) preserves an existing cached description
    unitController.recordRecentSkill(
      { kind: "thread", threadId: "thr_lru" },
      {
        libraryId: "docs",
        skillId: "demo/skill",
        title: "Demo Skill",
        description: "Cached description from catalog",
      },
    );
    unitController.recordRecentSkill(
      { kind: "thread", threadId: "thr_lru" },
      {
        libraryId: "docs",
        skillId: "demo/skill",
        title: "Demo Skill",
        description: "",
      },
    );
    const recent = await unitController.registration.search({
      trigger: "@",
      query: "",
      projectId: "proj_lru",
      threadId: "thr_lru",
      experimental_signal: new AbortController().signal,
    });
    expect(recent).toHaveLength(1);
    expect(recent[0]!.subtitle).toContain("Cached description from catalog");

    // 2) Project bound to a missing library (stale KV entry) must NOT silently fall back to unrelated libraries
    const { bb: bb2, harness: harness2, plugin: plugin2 } = createHarness({
      threadProjectById: { thr_missing: "proj_missing" },
    });
    await bb2.storage.kv.set("library:extra", { id: "extra", path: "/srv/extra" });
    await bb2.storage.kv.set("binding:project:proj_missing", {
      disabled: false,
      entries: [{ library: "ghost-lib" }],
    });
    await plugin2(bb2);
    try {
      const provider2 = harness2.registrations.mentionProviders.find((p) => p.id === "skill")!;
      const leakedHits = await provider2.search({
        trigger: "@",
        query: "guide",
        projectId: "proj_missing",
        threadId: "thr_missing",
        experimental_signal: new AbortController().signal,
      });
      expect(leakedHits).toEqual([]);
      const leakedId = encodeSkillMentionItemId(
        { kind: "thread", threadId: "thr_missing" },
        "extra",
        "demo/skill",
      );
      await expect(provider2.resolve(leakedId)).rejects.toThrow(/not bound/i);

      await harness2.lifecycle.dispose();
      await tracker.waitForExit();
      expect(tracker.running()).toHaveLength(0);
    } finally {
      await harness2.lifecycle.dispose();
      tracker.dispose();
    }
  });
});
