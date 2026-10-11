# PI Coding Agent guidelines

## Container layout
- `/workspace` is a bind mount: files here (`AGENTS.md`, `container-setup/`) are read live by pi, no sync needed.
- pi state lives in the `pi-agent-home` named volume at `/root/.pi/agent` (extensions, settings.json, models-store.json, auth.json, sessions).
- Extensions are loaded from `/root/.pi/agent/extensions/`, seeded from `container-setup/extensions/` only on first volume use. After editing an extension there, copy it into `/root/.pi/agent/extensions/` (or run `pibuild --sync` on the host) and `/reload`, otherwise changes will not show up.

## Style
- Avoid using em-dashes. Use a normal dash ('-') if needed.
- Be clear and concise when talking. Avoid using flowery language or long proses to describe a simple change.
- When coding, avoid leaving comments everywhere. Only use comments to document tricky knowledge.
- Remove deadcode whenever possible.
- Never use emojis unless explicitly told to.
- Never commit unless told to.
- When commiting, omit co-authors. Keep the commit message short and sweet, and use sementic commit messages.
