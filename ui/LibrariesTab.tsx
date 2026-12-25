import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  experimental_Icon as HostIcon,
  experimental_PluginRpcCallError,
  experimental_showErrorToast,
  experimental_useRpcMutation,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import {
  skillCribRpc,
  type DiscoveredLibraryDto,
  type DriftSnapshotDto,
  type LibraryDto,
  type OneShotDto,
  type SmartDoctorDto,
} from "../src/rpc-contract.js";
import { Badge, EmptyCard, ModalDialog, parseTokenList } from "./primitives.js";

function formatRelativeAge(timestampMs: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000));
  if (diffSec < 60) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

const MAX_NOTE_CHARS = 300;

interface LibraryFormState {
  mode: "add" | "edit";
  id: string;
  path: string;
  description: string;
  defaultScopes: string;
  defaultAliases: string;
  defaultLexicons: string;
  defaultInstructionsNote: string;
  defaultExposeSkillRoot: boolean;
  sourcesPath: string;
  hostId: string;
  original: LibraryDto | null;
}

function emptyForm(): LibraryFormState {
  return {
    mode: "add",
    id: "",
    path: "",
    description: "",
    defaultScopes: "",
    defaultAliases: "",
    defaultLexicons: "",
    defaultInstructionsNote: "",
    defaultExposeSkillRoot: false,
    sourcesPath: "",
    hostId: "",
    original: null,
  };
}

function formFromLibrary(lib: LibraryDto): LibraryFormState {
  return {
    mode: "edit",
    id: lib.id,
    path: lib.path,
    description: lib.description ?? "",
    defaultScopes: lib.defaultScopes ? lib.defaultScopes.join(", ") : "",
    defaultAliases: lib.defaultAliases ?? "",
    defaultLexicons: lib.defaultLexicons.join(", "),
    defaultInstructionsNote: lib.defaultInstructionsNote ?? "",
    defaultExposeSkillRoot: lib.defaultExposeSkillRoot,
    sourcesPath: lib.sourcesPath ?? "",
    hostId: lib.hostId ?? "",
    original: lib,
  };
}

function scalarLen(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

export function LibrariesTab({
  libraries,
  driftSnapshots,
  primaryHostId,
  onBrowseLibrary,
  onRefresh,
  isFetching,
}: {
  libraries: readonly LibraryDto[];
  driftSnapshots: readonly DriftSnapshotDto[];
  primaryHostId: string | null;
  onBrowseLibrary: (libraryId: string) => void;
  onRefresh: () => void;
  isFetching: boolean;
}) {
  const rpc = useRpc<typeof skillCribRpc>();
  const upsertMutation = experimental_useRpcMutation({
    contract: skillCribRpc,
    method: "library_upsert",
  });
  const removeMutation = experimental_useRpcMutation({
    contract: skillCribRpc,
    method: "library_remove",
  });
  const importMutation = experimental_useRpcMutation({
    contract: skillCribRpc,
    method: "library_import_discovered",
  });

  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<LibraryFormState>(emptyForm);
  const [formError, setFormError] = useState<string | null>(null);

  const [discoverOpen, setDiscoverOpen] = useState(false);
  const [discoverLoading, setDiscoverLoading] = useState(false);
  const [discoverInfo, setDiscoverInfo] = useState<{
    configPath: string;
    exists: boolean;
    error: string | null;
    discovered: DiscoveredLibraryDto[];
  } | null>(null);
  const [selectedPaths, setSelectedPaths] = useState<Record<string, boolean>>({});

  const [forceRemoveTarget, setForceRemoveTarget] = useState<{
    library: LibraryDto;
    reason: string;
  } | null>(null);

  const [opRunning, setOpRunning] = useState<string | null>(null);
  const [lastOp, setLastOp] = useState<{ label: string; result: OneShotDto } | null>(null);
  const [lastDoctor, setLastDoctor] = useState<{ label: string; report: SmartDoctorDto } | null>(
    null,
  );
  const [pruneConfirmOpen, setPruneConfirmOpen] = useState(false);
  const [expandedDrift, setExpandedDrift] = useState<Record<string, boolean>>({});
  const [editScopeSuggestions, setEditScopeSuggestions] = useState<string[]>([]);

  const driftByLibraryId = useMemo(() => {
    const map = new Map<string, DriftSnapshotDto>();
    for (const snap of driftSnapshots) {
      map.set(snap.libraryId, snap);
    }
    return map;
  }, [driftSnapshots]);

  const librariesWithSources = useMemo(
    () => libraries.filter((lib) => Boolean(lib.sourcesPath)),
    [libraries],
  );

  useEffect(() => {
    if (!formOpen || form.mode !== "edit" || !form.id) {
      setEditScopeSuggestions([]);
      return;
    }
    let active = true;
    void rpc
      .call("skills_catalog", { libraryId: form.id, scopes: null })
      .then((res) => {
        if (!active) return;
        setEditScopeSuggestions(res.scopePrefixes);
      })
      .catch(() => {
        if (!active) return;
        setEditScopeSuggestions([]);
      });
    return () => {
      active = false;
    };
  }, [rpc, formOpen, form.mode, form.id]);

  function toggleEditScopeSuggestion(prefix: string) {
    setForm((prev) => {
      const current = parseTokenList(prev.defaultScopes);
      const next = current.includes(prefix)
        ? current.filter((item) => item !== prefix)
        : [...current, prefix];
      return { ...prev, defaultScopes: next.join(", ") };
    });
  }

  async function runSmartDoctorOp(
    key: string,
    label: string,
    libraryId: string | null,
    prune = false,
  ) {
    setOpRunning(key);
    try {
      const report = await rpc.call("ops_doctor_smart", { libraryId, prune });
      setLastDoctor({ label, report });
      setLastOp(null);
      if (report.timedOut) {
        toast.warning(`${label} timed out after 60s.`);
      } else if (report.healthy) {
        toast.success(`${label}: healthy`);
      } else {
        toast.warning(`${label}: issues found (exit ${report.exitCode})`);
      }
    } catch (error) {
      experimental_showErrorToast({
        error,
        fallbackMessage: `${label} failed`,
      });
    } finally {
      setOpRunning(null);
    }
  }

  async function runCheckAllDrift() {
    setOpRunning("drift:all");
    try {
      const res = await rpc.call("drift_check_now", { libraryId: null });
      const driftedCount = res.checked.filter((s) => s.status === "drift").length;
      const errorCount = res.checked.filter((s) => s.status === "error").length + res.failed.length;
      if (res.checked.length === 0 && res.failed.length === 0) {
        toast.info("No registered libraries have sourcesPath configured.");
      } else if (errorCount > 0) {
        const failedDetail =
          res.failed.length > 0 ? ` (${res.failed.map((f) => f.libraryId).join(", ")} failed)` : "";
        toast.warning(
          `Checked ${res.checked.length} library(ies): ${driftedCount} drifted, ${errorCount} error(s)${failedDetail}.`,
        );
      } else if (driftedCount > 0) {
        toast.warning(
          `Checked ${res.checked.length} library(ies): ${driftedCount} with upstream drift.`,
        );
      } else {
        toast.success(`Checked ${res.checked.length} library(ies): all up-to-date.`);
      }
    } catch (error) {
      experimental_showErrorToast({
        error,
        fallbackMessage: "Failed to check upstream drift",
      });
    } finally {
      setOpRunning(null);
    }
  }

  function openAdd() {
    setForm(emptyForm());
    setFormError(null);
    setFormOpen(true);
  }

  function openEdit(lib: LibraryDto) {
    setForm(formFromLibrary(lib));
    setFormError(null);
    setFormOpen(true);
  }

  async function openDiscover() {
    setDiscoverOpen(true);
    setDiscoverLoading(true);
    try {
      const res = await rpc.call("library_discover", {});
      setDiscoverInfo({
        configPath: res.configPath,
        exists: res.exists,
        error: res.error,
        discovered: res.discovered,
      });
      const initial: Record<string, boolean> = {};
      for (const item of res.discovered) {
        if (!item.registeredAs) {
          initial[item.path] = true;
        }
      }
      setSelectedPaths(initial);
    } catch (error) {
      experimental_showErrorToast({
        error,
        fallbackMessage: "Failed to inspect skill-crib config.json",
      });
    } finally {
      setDiscoverLoading(false);
    }
  }

  async function handleImportSelected() {
    const paths = Object.entries(selectedPaths)
      .filter(([, checked]) => checked)
      .map(([path]) => path);
    if (paths.length === 0) {
      toast.info("Select at least one unregistered library to import.");
      return;
    }
    try {
      const res = await importMutation.mutate({ paths });
      toast.success(`Imported ${res.imported.length} library(ies).`);
      setDiscoverOpen(false);
    } catch (error) {
      experimental_showErrorToast({
        error,
        fallbackMessage: "Failed to import discovered libraries",
      });
    }
  }

  async function handleSaveLibrary() {
    setFormError(null);
    const id = form.id.trim();
    const path = form.path.trim();
    if (!id) {
      setFormError("Library ID is required (lowercase letters, digits, hyphens, underscores).");
      return;
    }
    if (!path) {
      setFormError("Absolute library directory path on the BB server host is required.");
      return;
    }

    const scopesList = parseTokenList(form.defaultScopes);
    const lexiconsList = parseTokenList(form.defaultLexicons);
    const trimmedDesc = form.description.trim();
    const trimmedAliases = form.defaultAliases.trim();
    const trimmedNote = form.defaultInstructionsNote.trim();
    const trimmedSources = form.sourcesPath.trim();
    const trimmedHost = form.hostId.trim();

    if (trimmedNote && scalarLen(trimmedNote) > MAX_NOTE_CHARS) {
      setFormError(`Instructions note must be at most ${MAX_NOTE_CHARS} characters.`);
      return;
    }

    try {
      const payload: {
        id: string;
        path: string;
        description?: string | null;
        defaultScopes?: string[] | null;
        defaultAliases?: string | null;
        defaultLexicons?: string[] | null;
        defaultInstructionsNote?: string | null;
        defaultExposeSkillRoot?: boolean;
        sourcesPath?: string | null;
        hostId?: string | null;
      } = { id, path };

      if (trimmedDesc) payload.description = trimmedDesc;
      else if (form.mode === "edit") payload.description = null;

      if (scopesList.length > 0) payload.defaultScopes = scopesList;
      else if (form.mode === "edit") payload.defaultScopes = null;

      if (trimmedAliases) payload.defaultAliases = trimmedAliases;
      else if (form.mode === "edit") payload.defaultAliases = null;

      if (lexiconsList.length > 0) payload.defaultLexicons = lexiconsList;
      else if (form.mode === "edit") payload.defaultLexicons = null;

      if (trimmedNote) payload.defaultInstructionsNote = trimmedNote;
      else if (form.mode === "edit") payload.defaultInstructionsNote = null;

      if (form.defaultExposeSkillRoot || form.mode === "edit") {
        payload.defaultExposeSkillRoot = form.defaultExposeSkillRoot;
      }

      if (trimmedSources) payload.sourcesPath = trimmedSources;
      else if (form.mode === "edit") payload.sourcesPath = null;

      if (trimmedHost) payload.hostId = trimmedHost;
      else if (form.mode === "edit") payload.hostId = null;

      const res = await upsertMutation.mutate(payload);
      toast.success(
        res.action === "added"
          ? `Added library ${res.library.id}`
          : `Updated library ${res.library.id}`,
      );
      setFormOpen(false);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setFormError(msg);
      experimental_showErrorToast({
        error,
        fallbackMessage: "Could not save library",
      });
    }
  }

  async function handleRemove(lib: LibraryDto, force = false) {
    try {
      const res = await removeMutation.mutate({ id: lib.id, force });
      toast.success(
        res.cleanedCount > 0
          ? `Removed ${lib.id} and cleaned ${res.cleanedCount} binding(s)`
          : `Removed library ${lib.id}`,
      );
      setForceRemoveTarget(null);
    } catch (error) {
      if (
        !force &&
        error instanceof experimental_PluginRpcCallError &&
        error.code === "conflict"
      ) {
        setForceRemoveTarget({ library: lib, reason: error.message });
        return;
      }
      experimental_showErrorToast({
        error,
        fallbackMessage: `Failed to remove library ${lib.id}`,
      });
    }
  }

  async function runOp(
    key: string,
    label: string,
    fn: () => Promise<OneShotDto>,
  ) {
    setOpRunning(key);
    try {
      const result = await fn();
      setLastOp({ label, result });
      if (result.timedOut) {
        const limitLabel = result.command === "check" ? "its timeout" : "60s";
        toast.warning(`${label} timed out after ${limitLabel} — run via \`bb skill-crib\` CLI for longer jobs.`);
      } else if (result.exitCode === 0) {
        toast.success(`${label} completed (exit 0)`);
      } else if (result.status === "drift") {
        toast.warning(`${label}: upstream drift detected (exit 3)`);
      } else {
        toast.warning(`${label} exited with code ${result.exitCode} (${result.status})`);
      }
    } catch (error) {
      experimental_showErrorToast({
        error,
        fallbackMessage: `${label} failed`,
      });
    } finally {
      setOpRunning(null);
    }
  }

  const noteLen = scalarLen(form.defaultInstructionsNote.trim());

  return (
    <div className="sc-stack">
      <div className="sc-bar">
        <div className="sc-bar-group">
          <span className="sc-subtle">
            Libraries live on the BB server host
            {primaryHostId ? ` (${primaryHostId})` : ""}.
          </span>
        </div>
        <div className="sc-bar-group">
          <button type="button" className="sc-btn sc-btn-primary" onClick={openAdd}>
            <HostIcon name="Plus" className="w-3.5 h-3.5" />
            Add library
          </button>
          <button type="button" className="sc-btn" onClick={openDiscover}>
            <HostIcon name="Search" className="w-3.5 h-3.5" />
            Discover config.json
          </button>
          <button
            type="button"
            className="sc-btn"
            disabled={opRunning !== null}
            onClick={() => void runSmartDoctorOp("doctor:global", "Global doctor", null, false)}
          >
            {opRunning === "doctor:global" ? "Running…" : "Global doctor"}
          </button>
          <button
            type="button"
            className="sc-btn"
            disabled={opRunning !== null}
            onClick={() => setPruneConfirmOpen(true)}
          >
            {opRunning === "doctor:prune" ? "Pruning…" : "Prune state"}
          </button>
          <button
            type="button"
            className="sc-btn"
            disabled={opRunning !== null || librariesWithSources.length === 0}
            title={
              librariesWithSources.length > 0
                ? `Check upstream drift for ${librariesWithSources.length} library(ies) with sources.json`
                : "Configure sourcesPath on at least one library first"
            }
            onClick={() => void runCheckAllDrift()}
          >
            {opRunning === "drift:all" ? "Checking…" : "Check all"}
          </button>
          <button
            type="button"
            className="sc-btn sc-btn-ghost"
            onClick={onRefresh}
            disabled={isFetching}
            title="Refresh"
            aria-label="Refresh"
          >
            <HostIcon name="RotateCcw" className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {libraries.length === 0 ? (
        <EmptyCard
          icon="skill-crib/mark"
          title="No skill libraries registered"
          description="Register a local skill-crib directory on the BB server host, or import existing libraries from ~/.skill-crib/config.json."
          actions={
            <>
              <button type="button" className="sc-btn sc-btn-primary" onClick={openAdd}>
                Add library
              </button>
              <button type="button" className="sc-btn" onClick={openDiscover}>
                Discover config.json
              </button>
            </>
          }
        />
      ) : (
        <div className="sc-stack">
          {libraries.map((lib) => {
            const drift = driftByLibraryId.get(lib.id) ?? null;
            const driftedSources = drift
              ? drift.sources.filter((s) => s.status === "drift" || s.status === "not-imported")
              : [];
            const isDriftExpanded = Boolean(expandedDrift[lib.id]);
            return (
              <div key={lib.id} className="sc-card">
                <div className="sc-card-head">
                  <div className="sc-stack" style={{ gap: 4 }}>
                    <div className="sc-row">
                      <h3 className="sc-card-title">{lib.id}</h3>
                      <Badge tone={lib.existsOnDisk ? "ok" : "danger"}>
                        {lib.existsOnDisk ? "on disk" : "missing"}
                      </Badge>
                      <Badge tone={lib.bindingCount > 0 ? "accent" : "neutral"}>
                        {lib.bindingCount} {lib.bindingCount === 1 ? "binding" : "bindings"}
                      </Badge>
                      {lib.defaultExposeSkillRoot ? (
                        <Badge tone="warn">root default</Badge>
                      ) : null}
                      {drift ? (
                        <Badge
                          tone={
                            drift.status === "up-to-date"
                              ? "ok"
                              : drift.status === "drift"
                                ? "warn"
                                : "danger"
                          }
                        >
                          {drift.status === "up-to-date"
                            ? `up-to-date · ${formatRelativeAge(drift.checkedAt)}`
                            : drift.status === "drift"
                              ? `${driftedSources.length || "?"} drifted · ${formatRelativeAge(drift.checkedAt)}`
                              : `check error · ${formatRelativeAge(drift.checkedAt)}`}
                        </Badge>
                      ) : null}
                      {lib.hostId ? <Badge>{lib.hostId}</Badge> : null}
                    </div>
                    <div className="sc-mono sc-subtle">{lib.path}</div>
                    {lib.description ? <div className="sc-subtle">{lib.description}</div> : null}
                  </div>

                  <div className="sc-bar-group">
                    <button
                      type="button"
                      className="sc-btn sc-btn-sm"
                      onClick={() => onBrowseLibrary(lib.id)}
                    >
                      Explore
                    </button>
                    <button
                      type="button"
                      className="sc-btn sc-btn-sm"
                      onClick={() => openEdit(lib)}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      className="sc-btn sc-btn-sm"
                      disabled={opRunning !== null}
                      onClick={() =>
                        void runOp(`index:${lib.id}`, `Index ${lib.id}`, () =>
                          rpc.call("ops_index", { libraryId: lib.id }),
                        )
                      }
                    >
                      {opRunning === `index:${lib.id}` ? "Indexing…" : "Index"}
                    </button>
                    <button
                      type="button"
                      className="sc-btn sc-btn-sm"
                      disabled={opRunning !== null}
                      onClick={() =>
                        void runSmartDoctorOp(`doctor:${lib.id}`, `Doctor ${lib.id}`, lib.id, false)
                      }
                    >
                      {opRunning === `doctor:${lib.id}` ? "Running…" : "Doctor"}
                    </button>
                    <button
                      type="button"
                      className="sc-btn sc-btn-sm"
                      disabled={opRunning !== null || !lib.sourcesPath}
                      title={
                        lib.sourcesPath
                          ? `Check drift against ${lib.sourcesPath}`
                          : "Set sourcesPath on this library to run check"
                      }
                      onClick={() =>
                        void runOp(`check:${lib.id}`, `Check ${lib.id}`, () =>
                          rpc.call("ops_check", { libraryId: lib.id }),
                        )
                      }
                    >
                      {opRunning === `check:${lib.id}` ? "Checking…" : "Check"}
                    </button>
                    <button
                      type="button"
                      className="sc-btn sc-btn-sm sc-btn-danger"
                      disabled={removeMutation.isPending}
                      onClick={() => void handleRemove(lib, false)}
                    >
                      Remove
                    </button>
                  </div>
                </div>

                {(lib.defaultScopes ||
                  lib.defaultAliases ||
                  lib.defaultLexicons.length > 0 ||
                  lib.defaultInstructionsNote ||
                  lib.sourcesPath) && (
                  <div className="sc-kv">
                    {lib.defaultScopes ? (
                      <>
                        <span className="sc-kv-label">Default scopes</span>
                        <span className="sc-mono">{lib.defaultScopes.join(", ")}</span>
                      </>
                    ) : null}
                    {lib.defaultAliases ? (
                      <>
                        <span className="sc-kv-label">Default aliases</span>
                        <span className="sc-mono">{lib.defaultAliases}</span>
                      </>
                    ) : null}
                    {lib.defaultLexicons.length > 0 ? (
                      <>
                        <span className="sc-kv-label">Default lexicons</span>
                        <span className="sc-mono">{lib.defaultLexicons.join(", ")}</span>
                      </>
                    ) : null}
                    {lib.sourcesPath ? (
                      <>
                        <span className="sc-kv-label">Sources</span>
                        <span className="sc-mono">{lib.sourcesPath}</span>
                      </>
                    ) : null}
                    {lib.defaultInstructionsNote ? (
                      <>
                        <span className="sc-kv-label">Default note</span>
                        <span>{lib.defaultInstructionsNote}</span>
                      </>
                    ) : null}
                  </div>
                )}

                {drift && (drift.sources.length > 0 || drift.errors.length > 0 || drift.parseError) ? (
                  <div className="sc-stack" style={{ gap: 6 }}>
                    <div className="sc-row">
                      <button
                        type="button"
                        className="sc-btn sc-btn-sm sc-btn-ghost"
                        onClick={() =>
                          setExpandedDrift((prev) => ({ ...prev, [lib.id]: !prev[lib.id] }))
                        }
                      >
                        {isDriftExpanded
                          ? `Hide drift details (${drift.sources.length})`
                          : `Drift details (${drift.sources.length} sources)`}
                      </button>
                      <span className="sc-xs">
                        {drift.durationMs} ms · exit {drift.exitCode}
                      </span>
                    </div>
                    {isDriftExpanded ? (
                      <div className="sc-stack" style={{ gap: 4 }}>
                        {drift.parseError ? (
                          <div className="sc-notice">{drift.parseError}</div>
                        ) : null}
                        {drift.errors.map((err, idx) => (
                          <div key={`err-${idx}`} className="sc-alert">
                            {err}
                          </div>
                        ))}
                        {drift.sources.map((src) => (
                          <div key={src.id} className="sc-row" style={{ gap: 8 }}>
                            <Badge
                              tone={
                                src.status === "up-to-date"
                                  ? "ok"
                                  : src.status === "drift" || src.status === "not-imported"
                                    ? "warn"
                                    : "danger"
                              }
                            >
                              {src.status}
                            </Badge>
                            <span className="sc-mono sc-xs">{src.id}</span>
                            {src.lockedRevision &&
                            src.remoteRevision &&
                            src.lockedRevision !== src.remoteRevision ? (
                              <span className="sc-mono sc-xs">
                                {src.lockedRevision.slice(0, 8)} → {src.remoteRevision.slice(0, 8)}
                              </span>
                            ) : src.lockedRevision ? (
                              <span className="sc-mono sc-xs">
                                @{src.lockedRevision.slice(0, 8)}
                              </span>
                            ) : null}
                            {src.detail ? <span className="sc-xs">{src.detail}</span> : null}
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}

      {lastDoctor ? (
        <div className="sc-card">
          <div className="sc-card-head">
            <div className="sc-row">
              <h3 className="sc-card-title">{lastDoctor.label}</h3>
              <Badge tone={lastDoctor.report.healthy ? "ok" : "danger"}>
                {lastDoctor.report.healthy ? "healthy" : `unhealthy (exit ${lastDoctor.report.exitCode})`}
              </Badge>
              {lastDoctor.report.pruned ? <Badge tone="accent">pruned</Badge> : null}
              {lastDoctor.report.timedOut ? <Badge tone="danger">timed out</Badge> : null}
            </div>
            <button
              type="button"
              className="sc-btn sc-btn-sm sc-btn-ghost"
              onClick={() => setLastDoctor(null)}
            >
              Dismiss
            </button>
          </div>

          <div className="sc-stack" style={{ gap: 6 }}>
            {lastDoctor.report.parseError ? (
              <div className="sc-notice">{lastDoctor.report.parseError}</div>
            ) : null}
            {lastDoctor.report.suppressedFalseStaleCount > 0 ? (
              <div className="sc-xs">
                Suppressed {lastDoctor.report.suppressedFalseStaleCount} false global index-stale
                notice(s) verified healthy with each library&apos;s default aliases/lexicons.
              </div>
            ) : null}
            {lastDoctor.report.stateRootFindings.length > 0 ? (
              <div className="sc-stack" style={{ gap: 4 }}>
                <span className="sc-label">
                  {lastDoctor.report.healthy ? "State root notes" : "State root findings"}
                </span>
                {lastDoctor.report.stateRootFindings.map((item, idx) => (
                  <div
                    key={`sr-${idx}`}
                    className={lastDoctor.report.healthy ? "sc-notice sc-mono" : "sc-alert sc-mono"}
                  >
                    {item}
                  </div>
                ))}
              </div>
            ) : null}
            {lastDoctor.report.stateRootInputErrors.map((err, idx) => (
              <div key={`srie-${idx}`} className="sc-alert sc-mono">
                {err}
              </div>
            ))}
            {lastDoctor.report.libraries.map((lr) => (
              <div key={lr.libraryId} className="sc-stack" style={{ gap: 3 }}>
                <div className="sc-row">
                  <strong className="sc-mono">{lr.libraryId}</strong>
                  <Badge tone={lr.healthy ? "ok" : "danger"}>
                    {lr.healthy ? "healthy" : `exit ${lr.exitCode}`}
                  </Badge>
                </div>
                {lr.findings.map((f, idx) => (
                  <div
                    key={`lf-${idx}`}
                    className={lr.healthy ? "sc-notice sc-mono" : "sc-alert sc-mono"}
                  >
                    {f}
                  </div>
                ))}
                {lr.inputErrors.map((e, idx) => (
                  <div key={`lie-${idx}`} className="sc-alert sc-mono">
                    {e}
                  </div>
                ))}
                {lr.parseError ? (
                  <div className="sc-notice">{lr.parseError}</div>
                ) : null}
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {lastOp ? (
        <div className="sc-card">
          <div className="sc-card-head">
            <div className="sc-row">
              <h3 className="sc-card-title">{lastOp.label}</h3>
              <Badge
                tone={
                  lastOp.result.exitCode === 0
                    ? "ok"
                    : lastOp.result.status === "drift"
                      ? "warn"
                      : "danger"
                }
              >
                exit {lastOp.result.exitCode} ({lastOp.result.status})
              </Badge>
              {lastOp.result.timedOut ? (
                <Badge tone="danger">
                  {lastOp.result.command === "check" ? "timed out" : "timed out (60s cap)"}
                </Badge>
              ) : null}
            </div>
            <button
              type="button"
              className="sc-btn sc-btn-sm sc-btn-ghost"
              onClick={() => setLastOp(null)}
            >
              Dismiss
            </button>
          </div>
          {lastOp.result.stdout.trim() ? (
            <pre className="sc-pre">{lastOp.result.stdout.trim()}</pre>
          ) : null}
          {lastOp.result.stderr.trim() ? (
            <pre className="sc-pre">{lastOp.result.stderr.trim()}</pre>
          ) : null}
          {!lastOp.result.stdout.trim() && !lastOp.result.stderr.trim() ? (
            <span className="sc-subtle">Command produced no output.</span>
          ) : null}
        </div>
      ) : null}

      {/* Add / Edit library modal */}
      <ModalDialog
        open={formOpen}
        onOpenChange={setFormOpen}
        title={form.mode === "add" ? "Add skill library" : `Edit library: ${form.id}`}
        description="Configure a local skill-crib directory on the BB server host and its optional defaults."
        footer={
          <>
            <button type="button" className="sc-btn" onClick={() => setFormOpen(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="sc-btn sc-btn-primary"
              disabled={upsertMutation.isPending}
              onClick={() => void handleSaveLibrary()}
            >
              {upsertMutation.isPending ? "Saving…" : "Save library"}
            </button>
          </>
        }
      >
        <div className="sc-stack">
          {formError ? <div className="sc-alert">{formError}</div> : null}

          <div className="sc-grid-2">
            <label className="sc-field">
              <span className="sc-label">Library ID</span>
              <input
                className="sc-input sc-mono"
                value={form.id}
                disabled={form.mode === "edit"}
                placeholder="my-skills"
                onChange={(e) => setForm((prev) => ({ ...prev, id: e.target.value }))}
              />
            </label>

            <label className="sc-field">
              <span className="sc-label">Host ID (optional)</span>
              <input
                className="sc-input sc-mono"
                value={form.hostId}
                placeholder={primaryHostId ?? "defaults to primary server host"}
                onChange={(e) => setForm((prev) => ({ ...prev, hostId: e.target.value }))}
              />
            </label>
          </div>

          <label className="sc-field">
            <span className="sc-label">Absolute directory path</span>
            <input
              className="sc-input sc-mono"
              value={form.path}
              placeholder="/path/to/skill-library"
              onChange={(e) => setForm((prev) => ({ ...prev, path: e.target.value }))}
            />
          </label>

          <label className="sc-field">
            <span className="sc-label">Description (optional)</span>
            <input
              className="sc-input"
              value={form.description}
              placeholder="Short summary shown in UI"
              onChange={(e) => setForm((prev) => ({ ...prev, description: e.target.value }))}
            />
          </label>

          <div className="sc-grid-2">
            <label className="sc-field">
              <span className="sc-label">Default scopes (comma-separated)</span>
              <input
                className="sc-input sc-mono"
                value={form.defaultScopes}
                placeholder="core, frontend/react"
                onChange={(e) => setForm((prev) => ({ ...prev, defaultScopes: e.target.value }))}
              />
            </label>

            <label className="sc-field">
              <span className="sc-label">Default lexicons (comma-separated)</span>
              <input
                className="sc-input sc-mono"
                value={form.defaultLexicons}
                placeholder="ru, /path/to/custom.json"
                onChange={(e) => setForm((prev) => ({ ...prev, defaultLexicons: e.target.value }))}
              />
            </label>
          </div>

          {form.mode === "edit" && editScopeSuggestions.length > 0 ? (
            <div className="sc-field">
              <span className="sc-xs">Available scope prefixes in {form.id}</span>
              <div className="sc-outline-chips">
                {editScopeSuggestions.map((prefix) => {
                  const active = parseTokenList(form.defaultScopes).includes(prefix);
                  return (
                    <button
                      key={prefix}
                      type="button"
                      className={active ? "sc-chip sc-chip-active" : "sc-chip"}
                      onClick={() => toggleEditScopeSuggestion(prefix)}
                    >
                      <span className="sc-mono">{prefix}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          <div className="sc-grid-2">
            <label className="sc-field">
              <span className="sc-label">Default aliases.json path (optional)</span>
              <input
                className="sc-input sc-mono"
                value={form.defaultAliases}
                placeholder="/path/to/aliases.json"
                onChange={(e) => setForm((prev) => ({ ...prev, defaultAliases: e.target.value }))}
              />
            </label>

            <label className="sc-field">
              <span className="sc-label">sources.json path (for check)</span>
              <input
                className="sc-input sc-mono"
                value={form.sourcesPath}
                placeholder="/path/to/sources.json"
                onChange={(e) => setForm((prev) => ({ ...prev, sourcesPath: e.target.value }))}
              />
            </label>
          </div>

          <label className="sc-field">
            <span className="sc-label">
              <span>Default instructions note (optional, single-line)</span>
              <span className="sc-xs">
                {noteLen}/{MAX_NOTE_CHARS}
              </span>
            </span>
            <input
              className="sc-input"
              value={form.defaultInstructionsNote}
              placeholder="Short guidance appended to bound session prompts"
              onChange={(e) =>
                setForm((prev) => ({ ...prev, defaultInstructionsNote: e.target.value }))
              }
            />
          </label>

          <label className="sc-check">
            <input
              type="checkbox"
              checked={form.defaultExposeSkillRoot}
              onChange={(e) =>
                setForm((prev) => ({ ...prev, defaultExposeSkillRoot: e.target.checked }))
              }
            />
            <span>
              Enable <code>--expose-skill-root</code> by default (direct local path on same host, or
              lazily mirrored to remote hosts via <code>bb.host</code> when remote mirroring is
              enabled)
            </span>
          </label>
        </div>
      </ModalDialog>

      {/* Discover config.json modal */}
      <ModalDialog
        open={discoverOpen}
        onOpenChange={setDiscoverOpen}
        title="Discover libraries from skill-crib config.json"
        description={
          discoverInfo
            ? `Read-only inspection of ${discoverInfo.configPath}`
            : "Scanning skill-crib state directory…"
        }
        footer={
          <>
            <button type="button" className="sc-btn" onClick={() => setDiscoverOpen(false)}>
              Close
            </button>
            <button
              type="button"
              className="sc-btn sc-btn-primary"
              disabled={
                discoverLoading ||
                importMutation.isPending ||
                !discoverInfo ||
                discoverInfo.discovered.every((d) => d.registeredAs !== null)
              }
              onClick={() => void handleImportSelected()}
            >
              {importMutation.isPending ? "Importing…" : "Import selected"}
            </button>
          </>
        }
      >
        {discoverLoading ? (
          <div className="sc-subtle">Reading skill-crib config.json…</div>
        ) : discoverInfo?.error ? (
          <div className="sc-alert">{discoverInfo.error}</div>
        ) : !discoverInfo?.exists ? (
          <div className="sc-subtle">No config.json file found at {discoverInfo?.configPath}.</div>
        ) : discoverInfo.discovered.length === 0 ? (
          <div className="sc-subtle">No libraries listed in {discoverInfo.configPath}.</div>
        ) : (
          <div className="sc-stack">
            {discoverInfo.discovered.map((item) => (
              <label key={item.path} className="sc-card" style={{ padding: "8px 10px" }}>
                <div className="sc-row" style={{ justifyContent: "space-between" }}>
                  <span className="sc-check">
                    <input
                      type="checkbox"
                      disabled={item.registeredAs !== null}
                      checked={Boolean(selectedPaths[item.path])}
                      onChange={(e) =>
                        setSelectedPaths((prev) => ({ ...prev, [item.path]: e.target.checked }))
                      }
                    />
                    <strong>{item.suggestedId}</strong>
                  </span>
                  <div className="sc-row">
                    <Badge tone={item.existsOnDisk ? "ok" : "danger"}>
                      {item.existsOnDisk ? "on disk" : "missing"}
                    </Badge>
                    {item.registeredAs ? (
                      <Badge tone="accent">registered as {item.registeredAs}</Badge>
                    ) : (
                      <Badge>new</Badge>
                    )}
                  </div>
                </div>
                <div className="sc-mono sc-xs">{item.path}</div>
              </label>
            ))}
          </div>
        )}
      </ModalDialog>

      {/* Prune state confirmation modal */}
      <ModalDialog
        open={pruneConfirmOpen}
        onOpenChange={setPruneConfirmOpen}
        title="Prune skill-crib state root?"
        description="Runs `skill-crib doctor --prune --json` to remove eligible residue (orphaned library state and stale locks) under ~/.skill-crib without touching your skill libraries."
        footer={
          <>
            <button
              type="button"
              className="sc-btn"
              onClick={() => setPruneConfirmOpen(false)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="sc-btn sc-btn-primary"
              disabled={opRunning !== null}
              onClick={() => {
                setPruneConfirmOpen(false);
                void runSmartDoctorOp("doctor:prune", "Global doctor --prune", null, true);
              }}
            >
              Prune state
            </button>
          </>
        }
      >
        <div className="sc-subtle">
          Registered libraries that still exist on disk are never pruned.
        </div>
      </ModalDialog>

      {/* Force remove confirmation modal */}
      <ModalDialog
        open={forceRemoveTarget !== null}
        onOpenChange={(open) => {
          if (!open) setForceRemoveTarget(null);
        }}
        title={
          forceRemoveTarget
            ? `Force remove library "${forceRemoveTarget.library.id}"?`
            : "Remove library"
        }
        description="This library is still referenced by active bindings."
        footer={
          <>
            <button type="button" className="sc-btn" onClick={() => setForceRemoveTarget(null)}>
              Cancel
            </button>
            <button
              type="button"
              className="sc-btn sc-btn-danger"
              disabled={removeMutation.isPending || !forceRemoveTarget}
              onClick={() => {
                if (forceRemoveTarget) {
                  void handleRemove(forceRemoveTarget.library, true);
                }
              }}
            >
              {removeMutation.isPending ? "Removing…" : "Force remove & clean bindings"}
            </button>
          </>
        }
      >
        {forceRemoveTarget ? <div className="sc-alert">{forceRemoveTarget.reason}</div> : null}
      </ModalDialog>
    </div>
  );
}
