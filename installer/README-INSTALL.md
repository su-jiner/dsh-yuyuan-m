# dsh-yuyuan-m（驭元主机）插件安装说明

本包把 `dsh-yuyuan-m` 安装进 DeepSeek Harness 的插件 profile，适用于 Windows、macOS、Linux。

GitHub Release：<https://github.com/su-jiner/dsh-yuyuan-m/releases>

仓库当前为私有仓库，下载 Release 附件需要登录有权限的 GitHub 账号。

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

安装完成后**完全退出并重新打开 DeepSeek Harness**，在插件页看到「dsh-yuyuan-m」即生效。

## 从旧版本升级

0.2.0 起插件包名由 `yuyuan-host` 改为 `dsh-yuyuan-m`，GitHub 仓库同步更名为 `dsh-yuyuan-m`。状态目录继续沿用 `~/.dsh/yuyuan-host`，已配对设备、TLS 证书与远程设置原样保留。安装器会：

1. 检测并卸载 `dsh-mobile-apple` 或 `yuyuan-host` 旧包，避免两个包同时注册网关、抢占 3443 端口；
2. 安装 `dsh-yuyuan-m`；
3. 首次启动直接读取 `~/.dsh/yuyuan-host` 下的 `devices.json`、`setup.json`、`tls/`、`control.json` 等文件。

**已配对的手机无需重新扫码**；旧状态目录不会被删除。若需要回退，重新安装 `yuyuan-host` 旧包即可继续使用同一份数据。

## 手动安装（备用）

```sh
dsh plugin --profile web add file:./dsh-yuyuan-m-0.2.2.tgz
dsh plugin --profile web exec dsh-yuyuan-m setup
```

Windows 下若没有 `dsh` 命令，可进入应用安装目录，用 `DeepSeek Harness.exe`（设置 `ELECTRON_RUN_AS_NODE=1`）执行 `resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js`，参数同上。

## 校验

```sh
sha256sum -c SHA256SUMS        # macOS: shasum -a 256 -c SHA256SUMS
```

## 卸载

```sh
dsh plugin --profile desktop remove dsh-yuyuan-m
```

仅卸载插件不会删除 `~/.dsh/yuyuan-host` 中的证书、配对记录或自定义文件。要连同数据一起清理，先运行 `dsh plugin --profile desktop exec dsh-yuyuan-m purge --yes`，再卸载插件。