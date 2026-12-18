# 外部上下文智能、记忆库与 Agent Teams 协同

[English](CONTEXT_AND_TEAMS.en.md) · 简体中文

本文说明 `dsh-yuyuan-m` 0.0.1 中面向已配对 Metasteer 客户端的上下文能力，以及 MetasteerTeams 与 DeepSeek Harness 官方 Agent Teams 的协作方式。

## 外部上下文智能

上下文统计与所有上下文读写只面向外部客户端。插件不会在 DeepSeek Harness 内注册上下文页面、侧栏入口或命令，也不会读取或改写系统提示词、注入提示词分段或注册任何模型工具。因此它不会与官方上下文面板或其他 DSH 上下文插件抢占界面、提示词或工具名。

- **投影命名空间**：`metasteerContextTimeline`、`metasteerContextHeaders`、`metasteerContextActivity`。
- **路由命名空间**：`/api/metasteer-context/`。
- **只读分析接口**：`POST /api/metasteer-context/intelligence`。
- **外部记忆库接口**：`POST /api/metasteer-context/memory`。

`intelligence` 请求体：

```json
{
  "sessionId": "当前会话 ID",
  "query": "可选：用于记忆检索的查询文本",
  "maxItems": 12
}
```

返回内容按快照计算，不执行原生压缩、不修改会话记录：

| 字段 | 说明 |
| --- | --- |
| `stats` | token 预算、安全输入上限、剩余空间、压力等级、构成占比、按类目观测值 |
| `cache` | 系统前缀指纹、前缀变更次数与稳定性、可缓存 / 易变 token、观测到的缓存命中率 |
| `memory` | 分层记忆（工作记忆 / 召回记忆 / 归档记忆）、重要性、新近度、相关性与固定项评分，以及目标、决策、约束、未决问题、产物和错误台账 |
| `compression` | 重复上下文聚类、旧工具结果裁剪、大段注入摘要与旧推理蒸馏机会，预计可回收 token，以及 `guard` 保护策略统计 |
| `quality` | 上下文腐化风险、信息密度、冗余比例、未摘要 token 与信号列表 |
| `recommendations` | 建议项，例如运行原生压缩、建立摘要检查点、稳定系统前缀、去重、裁剪工具输出或采用保护式混合压缩 |
| `memoryBank` | 会话记忆库健康快照（若已创建或已有持久化数据）；旧客户端可忽略 |
| `isolation` | 固定声明 `externalOnly: true`、`dshUi: false`、`promptInjection: false`、`conflictsWithOfficialContext: false` |

### 受保护的混合压缩策略

`compression.guard` 采用 `guarded-hybrid` 策略，只给出外部建议，`autoApplyInHost` 恒为 `false`：

- 代码块、行内代码、缩进代码、命令行、错误栈与关键数值默认计入保护区间（`protectedTokens`、`codeProtectedTokens`、`commandProtectedTokens`、`errorProtectedTokens`、`numericProtectedTokens`）。
- 旧工具结果与大段注入的可回收 token 会按保护区间比例扣减；完全一致或近似重复的内容仍可安全去重。
- 只提供建议，不自动裁剪、不改写 DSH 会话，也不覆盖官方或其他上下文插件的压缩流程。
- 依据：LLMLingua 系列评测普遍指出 token pruning 会损伤代码、结构化与数值任务；SSGM 与 EvoMemBench 也提示过度压缩会丢失执行细节，因此把保护边界显式建模。

## 外部持久化记忆库

记忆库只属于插件自身，默认写入 `$DSH_HOME/yuyuan-host/memory/<bankId>.json`（未设置 `DSH_HOME` 时为 `~/.dsh/yuyuan-host/memory/`）。每个会话按不可逆哈希分库，文件名与内容不包含原始会话 ID；目录权限 0700，文件权限 0600，采用临时文件 + 原子重命名写入。读取损坏文件时会自动改名备份并回退为空库，不阻塞外部客户端。

持久化结构融合了当前公开的高星记忆库与论文中的通用设计，全部以本地确定性算法实现，不下载模型权重、不发起网络请求：

| 来源思路 | 在插件中的落地 |
| --- | --- |
| Hindsight（四网络与 retain / recall / reflect） | `world` / `experience` / `observation` / `opinion` 四类网络；`retain` 提取粗粒度事实、`recall` 多路检索、`reflect` 生成并强化带置信度的观点；观察网络由 `compact` 自动合成 |
| Graphiti / Zep 双时间知识图谱 | 每条笔记保存 `validFrom` / `validTo`（事实有效区间）与 `mentionedAt` / `invalidAt` / `expiredAt`（系统获知与失效时间）；冲突事实触发非破坏性边失效并建立 `supersedes` / `supersededBy` 关系，旧事实保留审计但不参与当前召回 |
| A-MEM Zettelkasten 笔记网络 | 原子笔记带 `keywords`、`tags`、`context`、实体与多类型链接（semantic / temporal / entity / causal）；新笔记触发相邻旧笔记的上下文、关键词与标签演化（原文不被覆盖）；提供 `peek` 与 `drill` 两步读取 |
| MemOS MemCube 生命周期 | 元数据与行为使用指标（访问次数、最近访问、重要性、置信度、固定项）；生命周期 `active → warm → archived → expired`；高频访问可促进生命周期回升 |
| Mem0 冲突更新 | 完全重复走 NOOP/UPDATE 仅补证据；近似重复合并；`key: value` 主键不同取值或显式替换语句触发旧事实失效 |
| SSGM 记忆治理 | 原文保存在 episode 作为 ground-truth anchor；采用 Weibull 衰减 `w(Δτ)=exp(-(Δτ/η)^κ)`（默认 η=168h、κ=1.25），高频使用减缓衰减；预算内按优先级归档、过期与容量裁剪，置顶项与高重要性决策受保护 |
| TokenMizer 三层 checkpoint | 每次响应返回紧凑 `checkpoint`（目标、决策、约束、未决任务、错误、产物）与约 360 字符的 `resumeBlock` |
| 记忆安全 | 写入前脱敏私钥块、常见 API Key、GitHub/GitLab Token、JWT、Bearer 凭证与 `password/token/secret` 赋值；仅剩占位符的条目直接拒绝存储 |

### 召回管线

`recall` 使用四路并行检索后融合：

1. **dense**：本地 64 维 signed feature hashing 向量余弦相似度（CJK 二元组补充语义）。
2. **bm25**：本地 BM25 关键词打分。
3. **graph**：从 dense/bm25 种子沿链接扩散两跳，按链接权重与 0.55 深度衰减激活。
4. **temporal**：识别 `YYYY-MM-DD`、`YYYY年M月`、今天/昨天/本周/上周/本月/上个月等时间表达做有效区间过滤；未指定时间时按新近度补充。

四路结果先做 Reciprocal Rank Fusion（`rrfK = 60`），再按 RRF、语义、关键词、重要性、置信度、新鲜度、置顶与生命周期重排，最后按 `tokenBudget` 裁剪；默认 1200 tokens，范围 48–8000。召回会更新访问次数与最近访问时间；被新事实取代的旧记录默认不进入结果。

### 自动维护与压缩

写入后自动检查维护条件，也可调用 `compact` 强制运行：

- **触发条件**：活跃 + 温层笔记数达到 `max(autoCompactMinNotes, capacity × 0.8)`（默认容量 1500、最少 48 条），或陈旧比例 ≥ 35% 且笔记数 ≥ 20；两次自动维护至少间隔 10 分钟。
- **去重合并**：按归一化指纹与同 kind 关键词桶内近似相似度（≥ 0.90）聚类，存活者合并证据、链接、关键词、访问次数并保留置顶/高置信项。
- **观察合成**：把共享实体或标签（≥ 3 条来源）的活跃事实合成为 `observation` 网络摘要，最多 8 组，并链接回成员事实。
- **衰减治理**：`active → warm → archived → expired`，过期需同时满足低新鲜度、非置顶、置信度 < 0.8、重要性 < 0.85 且长时间未更新。
- **容量上限**：按置顶、约束/目标/决策、重要性、置信度、新鲜度排序保留；超出部分归档，极端情况清理低价值归档项（episode 原文仍保留）。
- **只作用于插件自己的记忆库**，不会自动改写 DSH 会话、官方记忆或提示词。

### 记忆库接口

`POST /api/metasteer-context/memory` 请求体公共字段：`sessionId`（必填）、`action`、`query`、`text`、`memoryId`、`tokenBudget`、`limit`、`tags`、`importance`、`pinned`、`network`、`profile`、`force`。省略 `action` 时：带 `text` 视为 `retain`，带 `query` 视为 `recall`，否则为 `status`。

| action | 作用 | 关键字段 |
| --- | --- | --- |
| `status` | 返回记忆库健康度、四网络/生命周期计数、治理参数、checkpoint 与隔离声明 | — |
| `checkpoint` | 仅返回恢复 checkpoint | — |
| `retain` | 带 `text` 时手动写入（按行/句号拆分为最多 6 条）；不带 `text` 时读取当前会话只读视图自动摄取 | `text`、`tags`、`importance`、`pinned`、`network` |
| `ingest` | 从当前会话时间线摄取到记忆库 | — |
| `recall` | 四路混合检索并返回按预算裁剪的记忆条目、策略信息与 checkpoint | `query`、`tokenBudget`、`limit` |
| `peek` | 轻量元数据视图，`content` 截短并标记 `contentTruncated: true` | `query`、`limit` |
| `drill` | 读取单条完整笔记、证据、链接与邻居预览 | `memoryId` |
| `reflect` | 基于召回证据生成/强化观点网络，支持行为配置 | `query`、`profile: { skepticism, literalism, empathy, biasStrength }` |
| `compact` | 立即执行维护（默认 `force: true`） | `force` |
| `forget` | 删除单条记忆并清理悬空链接 | `memoryId` |

示例：

```bash
curl -sS -X POST http://127.0.0.1:<端口>/api/metasteer-context/memory \
  -H 'content-type: application/json' \
  -d '{"sessionId":"<会话ID>","action":"retain","text":"部署决定：Host 插件默认数据库使用 PostgreSQL，兼容 Windows、macOS 与 Linux。","tags":["deployment"]}'
```

```bash
curl -sS -X POST http://127.0.0.1:<端口>/api/metasteer-context/memory \
  -H 'content-type: application/json' \
  -d '{"sessionId":"<会话ID>","action":"recall","query":"数据库选择","tokenBudget":800}'
```

`reflect` 行为配置刻度：`skepticism`、`literalism`、`empathy` 为 1–5，`biasStrength` 为 0–1；怀疑度提高会降低观点置信度，偏置强度越低越向 0.5 收缩。响应中的 `isolation` 固定为 `externalOnly: true`、`dshUi: false`、`promptInjection: false`、`conflictsWithOfficialContext: false`。

## MetasteerTeams 编排增强

`metasteer_teams_status` 现在返回只读的 `orchestration` 编排快照，渲染文本同步展示：

- **健康诊断**：`health.score`（0–100）、等级与信号（依赖环、失败任务、停滞任务、未指派 ready 任务、成员过载、无成员但仍有未完成任务等）。
- **任务调度**：`readyTaskIds`（按优先级与下游影响排序）、`blocked` 阻塞依赖、关键路径 `criticalPath`（最长未完成依赖链）、`failedTaskIds` 与 `stalledTaskIds`。
- **并行波次**：`coordination.waves` 按剩余依赖分层，`maxParallelism` 给出可同时推进的任务数，`suggestions` 给出打破依赖环、并行派发、保护关键路径、重平衡负载、检查停滞/失败任务的直接建议。
- **负载与指派**：`workload` 统计每个成员活跃/待办任务数、负载分与过载标记；`recommendations` 依据角色关键词、任务类型、空闲状态与当前负载推荐负责人及备选。
- **共享黑板**：`blackboard` 汇总目标、已完成决策、协议与验收约束、未完成任务、阻塞项、失败教训与已变更产物路径，方便成员共享事实而不必互相轮询。
- 编排分析纯只读、不修改团队状态、不调用模型。

团队使用的提示词协议第 12 条要求队长把 `orchestration` 作为调度驾驶舱：并行派发独立 ready 任务、跟踪关键路径、用负载与推荐指派平衡成员、先处理依赖环/停滞/失败再新增工作，并依据共享黑板保持一致。

## 与官方 Agent Teams 协同

`metasteer-teams` 保留完整的高级编排能力：计划审批、成员调度、依赖顺序、质量门禁、修复轮次与归档审计。安装时检测 `ctx.get('agentTeams')`，存在时通过官方服务把任务 DAG 镜像到官方共享任务板；旧版 DSH 没有该服务时静默降级，原有流程不受影响。

协同行为：

- 运行中的团队自动启用官方 Team 模式，任务按依赖拓扑创建到官方任务板并记录在 `<stateRoot>/<teamId>/official-bridge.json`。
- 本地任务的主题、描述、依赖、负责人和状态变化同步到官方任务；官方状态机只接受 `pending → in_progress → completed`，桥接层据此生成带 `expectedRevision` 的最小变更序列。
- 官方任务板上新建的任务会导入为本地任务并保留依赖映射；官方侧完成的已有任务会回写本地完成状态，并在产出后附注来源。
- 首次同步记录当时官方任务板的基线，不把用户此前创建的任务批量导入。
- 如果桥记录丢失或重建，但官方板上仍存在带 `[MetasteerTeams <taskId> · ` 标记的镜像任务，桥接层会直接认领该任务并补齐差异，而不是重复创建。
- 官方任务被删除时重建镜像；本地删除任务只清理映射，不删除官方任务，保留审计记录。
- 同步对每个团队串行执行、120ms 防抖，单条任务遇到依赖未完成或 CAS 冲突时只跳过该条，下一轮写入继续重试，不影响其他任务。
- 桥记录保存同步健康字段：`pendingTaskIds`、`conflicts`、`lastError`、`lastErrorAt`、`syncCount`，通过 `metasteer_teams_status` 的 `official_bridge` 展示 `linked_tasks`、`pending_tasks`、`conflicts`、`last_sync_at`、`sync_count` 与最近错误。
- 编排事实仍保存在 `metasteer_teams_*` 工具与团队记录中；不要在官方任务板上重复创建同一项任务，官方板的新建与完成会自动回写。

官方投影命名空间保持独立：官方使用 `agentTeam` 投影与 `team/mode`、`team/task` 事件，Metasteer 不注册同名投影或事件，双方可以同时工作。
