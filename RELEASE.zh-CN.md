# 发布与安装

[English](RELEASE.md) · 简体中文

`dsh-yuyuan-m`（Metasteer Host）以 npm 包 + 三平台发布包的形式发布，当前版本 **0.0.1**。当前仅发布 `v0.0.1`，历史 Release 已清理，旧 Git tag 保留用于追溯。

## 下载

- GitX Release（国内推荐）：<https://gitx.cn.xyaax.com/Sujiner/metasteer-downloads/-/releases/v0.0.1>
- GitHub Release（全球）：<https://github.com/su-jiner/dsh-yuyuan-m/releases/tag/v0.0.1>
- GitX 源码仓库：<https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin>
- GitHub 源码仓库：<https://github.com/su-jiner/dsh-yuyuan-m>

仓库以 **AGPL-3.0-only** 公开。

| 文件 | 用途 |
| --- | --- |
| `dsh-yuyuan-m-0.0.1-macos.tar.gz` | macOS 安装包（含一键脚本与 `.tgz`） |
| `dsh-yuyuan-m-0.0.1-linux.tar.gz` | Linux 安装包 |
| `dsh-yuyuan-m-0.0.1-windows.zip` | Windows 安装包（双击 `install.cmd`） |
| `dsh-yuyuan-m-0.0.1-universal.zip` | 通用安装包，三平台脚本齐全 |
| `SHA256SUMS-0.0.1.txt` | 所有发布包的 SHA-256 校验值 |

每个包内含 `manifest.json`、`SHA256SUMS`、`README-INSTALL.md` 和插件包本体。

## 一键安装

```sh
# macOS / Linux（国内网络可把地址替换为 GitX 镜像链接）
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

## 0.0.1 变更

- 版本序列按新的起点 `0.0.1` 重新发布。
- 对话命令改为 `/yym <需求>`，定制目录统一为 `$DSH_HOME/yuyuan-host/`。
- 提供 macOS、Linux、Windows 与通用安装包及 `SHA256SUMS-0.0.1.txt`。
- 与官方组件共存：`cordis.patch.yml` 只追加 `dsh-yuyuan-m`，官方目录选择器在 macOS、Windows、Linux 上保持启用。
- GitHub 与 GitX 双仓库文档同步，同时提供全球下载与国内镜像链接。
