---
name: skill-crib
description: Manage skill-crib libraries, project/thread scope bindings, search indexes, and health diagnostics via `bb skill-crib`.
---

# Skill Crib BB Plugin

Use this skill when inspecting or managing skill-crib library bindings, indexes, or health in BB.

## Reading skills in a bound thread

When a project or thread is bound to one or more skill-crib libraries, BB exposes three native tools directly to the session:

- `search_skills` — find skills by task or domain words.
- `read_skill` — read a skill (`auto` returns an outline for bodies over 4096 bytes when the outline is smaller than the body; pass `section="<heading>"` or `mode="full"`).
- `read_skill_resource` — read a file listed in a skill's `resources` array.

If multiple libraries are bound to the session, pass the required `library` parameter matching one of the bound library IDs listed in the session instructions.

## CLI commands (`bb skill-crib`)

Library paths live on the BB server host where `skill-crib serve` workers execute. Changes to bindings take effect on the next session start or resume.

- `bb skill-crib library list [--json]` — list registered libraries.
- `bb skill-crib library discover [--import] [--json]` — read-only inspection of `~/.skill-crib/config.json`.
- `bb skill-crib library add <id> [--path <dir>] [--scope <prefix> | --clear-scopes] [--aliases <file> | --clear-aliases] [--lexicon <tag-or-path> | --clear-lexicons] [--instructions-note <text> | --clear-instructions-note] [--sources <file> | --clear-sources] [--expose-skill-root | --no-expose-skill-root] [--host <hostId> | --clear-host]` — register or update a library (preserves unspecified fields on update; `--path` is required when creating).
- `bb skill-crib library remove <id> [--force]` — remove a library.
- `bb skill-crib default [--all | --explicit] [--json]` — inspect or toggle global default access for sessions without an explicit project or thread binding (`--all` exposes every registered library by default; `--explicit` restores zero-overhead opt-in).
- `bb skill-crib bindings [--project <id> | --thread <id>] [--json]` — inspect global default mode and explicit bindings.
- `bb skill-crib bind (--project <id> | --thread <id>) (--library <id> [--scope <prefix> | --clear-scopes] [--aliases <file> | --clear-aliases] [--lexicon <tag-or-path> | --clear-lexicons] [--instructions-note <text> | --clear-instructions-note] [--expose-skill-root | --no-expose-skill-root] [--append] | --disable)` — bind/override scopes or opt a project/thread out.
- `bb skill-crib unbind (--project <id> | --thread <id>) [--library <id>]` — remove a binding or detach one library.
- `bb skill-crib resolve [--project <id>] [--thread <id>] [--host <hostId>] [--json]` — preview resolved tools, scopes, `expose_skill_root` gating, and instructions.
- `bb skill-crib index <library-id> [--allow-unavailable] [--aliases <file>] [--lexicon <tag-or-path>]...` — rebuild search index via `skill-crib index` (automatically resets pooled workers for that library on success).
- `bb skill-crib doctor [<library-id>] [--aliases <file>] [--lexicon <tag-or-path>]... [--prune] [--json]` — run smart structured health checks via `skill-crib doctor --json` (aggregates state root + per-library checks when `<library-id>` is omitted).
- `bb skill-crib check <library-id> [--sources <file>] [--json]` — check upstream source drift via `skill-crib check --json` (exit 0 = up-to-date, exit 3 = drift) and update stored drift snapshot.
- `bb skill-crib drift [<library-id>] [--check] [--json]` — inspect cached drift snapshots or trigger immediate checks for libraries with `sourcesPath`.
- `bb skill-crib mirror status [<host-id>] [--json]` — inspect materialized remote `skill_root` mirror revisions on connected remote BB hosts.
- `bb skill-crib mirror clear [<host-id>] [--library <id>] [--json]` — clear materialized remote `skill_root` mirror revisions on connected remote BB hosts.
- `bb skill-crib status [--ping] [--json]` — inspect settings and active pooled workers.
- `bb skill-crib restart [<library-id>]` — gracefully restart pooled workers.

## Operating constraints

- Never edit a skill library through `skill-crib` tools; the tool surface is strictly read-only.
- `--expose-skill-root` is opt-in: same-host sessions receive the local directory directly (`local`), while remote execution hosts lazily mirror the skill's servable directory via `bb.host` when `remoteMirrorEnabled` is `true` (`mirrored`), degrading fail-closed to no `skill_root` if mirroring is disabled or fails.
- Precedence: thread binding > project binding > global default (`--all` when enabled) > unbound (`tools: []`). Use `bb skill-crib bind --project <id> --disable` or `--thread <id> --disable` to opt a target out.
- Companion MCP/CLI dependencies: `bb-plugin-skill-crib` only serves skill texts, resources, and opt-in `skill_root` mirrors — it does not install or run domain MCP servers or CLIs. When onboarding a library, check whether its skills require companion MCP servers, CLIs, or API keys (for example via `bb agent-plugins`, passing a `--no-skills` flag if supported to avoid duplicating skills) and document any required `serverId` / invocation hint in `--instructions-note`.
