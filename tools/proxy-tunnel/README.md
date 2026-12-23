# 代理隧道（本机给服务器供网）

> **此工具已被内置 Hiddify 取代。** 现在镜像内置了官方 `hiddify-core`，在应用里
> 打开 **设置 → Hiddify**，粘贴订阅或上传配置后点「连接」，由服务器自己直连代理节点，
> 不再需要本机 Hiddify、SSH 隧道和 socat。本目录仅留给旧镜像用户应急使用。

服务器在国内直连不了 arXiv、Semantic Scholar、DuckDuckGo 这些站点，Auto Research
和 WebFetch 就会一直报 `fetch failed`。旧版本（不含内置 Hiddify 内核）可以用这个小工具把**你本机的代理**通过 SSH 反向
隧道借给服务器用。

```
本机 Hiddify :12334 ──→ SSH 反向隧道 ──→ 服务器 127.0.0.1:7890 ──→ socat ──→ 容器 172.17.0.1:7890
     ↑                                                      ↓
  出口到境外 ←──────────────── 请求反向回流 ────────────────┘
```

## 两种版本

| 文件 | 说明 |
|---|---|
| **`代理隧道.exe`** | **推荐**。Python + paramiko 打包的独立程序，15 MB，双击即用，不依赖 Python / PowerShell / OpenSSH / plink |
| `启动代理隧道.bat` | PowerShell 版，调用系统 `ssh.exe` 或同目录 `plink.exe`，适合需要看源码调整的场景 |

两个版本共用同一份配置：`%APPDATA%\DrClawProxyTunnel\config.json`，切换后输入框里的地址、端口都还在。

exe 版用 paramiko 直接建 SSH 反向隧道，认证方式和 PowerShell 版一致（填密码走密码认证，留空走 `~/.ssh/id_ed25519`）。

## 前置条件

1. 本机有可用的 HTTP 代理，默认监听 `127.0.0.1:12334`（Hiddify 的混合端口）。用 Clash 的话改成 `7890`
2. 能 SSH 登录服务器
3. 服务器已装 `socat`（见下文一次性配置）

## 使用

1. 双击 `启动代理隧道.bat`
2. 填服务器地址、SSH 用户、密码、端口，点 **建立隧道**
   - **填了密码**：走 `plink.exe` 密码认证。首次连接会用 `ssh-keyscan` 取回主机密钥指纹，再通过 `-hostkey` 传给 plink 做严格校验，不跳过验证
   - **密码留空**：走 `ssh` 密钥认证，需要事先配好免密（点 **配置免密登录**）
3. 状态变绿、显示运行时长即为连通

密码保存在 `%APPDATA%\DrClawProxyTunnel\config.json`，只在本机。介意的话每次手动输，不点保存即可。

关掉窗口隧道即断开。勾选「断线后自动重连」可以在网络抖动后自动恢复。

## 服务器端一次性配置

隧道只把端口开在服务器的 `127.0.0.1`，而容器访问不到宿主机的 loopback，所以要
用 socat 把它桥接到 docker 网桥（`172.17.0.1`），只对容器开放：

```bash
# 安装
yum install -y socat        # Debian/Ubuntu 用 apt install -y socat

# 前台测试（确认隧道通了再用）
socat TCP-LISTEN:7890,bind=172.17.0.1,fork,reuseaddr TCP:127.0.0.1:7890
```

验证：

```bash
# 隧道建立后，在服务器上测试
curl -x http://127.0.0.1:7890 -I https://www.google.com
```

长期使用建议做成 systemd 服务（`/etc/systemd/system/drclaw-proxy-bridge.service`）：

```ini
[Unit]
Description=Dr.Claw proxy bridge (127.0.0.1:7890 -> docker0:7890)
After=network.target

[Service]
ExecStart=/usr/bin/socat TCP-LISTEN:7890,bind=172.17.0.1,fork,reuseaddr TCP:127.0.0.1:7890
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

```bash
systemctl daemon-reload
systemctl enable --now drclaw-proxy-bridge
```

## 旧版本怎么接入（仅 2026-12 之前不含内置 Hiddify 的镜像）

旧镜像不认「设置 → Hiddify」面板，只能在容器上临时用环境变量：

```bash
# docker compose 的 environment 里，或 docker run 时
-e HTTPS_PROXY=http://172.17.0.1:7890
-e HTTP_PROXY=http://172.17.0.1:7890
```

新镜像已经废弃这种方式，改用内置 hiddify-core 内核。

## 常见问题

**建立隧道后立刻断开**
多半是没配免密登录，ssh 在 BatchMode 下直接失败。点「配置免密登录」走一遍。

**服务器上 curl 通了，容器里还是 fetch failed**
- 先确认镜像是否含内置 Hiddify（设置 → Hiddify 页）：有的话直接用该页「粘贴链接 / 上传文件」添加配置并连接，不再需要本隧道
- 旧镜像排查：检查 socat 是否在跑（`ss -lntp | grep 7890`）、容器环境变量是否注入、重启容器后是否生效

**速度慢**
请求要绕一圈：服务器 → 你家宽上行 → 境外。上行带宽小的时候抓大文件会比较慢。

**本机关机了会怎样**
隧道断开，服务器恢复成"无法访问境外"，模型聊天不受影响（模型调用不走代理）。
这也是这个方案的局限：它依赖你的电脑一直开着。
