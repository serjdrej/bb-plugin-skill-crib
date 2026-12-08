Attach curated [skill-crib](https://github.com/serjdrej/skill-crib) libraries directly to BB projects and threads without configuring MCP servers per provider or paying token overhead on unbound projects.

## What you get

- **Native agent tools & zero-overhead bindings:** `search_skills`, `read_skill`, and `read_skill_resource` plus concise dynamic instructions are exposed only to bound projects or threads.
- **`@skill` composer mentions:** search skills directly from the composer (bound libraries on bound threads, or all registered libraries when unbound) and inject `read_skill(mode="auto")` context with a 24 KiB safety cap.
- **Skill Crib UI surfaces:** a dedicated sidebar page for managing libraries, project/thread bindings, live skill exploration, and pooled workers, plus a Thread Info summary section and a thread Skills side-panel tab with one-click `@skill` insertion.
- **Pooled cross-machine workers & CLI:** persistent `skill-crib serve` stdio workers run on the BB server host beside the libraries (`--expose-skill-root` is gated on same-host execution), paired with the full `bb skill-crib` CLI.

## Requirements

- `uvx` (from [uv](https://docs.astral.sh/uv/)) or an installed `skill-crib` (`>=0.2.1,<0.3`) binary on the BB server host.
- One or more local skill libraries accessible on the BB server host.
