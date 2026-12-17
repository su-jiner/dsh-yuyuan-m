<p align="center">
  <img src="assets/brand/repository-hero-ios.png" alt="驭元 Metasteer 在 iPhone、iPad、Apple Watch 与 iPhone Duo 上的界面" width="100%">
</p>
<p align="center"><sub>iPhone、iPad、Apple Watch 与 iPhone Duo 界面展示；App Store 截图使用演示数据</sub></p>

<p align="center">
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="docs/governance/BRANCHING.zh-CN.md">分支与协作规范</a> ·
  <a href="CONTRIBUTING.zh-CN.md">贡献指南</a> ·
  <a href="SECURITY.zh-CN.md">安全政策</a> ·
  <a href="SUPPORT.zh-CN.md">支持</a>
</p>

<h1 align="center">驭元主机 · dsh-yuyuan-m</h1>

<p align="center">在 iPhone、iPad、Apple Watch 与 iPhone Duo 上安全、实时地使用电脑中的 DeepSeek Harness。</p>

<p align="center">
  <a href="https://github.com/su-jiner/dsh-yuyuan-m/releases"><img src="https://img.shields.io/badge/version-0.4.4-2563EB" alt="当前版本 0.4.4"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-0F172A" alt="AGPL-3.0-only"></a>
  <a href="https://github.com/su-jiner/dsh-yuyuan-m/releases"><img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux%20%C2%B7%20arm64-111827" alt="电脑端支持 macOS / Windows / Linux（含 arm64）"></a>
  <a href="https://github.com/su-jiner/dsh-yuyuan-m/releases"><img src="https://img.shields.io/badge/mobile-iPhone%20%7C%20iPad%20%7C%20Apple%20Watch%20%7C%20Duo-2563EB" alt="移动端支持 iPhone、iPad、Apple Watch 与 iPhone Duo"></a>
  <a href="https://github.com/su-jiner/dsh-yuyuan-m/releases"><img src="https://img.shields.io/badge/DeepSeek%20Harness-plugin-22C55E" alt="DeepSeek Harness 插件"></a>
  <a href="https://awesome-dsh-plugin.com/awesome-dsh-plugin"><img src="https://awesome-dsh-plugin.com/badge.svg" alt="Awesome DSH Plugin"></a>
</p>

<p align="center">
  <a href="#能做什么">能做什么</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#连接教程">连接教程</a> ·
  <a href="#扩展与自定义">扩展与自定义</a> ·
  <a href="#设备管理">设备管理</a> ·
  <a href="#第三方插件适配">第三方插件适配</a> ·
  <a href="#安全">安全</a> ·
  <a href="#兼容性">兼容性</a> ·
  <a href="#开发">开发</a> ·
  <a href="#metasteer-移动端控制桥081">控制桥</a> ·
  <a href="https://github.com/su-jiner/dsh-yuyuan-m/releases">更新记录</a>
</p>

> dsh-yuyuan-m（驭元主机）是 DeepSeek Harness 的**本机设备控制插件**，多端同源：电脑端覆盖 macOS（Intel / Apple 芯片）、Windows（x64 / arm64）、Linux（x64 / arm64）；移动端覆盖 iPhone、iPad、Apple Watch、iPhone Duo、Android、HarmonyOS 与手机浏览器。iOS 客户端当前为 **0.0.2（构建 2026121701）**，TestFlight 内部测试已上传。各端配对都会上报真实设备名与机型。
>
> **当前版本：0.4.4**。插件包由 `yuyuan-host` 正式更名为 `dsh-yuyuan-m`；DSH 侧栏和面板标题显示「驭元」，底层包名与 CLI 保持 `dsh-yuyuan-m`。为保留已配对设备与 TLS 证书，状态目录继续沿用 `~/.dsh/yuyuan-host`，升级不需要重新配对；「插件管理 → 连接设备」显示真实设备名、机型与首次连接时间，远程通道提供 Tailscale / cpolar / cloudflared / 自建 FRP 全量入口。[下载与更新](https://github.com/su-jiner/dsh-yuyuan-m/releases)。仓库已于 2026-12-15 公开，许可证为 **AGPL-3.0-only**。0.3.1 起访问面板使用左侧连接导航与右侧单一工作区的暖纸控制台，并内置生产服务端地址与加密服务端二进制。
>
> **安装包名**：`dsh-yuyuan-m`。从旧版本升级时，安装器会先卸载 `dsh-mobile-apple` 或 `yuyuan-host` 旧包，再安装 `dsh-yuyuan-m`；已有配对数据仍从 `~/.dsh/yuyuan-host` 读取，旧包与新包不会同时注册网关。

<p align="center">
  <a href="https://github.com/su-jiner/dsh-yuyuan-m/releases"><img src="assets/brand/app-icon-rounded.svg" alt="驭元 App 图标" width="72" height="72"></a><br>
  <a href="https://github.com/su-jiner/dsh-yuyuan-m/releases"><strong>下载安装包 0.4.4</strong></a><br>
  <sub><a href="https://github.com/su-jiner/dsh-yuyuan-m/releases">macOS / Windows / Linux · GitHub Release 附件与 SHA256</a></sub>
</p>

dsh-yuyuan-m 让 iPhone、iPad、Apple Watch、iPhone Duo 或手机浏览器通过局域网，或可选的 Tailscale Funnel、cpolar、cloudflared、自建 FRP 或自有反向代理远程通道连接电脑，继续使用同一份会话、工作区、消息和工具。电脑端分别启停局域网与远程访问、分别管理配对授权；iOS App 统一显示已配对电脑，并在「连接设备」中标注每台手机的名称、机型和首次连接时间。插件不修改 DeepSeek Harness 源码。

移动访问使用独立 HTTPS 与设备配对；iOS App 固定局域网私有 CA，公开远程通道使用系统信任的证书；自签 FRP 入口还需在配对时固定远程 CA。

它还能在 DSH 对话里用 `/mobile <需求>` 定制手机端。

## 能做什么

- **在手机上继续电脑端的工作**：同一份会话、工作区、消息和工具，实时同步。
- **用对话定制手机端**：在 DSH 对话里提出布局、交互或功能需求；文件修改完成后，手机页面通常会自动刷新。
- **专属触屏布局**：会话抽屉、工具详情、设置、提问卡片和输入栏都按手机、平板与手表重新组织；iOS App 跟随系统语言（简体中文、英语、意大利语、德语、西班牙语、法语、日语、俄语），插件界面跟随 DSH 语言。
- **多种远程通道**：Tailscale、cpolar、cloudflared 快速/命名隧道、自建 FRP、自有反向代理，按网络任选；Windows/Linux x64 还可由插件托管 Caddy HTTPS 与证书。
- **配对与多设备**：扫码、链接或密钥配对一次；切换 Wi-Fi、热点或 IP 后通常自动恢复；App 在一个列表中显示局域网和远程配对的电脑，定期检测可达状态，并支持切换、重新配对或删除本地记录。
- **一键诊断与放行**：检查版本、网关、网卡、防火墙和远程通道，生成脱敏报告；被拦截的第三方插件连接按确切路径一键放行。
- **任务系统通知**：任务完成与待输入以 iOS 系统通知提醒，可在 App 内的 DSH“通用设置”中开启，锁屏文本脱敏。
- **连接设备一目了然**：电脑端「管理配对设备」逐条显示手机名称、机型（iPhone 18 Pro、iPad Pro 13-inch (M5)、Apple Watch Series 12 等）、首次连接时间与到期时间；旧记录缺型号时明确标注，不猜测。
- **纵深安全**：局域网固定私有 CA，公开远程入口使用受信任 HTTPS；自签 FRP 入口由 App 固定远程 CA。凭据存 iOS Keychain，设备令牌只发往精确 Origin，第三方 WS 默认拦截。

配对设备可以操作电脑上的 DSH，应视为完全受信任的设备。局域网只在可信网络开启；远程访问应使用可靠的 HTTPS 通道。手机丢失时，请立即从电脑端撤销设备。

## 快速开始

先在电脑安装插件，再用 iOS App 或手机浏览器配对。按你使用的 DSH 选择安装方式。

### 方式一：发布包一键安装（推荐）

从上方[下载页](https://github.com/su-jiner/dsh-yuyuan-m/releases)下载对应平台的包，**无需登录**：

| 平台 | 包 | 操作 |
|---|---|---|
| macOS | `dsh-yuyuan-m-0.4.4-macos.tar.gz` | 解压后 `./install.sh` |
| Linux | `dsh-yuyuan-m-0.4.4-linux.tar.gz` | 解压后 `./install.sh` |
| Windows | `dsh-yuyuan-m-0.4.4-windows.zip` | 解压后双击 `install.cmd` |
| 任意 | `dsh-yuyuan-m-0.4.4-universal.zip` | 内含三平台脚本与插件包 |

安装器会自动定位 DeepSeek Harness 的 `dsh`，选择 `desktop`（不存在则 `web`）profile 并安装。安装完成后**完全退出并重新打开 DeepSeek Harness**。

### 方式二：DSH Desktop 插件页

在应用的 **插件** 页面选择本地 `.tgz` 安装并启用 `dsh-yuyuan-m`，再打开 **移动访问** 配置局域网或远程通道。Desktop 的 profile 由应用管理，不适用下面的 `--profile` 命令。

安装或更新后，请从应用菜单正常退出并重新打开 Desktop，无需清除会话或配对数据。

### 方式三：命令行

```powershell
dsh plugin --profile web add file:./dsh-yuyuan-m-0.4.4.tgz
dsh plugin --profile web exec dsh-yuyuan-m setup
dsh --profile web
```

<details>
<summary>使用 DeepSeek Harness 源码目录</summary>

在 DeepSeek Harness 源码目录中执行：

```powershell
pnpm install
pnpm dsh plugin --profile web add file:./dsh-yuyuan-m-0.4.4.tgz
pnpm dsh plugin --profile web exec dsh-yuyuan-m setup
pnpm dsh --profile web
```

首次打开“移动访问”时，页面会列出电脑当前网络；确认网卡后由插件生成私有证书并配置局域网，按提示重启一次 DSH 即可使用，无需再打开终端运行 `setup`。

</details>

`setup` 会自动选择并记住当前局域网，切换 Wi-Fi、热点或 IP 后通常自动恢复；仅在自动选择失败时使用 `--address 192.168.x.x`。设置、证书、设备和自定义文件保存在 `$DSH_HOME/yuyuan-host/`。

### 安装手机 App

iOS 客户端当前版本 **0.0.2（构建 2026121701）**，随主 App 一同打包 iPhone、iPad、Apple Watch 与 iPhone Duo 界面，0.0.2 已通过 TestFlight 内部测试分发。iOS 源码不在本仓库维护；不安装 App 也可以直接用手机浏览器打开电脑端生成的配对链接。随后按[连接教程](#连接教程)选择局域网或远程访问；手机不需要安装额外的隧道客户端。

| 设备 | 当前版本 | 形态 |
| --- | --- | --- |
| iPhone | 0.0.2 | 底部三标签、会话抽屉与扫码配对 |
| iPad | 0.0.2 | 固定侧栏与三栏会话 |
| Apple Watch | 0.0.2 | 独立 watchOS App，查看状态、审批与会话 |
| iPhone Duo | 0.0.2 | 折叠外屏与完全展开三栏自适应 |

插件在桌面界面加载时检查新版本，有更新时在访问面板标题右侧显示“更新插件”，安装后需重启 DSH。本地开发包不会被自动覆盖，iOS App 不会主动检查或推送版本更新。

## 连接教程

局域网和远程访问是两套相互独立的连接：在电脑附近优先使用局域网，延迟最低；离开当前网络时再启用远程访问。电脑端分别管理开关与配对授权；iOS App 将所有已配对电脑集中显示在设备列表中。

### 局域网访问

适合同一 Wi-Fi、以太网或手机热点，是默认且最简单的连接方式。

1. 让手机和电脑连接同一个局域网，在 DeepSeek Harness 左下角打开 **移动访问 → 局域网**。
2. 如果尚未开启，点击 **开启局域网访问**；随后点击 **生成并复制密钥**，面板会显示配对二维码。
3. 在 iOS App 中进入 **局域网访问**，扫描发现电脑并点击设备，再扫描二维码或粘贴配对密钥。
4. 配对完成后会建立持久设备信任。以后打开 App 会自动发现并连接，切换 Wi-Fi、热点或 DHCP 地址通常不需要重新配对。

端口说明：`dsh web --port` 修改 DSH Web 上游端口（默认 3080），插件会自动跟随；`dsh-yuyuan-m setup --port` 修改 Mobile HTTPS 监听端口（默认 3443），配对二维码会包含实际端口。

<details>
<summary>无界面主机、内网代理与额外来源网段</summary>

无图形界面的 Linux 主机，或通过局域网 IP / 反向代理打开 DSH Web 时，左下角 **移动访问** 管理口同样可用。管理 API 仍要求 TCP 对端是本机回环（例如本机 `socat` / 反向代理连到 `127.0.0.1`），不会把插件自己暴露到公网；浏览器 Host 可以是 `localhost`、RFC1918 或 IPv4 链路本地地址，公网 IP 和任意域名仍会返回 403。反向代理必须只对可信的本机或内网请求开放，不能把 `/api/mobile-access` 管理路径公开转发到互联网。手机走的独立 HTTPS 入口（默认 3443）仍是移动端界面，不会变成桌面管理口。

已有 WireGuard 等受控路由网络时，插件提供[额外可信网段](docs/TRUSTED_NETWORKS.md)。它只追加明确的来源 CIDR，不建立 VPN 或路由，也不自动改 Windows 防火墙。

</details>

不安装 App 也可以访问：点击 **复制配对链接**，在手机浏览器中打开。局域网使用私有证书，浏览器首次访问可能提示不受信任；只在确认这是自己的 DSH 网关后按浏览器指引继续。公开证书的远程入口不应出现证书警告，若出现请检查通道和证书，不要直接忽略。

手机浏览器中的配对和重新连接页面会按浏览器的 `Accept-Language` 显示简体中文、英文或意大利文；iOS App 则跟随系统语言。DSH 内的插件控制面板继续跟随 DSH 当前语言。

浏览器手动配对时填写电脑端显示的 43 位配对码；以 `dsh1.` 或 `dsh2.` 开头的是 iOS App 密钥，不要填入浏览器配对框。优先打开电脑端复制的配对链接，它会自动填写配对码；过期后在电脑端重新生成。

### 远程访问

适合手机离开电脑所在网络后使用。远程访问默认关闭，手机不需要另外安装 Tailscale、cpolar、cloudflared 或 FRP。

远程服务可能受带宽和连接限额影响：[cpolar 免费方案](https://svip.cpolar.com/pricing) 当前为 1 Mbps，[Tailscale Funnel](https://tailscale.com/docs/features/tailscale-funnel#requirements-and-limitations) 也存在不可配置的带宽限制，cloudflared 的 quick tunnel 由 Cloudflare 免费提供、地址随机且有限流。dsh-yuyuan-m使用静态资源 gzip、WebSocket 长连接和顶部按需加载改善体验；会话的历史窗口与分页大小由 DSH 决定，插件无法提高服务商限额。

页面能打开但一直“重连中”，应先区分 WebSocket 升级失败、慢速数据同步和心跳超时，操作见[慢链路与反复重连指南](docs/SLOW_CONNECTIONS.md)。0.5.4 还提供按确切路径启用的 WebSocket 压缩，默认关闭；长会话或计量网络可按指南尝试，并对比实际传输量。

下表的使用参考来自维护者在中国大陆自用网络的长期体验，不是普适测评；实际表现受运营商、网络和套餐影响，请在自己的手机网络验证。

| 连接方式 | 需要准备 | 地址特点与注意事项 | 维护者使用参考 |
| --- | --- | --- | --- |
| cpolar | cpolar 账号与 Authtoken | 免费临时地址可能变化 | 免费方案限速明显，日常加载与同步体验较差 |
| cloudflared 快速隧道 | 无需账号或域名 | 临时随机地址；不支持 SSE，[即时通知存在限制](docs/CLOUDFLARE_TUNNEL.md#快速隧道的功能限制)；[官方仅定位为开发测试用途](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) | 长期使用中经常断连，原因尚未确认；只作临时或测试选择 |
| cloudflared 命名隧道 | Cloudflare 账号与域名 | 固定域名；[配置指南](docs/CLOUDFLARE_TUNNEL.md) | 已长期使用的通道中最稳定；有账号和域名可优先尝试 |
| Tailscale Funnel | Tailscale 登录与 Funnel 授权 | 实际可用性取决于网络 | 自用网络常需代理辅助，仍可能连接失败；并非所有用户都需要代理 |
| 自建 FRP | 已有 VPS，域名或真实公网 IPv4 | 需管理服务器；[部署](docs/SELF_HOSTED_FRP.md)或[接入既有 frps](docs/ATTACH_EXISTING_FRPS.md) | 部署与资源更可控，长期稳定性取决于 VPS 线路、配置与运维 |
| 自有反向代理 | 已有公开 HTTPS 代理 | 插件只提供私有认证后端；[配置指南](docs/SELF_HOSTED_ORIGIN.md) | 可沿用自己的代理设施，稳定性取决于代理、线路与运维 |
| 托管 Caddy | 腾讯云 DNSPod 管理的域名与公网入站 | 插件管理 HTTPS 与证书；Windows/Linux x64；[配置指南](docs/CADDY_MANAGED.md) | 不提供内网穿透，需自行确认入站端口和映射；已有 Cloudflared 用户不必迁移 |

1. 在 DeepSeek Harness 左下角打开 **移动访问 → 远程**，按上表选择通道，完成登录或配置。
2. 状态变为“远程访问已就绪”后，点击 **生成远程配对二维码**。自备代理模式的“后端已监听”不等于公网就绪，仍需确认公网 HTTPS 与 WebSocket 可用。
3. 在 iOS App 中选择 **远程访问**，扫描当前二维码完成配对；公开证书入口也可用手机浏览器打开配对链接。
4. 以后 App 使用保存的地址与凭据自动重连。临时地址改变时，重新扫描电脑端当前二维码验证新地址，不需要清除 App 数据；旧设备 token 不会发送给新 Origin。

<details>
<summary>各通道的安装与登录步骤</summary>

在面板选择对应通道后：
   - **Tailscale Funnel**：点击 **启用远程访问**，在打开的官方页面完成一次 Tailscale 登录；按面板提示继续允许 Funnel，然后返回 DSH 等待连接就绪。
   - **cpolar**：点击 **安装官方组件**，登录 cpolar 控制台取得 Authtoken，粘贴后点击 **保存并连接**。组件只会在确认后下载到插件私有目录；免费临时地址可能在 DSH 或 cpolar 重启后变化。
   - **自建 FRP（高级）**：已有 VPS 时，展开 **自建连接**，填写 frps 信息和公开 HTTPS 域名或真实公网 IPv4。可以复制受限的 frps + Caddy 模板手动部署，也可以在 Ubuntu/Debian + systemd 上用 SSH 密钥一键部署；不支持密码登录。已有自定义 Caddy 站点时，请按指南手动部署并合并 import。部署或清理前须到 VPS 控制台核对主机指纹。本机 `frpc` 按需下载校验，VPS 需单独清理。需要 iOS App 0.3.3 或更新版本；证书、端口和操作步骤见 [自建 FRP 使用指南](docs/SELF_HOSTED_FRP.md)。
   - **自有反向代理**：展开 **自建连接 → 自有反向代理**，填写公网 HTTPS 地址（支持自定义端口）、私有监听 IPv4、独立 HTTP 后端端口（默认 3444）和代理来源 CIDR，再点击 **保存并启动后端**。适合已有 Lucky/Nginx/Caddy 的用户，无需隧道组件；需要 iOS App 0.4.0 或更高版本。详见 [自有反向代理指南](docs/SELF_HOSTED_ORIGIN.md)。
   - **托管 Caddy**：在 **自建连接 → 自有反向代理** 中选择 **托管 Caddy**，点击 **安装托管 Caddy** 并确认下载。填写公网 HTTPS 地址、腾讯云 DNSPod 凭据和本机 HTTPS 监听端口，再点击 **保存并启动 Caddy**。需要域名和可达的公网入站，不会替你穿透 CGNAT；端口映射与完整步骤见 [托管 Caddy 指南](docs/CADDY_MANAGED.md)。
   - **cloudflared 快速隧道**：点击 **安装官方组件**，插件在确认后从官方发布页下载固定版本到插件私有目录，随后自动申请一个临时公网地址（quick tunnel），**无需注册或登录**。适合不想注册账号的用户；quick tunnel 地址每次重连都会变化，官方定位为测试用途、有限流且无可用性保证，请勿用于必须长期可达的生产访问，只适合临时或验证场景。
   - **cloudflared 命名隧道**：已有 Cloudflare 账号和域名时，把隧道类型切到 **命名隧道**，填入连接器令牌、公网域名与本机转发端口，即可获得重启后不变的固定地址（令牌只存私有目录、只经环境变量传给 cloudflared）。步骤见 [Cloudflare 命名隧道](docs/CLOUDFLARE_TUNNEL.md)。

</details>

<details>
<summary>远程通知、服务器运维与安全限制</summary>

> **远程通知说明**：浏览器的 `Notification` 权限按 Origin 分别授权，网页系统通知只显示在运行该网页的设备上。iOS App 的任务提醒是独立的 0.4.0 功能，需要在 App 内 DSH 的 **设置 → 通用设置** 中主动开启，且依赖 WebView 页面仍存活；它不是通用的后台推送。需要可靠的后台推送时，请使用你已配置的服务端 webhook 或机器人通道。

Funnel 的运行组件把公开监听生命周期绑定到父进程和受限控制通道；父进程退出、控制通道关闭或显式停止时会结束当前代次并清理资源。中国大陆 VPS 上的未备案域名可能被云厂商拦截，此时可使用公网 IPv4 模式。插件会校验按需下载的固定版本组件；本机托管的配置与程序保存在 `$DSH_HOME/yuyuan-host/`，可在面板中清理。VPS 侧的文件须按自建连接指南单独清理。

自建 FRP 的托管部署使用指向 DSH 回环网关的 HTTP vhost：VPS 上的明文 vhost 只允许回环访问，由 Caddy 提供公网 HTTPS。0.4.6 新增“接入既有 frps”，不会安装或改动服务器；公开 CA 档仍需受限 HTTP vhost 与 Caddy，自签档则用 frps TCP 透传至电脑端 HTTPS 网关，须由 0.4.6 iOS App 在配对时固定 CA。自签档目前面向公网 IPv4，旧版 App 不支持；两档都不开放任意 FRP 配置。frps 的 `proxyBindAddr` 是全局代理监听设置，不能只为新增 TCP 入口调整而忽略已有明文 vhost。[接入指南](docs/ATTACH_EXISTING_FRPS.md)。

自有反向代理的 HTTP 后端只允许留在可信私网；**不要把它映射到公网，也不要绕过它直连 DSH 或现有 LAN 3443**。来源 CIDR 匹配代理的直接 TCP 来源，不信任转发头；反代须保留外部 Host（含端口）、Origin、Cookie 和 WebSocket。清除代理配置不会删除已配对远程设备。

各通道的系统和组件支持范围见[兼容性](#兼容性)。本机托管的程序、凭据与配置可从面板清理；VPS 上的文件必须按对应指南单独清理。

</details>

## 扩展与自定义

在 DSH 对话里输入 `/mobile <需求>`，当前会话的 agent 会处理定制请求；文件修改完成后，手机端通常会在几秒内刷新。例如：

```text
/mobile 把手机端做成老式终端的样子，让消息像终端输出一样逐行滚动
```

也可以让手机端调用电脑端的能力，比如实时读取电脑状态：

```text
/mobile 为手机端添加赛博朋克风格的电脑监控面板，实时显示电脑的 CPU、内存和磁盘占用
```

`/mobile` 把需求交给 DSH 对话中的 agent，由它直接修改本机 `$DSH_HOME/yuyuan-host/` 下的文件，已配对的移动页面会自动检查并应用。改动分两类：界面和交互在 `mobile.css`/`mobile.js`；需要电脑能力时用 `extensions/` 下的扩展，其 `host.mjs` 以本机用户权限在电脑上运行。不修改 DeepSeek Harness 源码。

定制需要从 **移动访问的配对入口**进入。直接打开普通 DSH 网页或调整浏览器为手机视口，不等于完成移动配对；文件存在也不代表当前页面已加载。若扩展接口返回 `401`，先核对入口与配对状态，不要开放匿名访问或公开 Cookie、Token。

旧的 `mobile.css` 补丁可能覆盖新版内置修复。排查布局时先备份文件，在同一会话、方向和字号下对比有无该样式的效果，不要先叠加更多规则。匹配 CSS Modules 类名时应限定到已核对的区域祖先，例如 `[data-dsh-mobile-header] [class*="_titleRow"]`，不要裸用后缀／子串选择器；用 `display: none` 隐藏操作区会移除其中功能，不等于折叠。感谢 [#219](https://github.com/saya-ch/dsh-mobile/issues/219) 提供的对照记录。

扩展清单及其脚本、样式和资源按版本标识刷新。插件监听到 `/mobile` 或扩展文件变化后，会通过已认证连接通知手机立即更新；页面可见时每 45 秒、隐藏时每 5 分钟的检查只作为断线兜底。Host 暂存失败会继续使用现有版本；若 Host 已更新但新手机界面激活失败，则关闭该扩展并自动重试，避免混用新旧能力。

扩展动作的 `input` 可以直接使用 `api.schema.object(...)` 等 Schemastery schema，也可以使用带 `parse(value)` 的适配器；手机端 `api.host.invoke()` 会按 JSON 请求发送，输入会在电脑端动作执行前完成校验和规范化。

附件功能优先复用 DSH 自带的文件上传。扩展若需模拟拖放，`dataTransfer` 除了 `files`，还须提供可迭代的 `items`（文件项列表），不能只拼一个 `files` 数组。部分 WebView 的原生拖放构造不完整，兼容处理可参考[插件内的文件投递实现](https://github.com/saya-ch/dsh-mobile/blob/main/src/native-mobile.ts)；`dragover` 接受或事件派发成功不代表附件已加入，应检查输入框中的附件与预览。

插件可选启用 [Worker 执行模式](docs/EXTENSION_WORKERS.md)，用于约束可信本地扩展的 JavaScript 阻塞；默认关闭，按扩展选择，故障后显式恢复，不自动重放操作。这不是权限沙箱，也不要求 App 同步版本。

<sub>你甚至可以通过扩展连接电脑上运行的酒馆，并从同一 App 打开它的简易移动前端。</sub>

> `host.mjs` 与本机程序拥有相同权限；仅创建和运行你理解并信任的电脑端扩展。

示例的实际效果：

<p align="center">
  <img src="assets/screenshots/crt-terminal-2.png" width="22%" alt="/mobile 定制为老式终端界面">
  <img src="assets/screenshots/crt-terminal-1.png" width="22%" alt="/mobile 定制为老式终端界面">
  <img src="assets/screenshots/cyberpunk-monitor-2.png" width="22%" style="margin-left:10px" alt="/mobile 定制为赛博朋克监控面板">
  <img src="assets/screenshots/cyberpunk-monitor-1.png" width="22%" style="margin-left:8px" alt="/mobile 定制为赛博朋克监控面板">
</p>

## 设备管理

配对设备可以从两侧查看：电脑端的 **移动访问 → 局域网 → 管理配对设备**，以及 iOS App 的“已配对设备”。

### 电脑端「连接设备」

每条设备记录显示：

- **设备名称**：手机配对时上报的本机名称，例如「潇潇的 iPhone」；
- **设备型号**：机型与平台，例如 `iPhone 18 Pro`、`iPad Pro 13-inch (M5)`；旧记录没有型号时显示「未上报型号」，不会编造；
- **首次连接**：这台设备第一次完成配对的时间（本地时区）；
- **到期时间**：设备凭据的有效期，到期后需要重新配对。

| 字段 | 来源 | 说明 |
| --- | --- | --- |
| 设备名称 | iOS `UIDevice.name`；Android `Build.MODEL`；HarmonyOS `deviceInfo.marketName` | 优先用户自定义名称，取不到时用可读机型 |
| 设备型号 | iOS `hw.machine` 映射；Android `Build.MANUFACTURER + Build.MODEL`；HarmonyOS `marketName / productModel` | 公开机型表映射到市场名；未收录机型显示系统机型 + 硬件标识 |
| 平台 | iOS `userInterfaceIdiom`；Android `android`；HarmonyOS `harmonyos` | 无型号时回退显示平台名（iPhone / iPad / Android / HarmonyOS / 浏览器） |
| 首次连接 | 配对落库时间 `createdAt` | 续期与升级都不会改写该时间 |
| 到期时间 | `expiresAt` | 由设备有效期决定 |

设备行右侧的 **撤销** 会立即删除持久化记录与令牌摘要，已连接的手机会立刻断开；旧令牌与未知令牌一样返回 `401 authentication_failed`。

### 手机端「已配对设备」

iOS App 在“已配对设备”中统一显示电脑及其局域网／远程连接记录。两种方式的授权彼此独立，同一台电脑可能有两条记录。升级会迁移旧凭据，无需重新配对；重新验证变化的地址后，相同身份的记录会合并并保留名称。自签 FRP 使用独立 CA 指纹，可能另成一条记录。Token 和固定的 CA 由 iOS Keychain 加密；配对二维码含短期配对信息，不含长期设备 Token 或 CA 私钥。

未手动指定标识时，公开证书远程入口的新配对使用电脑保存的随机标识，避免相同安装路径让两台电脑的记录互相覆盖。已有连接无需为此重新配对，也不需要更新 iOS App；局域网和自签 FRP 仍按各自的 CA 区分。更新后正常退出并重启 DSH，降级前请先阅读[状态备份注意事项](SECURITY.md#installation-identity-and-device-state-upgrades)。

每条记录显示自定义名称、连接方式、Origin、定期更新的可达状态和最近连接时间。绿色状态点表示“可达”，灰色状态点表示“检测中”“暂不可达”“配对已过期”或“电脑端已移除”；可达性检查直接验证 DSH Gateway，不依赖 ICMP，也不会把暂时断网误判成电脑端撤销。

- **启动行为 → 直接进入 DSH**（默认）：单设备直接连接；多设备优先连接上次使用的设备，其次按最近连接时间选择仍有效的设备。连接超过有限重试预算后自动回到列表，不会无限转圈。
- **启动行为 → 显示设备列表**：每次启动先选择电脑，适合经常在多台设备之间切换。入口是列表右上角 **设置 → 启动行为**，修改后立即保存。
- 点按设备行可连接；右侧“…”和长按提供相同的操作面板，可编辑名称、立即检测、重新配对或删除本地记录。删除前会二次确认，并提供短暂撤销；撤销只恢复本机记录，不恢复电脑端已经撤销的授权。
- 在 WebView 页面打开 DSH **设置 → 通用设置 → 切换电脑** 可回到已配对设备列表。在线收到电脑端撤销通知后，App 保留条目并显示“电脑端已移除”，停止自动重连，提供重新配对和删除本地记录。
- 列表保持固定顺序，新配对追加到末尾，升级保留旧版可见顺序；操作面板提供 **上移／置顶**，顺序与启动选择分开。App 内还可长按左上角抽屉开关返回列表，短按仍开关抽屉；手机浏览器没有此原生动作。

## 第三方插件适配

dsh-yuyuan-m内置提问卡片适配：长问题、选项和底部按钮在有限高度的卡片内共同滚动，收起时标题最多显示两行；手机浏览器的触屏 Enter 保留换行，iOS App 则仅在软键盘已打开且未连接实体键盘时使用该行为。答案草稿仍由 DSH 管理，不另存到浏览器 localStorage。提问卡片由插件随移动布局一起提供，不额外安装组件；如需关闭，卸载或禁用插件即可恢复原卡片样式。

dsh-yuyuan-m保留工作区、任务管理、终端和文件面板入口，第三方插件仍由 DSH 加载。移动层适配布局与连接，不修改 DeepSeek Harness 源码；具体插件在小屏上是否易用，仍取决于它自身的布局与交互。

第三方插件需要能在 DSH Web 页面中运行，并使用可达的 HTTP／WebSocket 接口。移动层不保证把所有插件的自定义布局自动改成手机布局，也不能替代插件依赖的桌面原生窗口。

皮肤若依赖原生布局容器，背景或装饰可能无法在专用移动布局中挂载。可在手机的“移动页面模块”中只对本设备不加载可选皮肤，无需卸载电脑插件；背景、配色与排查边界见[皮肤与移动布局](docs/SKIN_COMPATIBILITY.md)。

### WebSocket 放行

- 网关默认只允许 DSH 内置的第一方 WebSocket 路径，包括 `/sidebar/ws/terminal`。社区侧边栏插件使用的其他路径默认拦截，通常会在诊断页显示为待处理项目；截图中的 `/sidebar/ws/agent-opens` 和 `/sidebar/ws/agent-terminals` 就属于这类需要按实际插件确认的路径。
- 在 **连接诊断 → 第三方 WebSocket 路径** 中，只对确认过的精确路径点击 **允许**。系统不接受带查询字符串或模糊前缀的路径；不建议使用“全部允许”。已允许的路径可以随时移除，局域网和远程连接使用同一套规则。
- 放行只代表该路径可以通过已认证、同源的dsh-yuyuan-m网关，不会开放任意 TCP/UDP 端口，也不会绕过设备配对。若社区插件仍然连接失败，先看诊断页的实际拦截路径，再按一条路径放行。

若另一个远程访问插件在dsh-yuyuan-m页面上显示自己的“未配对”提示，那是两套不同的授权。可先在电脑端暂时关闭另一插件的远程访问，确认 Mobile 链路是否恢复；不要把dsh-yuyuan-m密钥输入它的配对页。仅用下面的模块排除选项不能保证移除该插件在页面启动前注入的请求改写脚本，参见 [#111](https://github.com/saya-ch/dsh-mobile/issues/111)。

网关允许部分 HTTP iframe 不代表客户端会加载它：内容未加密，iOS App 仍阻止 HTTPS 页面中的 HTTP 混合内容，浏览器也可能拦截。请优先配置 HTTPS；通过 HTTPS 管理入口打开远程面板时会显示相同风险提醒。

### 可选模块与高级配置

插件提供[移动页面模块设置](docs/CLIENT_MODULES.md)，可分别设置电脑默认和当前设备选择，不卸载电脑插件。保存后下次手动打开生效，不自动刷新会话；已保存选择失效时提供恢复入口。

<details>
<summary>通过 profile 配置 excludedClientModules</summary>

若某个不需要的客户端插件显著增加手机首次加载流量，高级用户可在当前 profile 的 `mobile-access` 插件配置中设置 `excludedClientModules`，填入启动清单中的**准确包名**，重启 DSH 后生效。它只改变经网关提供的专用移动页面；电脑端和 `?frontend=stock` 页面不变。例如，若当前启动清单同时包含以下两个包，下面的配置会移除文档预览及依赖它的“在应用中打开”功能：

```yaml
excludedClientModules:
  - '@deepseek-ai/dsh-client-ui-sidebar-documentpreview'
  - '@deepseek-ai/dsh-client-ui-open-in-app'
```

这是按安装环境选择的高级配置，没有默认排除列表。插件会拒绝不存在的包、启动必需模块，以及仍被保留模块通过 `inject` 或 `external` 引用的包；配置不匹配当前 DSH 或社区插件时，移动页面返回 `409 excluded_client_modules_invalid` 和冲突详情，电脑端也会提示，移除或调整配置即可恢复。模块内容与依赖会随 DSH 版本变化，不能把其他人的节省比例当作自己的预期。

设置优先级为本设备选择 → 电脑默认 → 插件配置。详细生效与恢复规则见[模块指南](docs/CLIENT_MODULES.md)。

</details>

## App 与手机浏览器

| 方式 | 适合场景 | 说明 |
| --- | --- | --- |
| iPhone / iPad App | 日常使用 | 首次配对时分别提供局域网与远程入口；局域网自动发现，公开远程证书由系统验证，自签 FRP 入口由 App 固定 CA |
| Apple Watch App | 抬腕查看 | 随主 App 安装，查看任务状态、待审批与最近会话；网络请求通过已配对的 iPhone 转发 |
| iPhone Duo | 折叠形态 | 外屏使用手机布局，完全展开后切换为三栏；折叠状态与 iPhone 一样不支持横屏 |
| 手机浏览器 | 临时或跨平台访问 | 打开“移动访问”卡片显示的 HTTPS 地址；局域网私有证书可能需要手动确认，公开远程证书不应出现警告 |

<p align="center">
  <img src="assets/screenshots/ios/iphone-sessions.png" width="31%" alt="iPhone 会话列表与工作区">
  <img src="assets/screenshots/ios/ipad-profile.png" width="62%" alt="iPad 我的页与设备、用量总览">
</p>
<p align="center"><sub>iPhone 0.0.2 会话列表与 iPad 0.0.2「我的」页（App Store 展示图，使用演示数据）</sub></p>

iOS App 是 Swift + WKWebView 原生客户端，不内置另一份网页；Apple Watch 使用独立 watchOS App，通过 WatchConnectivity 接收主 App 的状态快照；手机浏览器访问的是同一页面。开发者可在已认证移动地址后追加 `?frontend=stock` 诊断启动与布局行为；该入口跳过专用移动启动改写和模块选择，但仍可能加载客户端移动适配及已认证定制，并非不含插件的对照页。部分 API 操作可能被拒绝，不能代替正常移动入口。详见[皮肤与移动布局](docs/SKIN_COMPATIBILITY.md)。

专用移动页面会在 DSH 的第一个启动脚本之前，同步加载经网关鉴权的同源 `/mobile-access/compat.js`，为缺少 `Iterator` / Iterator helpers、`Promise.withResolvers` 和 `AbortSignal.any` 的 WebView 提供随插件打包的兼容实现。兼容层按能力检测保留或修正原生实现，不依赖 CDN，也不会放宽 CSP；桌面页面与 `?frontend=stock` 页面不会加载这个网关脚本。iOS App 还会在支持 document-start 注入的 WebView 中，为配对的精确 Origin 提前补齐 `Promise.withResolvers`。

**旧内核限制**：API 兼容实现不能修复内核无法解析的 JavaScript 语法。当前 DSH 前端包含 class static blocks，需要较新的 JavaScriptCore；iOS 17 以下的系统 WebView 可能无法解析。若设备无法升级系统，可使用已确认正常的手机浏览器访问电脑端提供的移动地址，无需清除原有 App 配对。

插件 **0.4.4** 保留兼容层与启动反馈，不转译 DSH、不修改 DSH 源码，也不自动重发消息。iOS 端使用系统 WKWebView，当前工程最低要求 iOS 17.0；更旧的 WebView 内核仍可能无法解析 DSH 前端的新语法。反馈问题时请提供 DSH／插件／App 与 WebView 版本、进入方式和脱敏后的首个控制台错误，不要发送令牌或完整配对地址。

## 工作原理

```mermaid
flowchart LR
  Phone["iOS App / 手机浏览器"] -->|"局域网 HTTPS"| Lan["局域网网关"]
  Phone -->|"远程 HTTPS"| Remote["独立远程网关"]
  Lan --> Gateway["dsh-yuyuan-m Gateway Core"]
  Remote --> Gateway
  Gateway -->|"回环代理"| DSH["原生 DSH Web 与 Host"]
  DSH -->|"同一工作区、会话和事件流"| Phone
```

插件包含三层：Host face 负责发现、配对、HTTPS、回环代理和扩展注册表；Client face 提供独立的移动布局与扩展 SDK；iOS App 提供受限的原生 Bridge，使用 WKWebView 的 `WKScriptMessageHandler` 接收消息，每条消息都校验精确顶层 Origin 和主 Frame，并限制消息大小。Android 客户端使用 `androidx.webkit` WebMessage，不使用 `addJavascriptInterface`。插件不改写 DeepSeek Harness 安装目录中的源码或网页文件；移动网关按请求提供启动兼容层与专用布局，安装和卸载通过插件机制完成。DSH Web 上游端口默认为 3080，可通过 `dsh web --port` 修改。

## 安全

- 局域网监听只用于可信家庭、办公网络或可信热点；不要自行做端口转发。
- 远程地址可从公网到达，但未配对请求无法进入 DSH；不使用时应关闭远程开关。
- cpolar 仅在用户确认后下载固定官方版本并校验大小和 SHA-256；不会安装系统服务、写入 PATH 或设置开机启动，插件清理会删除其托管文件。
- cloudflared 同样仅在用户确认后从官方 GitHub Release 下载固定版本并校验精确大小和 SHA-256，且启动时关闭自动更新，以保证运行的始终是已校验的那份二进制；快速隧道不需要账号、Token 或 DNS 记录；命名隧道令牌只存插件私有目录、只经环境变量传给 cloudflared，清理时删除插件托管的全部文件。
- 托管 Caddy 从dsh-yuyuan-m审核发布的固定组件下载，安装前需确认，下载后校验大小、SHA-256、核心与 DNS 模块版本。DNS 凭据和证书保存在私有目录，不安装系统服务、不修改 PATH 或系统证书信任；移除组件不会删除其他通道和设备配对。
- 自建 FRP 仅在用户确认后从官方 Release 下载固定版本 `frpc`，校验来源、精确大小、SHA-256、压缩包路径和可执行文件版本；共享 Token 不会出现在状态、诊断或接入清单响应中。复制服务器模板，或重新输入 Token 后显式复制含 Token 的接入配置时，它会进入系统剪贴板，请粘贴后及时清除。本机清理只删除插件管理的文件；托管部署的 VPS 需用面板卸载脚本或一键清理单独清除，接入既有 frps 则不会改动或清理你的 VPS。自动部署与一键清理前都需核对 SSH 主机指纹。
- 配对设备拥有控制电脑端 DeepSeek Harness 的能力，应视为完全可信设备；丢失手机后应在电脑端撤销设备。
- 移动网关以 DSH 本机操作者身份代理请求，支持普通插件路由的 `GET`、`HEAD`、`POST`、`PUT`、`PATCH`、`DELETE`；写请求仍校验配对 Session、精确 Origin 与 CSRF。第三方插件不能把上游回环 Host 当成请求来自电脑物理本机的证明。
- 移动网关开启时才监听局域网；关闭后 DeepSeek Harness 仍正常在电脑本机运行。

完整说明见 [SECURITY.zh-CN.md](SECURITY.zh-CN.md)。

## 故障排查

- **配对第二台电脑后，第一台被覆盖**：见 [#213](https://github.com/saya-ch/dsh-mobile/issues/213)；请升级至插件 0.2.0 或更新版本并正常重启 DSH，再分别扫描受影响电脑当前的二维码。已经被覆盖的 App 本地凭据不能自动找回；仍可连接的旧条目无需重配。若同一地址出现新旧两条记录，确认新条目正常后，只删除 App 中多余的本地条目，不要重置远程访问。升级前请阅读[设备状态备份与降级注意事项](SECURITY.md#installation-identity-and-device-state-upgrades)。
- **配对成功后仍反复提示重新配对或续期 `401`**：同一域名上的其他服务或旧 Cookie 可能干扰认证。更新至最新插件及 App，再从当前移动访问入口重试；浏览器重新扫描当前二维码可更新本插件的认证 Cookie，无需清除所有网站数据。若仍失败，查看失败请求与脱敏日志，其他认证或代理错误也可能返回 `401`。
- **内测声明无法确认或设置无法保存**：先在电脑端直接打开 DSH 的本机地址，查看终端日志或浏览器 Network 中失败的设置请求。连接诊断不检查设置写入；保留现有配置及 `settings.yaml.imported`，按具体错误排查。相同界面提示可能有不同原因，见 [DSH #860](https://github.com/deepseek-ai/deepseek-harness/discussions/860)。
- **设置请求返回 HTTP `403`**：先检查 DSH 的 Host/Origin 信任校验及代理响应。检查 iframe、代理和浏览器扩展是否改变请求来源，使用本机直接访问验证；保持信任检查启用。
- **错误包含 `profile reload requires the root Include entry`**：该错误发生在 DSH 重载 profile 时。[Issue #132](https://github.com/saya-ch/dsh-mobile/issues/132) 报告过加载两份 `dsh-app-boot` 导致此错误，但单凭提示不能确认原因。核对实际运行的 DSH 命令与当前 profile 的版本和安装路径，保留配置并按 [DSH 官方文档](https://deepseek-harness.github.io/deepseek-harness/)修复依赖；仍失败时将版本、模块路径及脱敏后的完整错误提交上游。
- **设置错误包含 `EACCES`、`EPERM` 或锁文件操作失败**：检查报错文件的权限及启动环境注入的文件操作工具。锁清理失败也可能发生在写入之后，先核对实际保存结果。
- **手机出现另一插件的“输入配对码”页面**：`dsh-remote-web-ui` 与dsh-yuyuan-m各有独立的远程通道和配对码，不能交叉使用。若电脑端连接诊断提示“第三方远程插件”，先关闭该插件的远程访问并刷新，再扫描dsh-yuyuan-m当前二维码。仅安装该插件而未启用它的远程接管，不会触发这条诊断。
- **Windows 初始化停在权限处理或失败**：日志中的 `sid-query` 表示查询当前账户 SID，`acl-apply` 表示应用私有文件权限，错误同时记录该阶段的完整等待耗时。不要关闭权限检查或把敏感文件改为所有人可读；提供脱敏后的阶段、耗时、错误码和 DSH 版本以继续定位。分阶段诊断不代表 [#128](https://github.com/saya-ch/dsh-mobile/issues/128) 的启动争抢问题已经解决。
- **远程诊断显示“电脑经代理可访问”**：诊断先直连，失败后才尝试 DSH 进程环境变量中的 HTTP 代理；`NO_PROXY` 可排除目标。此结果只说明电脑经代理完成 HTTPS 探测，不代表手机或实际隧道可用。请用手机流量实际连接；若直连和代理都失败，报告仍为不可达，不会把离线误报为就绪。
- **切换网络后局域网访问不可用**：如果日志提示 `saved LAN interface "XXX" is not connected`，表示保存的网卡当前未连接。DSH 会继续运行，移动访问暂时休眠，原网卡恢复后会自动重试；若已改用新网卡，请重新完成局域网配置或重跑 `setup`。暂时不用移动访问时，可以在 `cordis.patch.yml` 中禁用 `mobile-access`。

## 兼容性

插件保留 DSH 宿主依赖声明，但不会仅凭 DSH 版本号拦截安装或启动。升级 DSH 后若遇到移动端异常，请先更新插件并核对下方验证范围；版本号可安装不等于所有功能自动兼容。历史更新见 [CHANGELOG.zh-CN.md](CHANGELOG.zh-CN.md)。

### 系统支持矩阵

| 通道 | Windows x64 | Linux x64 | Linux arm64 | macOS |
| --- | --- | --- | --- | --- |
| 局域网 | 支持（自动配防火墙） | 支持（防火墙自理） | 支持 | 支持 |
| Tailscale Funnel | 支持（随包提供） | 支持（随包提供） | 支持（随包提供） | 不支持 |
| cpolar | 支持（按需下载） | 支持（按需下载） | 支持（按需下载） | 不支持 |
| cloudflared 快速/命名隧道 | 支持（按需下载） | 支持（按需下载） | 支持（按需下载） | 支持 x64/arm64（按需下载） |
| 自建 FRP | 支持（按需下载） | 支持（按需下载） | 支持（按需下载） | 支持（按需下载） |
| 自有反向代理 | 支持（纯配置） | 支持（纯配置） | 支持（纯配置） | 支持（纯配置） |
| 托管 Caddy | 支持（按需下载） | 支持（按需下载） | 不支持 | 不支持 |

macOS 上局域网、cloudflared、自建 FRP 与自有反向代理可用；Tailscale Funnel 与 cpolar 的组件未覆盖 macOS，卡片仍会显示，选中时给出明确的“不支持当前平台”提示而不是静默失败。诊断页的防火墙检查目前仅覆盖 Windows，其他系统显示“不适用”。

| dsh-yuyuan-m 插件 | 已验证的 DeepSeek Harness 版本与范围 |
| --- | --- |
| `0.4.4` | macOS + DSH `0.3.0-rc.2`：`src/` 全部 296 个 TS/TSX 文件补齐模块头注释，`access.ts` 限流桶清理改为窗口摊销并优化多网关设备合并与会话淘汰，新增 `tests/rate-limiter.test.ts`；`CONTRIBUTING.md` 补充代码与注释规范（参考 GB/T 8567-2006、GB/T 25000.51-2016、Google TypeScript Style Guide、OWASP）。 |
| `0.4.3` | macOS + DSH `0.3.0-rc.2`：`cordis.patch.yml` 改为纯增量共存，删除对官方 `@deepseek-ai/dsh-host-directory-picker-auto` 的禁用以及 `dsh-host-directory-picker-browse` / `dsh-client-ui-directory-picker-browse` 的插入与 `!!js` 平台判断，不再替换官方自适应目录选择器，Windows / macOS / Linux 均沿用官方 native 或 browse 决策；新增 `tests/cordis-patch-coexistence.test.ts` 回归接线契约。 |
| `0.4.2` | macOS + DSH `0.3.0-rc.2`：不改变 0.4.1 运行时代码，补全发布文档与构建产物——README / RELEASE / CHANGELOG 的版本徽标、下载文件名与版本历史统一到 `0.4.2`，重新打包并产出 macOS / Linux / Windows / Universal 四平台发布包与 `SHA256SUMS`；README 同步 iOS `0.0.2`（构建 `2026121701`）。 |
| `0.4.1` | macOS + DSH `0.3.0-rc.2`：`src/control-bridge.ts` 新增受认证的 Harness 全量能力路由（`harness/capabilities`、`harness/providers`、`harness/inspect`、`harness/rpc`、`harness/rpc/invoke`、`harness/tools`、`harness/tools/execute`），提供运行时/服务/事件/配置/热加载提供方目录、官方 RPC 枚举与通用调用、全部工具枚举与执行、Host/Client `cordisInspect` 通用查询与完整能力快照；移动端可直接通过现有 `harnessGet` / `harnessPost` 调用；新增 `tests/harness-universal.test.ts`。 |
| `0.3.4` | macOS + DSH `0.3.0-rc.2`：`src/metasteer-account.ts` 将 P2P WebSocket 统一经由移动网关转发，校验请求路径与同源 Origin、携带网关 CA 与 session cookie，握手前先占位 wsId 并缓存期间消息，完整回传 `ws.close`；新增 `tests/host-p2p-relay.test.ts`。 |
| `0.3.3` | macOS + DSH `0.3.0-rc.2`：LAN / 远程 FRP / 账号 P2P 网关统一设备并集存储并热重载，一处配对全通道可用；新增常驻回环 P2P 网关，账号绑定 Host 断开局域网仍可外网接入；账号连接加入指数退避重连、70 秒半开检测、信令串行与握手消息缓存，实例 ID 由 CA 指纹派生保持稳定；README 同步 iOS `0.0.2`（构建 `2026121602`）。类型检查通过，18 个测试文件 54 项通过，1 项 live 测试按环境跳过。 |
| `0.3.2` | macOS + DSH `0.3.0-rc.2`：内置服务端升级到 Metasteer Server `0.2.2`（`BUNDLED_SERVER_VERSION = 0.2.2`，macOS arm64 与 Linux amd64 二进制由 0.2.2 源码重新编译并重新加密进 `assets/server/`）；服务端入口自动创建并修正 `/data` 挂载目录属主、验证 UID 10001 可写后降权运行，Compose 环境变量可完整覆盖服务端配置并支持自定义监听地址与域名；README 同步 iOS `0.0.2`（构建 `2026121601`）与 0.3.2 下载文件名。类型检查通过，18 个测试文件 54 项通过，1 项 live 测试按环境跳过。 |
| `0.3.1` | macOS + DSH `0.3.0-rc.2`：内置唯一生产服务端地址 `https://metasteer.xiaoctl.ai.xyaax.com`，与 iOS 客户端完全一致；Host 插件随包附带 macOS arm64 与 Linux amd64 两个 AES-256-GCM 加密服务端二进制，`server list/verify/extract/run` 可校验、落盘与前台运行；`remote/status` 下发 `connect.preferLan` / `connect.autoReconnect`，iOS 远程优先与自动重连策略开始真实消费；新增真实 P2P relay 与 WebRTC DataChannel 验收脚本；修复访问面板首次打开自动展开、关闭按钮关不掉的问题。类型检查通过，18 个测试文件 54 项通过，1 项 live 测试按环境跳过。 |
| `0.3.0` | macOS + DSH `0.3.0-rc.2`：访问面板从零重做，改为 940×680 的「左侧连接导航 + 右侧单一工作区」工具控制台；暖纸、墨黑、深玉绿配色，细分隔线替代卡片堆叠与彩色胶囊；配对二维码 178px 透明高对比码，局域网设备改为双列账本，远程通道改为三列索引，诊断分组与配置页压平；保留局域网/远程 FRP/P2P/账号连接、随机二维码样式、真实设备历史与诊断。类型检查通过，15 个测试文件 45 项通过，1 项 live 测试跳过。 |
| `0.2.5` | macOS + DSH `0.3.0-rc.2`：配对二维码改为真正不同的普通方形、二次元圆点、漫画菱形三套码点与取景框，白底完全移除、码点直接透明浮在面板上；修复第三方索引注入监听异常导致诊断页 500 的问题，诊断在失败监听存在时仍可完整运行；局域网与自建 FRP 均用新二维码完成真实配对；类型检查、15 个测试文件 45 项通过，1 项 live 测试按环境跳过。 |
| `0.2.3` | macOS + DSH `0.3.0-rc.3`：移动访问面板改为单栏控制台，压缩配对卡与二维码，二维码按普通/二次元/漫画三色随机（形状差异在 0.2.5 完善）；设备历史改为独立子视图并自动刷新；远程状态在任意标签页每 5 秒刷新，局域网设备每 6 秒刷新；修复设备历史与实际配对记录不一致；类型检查、14 个测试文件 43 项通过、模拟器 LAN/远程真实配对验收。 |
| `0.2.2` | macOS + DSH `0.3.0-rc.2`：README 更新为 iOS 0.0.2 的 iPhone、iPad、Apple Watch 与 iPhone Duo 展示图，补充真实版本与最低系统说明；源码许可证改为 AGPL-3.0-only；构建与安装通过。 |
| `0.2.1` | macOS + DSH `0.3.0-rc.2`：侧栏入口与面板标题显示「驭元」，底层包名、插件注册名与 CLI 仍为 `dsh-yuyuan-m`；构建与安装通过。FRP 公网入口在 2026-12-14 升级后无响应，独立诊断代理同样连接失败，判断为 VPS／网络侧异常，未记为通过。 |
| `0.2.0` | macOS + DSH `0.3.0-rc.2`：插件包正式更名为 `dsh-yuyuan-m`，GitHub 仓库同步改名；保留 `~/.dsh/yuyuan-host` 状态目录以延续已配对设备与证书；DSH 0.3 tree-boundary 子代理契约、桌面管理鉴权、自建 FRP 自愈、局域网优先双通道提示与中号组件超边框修复均完成真实回归。 |
| `0.1.0` | macOS + DSH `0.2.1-rc.5`：包名由 `dsh-mobile-apple` 改为 `yuyuan-host`、状态目录迁移（真实 6 台已配对设备与 TLS 证书原样搬移）、远程通道全量入口、设备列表（名称 / 机型 / 首次连接）、撤销与发布包安装已实测；19 项单元测试通过。iOS 端上报 `model` / `platform` 并通过模拟器编译验收；Android 端 `DeviceIdentity` + `model`/`platform` 上报通过 `:app:compileDebugKotlin`（JDK 17 + Gradle 9.5.1 + AGP 8.13.2）；HarmonyOS 端已接入 `deviceInfo.marketName` 上报，本机无 DevEco 环境未做 HAP 编译。Windows / Linux 安装脚本随包发布，实机按 `install.cmd` / `install.sh` 提示操作 |
| `0.8.1` | 控制桥（审批、回溯、文件读取）与 DSH `0.2.1-rc.5` 联调通过；移动端「连接自检」按 `version.features` 判断能力 |

<details>
<summary>上游 DSH Mobile 历史验证记录（仅供参考）</summary>

| 上游插件版本 | 验证支持的 DeepSeek Harness 版本 |
| ----------------------------------------- | -------------------------------------------------------------- |
| `0.5.5` | `0.1.7-alpha.2`、`0.1.7-rc.1`、`0.1.7-rc.2`、`0.2.0-rc.1`、`0.2.0-rc.2`（npm 打包安装、隔离配对、移动页面启动及 WebSocket 工作区读取） |
| `0.6.0` | `0.1.7-alpha.2`、`0.1.7-rc.1`、`0.1.7-rc.2`、`0.2.0-rc.1`、`0.2.0-rc.2`（打包安装、配对、移动页面启动与 WebSocket 工作区读取）；另验证移动输入栏、模块设置及官方 Desktop 正常重启后的组件加载 |
| `0.6.2` | `0.2.0-rc.2` 的打包旧 WebView 启动、触屏滚动与缺失 API／视口负对照通过；发布 CI 通过。未将 #187 报告者的实际旧设备写成已验收 |
| `0.6.3` | `0.2.0-rc.2`、`0.2.1-alpha.2`（打包安装、隔离配对、移动页面与 WebSocket 工作区读取）；另验证输入栏、设置与扩展 Worker 的超时、流式传输和显式恢复 |
| `0.6.4` | `0.2.0-rc.2`（打包安装、隔离配对、移动页面与 WebSocket 工作区读取）；另验证 72 组真实公共插槽输入栏布局、Windows Desktop 目录选择器组合及跨平台回归。社区 Desktop 2.0.17 的原报告远程超时仍未宣称验收 |
| `0.6.5` | `0.2.0-rc.2`、`0.2.1-alpha.2` 的打包模块管理与移动设置回归；另验证 Windows cpolar 解包及正式 `maid-atelier` 0.1.7 下有内容轨迹的布局修复。不代表全部第三方皮肤或报告者设备已验收 |
| `0.6.6` | `0.2.0-rc.2`、`0.2.1-alpha.2` 的打包附件接收与图片预览回归，覆盖多图、取消、迟到结果和旧请求；Android 系统选择器改进独立发布，不包含在 npm 更新中 |
| `0.6.8` | `0.2.1-alpha.3` 的打包移动页面、旧 WebView API 模拟、WebSocket 工作区读取、移动设置、模块管理、侧栏及输入栏回归；身份修复另有真实 HTTP/TLS 与旧凭据升级测试。本机官方 Desktop `0.2.0-rc.2` 已加载该版本插件，原配对保留；不代表手机 5G 或全部第三方插件组合已验收 |
| `0.5.4` | `0.1.7-alpha.2`、`0.1.7-rc.1`、`0.1.7-rc.2`、`0.2.0-rc.1`、`0.2.0-rc.2`（npm 打包安装、隔离配对、移动页面启动及 WebSocket 工作区读取） |
| `0.5.3` | `0.1.7-alpha.2`、`0.1.7-rc.1`、`0.1.7-rc.2`、`0.2.0-rc.1`、`0.2.0-rc.2`（源码契约、npm 打包安装、隔离配对、移动页面启动及 WebSocket 工作区读取） |
| `0.5.2` | `0.1.7-alpha.2`、`0.1.7-rc.1`、`0.1.7-rc.2`、`0.2.0-rc.1`（延续既有验证）；`0.2.0-rc.2`（源码契约、隔离配对、移动页面启动和 WebSocket 工作区读取） |
| `0.5.1` | `0.1.7-alpha.2`、`0.1.7-rc.1`、`0.1.7-rc.2`、`0.2.0-rc.1`；官方 Desktop `0.1.7-rc.2`（桌面管理入口） |
| `0.5.0` | `0.1.7-alpha.2`、`0.1.7-rc.1`、`0.1.7-rc.2`；官方 Desktop `0.1.7-rc.2`（桌面管理入口） |
| `0.4.7` | `0.1.7-alpha.2`、`0.1.7-rc.1`、`0.1.7-rc.2`（源码契约、隔离配对及 WebSocket 工作区读取） |
| `0.4.6` | `0.1.7-alpha.2`、`0.1.7-rc.1`（源码契约、隔离配对及 WebSocket 工作区读取） |
| `0.4.5` | `0.1.7-alpha.2`（源码契约检查、本机局域网及远程网关联调） |
| `0.4.4` | `0.1.6-alpha.2`（本机源码与 renderer-v2 契约检查） |
| `0.4.3` | `0.1.6-alpha.2`（本机源码与 renderer-v2 契约检查） |
| `0.4.2` | `0.1.6-alpha.1`（本机源码与 renderer-v2 契约检查） |
| `0.4.1` | `0.1.6-alpha.1`（本机源码与 renderer-v2 契约检查） |
| `0.3.15`、`0.3.16`、`0.4.0` | `0.1.5-rc.2`（契约检查）；`0.1.5-rc.1`（@idoall 局域网实测） |
| `0.3.14`                                | `0.1.3-alpha.2`                                              |
| `0.3.9`-`0.3.12`                        | `0.1.3-alpha.1`                                              |
| `0.3.6`-`0.3.8`                         | `0.1.2-rc.1`                                                 |
| `0.3.4`、`0.3.5`                        | `0.1.2-alpha.2`                                              |
| `0.3.0`-`0.3.3`                         | `0.1.2-alpha.1`                                              |
| `0.1.4`、`0.2.x`                        | `0.1.1-rc.2`                                                 |

</details>

现有配对无需重建：插件升级不会改变设备记录、首次连接时间或令牌摘要。插件和 iOS App 的版本号不要求相同，连接按协议及最低版本要求检查；具体原生功能另有要求时会说明所需 App 版本。

iOS App 的版本与原生更新由 Metasteer iOS 工程独立维护，当前不在本仓库。升级插件后，旧记录若没有型号字段会显示「未上报型号」；重新配对一次即可补齐真实设备名与机型，无需清除其他设备。

## 卸载

以下是 Web profile 的两种卸载方式，按需选择其一；官方 DSH Desktop 请在应用的 **插件** 页面卸载。仅卸载插件不会删除 `$DSH_HOME/yuyuan-host/` 中的证书、配对记录或自定义文件。

仅卸载插件、保留本机数据：

```powershell
dsh plugin --profile web remove dsh-yuyuan-m
```

若要连同本机数据一起清理，请先备份需要保留的扩展与自定义文件，**先运行 `purge --yes`，再卸载插件**；不要先执行上面的单独卸载命令。`purge` 会删除整个 `$DSH_HOME/yuyuan-host/` 目录及插件创建的 Windows 防火墙规则，但不会清理 VPS 上的文件。

```powershell
dsh plugin --profile web exec dsh-yuyuan-m purge --yes
dsh plugin --profile web remove dsh-yuyuan-m
```

源码模式把上述 `dsh` 换成 `pnpm dsh`。

## 贡献者

感谢提交 PR、复现问题和提出建议的社区成员。[贡献者名单](CONTRIBUTORS.md)按已合并 PR、后来吸收的 PR 工作和 issue 反馈分别致谢；GitHub 右侧的 Contributors 区域由进入默认分支的提交自动生成，不能手动加入仅反馈问题的成员。

## 开发

```powershell
npm ci
npm run typecheck
```

构建与发布：

```powershell
npm run build              # tsdown + 客户端 bundle 校验
npm test                   # Vitest 单元与端到端测试
npm run check:version      # 发布版本一致性
sh installer/build-release.sh   # 生成三平台包与通用包
```

产物在 `dist/release/`，包含三平台包、通用包、`manifest.json` 与 `SHA256SUMS`。详细步骤见 [RELEASE.zh-CN.md](RELEASE.zh-CN.md)，安装说明见 [installer/README-INSTALL.md](installer/README-INSTALL.md)。不要用真实用户配置或正式 App 数据替代测试资料。

GNU Affero General Public License v3.0 only（`AGPL-3.0-only`），详见 [LICENSE](LICENSE)。

## Metasteer 移动端控制桥（0.8.1）

内置扩展 `metasteer-control` 提供：

- `GET approvals` / `POST approvals/decide`：工具审批在线决定（WS `approval/request` 桥接，10 分钟超时）；
- `POST rewind/snapshot`、`GET rewind/timeline`、`GET rewind/diff`、`POST rewind/restore`：基于 bare git 仓库的工作区快照与按文件回溯；
- `GET file/read`：工作区文件读取（realpath 校验、16MB 上限、MIME 映射）；
- `GET version`：返回 0.8.1 与 features，供移动端「连接自检」判断 Host 是否已加载本插件。

## Vendored 模块

`vendor/` 内置 `dsh-agent-teams 0.1.28` 与 `dsh-context 0.78.2` 源码；运行 `./scripts/install-vendor.sh` 安装到当前 profile（仅缺失时安装）。移动端智能体页读取已安装模块的 `/plugins/dsh-agent-teams/state`，上下文数据来自会话投影。

> 注意：修改插件后需完全退出并重启 DeepSeek Harness，扩展路由才会注册。
