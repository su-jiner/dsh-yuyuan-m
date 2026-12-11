<p align="center">
  <strong>驭元主机 · Yuyuan Host</strong><br>
  <sub>DeepSeek Harness 本机设备控制插件</sub>
</p>

<p align="center">
  <img alt="version" src="https://img.shields.io/badge/version-0.0.4-2563EB">
  <img alt="license" src="https://img.shields.io/badge/license-Apache--2.0-0F172A">
  <img alt="platform" src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-111827">
  <img alt="dsh" src="https://img.shields.io/badge/DeepSeek%20Harness-plugin-22C55E">
</p>

`dsh-mobile-apple` 是 DeepSeek Harness 的**本机设备控制插件**：把电脑上的 DSH 会话、工作区、消息与工具安全地开放给手机，支持账号扫码、设备直连与 P2P 通道，也支持局域网和多种远程入口。插件不修改 DSH 源码，只通过 bundle 注入 Host 网关与移动端界面。

本仓库是 Metasteer 项目的 Host 插件库，源码托管在自建 GitX：

- 源码仓库（私有）：<https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin>
- 公开下载（免登录）：<https://gitx.cn.xyaax.com/Sujiner/metasteer-downloads/-/releases/v0.0.4>

## 当前状态

| 项目 | 当前值 |
|---|---|
| 插件包名 | `dsh-mobile-apple` |
| 版本 | `0.0.4` |
| 发布标签 | `v0.0.4` |
| 安装包 | macOS / Linux / Windows 三平台 + 通用包 |
| 实测 DSH | `0.2.1-rc.5`（macOS） |
| 配套服务端 | Metasteer Server `0.2.0`（单地址） |
| Node 要求 | `^22.19.0` 或 `>=24` |
| 许可 | Apache-2.0 |

最近核验：2026-12-11。服务端 `0.2.0` 镜像 digest `sha256:97745f9c42c1b7507266ea664fba54ccc8b0f3fd19fcdd4f1df80d8b6a9fed79`，四个插件包 Release 直链均匿名返回 `200`。

服务端 `0.2.0` 起，API、控制台、P2P 信令和回退中继共用同一个 HTTPS 域名；插件只保存一个服务端地址，不再需要单独的 `wss` 地址或端口。打包时用 `MST_BUNDLED_SERVER_URLS=https://<你的域名>` 写入入口，运行时也可用 `MST_SERVER_URL` 覆盖。域名可以更换，换完后重新打包或设置运行时变量即可。

## 能做什么

- **手机继续电脑上的工作**：同一份会话、工作区、消息与工具，实时同步，不是另起一套前端。
- **账号扫码与设备直连**：登录账号后扫码绑定电脑，手机按设备直接连回本机；同时支持 P2P 通道，换网络后仍可恢复。
- **局域网与远程入口**：局域网 HTTPS、Tailscale Funnel、cpolar、cloudflared、自建 FRP、自有反向代理，以及插件托管的 Caddy 证书。
- **移动端界面**：会话抽屉、工具详情、设置、提问卡片和输入栏按触屏重排；插件提供 Web 客户端，原生客户端见下文。
- **配对与多设备**：扫码、链接或密钥配对；多台电脑在同一列表管理，支持切换、重新配对与撤销。
- **任务提醒**：任务完成、等待输入等事件可推送到手机通知。
- **一键诊断**：检查网关、证书、网卡、防火墙和远程通道，输出脱敏报告；第三方插件 WebSocket 按路径放行。
- **安全边界**：局域网私有 CA、远程 HTTPS、设备令牌只发往精确 Origin，凭据不明文落盘；手机丢失可从电脑端立即撤销。

> 配对设备可以操作电脑上的 DSH，应视为完全受信任的设备。局域网只在可信网络开启。

## 安装

### 方式一：发布包一键安装（推荐）

从 [公开下载页](https://gitx.cn.xyaax.com/Sujiner/metasteer-downloads/-/releases/v0.0.4) 下载，**无需登录**。四个文件均已匿名下载并通过包内 `SHA256SUMS` 校验；若 Release 页面边缘节点偶发 5xx，使用下表的 GitLab 上传直链：

| 平台 | 包（Release 正式下载） | 操作 |
|---|---|---|
| macOS | [`dsh-mobile-apple-0.0.4-macos.tar.gz`](https://gitx.cn.xyaax.com/Sujiner/metasteer-downloads/-/releases/v0.0.4/downloads/dsh-mobile-apple-0.0.4-macos.tar.gz) | 解压后 `./install.sh` |
| Linux | [`dsh-mobile-apple-0.0.4-linux.tar.gz`](https://gitx.cn.xyaax.com/Sujiner/metasteer-downloads/-/releases/v0.0.4/downloads/dsh-mobile-apple-0.0.4-linux.tar.gz) | 解压后 `./install.sh` |
| Windows | [`dsh-mobile-apple-0.0.4-windows.zip`](https://gitx.cn.xyaax.com/Sujiner/metasteer-downloads/-/releases/v0.0.4/downloads/dsh-mobile-apple-0.0.4-windows.zip) | 解压后双击 `install.cmd` |
| 任意 | [`dsh-mobile-apple-0.0.4-universal.zip`](https://gitx.cn.xyaax.com/Sujiner/metasteer-downloads/-/releases/v0.0.4/downloads/dsh-mobile-apple-0.0.4-universal.zip) | 内含三平台脚本与插件包 |

四个链接均为 Release 资产，已验证匿名 `200`；若 Release 页面边缘节点偶发 5xx，使用 [Release 页面](https://gitx.cn.xyaax.com/Sujiner/metasteer-downloads/-/releases/v0.0.4) 内的同名附件。

安装器会自动定位 DeepSeek Harness 的 `dsh`，选择 `desktop`（不存在则 `web`）profile 并安装。安装完成后**完全退出并重新打开 DeepSeek Harness**。

可选参数：

```sh
./install.sh --profile web        # 指定 profile
./install.sh --with-setup         # 安装后立即初始化移动访问
DSH_BIN=/path/to/dsh ./install.sh # 应用不在常见路径时
```

### 方式二：DSH Desktop 插件页

在 DeepSeek Harness Desktop 的**插件**页面选择本地 `.tgz` 安装并启用，然后打开「移动访问」配置局域网或远程通道。Desktop 的 profile 由应用管理，不使用下面的 `--profile` 命令。

### 方式三：命令行

```sh
dsh plugin --profile web add file:./dsh-mobile-apple-0.0.4.tgz
dsh plugin --profile web exec dsh-mobile-apple setup
```

`setup` 可指定监听地址与端口：

```sh
dsh plugin --profile web exec dsh-mobile-apple setup --address 192.168.1.20 --port 3453
```

## 原生客户端

原生客户端不在本仓库，按平台独立维护、独立发布：

| 平台 | 仓库 |
|---|---|
| iOS | <https://gitx.cn.xyaax.com/metasteer/metasteer-ios> |
| Android | <https://gitx.cn.xyaax.com/metasteer/metasteer-android> |
| HarmonyOS | <https://gitx.cn.xyaax.com/metasteer/metasteer-harmony> |

手机浏览器无需安装客户端，直接打开插件生成的配对链接即可使用同一套移动界面。

## 仓库结构

```
src/                 Host 网关、配对、通道、移动界面与账号桥接
lib/                 构建产物（npm 包实际发布内容）
installer/           三平台安装脚本与发布包构建脚本
tests/               Vitest 单元与端到端测试
apps/mobile/         旧版 Android 发布元数据（客户端已迁出，见上表）
vendor/              可选随附的社区模块源码
RELEASE.md           发布流程与产物说明
```

## 开发与验证

```sh
npm ci
npm run build          # tsdown + 客户端 bundle 校验
npm test               # Vitest：8 项测试
npm run check:version  # 发布版本一致性
```

发布包构建：

```sh
npm pack
sh installer/build-release.sh
```

产物在 `dist/release/`，包含三平台包、通用包、`manifest.json` 与 `SHA256SUMS`。详细步骤见 [RELEASE.md](RELEASE.md)，安装说明见 [installer/README-INSTALL.md](installer/README-INSTALL.md)。

## 兼容与限制

- 已在 macOS + DSH `0.2.1-rc.5` 上完成构建、安装、配对与发布包验证。
- Windows 安装脚本随包发布，但本仓库的自动化验收在 macOS 上执行，Windows 实机需按 `install.cmd` 提示操作。
- 远程入口依赖对应服务（Tailscale、cpolar、Cloudflare、FRP 或自有反代）可用；网络不通时优先看「诊断」页。
- 原生客户端版本与插件版本独立，升级插件不要求同步升级客户端。

## 许可

Apache-2.0，见 [LICENSE](LICENSE)。
