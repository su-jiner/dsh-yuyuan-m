# 发布与安装

Host 插件以 npm 包 + 三平台发布包的形式发布，当前版本 **0.2.1**。

## 下载

- GitHub Release：<https://github.com/su-jiner/dsh-yuyuan-m/releases>
- GitHub 源码仓库：<https://github.com/su-jiner/dsh-yuyuan-m>

仓库当前为私有仓库，下载 Release 附件需要登录有权限的 GitHub 账号。

| 文件 | 用途 |
|---|---|
| `dsh-yuyuan-m-0.2.1-macos.tar.gz` | macOS 安装包（含一键脚本与 `.tgz`） |
| `dsh-yuyuan-m-0.2.1-linux.tar.gz` | Linux 安装包 |
| `dsh-yuyuan-m-0.2.1-windows.zip` | Windows 安装包（双击 `install.cmd`） |
| `dsh-yuyuan-m-0.2.1-universal.zip` | 通用安装包，三平台脚本齐全 |

每个包内含 `manifest.json`、`SHA256SUMS`、`README-INSTALL.md` 和插件包本体。

## 一键安装

```sh
# macOS / Linux
tar -xzf dsh-yuyuan-m-0.2.1-macos.tar.gz
cd dsh-yuyuan-m-0.2.1-macos && ./install.sh

# Windows：解压后双击 install.cmd
```

安装脚本自动定位 DeepSeek Harness 的 `dsh`、选择 `desktop`（无则 `web`）profile 并安装；`--with-setup` 可同时完成移动访问初始化。安装后需完全重启 DeepSeek Harness。

## 0.2.1 变更

- **显示名**：DSH 侧栏入口、面板标题、折叠提示与无障碍标签统一显示「驭元」，不再直接显示包名 `dsh-yuyuan-m`。
- **命名边界**：npm 包名、插件注册名、CLI 命令、数据目录与配对协议保持不变，升级不需要重新配对。

## 0.2.0 变更

- **插件更名**：包名、CLI、插件注册名、面板标题统一为 `dsh-yuyuan-m`；GitHub 仓库由 `dsh-mobile-apple` 更名为 `dsh-yuyuan-m`。
- **兼容旧数据**：状态目录继续使用 `~/.dsh/yuyuan-host`，已配对设备、TLS 证书和远程设置无需重新生成；安装器会先卸载 `dsh-mobile-apple` / `yuyuan-host` 旧包，避免重复注册网关。
- **DSH 0.3**：适配 `0.3.0-rc.2` 的 tree-boundary 子代理契约，`metasteer-teams` 与 `metasteer-context` 正常加载。
- **桌面管理**：修复 DSH 0.3 下本地管理请求被误判 `forbidden`，二维码刷新、复制配对链接恢复。
- **FRP 自愈**：frpc 异常退出或 DSH 重启后自动重连；实测两次重启均在 5 秒内恢复公网入口。
- **连接体验**：局域网直连时检测真实远程通道，按需弹出「同时保持外网可用」；直接远程连接不反向要求局域网优先。
- **组件布局**：修复中号组件胶囊左侧越界，主机名、统计胶囊与大号顶部胶囊均限制在卡片内。

## 0.1.0 变更（历史）

- **包名**：`dsh-mobile-apple` → `yuyuan-host`，CLI 同步为 `dsh plugin --profile <p> exec yuyuan-host setup`。
- **状态目录**：`~/.dsh/mobile-access-apple` → `~/.dsh/yuyuan-host`。首次启动整体复制 `devices.json`、`setup.json`、`tls/`、`control.json`、`extensions/`，并把 `setup.json` 里的证书绝对路径改写为新目录；旧目录保留用于降级。`purge --yes` 会同时清理新旧两个目录。
- **安装器**：检测到旧包会先执行 `dsh plugin remove dsh-mobile-apple`，防止两个包同时注册网关。
- **多端**：iOS / iPadOS、Android、HarmonyOS 配对与续期都会上报 `label` / `model` / `platform`。
- **远程通道**：Tailscale Funnel、cpolar、cloudflared、自建 FRP、自有反代/Caddy 五类入口全部恢复显示；组件缺失时按平台给出明确错误。

## 从源码构建

```sh
npm ci
npm run build
npm pack                 # 生成 dsh-yuyuan-m-<ver>.tgz
sh installer/build-release.sh
```

产物在 `dist/release/`。

## 发布流程

1. `npm run check:version` 确认 `package.json` 与 `package-lock.json` 版本一致。
2. `npm test`，当前基线 14 个测试文件、42 项通过、1 项 live 集成测试按环境跳过。
3. `npm pack` 后执行 `sh installer/build-release.sh`。
4. 提交并推送 `main`，创建并推送 `v<ver>` tag。
5. `gh release create v<ver>` 上传四个平台包与 `SHA256SUMS`。
6. 逐个比对 Release 附件哈希，确认下载内容与本地构建一致。

发布前会校验版本一致性；`package.json` 的 `engines.node` 决定运行要求，DSH 兼容性以实测版本为准（当前 `0.3.0-rc.2`）。

## 校验下载

```sh
curl -L -o pkg.tar.gz \
  https://github.com/su-jiner/dsh-yuyuan-m/releases/download/v0.2.0/dsh-yuyuan-m-0.2.0-macos.tar.gz
shasum -a 256 pkg.tar.gz
```

包内 `SHA256SUMS` 记录同一版本所有文件的哈希，可直接 `shasum -a 256 -c SHA256SUMS`。