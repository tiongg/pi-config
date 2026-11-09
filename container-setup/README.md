# pi sandbox — deterministic project isolation

Run pi with **full control of one project directory** while making it
**impossible** for it to read, write, list, or delete anything else on the
host. CLI commands are auto-approved by a fast classifier model (the
active provider's fast tier, e.g. zai `glm-5.3-flash` or anthropic
`claude-haiku-5-5`), Claude-Code-"auto-mode" style: clearly destructive
commands are denied, ambiguous ones escalated to a single confirmation.

## Why this shape

Requirements and how they map:

| Requirement                                   | Mechanism                                                                                                                                               |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Full read/write/delete control of the project | `-v "$DIR:/workspace/<base>"` read-write bind mount (`<base>` = last two path components, e.g. `ottr-dev`, so each project gets its own session bucket) |
| Cannot read/list/delete anything outside it   | Nothing else is mounted — kernel-enforced (mount namespace), not policy-interpreted                                                                     |
| `/tmp` scratchpad                             | Container's own ephemeral `/tmp`                                                                                                                        |
| Explicit extra read permissions               | `pid --ro /path` mounts, read-only, at `/ro/<name>`                                                                                                     |
| Git: diffs, local commits                     | git in image; identity passed via env; `safe.directory` preconfigured                                                                                   |
| Git: push always manual                       | No credentials/SSH in container (can't push) **and** hard-blocked by the extension                                                                      |
| No approving every CLI call                   | `auto-approve` classifies with the active provider's fast-tier model; safe → run, destructive → denied, risky → one prompt                              |
| Deterministic, no way out                     | Docker boundary. The classifier is UX only; a wrong approval can only affect the container interior                                                     |

The earlier finding that motivated this: host-side sandboxing packages hook
`read`/`write`/`edit` but `ls`/`find`/`grep` bypass them. Inside the container
that entire class of bug stops mattering — there is no host path to leak.

## Files

The repo root doubles as the host's `~/.pi/agent`: shared pi config lives
there, docker machinery stays in `container-setup/`.

- `extensions/` — pi extensions shared by host and container (`auto-approve`
  classifier, `auto-session-name`, `clear`, `stats-footer`, `step-panel`, ...).
  An npm workspace: each extension is a package `extensions/<name>/` with a
  `package.json` (`pi.extensions: ["./index.ts"]`) and `index.ts`; runtime
  deps hoist into `extensions/node_modules/`, so they ride along with the
  mount and the image `COPY` (run `npm install` before `pibuild`). Shared
  code lives in `extensions/lib/` (plain folder, relative imports). auto-approve
  is inert outside the sandbox image (gated on
  `PI_AUTO_APPROVE=1`). Helper model calls (classifier, session naming) use
  the active provider's tier model from `extensions/lib/model-tiers.ts`
  (`fast`: zai `glm-5.3-flash`, anthropic `claude-haiku-5-5`), so they bill
  against whichever provider you are using.
- `tests/` — unit tests for the extensions (node:test, zero runtime deps;
  keep test files out of `extensions/`, since pi loads every `.ts` file there
  and the whole directory is mounted into the container)
- `package.json` — test scripts, dev-only deps (`@earendil-works/pi-coding-agent`
  pinned to the image's pi version, `@types/node`) for editor types, and a
  `postinstall` that installs the `extensions/` workspace; nothing here
  enters the Docker image
- `models-store.json` — zai and anthropic model definitions (no secrets);
  seeded into fresh volumes by the image. Gitignored local state: it also
  exists only on machines where pi has run, so a fresh clone needs a copy
  (or one `pi` run to regenerate it) before `pibuild`
- `mcp.json`, `skills/`, `AGENTS.md`, `SYSTEM.md`, ... — regular agent-dir
  config; `pid` live-mounts these into the container (see Config sync)
- `container-setup/pi.Dockerfile` — the sandbox image (node 24, git,
  ripgrep, jq, ffmpeg, imagemagick, bun, pi, seeded pi home). Build context is the **repo root**.
- `container-setup/entrypoint.sh` — image entrypoint: pre-warms the agent
  volume's package tree into the page cache, then `exec pi`. pi-subagents
  schedules a synchronous ESM preload (~4-5MB) one second after session
  start; on a cold container that freezes the TUI mid-interaction. Warming
  first moves the IO ahead of the first paint.
- `container-setup/pid` — host wrapper script. Also sets
  `NPM_CONFIG_CACHE` inside the volume so `npx -y pkg@latest` MCP servers
  (playwright) reuse the downloaded package across boots instead of
  re-fetching ~20MB through the ephemeral layer every start.
- `container-setup/pibuild` — host script: rebuild the image, optionally
  re-seed the volume's extensions
- `container-setup/pi.Dockerfile.dockerignore` — keeps the build context
  down to exactly what the Dockerfile COPYs (no auth.json, sessions, ...)

## Setup (one time)

```bash
cd ~/.pi/agent
docker build -t pi-sandbox -f container-setup/pi.Dockerfile .   # or run pibuild
chmod +x container-setup/pid container-setup/pibuild
cp container-setup/pid container-setup/pibuild ~/bin/   # or anywhere on PATH
```

First run in a project — **no login needed**: the wrapper forwards your
host `~/.pi/agent/auth.json` into the container read-write, so the zai and
anthropic credentials you already have on the host are reused automatically.

```bash
cd /root/smu/ottr/dev
pid
```

## Usage

```bash
pid                     # current directory
pid ~/projects/other    # explicit directory
pid --ro /root/some/ref # read-only extra mount at /ro/ref
pid -- -m <provider>/<model>   # pass flags to pi
```

## Tests

No test framework: Node 24 runs the TypeScript tests natively, and
`tests/pi-alias.mjs` resolves the `@earendil-works/*` imports to the
installed pi package the same way pi's own extension loader does.

```bash
npm test    # from the repo root: node --import ./tests/pi-alias.mjs --test tests/
```

(Run `npm install` once: the telegram tests import `grammy` from
`extensions/node_modules/`; the devDependencies only add editor types. If pi lives somewhere other than the global npm install, point
`PI_TEST_ROOT` at its package directory.)

The tests stub `ExtensionAPI`/`ExtensionContext` (see `tests/helpers.ts`)
and drive the extensions' exported functions and event handlers directly,
including the classifier's ALLOW/ASK/DENY, retry, and unavailable paths via
a fake model stream.

## Verify the boundary (recommended after first setup)

From inside pi, using `!` commands:

```text
!pwd                  # -> /workspace/<base> (e.g. /workspace/ottr-dev)
!ls /root             # -> only .pi, .bun, .gitconfig — no smu/, no host files
!ls /root/smu         # -> No such file or directory  (host path doesn't exist here)
!rm -rf /tmp/anything # fine: container-internal, disposable
!git push             # blocked by extension + no credentials anyway
```

Worst case `rm -rf /` inside the container: destroys only the container's
ephemeral layer. Restart with `pid` and the project is intact.

## Git inside the sandbox

- Local ops all work: `diff`, `log`, `add`, `commit`, `branch`, `merge`,
  `rebase`, ... Commits write through to the host repo via the bind mount.
- `user.name`/`user.email` come from the host repo's git config via
  `GIT_AUTHOR_*`/`GIT_COMMITTER_*` env vars — the wrapper reads them, so
  nothing about the host `~/.gitconfig` is exposed.
- **Push is impossible**: no HTTPS credentials, no SSH keys, no `gh` in the
  container, and `auto-approve` hard-blocks `git push` patterns
  deterministically. Push from the host as usual.
- `fetch`/`pull` work for public remotes (unauthenticated). Private remotes
  would need credentials, which would weaken the boundary — avoid.
- Husky hooks run inside the container; bun and node are installed for that.
- WSL note: keep projects on the WSL ext4 filesystem (`/root/...`), not
  `/mnt/c/...`, for sane bind-mount performance.

## The auto-approve extension

Decision order for every model-issued bash command:

1. **Hard blocks** (deterministic, no model involved): `git push` in any
   form, including `git -C /workspace push`, `... && git push`.
2. **Fast path**: simple single commands with no shell metacharacters
   (`;&|<>` etc.) from a safe list — read-only tools and local git subcommands
   (`status diff log show commit branch merge rebase ...`) — auto-approved
   with zero model calls.
3. **Classifier**: everything else goes to the active provider's fast-tier
   model (`glm-5.3-flash` on zai, `claude-haiku-5-5` on anthropic) with a fixed
   safety prompt. The model must answer by calling a `verdict` tool
   (`{ verdict: ALLOW | ASK | DENY, summary }`), forced through `toolChoice`
   with reasoning off. Invalid responses are retried, up to 3 attempts.
   - Only `anthropic-messages` and `openai-completions` (zai) models are
     supported. Anthropic models that cannot turn thinking off
     (`claude-sonnet-5-5`, `claude-opus-5-5`) are rejected, since Anthropic
     refuses forced tool use with thinking on.
   - `ALLOW` → run.
   - `DENY` → blocked without a prompt: wiping `/`, `/workspace`, home or
     `.git`, destroying disks, production deploys, destructive SQL on
     non-local databases, deleting remote resources, package publishing,
     `docker push`. The reason carries the summary and tells the model not to
     work around it; step-panel shows the row with a `✗`.
   - `ALLOW` and `DENY` are cached per command string.
4. **Escalation**: one confirmation prompt. Declining blocks the command
   with a reason the model can see.
   - `ASK` → `Classifier asked for approval. Approve?`, then the summary and
     the command.
   - Classifier unavailable (no model, unsupported api, thinking cannot be
     disabled, timeout, stream error, or 3 invalid responses) →
     `Classifier unavailable (<cause>). Approve?`, then the command.

Override the classifier model with env vars in `docker run`/Dockerfile:
`PI_APPROVAL_PROVIDER` and `PI_APPROVAL_MODEL` (e.g. `zai` /
`glm-5.3-flash`); both must be set, otherwise the fast tier is used. It
only activates when `PI_AUTO_APPROVE=1` (set in the sandbox image); the
shared `extensions/` dir also loads on the host, where the extension stays inert on purpose.

Remember: the classifier is **UX, not security**. Worst case it auto-runs a
command that the prompt tells it is safe — and that command can only touch
`/workspace` (git-backed) or disposable container state. The deterministic
guarantees live in the container, not in any model.

## Config sync (host -> container)

`pid` live-mounts agent-dir config from the host agent dir (default
`~/.pi/agent`, i.e. this repo) over the volume's stale seeded copies, the
same layering trick as the auth forward: `mcp.json`, `SYSTEM.md`,
`APPEND_SYSTEM.md`, `AGENTS.md`, `skills/`, `extensions/`, `prompts/`,
`themes/`, `keybindings.json`, `models.json` (missing entries are skipped).

- Host edits show up immediately (`/reload` inside pi). Nothing needs to be
  copied around ever again.
- **Write access depends on the project**. When the project dir is the host
  agent dir itself (same physical path), every synced path is read-write,
  so container-side writes (e.g. `pi mcp add`) persist to the host copy.
  In any other project every synced path is read-only except `config/`,
  which stays read-write because `telegram-remote` writes
  `config/.telegram-remote.lock` at runtime. Why: host pi loads or executes
  `extensions/`, `mcp.json`, `SYSTEM.md`, and `skills/`, and `pid` itself
  runs `extensions/lib/clipboard/*.ts` on the host, so a writable mount lets
  a container plant code that runs on the host. In the agent repo the
  project mount already exposes those files read-write, so the sync adds
  nothing there.
- `PID_SYNC_RO=1` forces every synced path read-only (including
  `config/`), `PID_SYNC_RO=0` forces every synced path read-write; any other
  non-empty value is an error. When the sync is on, `pid` prints the chosen
  mode as one line on stderr, e.g. `pid: agent config read-only except
config/ (set PID_SYNC_RO=0 to allow writes)`.
- **settings.json and models-store.json are deliberately not synced**: the
  host settings load `pi-sandbox`/`pi-permission-system` (OS-level host
  packages that must not run inside Docker), and the models store carries
  update-check timestamps both sides write. The volume keeps its own; fresh
  volumes are seeded by the image. Override with `PID_SYNC_PATHS` if you
  disagree.
- Caveat: single-file bind mounts pin the inode. If an editor replaces the
  host file (rename + write, as `sed -i`/vim do) while a container runs, the
  running container keeps the old copy until the next `pid`. Directory
  mounts (`skills/`, `extensions/`, ...) see edits immediately.
- Controls: `PID_SYNC=0` disables, `PID_SYNC_RO=1`/`0` forces the mode,
  `PID_SYNC_PATHS="..."` overrides the list, `PID_HOST_AGENT_DIR` points at
  the source dir (same variable the auth forward uses).

## Credential forwarding

`pid` bind-mounts the host's `~/.pi/agent/auth.json` into the container at
`/root/.pi/agent/auth.json` **read-write**, layered on top of the named
volume. The container therefore shares the host's logins (whichever
providers are logged in, e.g. zai and the anthropic subscription) and never
needs `/login` — not even once.

- Besides the config sync above, container-local state stays in the volume:
  sessions, settings, and the models store never cross the boundary.
- Read-write is required: anthropic OAuth rotates the refresh token on
  every refresh. A read-only container would refresh, fail to persist the
  new token, and leave the host holding a revoked one ("OAuth refresh
  failed", i.e. logged out). With a shared file, whoever refreshes writes
  the new token for everyone, and `/login`/`/logout` in the container
  apply to the host too.
- pi writes auth.json in place, so the single-file mount sees host updates.
  Its `auth.json.lock` lives next to the file, which differs between host
  and container, so a refresh by both within the same second can still
  race. Rare in practice; `/login` again if it happens.
- The key inside is visible to root inside the container — the same trust
  level pi already needs to call the model at all.
- Disable with `PID_FORWARD_AUTH=0`, or point at another agent dir with
  `PID_HOST_AGENT_DIR=/path`.
- Alternative (no file mount): add `"apiKey": "${ZAI_API_KEY}"` to the zai
  provider entry in the container's models config and pass
  `-e ZAI_API_KEY` instead — pi supports `$NAME` env interpolation in
  `models.json`.

## Reaching host ports from the sandbox

`pid` passes `--add-host host.docker.internal:host-gateway`, so services
running on the host are reachable from inside the container at
`host.docker.internal:<port>` (e.g. `curl http://host.docker.internal:3000`).

- Host services must listen on a non-loopback address (`0.0.0.0`, or the
  bridge IP `172.17.0.1`). Services bound to `127.0.0.1` only are not
  reachable through the alias.
- For loopback-only services, run `PID_NETWORK=host pid`. That shares the
  host network namespace: container processes can then reach every
  host-local service and bind host ports. Treat it as a per-run exception,
  not a default.

## Clipboard bridge (pasting images)

The container has no access to the host clipboard, so `pid` starts a small
host helper (`extensions/lib/clipboard/clipboard-bridge.ts`) for the
lifetime of the run. pi inside the container asks it for the clipboard image
through files in a shared directory and gets back the image, "no image", or
a reason it could not read one. Clipboard text is never served.

- Each run gets its own directory, `mktemp -d` under
  `$PID_HOST_AGENT_DIR/tmp/clipboard/`, mounted at `/run/pi-clipboard`
  (`PI_CLIPBOARD_BRIDGE` points pi at it). On exit `pid` stops the helper
  and deletes the directory. `pid` records the helper's PID in
  `helper.pid`. Directories left behind by a killed run are
  removed by the next `pid`: right away when the recorded helper is no
  longer running, or after a minute when `helper.pid` is missing (a run
  that is still starting has not written it yet).
- Requires host `node` 24 or newer (it runs the `.ts` file directly). With
  an older or missing node, `pid` prints a warning and runs without the
  bridge.
- If the directory cannot be created, `pid` prints a warning and runs
  without the bridge.
- The helper reads the clipboard with the host's own tools: `osascript` on
  macOS, `powershell.exe` on WSL, and `wl-clipboard` (Wayland) or `xclip`
  (X11) on Linux, which must be installed.

`pid` also forwards the host terminal's identity variables when set
(`TERM_PROGRAM`, `TERM_PROGRAM_VERSION`, `KITTY_WINDOW_ID`, `WEZTERM_PANE`,
`ITERM_SESSION_ID`, `GHOSTTY_RESOURCES_DIR`, `WT_SESSION`, `COLORTERM`,
`WARP_SESSION_ID`, `WARP_TERMINAL_SESSION_UUID`, `TMUX`,
`TERMINAL_EMULATOR`) and pi's own terminal overrides (`PI_IMAGE_PROTOCOL`,
`PI_TRUE_COLOR`, `PI_HYPERLINKS`), so pi inside the container detects the
same image support as on the host.

## Updating

- **pi version**: edit the pin in `pi.Dockerfile`, rebuild (`pibuild`). The named volume
  keeps your login, settings, and sessions. Keep the `@earendil-works/pi-coding-agent`
  devDependency in `package.json` in sync with the same pin so tests keep resolving.
- **Extension / settings / models**: the volume shadows the image's seeded
  copies after first use - except that `pid` live-mounts extensions,
  mcp.json, skills, and system prompts from the host agent dir anyway (see
  Config sync), so day-to-day edits need neither `--sync` nor a rebuild.
  With `PID_SYNC=0`, update the volume's extensions directly:

  ```bash
  pibuild --sync   # rebuild image + cp extensions/ into the volume
  ```

- **Nuclear reset** (wipes login, sessions, settings):
  `docker volume rm pi-agent-home`

## Honest limitations

- The Docker daemon is root-equivalent on the host. The container is the
  boundary; never mount `/var/run/docker.sock` or extra host paths into it.
- Network egress from the container is **unrestricted by default** (needed
  for api.anthropic.com and api.z.ai). Code could exfiltrate project
  contents to arbitrary hosts. Host ports are likewise reachable at
  `host.docker.internal` (previous section). If that matters, restrict the
  container network or route egress through a proxy allowlist
  (api.anthropic.com, api.z.ai, github.com, your registry).
- The named volume holds container-local pi state; with credential
  forwarding enabled, the shared host `auth.json` (read-write) provides the
  provider credentials (zai API key, anthropic OAuth tokens). Anything
  running inside the container as root could read it,
  the same trust level as any tool using the agent. In the agent repo
  the config sync mounts are read-write (elsewhere only `config/` is), so
  container code could modify host config files there. They are
  git-backed, but treat edits you did not make skeptically.
- In any project the agent can still write `.git/hooks/` or set
  `core.hooksPath` in `.git/config`, which runs on the next host git
  command. Closing that needs `.git/config` read-only, which breaks normal
  git use in the container.
- While a `pid` session runs, any process in the container, including the
  agent's bash tool, can request the current host clipboard image: the
  bridge cannot tell a `ctrl+v` from `touch /run/pi-clipboard/req-<uuid>`.
  Clipboard text is never served.
- Bind mount ownership: files created in the container are owned by root,
  matching this WSL setup. On multi-user hosts, match UIDs.
- Prompt injection can still steer the model into doing things _inside_ the
  project (e.g. deleting project files, writing a bad commit). That is
  explicitly accepted here: the project is git-backed and the requirement
  grants full control. Back up before risky work.
