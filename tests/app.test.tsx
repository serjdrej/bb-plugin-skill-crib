// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, describe, expect, it } from "vitest";
import { skillCribRpc } from "../src/rpc-contract.js";
import { THREAD_SKILLS_TAB } from "../ui/tab-ref.js";

afterEach(() => {
  cleanup();
});

function makeOverviewFixture() {
  return {
    primaryHostId: "host_server",
    defaultAccessMode: "explicit" as const,
    settings: {
      command: "uvx",
      packageSpec: "skill-crib>=0.2.1,<0.3",
      requestTimeoutMs: 15_000,
      startupTimeoutMs: 25_000,
      workerIdleTtlMs: 600_000,
      maxWorkers: 8,
      stateHome: "",
    },
    libraries: [
      {
        id: "legal",
        path: "/srv/legal",
        hostId: null,
        description: "Legal skills",
        defaultScopes: ["ru/contracts"],
        defaultAliases: null,
        defaultLexicons: ["ru"],
        defaultInstructionsNote: null,
        defaultExposeSkillRoot: true,
        sourcesPath: "/srv/legal/sources.json",
        existsOnDisk: true,
        bindingCount: 2,
      },
    ],
    projectBindings: [
      {
        projectId: "proj_live",
        binding: {
          disabled: false,
          entries: [
            {
              library: "legal",
              scopesMode: "inherit" as const,
              scopes: null,
              aliasesMode: "inherit" as const,
              aliases: null,
              lexiconsMode: "inherit" as const,
              lexicons: null,
              instructionsNoteMode: "inherit" as const,
              instructionsNote: null,
              exposeSkillRootMode: "inherit" as const,
              exposeSkillRoot: false,
            },
          ],
        },
      },
      {
        projectId: "proj_deleted",
        binding: {
          disabled: false,
          entries: [
            {
              library: "legal",
              scopesMode: "inherit" as const,
              scopes: null,
              aliasesMode: "inherit" as const,
              aliases: null,
              lexiconsMode: "inherit" as const,
              lexicons: null,
              instructionsNoteMode: "inherit" as const,
              instructionsNote: null,
              exposeSkillRootMode: "inherit" as const,
              exposeSkillRoot: false,
            },
          ],
        },
      },
    ],
    threadBindings: [],
    workers: [
      {
        profileKey: "k1",
        libraryId: "legal",
        pid: 4242,
        state: "ready" as const,
        startedAt: 1000,
        lastUsedAt: 2000,
        requestCount: 7,
        inFlight: false,
        queued: 0,
        serverName: "skill-crib",
        serverVersion: "0.2.1",
        recentStderr: [],
      },
    ],
  };
}

describe("bb-plugin-skill-crib frontend app slots", () => {
  it("registers navPanel, threadInfoSection, thread action tab, and toggle command", async () => {
    const app = await loadPluginApp(() => import("../app.js"));
    expect(app.navPanels).toHaveLength(1);
    expect(app.navPanels[0]!.id).toBe("skills");
    expect(app.navPanels[0]!.path).toBe("skills");

    expect(app.threadInfoSections).toHaveLength(1);
    expect(app.threadInfoSections[0]!.id).toBe("skill-crib-thread");
    expect(app.threadInfoSections[0]!.group).toBe("4_skills");

    expect(app.tabs).toHaveLength(1);
    expect(app.tabs[0]!.id).toBe("skills");
    expect(app.tabs[0]!.availability).toBe("action");
    expect(app.tabs[0]!.context).toEqual({ kind: "thread" });

    expect(app.commands).toHaveLength(1);
    const cmd = app.commands[0]!;
    expect(cmd.id).toBe("open-thread-skills");
    expect(cmd.isAvailable?.({ threadId: null, projectId: null } as never)).toBe(false);
    expect(cmd.isAvailable?.({ threadId: "thr_1", projectId: "proj_1" } as never)).toBe(true);
  });

  it("renders navPanel tabs, gracefully shows orphaned project bindings, and navigates to plugin settings with no arguments", async () => {
    const app = await loadPluginApp(() => import("../app.js"));
    const navPanel = app.navPanels[0]!;
    const fixture = makeOverviewFixture();

    // 1) Libraries tab (root subPath)
    const libSlot = renderSlot(
      navPanel,
      { subPath: "" },
      {
        experimental_rpcContract: skillCribRpc,
        rpc: {
          overview: async () => fixture,
        } as never,
      },
    );

    await waitFor(() => {
      expect(libSlot.getByText("legal")).toBeTruthy();
      expect(libSlot.getByText("/srv/legal")).toBeTruthy();
    });
    libSlot.lifecycle.unmount();

    // 2) Bindings tab joins projects.list and flags deleted/unknown projectId without crashing
    const bindSlot = renderSlot(
      navPanel,
      { subPath: "bindings" },
      {
        experimental_rpcContract: skillCribRpc,
        rpc: {
          overview: async () => fixture,
        } as never,
        sdk: {
          projects: {
            list: async () => [
              {
                id: "proj_live",
                name: "Live Contracts",
                kind: "standard",
                gitRemoteUrl: null,
                sources: [],
                createdAt: 1,
                updatedAt: 1,
              },
            ],
          },
        },
      },
    );

    await waitFor(() => {
      expect(bindSlot.getByText("Live Contracts")).toBeTruthy();
      expect(bindSlot.getByText("deleted / unknown project")).toBeTruthy();
    });
    bindSlot.lifecycle.unmount();

    // 2b) Bindings tab when projects.list fails does NOT falsely label projects as deleted
    const bindErrSlot = renderSlot(
      navPanel,
      { subPath: "bindings" },
      {
        experimental_rpcContract: skillCribRpc,
        rpc: {
          overview: async () => fixture,
        } as never,
        sdk: {
          projects: {
            list: async () => {
              throw new Error("network error");
            },
          },
        },
      },
    );
    await waitFor(() => {
      expect(bindErrSlot.getByText(/Could not load project names/i)).toBeTruthy();
    });
    expect(bindErrSlot.queryByText("deleted / unknown project")).toBeNull();
    bindErrSlot.lifecycle.unmount();

    // 3) Workers tab calls navigate.experimental_toSettings() with NO target argument
    const workersSlot = renderSlot(
      navPanel,
      { subPath: "workers" },
      {
        experimental_rpcContract: skillCribRpc,
        rpc: {
          overview: async () => fixture,
        } as never,
      },
    );

    await waitFor(() => {
      expect(workersSlot.getByText("skill-crib@0.2.1")).toBeTruthy();
    });

    fireEvent.click(workersSlot.getByText("Open plugin settings"));
    expect(workersSlot.inspection.navigateCalls).toContainEqual({
      method: "experimental_toSettings",
      target: undefined,
    });
    workersSlot.lifecycle.unmount();
  });

  it("renders null in ThreadInfoSection when unbound and opens thread Skills tab when bound", async () => {
    const app = await loadPluginApp(() => import("../app.js"));
    const section = app.threadInfoSections[0]!;

    const unboundSlot = renderSlot(
      section,
      { threadId: "thr_u", projectId: "proj_u", environment: null },
      {
        experimental_rpcContract: skillCribRpc,
        rpc: {
          binding_resolve: async () => ({
            projectId: "proj_u",
            threadId: "thr_u",
            bound: false,
            source: null,
            defaultAccessMode: "explicit" as const,
            targetId: null,
            disabled: false,
            missingLibraryIds: [],
            tools: [],
            skills: [],
            instructions: null,
            entries: [],
            threadBinding: null,
            projectBinding: null,
          }),
        } as never,
      },
    );

    await waitFor(() => {
      expect(unboundSlot.inspection.rpcCalls.length).toBeGreaterThanOrEqual(1);
    });
    expect(unboundSlot.container.textContent).toBe("");
    unboundSlot.lifecycle.unmount();

    const boundSlot = renderSlot(
      section,
      { threadId: "thr_b", projectId: "proj_b", environment: null },
      {
        experimental_rpcContract: skillCribRpc,
        rpc: {
          binding_resolve: async () => ({
            projectId: "proj_b",
            threadId: "thr_b",
            bound: true,
            source: "project" as const,
            defaultAccessMode: "explicit" as const,
            targetId: "proj_b",
            disabled: false,
            missingLibraryIds: [],
            tools: ["search_skills", "read_skill", "read_skill_resource"],
            skills: ["skill-crib"],
            instructions: "Use skills.",
            entries: [
              {
                libraryId: "legal",
                path: "/srv/legal",
                scopes: ["ru/contracts"],
                aliases: null,
                lexicons: [],
                instructionsNote: null,
                exposeSkillRootRequested: false,
                effectiveExposeSkillRoot: false,
                libraryHostId: "host_server",
                threadHostId: "host_server",
              },
            ],
            threadBinding: null,
            projectBinding: null,
          }),
        } as never,
        experimental_panel: {
          openTab: () => true,
        },
      },
    );

    await waitFor(() => {
      expect(boundSlot.getByText("legal")).toBeTruthy();
    });

    fireEvent.click(boundSlot.getByText("Browse"));
    expect(boundSlot.inspection.experimental_panelCalls).toContainEqual({
      method: "openTab",
      options: { tab: THREAD_SKILLS_TAB },
    });
    boundSlot.lifecycle.unmount();
  });

  it("pauses RPC while ThreadSkillsTab is hidden and inserts @skill mention into composer when visible", async () => {
    const app = await loadPluginApp(() => import("../app.js"));
    const skillsTab = app.tabs[0]!;
    const fixture = makeOverviewFixture();

    // Hidden tab -> zero RPC calls!
    const hiddenSlot = renderSlot(
      skillsTab as never,
      { threadId: "thr_1", environment: null, params: null },
      {
        tabVisible: false,
        experimental_rpcContract: skillCribRpc,
        rpc: {
          overview: async () => fixture,
          binding_resolve: async () => ({
            projectId: "proj_live",
            threadId: "thr_1",
            bound: true,
            source: "project" as const,
            defaultAccessMode: "explicit" as const,
            targetId: "proj_live",
            disabled: false,
            missingLibraryIds: [],
            tools: ["search_skills", "read_skill", "read_skill_resource"],
            skills: ["skill-crib"],
            instructions: null,
            entries: [],
            threadBinding: null,
            projectBinding: null,
          }),
        } as never,
      },
    );

    await new Promise((r) => setTimeout(r, 30));
    expect(hiddenSlot.inspection.rpcCalls).toHaveLength(0);
    hiddenSlot.lifecycle.unmount();

    // Visible tab -> search -> click "Insert @skill" -> records plugin mention in composer!
    const visibleSlot = renderSlot(
      skillsTab as never,
      { threadId: "thr_1", environment: null, params: null },
      {
        tabVisible: true,
        context: { threadId: "thr_1", projectId: "proj_live" },
        experimental_rpcContract: skillCribRpc,
        rpc: {
          overview: async () => fixture,
          binding_resolve: async () => ({
            projectId: "proj_live",
            threadId: "thr_1",
            bound: true,
            source: "project" as const,
            defaultAccessMode: "explicit" as const,
            targetId: "proj_live",
            disabled: false,
            missingLibraryIds: [],
            tools: ["search_skills", "read_skill", "read_skill_resource"],
            skills: ["skill-crib"],
            instructions: null,
            entries: [
              {
                libraryId: "legal",
                path: "/srv/legal",
                scopes: ["ru/contracts"],
                aliases: null,
                lexicons: [],
                instructionsNote: null,
                exposeSkillRootRequested: false,
                effectiveExposeSkillRoot: false,
                libraryHostId: "host_server",
                threadHostId: "host_server",
              },
            ],
            threadBinding: null,
            projectBinding: null,
          }),
          skills_search: async () => ({
            libraryId: "legal",
            skills: [
              {
                id: "ru/contracts/nda",
                name: "NDA Review",
                description: "Review NDA clauses",
                skillBytes: 240,
              },
            ],
            unavailableSkillIds: [],
            error: null,
          }),
        } as never,
      },
    );

    await waitFor(() => {
      expect(visibleSlot.getByLabelText("Search thread skills")).toBeTruthy();
    });

    fireEvent.change(visibleSlot.getByLabelText("Search thread skills"), {
      target: { value: "nda" },
    });
    fireEvent.click(visibleSlot.getByText("Search"));

    await waitFor(() => {
      expect(visibleSlot.getByText("NDA Review")).toBeTruthy();
    });

    fireEvent.click(visibleSlot.getByText("Insert @skill"));
    expect(visibleSlot.inspection.experimental_errorToasts).toEqual([]);
    expect(visibleSlot.inspection.composer.draft.mentions).toContainEqual(
      expect.objectContaining({
        kind: "plugin",
        provider: "skill",
        id: "t/thr_1/legal/ru/contracts/nda",
        label: "NDA Review",
      }),
    );
    visibleSlot.lifecycle.unmount();
  });

  it("toggles global default access from BindingsTab and renders global label in ThreadInfoSection", async () => {
    const app = await loadPluginApp(() => import("../app.js"));
    const navPanel = app.navPanels[0]!;
    const section = app.threadInfoSections[0]!;
    const fixture = makeOverviewFixture();
    const setModes: string[] = [];

    const bindSlot = renderSlot(
      navPanel,
      { subPath: "bindings" },
      {
        experimental_rpcContract: skillCribRpc,
        rpc: {
          overview: async () => fixture,
          default_access_set: async (input: { mode: "explicit" | "all" }) => {
            setModes.push(input.mode);
            return { previous: "explicit" as const, mode: input.mode };
          },
        } as never,
        sdk: {
          projects: { list: async () => [] },
        },
      },
    );

    await waitFor(() => {
      expect(bindSlot.getByText("Global default access")).toBeTruthy();
    });
    fireEvent.click(bindSlot.getByText("All libraries"));
    await waitFor(() => {
      expect(setModes).toEqual(["all"]);
    });
    bindSlot.lifecycle.unmount();

    const globalSection = renderSlot(
      section,
      { threadId: "thr_g", projectId: "proj_g", environment: null },
      {
        experimental_rpcContract: skillCribRpc,
        rpc: {
          binding_resolve: async () => ({
            projectId: "proj_g",
            threadId: "thr_g",
            bound: true,
            source: "default" as const,
            defaultAccessMode: "all" as const,
            targetId: null,
            disabled: false,
            missingLibraryIds: [],
            tools: ["search_skills", "read_skill", "read_skill_resource"],
            skills: ["skill-crib"],
            instructions: "Use skills.",
            entries: [
              {
                libraryId: "legal",
                path: "/srv/legal",
                scopes: null,
                aliases: null,
                lexicons: ["ru"],
                instructionsNote: null,
                exposeSkillRootRequested: true,
                effectiveExposeSkillRoot: true,
                libraryHostId: "host_server",
                threadHostId: "host_server",
              },
            ],
            threadBinding: null,
            projectBinding: null,
          }),
        } as never,
      },
    );

    await waitFor(() => {
      expect(globalSection.getByText("legal")).toBeTruthy();
      expect(globalSection.getByText("global")).toBeTruthy();
    });
    globalSection.lifecycle.unmount();
  });
});
