import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import {
  SKILL_CRIB_BASE_INSTRUCTIONS,
  buildDynamicInstructions,
} from "../src/instructions.js";
import {
  ConfigStore,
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
});
