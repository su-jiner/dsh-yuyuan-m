# 更新记录

[English](CHANGELOG.md) · 简体中文

## 0.0.1 — 2026-12-17

- 版本序列纠正为从 `0.0.1` 开始，仅发布 `v0.0.1`；历史 Release 已移除，Git tag 保留。
- DSH 对话命令改为 `/yym <需求>`，Agent 指南统一使用 `$DSH_HOME/yuyuan-host/` 与 `dsh-yuyuan-m` 名称。
- `cordis.patch.yml` 保持增量共存：官方组件（含自适应目录选择器）在 macOS、Windows、Linux 上继续启用。
- 通过 GitHub 与 GitX 国内镜像提供 macOS、Linux、Windows 与通用安装包，并共用 `SHA256SUMS-0.0.1.txt`。
- 围绕当前插件版本、客户端版本与下载入口重写英文优先的 GitHub 文档和中文优先的 GitX 文档。
