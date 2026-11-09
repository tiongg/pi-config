# pi-agent

My [pi](https://github.com/earendil-works/pi) agent dir: extensions, skills, prompts, MCP config and a Docker sandbox. Clone it as `~/.pi/agent` and pi picks everything up.

## Setup

Requires Node 24+ and pi.

```bash
git clone git@github.com:tiongg/pi-config.git ~/.pi/agent
cd ~/.pi/agent
npm install
```

`npm install` installs the dev tooling at the root, then (via `postinstall`) the extension workspace into `extensions/node_modules/`.

Start `pi`. All extensions in `extensions/` load automatically.

Some extensions read config from `config/<extension>.config.json` (gitignored). See the extension's README, e.g. [telegram-remote](extensions/telegram-remote/README.md).

### Docker sandbox (optional)

See [container-setup/README.md](container-setup/README.md). Run `npm install` before building the image.

## Layout

```
.
├── extensions/              # npm workspace, auto-loaded by pi
│   ├── package.json         # workspace root
│   ├── lib/                 # shared code (plain folder, not a package)
│   └── <name>/
│       ├── package.json     # @pi-agent/<name>, pi.extensions: ["./index.ts"]
│       └── index.ts
├── tests/                   # node:test suites for the extensions
├── skills/
├── container-setup/         # Dockerfile, pid, pibuild
├── scripts/                 # host diagnostics (paste-probe.mjs: what your paste key sends)
├── mcp.json
├── SYSTEM.md
└── AGENTS.md
```

## Adding an extension

1. Create `extensions/my-ext/index.ts`:

   ```ts
   import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

   export default function (pi: ExtensionAPI) {
     pi.registerCommand('hello', {
       description: 'Say hello',
       handler: async (_args, ctx) => ctx.ui.notify('Hello!', 'info'),
     });
   }
   ```

2. Create `extensions/my-ext/package.json`:

   ```json
   {
     "name": "@pi-agent/my-ext",
     "private": true,
     "type": "module",
     "pi": { "extensions": ["./index.ts"] },
     "peerDependencies": { "@earendil-works/pi-coding-agent": "*" },
     "peerDependenciesMeta": {
       "@earendil-works/pi-coding-agent": { "optional": true }
     }
   }
   ```

3. Runtime deps: `npm install <pkg> -w @pi-agent/my-ext --prefix extensions`. Dev-only deps go in the root `package.json`.
4. Run `/reload` in pi.

## Tests

```bash
npm test
```

Tests live in `tests/`, not in `extensions/`. Pi would try to load a stray `.ts` file there as an extension.
