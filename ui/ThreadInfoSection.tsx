import { useMemo } from "react";
import {
  experimental_Icon as HostIcon,
  experimental_InfoList as InfoList,
  experimental_InfoListRow as InfoListRow,
  experimental_InfoSection as InfoSection,
  experimental_useAppPanel,
  experimental_useRpcQuery,
  useBbNavigate,
  type ExperimentalThreadInfoProps,
} from "@get-bb/plugin-sdk/app";
import { skillCribRpc } from "../src/rpc-contract.js";
import { THREAD_SKILLS_TAB } from "./tab-ref.js";

export default function ThreadInfoSection({ threadId, projectId }: ExperimentalThreadInfoProps) {
  const panel = experimental_useAppPanel();
  const navigate = useBbNavigate();

  const input = useMemo(() => ({ threadId, projectId }), [threadId, projectId]);
  const query = experimental_useRpcQuery({
    contract: skillCribRpc,
    method: "binding_resolve",
    input,
  });

  const data = query.data;
  const hasMissing = (data?.missingLibraryIds.length ?? 0) > 0;
  if (!data || (!data.bound && !data.disabled && !hasMissing)) {
    return null;
  }

  function openSkillsTab() {
    panel.openTab({ tab: THREAD_SKILLS_TAB });
  }

  if (data.disabled) {
    const isProjectDisabled = data.source === "project";
    return (
      <InfoSection
        label="Skills"
        trailing={
          <button type="button" className="sc-info-action" onClick={openSkillsTab}>
            Manage
          </button>
        }
      >
        <InfoList
          items={[{ id: "disabled" }]}
          getKey={(item) => item.id}
          renderItem={() => (
            <InfoListRow
              leading={<HostIcon name="skill-crib/mark" className="w-3 h-3" />}
              name={isProjectDisabled ? "Disabled for this project" : "Disabled for this thread"}
              context={isProjectDisabled ? "project opt-out" : "thread opt-out"}
              onSelect={openSkillsTab}
            />
          )}
        />
      </InfoSection>
    );
  }

  return (
    <InfoSection
      label="Skills"
      count={data.entries.length + data.missingLibraryIds.length}
      trailing={
        <div className="sc-row" style={{ gap: 4 }}>
          <button type="button" className="sc-info-action" onClick={openSkillsTab}>
            Browse
          </button>
          <button
            type="button"
            className="sc-info-action"
            onClick={() => navigate.toPluginPanel("skills", { subPath: "bindings" })}
          >
            Bindings
          </button>
        </div>
      }
    >
      <InfoList
        items={[
          ...data.entries.map((entry) => ({ kind: "entry" as const, entry })),
          ...data.missingLibraryIds.map((libraryId) => ({ kind: "missing" as const, libraryId })),
        ]}
        getKey={(item) =>
          item.kind === "entry" ? `entry:${item.entry.libraryId}` : `missing:${item.libraryId}`
        }
        renderItem={(item) => {
          if (item.kind === "missing") {
            return (
              <InfoListRow
                leading={<HostIcon name="AlertTriangle" className="w-3 h-3" />}
                name={item.libraryId}
                context="missing bound library"
                onSelect={() => navigate.toPluginPanel("skills", { subPath: "bindings" })}
              />
            );
          }
          const entry = item.entry;
          const scopeLabel = entry.scopes ? entry.scopes.join(", ") : "all skills";
          const rootSuffix =
            entry.skillRootMode === "mirrored"
              ? " · root mirrored"
              : entry.skillRootMode === "local"
                ? " · root on"
                : entry.exposeSkillRootRequested
                  ? " · root gated"
                  : "";
          return (
            <InfoListRow
              leading={<HostIcon name="skill-crib/mark" className="w-3 h-3" />}
              name={entry.libraryId}
              title={entry.path}
              context={`${scopeLabel}${rootSuffix}`}
              trailing={
                data.source === "thread"
                  ? "override"
                  : data.source === "default"
                    ? "global"
                    : undefined
              }
              onSelect={openSkillsTab}
            />
          );
        }}
      />
    </InfoSection>
  );
}
