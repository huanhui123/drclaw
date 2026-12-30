# ---------------------------------------------------------------------------
# Dr. Claw — production image
#
# Layout:
#   /app          application code
#   /data         SQLite DB, JWT secret, session transcripts (~/.dr-claw), CLI creds
#   /workspaces   research projects created from the UI
#
# Build:  docker build -t dr-claw .
# Run:    docker compose up -d --build
# ---------------------------------------------------------------------------

# ---- Stage 0: official Hiddify core (static binary) ------------------------
# Provides the proxy engine + Clash API behind Settings → Hiddify so the server
# can connect to subscription profiles on its own (no host-side Hiddify/tunnel).
FROM ghcr.io/hiddify/hiddify-core:latest AS hiddify-core

# ---- Stage 1: production dependencies (native modules compile here) --------
FROM node:22-bookworm-slim AS prod-deps
WORKDIR /app

# Electron / Playwright are dev-only; never download their binaries.
# npm's default 15 sockets get reset by some networks — throttle and retry.
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1 \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    npm_config_maxsockets=5 \
    npm_config_fetch_retries=5 \
    npm_config_fetch_retry_mintimeout=20000 \
    npm_config_fetch_retry_maxtimeout=120000 \
    npm_config_fetch_timeout=300000 \
    npm_config_nodedir=/usr/local

# deb.debian.org is unreachable from some networks and plain HTTP gets a 502
# from CDNs, so default to an HTTPS mirror. The slim image ships without CA
# certificates, hence the one-off unverified fetch to install them.
ARG APT_MIRROR=mirrors.aliyun.com
RUN APT_OPTS="-o Acquire::Retries=10 -o Acquire::http::Timeout=120 -o Acquire::https::Timeout=120 -o Acquire::http::Pipeline-Depth=0" \
 && sed -i "s|http://deb.debian.org|https://${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
 && apt-get $APT_OPTS -o Acquire::https::Verify-Peer=false -o Acquire::https::Verify-Host=false update \
 && apt-get $APT_OPTS -o Acquire::https::Verify-Peer=false -o Acquire::https::Verify-Host=false install -y --no-install-recommends ca-certificates \
 && apt-get $APT_OPTS update \
 && apt-get $APT_OPTS install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
# The postinstall hook (fix-node-pty.js) runs during npm ci, so scripts must
# already be present — `COPY . .` happens later in the builder stage.
COPY scripts ./scripts
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --no-audit --no-fund

# ---- Stage 2: frontend bundle ---------------------------------------------
FROM node:22-bookworm-slim AS builder
WORKDIR /app

ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1 \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    NODE_OPTIONS=--max-old-space-size=4096 \
    npm_config_maxsockets=5 \
    npm_config_fetch_retries=5 \
    npm_config_fetch_retry_mintimeout=20000 \
    npm_config_fetch_retry_maxtimeout=120000 \
    npm_config_fetch_timeout=300000 \
    npm_config_nodedir=/usr/local

ARG APT_MIRROR=mirrors.aliyun.com
RUN APT_OPTS="-o Acquire::Retries=10 -o Acquire::http::Timeout=120 -o Acquire::https::Timeout=120 -o Acquire::http::Pipeline-Depth=0" \
 && sed -i "s|http://deb.debian.org|https://${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
 && apt-get $APT_OPTS -o Acquire::https::Verify-Peer=false -o Acquire::https::Verify-Host=false update \
 && apt-get $APT_OPTS -o Acquire::https::Verify-Peer=false -o Acquire::https::Verify-Host=false install -y --no-install-recommends ca-certificates \
 && apt-get $APT_OPTS update \
 && apt-get $APT_OPTS install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
COPY scripts ./scripts
RUN --mount=type=cache,target=/root/.npm \
    npm ci --no-audit --no-fund

COPY . .
RUN npm run build

# ---- Stage 3: runtime ------------------------------------------------------
FROM node:22-bookworm-slim AS runtime

# tini reaps terminal child processes, gosu drops privileges after the
# entrypoint fixes mount ownership, python3 backs the optional research
# tooling (news feeds, MCP bridges). TeX Live lets the paper-writing skills
# compile .tex/.bib into PDF inside the container (elsarticle/highlights via
# texlive-publishers; xelatex + ctex for Chinese papers).
ARG APT_MIRROR=mirrors.aliyun.com
RUN APT_OPTS="-o Acquire::Retries=10 -o Acquire::http::Timeout=120 -o Acquire::https::Timeout=120 -o Acquire::http::Pipeline-Depth=0" \
 && sed -i "s|http://deb.debian.org|https://${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
 && apt-get $APT_OPTS -o Acquire::https::Verify-Peer=false -o Acquire::https::Verify-Host=false update \
 && apt-get $APT_OPTS -o Acquire::https::Verify-Peer=false -o Acquire::https::Verify-Host=false install -y --no-install-recommends ca-certificates \
 && apt-get $APT_OPTS update \
 && DEBIAN_FRONTEND=noninteractive apt-get $APT_OPTS install -y --no-install-recommends \
      tini gosu python3 tzdata \
      texlive-latex-base texlive-latex-recommended texlive-latex-extra \
      texlive-publishers texlive-science texlive-fonts-recommended \
      texlive-bibtex-extra biber latexmk \
      texlive-xetex texlive-lang-chinese \
 && rm -rf /var/lib/apt/lists/*

# lmodern.sty (Latin Modern) ships outside texlive-fonts-recommended on
# Debian but is required by many elsarticle/Elsevier templates. Kept in its
# own layer so the heavy TeX Live layer above stays cached.
RUN APT_OPTS="-o Acquire::Retries=10 -o Acquire::http::Timeout=120 -o Acquire::https::Timeout=120 -o Acquire::http::Pipeline-Depth=0" \
 && sed -i "s|http://deb.debian.org|https://${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
 && apt-get $APT_OPTS update \
 && DEBIAN_FRONTEND=noninteractive apt-get $APT_OPTS install -y --no-install-recommends lmodern \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

ENV NODE_ENV=production \
    PORT=3001 \
    HOST=0.0.0.0 \
    TZ=Asia/Shanghai \
    HOME=/data/home \
    DATABASE_PATH=/data/db/auth.db \
    WORKSPACES_ROOT=/workspaces

COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --from=builder --chown=node:node /app/dist ./dist
COPY --chown=node:node server ./server
COPY --chown=node:node shared ./shared
COPY --chown=node:node skills ./skills
COPY --chown=node:node public ./public
COPY --chown=node:node scripts ./scripts
COPY --from=hiddify-core /hiddify/hiddify-core /usr/local/bin/hiddify-core
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh /usr/local/bin/hiddify-core

# Optional agent CLIs. The app also works without them (DeepSeek / OpenRouter /
# local models), but Claude Code, Gemini CLI and Codex shells need a binary.
# Note: authenticating a CLI inside a container needs its token env var or a
# mounted credential directory — see docs/docker.zh-CN.md.
ARG INSTALL_AGENT_CLIS=false
RUN if [ "$INSTALL_AGENT_CLIS" = "true" ]; then \
      npm install -g @anthropic-ai/claude-code @google/gemini-cli \
      && npm cache clean --force; \
    fi

# /app itself must be writable: the server creates .runtime (port file) and the
# Settings page may write .env there. Copied files are already owned by node.
RUN mkdir -p /data/db /data/home /workspaces \
 && chown -R node:node /data /workspaces \
 && chown node:node /app

EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3001)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# The entrypoint starts as root only to repair volume ownership, then execs
# the server as `node` via gosu.
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "server/index.js"]
