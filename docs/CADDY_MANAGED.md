# 托管 Caddy

[English](CADDY_MANAGED.en.md)

托管 Caddy 由 `dsh-yuyuan-m` 在 Windows / Linux x64 上按需安装，用于管理 HTTPS 代理与证书。已有 Cloudflare Tunnel、cpolar 或自备反向代理继续可用，无需迁移。

## 适用条件

托管 Caddy 只管理 HTTPS 代理与证书，不提供内网穿透。需要：

- 自己的域名，且可由腾讯云 DNSPod 凭据修改 DNS-01 验证记录；
- 能到达运行 DSH 电脑的公网 HTTPS 入站端口；
- 路由器或云安全组已放行对应端口，并把公网入口转发到本机 Caddy 端口。

DNS-01 只验证域名控制权，无法打通 CGNAT、校园网隔离或无入站权限的网络；这类网络请使用 Cloudflare Tunnel、cpolar 或已有 VPS 上的 FRP。当前仅支持腾讯云 DNSPod 凭据，不支持其他 DNS 服务商密钥。

```text
移动客户端 / 浏览器 → 公网 HTTPS 域名（Caddy 终止 TLS）
                    → 127.0.0.1 上的独立 HTTP Gateway
                    → 当前 DSH WebServer
```

## 与自备反向代理的关系

两者都是「自有反向代理」提供方的上游模式。默认是自备代理：由你维护 Nginx、Caddy 等，插件只提供 HTTP 后端。切换到托管模式后，插件管理独立 Caddy 子进程与回环 Gateway，先停止旧模式再启动新模式；原代理配置与已配对设备记录不会被覆盖。

公网入口、DNS-01 凭据与本机 HTTPS 端口需分别配置。公网 URL 可使用 443，由路由器转发至本机 8443；本机 HTTPS 端口范围为 1024–65535，3080、3443、3444 为保留端口。请确认端口未被占用，并在主机防火墙、路由器或云安全组放行入站；不要开放回环 HTTP 后端。DNS 凭据应使用仅能管理目标 DNS 区域的最小权限账号。

## 安装与启动

1. 在电脑端打开 **移动访问 → 远程 → 自建连接 → 自有反向代理**，选择 **托管 Caddy**。
2. 点击 **安装托管 Caddy** 并确认下载；插件会校验组件大小、SHA-256 与模块版本，校验失败时不会执行文件。
3. 填写公网 HTTPS 地址（如 `https://dsh.example.com`），选择腾讯云 DNSPod，填写具有目标区域权限的 `SecretId` 与 `SecretKey`，并设置本机 HTTPS 端口（如 `8443`）。
4. 将域名解析到公网入口，必要时把公网 TCP 443 转发到电脑 8443，然后点击 **保存并启动 Caddy**。只有电脑端经公网 HTTPS 验证证书且确认入口属于当前 DSH 实例后，面板才显示已就绪。
5. 生成远程配对二维码，在客户端或手机浏览器完成配对，并用手机网络验证页面加载、会话同步与 WebSocket。

首次 DNS-01 签发需要等待 DNS 生效与证书签发，期间保持电脑在线，避免反复重启触发签发限流。托管模式不安装系统服务、不修改 PATH、不设置开机启动、不导入系统证书。

## 隐私与清理

设置与 DNS 凭据原子保存在插件私有目录，Caddyfile 只包含环境变量占位符。子进程只获得必要的 DNS 凭据和运行环境，不继承其他 API 密钥。证书、私钥、缓存与运行文件同样保存在私有目录。

停止访问或切换提供方会等待 Caddy 与 Gateway 退出，但保留设置和证书以便下次连接。确认 **移除托管 Caddy 与配置** 后删除受管二进制、DNS 凭据、证书私钥、日志与缓存，不删除其他提供方、局域网设置或设备配对数据。

组件分发地址：<https://github.com/su-jiner/dsh-yuyuan-m> 与国内镜像 <https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin>。