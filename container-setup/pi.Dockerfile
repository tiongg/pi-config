# Build from the REPO ROOT, not this directory (or run `pibuild`):
#   docker build -t pi-sandbox -f container-setup/pi.Dockerfile .

FROM node:24-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      bash ca-certificates git ripgrep curl unzip procps \
      jq ffmpeg imagemagick \
 && rm -rf /var/lib/apt/lists/*

# bun - project tooling
ENV BUN_INSTALL=/root/.bun
ENV TZ=Asia/Singapore
RUN curl -fsSL https://bun.sh/install | bash \
 && ln -s /root/.bun/bin/bun /usr/local/bin/bun \
 && ln -s /root/.bun/bin/bunx /usr/local/bin/bunx

# Pinned; keep in sync with the devDependency in package.json.
RUN npm install -g --ignore-scripts @earendil-works/pi-coding-agent@1.5.0
# Pi memory qmd search
RUN npm install -g @tobilu/qmd

# Enable the auto-approve extension: it is inert unless this is set, so the
# shared agent dir can load the same file on the host without ever
# auto-approving anything there.
ENV PI_AUTO_APPROVE=1

# Only seeds a fresh named volume; afterwards the volume wins and `pid`
# live-mounts host config over it. settings.json comes from
# container-settings.json because the host's settings load host-only
# packages (pi-sandbox, pi-permission-system) that are wrong inside Docker.
COPY models-store.json          /root/.pi/agent/models-store.json
COPY mcp.json                   /root/.pi/agent/mcp.json
COPY extensions/                /root/.pi/agent/extensions/
COPY container-settings.json    /root/.pi/agent/settings.json

RUN git config --global --add safe.directory /workspace \
 && git config --global --add safe.directory '*' \
 && git config --global init.defaultBranch main

COPY container-setup/entrypoint.sh /usr/local/bin/pi-entrypoint
RUN chmod +x /usr/local/bin/pi-entrypoint

WORKDIR /workspace
ENTRYPOINT ["pi-entrypoint"]
