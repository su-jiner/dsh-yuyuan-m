# 发布与安装

[English](RELEASE.md) · 简体中文

Host 插件以 npm 包 + 三平台发布包的形式发布，当前版本 **0.4.4**。

## 下载

- GitHub Release：<https://github.com/su-jiner/dsh-yuyuan-m/releases>
- GitHub 源码仓库：<https://github.com/su-jiner/dsh-yuyuan-m>

仓库已于 2026-12-15 公开，Release 附件可匿名下载；源码以 **AGPL-3.0-only** 发布。

| 文件 | 用途 |
|---|---|
| `dsh-yuyuan-m-0.4.4-macos.tar.gz` | macOS 安装包（含一键脚本与 `.tgz`） |
| `dsh-yuyuan-m-0.4.4-linux.tar.gz` | Linux 安装包 |
| `dsh-yuyuan-m-0.4.4-windows.zip` | Windows 安装包（双击 `install.cmd`） |
| `dsh-yuyuan-m-0.4.4-universal.zip` | 通用安装包，三平台脚本齐全 |

每个包内含 `manifest.json`、`SHA256SUMS`、`README-INSTALL.md` 和插件包本体。

## 一键安装

```sh
# macOS / Linux
tar -xzf dsh-yuyuan-m-0.4.4-macos.tar.gz
cd dsh-yuyuan-m-0.4.4-macos && ./install.sh

# Windows：解压后双击 install.cmd
```

安装脚本自动定位 DeepSeek Harness 的 `dsh`、选择 `desktop`（无则 `web`）profile 并安装；`--with-setup` 可同时完成移动访问初始化。安装后需完全重启 DeepSeek Harness。

## 0.4.4 变更

- **注释规范化**：`src/` 下 296 个 TS/TSX 文件全部补齐模块级职责说明；对访问控制、限流、文件/进程操作等核心模块补充“为什么”与边界说明，移除模板化套话。新增注释规范见 `CONTRIBUTING.zh-CN.md`，参考 GB/T 8567-2006、GB/T 25000.51-2016、Google TypeScript Style Guide 与 OWASP Node.js 安全指南。
- **限流器性能优化**：`BoundedRateLimiter.take` 不再每个请求全量遍历 Map 清理过期桶，改为按窗口摊销清理；表满时强制回收过期桶，过期 key 在原桶上直接重置，保持原有“满表 fail-closed”语义。
- **访问控制热点优化**：`AccessController.reloadDevices` 用 Set 去重替代 `next.some()`（O(n²) → O(n)）；`createSession` 淘汰最早会话改为线性扫描，避免为一次淘汰排序整个会话表。
- **测试**：新增 `tests/rate-limiter.test.ts`，覆盖窗口重置、满表回收、窗口中间过期与 `retainKeys`。
- **质量**：`npm run check:version`、`npm run typecheck`、`npm run build`、`npm test` 通过；四平台发布包与 `SHA256SUMS` 已重新生成。

## 0.4.3 变更

- **与官方组件共存**：`cordis.patch.yml` 不再禁用 `@deepseek-ai/dsh-host-directory-picker-auto`，也不再插入具体的 `dsh-host-directory-picker-browse` / `dsh-client-ui-directory-picker-browse` 行；补丁只追加 `dsh-yuyuan-m` 本体，官方自适应目录选择器在 Windows / macOS / Linux 上按官方规则自行选择 native 或 browse。
- **移除失效的平台判断**：删除依赖 `!!js process.platform === 'win32'` 与 `ctx.get('desktopRuntime'/'desktopProfiles')` 的 `disabled` 表达式，避免在 DSH 0.3.0-rc.3 中未生效导致 browse 目录选择器覆盖或重复注册服务。
- **契约测试**：新增 `tests/cordis-patch-coexistence.test.ts`，固定「只 insert 插件本体、不禁用官方条目、不包含目录选择器替换行」的补丁结构。
- **安装脚本修复**：`installer/install.sh` 中 `$old，` 在严格模式下被当作名为 `old，` 的变量导致 `unbound variable` 退出，改为 `${old}`，确保带旧包检测时也能完成安装。
- **质量**：`npm run typecheck`、`npm run build`、`npm test` 通过（20 个测试文件 61 项通过，1 项 live 测试按环境跳过）。

## 0.4.2 变更

- **发布补全**：运行时代码与 0.4.1 相同，补全 0.4.1 / 0.3.4 的版本记录与文档；重新打包并产出 macOS、Linux、Windows、Universal 四个平台发布包与 `SHA256SUMS`，GitHub Release 附件口径与 0.3.3 一致。
- **文档同步**：README / RELEASE / CHANGELOG 的徽标、下载文件名、安装示例与版本历史表统一到 0.4.2；README 的 iOS 客户端引用更新为 0.0.2（构建 2026121701）。
- **质量**：`npm run typecheck`、`npm run build`、`npm test` 通过（18 个测试文件 54 项通过，1 项 live 测试按环境跳过）。

## 0.4.1 变更

- **Harness 全量能力**：`src/control-bridge.ts` 新增受认证的 `harness/capabilities`、`harness/providers`、`harness/inspect`、`harness/rpc`、`harness/rpc/invoke`、`harness/tools`、`harness/tools/execute` 路由，汇总运行时 / 服务 / 事件 / 配置 / 热加载提供方目录；枚举官方 RPC 端点并支持通用调用；枚举全部工具（支持指定 live session）并可执行；支持 Host / Client `cordisInspect` 通用查询与完整能力快照。移动端可直接通过现有 `harnessGet` / `harnessPost` 调用。
- **测试**：新增 `tests/harness-universal.test.ts`。

## 0.3.4 变更

- **统一 P2P WebSocket 网关链路**：`src/metasteer-account.ts` 的 WebSocket 打开逻辑统一经移动网关转发，校验路径与同源 Origin、携带网关 CA 与 session cookie，握手前先占位 wsId 并缓存握手期间消息，异常时回传 `ws.close`。
- **测试**：新增 `tests/host-p2p-relay.test.ts`。

## 0.3.3 变更

- **统一设备并集存储**：LAN、远程 FRP 与账号 P2P 网关共用一份由 `src/storage.ts` 维护的并集设备清单并镜像写回原设备文件，`AccessController.reloadDevices()` 在配对、撤销与定时刷新后热重载内存设备表，一处配对全通道立即可用。
- **常驻回环 P2P 网关**：P2P 网关不再依赖 LAN 启停或网卡状态，账号绑定的 Host 断开 Wi‑Fi / 局域网后仍持续提供外网 P2P 接入。
- **账号连接稳定性**：指数退避重连（1s → 30s + 抖动）、70 秒无入站消息判定半开连接并主动重连、信令帧串行处理、WebSocket 握手先占位 ID 并缓存握手期间消息、补齐同源 `Origin` / `Sec-Fetch-Site` 请求头、本地连接关闭或出错时回传 `ws.close`；账号管理器实例 ID 改由 CA 指纹派生保持稳定。
- **面板文案**：账号面板更新为「账号外网直连」，说明登录账号即绑定外网、优先经服务端 P2P 通道、离开 Wi‑Fi 自动续期重连、回到同一网络自动切回局域网直连。
- **文档同步**：README 的 iOS 客户端引用更新为 0.0.2（构建 2026121602）；下载文件名、徽标与版本历史统一到 0.3.3。
- **质量**：`npm run typecheck` 通过；`npm run build` 通过；17 个测试文件、52 项通过，1 项 live 测试按环境跳过。

## 0.3.2 变更

- **内置服务端升级 0.2.2**：`assets/server/*.enc` 与 `src/bundled-server-binary-data.ts` 由 Metasteer Server `0.2.2` 源码重新编译并重新加密（macOS arm64 14,127,378 字节、Linux amd64 14,889,120 字节），`BUNDLED_SERVER_VERSION` 由 `0.2.0` 升到 `0.2.2`；`dsh-yuyuan-m server list|verify|extract|run` 解包即得 0.2.2 服务端。
- **0.2.2 服务端修复随包生效**：镜像入口默认以 root 初始化并自动创建/修正 `/data`、`/data/backups`、`/data/attachments` 属主与权限，验证 UID 10001 可写后通过 `setpriv` 降权运行；`docker-compose.yml` / Compose `environment` 可完整覆盖服务端运行配置（环境变量优先于 `/data/metasteer.config.json`），支持 `METASTEER_HTTP_ADDR`、`METASTEER_DEFAULT_DOMAIN` 与自定义端口；安装向导 test-db 与 install 统一使用 yml 中 `DB_PASSWORD` / `ADMIN_PASSWORD` 默认值。
- **文档同步**：README 的 iOS 客户端引用更新为 0.0.2（构建 2026121601）；下载文件名、徽标与版本历史表统一到 0.3.2。
- **质量**：`npm run typecheck` 通过；`npm run build` 通过；17 个测试文件、52 项通过，1 项 live 测试按环境跳过（与 0.3.1 一致）。

## 0.3.1 变更

- **生产端点内置**：Host 插件只内置 `https://metasteer.xiaoctl.ai.xyaax.com`，与 iOS 客户端打包地址一致；不再内置 `127.0.0.1` / 局域网调试地址。
- **服务端加密包**：随插件附带 macOS arm64、Linux amd64 两个服务端二进制的 AES-256-GCM 密文；`server list` / `verify` / `extract` / `run` 可直接校验、解包、运行。
- **连接偏好**：`remote/status` 下发局域网优先与自动重连策略，iOS 在远程优先时先切公网、失败回退本地；关闭自动重连后看门狗停止自行重试。
- **访问面板显隐**：修复面板 `display:flex` 盖过 `[hidden]` 导致首次打开即自动展开、关闭按钮关不掉的问题；`[hidden]` 现在强制按隐藏处理，并纳入回归测试。
- **验收**：P2P relay 与 WebRTC DataChannel 真实往返 `200 {"ok":true}`；iOS 编译通过；插件测试 17 文件 52 项通过（1 项 live 测试按环境跳过）。
- **部署前置**：生产域名当前未部署，DNS 仍为 `198.18.1.51`；必须先按 `Metasteer/deploy/README.md` 改 DNS 并启动服务端。

## 0.3.0 变更

- **面板从零重做**：访问面板改为 940×680 的左侧连接导航 + 右侧单一工作区，不再使用三栏，也不再把每一块内容套进圆角卡片。导航、页头、状态、设备历史共用一条垂直基线。
- **新的视觉语言**：暖纸底 `#f3f1e9`、墨黑正文、深玉绿强调，配细线分隔与等宽小标签；移除彩色状态胶囊、渐变、玻璃拟态和大面积阴影。状态改为侧栏中的三行安静文本与圆点。
- **配对区**：二维码仍是唯一主角，178px 透明码直接浮在纸面，无白底、无光晕；普通/二次元/漫画三套随机样式改为深玉、莓红、赭石三种高对比墨色，浅色面板上仍可扫描。主操作只有一个深绿「复制 App 配对密钥」。
- **设备历史**：局域网设备改为双列账本，设备名、最近连接、撤销操作按列对齐；远程设备保留独立子视图，入口放在配对区下方；所有记录继续读取真实 `devices.json` / `remote/devices.json`。
- **远程与诊断**：远程通道改为三列索引，自建 FRP 继续保留；配置页、连接状态、诊断分组与 WebSocket 路径全部压平为细线列表，不再出现旧版圆角卡片与巨型状态图标。
- **功能不变**：局域网、远程 FRP、P2P、账号连接、随机二维码样式、真实设备历史、诊断、复制配对密钥与撤销设备均保留原有行为。
- **质量**：`npm run typecheck` 通过；15 个测试文件、45 项通过，1 项 live 集成测试按环境跳过。

## 0.2.5 变更

- **二维码真实分型**：不再只换颜色。普通款使用标准方形码点与方形取景框；二次元款使用圆点码点、圆角取景框与圆形中心；漫画款使用菱形码点、切角取景框与菱形中心。三款均保留 1:1:3:1:1 取景比例，132px 下经 Vision 逐款解码成功。
- **白底彻底移除**：删除二维码容器 `::before` 的白色光晕底板与覆盖码点的风格角标，码点直接透明浮在深色面板上，不再出现白色方块。
- **诊断修复**：第三方插件注册的 `webserver/index-inject` 监听抛错时，`collectIndexInjections()` 会以 `AggregateError` 中断诊断接口并返回 500。现在诊断会跳过该可选检查继续返回完整报告，不再显示 `internal_error`。
- **真实联动**：面板生成的新款二维码在 iOS 模拟器完成局域网与自建 FRP 远程两次真实配对，`devices.json` 与 `remote/devices.json` 的最后连接时间均实际更新；远程入口 `health` 与 `metadata` 返回 200。
- **质量**：`npm run typecheck` 通过；15 个测试文件、45 项通过，1 项 live 集成测试按环境跳过；新增三款二维码的结构与透明背景测试。

## 0.2.3 变更

- **单栏面板**：移动访问面板从三栏改为 800×600 单栏控制台，顶部只保留「驭元」标题与三枚状态胶囊，配对卡压缩到 148px 高，二维码 132px。
- **二维码**：移除白色底板，码点直接在面板上透明显示；每次生成在普通薄荷、二次元粉色、漫画米色三种样式中完全随机选择，普通样式不再显示多余标签。
- **文字与按钮**：局域网页只显示 `https://<局域网IP>:3443`，不再显示 `127.0.0.1`；隐藏刷新、关闭局域网、策略说明等次要按钮，仅保留「复制 App 配对密钥」。
- **设备历史**：局域网设备保持双列紧凑列表；远程设备改为独立子视图，进入后隐藏配对区并从真实 `remote/devices.json` 读取记录，支持返回配对页；新增 6 秒轮询，配对后自动出现最新时间。
- **连接状态**：远程状态在局域网/账号标签页也会每 5 秒刷新，不再停留在「连接中」；局域网设备每 6 秒刷新；远程配置展开时隐藏配对 hero，配置区内部滚动，内容不再越出面板。
- **真实回归**：DSH `0.3.0-rc.3` 下完成 LAN 与自建 FRP 远程真实配对，iOS 模拟器 `native-pair` 成功，Host `devices.json` 与 `remote/devices.json` 记录同步更新；二维码 132px 可被 Vision 解码。
- **质量**：`npm run typecheck` 通过；14 个测试文件、43 项通过，1 项 live 集成测试按环境跳过。

## 0.2.2 变更

- **iOS 展示图**：README 头图与正文图集更新为 iOS 0.0.2 的 iPhone、iPad、Apple Watch 与 iPhone Duo 界面；手机/平板图来自 App Store 0.0.2 截图，手表图为 46mm 模拟器实拍，均按演示数据标注。
- **文档校准**：补充 iOS 0.0.2（构建 2026121401）、最低 iOS 17.0、Apple Watch 与 iPhone Duo 支持说明；修正 iOS Bridge 为 WKWebView `WKScriptMessageHandler`，并移除公开仓库中不可访问的私有 iOS 仓库链接。
- **许可证**：源码与 npm 包统一改为 **AGPL-3.0-only**，替换根目录 `LICENSE` 为 GNU 官方 AGPLv3 全文，并同步 README / CONTRIBUTING / 包元数据。
- **公开状态**：Release 附件可匿名下载；0.2.1 的 FRP 公网入口异常继续按 VPS／网络侧问题跟踪，不记为通过。

## 0.2.1 变更

- **显示名**：DSH 侧栏入口、面板标题、折叠提示与无障碍标签统一显示「驭元」，不再直接显示包名 `dsh-yuyuan-m`。
- **命名边界**：npm 包名、插件注册名、CLI 命令、数据目录与配对协议保持不变，升级不需要重新配对。

## 0.2.0 变更

- **插件更名**：包名、CLI、插件注册名、面板标题统一为 `dsh-yuyuan-m`；GitHub 仓库由 `dsh-mobile-apple` 更名为 `dsh-yuyuan-m`。
- **兼容旧数据**：状态目录继续使用 `~/.dsh/yuyuan-host`，已配对设备、TLS 证书和远程设置无需重新生成；安装器会先卸载 `dsh-mobile-apple` / `yuyuan-host` 旧包，避免重复注册网关。
- **DSH 0.3**：适配 `0.3.0-rc.2` 的 tree-boundary 子代理契约，`metasteer-teams` 与 `metasteer-context` 正常加载。
- **桌面管理**：修复 DSH 0.3 下本地管理请求被误判 `forbidden`，二维码刷新、复制配对链接恢复。
- **FRP 自愈**：frpc 异常退出或 DSH 重启后自动重连；0.2.0 发布时实测两次重启均在 5 秒内恢复公网入口。2026-12-14 升级 0.2.1 后公网入口无响应，独立诊断代理同样失败，当前按 VPS／网络侧异常跟踪，不把这次状态记为通过。
- **连接体验**：局域网直连时检测真实远程通道，按需弹出「同时保持外网可用」；直接远程连接不反向要求局域网优先。
- **组件布局**：修复中号组件胶囊左侧越界，主机名、统计胶囊与大号顶部胶囊均限制在卡片内。

## 0.1.0 变更（历史）

- **包名**：`dsh-mobile-apple` → `yuyuan-host`，CLI 同步为 `dsh plugin --profile <p> exec yuyuan-host setup`。
- **状态目录**：`~/.dsh/mobile-access-apple` → `~/.dsh/yuyuan-host`。首次启动整体复制 `devices.json`、`setup.json`、`tls/`、`control.json`、`extensions/`，并把 `setup.json` 里的证书绝对路径改写为新目录；旧目录保留用于降级。`purge --yes` 会同时清理新旧两个目录。
- **安装器**：检测到旧包会先执行 `dsh plugin remove dsh-mobile-apple`，防止两个包同时注册网关。
- **多端**：iOS / iPadOS、Android、HarmonyOS 配对与续期都会上报 `label` / `model` / `platform`。
- **远程通道**：Tailscale Funnel、cpolar、cloudflared、自建 FRP、自有反代/Caddy 五类入口全部恢复显示；组件缺失时按平台给出明确错误。

## 从源码构建

```sh
npm ci
npm run build
npm pack                 # 生成 dsh-yuyuan-m-<ver>.tgz
sh installer/build-release.sh
```

产物在 `dist/release/`。

## 发布流程

1. `npm run check:version` 确认 `package.json` 与 `package-lock.json` 版本一致。
2. `npm test`，当前基线 22 个测试文件，含 1 项按环境跳过的 live 集成测试。
3. `npm pack` 后执行 `sh installer/build-release.sh`。
4. 提交并推送 `main`，创建并推送 `v<ver>` tag。
5. `gh release create v<ver>` 上传四个平台包与 `SHA256SUMS`。
6. 逐个比对 Release 附件哈希，确认下载内容与本地构建一致。

发布前会校验版本一致性；`package.json` 的 `engines.node` 决定运行要求，DSH 兼容性以实测版本为准（当前 `0.3.0-rc.2`）。

## 校验下载

```sh
curl -L -o pkg.tar.gz \
  https://github.com/su-jiner/dsh-yuyuan-m/releases/download/v0.4.4/dsh-yuyuan-m-0.4.4-macos.tar.gz
shasum -a 256 pkg.tar.gz
```

包内 `SHA256SUMS` 记录同一版本所有文件的哈希，可直接 `shasum -a 256 -c SHA256SUMS`。
