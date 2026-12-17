# dsh-yuyuan-m（驭元主机）插件安装说明

本包把 `dsh-yuyuan-m` 安装进 DeepSeek Harness 的插件 profile，适用于 Windows、macOS、Linux。当前版本 **0.0.1**。

## 下载入口

- GitX 国内下载：<https://gitx.cn.xyaax.com/Sujiner/metasteer-downloads/-/releases/v0.0.1>
- GitHub 全球下载：<https://github.com/su-jiner/dsh-yuyuan-m/releases/tag/v0.0.1>

| 文件 | 平台 |
| --- | --- |
| `dsh-yuyuan-m-0.0.1-macos.tar.gz` | macOS |
| `dsh-yuyuan-m-0.0.1-linux.tar.gz` | Linux |
| `dsh-yuyuan-m-0.0.1-windows.zip` | Windows |
| `dsh-yuyuan-m-0.0.1-universal.zip` | 三平台通用 |

## 安装

macOS / Linux：

```sh
tar -xzf dsh-yuyuan-m-0.0.1-macos.tar.gz
cd dsh-yuyuan-m-0.0.1-macos && ./install.sh
```

Windows：解压 `dsh-yuyuan-m-0.0.1-windows.zip` 后双击 `install.cmd`。

安装脚本会定位 `dsh` 命令，优先选择 `desktop` profile（没有时使用 `web`），安装 `dsh-yuyuan-m-0.0.1.tgz`；追加 `--with-setup` 可同时初始化移动访问。安装后请完全退出并重新打开 DeepSeek Harness。

## 配对与使用

1. 在 DeepSeek Harness 左下角打开 **移动访问 → 局域网**，开启局域网访问并生成配对二维码。
2. 在移动客户端扫描二维码完成配对；远程使用前先在 **移动访问 → 远程** 配置通道并确认状态就绪。
3. 在对话中运行 `/yym <需求>` 可定制手机界面或添加电脑端能力，文件保存在 `$DSH_HOME/yuyuan-host/`。

移动客户端当前版本：iOS / iPadOS / watchOS / iPhone Duo **0.0.2（2026121705）**，Android **0.0.1**，HarmonyOS **0.0.2**。