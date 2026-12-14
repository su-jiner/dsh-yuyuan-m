# 驭元主机（Yuyuan Host）插件安装说明

本包把 `yuyuan-host`（驭元主机）安装进 DeepSeek Harness 的插件 profile，适用于 Windows、macOS、Linux。

公开下载（免登录）：<https://gitx.cn.xyaax.com/Sujiner/metasteer-downloads/-/releases>

## 一键安装

| 平台 | 操作 |
|---|---|
| macOS / Linux | `chmod +x install.sh && ./install.sh` |
| Windows | 双击 `install.cmd`（或在 PowerShell 运行 `.\install.ps1`） |

安装脚本会自动完成三件事：找到本机 DeepSeek Harness 的 `dsh`、把同目录的 `.tgz` 装进 profile（默认 `desktop`，没有则 `web`）、提示重启应用。

可选参数：

- `--profile <名称>` / `-Profile <名称>`：指定 profile，例如 `web`。
- `--with-setup` / `-WithSetup`：安装后立即执行移动访问初始化（会配置监听地址与防火墙规则）。
- `DSH_BIN=/path/to/dsh` / `-DshBin <路径>`：应用不在常见安装位置时手动指定。
- `--package <路径>` / `-Package <路径>`：指定其他 `.tgz`。

安装完成后**完全退出并重新打开 DeepSeek Harness**，在插件页看到「驭元主机」即生效。

## 从 0.0.4 及更早版本升级

0.1.0 起插件包名由 `dsh-mobile-apple` 改为 `yuyuan-host`，状态目录由 `~/.dsh/mobile-access-apple` 迁到 `~/.dsh/yuyuan-host`。安装器会：

1. 检测并卸载旧包 `dsh-mobile-apple`，避免两个包同时注册网关、抢占 3443 端口；
2. 安装 `yuyuan-host`；
3. 首次启动时把旧目录的 `devices.json`、`setup.json`、`tls/`、`control.json` 等整体复制到新目录，并把 `setup.json` 里的证书绝对路径改写为新目录。

**已配对的手机无需重新扫码**；旧目录会原样保留，降级回 0.0.4 仍可继续使用。

## 手动安装（备用）

```sh
dsh plugin --profile web add file:./yuyuan-host-0.1.0.tgz
dsh plugin --profile web exec yuyuan-host setup
```

Windows 下若没有 `dsh` 命令，可进入应用安装目录，用 `DeepSeek Harness.exe`（设置 `ELECTRON_RUN_AS_NODE=1`）执行 `resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js`，参数同上。

## 校验

```sh
sha256sum -c SHA256SUMS        # macOS: shasum -a 256 -c SHA256SUMS
```

## 卸载

```sh
dsh plugin --profile desktop remove yuyuan-host
```
