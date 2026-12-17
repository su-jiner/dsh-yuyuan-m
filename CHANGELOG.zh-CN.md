# 更新记录

[English](CHANGELOG.md) · 简体中文

完整发布说明与安装包见 [RELEASE.zh-CN.md](RELEASE.zh-CN.md) 和 [GitHub Releases](https://github.com/su-jiner/dsh-yuyuan-m/releases)。

## 0.4.4

- **注释规范化**：`src/` 下 296 个 TS/TSX 文件全部补充模块职责说明；核心安全/文件/进程模块补充边界和原因注释，按 `CONTRIBUTING.md` 的新约定统一语气（中文短句、专有名词保留英文、不写无信息量注释）。
- **性能优化**：`BoundedRateLimiter` 清理从每请求 O(n) 改为按窗口摊销，表满时强制回收过期桶；`AccessController.reloadDevices` 去重由 O(n²) 改为 Set O(n)；会话淘汰不再排序整个 Map。
- **测试**：新增 `tests/rate-limiter.test.ts`（4 项）。
- **验收**：`npm run check:version`、`npm run typecheck`、`npm run build`、`npm test` 通过。

## 0.4.3

- **补丁共存**：`cordis.patch.yml` 改为只向 profile 追加 `dsh-yuyuan-m` 本体，不再禁用官方 `@deepseek-ai/dsh-host-directory-picker-auto`，也不再插入 `dsh-host-directory-picker-browse` 与 `dsh-client-ui-directory-picker-browse`；官方自适应目录选择器保持原生选择与远程回退 browse 的能力，不产生 `directoryPicker` 服务重复。
- **移除平台门控**：删除在 DSH 0.3.0-rc.3 中可能失效的 `!!js process.platform === 'win32' ...` 表达式，Windows / macOS / Linux 统一由官方逻辑处理。
- **回归测试**：新增 `tests/cordis-patch-coexistence.test.ts`，校验补丁只追加插件本体且不含任何官方目录选择器覆盖。
- **安装脚本修复**：`installer/install.sh` 使用 `${old}` 避免中文标点被并入变量名，在 `set -u` 下触发 `unbound variable`。
- **验收**：`npm run typecheck`、`npm run build`、`npm test` 通过（20 个测试文件 61 项通过，1 项 live 测试按环境跳过）。

## 0.4.2

- **发布补全**：运行时代码与 0.4.1 相同；重新打包并产出四个平台发布包与 `SHA256SUMS`，补齐 0.4.1 / 0.3.4 / 0.4.2 的文档与版本记录。
- **文档同步**：README / RELEASE 的徽标、下载文件名、安装示例与版本历史统一到 0.4.2；README 的 iOS 引用更新为 0.0.2（构建 2026121701）。
- **验收**：`npm run typecheck`、`npm run build`、`npm test` 通过（18 个测试文件 54 项通过，1 项 live 测试按环境跳过）。

## 0.4.1

- **Harness 全量能力**：`src/control-bridge.ts` 新增受认证的 Harness 能力路由：`harness/capabilities`（完整能力快照）、`harness/providers`（运行时 / 服务 / 事件 / 配置 / 热加载提供方目录）、`harness/inspect`（Host / Client `cordisInspect` 通用查询）、`harness/rpc` 与 `harness/rpc/invoke`（官方 RPC 枚举与通用调用）、`harness/tools` 与 `harness/tools/execute`（全部工具枚举与执行，支持指定 live session）。移动端可直接通过现有 `harnessGet` / `harnessPost` 调用。
- **测试**：新增 `tests/harness-universal.test.ts`。

## 0.3.4

- **统一 P2P WebSocket 网关链路**：`src/metasteer-account.ts` 将 P2P WebSocket 打开统一经由移动网关转发，校验路径与同源 Origin、携带网关 CA 与 session cookie，握手前先占位 wsId 并缓存握手期间消息，异常完整回传 `ws.close`。
- **测试**：新增 `tests/host-p2p-relay.test.ts`。

## 0.3.3

- **统一设备并集存储**：新增 `src/storage.ts` 并集设备存储，LAN / 远程 FRP / 账号 P2P 所有网关共用同一份设备清单并镜像写入原两个设备文件；`AccessController.reloadDevices()` 在配对、撤销与刷新后热重载内存设备表，一处配对在任意通道立即生效，无需重启。
- **常驻回环 P2P 网关**：`src/plugin.ts` 改为与 LAN 状态解耦的独立回环 P2P 网关，Wi‑Fi / 网卡变化不影响其存活，账号绑定后的 Host 在局域网断开时仍持续提供外网 P2P 接入。
- **账号连接稳定性（`src/metasteer-account.ts`）**：指数退避重连（1s → 30s + 抖动）；70 秒无入站消息判定半开连接并主动断开重连；信令帧串行处理，避免 `ws.open` / `ws.message` 乱序；WebSocket 握手先占位 ID 并缓存握手期间消息；补齐同源 `Origin` / `Sec-Fetch-Site` 请求头；本地连接关闭或出错时回传 `ws.close`。
- **稳定实例 ID**：账号管理器实例 ID 改为由 CA 指纹派生的稳定实例 ID，与 iOS 记录保持一致。
- **面板文案**：账号面板改为「账号外网直连」说明（登录账号即绑定外网、优先 P2P 外网通道、断网自动续期、回同网切回局域网直连）。
- **文档同步**：README 的 iOS 客户端引用更新为 0.0.2（构建 2026121602）；徽标、下载文件名与安装示例统一为 0.3.3；版本历史表新增 0.3.3 行。
- **验收**：`npm run typecheck` 通过；`npm run build` 通过；17 个测试文件、52 项通过，1 项 live 测试按环境跳过。

## 0.3.2

- **内置服务端升级 0.2.2**：`scripts/bundle-server-binary.mjs` 以 `--version 0.2.2` 重新加密 Metasteer Server 0.2.2 的 macOS arm64 与 Linux amd64 二进制，`BUNDLED_SERVER_VERSION` 由 `0.2.0` 升到 `0.2.2`，`assets/server/*.enc` 与 `src/bundled-server-binary-data.ts` 同步更新；加密校验 SHA-256 分别为 darwin-arm64 `70a09d0e5f10…`、linux-amd64 `27189cb1330d…`（完整值见清单）。
- **0.2.2 修复随包生效**：服务端入口自动创建并修正 `/data` 挂载目录属主与权限、验证 UID 10001 可写后降权运行；Compose 环境变量可完整覆盖运行配置，支持 `METASTEER_HTTP_ADDR`、`METASTEER_DEFAULT_DOMAIN` 与自定义端口；安装向导统一使用 yml 中 `DB_PASSWORD` / `ADMIN_PASSWORD` 默认值。
- **文档同步**：README 的 iOS 客户端引用更新为 0.0.2（构建 2026121601）；徽标、下载文件名与安装示例统一为 0.3.2；版本历史表新增 0.3.2 行。
- **验收**：`npm run typecheck` 通过；`npm run build` 通过；17 个测试文件、52 项通过，1 项 live 测试按环境跳过。

## 0.3.1

- **生产端点内置**：Host 插件 `src/bundled-server-data.ts` 重打包为单一生产 origin `https://metasteer.xiaoctl.ai.xyaax.com`，与 iOS `AccountService` / `ConsoleShell` 默认地址一致；新增测试断言，避免再次退回局域网地址。
- **加密服务端二进制**：新增 `scripts/bundle-server-binary.mjs`，把 macOS arm64 与 Linux amd64 服务端编译产物用 AES-256-GCM 加密进 `assets/server/*.enc`，密钥按平台随机生成并与全局 mask 异或后写入清单；`src/server-binary.ts` 负责解密、长度与 SHA-256 校验、`0700` 原子落盘。
- **服务端 CLI**：`dsh-yuyuan-m server list|verify|extract|run` 可用；`server verify` 校验平台与摘要，`server extract` 输出可执行文件，`server run` 以 `CONFIG_FILE` 注入配置并前台运行。`package.json` 的 `files` 已包含 `assets/server/*.enc`。
- **连接偏好真实消费**：`remote/status` 返回 `connect.preferLan` / `connect.autoReconnect`；iOS 解析后落盘，远程优先时先尝试公网入口再回退本地续期，关闭自动重连后看门狗不再自行恢复，但手动刷新与重新进入设备仍可连接。
- **访问面板显隐修复**：面板类的 `display:flex` 会盖过 `[hidden]` 的默认隐藏，导致首次加载就自动展开、关闭按钮改完属性仍关不掉；新增 `#dsh-mobile-control-panel[hidden]{display:none!important}` 兜底与 `tests/panel-visibility.test.ts` 回归。
- **验收**：`npm run typecheck` 通过；17 个测试文件、52 项通过，1 项 live 测试按环境跳过；真实账号 + HostLink 的 P2P relay 与 WebRTC DataChannel 均返回 `200 {"ok":true}`；iOS `xcodebuild` 通过。
- **已知限制**：生产域名当前 DNS 指向 `198.18.1.51` 且未部署，部署前客户端与插件无法连生产；加密二进制是打包层保护，不是强 DRM。

## 0.3.0

- **从零重做访问面板**：改为 940×680 的左侧连接导航 + 右侧单一工作区，取消三栏与卡片嵌套；页头、导航、状态、设备历史共用一条垂直基线。
- **新的视觉系统**：暖纸 `#f3f1e9`、墨黑正文、深玉绿强调与细线分隔；移除彩色状态胶囊、渐变、玻璃拟态与大面积阴影，状态收进侧栏三行文本。
- **配对区与二维码**：178px 透明二维码直接落在纸面，无白底、无光晕；普通/二次元/漫画随机样式改为深玉、莓红、赭石高对比墨色，浅色面板可扫描；主操作仅保留「复制 App 配对密钥」。
- **设备与远程**：局域网设备改为双列账本；远程设备入口放在配对区下方并保留独立子视图；远程通道改为三列索引，自建 FRP、P2P、账号连接与真实设备历史不变。
- **诊断与配置压平**：诊断分组、WebSocket 路径、FRP 连接状态、保存/移除按钮全部改为细线列表与小尺寸控件，不再出现旧版圆角卡片与巨型状态图标。
- **质量**：`npm run typecheck` 通过；15 个测试文件、45 项通过，1 项 live 集成测试按环境跳过。

## 0.2.5

- 修正自建 FRP 远程诊断：`frps` 已接受代理注册、仅本机回环复检受 NAT 发夹或代理路径影响时，不再误报“公共地址不可达”，改为提示手机可直接经公网连接。
- 保留远程通道的真实注册状态与排障入口；LAN、二维码随机样式与设备历史行为不变。

## 0.2.4

- 配对二维码改为三套真实码点结构：普通方形、二次元圆点与圆角取景框、漫画菱形与切角取景框；132px 下三款均可被 Vision 解码。
- 彻底移除二维码白色光晕底板与覆盖码点的风格角标，码点直接透明浮在面板上。
- 修复第三方 `webserver/index-inject` 监听抛错导致诊断接口 500 / `internal_error` 的问题；诊断现在跳过该可选检查并正常返回报告。
- 使用新二维码完成 iOS 模拟器局域网与自建 FRP 远程真实配对，设备历史时间实际更新；远程 `health` 与 `metadata` 均为 200。
- `npm run typecheck` 通过；15 个测试文件 45 项通过，1 项 live 测试按环境跳过。

## 0.2.3

- 移动访问面板改为 800×600 单栏控制台，移除三栏与多余按钮，配对卡压缩到 148px，二维码 132px。
- 二维码去掉白色底板，码点透明；普通薄荷、二次元粉色、漫画米色三种样式每次完全随机。
- 局域网页只显示真实局域网地址，不再显示 `127.0.0.1`；仅保留复制配对密钥主按钮。
- 远程设备历史改为独立子视图，直接读取 `remote/devices.json`，进入即加载并在配对后自动刷新。
- 远程状态在任意标签页每 5 秒刷新，局域网设备每 6 秒刷新；配置展开改为独立滚动区，不再越出面板。
- LAN 与自建 FRP 远程真实配对通过；`npm run typecheck` 通过，14 个测试文件 43 项通过。

## 0.2.2

- README 展示图更新为 iOS 0.0.2 的 iPhone、iPad、Apple Watch 与 iPhone Duo 界面。
- 源码与 npm 包切换为 AGPL-3.0-only，补充最低 iOS 17.0 与设备支持说明。
- 修正文档中的 iOS Bridge 描述与不可访问的私有仓库链接。

## 0.2.1

- 侧栏入口、面板标题、折叠提示统一显示「驭元」；包名、CLI 与数据目录保持不变。

## 0.2.0

- 插件包、CLI 与仓库统一更名为 `dsh-yuyuan-m`，保留 `~/.dsh/yuyuan-host` 状态目录。
- 适配 DSH 0.3，修复桌面管理鉴权、FRP 自愈、局域网优先双通道提示与组件超边框。
