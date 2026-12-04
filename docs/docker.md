# Docker deployment

Dr. Claw runs as a single container: the Express server also serves the built
frontend (`dist/`), and every piece of state lives under two mount points, so
rebuilding the image never loses data.

- `/data` — SQLite database, JWT secret, session transcripts (`~/.dr-claw`), CLI credentials
- `/workspaces` — research projects created from the UI

## Quick start

```bash
cp .env.example .env          # optional: add model keys now or later in Settings
docker compose up -d --build
# open http://localhost:3001 and register (username, password, email)
```

The first build compiles `node-pty` and `better-sqlite3` (5–10 minutes); later
builds reuse the layer cache.

## Prebuilt images

If the maintainers publish to GitHub Container Registry, skip the local build:

```bash
docker pull ghcr.io/<owner>/dr-claw:latest
```

Then swap `build:` for `image:` in the Compose file:

```yaml
services:
  dr-claw:
    image: ghcr.io/<owner>/dr-claw:latest
```

Tags: `latest` follows the newest release, `edge` follows `main`, `1.3.2` / `1.3` are
version aliases, `sha-xxxxxxx` points at one commit.

## Publishing your own image

[`.github/workflows/docker-publish.yml`](../.github/workflows/docker-publish.yml)
builds and pushes automatically once the repository lives on GitHub:

| Trigger | Tags produced |
|---|---|
| push tag `v1.3.2` | `1.3.2`, `1.3`, `latest` |
| push `main` | `edge`, `sha-xxxxxxx` |
| manual run | same, with selectable platforms |

Under the hood it is the usual three commands:

```bash
docker login ghcr.io -u <user> -p <token>
docker build -t ghcr.io/<owner>/dr-claw:latest .
docker push ghcr.io/<owner>/dr-claw:latest
```

Three things to know the first time:

1. **The repo must be on GitHub** — Actions do not run on a Gitee remote.
2. **Permissions** — `GITHUB_TOKEN` needs `packages: write` (declared in the
   workflow). Organizations that block package writes must allow it.
3. **Packages start private.** After the first push, open
   `https://github.com/users/<owner>/packages/container/dr-claw/settings` and set
   Visibility to Public, otherwise anonymous pulls fail.

Without Actions, build and ship the image yourself:

```bash
docker build -t registry.example.com/dr-claw:1.3.2 .
docker push registry.example.com/dr-claw:1.3.2

# offline: export / import
docker save dr-claw:1.3.2 | gzip > dr-claw-1.3.2.tar.gz
scp dr-claw-1.3.2.tar.gz server:/tmp/
ssh server 'gunzip -c /tmp/dr-claw-1.3.2.tar.gz | docker load'
```

## Offline deploy: build locally, ship the image

Useful when the server has no outbound access, or when you don't want to compile
native modules on a small box.

```bash
# build and pack (600–900 MB compressed)
docker build -t dr-claw:1.3.2 .
docker save dr-claw:1.3.2 | gzip -9 > dr-claw-1.3.2.tar.gz

# transfer — either stage the file, or pipe it straight into the server
scp dr-claw-1.3.2.tar.gz root@server:/tmp/
ssh root@server 'gunzip -c /tmp/dr-claw-1.3.2.tar.gz | docker load'

# start from the loaded image
DRCLAW_VERSION=1.3.2 docker compose up -d --no-build

# or without Compose
docker run -d --name dr-claw --restart unless-stopped -p 3001:3001 \
  -e DEEPSEEK_API_KEY=sk-xxx \
  -v drclaw-data:/data -v /srv/dr-claw/workspaces:/workspaces \
  dr-claw:1.3.2
```

Pitfalls:

- **Architecture must match.** `docker image inspect dr-claw:1.3.2 --format '{{.Architecture}}'`
  should equal the server's `uname -m`. On Apple Silicon add `--platform linux/amd64`.
- **Always pass `--no-build`**, otherwise Compose recompiles on the server.
- **Docker 20.10+** is required for `docker load` of these images; CentOS 8's bundled
  Podman is not a drop-in replacement.
- Rebuilding only replaces the image — the `/data` and `/workspaces` volumes survive,
  and database migrations run on start.

## Building from mainland China

Three outbound dependencies can fail:

**Base image (Docker Hub)** — pull it from AWS Public ECR and tag it locally, then
the Dockerfile reuses the local image:

```bash
docker pull public.ecr.aws/docker/library/node:22-bookworm-slim
docker tag public.ecr.aws/docker/library/node:22-bookworm-slim node:22-bookworm-slim
```

**Debian apt** — `deb.debian.org` returns 502 on some networks, and plain HTTP is
intercepted. The Dockerfile already defaults to `https://mirrors.aliyun.com` and
performs one unverified fetch to install `ca-certificates` (the slim image ships
without it). Switch with `--build-arg APT_MIRROR=mirrors.cloud.tencent.com`;
outside China pass `APT_MIRROR=deb.debian.org`.

**npm** — `registry.npmjs.org` usually works. If not, add
`RUN npm config set registry https://registry.npmmirror.com` before `npm ci`.

## Configuration

### Port

```bash
DRCLAW_PORT=8080 docker compose up -d
```

### Environment

| Variable | Default | Purpose |
|---|---|---|
| `DRCLAW_PORT` | `3001` | Host port mapping |
| `JWT_SECRET` | generated | Persisted to `/data/db/jwt-secret` when empty |
| `DEEPSEEK_API_KEY` | — | DeepSeek official API |
| `DEEPSEEK_BASE_URL` | `https://api.deepseek.com` | Compatible gateway override |
| `OPENROUTER_API_KEY` | — | OpenRouter |
| `OPENAI_API_KEY` | — | Codex or custom endpoints |
| `INSTALL_AGENT_CLIS` | `false` | Build arg: bundle Claude Code + Gemini CLI |
| `TZ` | `Asia/Shanghai` | Container timezone |

Keys saved from **Settings → Agents** are written to `/app/.env` inside the
container. They survive restarts but not image rebuilds; inject them through
the environment for anything long-lived.

### Workspaces

`./workspaces` is bind-mounted and its ownership is fixed on start (on Linux it
ends up owned by UID 1000). Point it anywhere:

```yaml
volumes:
  - /srv/dr-claw/workspaces:/workspaces
```

### Agent CLIs

The image ships without Claude Code / Gemini CLI. DeepSeek, OpenRouter and local
models work regardless. To include them:

```bash
INSTALL_AGENT_CLIS=true docker compose build
```

Mount existing host credentials instead of logging in again:

```yaml
volumes:
  - ${HOME}/.claude:/data/home/.claude
  - ${HOME}/.codex:/data/home/.codex
  - ${HOME}/.gemini:/data/home/.gemini
```

## Reverse proxy

WebSockets carry chat, terminal and remote-compute traffic, so the Upgrade
header must be forwarded.

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl;
    server_name claw.example.com;
    client_max_body_size 100m;

    location / {
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
```

Caddy needs no extra configuration: `claw.example.com { reverse_proxy 127.0.0.1:3001 }`.

> ⚠️ Registration is open — anyone who can reach the port can create an
> account. Always terminate TLS and add an IP allowlist or Basic Auth in front
> of a public deployment.

## Operations

```bash
docker compose logs -f
curl -s http://localhost:3001/health
docker inspect --format '{{.State.Health.Status}}' dr-claw

# backup /data (database, transcripts, JWT secret)
docker run --rm -v drclaw-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/drclaw-data-$(date +%F).tgz -C /data .

# upgrade
git pull && docker compose build --pull && docker compose up -d
```

`stop_grace_period` is 30s so in-flight turns and SQLite WAL writes can flush.

## Troubleshooting

- **Page unreachable** — `docker compose ps` should show `0.0.0.0:3001->3001/tcp`; change `DRCLAW_PORT` if the host port is taken.
- **EACCES when creating a project** — the bind mount is not owned by UID 1000 and the entrypoint could not fix it (rootless Docker, NFS). Run `sudo chown -R 1000:1000 ./workspaces`.
- **Slow `npm ci`** — add `RUN npm config set registry https://registry.npmmirror.com` before the install step.
- **Apple Silicon** — the image builds natively for arm64 from `node:22-bookworm-slim`.
