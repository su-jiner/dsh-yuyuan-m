<p align="center">
  <img src="assets/brand/yuyuan-plugin-icon.png" alt="Metasteer Host 驭元 Q 版图标" width="112" height="112">
</p>

<h1 align="center">Metasteer Host · dsh-yuyuan-m</h1>

<p align="center"><strong>在电脑、手机、平板与手表上安全、实时地使用 DeepSeek Harness。</strong></p>

<p align="center">
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="README.md">English</a> ·
  <a href="docs/governance/BRANCHING.zh-CN.md">分支与评审</a> ·
  <a href="CONTRIBUTING.zh-CN.md">贡献指南</a> ·
  <a href="SECURITY.zh-CN.md">安全策略</a> ·
  <a href="SUPPORT.zh-CN.md">获取支持</a>
</p>

<p align="center">
  <a href="https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin/-/releases/v0.0.1"><img src="https://img.shields.io/gitlab/v/release/metasteer%2Fmetasteer-host-plugin?gitlab_url=https%3A%2F%2Fgitx.cn.xyaax.com&amp;style=for-the-badge&amp;logo=gitlab" alt="当前版本"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-0F172A?style=for-the-badge" alt="AGPL-3.0-only"></a>
  <a href="https://github.com/su-jiner/dsh-yuyuan-m/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/su-jiner/dsh-yuyuan-m/ci.yml?branch=main&amp;style=for-the-badge&amp;logo=githubactions" alt="CI 状态"></a>
  <a href="https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin"><img src="https://img.shields.io/gitlab/stars/metasteer%2Fmetasteer-host-plugin?gitlab_url=https%3A%2F%2Fgitx.cn.xyaax.com&amp;style=for-the-badge&amp;logo=gitlab" alt="GitX 星标"></a>
  <a href="https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin/-/releases/v0.0.1"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Fsu-jiner%2Fdsh-yuyuan-m%2Fmain%2Fassets%2Fstats%2Fbadge-downloads.json&amp;style=for-the-badge" alt="发布包下载量"></a>
  <a href="https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Fsu-jiner%2Fdsh-yuyuan-m%2Fmain%2Fassets%2Fstats%2Fbadge-views.json&amp;style=for-the-badge" alt="仓库访问量"></a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/桌面-macOS%20%7C%20Windows%20%7C%20Linux-0F172A?style=for-the-badge" alt="桌面平台">
  <img src="https://img.shields.io/badge/移动-iPhone%20%7C%20iPad%20%7C%20Watch%20%7C%20Duo-2563EB?style=for-the-badge" alt="Apple 设备家族">
  <img src="https://img.shields.io/badge/生态-Android%20%7C%20HarmonyOS%20%7C%20Wear%20OS-22C55E?style=for-the-badge" alt="Android、HarmonyOS 与穿戴生态">
</p>

<p align="center">
  <a href="#能做什么">能做什么</a> ·
  <a href="#界面展示">界面展示</a> ·
  <a href="#下载">下载</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#连接教程">连接教程</a> ·
  <a href="#工作原理">工作原理</a> ·
  <a href="#安全">安全</a> ·
  <a href="#兼容性">兼容性</a> ·
  <a href="#开发">开发</a>
</p>

<p align="center">
  <img src="assets/brand/repository-hero-ios.png" alt="驭元 Metasteer 在 iPhone、iPad、Apple Watch 与 iPhone Duo 上的界面" width="100%">
</p>
<p align="center"><sub>iPhone · iPad · Apple Watch · iPhone Duo；截图使用演示数据</sub></p>

> **Metasteer Host**（`dsh-yuyuan-m`）是面向 **DeepSeek Harness** 的跨平台宿主插件。一套代码把桌面 DSH 连接到 iPhone、iPad、Apple Watch、iPhone Duo、Android、HarmonyOS 与手机浏览器，提供安全设备配对、局域网优先访问、远程通道、账号 P2P 传输、手表伴侣适配与对话内 `/yym` 定制，**不修改 DeepSeek Harness 源码**。
>
> 当前版本 **0.0.1** · 包名与命令行 `dsh-yuyuan-m` · 面板名称 **驭元** · 开源协议 **AGPL-3.0-only**。

## 能做什么

- **一次配对，多网络互通**：局域网 HTTPS、五种远程通道（Tailscale Funnel、cpolar、cloudflared、自建 FRP、自有源站/托管 Caddy）与账号 P2P 共用同一条设备记录。局域网优先，离开局域网自动回退到可用远程入口，回到局域网后自动恢复直连，切换不覆盖凭据。
- **大帧 P2P 传输**：账号中继实现 `chunk-v1`（512 KiB 分片、8 片 ACK 窗口、有序发送队列），大 HTTP 与 WebSocket 帧不再受旧版单帧上限影响；旧客户端自动回退裸帧；活跃会话空闲续期，不再固定两小时断链。
- **内置账号服务**：账号服务端点以带完整性校验的二进制包与数字密钥分片发布，只在 Host 进程内解密，客户端界面不回显地址；登录后自动切换为内置服务地址。
- **手表与多端伴侣**：iOS / iPadOS / watchOS / iPhone Duo、Android（Wear OS、ColorOS、BlueOS、Vela）与 HarmonyOS（旧鸿蒙与 NEXT）在平台能力允许时同步账号头像、主题、会话详情、审批提醒、通知与语音输入。
- **与官方 DSH 共存**：`cordis.patch.yml` 只追加 `dsh-yuyuan-m` 条目，官方目录选择器等组件在 macOS、Windows、Linux 上继续启用并自行选择 native / browse 实现。
- **外部上下文智能与持久化记忆库**：`POST /api/metasteer-context/intelligence` 只面向已配对 Metasteer 客户端，提供 token 预算压力、提示词缓存稳定性、分层记忆、工作台账、保护式压缩建议与上下文健康度；`POST /api/metasteer-context/memory` 新增插件自有的会话级持久化记忆库，覆盖四网络 retain / recall / reflect、双时间事实失效、Zettelkasten 链接与演化、dense + BM25 + graph + temporal 四路检索与 RRF 重排、Weibull 衰减治理、密钥脱敏，以及自动去重 / 观察合成 / 归档过期压缩。不注册 DSH 页面、提示词分段或工具，也不修改官方会话。
- **Agent Teams 协同与编排驾驶舱**：MetasteerTeams 继续作为高级编排层，负责计划审批、成员调度、质量门禁与归档审计；`metasteer_teams_status` 新增只读编排分析，包含健康评分、可执行任务、关键路径、成员负载、并行波次、推荐指派与共享黑板。运行中团队通过 `ctx.get('agentTeams')` 把任务 DAG 镜像到官方 Agent Teams 共享任务板，双向回读官方板变化，桥记录丢失时优先认领已有镜像而不重复创建，旧版 DSH 自动静默降级。
- **对话内定制**：在 DSH 对话中运行 `/yym <需求>`，Agent 读取 `mobile.css`、`mobile.js` 与已安装扩展快照，只修改 `$DSH_HOME/yuyuan-host/` 下的文件。
- **原生插件图标**：包清单声明 `icon` 与 `./icon` 导出，DeepSeek Harness **插件管理**直接显示驭元 Q 版图标，不再使用默认插画。

## 界面展示

<p align="center">
  <img src="assets/screenshots/ios/iphone-home.png" alt="iPhone 首页" width="18%">
  <img src="assets/screenshots/ios/watch-home.png" alt="Apple Watch 首页" width="18%">
  <img src="assets/screenshots/ios/ipad-conversation.png" alt="iPad 对话详情" width="22%">
  <img src="assets/screenshots/ios/duo-home.png" alt="iPhone Duo 首页" width="24%">
</p>
<p align="center"><sub>iPhone · Apple Watch · iPad · iPhone Duo</sub></p>

<p align="center">
  <img src="assets/media/demo-overview.gif" alt="Metasteer Host 界面动态预览" width="82%">
</p>
<p align="center"><sub>10 秒界面导览 · <a href="assets/media/demo-overview.mp4">MP4 视频（240 KB）</a></sub></p>

### 仓库数据

<p align="center">
  <img src="assets/stats/overview.svg" alt="仓库概览：星标、访问量、下载量、复刻与每日访问曲线" width="100%">
</p>

<p align="center">
  <img src="assets/stats/star-history.svg" alt="GitHub 星标增长曲线" width="88%">
</p>

<p align="center"><sub>图表与 Shields 数据由 <code>scripts/update-repo-stats.mjs</code> 根据 GitHub 仓库元数据、Release 与访问统计生成（<code>npm run stats</code>）。</sub></p>

## 下载

**GitX** 与 **GitHub** 同步发布同一套 `v0.0.1` 文件；两处 Release 页面都同时提供 GitHub 与 GitX 国内下载地址，GitHub 页面可直接获取国内镜像，GitX 页面也可获取全球源。

| 下载源 | Release 页面 | 仓库 |
| --- | --- | --- |
| **GitX**（国内推荐，中文优先） | [v0.0.1 Release](https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin/-/releases/v0.0.1) | [metasteer/metasteer-host-plugin](https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin) |
| **GitHub**（全球源，英文优先） | [v0.0.1 Release](https://github.com/su-jiner/dsh-yuyuan-m/releases/tag/v0.0.1) | [su-jiner/dsh-yuyuan-m](https://github.com/su-jiner/dsh-yuyuan-m) |

### 发布包

| 文件 | GitX 国内下载 | GitHub 下载 |
| --- | --- | --- |
| macOS 安装包 | [dsh-yuyuan-m-0.0.1-macos.tar.gz](https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin/-/releases/v0.0.1/downloads/dsh-yuyuan-m-0.0.1-macos.tar.gz) | [dsh-yuyuan-m-0.0.1-macos.tar.gz](https://github.com/su-jiner/dsh-yuyuan-m/releases/download/v0.0.1/dsh-yuyuan-m-0.0.1-macos.tar.gz) |
| Linux 安装包 | [dsh-yuyuan-m-0.0.1-linux.tar.gz](https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin/-/releases/v0.0.1/downloads/dsh-yuyuan-m-0.0.1-linux.tar.gz) | [dsh-yuyuan-m-0.0.1-linux.tar.gz](https://github.com/su-jiner/dsh-yuyuan-m/releases/download/v0.0.1/dsh-yuyuan-m-0.0.1-linux.tar.gz) |
| Windows 安装包 | [dsh-yuyuan-m-0.0.1-windows.zip](https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin/-/releases/v0.0.1/downloads/dsh-yuyuan-m-0.0.1-windows.zip) | [dsh-yuyuan-m-0.0.1-windows.zip](https://github.com/su-jiner/dsh-yuyuan-m/releases/download/v0.0.1/dsh-yuyuan-m-0.0.1-windows.zip) |
| 通用安装包 | [dsh-yuyuan-m-0.0.1-universal.zip](https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin/-/releases/v0.0.1/downloads/dsh-yuyuan-m-0.0.1-universal.zip) | [dsh-yuyuan-m-0.0.1-universal.zip](https://github.com/su-jiner/dsh-yuyuan-m/releases/download/v0.0.1/dsh-yuyuan-m-0.0.1-universal.zip) |
| npm 插件包 | [dsh-yuyuan-m-0.0.1.tgz](https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin/-/releases/v0.0.1/downloads/dsh-yuyuan-m-0.0.1.tgz) | [dsh-yuyuan-m-0.0.1.tgz](https://github.com/su-jiner/dsh-yuyuan-m/releases/download/v0.0.1/dsh-yuyuan-m-0.0.1.tgz) |
| 校验文件 | [SHA256SUMS-0.0.1.txt](https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin/-/releases/v0.0.1/downloads/SHA256SUMS-0.0.1.txt) | [SHA256SUMS-0.0.1.txt](https://github.com/su-jiner/dsh-yuyuan-m/releases/download/v0.0.1/SHA256SUMS-0.0.1.txt) |

每个安装包内含 `manifest.json`、`SHA256SUMS`、`README-INSTALL.md`、驭元 Q 版二创 `logo.png` 与插件包本体。下载后请使用同一 Release 页面提供的 `SHA256SUMS-0.0.1.txt` 校验。

## 快速开始

### 方式一：发布包一行安装（推荐）

```sh
# macOS / Linux · GitX 国内源
curl -fL -O https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin/-/releases/v0.0.1/downloads/dsh-yuyuan-m-0.0.1-macos.tar.gz && tar -xzf dsh-yuyuan-m-0.0.1-macos.tar.gz && cd dsh-yuyuan-m-0.0.1-macos && ./install.sh
```

```sh
# macOS / Linux · GitHub 全球源
curl -fL -O https://github.com/su-jiner/dsh-yuyuan-m/releases/download/v0.0.1/dsh-yuyuan-m-0.0.1-macos.tar.gz && tar -xzf dsh-yuyuan-m-0.0.1-macos.tar.gz && cd dsh-yuyuan-m-0.0.1-macos && ./install.sh
```

```powershell
# Windows：解压 dsh-yuyuan-m-0.0.1-windows.zip 后运行 install.cmd
.\install.cmd
```

安装脚本会自动定位 DeepSeek Harness 的 `dsh` 命令，选择 `desktop` profile（不可用时回退 `web`）并安装插件；追加 `--with-setup` 可同时初始化移动访问。安装完成后请完全退出并重新打开 DeepSeek Harness。

### 方式二：DSH Desktop 插件管理

打开 **插件管理 → 从安装包安装**，选择下载的安装包，按提示重启 DSH。安装完成后，**插件管理**列表会显示驭元 Q 版图标与“驭元”面板入口。

### 方式三：命令行

```sh
dsh plugin --profile web add file:./dsh-yuyuan-m-0.0.1.tgz && dsh plugin --profile web exec dsh-yuyuan-m setup && dsh --profile web
```

`setup` 会自动选择并记住当前局域网地址。设置、证书、已配对设备与定制文件统一保存在 `$DSH_HOME/yuyuan-host/`。

### 移动客户端

| 客户端系列 | 版本 | 覆盖设备 |
| --- | --- | --- |
| iOS / iPadOS / watchOS / iPhone Duo | 0.0.2（构建 2026121705） | iPhone、iPad、Apple Watch、iPhone Duo |
| Android | 0.0.1 | Android 手机及 Wear OS / ColorOS / BlueOS / Vela 手表桥接 |
| HarmonyOS | 0.0.2 | HarmonyOS 手机与手表，涵盖旧鸿蒙与 HarmonyOS NEXT |

iOS 客户端通过 TestFlight 内部测试分发，iOS 源码不在本仓库维护。不安装 App 也可以直接用手机浏览器打开电脑端生成的配对链接；配对后在客户端选择局域网或远程访问，同一台电脑只保留一条配对记录，手机无需额外安装隧道客户端。

## 连接教程

局域网与远程访问合并为同一条配对记录：电脑端只保留一个设备身份，所有入口共享设备授权；客户端按当前网络选择最优路径，不再保存重复电脑。

### 一次配对，自动切换路径

1. 首次配对无论通过局域网、远程通道还是账号登录完成，都会写入同一条设备记录；之后换 IP、换端口或切换入口，不需要重新配对。
2. 同一 Wi‑Fi 下优先使用局域网；离开局域网后自动尝试已配置的远程通道与账号 P2P，远程不可用时回到局域网，两者互不覆盖凭据。
3. 局域网连接期间若检测到插件 FRP 已验证就绪或账号 P2P 就绪，客户端会弹出外网连接确认；确认后同时保存远程与局域网入口，按“局域网优先、远程兜底”工作。直接通过远程入口配对时也会保留局域网入口。
4. 账号登录后，网关 API、RPC、`/api/remote.mux` 事件流与原生认证续期均可经 P2P 数据面传输，并在局域网、远程通道与账号 P2P 之间自动切换；设备面板显示当前实际通道，而不是过期地址。

### 局域网访问

1. 让手机与电脑连接同一 Wi‑Fi、以太网或手机热点，在 DeepSeek Harness 左下角打开 **移动访问 → 连接与配对**。
2. 若连接总开关未开启，先开启并点击 **生成配对码 / 复制**；面板会为当前入口显示一张配对二维码。
3. 在移动客户端选择电脑，扫描二维码或粘贴配对密钥。
4. 配对完成后建立持久设备信任，之后自动发现并重连；切换 Wi‑Fi、热点或 DHCP 地址通常无需重新配对。

端口说明：`dsh web --port` 修改 DSH Web 上游端口（默认 `3080`），插件自动跟随；`dsh-yuyuan-m setup --port` 修改移动 HTTPS 监听端口（默认 `6666`）；配对二维码会包含实际端口。

<details>
<summary>无界面主机、内网代理与额外来源网段</summary>

无图形界面的 Linux 主机，或通过局域网 IP / 反向代理打开 DSH Web 时，**移动访问**管理面板同样可用。管理 API 仍要求 TCP 对端为本机回环（例如本机 `socat` 或反向代理连接 `127.0.0.1`），不会把管理口暴露到公网。浏览器 `Host` 可为 `localhost`、RFC1918 或 IPv4 链路本地地址，公网 IP 与任意域名返回 `403`。反向代理只能面向可信本机或内网请求，不得把 `/api/mobile-access` 转发到互联网。独立移动 HTTPS 监听（默认 `6666`）只提供移动端界面。

已有 WireGuard 等受控路由网络时，可使用[额外可信网段](docs/TRUSTED_NETWORKS.md)。它只追加明确来源 CIDR，不创建 VPN、路由或 Windows 防火墙规则。

</details>

不安装 App 时，点击 **复制配对链接** 并在手机浏览器打开。局域网使用私有证书，首次访问浏览器可能提示不受信任；确认是自己的 DSH 网关后再继续。公网证书远程入口不应出现证书警告；若出现请检查通道和证书，不要直接忽略。

浏览器配对填写电脑端显示的 43 位配对码；以 `dsh1.` 或 `dsh2.` 开头的是 iOS App 密钥，不要填入浏览器配对框。优先打开复制的配对链接会自动填写配对码；过期后在电脑端重新生成。

### 远程访问

远程访问默认关闭，手机无需安装 Tailscale、cpolar、cloudflared 或 FRP。连接页把局域网与远程控制合并在同一视图：开启总开关，选择通道并完成配置，再开启远程开关；所选通道未就绪时远程开关保持锁定，后端执行相同的逐通道校验。

| 通道 | 需要准备 | 说明 |
| --- | --- | --- |
| Tailscale Funnel | Tailscale 登录与 Funnel 授权 | 内置通道，可用性取决于网络条件 |
| cpolar | cpolar 账号与 Authtoken | 免费临时地址可能变化，带宽受限 |
| cloudflared 快速隧道 | 无需账号或域名 | 临时随机地址，不支持 SSE，通知受限，仅适合测试 |
| cloudflared 命名隧道 | Cloudflare 账号与域名 | 固定域名，长期使用通常最稳定 |
| 自建 FRP | VPS、域名或公网 IPv4 | 参考[自建 FRP](docs/SELF_HOSTED_FRP.md)或[接入现有 frps](docs/ATTACH_EXISTING_FRPS.md) |
| 自有反向代理 | 公网 HTTPS 代理 | 插件只提供带认证的后端，参考[自建源站](docs/SELF_HOSTED_ORIGIN.md) |
| 托管 Caddy | 腾讯云 DNSPod 管理的域名与公网入站 | 插件管理 HTTPS 与证书，支持 Windows / Linux x64，参考[托管 Caddy](docs/CADDY_MANAGED.md) |

通道就绪后，唯一配对码切换为远程入口，已配对设备即可从外网连接。自备代理模式下“后端已监听”不等于公网就绪，仍需确认公网 HTTPS 与 WebSocket 可用。临时地址变化时重新扫描电脑端当前二维码即可刷新入口，无需清除 App 数据；旧设备 token 不会发送到新 Origin。

若页面能打开但一直“重连中”，请按[慢链路与重连指南](docs/SLOW_CONNECTIONS.md)区分 WebSocket 升级失败、慢速数据同步与心跳超时。

## 工作原理

`dsh-yuyuan-m` 由四层协作组成，不修改 DeepSeek Harness 源码，也不会禁用官方 DSH 组件。

```mermaid
flowchart LR
  A["移动客户端 / 浏览器<br/>iPhone · iPad · Watch · Duo · Android · HarmonyOS"] -->|"局域网 HTTPS 优先 · 远程兜底"| B["Metasteer Host 网关"]
  B --> C["DSH 本机 API 与会话事件流"]
  C --> D["DeepSeek Harness 运行时"]
  B --> E["统一配对、信任与访问控制"]
  B --> H["内置账号端点（二进制）"]
  H -->|"信令 + P2P 中继 · chunk-v1"| A
  F["/yym 定制与扩展"] --> B
  F --> G["$DSH_HOME/yuyuan-host/"]
  T["Tailscale / cpolar / cloudflared / FRP / origin"] --> B
```

1. **宿主插件层**：DeepSeek Harness 以 Cordis 插件方式加载 `dsh-yuyuan-m`，注册控制面板、配对服务、本机网关与移动桥接；`cordis.patch.yml` 只追加插件自身条目，官方目录选择器等组件在所有平台保持启用。
2. **配对与连接层**：网关在独立 HTTPS 端口（默认 `6666`）、远程隧道或账号 P2P 数据面监听。三种入口共享同一设备存储与访问控制器，一次配对即可在局域网、远程通道与 P2P 间切换；局域网使用客户端固定的私有 CA，公网入口使用系统受信证书，自签名 FRP 入口在配对时固定远程 CA。
3. **会话桥接层**：已认证的 HTTPS 与 WebSocket 请求转发到本机 DSH API 与事件流，客户端看到与桌面端一致的会话、工作区、消息、工具与审批，不另存一份会话状态。
4. **内置服务与定制层**：账号端点与服务端运行时以密文和数字清单打包，解密只发生在 Host 进程内；`/yym <需求>` 把 `$DSH_HOME/yuyuan-host/` 当前定制快照交给 DSH Agent，所有改动都留在插件状态目录内。

## 扩展与自定义

在 DSH 对话中运行 `/yym <需求>`，例如 `/yym 把手机端改成深色主题`。Agent 会先读取 `mobile.css`、`mobile.js` 与已安装扩展状态，再只修改 `$DSH_HOME/yuyuan-host/` 下的文件。

- `mobile.css`：手机端样式覆盖。
- `mobile.js`：配对移动页面加载的手机端脚本。
- `extensions/<id>/`：可选电脑端扩展，包含 `extension.json`、`host.mjs` 与可选的手机端资源。
- 扩展默认以 in-process 方式执行，也可按需选择 worker 隔离；高级配置见[扩展 Worker](docs/EXTENSION_WORKERS.md)与[客户端模块](docs/CLIENT_MODULES.md)。

CSS/JS 更新会在几秒内作用于已配对移动页面，无需刷新页面。

## 安全

- 移动访问使用独立 HTTPS 与按设备发放的配对凭据，与普通 DSH 网页登录凭据分离。
- 管理面板 API 仅接受本机回环对端，不会通过移动监听或公网反向代理暴露。
- 设备 token 绑定配对 Origin，远程地址变化时不会转发到新 Origin。
- 账号端点与内置服务端二进制只以密文和数字清单发布，客户端界面不显示服务端地址；运行时解密发生在 Host 进程内。该方案用于避免明文泄露与随手扫描，不等同于对拥有本机完全控制权者的绝对防逆向承诺。
- 切勿在 `host.mjs` 中运行不可信代码；电脑端扩展拥有当前用户的完整本地权限。
- 漏洞请按 [SECURITY.zh-CN.md](SECURITY.zh-CN.md) 私下报告。

## 兼容性

| 范围 | 支持情况 |
| --- | --- |
| 桌面系统 | macOS（Intel / Apple 芯片）、Windows（x64 / arm64）、Linux（x64 / arm64） |
| Node.js | 22 LTS 与 24 LTS（CI 使用 Node 24） |
| DeepSeek Harness | 0.3.0-rc.2 及后续兼容的 0.3.x 版本，含 0.3.0-rc.4 界面能力 |
| 移动客户端 | iOS / iPadOS / watchOS / iPhone Duo 0.0.2（2026121705）；Android 0.0.1；HarmonyOS 0.0.2 |
| 手表适配 | Apple Watch、HarmonyOS 手表（旧鸿蒙与 NEXT）、Wear OS、ColorOS、BlueOS、Vela |
| 手机浏览器 | 现代 Safari、Chrome、Edge 与 Chromium 内核 WebView |
| 官方组件共存 | `cordis.patch.yml` 只插入 `dsh-yuyuan-m`，官方目录选择器等组件在 macOS、Windows、Linux 保持启用 |
| 插件管理图标 | 包清单 `icon` 与 `./icon` 导出（`256×256`，小于 256 KiB） |

## 文档

- [文档索引](docs/README.md)：连接、定制与排障专题。
- [发布与安装](RELEASE.zh-CN.md)：发布资产、校验与安装说明。
- [分支与评审](docs/governance/BRANCHING.zh-CN.md)：分支模型、评审规则与发布流程。
- [国际化规范](docs/governance/I18N.zh-CN.md)：GitHub 英文优先、GitX 中文优先规则。
- [贡献指南](CONTRIBUTING.zh-CN.md) · [安全策略](SECURITY.zh-CN.md) · [获取支持](SUPPORT.zh-CN.md) · [行为准则](CODE_OF_CONDUCT.zh-CN.md)。

## 开发

```sh
npm ci --ignore-scripts && npm run check:version && node scripts/check-repo-governance.mjs && npm run typecheck && npm test && npm run build
```

构建本地发布包：

```sh
npm pack --ignore-scripts && sh installer/build-release.sh
```

本地刷新仓库图表与徽章数据：

```sh
GH_TOKEN=$(gh auth token) npm run stats
```

## 贡献者

见 [CONTRIBUTORS.md](CONTRIBUTORS.md)。

## 许可证

[AGPL-3.0-only](LICENSE)。
