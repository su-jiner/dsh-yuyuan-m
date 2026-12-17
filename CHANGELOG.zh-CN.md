# 更新记录

[English](CHANGELOG.md) · 简体中文

## 0.0.1 — 2026-12-18

- 首个正式版本：统一版本线为 `0.0.1`，同步发布到 GitHub 与 GitX。
- DSH 对话命令统一为 `/yym <需求>`，状态与定制目录统一使用 `$DSH_HOME/yuyuan-host/`，包名与命令行统一为 `dsh-yuyuan-m`。
- 局域网、五种远程通道（Tailscale Funnel、cpolar、cloudflared、自建 FRP、自有源站/托管 Caddy）与账号 P2P 共用一份设备配对与访问控制；同一台电脑只保留一条连接记录，局域网优先、远程兜底，切换互不影响。
- 连接页合并局域网与远程控制，只保留一张配对码、总开关与远程开关；所选通道完成配置并可用后远程开关才解锁，后端执行相同的逐通道校验。
- 账号中继实现 `chunk-v1`：512 KiB 分片、8 片 ACK 窗口、有序发送队列与大 HTTP / WebSocket 帧重组，旧客户端自动回退裸帧；活跃会话空闲续期，不再固定两小时断链。
- 账号服务端点与服务端运行时改为二进制包与数字密钥分片内置，界面不显示服务端地址；登录后客户端自动切换到内置服务地址。
- 账号登录链路继续使用 P2P 数据面传输完整 HTTP / WebSocket 数据，降低中继流量并保持外网体验一致。
- DeepSeek Harness 0.3.x 兼容覆盖至 0.3.0-rc.4 界面能力，包括通用桥接目录、审批展示元数据、流式 RPC 与官方工具面。
- `cordis.patch.yml` 保持增量共存，官方自适应目录选择器在 macOS、Windows、Linux 上继续启用，不依赖平台判断的 `!!js` 覆写。
- 包清单声明 `icon` 与 `./icon`（`assets/brand/yuyuan-plugin-icon.png`），DeepSeek Harness 插件管理直接显示驭元 Q 版图标。
- 发布包内置驭元 Q 版二创 `logo.png`，README、安装说明、截图、动态演示与 Release 页面统一视觉。
- GitHub 与 GitX 两处 Release 页面均为每个资产同时列出 GitHub 与 GitX 下载地址，覆盖 macOS、Linux、Windows、通用安装包、`.tgz` 与 `SHA256SUMS-0.0.1.txt`。
- 仓库图表与 Shields 徽章由 `scripts/update-repo-stats.mjs` 根据 GitHub 元数据、Release 与访问统计更新。
