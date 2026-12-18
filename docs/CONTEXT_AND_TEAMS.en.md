# External Context Intelligence and Agent Teams Coordination

[简体中文](CONTEXT_AND_TEAMS.md) · English

This page describes the context capabilities exposed to paired Metasteer clients in `dsh-yuyuan-m` 0.0.1, and how MetasteerTeams cooperates with the official DeepSeek Harness Agent Teams task board.

## External context intelligence

Context statistics and context access are exposed to external clients only. The plugin registers no context page, sidebar entry, or command inside DeepSeek Harness, and it does not read or rewrite system prompts, inject prompt sections, or register model tools. It therefore does not compete with the official context panel or other DSH context plugins for UI, prompt space, or tool names.

- **Projection namespace**: `metasteerContextTimeline`, `metasteerContextHeaders`, `metasteerContextActivity`.
- **Route namespace**: `/api/metasteer-context/`.
- **Endpoint**: `POST /api/metasteer-context/intelligence`.

Request body:

```json
{
  "sessionId": "current session id",
  "query": "optional query text for memory retrieval",
  "maxItems": 12
}
```

The result is computed from a snapshot. It never runs native compaction or mutates the session log:

| Field | Meaning |
| --- | --- |
| `stats` | token budget, safe input limit, headroom, pressure level, composition shares, and observed category counts |
| `cache` | system-prefix fingerprint, prefix change count and stability, cacheable / volatile tokens, and observed cache hit rate |
| `memory` | tiered memory (working / recall / archival), importance, recency, relevance and pin scores, plus a ledger of goals, decisions, constraints, open questions, artifacts, and open errors |
| `compression` | duplicate-context clusters, stale tool-result pruning, large-injection summaries and old-reasoning distillation, with estimated reclaimable tokens |
| `quality` | context-rot risk, density, redundancy ratio, unsummarized tokens, and signal list |
| `recommendations` | suggestions such as running native compaction, creating a summary checkpoint, stabilizing the system prefix, deduplicating, or pruning tool output |
| `isolation` | fixed flags `externalOnly: true`, `dshUi: false`, `promptInjection: false`, `conflictsWithOfficialContext: false` |

The implementation draws on tiered memory and memory-stream retrieval, context-engineering write / select / compress / isolate strategies, shared-task-board orchestration, and context-rot research, implemented as a deterministic local engine: no network calls, no extra model calls, and no changes to DSH memory or prompts. To keep long sessions light on the host, one analysis covers at most 480 live nodes and 120 archived nodes. Empty sessions and zero context windows return a stable empty structure.

## Coordination with official Agent Teams

`metasteer-teams` keeps the full advanced orchestration layer: plan approval, member scheduling, dependency ordering, quality gates, repair rounds, and archived audit trails. At install time it checks for `ctx.get('agentTeams')`; when available, the task DAG is mirrored onto the official shared task board through the official service. On older DSH builds without that service, the bridge silently stands down and the existing workflow is unchanged.

Behavior:

- Running teams enable official Team mode automatically. Tasks are created on the official board in dependency order and tracked in `<stateRoot>/<teamId>/official-bridge.json`.
- Local subject, description, dependencies, owner, and status changes sync to the official task. The official state machine only accepts `pending → in_progress → completed`; the bridge emits the minimal mutation sequence with incrementing `expectedRevision` values.
- Tasks created on the official board are imported as local tasks with their dependency mapping preserved. Tasks completed on the official side write completion back to the local team with a source note.
- The first sync records the official board as a baseline, so tasks created before the bridge existed are not bulk-imported.
- If an official task is deleted, the mirror is recreated. Deleting a local task only drops the link and leaves the official task in place for audit history.
- Sync is serialized per team with a 120ms debounce. If one task hits unfinished dependencies or a CAS conflict, only that task is skipped; the next write retries it without blocking other tasks.
- Orchestration truth stays in the `metasteer_teams_*` tools and team records. Do not duplicate the same task on the official board; official creations and completions write back automatically.

Projection namespaces remain separate: official DSH uses the `agentTeam` projection and `team/mode` / `team/task` events, and Metasteer registers neither, so both sides can run side by side.