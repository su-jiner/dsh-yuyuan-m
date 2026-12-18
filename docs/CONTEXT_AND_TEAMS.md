# 外部上下文智能与 Agent Teams 协同

[English](CONTEXT_AND_TEAMS.en.md) · 简体中文

本文说明 `dsh-yuyuan-m` 0.0.1 中面向已配对 Metasteer 客户端的上下文能力，以及 MetasteerTeams 与 DeepSeek Harness 官方 Agent Teams 的协作方式。

## 外部上下文智能

上下文统计与所有上下文读写只面向外部客户端。插件不会在 DeepSeek Harness 内注册上下文页面、侧栏入口或命令，也不会读取或改写系统提示词、注入提示词分段或注册任何模型工具。因此它不会与官方上下文面板或其他 DSH 上下文插件抢占界面、提示词或工具名。

- **投影命名空间**：`metasteerContextTimeline`、`metasteerContextHeaders`、`metasteerContextActivity`。
- **路由命名空间**：`/api/metasteer-context/`。
- **接口**：`POST /api/metasteer-context/intelligence`。

请求体：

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
| `compression` | 重复上下文聚类、旧工具结果裁剪、大段注入摘要与旧推理蒸馏机会，以及预计可回收 token |
| `quality` | 上下文腐化风险、信息密度、冗余比例、未摘要 token 与信号列表 |
| `recommendations` | 建议项，例如运行原生压缩、建立摘要检查点、稳定系统前缀、去重或裁剪工具输出 |
| `isolation` | 固定声明 `externalOnly: true`、`dshUi: false`、`promptInjection: false`、`conflictsWithOfficialContext: false` |

实现参考了分层记忆与记忆流检索、上下文工程中的写入 / 选择 / 压缩 / 隔离策略、共享任务板编排以及上下文腐化研究，并以本地确定性算法实现：不发起网络请求、不调用额外模型、不修改 DSH 记忆或提示词。为避免长会话拖慢宿主，单次分析最多处理 480 条活跃节点与 120 条归档节点；空会话与零上下文窗口会返回稳定的空态结构。

## 与官方 Agent Teams 协同

`metasteer-teams` 保留完整的高级编排能力：计划审批、成员调度、依赖顺序、质量门禁、修复轮次与归档审计。同时，安装时检测 `ctx.get('agentTeams')`，存在时通过官方服务把任务 DAG 镜像到官方共享任务板；旧版 DSH 没有该服务时静默降级，原有流程不受影响。

协同行为：

- 运行中的团队自动启用官方 Team 模式，任务按依赖拓扑创建到官方任务板并记录在 `<stateRoot>/<teamId>/official-bridge.json`。
- 本地任务的主题、描述、依赖、负责人和状态变化同步到官方任务；官方状态机只接受 `pending → in_progress → completed`，桥接层据此生成带 `expectedRevision` 的最小变更序列。
- 官方任务板上新建的任务会导入为本地任务并保留依赖映射；官方侧完成的已有任务会回写本地完成状态，并在产出后附注来源。
- 首次同步记录当时官方任务板的基线，不把用户此前创建的任务批量导入。
- 官方任务被删除时重建镜像；本地删除任务只清理映射，不删除官方任务，保留审计记录。
- 同步对每个团队串行执行、120ms 防抖，单条任务遇到依赖未完成或 CAS 冲突时只跳过该条，下一轮写入继续重试，不影响其他任务。
- 编排事实仍保存在 `metasteer_teams_*` 工具与团队记录中；不要在官方任务板上重复创建同一项任务，官方板的新建与完成会自动回写。

官方投影命名空间保持独立：官方使用 `agentTeam` 投影与 `team/mode`、`team/task` 事件，Metasteer 不注册同名投影或事件，双方可以同时工作。