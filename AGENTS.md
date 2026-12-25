# Contributing to `bb-plugin-skill-crib`

`bb-plugin-skill-crib` is a native BB plugin (`@get-bb/plugin-sdk`) integrating [`skill-crib`](https://github.com/serjdrej/skill-crib) (`>=0.2.3,<0.3`, compatible with `>=0.2.2`) into BB projects, threads, composer mentions, scheduled drift monitoring, remote execution hosts, and UI.

## Core Boundaries

- **Do NOT duplicate `skill-crib`'s core logic in TypeScript.** All `SKILL.md` parsing, YAML frontmatter handling, scope filtering, alias expansion, IDF/BM25 ranking, outline/section slicing, path containment, indexing, and `list`/`index`/`check`/`doctor` logic remain in `skill-crib`.
- **Read-only state root access:** never write to `~/.skill-crib` (or `$SKILL_CRIB_HOME`). The plugin only reads `<state_root>/config.json` read-only via `O_NOFOLLOW` for library discovery and smart Global doctor key matching.
- **No private data in the repository:** keep code, tests, docs, screenshots, and git history free of hardcoded local paths, usernames, hostnames, tokens, or secrets.

## Architecture Overview

- **`server.ts` & `src/`:** BB server entrypoint registering native agent tools (`search_skills`, `read_skill`, `read_skill_resource`), synchronous session configuration (`bb.agents.configure`, `bb.agents.contributeInstructions`), persistent pooled `skill-crib serve` stdio MCP `2025-11-25` workers (`src/pool.ts`, `src/worker.ts`), `@skill` mention provider (`src/mentions.ts`), cached v0.2.2 catalog (`src/catalog-cache.ts`), smart Global doctor (`src/health.ts`), scheduled drift monitor (`src/drift.ts`), cross-host mirror orchestrator (`src/mirror.ts`, `src/skill-bundle.ts`), typed RPC (`src/rpc.ts`, `src/rpc-contract.ts`), and CLI (`src/cli.ts`).
- **`host.ts` & `src/host-contract.ts`:** Self-contained `bb.host` daemon bundle running on remote BB execution hosts to lazily materialize content-addressed read-only skill mirrors for `exposeSkillRoot` libraries. Keep `host.ts` and `src/host-contract.ts` free of server-only or private imports.
- **`app.tsx`, `app.css`, `ui/`:** Frontend BB surfaces (`SkillCribPage` sidebar panel, `ThreadInfoSection`, `ThreadSkillsTab`, `open-thread-skills` command). Always pass strict JSON payloads to BB RPC (`omit` optional fields instead of explicit `undefined`).
- **`skills/skill-crib/SKILL.md`:** Bundled agent skill guiding `bb skill-crib` CLI usage.

## Key Invariants

- **Zero overhead on unbound sessions:** when `defaultAccessMode` is `"explicit"` (default) and a session has no matching binding (or is explicitly disabled), `bb.agents.configure` returns `tools: []`, `skills: []` and `contributeInstructions` returns `null`.
- **Fail-closed `skill_root`:** never expose server filesystem paths to remote hosts or explorer/mention surfaces. Remote mirroring strips the server `skill_root` synchronously before any async sync and only restores a verified remote path.
- **Keep `PLUGIN_VERSION` synced:** `PLUGIN_VERSION` in `src/schema.ts` must match `package.json` `version` (enforced by unit tests).

## Verification

Always verify changes with fresh runs before committing:

```sh
npm run typecheck
npm test
bb plugin build
bb plugin types --check
bb plugin publish --check --offline
```
