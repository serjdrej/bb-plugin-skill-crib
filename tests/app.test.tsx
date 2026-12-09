// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, describe, expect, it } from "vitest";
import {
  skillCribRpc,
  type BindingConfigDto,
  type LibraryDto,
} from "../src/rpc-contract.js";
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
      packageSpec: "skill-crib>=0.2.2,<0.3",
      requestTimeoutMs: 15_000,
      startupTimeoutMs: 25_000,
      workerIdleTtlMs: 600_000,
      maxWorkers: 8,
      stateHome: "",
      driftCheckEnabled: false,
      driftCheckIntervalHours: 24,
      driftCheckNotify: true,
      driftCheckTimeoutMs: 180_000,
      remoteMirrorEnabled: true,
      remoteMirrorMaxMb: 16,
      remoteMirrorTimeoutMs: 30_000,
    },
    remoteHosts: [
      {
        id: "host_remote_win",
        name: "RemoteWorker",
        status: "connected",
      },
    ],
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
    ] as LibraryDto[],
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
    threadBindings: [] as Array<{ threadId: string; binding: BindingConfigDto }>,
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
        serverVersion: "0.2.2",
        recentStderr: [],
      },
    ],
    driftSnapshots: [
      {
        libraryId: "legal",
        checkedAt: Date.now() - 120_000,
        durationMs: 420,
        exitCode: 3,
        status: "drift" as const,
        sources: [
          {
            id: "contracts-skill",
            status: "drift" as const,
            exitCode: 3,
            detail: null,
            lockedRevision: "aaaa111122223333",
            remoteRevision: "bbbb444455556666",
          },
        ],
        errors: [],
        parseError: null,
        timedOut: false,
        notifiedFingerprint: "contracts-skill:drift:aaaa111122223333->bbbb444455556666",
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
      expect(workersSlot.getByText("skill-crib@0.2.2")).toBeTruthy();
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
                skillRootMode: "off" as const,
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
                skillRootMode: "off" as const,
                libraryHostId: "host_server",
                threadHostId: "host_server",
              },
            ],
            threadBinding: null,
            projectBinding: null,
          }),
          skills_catalog: async () => ({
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
            scopePrefixes: ["ru", "ru/contracts"],
            fetchedAt: Date.now(),
            degradedReason: null,
            unsupportedVersion: false,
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
                skillRootMode: "mirrored" as const,
                libraryHostId: "host_server",
                threadHostId: "host_remote_win",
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
      expect(globalSection.getByText(/root mirrored/i)).toBeTruthy();
    });
    globalSection.lifecycle.unmount();
  });

  it("renders Explorer v0.2.2 catalog + scope_prefixes chips and LibrariesTab drift details + smart Global doctor", async () => {
    const app = await loadPluginApp(() => import("../app.js"));
    const navPanel = app.navPanels[0]!;
    const fixture = makeOverviewFixture();

    // 1) Explorer renders catalog and unfiltered scope_prefixes immediately without typing a query
    const catalogCalls: Array<{ libraryId: string; scopes?: string[] | null }> = [];
    const explorerSlot = renderSlot(
      navPanel,
      { subPath: "explorer" },
      {
        experimental_rpcContract: skillCribRpc,
        rpc: {
          overview: async () => fixture,
          skills_catalog: async (input: { libraryId: string; scopes?: string[] | null }) => {
            catalogCalls.push(input);
            return {
              libraryId: "legal",
              skills: [
                {
                  id: "core/guide",
                  name: "Core Guide",
                  description: "Primary drafting guide",
                  skillBytes: 512,
                },
              ],
              unavailableSkillIds: [],
              scopePrefixes: ["core", "saas"],
              fetchedAt: Date.now(),
              degradedReason: null,
              unsupportedVersion: false,
            };
          },
        } as never,
      },
    );

    await waitFor(() => {
      expect(explorerSlot.getByText("Core Guide")).toBeTruthy();
      expect(explorerSlot.getByText("core")).toBeTruthy();
      expect(explorerSlot.getByText("saas")).toBeTruthy();
    });
    expect(catalogCalls).toContainEqual({ libraryId: "legal", scopes: null });
    explorerSlot.lifecycle.unmount();

    // 2) LibrariesTab shows drift badge, expands sources, and renders smart Global doctor output
    const libSlot = renderSlot(
      navPanel,
      { subPath: "" },
      {
        experimental_rpcContract: skillCribRpc,
        rpc: {
          overview: async () => fixture,
          ops_doctor_smart: async () => ({
            scope: "global",
            pruned: false,
            healthy: true,
            exitCode: 0,
            stateRootFindings: [],
            stateRootInputErrors: [],
            suppressedFalseStaleCount: 1,
            libraries: [
              {
                libraryId: "legal",
                exitCode: 0,
                status: "ok",
                healthy: true,
                findings: [],
                inputErrors: [],
                parseError: null,
                unsupportedVersion: false,
                stdout: "",
                stderr: "",
                timedOut: false,
              },
            ],
            parseError: null,
            unsupportedVersion: false,
            rawStdout: "",
            rawStderr: "",
            timedOut: false,
          }),
        } as never,
      },
    );

    await waitFor(() => {
      expect(libSlot.getByText(/1 drifted/i)).toBeTruthy();
    });
    fireEvent.click(libSlot.getByText(/Drift details/i));
    await waitFor(() => {
      expect(libSlot.getByText("contracts-skill")).toBeTruthy();
    });

    fireEvent.click(libSlot.getByText("Global doctor"));
    await waitFor(() => {
      expect(libSlot.getByText(/Suppressed 1 false global index-stale/i)).toBeTruthy();
    });
    libSlot.lifecycle.unmount();
  });

  it("renders remote skill mirror controls in WorkersTab and inspects/clears mirrors on demand", async () => {
    const app = await loadPluginApp(() => import("../app.js"));
    const navPanel = app.navPanels[0]!;
    const fixture = makeOverviewFixture();
    let cleared = false;

    const workersSlot = renderSlot(
      navPanel,
      { subPath: "workers" },
      {
        experimental_rpcContract: skillCribRpc,
        rpc: {
          overview: async () => fixture,
          mirror_status: async ({ hostId }: { hostId: string }) => ({
            hostId,
            platform: "win32",
            rootDir: "C:\\mirrors\\m",
            totalRevisions: cleared ? 0 : 1,
            totalBytes: cleared ? 0 : 4096,
            entries: cleared
              ? []
              : [
                  {
                    skillKey: "demo-12345678",
                    libraryId: "legal",
                    skillId: "ru/contracts/nda",
                    digest: "a".repeat(64),
                    revision: "aaaaaaaaaaaa",
                    path: "C:\\mirrors\\m\\demo-12345678\\aaaaaaaaaaaa",
                    fileCount: 3,
                    totalBytes: 4096,
                    createdAt: 1000,
                    lastUsedAt: 2000,
                  },
                ],
          }),
          mirror_clear: async ({ hostId }: { hostId: string }) => {
            cleared = true;
            return {
              hostId,
              removedRevisions: 1,
              skippedBusy: 0,
              freedBytes: 4096,
            };
          },
        } as never,
      },
    );

    await waitFor(() => {
      expect(workersSlot.getByText("Remote skill mirrors")).toBeTruthy();
      expect(workersSlot.getByText("RemoteWorker")).toBeTruthy();
    });
    // Viewing WorkersTab does NOT eagerly wake remote host workers
    expect(workersSlot.inspection.rpcCalls.some((c) => c.method === "mirror_status")).toBe(false);

    fireEvent.click(workersSlot.getByText("Inspect"));
    await waitFor(() => {
      expect(workersSlot.getByText("legal/ru/contracts/nda")).toBeTruthy();
    });

    fireEvent.click(workersSlot.getByText("Clear"));
    await waitFor(() => {
      expect(workersSlot.getByText(/No mirrored skills cached on this host/i)).toBeTruthy();
    });
    workersSlot.lifecycle.unmount();
  });

  it("preserves existing multi-library thread overrides, surfaces missingLibraryIds, renders thread Edit/Detach, and exposes ARIA", async () => {
    const app = await loadPluginApp(() => import("../app.js"));
    const navPanel = app.navPanels[0]!;
    const section = app.threadInfoSections[0]!;
    const threadTab = app.tabs[0]!;
    const fixture = makeOverviewFixture();
    fixture.libraries.push({
      id: "design",
      path: "/srv/design",
      hostId: null,
      description: "Design skills",
      defaultScopes: ["core"],
      defaultAliases: null,
      defaultLexicons: [],
      defaultInstructionsNote: null,
      defaultExposeSkillRoot: false,
      sourcesPath: null,
      existsOnDisk: true,
      bindingCount: 1,
    });
    fixture.threadBindings = [
      {
        threadId: "thr_override_1",
        binding: {
          disabled: false,
          entries: [
            {
              library: "legal",
              scopesMode: "override" as const,
              scopes: ["ru/contracts"],
              aliasesMode: "override" as const,
              aliases: "/srv/legal/custom-aliases.json",
              lexiconsMode: "inherit" as const,
              lexicons: null,
              instructionsNoteMode: "override" as const,
              instructionsNote: "Preserve me.",
              exposeSkillRootMode: "on" as const,
              exposeSkillRoot: true,
            },
            {
              library: "design",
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
    ];

    // 1) SkillCribPage links tabs to role="tabpanel" and Refresh buttons have aria-label="Refresh"
    const libSlot = renderSlot(
      navPanel,
      { subPath: "" },
      {
        experimental_rpcContract: skillCribRpc,
        rpc: { overview: async () => fixture } as never,
      },
    );
    await waitFor(() => {
      const panel = libSlot.getByRole("tabpanel");
      expect(panel.getAttribute("aria-labelledby")).toBe("sc-tab-libraries");
      expect(libSlot.getByLabelText("Refresh")).toBeTruthy();
    });
    libSlot.lifecycle.unmount();

    // 2) BindingsTab renders Add library, Edit, and Detach controls on Thread overrides
    const bindSlot = renderSlot(
      navPanel,
      { subPath: "bindings" },
      {
        experimental_rpcContract: skillCribRpc,
        rpc: { overview: async () => fixture } as never,
        sdk: { projects: { list: async () => [] } },
      },
    );
    await waitFor(() => {
      expect(bindSlot.getByText("thr_override_1")).toBeTruthy();
      expect(bindSlot.getAllByText("Add library").length).toBeGreaterThanOrEqual(2);
      expect(bindSlot.getAllByText("Edit").length).toBeGreaterThanOrEqual(2);
      expect(bindSlot.getAllByText("Detach").length).toBeGreaterThanOrEqual(2);
    });
    bindSlot.lifecycle.unmount();

    // 3) ThreadSkillsTab Override scopes pre-fills scopes, passes append: true, and preserves existing entry fields
    const bindPayloads: Array<Record<string, unknown>> = [];
    const tabSlot = renderSlot(
      threadTab as never,
      { threadId: "thr_override_1", environment: null, params: null },
      {
        tabVisible: true,
        context: { threadId: "thr_override_1", projectId: "proj_live" },
        experimental_rpcContract: skillCribRpc,
        rpc: {
          overview: async () => fixture,
          binding_resolve: async () => ({
            projectId: "proj_live",
            threadId: "thr_override_1",
            bound: true,
            source: "thread" as const,
            defaultAccessMode: "explicit" as const,
            targetId: "thr_override_1",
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
                aliases: "/srv/legal/custom-aliases.json",
                lexicons: ["ru"],
                instructionsNote: "Preserve me.",
                exposeSkillRootRequested: true,
                effectiveExposeSkillRoot: true,
                skillRootMode: "local" as const,
                libraryHostId: "host_server",
                threadHostId: "host_server",
              },
            ],
            threadBinding: fixture.threadBindings[0]!.binding,
            projectBinding: null,
          }),
          skills_catalog: async () => ({
            libraryId: "legal",
            skills: [],
            unavailableSkillIds: [],
            scopePrefixes: [],
            fetchedAt: Date.now(),
            degradedReason: null,
            unsupportedVersion: false,
          }),
          binding_bind: async (input: Record<string, unknown>) => {
            bindPayloads.push(input);
            return {
              targetKind: "thread",
              targetId: "thr_override_1",
              binding: fixture.threadBindings[0]!.binding,
              invalidatedWorkers: 0,
              warnings: [],
            };
          },
        } as never,
      },
    );
    await waitFor(() => {
      expect(tabSlot.getByText("Override scopes")).toBeTruthy();
    });
    fireEvent.click(tabSlot.getByText("Override scopes"));
    const scopeInput = (await waitFor(() =>
      tabSlot.getByPlaceholderText("Leave blank to inherit library default scopes"),
    )) as HTMLInputElement;
    expect(scopeInput.value).toBe("ru/contracts");

    fireEvent.change(scopeInput, { target: { value: "ru/contracts, ru/tax" } });
    fireEvent.click(tabSlot.getByText("Save override"));
    await waitFor(() => {
      expect(bindPayloads).toHaveLength(1);
    });
    expect(bindPayloads[0]).toMatchObject({
      targetKind: "thread",
      targetId: "thr_override_1",
      library: "legal",
      append: true,
      scopesMode: "override",
      scopes: ["ru/contracts", "ru/tax"],
      aliasesMode: "override",
      aliases: "/srv/legal/custom-aliases.json",
      instructionsNoteMode: "override",
      instructionsNote: "Preserve me.",
      exposeSkillRootMode: "on",
    });
    tabSlot.lifecycle.unmount();

    // 4) ThreadInfoSection & ThreadSkillsTab show explicit warning for missingLibraryIds instead of hiding or falling back
    const missingSection = renderSlot(
      section,
      { threadId: "thr_miss", projectId: "proj_miss", environment: null },
      {
        experimental_rpcContract: skillCribRpc,
        rpc: {
          binding_resolve: async () => ({
            projectId: "proj_miss",
            threadId: "thr_miss",
            bound: false,
            source: "project" as const,
            defaultAccessMode: "explicit" as const,
            targetId: "proj_miss",
            disabled: false,
            missingLibraryIds: ["ghost-lib"],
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
      expect(missingSection.getByText("ghost-lib")).toBeTruthy();
      expect(missingSection.getByText("missing bound library")).toBeTruthy();
    });
    missingSection.lifecycle.unmount();

    const missingTab = renderSlot(
      threadTab as never,
      { threadId: "thr_miss", environment: null, params: null },
      {
        tabVisible: true,
        context: { threadId: "thr_miss", projectId: "proj_miss" },
        experimental_rpcContract: skillCribRpc,
        rpc: {
          overview: async () => fixture,
          binding_resolve: async () => ({
            projectId: "proj_miss",
            threadId: "thr_miss",
            bound: false,
            source: "project" as const,
            defaultAccessMode: "explicit" as const,
            targetId: "proj_miss",
            disabled: false,
            missingLibraryIds: ["ghost-lib"],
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
      expect(missingTab.getByText(/Missing bound library\(ies\): ghost-lib/i)).toBeTruthy();
    });
    // Must NOT fall back to searching unrelated libraries (`legal`/`design`)
    expect(missingTab.queryByPlaceholderText(/Search skills/i)).toBeNull();
    missingTab.lifecycle.unmount();
  });
});
