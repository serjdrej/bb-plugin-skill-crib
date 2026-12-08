# bb-plugin-skill-crib

Native BB plugin (`@get-bb/plugin-sdk`) integrating [skill-crib](https://github.com/serjdrej/skill-crib) (`>=0.2.1,<0.3`) into BB projects, threads, composer mentions, and UI.

## Features

### Backend & Agent Surface (Phase 1)
- **Native agent tools (`search_skills`, `read_skill`, `read_skill_resource`):** registered via `bb.agents.registerTool` with flat schemas matching `skill-crib`.
- **Zero-overhead by default, optional global access:** by default, projects and threads without bindings receive `tools: []`, `skills: []`, and `null` instructions. Optionally toggle global default access (`bb skill-crib default --all` or in the Bindings UI) so unbound sessions automatically see all registered libraries while project/thread bindings and `--disable` opt-outs still take precedence.
- **Single- and multi-library bindings:** bind one or multiple libraries to a project or override per thread. Single-library sessions omit `library` for 100% parity with `skill-crib`; multi-library sessions narrow schemas to require `library` from an enum of bound IDs.
- **Pooled `skill-crib serve` stdio workers:** persistent MCP `2025-11-25` JSON-RPC 2.0 workers keyed by resolved profile, with FIFO serialization, timeouts, crash retry with circuit breaker, LRU cap, idle TTL eviction, and clean disposal.
- **Cross-machine safety:** `server.ts` runs on the BB server host next to the libraries so remote hosts work seamlessly; `--expose-skill-root` is gated fail-closed on `threadHostId === libraryHostId`.
- **Declarative CLI (`bb skill-crib`):** manage libraries, bindings, resolved profiles, worker status/restart, and delegate `index`, `doctor`, and `check` directly to `skill-crib`.

### Composer Mentions & UI Surfaces (Phase 2)
- **`@skill` mention provider (`bb.ui.registerMentionProvider`):** searches bound libraries (or all registered libraries when unbound, suppressed when a thread is explicitly disabled), supports `<library>:` prefix filtering, remembers recent skills per target for empty `@` queries (invalidated on config mutations), and resolves `read_skill(mode="auto")` with a 24 KiB UTF-8 safety cap and `exposeSkillRoot: false`.
- **Skill Crib sidebar page (`navPanel`):** four sub-tabs (`Libraries`, `Bindings`, `Explorer`, `Workers`) powered by live tag-invalidated RPC (`experimental_useRpcQuery` / `experimental_useRpcMutation`).
- **Thread Info section (`experimental_threadInfoSection`):** compact summary of active libraries, scopes, and `expose_skill_root` gating in the thread's Info tab (hidden on unbound threads).
- **Thread Skills side-panel tab (`experimental_tab`) + command (`open-thread-skills`):** pause-aware (`experimental_useTabVisible`) thread-scoped search, outline/full/resource preview, thread override/disable controls, and one-click **Insert `@skill`** into the composer draft.

## Settings

Editable via BB Settings or `bb plugin config skill-crib set <key> <value>`:

- `command` (default `"uvx"`): runner binary (`uvx` or path to a `skill-crib` executable).
- `packageSpec` (default `"skill-crib>=0.2.1,<0.3"`): package/wheel spec passed to `uvx --from=<spec> skill-crib` when `command` is `uvx`.
- `requestTimeoutMs` (default `15000`): per JSON-RPC request timeout in ms.
- `startupTimeoutMs` (default `25000`): cold worker spawn + `initialize` handshake timeout in ms.
- `workerIdleTtlMs` (default `600000`): idle eviction TTL in ms (`0` disables TTL eviction).
- `maxWorkers` (default `8`): maximum concurrent pooled `skill-crib serve` processes.
- `stateHome` (default `""`): optional absolute `SKILL_CRIB_HOME` override passed to child processes.

## CLI Quick Reference

```sh
# Discover libraries already registered in ~/.skill-crib/config.json (read-only)
bb skill-crib library discover [--import]

# Register or update a library (preserves unspecified fields on update)
bb skill-crib library add my-lib --path /path/to/library --scope core

# Optional: expose all registered libraries to unbound sessions by default
bb skill-crib default --all
bb skill-crib bind --project proj_opt_out --disable

# Bind a library to a project or thread
bb skill-crib bind --project proj_123 --library my-lib --scope core --instructions-note "Use core guidelines first."
bb skill-crib bind --thread thr_456 --library my-lib --scope core/api

# Inspect resolved configuration & instructions
bb skill-crib resolve --project proj_123

# Maintain indexes and inspect health via skill-crib
bb skill-crib index my-lib
bb skill-crib doctor my-lib
bb skill-crib check my-lib --sources /path/to/sources.json
bb skill-crib status --ping
bb skill-crib restart
```

## Development

```sh
npm install
npm run typecheck
npm test
bb plugin build
bb plugin types --check
bb plugin publish --check --offline
```
