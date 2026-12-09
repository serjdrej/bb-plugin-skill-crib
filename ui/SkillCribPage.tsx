import { useMemo } from "react";
import {
  experimental_useRpcQuery,
  useBbNavigate,
  type PluginNavPanelProps,
} from "@get-bb/plugin-sdk/app";
import { skillCribRpc } from "../src/rpc-contract.js";
import { BindingsTab } from "./BindingsTab.js";
import { ExplorerTab } from "./ExplorerTab.js";
import { LibrariesTab } from "./LibrariesTab.js";
import { WorkersTab } from "./WorkersTab.js";

type PageTab = "libraries" | "bindings" | "explorer" | "workers";

const EMPTY_INPUT = {} as const;

function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function parseSubPath(subPath: string): { tab: PageTab; explorerLibraryId: string | null } {
  const segments = subPath
    .split("/")
    .filter((s) => s.length > 0)
    .map(decodeSegment);

  const first = segments[0]?.toLowerCase() ?? "";
  if (first === "bindings") {
    return { tab: "bindings", explorerLibraryId: null };
  }
  if (first === "explorer") {
    return { tab: "explorer", explorerLibraryId: segments[1] ?? null };
  }
  if (first === "workers") {
    return { tab: "workers", explorerLibraryId: null };
  }
  return { tab: "libraries", explorerLibraryId: null };
}

export default function SkillCribPage({ subPath }: PluginNavPanelProps) {
  const navigate = useBbNavigate();
  const { tab, explorerLibraryId } = useMemo(() => parseSubPath(subPath), [subPath]);

  const overview = experimental_useRpcQuery({
    contract: skillCribRpc,
    method: "overview",
    input: EMPTY_INPUT,
  });

  function switchTab(next: PageTab, extraSegment?: string) {
    const nextSubPath =
      next === "libraries"
        ? ""
        : extraSegment
          ? `${next}/${extraSegment}`
          : next;
    navigate.toPluginPanel("skills", { subPath: nextSubPath });
  }

  const data = overview.data;
  const totalBindings =
    (data?.projectBindings.length ?? 0) + (data?.threadBindings.length ?? 0);

  return (
    <div className="sc-page">
      <div className="sc-page-inner">
        <div className="sc-bar">
          <div className="sc-tablist" role="tablist" aria-label="Skill Crib sections">
            <button
              type="button"
              role="tab"
              id="sc-tab-libraries"
              aria-controls="sc-panel-libraries"
              aria-selected={tab === "libraries"}
              className="sc-tab"
              onClick={() => switchTab("libraries")}
            >
              <span>Libraries</span>
              <span className="sc-tab-count">{data?.libraries.length ?? 0}</span>
            </button>
            <button
              type="button"
              role="tab"
              id="sc-tab-bindings"
              aria-controls="sc-panel-bindings"
              aria-selected={tab === "bindings"}
              className="sc-tab"
              onClick={() => switchTab("bindings")}
            >
              <span>Bindings</span>
              <span className="sc-tab-count">{totalBindings}</span>
            </button>
            <button
              type="button"
              role="tab"
              id="sc-tab-explorer"
              aria-controls="sc-panel-explorer"
              aria-selected={tab === "explorer"}
              className="sc-tab"
              onClick={() => switchTab("explorer")}
            >
              <span>Explorer</span>
            </button>
            <button
              type="button"
              role="tab"
              id="sc-tab-workers"
              aria-controls="sc-panel-workers"
              aria-selected={tab === "workers"}
              className="sc-tab"
              onClick={() => switchTab("workers")}
            >
              <span>Workers</span>
              <span className="sc-tab-count">{data?.workers.length ?? 0}</span>
            </button>
          </div>
        </div>

        {overview.error && !data ? (
          <div className="sc-alert">
            Failed to load Skill Crib state: {overview.error.message}
          </div>
        ) : overview.isLoading && !data ? (
          <div className="sc-subtle">Loading Skill Crib…</div>
        ) : data ? (
          <div role="tabpanel" id={`sc-panel-${tab}`} aria-labelledby={`sc-tab-${tab}`}>
            {tab === "libraries" ? (
              <LibrariesTab
                libraries={data.libraries}
                driftSnapshots={data.driftSnapshots}
                primaryHostId={data.primaryHostId}
                isFetching={overview.isFetching}
                onRefresh={() => void overview.refetch()}
                onBrowseLibrary={(libraryId) => switchTab("explorer", libraryId)}
              />
            ) : null}

            {tab === "bindings" ? (
              <BindingsTab
                defaultAccessMode={data.defaultAccessMode}
                libraries={data.libraries}
                projectBindings={data.projectBindings}
                threadBindings={data.threadBindings}
              />
            ) : null}

            {tab === "explorer" ? (
              <ExplorerTab
                libraries={data.libraries}
                initialLibraryId={explorerLibraryId}
                onSelectLibrary={(nextLibraryId) =>
                  navigate.toPluginPanel("skills", {
                    subPath: nextLibraryId ? `explorer/${nextLibraryId}` : "explorer",
                    replace: true,
                  })
                }
              />
            ) : null}

            {tab === "workers" ? (
              <WorkersTab
                workers={data.workers}
                remoteHosts={data.remoteHosts}
                primaryHostId={data.primaryHostId}
                settings={data.settings}
                isFetching={overview.isFetching}
                onRefresh={() => void overview.refetch()}
              />
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
