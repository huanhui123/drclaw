# Docker 部署

Dr. Claw 可以作为一个容器运行：Express 服务端同时托管构建好的前端（`dist/`），
状态全部落在两个挂载点里，升级镜像不会丢数据。

- `/data` — SQLite 数据库、JWT 密钥、会话记录（`~/.dr-claw`）、CLI 凭据
- `/workspaces` — 从界面创建的研究项目

## 快速开始

```bash
# 1. 可选：准备环境变量（模型 key 也可以稍后在设置页里填）
cp .env.example .env

# 2. 构建并启动
docker compose up -d --build

# 3. 打开 http://localhost:3001 → 注册账户
```

注册需要用户名、密码和**一个邮箱**（用于自动研究完成通知，可随便填）。

首次构建要编译 `node-pty` / `better-sqlite3`，通常 5–10 分钟；之后的构建会命中
层缓存。

不用 Compose 的话，等价命令：

```bash
docker build -t dr-claw .
docker run -d --name dr-claw \
  -p 3001:3001 \
  -e DEEPSEEK_API_KEY=sk-xxx \
  -v drclaw-data:/data \
  -v "$PWD/workspaces:/workspaces" \
  --restart unless-stopped \
  dr-claw
```

## 用现成镜像（免本地构建）

如果维护者已经把镜像推到 GitHub Container Registry，就不必在服务器上编译：

```bash
docker pull ghcr.io/<owner>/dr-claw:latest
```

然后把 compose 里的 `build:` 换成 `image:`：

```yaml
services:
  dr-claw:
    image: ghcr.io/<owner>/dr-claw:latest
    # build:
    #   context: .
```

标签规则：`latest` 跟最新 release，`edge` 跟 main 分支，`1.3.2` / `1.3` 是版本号，
`sha-xxxxxxx` 对应具体提交。

## 发布自己的镜像

仓库里已经带了 [`.github/workflows/docker-publish.yml`](../.github/workflows/docker-publish.yml)，
推到 GitHub 后无需额外配置：

| 触发 | 产出的标签 |
|---|---|
| push tag `v1.3.2` | `1.3.2`、`1.3`、`latest` |
| push `main` | `edge`、`sha-xxxxxxx` |
| 手动 Run workflow | 同上，可选目标平台 |

工作流做的事就是三行核心命令的自动化：

```bash
docker login ghcr.io -u <user> -p <token>
docker build -t ghcr.io/<owner>/dr-claw:latest .
docker push ghcr.io/<owner>/dr-claw:latest
```

### 首次发布的三个注意点

1. **仓库必须在 GitHub 上**。当前 remote 指向 gitee 的话，先 mirror 或 fork 一份到
   GitHub，Actions 才能跑。
2. **权限**：`GITHUB_TOKEN` 需要 `packages: write`，workflow 里已经声明；如果组织
   禁止了 package 写入，要在组织设置里放开。
3. **包默认是私有的**。第一次推送后到 `https://github.com/users/<owner>/packages/container/dr-claw/settings`
   把 Visibility 改成 Public，别人才能匿名 `docker pull`。

### 没有 GitHub Actions 时

本地构建后推送，或者直接打包传到服务器：

```bash
# 推到任意 registry（GHCR / Docker Hub / 阿里云 ACR）
docker build -t registry.example.com/dr-claw:1.3.2 .
docker push registry.example.com/dr-claw:1.3.2

# 离线：导出镜像，scp 到服务器再导入
docker save dr-claw:1.3.2 | gzip > dr-claw-1.3.2.tar.gz
scp dr-claw-1.3.2.tar.gz server:/tmp/
ssh server 'gunzip -c /tmp/dr-claw-1.3.2.tar.gz | docker load'
```

## 离线部署：本地构建，上传服务器

服务器不能访问外网、或者不想在 2C2G 的机器上编译原生模块时，可以在本地
（Windows / macOS 的 Docker Desktop）构建好，再以镜像文件的形式搬过去。

### 1. 本地构建并打包

```bash
cd /d/zhuomian/adb工具箱/dr-claw
docker build -t dr-claw:1.3.2 .
docker save dr-claw:1.3.2 | gzip -9 > dr-claw-1.3.2.tar.gz
ls -lh dr-claw-1.3.2.tar.gz          # 约 600–900 MB
```

确认架构和服务器一致：

```bash
docker image inspect dr-claw:1.3.2 --format '{{.Architecture}}'   # amd64
ssh root@your-server 'uname -m'                                    # x86_64
```

### 2. 传输

```bash
# 方式一：先落盘，断了可以重传（推荐）
scp dr-claw-1.3.2.tar.gz root@your-server:/tmp/

# 方式二：不落盘，直接管道过去加载（中断要重来）
docker save dr-claw:1.3.2 | gzip -9 | ssh root@your-server 'gunzip | docker load'
```

### 3. 服务器加载并启动

```bash
gunzip -c /tmp/dr-claw-1.3.2.tar.gz | docker load
docker images | grep dr-claw
```

有 compose 文件时：

```bash
# compose 里的镜像名是 dr-claw:${DRCLAW_VERSION:-latest}，两者要对上
DRCLAW_VERSION=1.3.2 docker compose up -d --no-build
```

`--no-build` 很关键，否则 compose 发现 `build:` 段会尝试在服务器上重新编译。

没有 compose 时：

```bash
docker run -d --name dr-claw \
  --restart unless-stopped \
  -p 3001:3001 \
  -e DEEPSEEK_API_KEY=sk-xxx \
  -v drclaw-data:/data \
  -v /srv/dr-claw/workspaces:/workspaces \
  dr-claw:1.3.2
```

### 4. 以后更新

```bash
# 本地
docker build -t dr-claw:1.3.3 .
docker save dr-claw:1.3.3 | gzip -9 > dr-claw-1.3.3.tar.gz
scp dr-claw-1.3.3.tar.gz root@your-server:/tmp/

# 服务器
gunzip -c /tmp/dr-claw-1.3.3.tar.gz | docker load
DRCLAW_VERSION=1.3.3 docker compose up -d --no-build
docker image prune -f
```

`/data` 和 `/workspaces` 两个卷不受影响，数据库迁移会在新容器启动时自动跑。

### 三个坑

1. **架构必须一致**。Apple Silicon 本地默认构建 arm64，传到 x86 服务器会在启动时
   报 `exec format error`。给服务器构建时要显式指定：
   `docker build --platform linux/amd64 -t dr-claw:1.3.2 .`（走 QEMU，会慢一些）。
2. **中文路径**。仓库当前在 `D:\zhuomian\adb工具箱\dr-claw`，极少数情况下 BuildKit
   发送 context 会因此报错。真的遇到就把项目复制到纯英文路径再构建。
3. **服务器 Docker 版本**。`docker load` 需要 Docker 20.10+；CentOS 8 自带的
   `podman` 不能直接用，要先装 docker-ce。

## 国内网络构建

构建过程有三处要访问境外资源，按需处理。

### 1. 基础镜像（Docker Hub）

`FROM node:22-bookworm-slim` 默认从 Docker Hub 拉。不可达时改从 AWS 公共镜像库
拉取，再打上标准 tag，Dockerfile 就会直接复用本地镜像：

```bash
docker pull public.ecr.aws/docker/library/node:22-bookworm-slim
docker tag public.ecr.aws/docker/library/node:22-bookworm-slim node:22-bookworm-slim
```

也可以配 `registry-mirrors`（Docker Desktop → Settings → Docker Engine），但这类
公共镜像源可用性变化很快，拉不动时就换。

### 2. Debian 软件源（apt）

部分网络下 `deb.debian.org` 返回 502，纯 HTTP 还会被 CDN 拦截。Dockerfile 已默认
切到 `https://mirrors.aliyun.com`，并在首次安装 `ca-certificates` 时临时跳过证书
校验（slim 镜像本身不带 CA 证书）。换源：

```bash
docker build --build-arg APT_MIRROR=mirrors.cloud.tencent.com -t dr-claw .
```

海外构建传 `--build-arg APT_MIRROR=deb.debian.org` 即恢复官方源。

### 3. npm 与 node-gyp

`registry.npmjs.org` 本身可达，但 npm 默认 15 个并发连接容易被网络设备重置
（`ECONNRESET`）。Dockerfile 已把 `maxsockets` 降到 5 并开启重试、超时退避，同时
用 BuildKit 缓存挂载把已下载的包留在 `/root/.npm`，重试时不用重下。

更隐蔽的是 `node-pty` / `better-sqlite3` 编译：node-gyp 默认会去
`https://nodejs.org/download/release/.../node-headers.tar.gz` 下载头文件，这个域名
在国内经常被重置。Dockerfile 已设置 `npm_config_nodedir=/usr/local`，直接使用 Node
镜像自带的 `/usr/local/include/node`，完全不发起该请求。

需要换 npm 源时，在 `npm ci` 之前加：

```dockerfile
RUN npm config set registry https://registry.npmmirror.com
```

## 配置

### 端口

宿主机端口通过 `DRCLAW_PORT` 控制，容器内始终是 3001：

```bash
DRCLAW_PORT=8080 docker compose up -d
```

### 环境变量

写进 `.env` 或直接 `docker compose` 的环境里：

| 变量 | 默认 | 说明 |
|---|---|---|
| `DRCLAW_PORT` | `3001` | 宿主机映射端口 |
| `JWT_SECRET` | 自动生成 | 留空时在 `/data/db/jwt-secret` 生成并持久化 |
| `DEEPSEEK_API_KEY` | — | DeepSeek 官方 API |
| `DEEPSEEK_BASE_URL` | `https://api.deepseek.com` | 可指向兼容网关 |
| `OPENROUTER_API_KEY` | — | OpenRouter |
| `OPENAI_API_KEY` | — | 供 Codex 或自定义端点使用 |
| `INSTALL_AGENT_CLIS` | `false` | 构建参数：把 Claude Code + Gemini CLI 打进镜像 |
| `TZ` | `Asia/Shanghai` | 容器时区 |

模型 key 也可以在界面里配置：**设置 → 智能体 → DeepSeek / OpenRouter**，
保存后会写进容器内的 `/app/.env`。容器重启不会丢（写时复制层），但**重建镜像会丢**，
长期使用建议通过上面的环境变量注入。

### 项目目录

默认挂载到 `./workspaces`，容器启动时会自动把属主改成 `node`，因此宿主机上
（Linux）第一次启动后这个目录会归 UID 1000 所有。想换成别的位置：

```yaml
volumes:
  - /srv/dr-claw/workspaces:/workspaces
```

如果不想让项目落在宿主机目录，改成命名卷即可：

```yaml
volumes:
  - drclaw-workspaces:/workspaces
# 末尾 volumes: 里补一行 drclaw-workspaces:
```

### 启用 Claude Code / Gemini CLI

镜像默认不装 CLI，只用 DeepSeek / OpenRouter / 本地模型也能完整工作。需要终端里
跑 CLI 或使用对应 provider 时：

```bash
INSTALL_AGENT_CLIS=true docker compose build
```

CLI 需要登录凭据。最省事的做法是把宿主机已登录的目录挂进去：

```yaml
volumes:
  - ${HOME}/.claude:/data/home/.claude
  - ${HOME}/.codex:/data/home/.codex
  - ${HOME}/.gemini:/data/home/.gemini
```

或者用对应的 API key 环境变量（`ANTHROPIC_API_KEY` / `GOOGLE_API_KEY` /
`OPENAI_API_KEY`）代替交互式登录。

## 反向代理

WebSocket 用于对话、终端和远程算力三条通道，必须转发 Upgrade 头。

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl;
    server_name claw.example.com;

    # 附件上传，按需调整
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
        # 长任务（自动研究、长时间工具调用）不要被代理超时切断
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
```

Caddy 更简单，默认就支持 WebSocket：

```
claw.example.com {
    reverse_proxy 127.0.0.1:3001
}
```

> ⚠️ 应用的注册接口是开放的，任何能访问端口的人都能创建账户。暴露到公网时
> 请务必套 TLS，并在反向代理层加 IP 白名单或 Basic Auth。

## 运维

### 查看日志 / 健康状态

```bash
docker compose logs -f
curl -s http://localhost:3001/health
docker inspect --format '{{.State.Health.Status}}' dr-claw
```

### 备份

```bash
# 数据库 + 会话记录 + JWT 密钥
docker run --rm -v dr-claw-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/drclaw-data-$(date +%F).tgz -C /data .

# 项目目录
tar czf drclaw-workspaces-$(date +%F).tgz workspaces/
```

### 升级

```bash
git pull
docker compose build --pull
docker compose up -d
```

数据库迁移在服务端启动时自动执行（`server/database/init.sql` + 迁移逻辑）。

### 停止

```bash
docker compose down          # 保留卷
docker compose down -v       # 连数据一起删除，谨慎
```

`stop_grace_period` 是 30 秒，给正在跑的对话轮次和 SQLite WAL 留出落盘时间。

## 常见问题

**容器起来了但页面打不开**
确认端口映射：`docker compose ps` 应显示 `0.0.0.0:3001->3001/tcp`。如果宿主机
3001 被占用，换 `DRCLAW_PORT`。

**创建项目时报 EACCES**
绑定挂载的目录属主不是 UID 1000，且 entrypoint 的 chown 没生效（常见于 rootless
Docker 或 NFS）。手动修：`sudo chown -R 1000:1000 ./workspaces`。

**构建卡在 npm ci**
`node-pty` / `better-sqlite3` 走源码编译，需要能访问 npm registry 和 node-gyp 的
头文件源。国内网络可以在 `Dockerfile` 的 `npm ci` 前加：
`RUN npm config set registry https://registry.npmmirror.com`。

**小内存机器构建失败（OOM / 卡死）**
`vite build` + 原生模块编译峰值要 1.5–2 GB 内存。2C2G 的机器建议先加 2 GB swap：

```bash
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile \
  && sudo mkswap /swapfile && sudo swapon /swapfile
```

或者在本地构建后推到镜像仓库，服务器只 `docker compose pull`。

**镜像多大**
约 1.2–1.6 GB，主要来自 Node 依赖和内置 skills。装 CLI（`INSTALL_AGENT_CLIS=true`）
会再多几百 MB。

**Apple Silicon**
镜像基于 `node:22-bookworm-slim`，原生支持 arm64，直接构建即可。

**终端 / Shell 面板报错**
容器内没有宿主机那种交互式 shell 环境，`/shell` 通道可用但只有镜像里装了的命令。
需要完整开发环境时，把工具装进镜像或挂载宿主机的 SDK。
