# 一台电脑，多个入口

[English guide](UNIFIED_ENTRY_MODEL.en.md)

Metasteer Host 把局域网和远程访问当成同一台电脑的不同入口，而不是两台设备。

## 以前换成远程地址就完全不可用的原因

每个请求都要过一遍信任策略：`Host` 与 `Origin` 必须和网关登记过的 authority 完全一致。此前只登记了局域网地址，手机一旦改用 `https://phone.example.com` 或 `https://203.0.113.9:38080`，两个头都对不上，网关直接返回 403。面板上"远程通道 ready"还亮着，手机却一点也用不了。

## 现在的做法

- **一份身份**：局域网、自建 FRP（VPS 上 Caddy 终止 TLS 与自签入口两种模式）、Cloudflared、CPolar、Tailscale、自有源站与账号 P2P 全部使用同一个 `instanceId`。自签 FRP 入口的证书仍由配对 CA 签发，但它回报给手机的身份是这台电脑本身。
- **一份配对**：所有网关共用同一个 `AccessController` 与设备存储，任何一个入口完成的配对、续期、撤销都立刻对其它入口生效。
- **一份入口表**（`src/host-entries.ts`）：只收已经 `ready` 的通道，局域网排最前，相同地址自动合并。
- **按请求校验**：网关把入口表作为实时数据源交给信任策略，每次请求都重新读取；隧道刚 ready 的那一秒新地址就能用，隧道断开后立刻不再被接受。
- **随可读接口下发**：`/mobile-access/metadata`、`/mobile-access/discovery` 与 `remote/status` 都会带上 `entries`。原生 `native-pair` / `native-renew` / `native-probe` 的响应字段保持原样：已发布客户端对这三处响应做严格字段集合校验，多一个字段都会被判为无效响应。
- **任意远程通道都能就绪**：`remote/status` 同时检查当前选中的远程提供方（FRP、Cloudflared、CPolar、Tailscale、自建源站），只要它达到 `ready` 就返回 `remoteReady: true`、`remotePath` 与对应 `origin`，并附带 `provider` 和完整 `entries`；未就绪时返回 `remote-starting` / `remote-error` / `remote-off` 等可读原因。
- **客户端同一份配对切换**：iOS 在局域网与远程入口之间自动切换，公网 TLS 入口走系统信任校验、自签 FRP 入口按 CA 指纹固定，并只接受已知 Host 身份；Android 与鸿蒙可直接在无 `/mobile-access/ca.cer` 的公网入口完成配对、续期与日常请求。

## 保证项

| 项目 | 行为 |
| --- | --- |
| 未登记的主机或来源 | 依旧返回 403 |
| 端口写法 | `https://host` 与 `https://host:443` 等价，非默认端口必须写明 |
| 启动顺序 | 隧道晚于网关启动，起来即可用 |
| 隧道断开 | 下一轮汇总即从入口表移除 |
| 数据面 | 每个入口都是同一套 API、WebSocket、文件与图片扩展 |

## 本地验证

```sh
npx vitest run tests/host-entries.test.ts tests/host-entries-gateway.test.ts tests/remote-status.test.ts --pool=threads --maxWorkers=1
```

第一个文件覆盖入口表的去重、`ready` 过滤与排序；第二个文件启动真实网关，用原始 `Host` / `Origin` 头访问 `/mobile-access/metadata`，确认公共入口返回 200、陌生主机与陌生 Origin 返回 403、入口消失后重新返回 403。