# 更新记录

[English](CHANGELOG.md) · 简体中文

## 0.0.1 — 2026-12-18

- `remote/status` 现将选中的全部远程通道（FRP、Cloudflared、CPolar、Tailscale、自建源站）如实报告为就绪，并返回 `provider`、`origin` 与去重后的 `entries` 列表；此前只把 FRP 与账号 P2P 视为可用，其余远程通道在手机端看起来像完全不可用。
- Metasteer 客户端（iOS / Android / 鸿蒙）读取 `entries` 入口表，把局域网、自签 FRP、公网 TLS 隧道与账号 P2P 视为同一台已配对 Host：iOS 自动切换，公网 TLS 入口走系统信任校验、自签入口按 CA 固定；Android 与鸿蒙可在无私有 CA 的公网 TLS 入口完成配对与续期。
- 远程入口与局域网地址共用同一套信任策略：`/mobile-access/metadata`、`/mobile-access/discovery` 与 `remote/status` 返回 `entries` 列表，供客户端识别同一台电脑的各条入口；原生 `native-pair` / `native-renew` / `native-probe` 响应字段保持不变，兼容已发布客户端的严格字段校验。
- 新增 `src/host-entries.ts`：一张入口表汇总局域网地址与所有达到 `ready` 的通道，相同地址自动去重，局域网排最前；该表每次请求重新读取，隧道晚一步就绪也能立刻使用，隧道断开后立即不再被接受。
- `RequestTrustPolicy` 由单一 authority 改为接受公共入口白名单，`Host` 头带不带显式端口都能匹配，未登记的主机与来源依旧拒绝。
- 自签 FRP 入口继续以自己的入口 CA 指纹作为 `instanceId`（客户端以 `sha256(ca.cer) == instanceId` 校验信任），证书续期改从 `pairingCaFingerprint` 读取 CA 指纹而不是主机身份；对外公开的远程通道与局域网共用 Host 身份。
- 新增 `docs/UNIFIED_ENTRY_MODEL.md` / `.en.md` 与两套回归用例（`tests/host-entries.test.ts`、`tests/host-entries-gateway.test.ts`）：启动真实网关，确认已登记公共入口返回 200、陌生主机与陌生 Origin 返回 403。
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
- 上下文统计与只读上下文智能接口（`POST /api/metasteer-context/intelligence`）只面向已配对 Metasteer 客户端；移除 DSH 内上下文页面与提示词注入，投影与路由保持在 `metasteerContext*` 与 `/api/metasteer-context/` 命名空间，不注册界面、提示词或工具。
- 上下文智能新增 token 预算压力、提示词缓存前缀稳定性、工作 / 召回 / 归档分层记忆、结构化工作台账、重复与过期工具上下文检测、压缩机会和上下文健康信号，并对长会话做有界分析。
- MetasteerTeams 接入官方 `ctx.get('agentTeams')` 共享任务板：运行中团队自动启用官方 Team 模式，按 CAS revision 同步任务 DAG、主题、描述、依赖、负责人与状态，导入官方板新建任务并回写官方完成状态，旧版 DSH 自动静默降级。
- 新增插件自有的持久化记忆库（`POST /api/metasteer-context/memory`），存储于 `$DSH_HOME/yuyuan-host/memory/`：按会话不可逆哈希分库、0600 原子写入、四网络 retain / recall / reflect、双时间事实失效、Zettelkasten 链接与笔记演化、dense + BM25 + graph + temporal 四路检索与 RRF 启发式重排、Weibull 衰减治理、密钥脱敏、`peek` / `drill` 两步读取，以及自动去重 / 观察合成 / 归档过期压缩。
- 上下文压缩建议新增 `guarded-hybrid` 策略：保护代码块、命令行、错误栈与精确数值不被 token 级裁剪，并据此扣减预计可回收 token；策略只提供外部建议。
- `metasteer_teams_status` 新增只读 `orchestration` 编排快照：健康评分与信号、可执行任务、关键路径、失败/停滞任务、成员负载与过载标记、并行波次、推荐指派与共享黑板；团队协议第 12 条要求队长把它作为调度驾驶舱。
- 官方 Agent Teams 协同桥在桥记录丢失时会按 `[MetasteerTeams <taskId> · ` 标记认领已有官方镜像任务而不是重复创建，并记录 `pendingTaskIds`、`conflicts`、`lastError` 与 `syncCount`，在状态中以 `official_bridge` 诊断字段展示。
