# Vendored DSH 模块

本目录把 Metasteer 移动端依赖的两个 DSH 模块源码内置到 `dsh-mobile-apple`，避免依赖外部插件市场安装：

| 目录 | npm 包 | 版本 | 上游 |
| --- | --- | --- | --- |
| `dsh-agent-teams/` | `@nanmicoder/dsh-agent-teams` | 0.1.28 | https://github.com/NanmiCoder/dsh-agent-teams |
| `dsh-context/` | `dsh-context` | 0.78.2 | https://github.com/bowenliang123/dsh-context |

- 安装：`./scripts/install-vendor.sh`（仅安装缺失模块，不覆盖已有版本）。
- 移动端读取：智能体页走 `/plugins/dsh-agent-teams/state`（已安装时）；上下文页使用会话投影 `contextBreakdown/contextPressure`。
- 已移除 `.git` 目录，保留 npm 包完整源码与运行时资源。
