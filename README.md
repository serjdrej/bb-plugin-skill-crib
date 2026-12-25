# bb-plugin-skill-crib

Native BB plugin (`@get-bb/plugin-sdk`) integrating [skill-crib](https://github.com/serjdrej/skill-crib) (`>=0.2.3,<0.3`, compatible with `>=0.2.2`) into BB projects, threads, composer mentions, scheduled drift monitoring, and UI.

## Installation

Install from the BB Marketplace (`skill-crib`), npm, or GitHub:

```sh
# From npm
bb plugin install npm:bb-plugin-skill-crib

# From GitHub release tags
bb plugin install git:https://github.com/serjdrej/bb-plugin-skill-crib.git@^0.1.3
```

**Requirements on the BB server host:** [`uvx`](https://docs.astral.sh/uv/) (default runner, resolves `skill-crib>=0.2.3,<0.3` automatically) or an installed `skill-crib` (`>=0.2.2,<0.3`) binary, plus one or more local skill libraries.

## Features

### Backend & Agent Surface (Phase 1)
- **Native agent tools (`search_skills`, `read_skill`, `read_skill_resource`):** registered via `bb.agents.registerTool` with flat schemas matching `skill-crib`.
- **Zero-overhead by default, optional global access:** by default, projects and threads without bindings receive `tools: []`, `skills: []`, and `null` instructions. Optionally toggle global default access (`bb skill-crib default --all` or in the Bindings UI) so unbound sessions automatically see all registered libraries while project/thread bindings and `--disable` opt-outs still take precedence.
- **Single- and multi-library bindings:** bind one or multiple libraries to a project or override per thread. Single-library sessions omit `library` for 100% parity with `skill-crib`; multi-library sessions narrow schemas to require `library` from an enum of bound IDs.
- **Pooled `skill-crib serve` stdio workers:** persistent MCP `2025-11-25` JSON-RPC 2.0 workers keyed by resolved profile, with FIFO serialization, timeouts, crash retry with circuit breaker, LRU cap, idle TTL eviction, and clean disposal.
- **Cross-machine safety & `bb.host` skill mirroring (Phase 4):** `server.ts` runs on the BB server host next to the libraries so remote execution hosts work seamlessly. Libraries or bindings that opt in to `exposeSkillRoot` expose the direct path on same-host sessions (`local`), or lazily mirror the skill's servable directory as an immutable content-addressed revision onto remote execution hosts via `bb.host` (`mirrored`, fail-closed on any error, cross-platform across macOS/Linux/Windows, zero overhead on single-machine setups).
- **Declarative CLI (`bb skill-crib`):** manage libraries, bindings, resolved profiles, worker status/restart, and delegate `index`, `doctor`, and `check` directly to `skill-crib`.

### Composer Mentions, Catalog & UI Surfaces (Phase 2 / 2.1)
- **`@skill` mention provider (`bb.ui.registerMentionProvider`):** searches bound libraries (or all registered libraries when unbound, suppressed when disabled), supports `<library>:` prefix filtering, populates empty `@` and `@<lib>:` queries from recent LRU + cached read-only `skill-crib list --json`, and resolves `read_skill(mode="auto")` with a 24 KiB UTF-8 safety cap and `exposeSkillRoot: false`.
- **Skill Crib sidebar page (`navPanel`):** four sub-tabs (`Libraries`, `Bindings`, `Explorer`, `Workers`) powered by live tag-invalidated RPC, with immediate catalog browsing + clickable `scope_prefixes` chips, smart Global doctor + prune (filtering false global `index-stale` notices for profiled libraries verified healthy), and per-library drift details.
- **Thread Info section (`experimental_threadInfoSection`):** compact summary of active libraries, scopes, and `expose_skill_root` gating in the thread's Info tab (hidden on unbound threads).
- **Thread Skills side-panel tab (`experimental_tab`) + command (`open-thread-skills`):** pause-aware (`experimental_useTabVisible`) thread-scoped catalog browsing and search, outline/full/resource preview, thread override/disable controls, and one-click **Insert `@skill`** into the composer draft.

### Scheduled Drift Monitoring (Phase 3)
- **Durable cron sweep (`bb.background.schedule`):** opt-in (`driftCheckEnabled: false` by default) hourly non-overlapping sweep that checks each library with `sourcesPath` via `skill-crib check --json` once its `driftCheckIntervalHours` window elapses, persisting `DriftSnapshot` records in plugin KV.
- **Deduplicated push alerts:** sends a BB push notification via `push-notifications` RPC only when a new drift revision fingerprint appears (gracefully skipped if `push-notifications` is unavailable).
- **CLI & UI visibility:** inspect or trigger checks anytime with `bb skill-crib drift [--check [<library>]]` or the `Check all` / per-library drift badges in `Libraries`.

## Settings

Editable via BB Settings or `bb plugin config skill-crib set <key> <value>`:

- `command` (default `"uvx"`): runner binary (`uvx` or path to a `skill-crib` executable).
- `packageSpec` (default `"skill-crib>=0.2.3,<0.3"`): package/wheel spec passed to `uvx --from=<spec> skill-crib` when `command` is `uvx`.
- `requestTimeoutMs` (default `15000`): per JSON-RPC request timeout in ms.
- `startupTimeoutMs` (default `25000`): cold worker spawn + `initialize` handshake timeout in ms.
- `workerIdleTtlMs` (default `600000`): idle eviction TTL in ms (`0` disables TTL eviction).
- `maxWorkers` (default `8`): maximum concurrent pooled `skill-crib serve` processes.
- `stateHome` (default `""`): optional absolute `SKILL_CRIB_HOME` override passed to child processes.
- `driftCheckEnabled` (default `false`): enable periodic `skill-crib check --json` runs for libraries with `sourcesPath`.
- `driftCheckIntervalHours` (default `24`): minimum hours between automatic drift checks per library (`1..168`).
- `driftCheckNotify` (default `true`): send a BB push notification when a scheduled run detects new drift.
- `driftCheckTimeoutMs` (default `180000`): per-library timeout in ms for `skill-crib check`.
- `remoteMirrorEnabled` (default `true`): lazily mirror opt-in `exposeSkillRoot` skill directories onto remote BB execution hosts via `bb.host`.
- `remoteMirrorMaxMb` (default `16`): maximum uncompressed size in MiB of one mirrored skill directory (`1..24`).
- `remoteMirrorTimeoutMs` (default `30000`): per-call timeout in ms for `bb.host` mirror sync RPCs (`5000..120000`).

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
bb skill-crib doctor [my-lib] [--prune]
bb skill-crib check my-lib [--sources /path/to/sources.json]
bb skill-crib drift [--check [my-lib]]
bb skill-crib mirror status [hostId]
bb skill-crib mirror clear [hostId] [--library my-lib]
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
