# 安全政策

[English](SECURITY.md) · 简体中文

## 支持版本

| 版本 | 安全修复 |
| --- | --- |
| `0.4.x` | 支持 |
| `0.3.x` 及更早版本 | 尽力而为，建议升级到最新版本 |

## 报告漏洞

请通过 GitHub Security Advisories 私下报告安全问题：

<https://github.com/su-jiner/dsh-yuyuan-m/security/advisories/new>

**不要**为尚未修复的漏洞提交公开 issue、讨论或 GitX issue。报告时请附上：

- 受影响的插件版本、Host 系统、客户端平台和连接通道（局域网、FRP、Tailscale Funnel、cpolar、cloudflared、反向代理或账号 P2P）。
- 复现步骤或最小验证样例。
- 影响评估：攻击者能读取、修改或访问什么。
- 脱敏后的日志或截图。不要发送设备令牌、配对密钥、Cookie、证书私钥或个人绝对路径。

维护者目标是在 72 小时内确认收到报告，并在 7 天内给出处理计划。这是小型开源项目尽力达到的目标，不构成商业 SLA。

## 安全模型

- **配对设备应视为完全可信设备。** 配对后可以操作电脑端的 DeepSeek Harness；手机丢失时请立即在电脑端撤销设备。
- **局域网模式** 使用插件生成的私有 CA，且只在移动访问开启时监听。不要把局域网 HTTPS 端口转发到公网。
- **远程模式** 默认关闭。公开反向代理与隧道必须由可信 HTTPS 终止；自签 FRP 入口必须在 App 配对时固定远程 CA。
- **令牌与密钥**：移动端存 iOS Keychain，Host 端存插件状态目录。设备令牌只发往精确 Origin；第三方 WebSocket 路径默认拦截，需要按确切路径显式放行。
- **Origin 与 CSRF 校验** 覆盖已认证写请求和 WebSocket 升级。插件不修改 DeepSeek Harness 源码。
- **按需下载组件**（cpolar、cloudflared、Caddy、frpc）只有在用户明确确认后才会下载，并按固定大小和 SHA-256（必要时校验版本）验证，保存在插件私有目录。
- **自定义扩展** 的 `host.mjs` 以 Host 当前用户权限运行。只安装你理解并信任的扩展；它不是权限沙箱。

## 安装标识与设备状态升级

已配对设备、TLS 材料、自定义 CSS/JS 与扩展文件保存在 `$DSH_HOME/yuyuan-host/`。

- 升级插件会保留已有设备记录、首次连接时间与令牌摘要，不需要重新配对。
- 降级或迁移机器前，请在停止 DSH 后备份 `$DSH_HOME/yuyuan-host/`。公开远程入口使用的安装标识保存在这里；修改或删除它可能导致已有配对失效。
- 局域网与自签 FRP 条目还按各自固定的 CA 区分。重新验证变化的远程地址时，同一身份的记录可能合并并保留显示名称。
- `dsh-yuyuan-m purge --yes` 会删除整个 `$DSH_HOME/yuyuan-host/` 目录以及插件创建的 Windows 防火墙规则，但不会清理自建 VPS 上的文件；VPS 侧请按部署指南单独清理。
- 不要公开 `$DSH_HOME/yuyuan-host/` 或 `remote/devices.json`，里面包含配对材料与本机路径。

## 安全披露与仓库卫生

- 不要提交真实凭据、Cookie、设备令牌、证书、私钥或个人绝对路径。
- 诊断报告可能包含局域网 IP 与主机名，公开发布前请先脱敏。
- Dependabot 提交的依赖更新 PR 同样需要通过 CI 与维护者评审后才能合并。
