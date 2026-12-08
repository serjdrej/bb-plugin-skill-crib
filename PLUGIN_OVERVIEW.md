Attach curated [skill-crib](https://github.com/serjdrej/skill-crib) libraries directly to BB projects and threads without configuring MCP servers per provider or paying token overhead on unbound projects.

## What you get

- Three native agent tools (`search_skills`, `read_skill`, `read_skill_resource`) exposed only to projects or threads that have an active binding.
- Dynamic system instructions injected only when bound, reflecting active scopes, operator notes, and multiple bound libraries when configured.
- Persistent pooled `skill-crib serve` stdio workers keyed by resolved profile for low-latency calls, automatic crash recovery, idle eviction, and clean teardown on reload.
- Cross-machine safety: workers run on the BB server host beside the libraries so threads on remote hosts work transparently, while `--expose-skill-root` is enabled only when the calling thread runs on the same host as the library.
- A full `bb skill-crib` CLI for registering libraries, binding scopes to projects or threads, inspecting resolved configs, and delegating `index`, `doctor`, and `check` directly to `skill-crib`.

## How it works

All `SKILL.md` parsing, scoping, aliases, IDF ranking, section slicing, path containment, and indexing stay in `skill-crib`. This plugin stores library references and per-project or per-thread bindings in BB server storage and routes native tool calls to pooled `skill-crib serve` subprocesses over JSON-RPC 2.0 stdio. Unbound projects receive zero tools, zero skills, and zero instruction tokens.

## Requirements

- `uvx` (from [uv](https://docs.astral.sh/uv/)) or an installed `skill-crib` (`>=0.2.1,<0.3`) binary available on the BB server host.
- One or more local skill libraries accessible on the BB server host.
