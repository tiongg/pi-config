# PI Coding Agent guidelines

## Container layout

- This repo doubles as the host's pi agent dir. `pid` live-mounts shared config (`mcp.json`, `SYSTEM.md`, `AGENTS.md`, `skills/`, `extensions/`) from the host agent dir over the volume, so host and container see the same files with no copying.
- Container-local state stays in the `pi-agent-home` named volume at `/root/.pi/agent` (`settings.json`, `models-store.json`, sessions): it embeds environment-specific packages and runtime caches, so it is deliberately not synced.
- `auth.json` is shared from the host read-write (`PID_FORWARD_AUTH`). It must stay writable: anthropic OAuth rotates refresh tokens, so a container that cannot persist a refresh logs the host out.
- Extensions live in `extensions/` at the repo root and are shared with the host. Edit them there and `/reload`.
- `extensions/` is an npm workspace root (`extensions/package.json`). Each extension is a package `extensions/<name>/` with `index.ts` and a `package.json` named `@pi-agent/<name>`, declaring `pi.extensions: ["./index.ts"]`, runtime deps in `dependencies`, and host packages (`@earendil-works/*`) as optional `peerDependencies` with a `*` range. Deps hoist into `extensions/node_modules/` so they ride along with the container mount. Run `npm install` from the repo root (a `postinstall` installs the workspace).
- Dev-only deps (types, pi itself) go in the repo-root `package.json`, never in an extension package.
- Keep test files in `tests/`: pi loads every top-level `.ts` under `extensions/` and every folder with an `index.ts`.
- Extension config lives in `config/<extension>.config.json` at the agent-dir root (e.g. `config/remote.config.json`), gitignored and live-mounted into containers by `pid`. Secrets (bot tokens, api keys) go there, never in `extensions/`.
- `auto-approve` only activates when `PI_AUTO_APPROVE=1` (set in the sandbox image), so the host loading it is inert.
- Docker machinery stays in `container-setup/` (`pi.Dockerfile`, `pid`, `pibuild`); the image build context is the repo root.

## Style guide

- Prefer `type` over `interfaces`.
- Put shared utility files in the `extensions/lib` directory, imported by relative path (`../lib/...`). It is a plain folder, not a package.
- Split files into logical seperatations whenever possible. For instance, a file for types like `telegram.types.ts`, or a file for http calls like `zai.service.ts`.
- Always run the formatter (`npx prettier -w <file_name>`) after you are done with edits.
