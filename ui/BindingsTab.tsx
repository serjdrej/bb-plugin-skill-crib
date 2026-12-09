import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  experimental_Icon as HostIcon,
  experimental_showErrorToast,
  experimental_useRpcMutation,
  useBbNavigate,
  useRpc,
  useSdk,
} from "@get-bb/plugin-sdk/app";
import {
  skillCribRpc,
  type BindingConfigDto,
  type BindingEntryDto,
  type DefaultAccessMode,
  type ExposeSkillRootMode,
  type FieldOverrideMode,
  type LibraryDto,
  type ResolvedEntryDto,
} from "../src/rpc-contract.js";
import { Badge, EmptyCard, ModalDialog, SelectField, parseTokenList } from "./primitives.js";

const MAX_NOTE_CHARS = 300;

interface ProjectSummary {
  id: string;
  name: string;
  kind: "personal" | "standard";
}

interface BindingFormState {
  targetKind: "project" | "thread";
  targetId: string;
  disable: boolean;
  append: boolean;
  library: string;
  scopesMode: FieldOverrideMode;
  scopesText: string;
  aliasesMode: FieldOverrideMode;
  aliasesText: string;
  lexiconsMode: FieldOverrideMode;
  lexiconsText: string;
  instructionsNoteMode: FieldOverrideMode;
  instructionsNoteText: string;
  exposeSkillRootMode: ExposeSkillRootMode;
}

interface ResolvePreviewResult {
  projectId: string | null;
  threadId: string | null;
  bound: boolean;
  source: "project" | "thread" | "default" | null;
  defaultAccessMode: DefaultAccessMode;
  targetId: string | null;
  disabled: boolean;
  missingLibraryIds: string[];
  tools: string[];
  skills: string[];
  instructions: string | null;
  entries: ResolvedEntryDto[];
}

function scalarLen(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

function makeDefaultForm(firstLibraryId: string): BindingFormState {
  return {
    targetKind: "project",
    targetId: "",
    disable: false,
    append: false,
    library: firstLibraryId,
    scopesMode: "inherit",
    scopesText: "",
    aliasesMode: "inherit",
    aliasesText: "",
    lexiconsMode: "inherit",
    lexiconsText: "",
    instructionsNoteMode: "inherit",
    instructionsNoteText: "",
    exposeSkillRootMode: "inherit",
  };
}

function formatEntryBadges(entry: BindingEntryDto, includeExposeRoot = true): string {
  const parts: string[] = [];
  if (entry.scopesMode === "override" && entry.scopes) {
    parts.push(`scopes=[${entry.scopes.join(", ")}]`);
  } else if (entry.scopesMode === "clear") {
    parts.push("scopes=<all/cleared>");
  } else {
    parts.push("scopes=<default>");
  }
  if (entry.aliasesMode === "override" && entry.aliases) {
    parts.push(`aliases=${entry.aliases}`);
  } else if (entry.aliasesMode === "clear") {
    parts.push("aliases=<cleared>");
  }
  if (entry.lexiconsMode === "override" && entry.lexicons) {
    parts.push(`lexicons=[${entry.lexicons.join(", ")}]`);
  } else if (entry.lexiconsMode === "clear") {
    parts.push("lexicons=<cleared>");
  }
  if (entry.instructionsNoteMode === "override" && entry.instructionsNote) {
    parts.push(`note=${JSON.stringify(entry.instructionsNote)}`);
  } else if (entry.instructionsNoteMode === "clear") {
    parts.push("note=<cleared>");
  }
  if (includeExposeRoot) {
    if (entry.exposeSkillRootMode === "on") {
      parts.push("expose_skill_root=on");
    } else if (entry.exposeSkillRootMode === "off") {
      parts.push("expose_skill_root=off");
    }
  }
  return parts.join(" · ");
}

const MODE_OPTIONS = [
  { value: "inherit", label: "Inherit library default" },
  { value: "override", label: "Override for this binding" },
  { value: "clear", label: "Explicitly clear" },
] as const;

const EXPOSE_ROOT_OPTIONS = [
  { value: "inherit", label: "Inherit library default" },
  { value: "on", label: "Force enable (local or mirrored)" },
  { value: "off", label: "Force disable" },
] as const;

export function BindingsTab({
  defaultAccessMode,
  libraries,
  projectBindings,
  threadBindings,
}: {
  defaultAccessMode: DefaultAccessMode;
  libraries: readonly LibraryDto[];
  projectBindings: readonly { projectId: string; binding: BindingConfigDto }[];
  threadBindings: readonly { threadId: string; binding: BindingConfigDto }[];
}) {
  const sdk = useSdk();
  const rpc = useRpc<typeof skillCribRpc>();
  const navigate = useBbNavigate();

  const defaultAccessMutation = experimental_useRpcMutation({
    contract: skillCribRpc,
    method: "default_access_set",
  });
  const bindMutation = experimental_useRpcMutation({
    contract: skillCribRpc,
    method: "binding_bind",
  });
  const unbindMutation = experimental_useRpcMutation({
    contract: skillCribRpc,
    method: "binding_unbind",
  });

  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [projectsLoadError, setProjectsLoadError] = useState(false);

  useEffect(() => {
    let active = true;
    setProjectsLoadError(false);
    void sdk.projects
      .list({ includePersonal: true })
      .then((list) => {
        if (!active) return;
        setProjects(
          list.map((p) => ({
            id: p.id,
            name: p.name,
            kind: p.kind,
          })),
        );
        setProjectsLoaded(true);
      })
      .catch(() => {
        if (!active) return;
        setProjectsLoadError(true);
      });
    return () => {
      active = false;
    };
  }, [sdk]);

  const projectById = useMemo(() => {
    const map = new Map<string, ProjectSummary>();
    for (const p of projects) map.set(p.id, p);
    return map;
  }, [projects]);

  const [modalOpen, setModalOpen] = useState(false);
  const [form, setForm] = useState<BindingFormState>(() =>
    makeDefaultForm(libraries[0]?.id ?? ""),
  );
  const [formError, setFormError] = useState<string | null>(null);

  const [previewProjectId, setPreviewProjectId] = useState("");
  const [previewThreadId, setPreviewThreadId] = useState("");
  const [previewHostId, setPreviewHostId] = useState("");
  const [previewLoading, setPreviewLoading] = useState(false);
  const [preview, setPreview] = useState<ResolvePreviewResult | null>(null);
  const [scopeSuggestions, setScopeSuggestions] = useState<string[]>([]);

  useEffect(() => {
    if (!modalOpen || form.disable || form.scopesMode !== "override" || !form.library) {
      setScopeSuggestions([]);
      return;
    }
    let active = true;
    void rpc
      .call("skills_catalog", { libraryId: form.library, scopes: null })
      .then((res) => {
        if (!active) return;
        setScopeSuggestions(res.scopePrefixes);
      })
      .catch(() => {
        if (!active) return;
        setScopeSuggestions([]);
      });
    return () => {
      active = false;
    };
  }, [rpc, modalOpen, form.disable, form.scopesMode, form.library]);

  function toggleSuggestedScope(prefix: string) {
    setForm((prev) => {
      const current = parseTokenList(prev.scopesText);
      const next = current.includes(prefix)
        ? current.filter((item) => item !== prefix)
        : [...current, prefix];
      return { ...prev, scopesText: next.join(", ") };
    });
  }

  function openNewBinding(targetKind: "project" | "thread", presetTargetId = "", append = false) {
    const next = makeDefaultForm(libraries[0]?.id ?? "");
    next.targetKind = targetKind;
    next.targetId = presetTargetId || (targetKind === "project" ? projects[0]?.id ?? "" : "");
    next.append = append;
    setForm(next);
    setFormError(null);
    setModalOpen(true);
  }

  function openEditEntry(
    targetKind: "project" | "thread",
    targetId: string,
    entry: BindingEntryDto,
    multiEntry: boolean,
  ) {
    setForm({
      targetKind,
      targetId,
      disable: false,
      append: multiEntry,
      library: entry.library,
      scopesMode: entry.scopesMode,
      scopesText: entry.scopes ? entry.scopes.join(", ") : "",
      aliasesMode: entry.aliasesMode,
      aliasesText: entry.aliases ?? "",
      lexiconsMode: entry.lexiconsMode,
      lexiconsText: entry.lexicons ? entry.lexicons.join(", ") : "",
      instructionsNoteMode: entry.instructionsNoteMode,
      instructionsNoteText: entry.instructionsNote ?? "",
      exposeSkillRootMode: entry.exposeSkillRootMode,
    });
    setFormError(null);
    setModalOpen(true);
  }

  async function handleSaveBinding() {
    setFormError(null);
    const targetId = form.targetId.trim();
    if (!targetId) {
      setFormError(
        form.targetKind === "project" ? "Choose or enter a project ID." : "Enter a thread ID.",
      );
      return;
    }

    if (form.disable) {
      try {
        await bindMutation.mutate({
          targetKind: form.targetKind,
          targetId,
          disable: true,
        });
        toast.success(`Disabled skills for ${form.targetKind}:${targetId}`);
        setModalOpen(false);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        setFormError(msg);
        experimental_showErrorToast({ error, fallbackMessage: "Failed to disable binding" });
      }
      return;
    }

    if (!form.library) {
      setFormError("Select a registered skill library.");
      return;
    }

    const noteTrimmed = form.instructionsNoteText.trim();
    if (form.instructionsNoteMode === "override" && scalarLen(noteTrimmed) > MAX_NOTE_CHARS) {
      setFormError(`Instructions note must be at most ${MAX_NOTE_CHARS} characters.`);
      return;
    }

    try {
      const res = await bindMutation.mutate({
        targetKind: form.targetKind,
        targetId,
        append: form.append,
        library: form.library,
        scopesMode: form.scopesMode,
        scopes: form.scopesMode === "override" ? parseTokenList(form.scopesText) : null,
        aliasesMode: form.aliasesMode,
        aliases: form.aliasesMode === "override" ? form.aliasesText.trim() : null,
        lexiconsMode: form.lexiconsMode,
        lexicons: form.lexiconsMode === "override" ? parseTokenList(form.lexiconsText) : null,
        instructionsNoteMode: form.instructionsNoteMode,
        instructionsNote: form.instructionsNoteMode === "override" ? noteTrimmed : null,
        exposeSkillRootMode: form.exposeSkillRootMode,
      });
      toast.success(`Saved binding for ${form.targetKind}:${targetId}`);
      for (const warning of res.warnings) {
        toast.warning(warning);
      }
      setModalOpen(false);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setFormError(msg);
      experimental_showErrorToast({ error, fallbackMessage: "Failed to save binding" });
    }
  }

  async function handleUnbind(targetKind: "project" | "thread", targetId: string, library?: string) {
    try {
      await unbindMutation.mutate({
        targetKind,
        targetId,
        library: library ?? null,
      });
      toast.success(
        library
          ? `Detached ${library} from ${targetKind}:${targetId}`
          : `Unbound ${targetKind}:${targetId}`,
      );
    } catch (error) {
      experimental_showErrorToast({ error, fallbackMessage: "Failed to remove binding" });
    }
  }

  async function runResolvePreview(args?: {
    projectId?: string;
    threadId?: string;
    hostId?: string;
  }) {
    const projectId = (args?.projectId ?? previewProjectId).trim() || null;
    const threadId = (args?.threadId ?? previewThreadId).trim() || null;
    const hostId = (args?.hostId ?? previewHostId).trim() || null;
    if (!projectId && !threadId) {
      toast.info("Enter a project ID or thread ID to preview effective resolution.");
      return;
    }
    setPreviewLoading(true);
    try {
      const res = await rpc.call("binding_resolve", { projectId, threadId, hostId });
      setPreview(res);
    } catch (error) {
      experimental_showErrorToast({ error, fallbackMessage: "Failed to resolve binding" });
    } finally {
      setPreviewLoading(false);
    }
  }

  async function handleDefaultAccessChange(mode: DefaultAccessMode) {
    if (mode === defaultAccessMode) return;
    try {
      await defaultAccessMutation.mutate({ mode });
      toast.success(
        mode === "all"
          ? "Enabled global default access to all registered libraries"
          : "Switched to explicit project/thread bindings only",
      );
    } catch (error) {
      experimental_showErrorToast({
        error,
        fallbackMessage: "Failed to update global default access mode",
      });
    }
  }

  const libraryOptions = useMemo(
    () => libraries.map((lib) => ({ value: lib.id, label: `${lib.id} (${lib.path})` })),
    [libraries],
  );

  const projectOptions = useMemo(
    () =>
      projects.map((p) => ({
        value: p.id,
        label: p.kind === "personal" ? `${p.name} (personal)` : p.name,
      })),
    [projects],
  );

  const selectedLibrary = useMemo(
    () => libraries.find((lib) => lib.id === form.library) ?? null,
    [libraries, form.library],
  );

  const aliasesMismatchWarning = useMemo(() => {
    if (!selectedLibrary) return null;
    const libDefault = selectedLibrary.defaultAliases ?? null;
    if (form.aliasesMode === "clear" && libDefault !== null) {
      return `Clearing aliases differs from ${selectedLibrary.id}'s defaultAliases; skill-crib uses one shared index.json per library, so mismatched aliases trigger index-stale fallback.`;
    }
    if (form.aliasesMode === "override") {
      const candidate = form.aliasesText.trim();
      if (candidate.length > 0 && candidate !== (libDefault ?? "")) {
        return `Custom aliases path differs from ${selectedLibrary.id}'s defaultAliases; skill-crib uses one shared index.json per library, so mismatched aliases trigger index-stale fallback.`;
      }
    }
    return null;
  }, [selectedLibrary, form.aliasesMode, form.aliasesText]);

  const noteLen = scalarLen(form.instructionsNoteText.trim());

  return (
    <div className="sc-stack">
      <div className="sc-bar">
        <span className="sc-subtle">
          {defaultAccessMode === "all" ? (
            "Global default is ON: unbound sessions see all registered libraries. Explicit bindings and Disable overrides take precedence."
          ) : (
            <>
              Unbound projects have zero token overhead (<code>tools: []</code>,{" "}
              <code>skills: []</code>, <code>instructions: null</code>). Changes take effect on the
              next session start or resume.
            </>
          )}
        </span>
        <div className="sc-bar-group">
          <button
            type="button"
            className="sc-btn sc-btn-primary"
            disabled={libraries.length === 0}
            onClick={() => openNewBinding("project")}
          >
            <HostIcon name="Plus" className="w-3.5 h-3.5" />
            Bind project
          </button>
          <button
            type="button"
            className="sc-btn"
            onClick={() => openNewBinding("thread")}
          >
            Add thread override
          </button>
        </div>
      </div>

      {/* Global default access */}
      <div className="sc-card">
        <div className="sc-card-head">
          <div className="sc-stack" style={{ gap: 3 }}>
            <div className="sc-row">
              <h3 className="sc-card-title">Global default access</h3>
              <Badge tone={defaultAccessMode === "all" ? "ok" : "neutral"}>
                {defaultAccessMode === "all" ? "all registered libraries" : "explicit bindings only"}
              </Badge>
            </div>
            <span className="sc-xs">
              Applies when a session has no thread override and no project binding. Explicit project
              or thread bindings (including Disable) always take precedence.
            </span>
          </div>
          <div className="sc-bar-group">
            <button
              type="button"
              className={`sc-btn sc-btn-sm ${defaultAccessMode === "explicit" ? "sc-btn-primary" : ""}`}
              disabled={defaultAccessMutation.isPending}
              onClick={() => void handleDefaultAccessChange("explicit")}
            >
              Explicit only
            </button>
            <button
              type="button"
              className={`sc-btn sc-btn-sm ${defaultAccessMode === "all" ? "sc-btn-primary" : ""}`}
              disabled={defaultAccessMutation.isPending}
              onClick={() => void handleDefaultAccessChange("all")}
            >
              All libraries
            </button>
          </div>
        </div>
      </div>

      {/* Project bindings */}
      <div className="sc-stack">
        <div className="sc-row">
          <h3 className="sc-card-title">Project bindings</h3>
          <Badge>{projectBindings.length}</Badge>
          {projectsLoadError ? (
            <span className="sc-xs">Could not load project names — showing project IDs.</span>
          ) : null}
        </div>

        {projectBindings.length === 0 ? (
          <EmptyCard
            icon="FolderOpen"
            title="No project bindings configured"
            description={
              libraries.length === 0
                ? "Register at least one library in the Libraries tab first."
                : "Bind a skill library (with optional scopes) to any BB project."
            }
          />
        ) : (
          projectBindings.map(({ projectId, binding }) => {
            const proj = projectById.get(projectId);
            const isOrphan = projectsLoaded && !proj;
            return (
              <div key={projectId} className="sc-card">
                <div className="sc-card-head">
                  <div className="sc-stack" style={{ gap: 3 }}>
                    <div className="sc-row">
                      <h4 className="sc-card-title">
                        {proj ? proj.name : projectId}
                      </h4>
                      {proj?.kind === "personal" ? <Badge>personal</Badge> : null}
                      {isOrphan ? <Badge tone="warn">deleted / unknown project</Badge> : null}
                      {binding.disabled ? (
                        <Badge tone="danger">disabled</Badge>
                      ) : (
                        <Badge tone="accent">
                          {binding.entries.length}{" "}
                          {binding.entries.length === 1 ? "library" : "libraries"}
                        </Badge>
                      )}
                    </div>
                    <span className="sc-mono sc-xs">{projectId}</span>
                  </div>

                  <div className="sc-bar-group">
                    <button
                      type="button"
                      className="sc-btn sc-btn-sm"
                      onClick={() => {
                        setPreviewProjectId(projectId);
                        setPreviewThreadId("");
                        void runResolvePreview({ projectId, threadId: "" });
                      }}
                    >
                      Preview
                    </button>
                    {!binding.disabled && libraries.length > 0 ? (
                      <button
                        type="button"
                        className="sc-btn sc-btn-sm"
                        onClick={() => openNewBinding("project", projectId, true)}
                      >
                        Add library
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="sc-btn sc-btn-sm sc-btn-danger"
                      disabled={unbindMutation.isPending}
                      onClick={() => void handleUnbind("project", projectId)}
                    >
                      Unbind
                    </button>
                  </div>
                </div>

                {!binding.disabled ? (
                  <div className="sc-stack" style={{ gap: 6 }}>
                    {binding.entries.map((entry) => (
                      <div
                        key={entry.library}
                        className="sc-row"
                        style={{
                          justifyContent: "space-between",
                          padding: "6px 8px",
                          borderRadius: "var(--radius, 6px)",
                          background: "var(--surface-recessed, var(--muted))",
                        }}
                      >
                        <div className="sc-stack" style={{ gap: 2 }}>
                          <div className="sc-row">
                            <strong className="sc-mono">{entry.library}</strong>
                            {entry.exposeSkillRootMode === "on" ? (
                              <Badge tone="warn">expose_skill_root on</Badge>
                            ) : entry.exposeSkillRootMode === "off" ? (
                              <Badge>expose_skill_root off</Badge>
                            ) : null}
                          </div>
                          <span className="sc-xs">{formatEntryBadges(entry, false)}</span>
                        </div>
                        <div className="sc-row">
                          <button
                            type="button"
                            className="sc-btn sc-btn-sm"
                            onClick={() =>
                              openEditEntry(
                                "project",
                                projectId,
                                entry,
                                binding.entries.length > 1,
                              )
                            }
                          >
                            Edit
                          </button>
                          {binding.entries.length > 1 ? (
                            <button
                              type="button"
                              className="sc-btn sc-btn-sm sc-btn-danger"
                              disabled={unbindMutation.isPending}
                              onClick={() =>
                                void handleUnbind("project", projectId, entry.library)
                              }
                            >
                              Detach
                            </button>
                          ) : null}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>

      {/* Thread overrides */}
      <div className="sc-stack">
        <div className="sc-row">
          <h3 className="sc-card-title">Thread overrides</h3>
          <Badge>{threadBindings.length}</Badge>
        </div>

        {threadBindings.length === 0 ? (
          <div className="sc-subtle">
            No thread-level overrides. Threads automatically inherit their project binding.
          </div>
        ) : (
          threadBindings.map(({ threadId, binding }) => (
            <div key={threadId} className="sc-card">
              <div className="sc-card-head">
                <div className="sc-row">
                  <span className="sc-mono" style={{ fontWeight: 600 }}>
                    {threadId}
                  </span>
                  {binding.disabled ? (
                    <Badge tone="danger">disabled for thread</Badge>
                  ) : (
                    <Badge tone="accent">
                      {binding.entries.map((e) => e.library).join(", ")}
                    </Badge>
                  )}
                </div>
                <div className="sc-bar-group">
                  {!binding.disabled && libraries.length > 0 ? (
                    <button
                      type="button"
                      className="sc-btn sc-btn-sm"
                      onClick={() => openNewBinding("thread", threadId, true)}
                    >
                      Add library
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="sc-btn sc-btn-sm"
                    onClick={() => navigate.toThread(threadId)}
                  >
                    Open thread
                  </button>
                  <button
                    type="button"
                    className="sc-btn sc-btn-sm"
                    onClick={() => {
                      setPreviewThreadId(threadId);
                      setPreviewProjectId("");
                      void runResolvePreview({ threadId, projectId: "" });
                    }}
                  >
                    Preview
                  </button>
                  <button
                    type="button"
                    className="sc-btn sc-btn-sm sc-btn-danger"
                    disabled={unbindMutation.isPending}
                    onClick={() => void handleUnbind("thread", threadId)}
                  >
                    Remove override
                  </button>
                </div>
              </div>
              {!binding.disabled ? (
                <div className="sc-stack" style={{ gap: 6 }}>
                  {binding.entries.map((entry) => (
                    <div
                      key={entry.library}
                      className="sc-row"
                      style={{
                        justifyContent: "space-between",
                        padding: "6px 8px",
                        borderRadius: "var(--radius, 6px)",
                        background: "var(--surface-recessed, var(--muted))",
                      }}
                    >
                      <div className="sc-stack" style={{ gap: 2 }}>
                        <div className="sc-row">
                          <strong className="sc-mono">{entry.library}</strong>
                          {entry.exposeSkillRootMode === "on" ? (
                            <Badge tone="warn">expose_skill_root on</Badge>
                          ) : entry.exposeSkillRootMode === "off" ? (
                            <Badge>expose_skill_root off</Badge>
                          ) : null}
                        </div>
                        <span className="sc-xs">{formatEntryBadges(entry, false)}</span>
                      </div>
                      <div className="sc-row">
                        <button
                          type="button"
                          className="sc-btn sc-btn-sm"
                          onClick={() =>
                            openEditEntry("thread", threadId, entry, binding.entries.length > 1)
                          }
                        >
                          Edit
                        </button>
                        {binding.entries.length > 1 ? (
                          <button
                            type="button"
                            className="sc-btn sc-btn-sm sc-btn-danger"
                            disabled={unbindMutation.isPending}
                            onClick={() =>
                              void handleUnbind("thread", threadId, entry.library)
                            }
                          >
                            Detach
                          </button>
                        ) : null}
                      </div>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          ))
        )}
      </div>

      {/* Live Resolved Preview */}
      <div className="sc-card">
        <div className="sc-card-head">
          <h3 className="sc-card-title">Resolved session preview</h3>
          <button
            type="button"
            className="sc-btn sc-btn-sm sc-btn-primary"
            disabled={previewLoading}
            onClick={() => void runResolvePreview()}
          >
            {previewLoading ? "Resolving…" : "Resolve"}
          </button>
        </div>

        <div className="sc-grid-2">
          <label className="sc-field">
            <span className="sc-label">Project ID</span>
            <input
              className="sc-input sc-mono"
              value={previewProjectId}
              placeholder="proj_..."
              onChange={(e) => setPreviewProjectId(e.target.value)}
            />
          </label>
          <label className="sc-field">
            <span className="sc-label">Thread ID (optional)</span>
            <input
              className="sc-input sc-mono"
              value={previewThreadId}
              placeholder="thr_..."
              onChange={(e) => setPreviewThreadId(e.target.value)}
            />
          </label>
        </div>

        <label className="sc-field">
          <span className="sc-label">Simulated calling host ID (optional)</span>
          <input
            className="sc-input sc-mono"
            value={previewHostId}
            placeholder="host_... (for testing local vs remote mirrored skill_root)"
            onChange={(e) => setPreviewHostId(e.target.value)}
          />
        </label>

        {preview ? (
          <div className="sc-stack">
            <div className="sc-row">
              <Badge tone={preview.disabled ? "danger" : preview.bound ? "ok" : "neutral"}>
                {preview.disabled
                  ? `disabled (${preview.source}:${preview.targetId})`
                  : preview.bound
                    ? preview.source === "default"
                      ? "bound via global default (all libraries)"
                      : `bound via ${preview.source}:${preview.targetId}`
                    : "unbound (0 tokens overhead)"}
              </Badge>
              <Badge>tools: {preview.tools.length > 0 ? preview.tools.join(", ") : "none"}</Badge>
              <Badge>skills: {preview.skills.length > 0 ? preview.skills.join(", ") : "none"}</Badge>
            </div>

            {preview.entries.map((entry) => (
              <div key={entry.libraryId} className="sc-kv">
                <span className="sc-kv-label">{entry.libraryId}</span>
                <span className="sc-mono">
                  scopes={entry.scopes ? entry.scopes.join(",") : "<all>"} · expose_skill_root=
                  {entry.skillRootMode === "mirrored"
                    ? "mirrored"
                    : entry.skillRootMode === "local"
                      ? "local"
                      : "off"}
                  {entry.exposeSkillRootRequested && !entry.effectiveExposeSkillRoot
                    ? " (gated off by host mismatch/unknown or disabled remote mirror)"
                    : ""}
                </span>
              </div>
            ))}

            {preview.instructions ? (
              <div className="sc-field">
                <span className="sc-xs">
                  Dynamic system instructions ({preview.instructions.length} chars)
                </span>
                <pre className="sc-pre">{preview.instructions}</pre>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Bind / Edit Modal */}
      <ModalDialog
        open={modalOpen}
        onOpenChange={setModalOpen}
        title={
          form.targetKind === "project" ? "Bind skill library to project" : "Thread skill override"
        }
        description="Configure which skill libraries and scopes are active for this target."
        footer={
          <>
            <button type="button" className="sc-btn" onClick={() => setModalOpen(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="sc-btn sc-btn-primary"
              disabled={bindMutation.isPending}
              onClick={() => void handleSaveBinding()}
            >
              {bindMutation.isPending ? "Saving…" : "Save binding"}
            </button>
          </>
        }
      >
        <div className="sc-stack">
          {formError ? <div className="sc-alert">{formError}</div> : null}

          {form.targetKind === "project" && projectOptions.length > 0 ? (
            <div className="sc-field">
              <span className="sc-label">Project</span>
              <SelectField
                value={projectById.has(form.targetId) ? form.targetId : ""}
                onValueChange={(val) => setForm((prev) => ({ ...prev, targetId: val }))}
                options={projectOptions}
                placeholder="Select project…"
                ariaLabel="Project"
              />
            </div>
          ) : null}

          <label className="sc-field">
            <span className="sc-label">
              {form.targetKind === "project" ? "Project ID" : "Thread ID"}
            </span>
            <input
              className="sc-input sc-mono"
              value={form.targetId}
              placeholder={form.targetKind === "project" ? "proj_..." : "thr_..."}
              onChange={(e) => setForm((prev) => ({ ...prev, targetId: e.target.value }))}
            />
          </label>

          <label className="sc-check">
            <input
              type="checkbox"
              checked={form.disable}
              onChange={(e) => setForm((prev) => ({ ...prev, disable: e.target.checked }))}
            />
            <span>Disable skills on this {form.targetKind} (opt out of inherited bindings)</span>
          </label>

          {!form.disable ? (
            <>
              <div className="sc-field">
                <span className="sc-label">Skill library</span>
                <SelectField
                  value={form.library}
                  onValueChange={(val) => setForm((prev) => ({ ...prev, library: val }))}
                  options={libraryOptions}
                  placeholder="Select library…"
                  ariaLabel="Skill library"
                />
              </div>

              <label className="sc-check">
                <input
                  type="checkbox"
                  checked={form.append}
                  onChange={(e) => setForm((prev) => ({ ...prev, append: e.target.checked }))}
                />
                <span>Keep existing bound libraries on this target (multi-library mode)</span>
              </label>

              <div className="sc-grid-2">
                <div className="sc-field">
                  <span className="sc-label">Scopes policy</span>
                  <SelectField
                    value={form.scopesMode}
                    onValueChange={(val) =>
                      setForm((prev) => ({ ...prev, scopesMode: val as FieldOverrideMode }))
                    }
                    options={MODE_OPTIONS}
                    ariaLabel="Scopes policy"
                  />
                </div>
                {form.scopesMode === "override" ? (
                  <label className="sc-field">
                    <span className="sc-label">Scopes (comma-separated)</span>
                    <input
                      className="sc-input sc-mono"
                      value={form.scopesText}
                      placeholder="core, ru/contracts"
                      onChange={(e) =>
                        setForm((prev) => ({ ...prev, scopesText: e.target.value }))
                      }
                    />
                  </label>
                ) : null}
              </div>

              {form.scopesMode === "override" && scopeSuggestions.length > 0 ? (
                <div className="sc-field">
                  <span className="sc-xs">Available scope prefixes in {form.library}</span>
                  <div className="sc-outline-chips">
                    {scopeSuggestions.map((prefix) => {
                      const active = parseTokenList(form.scopesText).includes(prefix);
                      return (
                        <button
                          key={prefix}
                          type="button"
                          className={active ? "sc-chip sc-chip-active" : "sc-chip"}
                          onClick={() => toggleSuggestedScope(prefix)}
                        >
                          <span className="sc-mono">{prefix}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              <div className="sc-grid-2">
                <div className="sc-field">
                  <span className="sc-label">Aliases policy</span>
                  <SelectField
                    value={form.aliasesMode}
                    onValueChange={(val) =>
                      setForm((prev) => ({ ...prev, aliasesMode: val as FieldOverrideMode }))
                    }
                    options={MODE_OPTIONS}
                    ariaLabel="Aliases policy"
                  />
                </div>
                {form.aliasesMode === "override" ? (
                  <label className="sc-field">
                    <span className="sc-label">Aliases file path</span>
                    <input
                      className="sc-input sc-mono"
                      value={form.aliasesText}
                      placeholder="/path/to/aliases.json"
                      onChange={(e) =>
                        setForm((prev) => ({ ...prev, aliasesText: e.target.value }))
                      }
                    />
                  </label>
                ) : null}
              </div>

              {aliasesMismatchWarning ? (
                <div className="sc-notice" role="status">
                  <strong>Warning:</strong> {aliasesMismatchWarning}
                </div>
              ) : null}

              <div className="sc-grid-2">
                <div className="sc-field">
                  <span className="sc-label">Lexicons policy</span>
                  <SelectField
                    value={form.lexiconsMode}
                    onValueChange={(val) =>
                      setForm((prev) => ({ ...prev, lexiconsMode: val as FieldOverrideMode }))
                    }
                    options={MODE_OPTIONS}
                    ariaLabel="Lexicons policy"
                  />
                </div>
                {form.lexiconsMode === "override" ? (
                  <label className="sc-field">
                    <span className="sc-label">Lexicons (comma-separated)</span>
                    <input
                      className="sc-input sc-mono"
                      value={form.lexiconsText}
                      placeholder="ru"
                      onChange={(e) =>
                        setForm((prev) => ({ ...prev, lexiconsText: e.target.value }))
                      }
                    />
                  </label>
                ) : null}
              </div>

              <div className="sc-field">
                <span className="sc-label">Instructions note policy</span>
                <SelectField
                  value={form.instructionsNoteMode}
                  onValueChange={(val) =>
                    setForm((prev) => ({
                      ...prev,
                      instructionsNoteMode: val as FieldOverrideMode,
                    }))
                  }
                  options={MODE_OPTIONS}
                  ariaLabel="Instructions note policy"
                />
              </div>

              {form.instructionsNoteMode === "override" ? (
                <label className="sc-field">
                  <span className="sc-label">
                    <span>Instructions note (single-line)</span>
                    <span className="sc-xs">
                      {noteLen}/{MAX_NOTE_CHARS}
                    </span>
                  </span>
                  <input
                    className="sc-input"
                    value={form.instructionsNoteText}
                    placeholder="Concise domain note appended to system prompt"
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, instructionsNoteText: e.target.value }))
                    }
                  />
                </label>
              ) : null}

              <div className="sc-field">
                <span className="sc-label">
                  <code>--expose-skill-root</code> policy (local on same host, or bb.host mirrored remotely)
                </span>
                <SelectField
                  value={form.exposeSkillRootMode}
                  onValueChange={(val) =>
                    setForm((prev) => ({
                      ...prev,
                      exposeSkillRootMode: val as ExposeSkillRootMode,
                    }))
                  }
                  options={EXPOSE_ROOT_OPTIONS}
                  ariaLabel="Expose skill root policy"
                />
              </div>
            </>
          ) : null}
        </div>
      </ModalDialog>
    </div>
  );
}
