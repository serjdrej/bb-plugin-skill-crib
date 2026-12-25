import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  Markdown,
  experimental_Icon as HostIcon,
  experimental_SourceCode as SourceCode,
  experimental_showErrorToast,
  experimental_useRpcMutation,
  experimental_useRpcQuery,
  experimental_useTabVisible,
  experimental_useThread,
  useBbNavigate,
  useComposer,
  useRpc,
  type ExperimentalThreadActionTabProps,
} from "@get-bb/plugin-sdk/app";
import {
  SKILL_MENTION_PROVIDER_ID,
  encodeSkillMentionItemId,
} from "../src/mention-id.js";
import {
  skillCribRpc,
  type SkillResourceEntryDto,
  type SkillSearchHitDto,
} from "../src/rpc-contract.js";
import {
  Badge,
  EmptyCard,
  SelectField,
  extractOutlineLines,
  formatBytes,
  isMarkdownPath,
  parseTokenList,
} from "./primitives.js";

const EMPTY_OVERVIEW_INPUT = {} as const;
type ReadMode = "auto" | "outline" | "full";

interface LoadedSkill {
  libraryId: string;
  id: string;
  name: string;
  content: string;
  skillBytes: number;
  resources: SkillResourceEntryDto[] | null;
  mode: ReadMode;
  section: string | null;
}

export default function ThreadSkillsTab({ threadId }: ExperimentalThreadActionTabProps) {
  const isVisible = experimental_useTabVisible();
  const threadState = experimental_useThread(threadId);
  const composer = useComposer();
  const navigate = useBbNavigate();
  const rpc = useRpc<typeof skillCribRpc>();

  const projectId = threadState.status === "ready" ? threadState.thread.projectId : null;
  const resolveInput = useMemo(() => ({ threadId, projectId }), [threadId, projectId]);

  const resolvedQuery = experimental_useRpcQuery({
    contract: skillCribRpc,
    method: "binding_resolve",
    input: resolveInput,
    enabled: isVisible && threadState.status !== "loading",
  });

  const overviewQuery = experimental_useRpcQuery({
    contract: skillCribRpc,
    method: "overview",
    input: EMPTY_OVERVIEW_INPUT,
    enabled: isVisible,
  });

  const bindMutation = experimental_useRpcMutation({
    contract: skillCribRpc,
    method: "binding_bind",
  });
  const unbindMutation = experimental_useRpcMutation({
    contract: skillCribRpc,
    method: "binding_unbind",
  });

  const resolved = resolvedQuery.data;
  const allLibraries = overviewQuery.data?.libraries ?? [];

  // Libraries searchable in this tab: bound libraries when bound, none when disabled or all bound libraries are missing, all registered libraries when unbound.
  const searchableLibraries = useMemo(() => {
    if (resolved?.disabled) return [];
    if (resolved && resolved.entries.length > 0) {
      return resolved.entries.map((e) => ({
        id: e.libraryId,
        scopes: e.scopes,
      }));
    }
    if (resolved && resolved.missingLibraryIds.length > 0) {
      return [];
    }
    return allLibraries.map((l) => ({
      id: l.id,
      scopes: l.defaultScopes,
    }));
  }, [resolved, allLibraries]);

  const [selectedLibraryId, setSelectedLibraryId] = useState("");
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [hits, setHits] = useState<SkillSearchHitDto[]>([]);
  const [hasSearched, setHasSearched] = useState(false);

  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogSkills, setCatalogSkills] = useState<SkillSearchHitDto[]>([]);
  const [catalogDegradedReason, setCatalogDegradedReason] = useState<string | null>(null);

  const [loadingSkill, setLoadingSkill] = useState(false);
  const [loadedSkill, setLoadedSkill] = useState<LoadedSkill | null>(null);
  const [loadingResource, setLoadingResource] = useState(false);
  const [loadedResource, setLoadedResource] = useState<{
    relativePath: string;
    content: string;
  } | null>(null);

  const [overrideOpen, setOverrideOpen] = useState(false);
  const [overrideLibraryId, setOverrideLibraryId] = useState("");
  const [overrideScopesText, setOverrideScopesText] = useState("");

  const catalogSeq = useRef(0);
  const searchSeq = useRef(0);
  const readSeq = useRef(0);
  const resourceSeq = useRef(0);

  const activeLibrarySummary = searchableLibraries.find((l) => l.id === selectedLibraryId);
  const activeScopesKey = (activeLibrarySummary?.scopes ?? []).join("\0");

  useEffect(() => {
    catalogSeq.current += 1;
    searchSeq.current += 1;
    readSeq.current += 1;
    resourceSeq.current += 1;
    setHits([]);
    setCatalogSkills([]);
    setCatalogDegradedReason(null);
    setSearchError(null);
    setHasSearched(false);
    setLoadedSkill(null);
    setLoadedResource(null);
    setLoadingSkill(false);
    setLoadingResource(false);
  }, [threadId]);

  useEffect(() => {
    if (searchableLibraries.length === 0) {
      setSelectedLibraryId("");
      return;
    }
    if (!searchableLibraries.some((l) => l.id === selectedLibraryId)) {
      setSelectedLibraryId(searchableLibraries[0]!.id);
    }
  }, [searchableLibraries, selectedLibraryId]);

  useEffect(() => {
    if (allLibraries.length === 0) {
      setOverrideLibraryId("");
      return;
    }
    if (!allLibraries.some((l) => l.id === overrideLibraryId)) {
      setOverrideLibraryId(selectedLibraryId || allLibraries[0]!.id);
    }
  }, [allLibraries, overrideLibraryId, selectedLibraryId]);

  async function runSearch(searchText: string) {
    if (!selectedLibraryId || resolved?.disabled) return;
    const trimmed = searchText.trim();
    if (!trimmed) {
      searchSeq.current += 1;
      setSearching(false);
      setHits([]);
      setSearchError(null);
      setHasSearched(false);
      return;
    }
    const seq = ++searchSeq.current;
    setSearching(true);
    setSearchError(null);
    try {
      const res = await rpc.call("skills_search", {
        libraryId: selectedLibraryId,
        query: trimmed,
        limit: 15,
        threadId,
        projectId,
      });
      if (seq !== searchSeq.current) return;
      setHits(res.skills);
      setSearchError(res.error);
      setHasSearched(true);
    } catch (error) {
      if (seq !== searchSeq.current) return;
      setSearchError(error instanceof Error ? error.message : String(error));
      setHits([]);
      setHasSearched(true);
    } finally {
      if (seq === searchSeq.current) setSearching(false);
    }
  }

  useEffect(() => {
    if (!isVisible || !selectedLibraryId || resolved?.disabled) return;
    const seq = ++catalogSeq.current;
    setCatalogLoading(true);
    setCatalogSkills([]);
    setCatalogDegradedReason(null);
    void rpc
      .call("skills_catalog", {
        libraryId: selectedLibraryId,
        threadId,
        projectId,
      })
      .then((res) => {
        if (seq !== catalogSeq.current) return;
        setCatalogSkills(res.skills);
        setCatalogDegradedReason(res.degradedReason);
      })
      .catch((error) => {
        if (seq !== catalogSeq.current) return;
        setCatalogSkills([]);
        setCatalogDegradedReason(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (seq === catalogSeq.current) setCatalogLoading(false);
      });
  }, [
    rpc,
    isVisible,
    selectedLibraryId,
    activeScopesKey,
    resolved?.disabled,
    resolved?.source,
    threadId,
    projectId,
  ]);

  useEffect(() => {
    if (!isVisible || !selectedLibraryId || resolved?.disabled) return;
    const trimmed = query.trim();
    if (!trimmed) {
      searchSeq.current += 1;
      setSearching(false);
      setHits([]);
      setSearchError(null);
      setHasSearched(false);
      return;
    }
    const timer = setTimeout(() => {
      void runSearch(trimmed);
    }, 250);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    isVisible,
    selectedLibraryId,
    activeScopesKey,
    query,
    resolved?.disabled,
    resolved?.source,
    threadId,
    projectId,
  ]);

  async function openSkill(
    skillId: string,
    name: string,
    mode: ReadMode,
    section: string | null,
  ) {
    if (!selectedLibraryId) return;
    const seq = ++readSeq.current;
    resourceSeq.current += 1;
    setLoadingSkill(true);
    setLoadedResource(null);
    setLoadingResource(false);
    try {
      const res = await rpc.call("skills_read", {
        libraryId: selectedLibraryId,
        skillId,
        ...(section ? { section } : { mode }),
        threadId,
        projectId,
      });
      if (seq !== readSeq.current) return;
      setLoadedSkill({
        libraryId: selectedLibraryId,
        id: res.id,
        name,
        content: res.content,
        skillBytes: res.skillBytes,
        resources: res.resources,
        mode,
        section,
      });
    } catch (error) {
      if (seq !== readSeq.current) return;
      experimental_showErrorToast({
        error,
        fallbackMessage: `Failed to read skill ${skillId}`,
      });
    } finally {
      if (seq === readSeq.current) setLoadingSkill(false);
    }
  }

  async function openResource(relativePath: string) {
    if (!loadedSkill) return;
    const seq = ++resourceSeq.current;
    setLoadingResource(true);
    try {
      const res = await rpc.call("skills_read_resource", {
        libraryId: loadedSkill.libraryId,
        skillId: loadedSkill.id,
        relativePath,
        threadId,
        projectId,
      });
      if (seq !== resourceSeq.current) return;
      setLoadedResource({ relativePath: res.relativePath, content: res.content });
    } catch (error) {
      if (seq !== resourceSeq.current) return;
      experimental_showErrorToast({
        error,
        fallbackMessage: `Failed to read resource ${relativePath}`,
      });
    } finally {
      if (seq === resourceSeq.current) setLoadingResource(false);
    }
  }

  function insertMentionIntoComposer(libraryId: string, skillId: string, label: string) {
    const itemId = encodeSkillMentionItemId({ kind: "thread", threadId }, libraryId, skillId);
    const pillLabel = label || skillId;
    try {
      composer.insert(
        [
          {
            provider: SKILL_MENTION_PROVIDER_ID,
            id: itemId,
            label: pillLabel,
          },
          " ",
        ],
        { at: "end" },
      );
      toast.success(`Inserted @${pillLabel} into draft`);
    } catch (error) {
      experimental_showErrorToast({
        error,
        fallbackMessage: "Could not insert @skill mention into composer",
      });
    }
  }

  async function handleDisableThread() {
    try {
      await bindMutation.mutate({
        targetKind: "thread",
        targetId: threadId,
        disable: true,
      });
      setLoadedSkill(null);
      setHits([]);
      toast.success("Disabled skills for this thread");
    } catch (error) {
      experimental_showErrorToast({
        error,
        fallbackMessage: "Failed to disable skills for this thread",
      });
    }
  }

  async function handleClearThreadOverride() {
    try {
      await unbindMutation.mutate({
        targetKind: "thread",
        targetId: threadId,
        library: null,
      });
      toast.success("Removed thread override");
    } catch (error) {
      experimental_showErrorToast({
        error,
        fallbackMessage: "Failed to remove thread override",
      });
    }
  }

  function prefillOverrideScopes(libraryId: string) {
    const threadEntry = resolved?.threadBinding?.entries.find((e) => e.library === libraryId);
    if (threadEntry) {
      setOverrideScopesText(
        threadEntry.scopesMode === "override" && threadEntry.scopes
          ? threadEntry.scopes.join(", ")
          : "",
      );
      return;
    }
    const resolvedEntry = resolved?.entries.find((e) => e.libraryId === libraryId);
    setOverrideScopesText(resolvedEntry?.scopes ? resolvedEntry.scopes.join(", ") : "");
  }

  async function handleSaveOverride() {
    if (!overrideLibraryId) {
      toast.error("Select a library for the thread override.");
      return;
    }
    const parsedScopes = parseTokenList(overrideScopesText);
    const existingThread = resolved?.threadBinding;
    const existingEntry = existingThread?.entries.find((e) => e.library === overrideLibraryId);
    const preserveOthers = Boolean(
      existingThread && !existingThread.disabled && existingThread.entries.length > 0,
    );
    try {
      await bindMutation.mutate({
        targetKind: "thread",
        targetId: threadId,
        library: overrideLibraryId,
        append: preserveOthers,
        scopesMode: parsedScopes.length > 0 ? "override" : "inherit",
        scopes: parsedScopes.length > 0 ? parsedScopes : null,
        ...(existingEntry
          ? {
              aliasesMode: existingEntry.aliasesMode,
              aliases: existingEntry.aliases,
              lexiconsMode: existingEntry.lexiconsMode,
              lexicons: existingEntry.lexicons,
              instructionsNoteMode: existingEntry.instructionsNoteMode,
              instructionsNote: existingEntry.instructionsNote,
              exposeSkillRootMode: existingEntry.exposeSkillRootMode,
            }
          : {}),
      });
      setOverrideOpen(false);
      toast.success(`Updated thread skill override (${overrideLibraryId})`);
    } catch (error) {
      experimental_showErrorToast({
        error,
        fallbackMessage: "Failed to save thread override",
      });
    }
  }

  const outlineHeadings = useMemo(() => {
    if (!loadedSkill || loadedSkill.section) return [];
    return extractOutlineLines(loadedSkill.content);
  }, [loadedSkill]);

  return (
    <div className="sc-panel">
      <div className="sc-panel-head">
        <div className="sc-row" style={{ justifyContent: "space-between" }}>
          <div className="sc-row">
            {resolved?.disabled ? (
              <Badge tone="danger">
                {resolved.source === "project" ? "Disabled on project" : "Disabled on thread"}
              </Badge>
            ) : resolved?.bound ? (
              <Badge tone="accent">
                {resolved.source === "thread"
                  ? "Thread override"
                  : resolved.source === "default"
                    ? "Global default"
                    : "Project binding"}
              </Badge>
            ) : (
              <Badge>Unbound (all libraries)</Badge>
            )}
            {activeLibrarySummary?.scopes ? (
              <span className="sc-mono sc-xs">
                scopes: {activeLibrarySummary.scopes.join(", ")}
              </span>
            ) : null}
          </div>

          <button
            type="button"
            className="sc-btn sc-btn-sm sc-btn-ghost"
            onClick={() => navigate.toPluginPanel("skills", { subPath: "bindings" })}
          >
            Bindings
          </button>
        </div>

        <div className="sc-row">
          {resolved?.threadBinding ? (
            <button
              type="button"
              className="sc-btn sc-btn-sm"
              disabled={unbindMutation.isPending}
              onClick={() => void handleClearThreadOverride()}
            >
              Remove thread override
            </button>
          ) : null}

          {!resolved?.disabled ? (
            <button
              type="button"
              className="sc-btn sc-btn-sm"
              disabled={bindMutation.isPending}
              onClick={() => void handleDisableThread()}
            >
              Disable for thread
            </button>
          ) : null}

          {allLibraries.length > 0 ? (
            <button
              type="button"
              className="sc-btn sc-btn-sm"
              onClick={() => {
                setOverrideOpen((prev) => {
                  const next = !prev;
                  if (next) {
                    const targetLib = overrideLibraryId || selectedLibraryId || allLibraries[0]?.id || "";
                    if (targetLib) {
                      setOverrideLibraryId(targetLib);
                      prefillOverrideScopes(targetLib);
                    }
                  }
                  return next;
                });
              }}
            >
              {overrideOpen ? "Close override" : "Override scopes"}
            </button>
          ) : null}
        </div>

        {resolved && resolved.missingLibraryIds.length > 0 ? (
          <div className="sc-alert sc-xs">
            Missing bound library(ies): {resolved.missingLibraryIds.join(", ")}. Re-register them or
            update bindings.
          </div>
        ) : null}

        {overrideOpen ? (
          <div className="sc-card" style={{ padding: "8px 10px" }}>
            <div className="sc-field">
              <span className="sc-label">Library</span>
              <SelectField
                value={overrideLibraryId}
                onValueChange={(nextLib) => {
                  setOverrideLibraryId(nextLib);
                  prefillOverrideScopes(nextLib);
                }}
                options={allLibraries.map((lib) => ({ value: lib.id, label: lib.id }))}
                ariaLabel="Override library"
              />
            </div>
            <label className="sc-field">
              <span className="sc-label">Scopes (optional, comma-separated)</span>
              <input
                className="sc-input sc-mono"
                value={overrideScopesText}
                placeholder="Leave blank to inherit library default scopes"
                onChange={(e) => setOverrideScopesText(e.target.value)}
              />
            </label>
            <div className="sc-row" style={{ justifyContent: "flex-end" }}>
              <button
                type="button"
                className="sc-btn sc-btn-sm"
                onClick={() => setOverrideOpen(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="sc-btn sc-btn-sm sc-btn-primary"
                disabled={bindMutation.isPending}
                onClick={() => void handleSaveOverride()}
              >
                Save override
              </button>
            </div>
          </div>
        ) : null}

        {!resolved?.disabled && searchableLibraries.length > 0 ? (
          <div className="sc-stack" style={{ gap: 6 }}>
            {searchableLibraries.length > 1 ? (
              <SelectField
                value={selectedLibraryId}
                onValueChange={(next) => {
                  setSelectedLibraryId(next);
                  setCatalogSkills([]);
                  setCatalogDegradedReason(null);
                  setHits([]);
                  setSearchError(null);
                  setHasSearched(false);
                  setSearching(false);
                  setLoadedSkill(null);
                  setLoadedResource(null);
                  searchSeq.current += 1;
                  readSeq.current += 1;
                  resourceSeq.current += 1;
                }}
                options={searchableLibraries.map((lib) => ({ value: lib.id, label: lib.id }))}
                ariaLabel="Active library"
              />
            ) : null}

            <form
              className="sc-row"
              onSubmit={(e) => {
                e.preventDefault();
                void runSearch(query);
              }}
            >
              <input
                className="sc-input"
                style={{ flex: 1, minWidth: 0 }}
                value={query}
                placeholder={`Search skills in ${selectedLibraryId}…`}
                aria-label="Search thread skills"
                onChange={(e) => setQuery(e.target.value)}
              />
              <button
                type="submit"
                className="sc-btn sc-btn-sm sc-btn-primary"
                disabled={searching || !query.trim()}
              >
                {searching ? "…" : "Search"}
              </button>
            </form>
          </div>
        ) : null}
      </div>

      <div className="sc-panel-body">
        {resolved?.disabled ? (
          <EmptyCard
            icon="skill-crib/mark"
            title={
              resolved.source === "project"
                ? "Skills disabled on this project"
                : "Skills disabled on this thread"
            }
            description={
              resolved.source === "project"
                ? "Native tools, instructions, and @skill mentions are suppressed on this project. Re-enable in Bindings or use Override scopes above for this thread."
                : "Native tools, instructions, and @skill mentions are suppressed on this thread. Click Remove thread override above to re-enable."
            }
          />
        ) : searchableLibraries.length === 0 ? (
          <EmptyCard
            icon="skill-crib/mark"
            title="No skill libraries registered"
            description="Add or discover a local skill-crib library in the Skill Crib panel first."
            actions={
              <button
                type="button"
                className="sc-btn sc-btn-sm sc-btn-primary"
                onClick={() => navigate.toPluginPanel("skills")}
              >
                Open Skill Crib
              </button>
            }
          />
        ) : (
          <>
            {searchError ? <div className="sc-alert">{searchError}</div> : null}

            {!hasSearched ? (
              catalogLoading && catalogSkills.length === 0 ? (
                <div className="sc-subtle">Loading library catalog…</div>
              ) : catalogSkills.length === 0 ? (
                <div className="sc-subtle">
                  {catalogDegradedReason
                    ? `Catalog unavailable (${catalogDegradedReason}). Search above or type @ in the composer.`
                    : "Search skills above or type @ in the composer to insert a skill directly into your next message."}
                </div>
              ) : (
                <div className="sc-stack" style={{ gap: 4 }}>
                  <div className="sc-row" style={{ justifyContent: "space-between" }}>
                    <span className="sc-xs">Available in {selectedLibraryId}</span>
                    <Badge>{catalogSkills.length}</Badge>
                  </div>
                  {catalogSkills.map((hit) => (
                    <div
                      key={hit.id}
                      className={
                        loadedSkill?.id === hit.id && loadedSkill.libraryId === selectedLibraryId
                          ? "sc-hit sc-hit-active"
                          : "sc-hit"
                      }
                      style={{ gap: 5 }}
                    >
                      <div
                        className="sc-row"
                        style={{ justifyContent: "space-between", alignItems: "flex-start" }}
                      >
                        <button
                          type="button"
                          className="sc-btn-ghost"
                          style={{
                            padding: 0,
                            border: 0,
                            background: "transparent",
                            textAlign: "start",
                            flex: 1,
                            minWidth: 0,
                          }}
                          onClick={() => void openSkill(hit.id, hit.name, "auto", null)}
                        >
                          <div className="sc-hit-name">{hit.name}</div>
                          <div className="sc-mono sc-xs">
                            {hit.id} · {formatBytes(hit.skillBytes)}
                          </div>
                        </button>

                        <button
                          type="button"
                          className="sc-btn sc-btn-sm"
                          title={`Insert @${hit.name} into composer`}
                          onClick={() =>
                            insertMentionIntoComposer(selectedLibraryId, hit.id, hit.name)
                          }
                        >
                          <HostIcon name="Plus" className="w-3 h-3" />
                          Insert @skill
                        </button>
                      </div>
                      {hit.description ? <div className="sc-hit-desc">{hit.description}</div> : null}
                    </div>
                  ))}
                </div>
              )
            ) : hits.length === 0 ? (
              <div className="sc-subtle">No matching skills for &ldquo;{query.trim()}&rdquo;.</div>
            ) : (
              <div className="sc-stack" style={{ gap: 4 }}>
                {hits.map((hit) => (
                  <div
                    key={hit.id}
                    className={
                      loadedSkill?.id === hit.id && loadedSkill.libraryId === selectedLibraryId
                        ? "sc-hit sc-hit-active"
                        : "sc-hit"
                    }
                    style={{ gap: 5 }}
                  >
                    <div
                      className="sc-row"
                      style={{ justifyContent: "space-between", alignItems: "flex-start" }}
                    >
                      <button
                        type="button"
                        className="sc-btn-ghost"
                        style={{
                          padding: 0,
                          border: 0,
                          background: "transparent",
                          textAlign: "start",
                          flex: 1,
                          minWidth: 0,
                        }}
                        onClick={() => void openSkill(hit.id, hit.name, "auto", null)}
                      >
                        <div className="sc-hit-name">{hit.name}</div>
                        <div className="sc-mono sc-xs">
                          {hit.id} · {formatBytes(hit.skillBytes)}
                        </div>
                      </button>

                      <button
                        type="button"
                        className="sc-btn sc-btn-sm"
                        title={`Insert @${hit.name} into composer`}
                        onClick={() =>
                          insertMentionIntoComposer(selectedLibraryId, hit.id, hit.name)
                        }
                      >
                        <HostIcon name="Plus" className="w-3 h-3" />
                        Insert @skill
                      </button>
                    </div>
                    {hit.description ? <div className="sc-hit-desc">{hit.description}</div> : null}
                  </div>
                ))}
              </div>
            )}

            {loadingSkill && !loadedSkill ? (
              <div className="sc-subtle">Loading skill…</div>
            ) : loadedSkill ? (
              <div className="sc-card" style={{ padding: "10px 12px" }}>
                <div className="sc-card-head">
                  <div className="sc-stack" style={{ gap: 2 }}>
                    <span className="sc-mono" style={{ fontWeight: 600 }}>
                      {loadedSkill.id}
                    </span>
                    <span className="sc-xs">
                      {loadedSkill.libraryId} · {formatBytes(loadedSkill.skillBytes)}
                    </span>
                  </div>
                  <div className="sc-row">
                    <button
                      type="button"
                      className="sc-btn sc-btn-sm sc-btn-primary"
                      onClick={() =>
                        insertMentionIntoComposer(
                          loadedSkill.libraryId,
                          loadedSkill.id,
                          loadedSkill.name,
                        )
                      }
                    >
                      Insert @skill
                    </button>
                  </div>
                </div>

                <div className="sc-row">
                  {(["auto", "outline", "full"] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      className={
                        !loadedSkill.section && loadedSkill.mode === m
                          ? "sc-btn sc-btn-sm sc-btn-primary"
                          : "sc-btn sc-btn-sm"
                      }
                      disabled={loadingSkill}
                      onClick={() => void openSkill(loadedSkill.id, loadedSkill.name, m, null)}
                    >
                      {m}
                    </button>
                  ))}
                  {loadedSkill.section ? (
                    <Badge tone="accent">{loadedSkill.section}</Badge>
                  ) : null}
                </div>

                {outlineHeadings.length > 0 ? (
                  <div className="sc-outline-chips">
                    {outlineHeadings.slice(0, 16).map((heading, idx) => (
                      <button
                        key={`${idx}:${heading}`}
                        type="button"
                        className="sc-chip"
                        disabled={loadingSkill}
                        onClick={() =>
                          void openSkill(loadedSkill.id, loadedSkill.name, loadedSkill.mode, heading)
                        }
                      >
                        {heading}
                      </button>
                    ))}
                  </div>
                ) : null}

                <div className="sc-markdown-box" style={{ maxHeight: 340 }}>
                  <Markdown content={loadedSkill.content} />
                </div>

                {loadedSkill.resources && loadedSkill.resources.length > 0 ? (
                  <div className="sc-stack" style={{ gap: 5 }}>
                    <span className="sc-xs">Resources ({loadedSkill.resources.length})</span>
                    <div className="sc-outline-chips">
                      {loadedSkill.resources.map((res) => (
                        <button
                          key={res.relativePath}
                          type="button"
                          className={
                            loadedResource?.relativePath === res.relativePath
                              ? "sc-chip sc-chip-active"
                              : "sc-chip"
                          }
                          disabled={loadingResource}
                          onClick={() => void openResource(res.relativePath)}
                        >
                          <span className="sc-mono">{res.relativePath}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}

                {loadedResource ? (
                  <div className="sc-stack" style={{ gap: 5 }}>
                    <div className="sc-row" style={{ justifyContent: "space-between" }}>
                      <span className="sc-mono sc-xs">{loadedResource.relativePath}</span>
                      <button
                        type="button"
                        className="sc-btn sc-btn-sm sc-btn-ghost"
                        onClick={() => setLoadedResource(null)}
                      >
                        Close
                      </button>
                    </div>
                    {isMarkdownPath(loadedResource.relativePath) ? (
                      <div className="sc-markdown-box" style={{ maxHeight: 280 }}>
                        <Markdown content={loadedResource.content} />
                      </div>
                    ) : (
                      <div className="sc-source-wrap" style={{ maxHeight: 280 }}>
                        <SourceCode
                          content={loadedResource.content}
                          path={loadedResource.relativePath}
                        />
                      </div>
                    )}
                  </div>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
