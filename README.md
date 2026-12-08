# bb-plugin-skill-crib

Native BB plugin (`@get-bb/plugin-sdk`) integrating [skill-crib](https://github.com/serjdrej/skill-crib) (`>=0.2.1,<0.3`) into BB agent threads.

## Features (Phase 1 — Backend MVP)

- **Native agent tools (`search_skills`, `read_skill`, `read_skill_resource`):** registered via `bb.agents.registerTool` with flat schemas matching `skill-crib`.
- **Zero-overhead conditional configuration:** projects and threads without bindings receive `tools: []`, `skills: []`, and `null` instructions.
- **Single- and multi-library bindings:** bind one or multiple libraries to a project or override per thread. When a single library is bound, the advertised schemas omit the `library` parameter (100% parity with `skill-crib`). When multiple libraries are bound, `configure()` narrows the schemas to require `library` from an enum of bound library IDs.
- **Pooled `skill-crib serve` stdio workers:** persistent MCP `2025-11-25` JSON-RPC 2.0 workers keyed by resolved profile, with strict FIFO serialization, timeouts, crash retry with circuit breaker, LRU cap, idle TTL eviction, and graceful shutdown.
- **Cross-machine safety:** `server.ts` runs on the BB server host next to the libraries so remote hosts work seamlessly; `--expose-skill-root` is gated fail-closed on `threadHostId === libraryHostId`.
- **Declarative CLI (`bb skill-crib`):** manage libraries, bindings, resolved profiles, worker status/restart, and delegate `index`, `doctor`, and `check` directly to `skill-crib`.

## Settings

Editable via BB Settings or `bb plugin config skill-crib set <key> <value>`:

- `command` (default `"uvx"`): runner binary (`uvx` or path to a `skill-crib` executable).
- `packageSpec` (default `"skill-crib>=0.2.1,<0.3"`): package/wheel spec passed to `uvx --from <spec> skill-crib` when `command` is `uvx`.
- `requestTimeoutMs` (default `15000`): per JSON-RPC request timeout in ms.
- `startupTimeoutMs` (default `25000`): cold worker spawn + `initialize` handshake timeout in ms.
- `workerIdleTtlMs` (default `600000`): idle eviction TTL in ms (`0` disables TTL eviction).
- `maxWorkers` (default `8`): maximum concurrent pooled `skill-crib serve` processes.
- `stateHome` (default `""`): optional `SKILL_CRIB_HOME` override passed to child processes.

## CLI Quick Reference

```sh
# Discover libraries already registered in ~/.skill-crib/config.json (read-only)
bb skill-crib library discover [--import]

# Register a library manually
bb skill-crib library add my-lib --path /path/to/library --scope core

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
```
