# 发布与安装

[English](RELEASE.md) · 简体中文

`dsh-yuyuan-m`（Metasteer Host）以 npm 包 + 三平台安装包的形式发布，当前版本 **0.0.1**。GitHub 与 GitX 同步维护同一份 `v0.0.1` 发布内容与校验文件。

## 下载

- GitX Host 插件仓库发布页（国内推荐，中文优先）：<https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin/-/releases/v0.0.1>
- GitX Host 插件库：<https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin>
- GitHub Release（全球，英文优先）：<https://github.com/su-jiner/dsh-yuyuan-m/releases/tag/v0.0.1>
- GitHub 源码仓库：<https://github.com/su-jiner/dsh-yuyuan-m>

仓库以 **AGPL-3.0-only** 开源。

<p align="center">
  <img src="assets/brand/yuyuan-plugin-icon.png" alt="驭元 Q 版二创图标" width="84" height="84">
</p>

| 文件 | 用途 |
| --- | --- |
| `dsh-yuyuan-m-0.0.1-macos.tar.gz` | macOS 安装包（含一键脚本、`logo.png` 与 `.tgz`） |
| `dsh-yuyuan-m-0.0.1-linux.tar.gz` | Linux 安装包 |
| `dsh-yuyuan-m-0.0.1-windows.zip` | Windows 安装包（双击 `install.cmd`） |
| `dsh-yuyuan-m-0.0.1-universal.zip` | 通用安装包，三平台脚本齐全 |
| `dsh-yuyuan-m-0.0.1.tgz` | npm 插件包本体，可直接用于 `dsh plugin add file:...` |
| `SHA256SUMS-0.0.1.txt` | 所有发布包的 SHA-256 校验值 |

每个包内含 `manifest.json`、`SHA256SUMS`、`README-INSTALL.md`、驭元 Q 版二创图标 `logo.png` 和插件包本体。GitHub 与 GitX 两处 Release 页面都为每个资产同时列出双下载地址。

## 一键安装

```sh
# macOS / Linux（国内网络可把地址替换为 GitX 发布链接）
curl -fL -O https://github.com/su-jiner/dsh-yuyuan-m/releases/download/v0.0.1/dsh-yuyuan-m-0.0.1-macos.tar.gz
tar -xzf dsh-yuyuan-m-0.0.1-macos.tar.gz
cd dsh-yuyuan-m-0.0.1-macos && ./install.sh
```

```powershell
# Windows：解压 dsh-yuyuan-m-0.0.1-windows.zip 后双击 install.cmd
```

安装脚本会自动定位 DeepSeek Harness 的 `dsh`，选择 `desktop`（无则 `web`）profile 并安装；`--with-setup` 可同时完成移动访问初始化。安装后需完全退出并重新打开 DeepSeek Harness。

## 命令行安装

```powershell
dsh plugin --profile web add file:./dsh-yuyuan-m-0.0.1.tgz
dsh plugin --profile web exec dsh-yuyuan-m setup
dsh --profile web
```

设置、证书、已配对设备与定制文件保存在 `$DSH_HOME/yuyuan-host/`。

## 0.0.1 特性

- 统一配对模型：局域网、FRP 远程与账号 P2P 共用同一份设备身份和访问控制；局域网优先，远程不可用时自动回退，来回切换不覆盖凭据。
- 外网连接确认：客户端在局域网下检测到插件 FRP 就绪时会弹出确认，确认后同时保留远程与局域网入口；直接远程配对时同样保留局域网入口。
- 账号服务端点改为二进制包 + 数字密钥分片内置，界面不展示服务端地址；登录账号后客户端自动使用内置服务地址。
- 账号登录后的远程连接使用 P2P 数据面承载完整 HTTP / WebSocket 会话流量，减少中继流量。
- `/yym <需求>` 定制入口与 `$DSH_HOME/yuyuan-host/` 统一状态目录。
- `cordis.patch.yml` 仅追加插件自身条目，官方目录选择器在 macOS、Windows、Linux 上继续启用。
- macOS、Linux、Windows、通用安装包与 `SHA256SUMS-0.0.1.txt` 同步发布到 GitHub 与 GitX。
- 外部上下文智能接口（`POST /api/metasteer-context/intelligence`）：覆盖 token 预算、提示词缓存稳定性、分层记忆与结构化工作台账、重复与过期工具上下文检测、保护代码/命令/错误栈/精确数值的混合压缩建议和上下文健康信号；不注册 DSH 界面、提示词钩子或工具。
- 插件自有的持久化记忆库接口（`POST /api/metasteer-context/memory`）：按会话哈希隔离存储于 `$DSH_HOME/yuyuan-host/memory/`，提供四网络 retain / recall / reflect、双时间事实失效、Zettelkasten 链接与笔记演化、dense + BM25 + graph + temporal 四路检索与 RRF 重排、Weibull 衰减治理、自动去重 / 观察合成 / 归档、peek / drill 两步读取与密钥脱敏。
- MetasteerTeams 在 `metasteer_teams_status` 新增只读编排驾驶舱（健康评分、可执行任务、关键路径、负载平衡、并行波次、推荐指派与共享黑板），并通过 `ctx.get('agentTeams')` 与官方 Agent Teams 共享任务板协同，支持认领已有镜像、重平衡任务和展示桥同步诊断。
