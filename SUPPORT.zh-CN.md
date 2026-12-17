# 获取支持

[English](SUPPORT.md) · 简体中文

## 提交问题前

1. 先看 [README](README.zh-CN.md#快速开始) 的快速开始、故障排查章节，以及 [RELEASE](RELEASE.zh-CN.md) 中对应版本的发布说明。
2. 搜索已有 GitHub issue 与 Release，避免重复提交。
3. 在访问面板运行内置诊断，保存**脱敏后**的诊断报告。

## 帮助渠道

| 事项 | 渠道 |
| --- | --- |
| 缺陷 / 可复现问题 | [GitHub issue 表单](https://github.com/su-jiner/dsh-yuyuan-m/issues/new/choose)（英文优先） |
| 功能或设备适配建议 | [GitHub issue 表单](https://github.com/su-jiner/dsh-yuyuan-m/issues/new/choose) 或 [GitX 中文跟踪仓](https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin/-/issues) |
| 安全漏洞 | 私下提交 [GitHub Security Advisory](https://github.com/su-jiner/dsh-yuyuan-m/security/advisories/new)，见 [SECURITY.zh-CN.md](SECURITY.zh-CN.md) |
| 文档或翻译修正 | 使用文档问题模板，或直接提交 PR |
| 内部协作 / 中文优先沟通 | [GitX 项目](https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin) |

## 问题中请包含

- 插件版本（`package.json` 或 DSH 插件页）、DeepSeek Harness 版本、Node.js 版本。
- Host 系统/架构、客户端平台与构建号。
- 连接通道：局域网、Tailscale Funnel、cpolar、cloudflared、自建 FRP、反向代理、托管 Caddy 或账号 P2P。
- 最小复现步骤、期望结果、实际结果与脱敏日志/截图。
- 是否启用了官方 DSH 插件（尤其是自适应目录选择器），以及禁用第三方插件后是否仍能复现。

## 不要发送

不要公开设备令牌、配对密钥、Cookie、私钥、TLS 证书或个人绝对路径；如果你认为局域网 IP 与主机名敏感，也请先脱敏。

## 响应预期

这是社区维护项目，响应为尽力而为；安全报告按 [SECURITY.zh-CN.md](SECURITY.zh-CN.md) 优先处理。缺少复现步骤或版本信息的问题可能会标记为 `needs-triage`，无法复现时关闭。
