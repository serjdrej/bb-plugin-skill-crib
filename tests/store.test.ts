import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import {
  SKILL_CRIB_BASE_INSTRUCTIONS,
  buildDynamicInstructions,
} from "../src/instructions.js";
import {
  ConfigStore,
  getAliasesOverrideWarning,
  resolveEffectiveExposeSkillRoot,
} from "../src/store.js";

describe("ConfigStore & instructions", () => {
  it("resolves thread > project > unbound precedence and thread disable opt-out", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "skill-crib" });
    const store = new ConfigStore(bb.storage.kv, bb.log);
    await store.hydrate();

    await store.upsertLibrary({
      id: "alpha",
      path: "/srv/alpha",
      defaultScopes: ["core"],
      defaultInstructionsNote: "Default alpha note.",
    });
    await store.upsertLibrary({
      id: "beta",
      path: "/srv/beta",
      description: "Beta tools",
    });

    // Unbound
    expect(store.resolveBinding({ projectId: "proj_1", threadId: "thr_1" })).toBeNull();
    expect(buildDynamicInstructions(null)).toBeNull();

    // Project binding inherits library defaults
    await store.bindLibrary({ kind: "project", id: "proj_1" }, { library: "alpha" });
    const projResolved = store.resolveBinding({ projectId: "proj_1", threadId: "thr_1" });
    expect(projResolved?.source).toBe("project");
    expect(projResolved?.entries).toHaveLength(1);
    expect(projResolved?.entries[0]?.scopes).toEqual(["core"]);
    expect(projResolved?.entries[0]?.instructionsNote).toBe("Default alpha note.");
    expect(buildDynamicInstructions(projResolved)).toBe(
      `${SKILL_CRIB_BASE_INSTRUCTIONS} Active scopes: core. Default alpha note.`,
    );

    // Thread override replaces project binding and can clear defaultScopes explicitly
    await store.bindLibrary(
      { kind: "thread", id: "thr_1" },
      { library: "alpha", scopes: null, instructionsNote: "Thread note." },
    );
    const thrResolved = store.resolveBinding({ projectId: "proj_1", threadId: "thr_1" });
    expect(thrResolved?.source).toBe("thread");
    expect(thrResolved?.entries[0]?.scopes).toBeNull();
    expect(buildDynamicInstructions(thrResolved)).toBe(
      `${SKILL_CRIB_BASE_INSTRUCTIONS} Thread note.`,
    );

    // Thread disable opts out completely even when project is bound
    await store.disableBinding({ kind: "thread", id: "thr_2" });
    const disabled = store.resolveBinding({ projectId: "proj_1", threadId: "thr_2" });
    expect(disabled?.disabled).toBe(true);
    expect(disabled?.entries).toEqual([]);
    expect(buildDynamicInstructions(disabled)).toBeNull();

    // Multi-library binding formats clear per-library instructions
    await store.bindLibrary(
      { kind: "project", id: "proj_1" },
      { library: "beta", scopes: ["ui"], instructionsNote: "UI skills." },
      { append: true },
    );
    const multi = store.resolveBinding({ projectId: "proj_1", threadId: "thr_other" });
    expect(multi?.entries.map((e) => e.library.id)).toEqual(["alpha", "beta"]);
    const multiInstr = buildDynamicInstructions(multi)!;
    expect(multiInstr).toContain("Multiple skill libraries are bound");
    expect(multiInstr).toContain("- alpha (active scopes: core). Default alpha note.");
    expect(multiInstr).toContain("- beta — Beta tools (active scopes: ui). UI skills.");

    // Refuses removing library while bound unless force=true
    await expect(store.removeLibrary("alpha")).rejects.toThrow(/still bound/);
    const forced = await store.removeLibrary("alpha", { force: true });
    expect(forced.removed).toBe(true);
    expect(forced.cleanedTargets.length).toBeGreaterThanOrEqual(2);
    expect(store.getBinding({ kind: "project", id: "proj_1" })?.entries.map((e) => e.library)).toEqual([
      "beta",
    ]);

    await harness.lifecycle.dispose();
  });

  it("gates expose_skill_root strictly fail-closed by hostId match", () => {
    expect(
      resolveEffectiveExposeSkillRoot({
        requested: false,
        threadHostId: "host_1",
        libraryHostId: "host_1",
      }),
    ).toBe(false);
    expect(
      resolveEffectiveExposeSkillRoot({
        requested: true,
        threadHostId: null,
        libraryHostId: "host_1",
      }),
    ).toBe(false);
    expect(
      resolveEffectiveExposeSkillRoot({
        requested: true,
        threadHostId: "host_1",
        libraryHostId: null,
      }),
    ).toBe(false);
    expect(
      resolveEffectiveExposeSkillRoot({
        requested: true,
        threadHostId: "host_remote",
        libraryHostId: "host_server",
      }),
    ).toBe(false);
    expect(
      resolveEffectiveExposeSkillRoot({
        requested: true,
        threadHostId: "host_server",
        libraryHostId: "host_server",
      }),
    ).toBe(true);
  });

  it("skips corrupt persisted KV records safely on hydrate", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "skill-crib" });
    await bb.storage.kv.set("library:broken", { id: "wrong-id", path: "relative/path" });
    await bb.storage.kv.set("binding:project:proj_bad", { entries: [] });

    const warnings: string[] = [];
    const store = new ConfigStore(bb.storage.kv, {
      warn: (msg) => warnings.push(msg),
    });
    await store.hydrate();

    expect(store.listLibraries()).toEqual([]);
    expect(store.listProjectBindings()).toEqual([]);
    expect(warnings).toHaveLength(2);

    await harness.lifecycle.dispose();
  });

  it("supports global defaultAccessMode='all', defaultExposeSkillRoot inheritance, opt-out disable, and aliases mismatch warning", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "skill-crib" });
    const store = new ConfigStore(bb.storage.kv, bb.log);
    await store.hydrate();

    expect(store.getDefaultAccessMode()).toBe("explicit");

    // Global default with zero registered libraries still resolves to null (zero overhead)
    await store.setDefaultAccessMode("all");
    expect(store.resolveBinding({ projectId: "proj_empty", threadId: "thr_empty" })).toBeNull();
    await store.setDefaultAccessMode("explicit");

    await store.upsertLibrary({
      id: "design",
      path: "/srv/design",
      defaultAliases: "/srv/design/aliases.json",
    });
    await store.upsertLibrary({
      id: "legal",
      path: "/srv/legal",
      defaultExposeSkillRoot: true,
      defaultLexicons: ["ru"],
    });

    // Enable global default mode and verify persistence across hydrate()
    const toggled = await store.setDefaultAccessMode("all");
    expect(toggled).toEqual({ previous: "explicit", mode: "all" });

    const rehydrated = new ConfigStore(bb.storage.kv, bb.log);
    await rehydrated.hydrate();
    expect(rehydrated.getDefaultAccessMode()).toBe("all");

    // Unbound project/thread resolves to all registered libraries with per-library defaults
    const globalResolved = rehydrated.resolveBinding({ projectId: "proj_any", threadId: "thr_any" });
    expect(globalResolved?.source).toBe("default");
    expect(globalResolved?.targetId).toBeNull();
    expect(globalResolved?.disabled).toBe(false);
    expect(globalResolved?.entries.map((e) => e.library.id)).toEqual(["design", "legal"]);
    expect(globalResolved?.entries[0]?.exposeSkillRootRequested).toBe(false);
    expect(globalResolved?.entries[1]?.exposeSkillRootRequested).toBe(true);
    expect(globalResolved?.entries[1]?.lexicons).toEqual(["ru"]);

    // Explicit project binding with exposeSkillRoot: false overrides library defaultExposeSkillRoot
    await rehydrated.bindLibrary(
      { kind: "project", id: "proj_strict" },
      { library: "legal", exposeSkillRoot: false },
    );
    const strictResolved = rehydrated.resolveBinding({ projectId: "proj_strict", threadId: "thr_x" });
    expect(strictResolved?.source).toBe("project");
    expect(strictResolved?.entries).toHaveLength(1);
    expect(strictResolved?.entries[0]?.exposeSkillRootRequested).toBe(false);

    // Explicit project disable overrides global default
    await rehydrated.disableBinding({ kind: "project", id: "proj_off" });
    const disabledProj = rehydrated.resolveBinding({ projectId: "proj_off", threadId: "thr_y" });
    expect(disabledProj?.source).toBe("project");
    expect(disabledProj?.disabled).toBe(true);
    expect(buildDynamicInstructions(disabledProj)).toBeNull();

    // Aliases mismatch warning triggers only when entry overrides or clears differently from library defaultAliases
    const designLib = rehydrated.getLibrary("design")!;
    expect(getAliasesOverrideWarning(designLib, { library: "design" })).toBeNull();
    expect(
      getAliasesOverrideWarning(designLib, {
        library: "design",
        aliases: "/srv/design/aliases.json",
      }),
    ).toBeNull();
    expect(getAliasesOverrideWarning(designLib, { library: "design", aliases: null })).toMatch(
      /index-stale/,
    );
    expect(
      getAliasesOverrideWarning(designLib, {
        library: "design",
        aliases: "/srv/other/aliases.json",
      }),
    ).toMatch(/index-stale/);

    await harness.lifecycle.dispose();
  });
});
