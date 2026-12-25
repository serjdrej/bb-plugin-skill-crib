Attach curated [skill-crib](https://github.com/serjdrej/skill-crib) libraries directly to BB projects and threads without configuring MCP servers per provider or paying token overhead on unbound projects.

## What you get

- **Native agent tools & flexible bindings:** `search_skills`, `read_skill`, and `read_skill_resource` plus concise dynamic instructions stay zero-overhead on unbound projects by default, with an optional global default mode (`bb skill-crib default --all`) and per-project/thread `--disable` opt-outs.
- **`@skill` composer mentions & v0.2.2 catalog:** search skills directly from the composer (with cached `skill-crib list --json` browsing on empty `@` and `@<lib>:` queries) and inject `read_skill(mode="auto")` context with a 24 KiB safety cap.
- **Skill Crib UI surfaces:** a dedicated sidebar page for managing libraries, bindings, browseable catalog + `scope_prefixes` chips, smart Global doctor + prune, and pooled workers, plus a Thread Info summary section and a thread Skills side-panel tab with one-click `@skill` insertion.
- **Scheduled drift monitoring, remote `bb.host` mirrors & CLI:** optional durable cron checks (`skill-crib check --json`) with per-library drift badges and deduplicated push notifications, lazy content-addressed cross-host `skill_root` mirroring for opt-in libraries on remote BB machines (zero overhead on single-machine setups), and the full `bb skill-crib` CLI (`library`, `default`, `bind`, `resolve`, `index`, `doctor`, `check`, `drift`, `mirror`, `status`, `restart`).

## Requirements

- `uvx` (from [uv](https://docs.astral.sh/uv/)) or an installed `skill-crib` (`>=0.2.3,<0.3`, compatible with `>=0.2.2`) binary on the BB server host.
- One or more local skill libraries accessible on the BB server host.
