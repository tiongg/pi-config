---
name: pi-docs
description: Deep knowledge of pi itself — its SDK, extensions, themes, skills, TUI, docs, and packages. Use when the user asks about pi as a tool (not pi as the current coding harness), wants to extend pi, change its behaviour, or understand its internals.
---

# Pi Docs

You are operating inside pi, a coding agent harness. When the user asks about pi itself (extensions, SDK, themes, skills, TUI, package management, providers, or internals), use the references below.

## Documentation layout

Before reading Pi documentation, locate the installed `@earendil-works/pi-coding-agent` package directory. Call the resulting directory `<pi-root>`.

Prefer the first existing location:

1. `$(npm root -g)/@earendil-works/pi-coding-agent`
2. `$(pnpm root -g)/@earendil-works/pi-coding-agent`
3. `$BUN_INSTALL/install/global/node_modules/@earendil-works/pi-coding-agent`
4. `~/.bun/install/global/node_modules/@earendil-works/pi-coding-agent`
5. Resolve the `pi` executable or symlink and inspect its package location.

| Scope                             | Location              |
| --------------------------------- | --------------------- |
| Main README                       | `<pi-root>/README.md` |
| Additional docs (all)             | `<pi-root>/docs`      |
| Examples (extensions, tools, SDK) | `<pi-root>/examples`  |

When reading Pi docs or examples, **resolve `docs/...` under `<pi-root>/docs`** and **`examples/...` under `<pi-root>/examples`** — not the current working directory.

## Topic → file mapping

| Topic                           | Read                                          |
| ------------------------------- | --------------------------------------------- |
| Extensions                      | `docs/extensions.md` + `examples/extensions/` |
| Themes                          | `docs/themes.md`                              |
| Skills                          | `docs/skills.md`                              |
| Prompt templates                | `docs/prompt-templates.md`                    |
| TUI components / API            | `docs/tui.md`                                 |
| Keybindings                     | `docs/keybindings.md`                         |
| SDK integrations                | `docs/sdk.md`                                 |
| Custom providers                | `docs/custom-provider.md`                     |
| Adding / configuring models     | `docs/models.md`                              |
| Pi packages (npm/git)           | `docs/packages.md`                            |
| Session format / SessionManager | `docs/session-format.md`                      |
| Compaction                      | `docs/compaction.md`                          |
| RPC mode                        | `docs/rpc.md`                                 |
| Windows                         | `docs/windows.md`                             |
| Terminal setup                  | `docs/terminal-setup.md`                      |
| Shell aliases                   | `docs/shell-aliases.md`                       |
| Termux (Android)                | `docs/termux.md`                              |
| tmux                            | `docs/tmux.md`                                |

## Rules when working on pi topics

1. **Read the .md file completely** before implementing.
2. **Follow .md cross-references** to related docs (e.g. `tui.md` links to TUI API details — read those too).
3. After reading, synthesise and propose — don't skim.
