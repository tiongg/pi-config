# PI Coding Agent guidelines

## Container layout

- This repo doubles as the host's pi agent dir. `pid` live-mounts shared config (`mcp.json`, `SYSTEM.md`, `AGENTS.md`, `skills/`, `extensions/`) from the host agent dir over the volume, so host and container see the same files with no copying.
- Container-local state stays in the `pi-agent-home` named volume at `/root/.pi/agent` (`settings.json`, `models-store.json`, `auth.json`, sessions): it embeds environment-specific packages and runtime caches, so it is deliberately not synced.
- Extensions live in `extensions/` at the repo root and are shared with the host. Edit them there and `/reload`; keep test files in `tests/` since pi loads every `.ts` under `extensions/`.
- Extension config lives in `config/<extension>.config.json` at the agent-dir root (e.g. `config/remote.config.json`), gitignored and live-mounted into containers by `pid`. Secrets (bot tokens, api keys) go there, never in `extensions/`.
- `auto-approve.ts` only activates when `PI_AUTO_APPROVE=1` (set in the sandbox image), so the host loading it is inert.
- Docker machinery stays in `container-setup/` (`Dockerfile.pi`, `pid`, `pibuild`); the image build context is the repo root.

## Style guide

- Prefer `type` over `interfaces`
- Put shared utility files in the `extentions/lib` directory
- Split files into logical seperatations whenever possible. For instance, a file for types like `telegram.types.ts`, or a file for http calls like `glm.service.ts`.
