import { useEffect, useMemo, useRef, useState } from "react";
import {
  Markdown,
  experimental_SourceCode as SourceCode,
  experimental_showErrorToast,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import {
  skillCribRpc,
  type LibraryDto,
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

type ReadMode = "auto" | "outline" | "full";

interface LoadedSkill {
  libraryId: string;
  id: string;
  content: string;
  skillBytes: number;
  unavailablePaths: string[];
  resources: SkillResourceEntryDto[] | null;
  hiddenTestFiles: number | null;
  mode: ReadMode;
  section: string | null;
}

interface LoadedResource {
  relativePath: string;
  content: string;
}

export function ExplorerTab({
  libraries,
  initialLibraryId,
  onSelectLibrary,
}: {
  libraries: readonly LibraryDto[];
  initialLibraryId?: string | null;
  onSelectLibrary?: (libraryId: string) => void;
}) {
  const rpc = useRpc<typeof skillCribRpc>();

  const [libraryId, setLibraryId] = useState<string>(
    initialLibraryId || libraries[0]?.id || "",
  );
  const [scopesText, setScopesText] = useState("");
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [hits, setHits] = useState<SkillSearchHitDto[]>([]);
  const [unavailableSkillIds, setUnavailableSkillIds] = useState<string[]>([]);
  const [hasSearched, setHasSearched] = useState(false);

  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogSkills, setCatalogSkills] = useState<SkillSearchHitDto[]>([]);
  const [catalogUnavailableIds, setCatalogUnavailableIds] = useState<string[]>([]);
  const [catalogScopePrefixes, setCatalogScopePrefixes] = useState<string[]>([]);
  const [catalogDegradedReason, setCatalogDegradedReason] = useState<string | null>(null);

  const [selectedSkillId, setSelectedSkillId] = useState<string | null>(null);
  const [readMode, setReadMode] = useState<ReadMode>("auto");
  const [activeSection, setActiveSection] = useState<string | null>(null);
  const [loadingSkill, setLoadingSkill] = useState(false);
  const [loadedSkill, setLoadedSkill] = useState<LoadedSkill | null>(null);

  const [loadingResource, setLoadingResource] = useState(false);
  const [loadedResource, setLoadedResource] = useState<LoadedResource | null>(null);

  const catalogSeq = useRef(0);
  const prefixesSeq = useRef(0);
  const searchSeq = useRef(0);
  const readSeq = useRef(0);
  const resourceSeq = useRef(0);
  const lastAppliedInitialRef = useRef<string | null | undefined>(initialLibraryId);

  useEffect(() => {
    if (initialLibraryId === lastAppliedInitialRef.current) return;
    lastAppliedInitialRef.current = initialLibraryId;
    if (initialLibraryId && libraries.some((l) => l.id === initialLibraryId)) {
      setLibraryId(initialLibraryId);
      setScopesText("");
      setCatalogSkills([]);
      setCatalogUnavailableIds([]);
      setCatalogDegradedReason(null);
      setHits([]);
      setUnavailableSkillIds([]);
      setSearchError(null);
      setHasSearched(false);
      setSearching(false);
      setSelectedSkillId(null);
      setLoadedSkill(null);
      setLoadedResource(null);
      searchSeq.current += 1;
      readSeq.current += 1;
      resourceSeq.current += 1;
    }
  }, [initialLibraryId, libraries]);

  useEffect(() => {
    if (libraries.length === 0) {
      setLibraryId("");
      return;
    }
    if (!libraries.some((l) => l.id === libraryId)) {
      setLibraryId(libraries[0]!.id);
      setScopesText("");
      setCatalogSkills([]);
      setCatalogUnavailableIds([]);
      setCatalogDegradedReason(null);
      setHits([]);
      setUnavailableSkillIds([]);
      setSearchError(null);
      setHasSearched(false);
      setSearching(false);
      setSelectedSkillId(null);
      setLoadedSkill(null);
      setLoadedResource(null);
      searchSeq.current += 1;
      readSeq.current += 1;
      resourceSeq.current += 1;
    }
  }, [libraries, libraryId]);

  const libraryOptions = useMemo(
    () => libraries.map((lib) => ({ value: lib.id, label: lib.id })),
    [libraries],
  );

  const effectiveScopes = useMemo(() => {
    const parsed = parseTokenList(scopesText);
    return parsed.length > 0 ? parsed : undefined;
  }, [scopesText]);

  // Load unfiltered library scope prefixes once per library so scope filter chips stay clickable.
  useEffect(() => {
    if (!libraryId) {
      setCatalogScopePrefixes([]);
      return;
    }
    const seq = ++prefixesSeq.current;
    void rpc
      .call("skills_catalog", { libraryId, scopes: null })
      .then((res) => {
        if (seq !== prefixesSeq.current) return;
        setCatalogScopePrefixes(res.scopePrefixes);
      })
      .catch(() => {
        if (seq !== prefixesSeq.current) return;
        setCatalogScopePrefixes([]);
      });
  }, [rpc, libraryId]);

  // Load active catalog for browse-without-searching view whenever library or scope filter changes.
  useEffect(() => {
    if (!libraryId) {
      setCatalogSkills([]);
      setCatalogUnavailableIds([]);
      setCatalogDegradedReason(null);
      return;
    }
    const seq = ++catalogSeq.current;
    setCatalogLoading(true);
    setCatalogSkills([]);
    setCatalogUnavailableIds([]);
    setCatalogDegradedReason(null);
    void rpc
      .call("skills_catalog", {
        libraryId,
        ...(effectiveScopes ? { scopes: effectiveScopes } : {}),
      })
      .then((res) => {
        if (seq !== catalogSeq.current) return;
        setCatalogSkills(res.skills);
        setCatalogUnavailableIds(res.unavailableSkillIds);
        setCatalogDegradedReason(res.degradedReason);
      })
      .catch((error) => {
        if (seq !== catalogSeq.current) return;
        setCatalogSkills([]);
        setCatalogUnavailableIds([]);
        setCatalogDegradedReason(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (seq === catalogSeq.current) setCatalogLoading(false);
      });
  }, [rpc, libraryId, effectiveScopes]);

  function toggleScopePrefix(prefix: string) {
    const current = parseTokenList(scopesText);
    const next = current.includes(prefix)
      ? current.filter((item) => item !== prefix)
      : [...current, prefix];
    setScopesText(next.join(", "));
  }

  async function runSearch(searchQuery: string) {
    if (!libraryId) return;
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      searchSeq.current += 1;
      setSearching(false);
      setHits([]);
      setUnavailableSkillIds([]);
      setSearchError(null);
      setHasSearched(false);
      return;
    }

    const seq = ++searchSeq.current;
    setSearching(true);
    setSearchError(null);
    try {
      const res = await rpc.call("skills_search", {
        libraryId,
        query: trimmed,
        limit: 25,
        ...(effectiveScopes ? { scopes: effectiveScopes } : {}),
      });
      if (seq !== searchSeq.current) return;
      setHits(res.skills);
      setUnavailableSkillIds(res.unavailableSkillIds);
      setSearchError(res.error);
      setHasSearched(true);
    } catch (error) {
      if (seq !== searchSeq.current) return;
      const msg = error instanceof Error ? error.message : String(error);
      setSearchError(msg);
      setHits([]);
      setHasSearched(true);
    } finally {
      if (seq === searchSeq.current) setSearching(false);
    }
  }

  useEffect(() => {
    if (!libraryId) return;
    const trimmed = query.trim();
    if (!trimmed) {
      searchSeq.current += 1;
      setSearching(false);
      setHits([]);
      setUnavailableSkillIds([]);
      setSearchError(null);
      setHasSearched(false);
      return;
    }
    const timer = setTimeout(() => {
      void runSearch(trimmed);
    }, 250);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [libraryId, scopesText, query]);

  async function loadSkill(skillId: string, mode: ReadMode, section: string | null) {
    if (!libraryId) return;
    const seq = ++readSeq.current;
    resourceSeq.current += 1;
    setSelectedSkillId(skillId);
    setReadMode(mode);
    setActiveSection(section);
    setLoadedResource(null);
    setLoadingResource(false);
    setLoadingSkill(true);
    try {
      const res = await rpc.call("skills_read", {
        libraryId,
        skillId,
        ...(section ? { section } : { mode }),
        ...(effectiveScopes ? { scopes: effectiveScopes } : {}),
      });
      if (seq !== readSeq.current) return;
      setLoadedSkill({
        libraryId,
        id: res.id,
        content: res.content,
        skillBytes: res.skillBytes,
        unavailablePaths: res.unavailablePaths,
        resources: res.resources,
        hiddenTestFiles: res.hiddenTestFiles,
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

  async function loadResource(relativePath: string) {
    if (!libraryId || !selectedSkillId) return;
    const seq = ++resourceSeq.current;
    setLoadingResource(true);
    try {
      const res = await rpc.call("skills_read_resource", {
        libraryId,
        skillId: selectedSkillId,
        relativePath,
        ...(effectiveScopes ? { scopes: effectiveScopes } : {}),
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

  const outlineHeadings = useMemo(() => {
    if (!loadedSkill || loadedSkill.section) return [];
    return extractOutlineLines(loadedSkill.content);
  }, [loadedSkill]);

  if (libraries.length === 0) {
    return (
      <EmptyCard
        icon="skill-crib/mark"
        title="No libraries to explore"
        description="Register a skill library in the Libraries tab to search and inspect its skills."
      />
    );
  }

  return (
    <div className="sc-stack">
      <div className="sc-card">
        <div className="sc-grid-2">
          <div className="sc-field">
            <span className="sc-label">Library</span>
            <SelectField
              value={libraryId}
              onValueChange={(next) => {
                setLibraryId(next);
                setScopesText("");
                setCatalogSkills([]);
                setCatalogUnavailableIds([]);
                setCatalogDegradedReason(null);
                setHits([]);
                setUnavailableSkillIds([]);
                setSearchError(null);
                setHasSearched(false);
                setSearching(false);
                setSelectedSkillId(null);
                setLoadedSkill(null);
                setLoadedResource(null);
                searchSeq.current += 1;
                readSeq.current += 1;
                resourceSeq.current += 1;
                onSelectLibrary?.(next);
              }}
              options={libraryOptions}
              ariaLabel="Library"
            />
          </div>
          <label className="sc-field">
            <span className="sc-label">Optional scope filter (comma-separated)</span>
            <input
              className="sc-input sc-mono"
              value={scopesText}
              placeholder="Leave blank to use library default scopes"
              onChange={(e) => setScopesText(e.target.value)}
            />
          </label>
        </div>

        <form
          className="sc-row"
          onSubmit={(e) => {
            e.preventDefault();
            void runSearch(query);
          }}
        >
          <input
            className="sc-input"
            style={{ flex: 1, minWidth: 200 }}
            value={query}
            placeholder="Search skills by task, domain, or alias words…"
            aria-label="Search skills"
            onChange={(e) => setQuery(e.target.value)}
          />
          <button
            type="submit"
            className="sc-btn sc-btn-primary"
            disabled={searching || !query.trim()}
          >
            {searching ? "Searching…" : "Search"}
          </button>
        </form>

        {catalogScopePrefixes.length > 0 ? (
          <div className="sc-field">
            <span className="sc-xs">Scope prefixes</span>
            <div className="sc-outline-chips">
              {catalogScopePrefixes.map((prefix) => {
                const active = (effectiveScopes ?? []).includes(prefix);
                return (
                  <button
                    key={prefix}
                    type="button"
                    className={active ? "sc-chip sc-chip-active" : "sc-chip"}
                    onClick={() => toggleScopePrefix(prefix)}
                  >
                    <span className="sc-mono">{prefix}</span>
                  </button>
                );
              })}
              {effectiveScopes && effectiveScopes.length > 0 ? (
                <button
                  type="button"
                  className="sc-chip"
                  onClick={() => setScopesText("")}
                >
                  Clear filter
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>

      {searchError ? <div className="sc-alert">{searchError}</div> : null}

      <div className="sc-explorer">
        {/* Left: search results or v0.2.2 catalog */}
        <div className="sc-card">
          <div className="sc-row" style={{ justifyContent: "space-between" }}>
            <span className="sc-card-title">{hasSearched ? "Results" : "Catalog"}</span>
            <div className="sc-row">
              <Badge>{hasSearched ? hits.length : catalogSkills.length}</Badge>
              {(hasSearched ? unavailableSkillIds : catalogUnavailableIds).length > 0 ? (
                <Badge tone="warn">
                  {(hasSearched ? unavailableSkillIds : catalogUnavailableIds).length} unavailable
                </Badge>
              ) : null}
            </div>
          </div>

          {!hasSearched ? (
            catalogLoading && catalogSkills.length === 0 ? (
              <div className="sc-subtle">Loading catalog…</div>
            ) : catalogSkills.length === 0 ? (
              <div className="sc-subtle">
                {catalogDegradedReason
                  ? `Catalog unavailable (${catalogDegradedReason}). Type keywords above to search.`
                  : "No skills matched the current scope filter."}
              </div>
            ) : (
              <div className="sc-hit-list">
                {catalogSkills.map((hit) => (
                  <button
                    key={hit.id}
                    type="button"
                    className={selectedSkillId === hit.id ? "sc-hit sc-hit-active" : "sc-hit"}
                    onClick={() => void loadSkill(hit.id, "auto", null)}
                  >
                    <div className="sc-row" style={{ justifyContent: "space-between", width: "100%" }}>
                      <span className="sc-hit-name">{hit.name}</span>
                      <span className="sc-xs">{formatBytes(hit.skillBytes)}</span>
                    </div>
                    <span className="sc-mono sc-xs">{hit.id}</span>
                    {hit.description ? <span className="sc-hit-desc">{hit.description}</span> : null}
                  </button>
                ))}
              </div>
            )
          ) : hits.length === 0 ? (
            <div className="sc-subtle">
              No matching skills. Try terms the skill itself would use in its name or description.
            </div>
          ) : (
            <div className="sc-hit-list">
              {hits.map((hit) => (
                <button
                  key={hit.id}
                  type="button"
                  className={selectedSkillId === hit.id ? "sc-hit sc-hit-active" : "sc-hit"}
                  onClick={() => void loadSkill(hit.id, "auto", null)}
                >
                  <div className="sc-row" style={{ justifyContent: "space-between", width: "100%" }}>
                    <span className="sc-hit-name">{hit.name}</span>
                    <span className="sc-xs">{formatBytes(hit.skillBytes)}</span>
                  </div>
                  <span className="sc-mono sc-xs">{hit.id}</span>
                  {hit.description ? <span className="sc-hit-desc">{hit.description}</span> : null}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Right: skill & resource reader */}
        <div className="sc-card">
          {!selectedSkillId ? (
            <EmptyCard
              icon="FileText"
              title="Select a skill to inspect"
              description="Preview its auto/outline/full body, jump to Markdown sections, and open companion resources."
            />
          ) : loadingSkill && !loadedSkill ? (
            <div className="sc-subtle">Loading skill…</div>
          ) : loadedSkill ? (
            <div className="sc-stack">
              <div className="sc-card-head">
                <div className="sc-stack" style={{ gap: 2 }}>
                  <div className="sc-row">
                    <h3 className="sc-card-title sc-mono">{loadedSkill.id}</h3>
                    <Badge>{formatBytes(loadedSkill.skillBytes)}</Badge>
                    {loadedSkill.section ? (
                      <Badge tone="accent">section: {loadedSkill.section}</Badge>
                    ) : (
                      <Badge>{loadedSkill.mode}</Badge>
                    )}
                  </div>
                  {loadedSkill.hiddenTestFiles && loadedSkill.hiddenTestFiles > 0 ? (
                    <span className="sc-xs">
                      {loadedSkill.hiddenTestFiles} test file(s) omitted from default resource list
                    </span>
                  ) : null}
                </div>

                <div className="sc-row">
                  {(["auto", "outline", "full"] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      className={
                        !activeSection && readMode === m
                          ? "sc-btn sc-btn-sm sc-btn-primary"
                          : "sc-btn sc-btn-sm"
                      }
                      disabled={loadingSkill}
                      onClick={() => void loadSkill(loadedSkill.id, m, null)}
                    >
                      {m}
                    </button>
                  ))}
                </div>
              </div>

              {outlineHeadings.length > 0 ? (
                <div className="sc-field">
                  <span className="sc-xs">Jump to section</span>
                  <div className="sc-outline-chips">
                    {outlineHeadings.slice(0, 24).map((heading, idx) => (
                      <button
                        key={`${idx}:${heading}`}
                        type="button"
                        className="sc-chip"
                        disabled={loadingSkill}
                        onClick={() => void loadSkill(loadedSkill.id, readMode, heading)}
                      >
                        {heading}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}

              <div className="sc-markdown-box">
                <Markdown content={loadedSkill.content} />
              </div>

              {loadedSkill.resources && loadedSkill.resources.length > 0 ? (
                <div className="sc-stack" style={{ gap: 6 }}>
                  <div className="sc-row">
                    <span className="sc-label">Resources</span>
                    <Badge>{loadedSkill.resources.length}</Badge>
                  </div>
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
                        onClick={() => void loadResource(res.relativePath)}
                      >
                        <span className="sc-mono">{res.relativePath}</span>
                        <span className="sc-xs">{formatBytes(res.sizeBytes)}</span>
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}

              {loadingResource ? (
                <div className="sc-subtle">Loading resource…</div>
              ) : loadedResource ? (
                <div className="sc-stack" style={{ gap: 6 }}>
                  <div className="sc-row" style={{ justifyContent: "space-between" }}>
                    <span className="sc-mono" style={{ fontWeight: 600 }}>
                      {loadedResource.relativePath}
                    </span>
                    <button
                      type="button"
                      className="sc-btn sc-btn-sm sc-btn-ghost"
                      onClick={() => setLoadedResource(null)}
                    >
                      Close resource
                    </button>
                  </div>
                  {isMarkdownPath(loadedResource.relativePath) ? (
                    <div className="sc-markdown-box">
                      <Markdown content={loadedResource.content} />
                    </div>
                  ) : (
                    <div className="sc-source-wrap">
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
        </div>
      </div>
    </div>
  );
}
