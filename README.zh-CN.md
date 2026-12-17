<p align="center">
  <img src="assets/brand/repository-hero-ios.png" alt="驭元 Metasteer 在 iPhone、iPad、Apple Watch 与 iPhone Duo 上的界面" width="100%">
</p>
<p align="center"><sub>iPhone、iPad、Apple Watch 与 iPhone Duo 界面展示；截图使用演示数据</sub></p>

<p align="center">
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="README.md">English</a> ·
  <a href="docs/governance/BRANCHING.zh-CN.md">分支与评审</a> ·
  <a href="CONTRIBUTING.zh-CN.md">贡献指南</a> ·
  <a href="SECURITY.zh-CN.md">安全策略</a> ·
  <a href="SUPPORT.zh-CN.md">获取支持</a>
</p>

<h1 align="center">Metasteer Host · dsh-yuyuan-m</h1>

<p align="center">在 iPhone、iPad、Apple Watch 与 iPhone Duo 上安全、实时地使用 DeepSeek Harness。</p>

<p align="center">
  <a href="https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin/-/releases/v0.0.1"><img src="https://img.shields.io/badge/version-0.0.1-2563EB" alt="当前版本 0.0.1"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-0F172A" alt="AGPL-3.0-only"></a>
  <a href="https://gitx.cn.xyaax.com/Sujiner/metasteer-downloads/-/releases/v0.0.1"><img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux%20%C2%B7%20arm64-111827" alt="支持 macOS、Windows、Linux 与 arm64"></a>
  <a href="https://gitx.cn.xyaax.com/Sujiner/metasteer-downloads/-/releases/v0.0.1"><img src="https://img.shields.io/badge/mobile-iPhone%20%7C%20iPad%20%7C%20Apple%20Watch%20%7C%20Duo-2563EB" alt="支持 iPhone、iPad、Apple Watch 与 iPhone Duo"></a>
  <a href="https://gitx.cn.xyaax.com/Sujiner/metasteer-downloads/-/releases/v0.0.1"><img src="https://img.shields.io/badge/DeepSeek%20Harness-plugin-22C55E" alt="DeepSeek Harness 插件"></a>
</p>

<p align="center">
  <a href="#能做什么">能做什么</a> ·
  <a href="#下载">下载</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#连接教程">连接教程</a> ·
  <a href="#工作原理">工作原理</a> ·
  <a href="#安全">安全</a> ·
  <a href="#兼容性">兼容性</a> ·
  <a href="#开发">开发</a>
</p>

> `dsh-yuyuan-m`（Metasteer Host）是 **DeepSeek Harness 的本机设备控制插件**，桌面端与移动端共用一套代码。桌面端支持 macOS（Intel 与 Apple 芯片）、Windows（x64 与 arm64）和 Linux（x64 与 arm64）；移动端支持 iPhone、iPad、Apple Watch、iPhone Duo、Android、HarmonyOS 以及手机浏览器。每次配对都会显示真实设备名称、型号与首次配对时间。
>
> **当前版本：0.0.1。** 包名已由 `yuyuan-host` 更名为 `dsh-yuyuan-m`；DSH 侧栏与面板标题显示“驭元”，包名与命令行仍为 `dsh-yuyuan-m`。配对数据与 TLS 证书保存在 `$DSH_HOME/yuyuan-host/`，升级无需重新配对。仓库以 **AGPL-3.0-only** 开源。

<p align="center">
  <a href="https://gitx.cn.xyaax.com/Sujiner/metasteer-downloads/-/releases/v0.0.1"><img src="assets/brand/app-icon-rounded.svg" alt="Metasteer 应用图标" width="72" height="72"></a><br>
  <a href="https://gitx.cn.xyaax.com/Sujiner/metasteer-downloads/-/releases/v0.0.1"><strong>下载 0.0.1 发布包</strong></a><br>
  <sub>macOS / Windows / Linux · GitX 国内下载与 SHA256 校验</sub>
</p>

## 能做什么

- **一处会话，随时续接**：在电脑和手机上继续同一批会话、工作区、消息与工具调用。
- **配对认证访问**：移动访问使用独立 HTTPS 与设备配对；iOS 客户端固定局域网私有 CA，公网远程入口使用系统受信证书，自签名 FRP 入口在配对时固定远程 CA。
- **局域网与远程双通道互相独立**：在电脑附近优先使用局域网，延迟最低；离开当前网络后可启用 Tailscale Funnel、cpolar、cloudflared、自建 FRP 或自有反向代理。
- **设备管理**：电脑端列出真实设备名称、型号与首次配对时间；客户端把所有已配对电脑集中展示。
- **不改 DSH 源码的定制能力**：在对话中运行 `/yym <需求>`，即可定制手机界面或添加电脑端能力，所有写入限定在 `$DSH_HOME/yuyuan-host/`。
- **手表端完整适配**：移动客户端覆盖 Apple Watch、HarmonyOS 手表（旧鸿蒙与 HarmonyOS NEXT）以及 Wear OS / ColorOS / BlueOS / Vela 手表适配，在平台能力允许时同步账号头像、主题、会话详情、审批提醒与语音输入。

## 下载

当前仅发布 `v0.0.1`。历史 Release 已清理，旧 Git tag 保留用于追溯。

| 下载源 | Release 页面 | 说明 |
| --- | --- | --- |
| GitX（国内推荐） | <https://gitx.cn.xyaax.com/Sujiner/metasteer-downloads/-/releases/v0.0.1> | 国内镜像下载，中文优先 |
| GitHub（全球） | <https://github.com/su-jiner/dsh-yuyuan-m/releases/tag/v0.0.1> | 英文优先仓库与发布说明 |

### 发布包

| 文件 | GitX 国内下载 | GitHub 下载 |
| --- | --- | --- |
| macOS 安装包 | [dsh-yuyuan-m-0.0.1-macos.tar.gz](https://gitx.cn.xyaax.com/Sujiner/metasteer-downloads/-/releases/v0.0.1/downloads/dsh-yuyuan-m-0.0.1-macos.tar.gz) | [dsh-yuyuan-m-0.0.1-macos.tar.gz](https://github.com/su-jiner/dsh-yuyuan-m/releases/download/v0.0.1/dsh-yuyuan-m-0.0.1-macos.tar.gz) |
| Linux 安装包 | [dsh-yuyuan-m-0.0.1-linux.tar.gz](https://gitx.cn.xyaax.com/Sujiner/metasteer-downloads/-/releases/v0.0.1/downloads/dsh-yuyuan-m-0.0.1-linux.tar.gz) | [dsh-yuyuan-m-0.0.1-linux.tar.gz](https://github.com/su-jiner/dsh-yuyuan-m/releases/download/v0.0.1/dsh-yuyuan-m-0.0.1-linux.tar.gz) |
| Windows 安装包 | [dsh-yuyuan-m-0.0.1-windows.zip](https://gitx.cn.xyaax.com/Sujiner/metasteer-downloads/-/releases/v0.0.1/downloads/dsh-yuyuan-m-0.0.1-windows.zip) | [dsh-yuyuan-m-0.0.1-windows.zip](https://github.com/su-jiner/dsh-yuyuan-m/releases/download/v0.0.1/dsh-yuyuan-m-0.0.1-windows.zip) |
| 通用安装包 | [dsh-yuyuan-m-0.0.1-universal.zip](https://gitx.cn.xyaax.com/Sujiner/metasteer-downloads/-/releases/v0.0.1/downloads/dsh-yuyuan-m-0.0.1-universal.zip) | [dsh-yuyuan-m-0.0.1-universal.zip](https://github.com/su-jiner/dsh-yuyuan-m/releases/download/v0.0.1/dsh-yuyuan-m-0.0.1-universal.zip) |
| 校验文件 | [SHA256SUMS-0.0.1.txt](https://gitx.cn.xyaax.com/Sujiner/metasteer-downloads/-/releases/v0.0.1/downloads/SHA256SUMS-0.0.1.txt) | [SHA256SUMS-0.0.1.txt](https://github.com/su-jiner/dsh-yuyuan-m/releases/download/v0.0.1/SHA256SUMS-0.0.1.txt) |

每个压缩包内含 `manifest.json`、`SHA256SUMS`、`README-INSTALL.md` 与插件包本体。

## 快速开始

### 方式一：发布包一键安装（推荐）

```sh
# macOS / Linux（国内网络可把下方地址替换为「发布包」表格中的 GitX 链接）
curl -fL -O https://github.com/su-jiner/dsh-yuyuan-m/releases/download/v0.0.1/dsh-yuyuan-m-0.0.1-macos.tar.gz
tar -xzf dsh-yuyuan-m-0.0.1-macos.tar.gz
cd dsh-yuyuan-m-0.0.1-macos && ./install.sh
```

```powershell
# Windows：解压 dsh-yuyuan-m-0.0.1-windows.zip 后双击 install.cmd
```

安装脚本会自动定位 DeepSeek Harness 的 `dsh`，选择 `desktop`（无则 `web`）profile 并安装；追加 `--with-setup` 可同时完成移动访问初始化。安装完成后请完全退出并重新打开 DeepSeek Harness。

### 方式二：DSH Desktop 插件页

打开 **插件管理 → 从安装包安装**，选择下载的安装包，按提示重启 DSH。

### 方式三：命令行

```powershell
dsh plugin --profile web add file:./dsh-yuyuan-m-0.0.1.tgz
dsh plugin --profile web exec dsh-yuyuan-m setup
dsh --profile web
```

`setup` 会自动选择并记住当前局域网地址。设置、证书、已配对设备与定制文件统一保存在 `$DSH_HOME/yuyuan-host/`。

### 移动客户端

| 客户端 | 当前版本 | 覆盖设备 |
| --- | --- | --- |
| iOS / iPadOS / watchOS / iPhone Duo | 0.0.2（构建 2026121705） | iPhone、iPad、Apple Watch、iPhone Duo |
| Android 客户端系列 | 0.0.1 | Android 手机及 Wear OS / ColorOS / BlueOS / Vela 手表适配 |
| HarmonyOS 客户端系列 | 0.0.2 | HarmonyOS 手机与手表，包含旧鸿蒙与 HarmonyOS NEXT 适配 |

iOS 客户端通过 TestFlight 内部测试分发，iOS 源码不在本仓库维护。不安装 App 也可以直接用手机浏览器打开电脑端生成的配对链接。配对后在客户端选择局域网或远程访问即可，手机无需额外安装隧道客户端。

## 连接教程

局域网和远程访问是两套相互独立的通道：在电脑附近优先使用局域网，延迟最低；离开当前网络后再启用远程访问。电脑端分别管理开关与配对授权，客户端把所有已配对电脑集中展示。

### 局域网访问

1. 让手机和电脑连接同一个 Wi-Fi、以太网或手机热点，在 DeepSeek Harness 左下角打开 **移动访问 → 局域网**。
2. 若局域网访问未开启，先点击开启，再点击 **生成并复制密钥**，面板会显示配对二维码。
3. 在移动客户端进入 **局域网访问**，扫描并选择电脑，然后扫描二维码或粘贴配对密钥。
4. 配对完成后会建立持久设备信任，之后自动发现并重连；切换 Wi-Fi、热点或 DHCP 地址通常无需重新配对。

端口说明：`dsh web --port` 修改 DSH Web 上游端口（默认 `3080`），插件自动跟随；`dsh-yuyuan-m setup --port` 修改移动 HTTPS 监听端口（默认 `3443`），配对二维码会包含实际端口。

<details>
<summary>无界面主机、内网代理与额外来源网段</summary>

无图形界面的 Linux 主机，或通过局域网 IP / 反向代理打开 DSH Web 时，左下角 **移动访问** 管理面板同样可用。管理 API 仍要求 TCP 对端为本机回环（例如本机 `socat` 或反向代理连接 `127.0.0.1`），不会把管理口暴露到公网。浏览器 `Host` 可为 `localhost`、RFC1918 或 IPv4 链路本地地址，公网 IP 与任意域名仍返回 `403`。反向代理只能面向可信本机或内网请求，不得把 `/api/mobile-access` 转发到互联网。独立的移动 HTTPS 监听（默认 `3443`）只提供移动端界面。

已有 WireGuard 等受控路由网络时，可使用[额外可信网段](docs/TRUSTED_NETWORKS.md)。它只追加明确的来源 CIDR，不建立 VPN 或路由，也不自动修改 Windows 防火墙。

</details>

不安装 App 时，点击 **复制配对链接** 并在手机浏览器打开。局域网使用私有证书，浏览器首次访问可能提示不受信任；确认是自己的 DSH 网关后再按浏览器指引继续。公网证书远程入口不应出现证书警告；若出现请检查通道和证书，不要直接忽略。

浏览器配对填写电脑端显示的 43 位配对码；以 `dsh1.` 或 `dsh2.` 开头的是 iOS App 密钥，不要填入浏览器配对框。优先打开电脑端复制的配对链接，它会自动填写配对码；过期后在电脑端重新生成。

### 远程访问

远程访问默认关闭，手机无需另外安装 Tailscale、cpolar、cloudflared 或 FRP。远程服务可能受带宽与连接限额影响：

- [cpolar 免费方案](https://svip.cpolar.com/pricing)：当前 1 Mbps。
- [Tailscale Funnel](https://tailscale.com/docs/features/tailscale-funnel#requirements-and-limitations)：存在不可配置的带宽限制。
- cloudflared 快速隧道由 Cloudflare 免费提供，地址随机且有限流，官方定位为开发测试用途。

| 连接方式 | 需要准备 | 说明 |
| --- | --- | --- |
| cpolar | cpolar 账号与 Authtoken | 免费临时地址可能变化，免费方案限速明显 |
| cloudflared 快速隧道 | 无需账号或域名 | 临时随机地址，不支持 SSE，即时通知受限，仅适合测试 |
| cloudflared 命名隧道 | Cloudflare 账号与域名 | 固定域名，长期使用通常最稳定 |
| Tailscale Funnel | Tailscale 登录与 Funnel 授权 | 可用性取决于网络条件 |
| 自建 FRP | VPS、域名或公网 IPv4 | 参考[部署指南](docs/SELF_HOSTED_FRP.md)或[接入既有 frps](docs/ATTACH_EXISTING_FRPS.md) |
| 自有反向代理 | 公网 HTTPS 代理 | 插件只提供带认证的后端，参考[自建源站](docs/SELF_HOSTED_ORIGIN.md) |
| 托管 Caddy | 腾讯云 DNSPod 管理的域名与公网入站 | 插件管理 HTTPS 与证书，支持 Windows / Linux x64，参考[托管 Caddy](docs/CADDY_MANAGED.md) |

1. 在 DeepSeek Harness 左下角打开 **移动访问 → 远程**，选择通道并完成登录或配置。
2. 状态变为“远程访问已就绪”后，点击 **生成远程配对二维码**。自备代理模式下“后端已监听”不等于公网就绪，仍需确认公网 HTTPS 与 WebSocket 可用。
3. 在移动客户端选择 **远程访问**，扫描当前二维码完成配对；公网证书入口也可用手机浏览器打开。
4. 之后客户端使用保存的地址与凭据自动重连。临时地址变化时，重新扫描电脑端当前二维码验证新地址即可，无需清除 App 数据；旧设备 token 不会发送给新 Origin。

若页面能打开但一直“重连中”，请按[慢链路与反复重连指南](docs/SLOW_CONNECTIONS.md)区分 WebSocket 升级失败、慢速数据同步与心跳超时。

## 工作原理

`dsh-yuyuan-m` 由四层协作组成，不修改 DeepSeek Harness 源码，也不会禁用官方 DSH 组件。

```mermaid
flowchart LR
  A["移动客户端 / 浏览器"] -->|"HTTPS + WebSocket，固定 CA 或受信证书"| B["dsh-yuyuan-m 网关"]
  B --> C["DSH 本机 API 与会话事件流"]
  C --> D["DeepSeek Harness 桌面/网页运行时"]
  B --> E["配对、信任与访问控制"]
  F["/yym 定制与扩展"] --> B
  F --> G["$DSH_HOME/yuyuan-host/"]
```

1. **宿主插件层**：DeepSeek Harness 以 Cordis 插件方式加载 `dsh-yuyuan-m`，注册控制面板、配对服务与本机网关；`cordis.patch.yml` 只追加插件自身条目，官方目录选择器等组件保持启用并自行选择各平台实现。
2. **配对与传输层**：网关在独立 HTTPS 端口（默认 `3443`）或远程隧道上监听。配对时把一次性密钥换成持久设备凭据；局域网使用客户端固定的私有 CA，公网远程入口使用系统受信证书，自签名 FRP 入口需在配对时固定远程 CA。
3. **会话桥接层**：已认证的 HTTPS 与 WebSocket 请求转发到本机 DSH API 与事件流，客户端看到的会话、工作区、消息、工具与审批和桌面端完全一致，不另存一份会话状态。
4. **定制与扩展层**：`/yym <需求>` 把 `$DSH_HOME/yuyuan-host/` 的当前定制快照交给 DSH Agent；`mobile.css` 与 `mobile.js` 调整手机界面，`extensions/<id>/` 下的扩展通过同一认证网关暴露电脑端动作与路由。所有改动都留在插件状态目录内，不触碰 DSH 源码。

## 扩展与自定义

在 DSH 对话中运行 `/yym <需求>`，例如 `/yym 把手机端改成深色主题`。Agent 会先读取 `mobile.css`、`mobile.js` 与已安装扩展的当前状态，再只修改 `$DSH_HOME/yuyuan-host/` 下的文件。

- `mobile.css`：手机端样式覆盖。
- `mobile.js`：配对移动页面加载的手机端脚本。
- `extensions/<id>/`：可选电脑端扩展，包含 `extension.json`、`host.mjs` 与可选的手机端资源。
- 扩展默认以 in-process 方式执行，也可按需选择 worker 隔离；高级配置见[扩展 Worker](docs/EXTENSION_WORKERS.md)与[客户端模块](docs/CLIENT_MODULES.md)。

保存后已配对的移动页面会在几秒内生效，CSS/JS 更新无需刷新页面。

## 安全

- 移动访问使用独立 HTTPS 与按设备发放的配对凭据，与普通 DSH 网页登录凭据分离。
- 管理面板 API 仅接受本机回环对端，不会通过移动监听或公网反向代理暴露。
- 设备 token 绑定配对 Origin，远程地址变化时不会转发到新 Origin。
- 切勿在 `host.mjs` 中放入不可信代码；电脑端扩展拥有当前用户的完整本地权限。
- 漏洞请按 [SECURITY.zh-CN.md](SECURITY.zh-CN.md) 私下报告。

## 兼容性

| 范围 | 支持情况 |
| --- | --- |
| 桌面系统 | macOS（Intel / Apple 芯片）、Windows（x64 / arm64）、Linux（x64 / arm64） |
| Node.js | 22 LTS 与 24 LTS（CI 使用 Node 24） |
| DeepSeek Harness | 0.3.0-rc.2 及后续兼容的 0.3.x 版本 |
| 移动客户端 | iOS / iPadOS / watchOS / iPhone Duo 0.0.2（2026121705）；Android 0.0.1；HarmonyOS 0.0.2 |
| 手表适配 | Apple Watch、HarmonyOS 手表（旧鸿蒙与 NEXT）、Wear OS、ColorOS、BlueOS、Vela |
| 手机浏览器 | 现代 Safari、Chrome、Edge 与 Chromium 内核 WebView |
| 官方组件共存 | `cordis.patch.yml` 只插入 `dsh-yuyuan-m`，官方目录选择器等组件在所有平台保持启用 |

## 开发

```sh
npm ci --ignore-scripts
npm run check:version
node scripts/check-repo-governance.mjs
npm run typecheck
npm test
npm run build
```

构建本地发布包：

```sh
npm pack --ignore-scripts
sh installer/build-release.sh
```

治理、分支、发布与架构说明见 [CONTRIBUTING.zh-CN.md](CONTRIBUTING.zh-CN.md)、[RELEASE.zh-CN.md](RELEASE.zh-CN.md) 与 [docs/README.md](docs/README.md)。

## 贡献者

见 [CONTRIBUTORS.md](CONTRIBUTORS.md)。

## 许可证

[AGPL-3.0-only](LICENSE)。
