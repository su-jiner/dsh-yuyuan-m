# External Context Intelligence, Memory Bank, and Agent Teams Coordination

[简体中文](CONTEXT_AND_TEAMS.md) · English

This page describes the context capabilities exposed to paired Metasteer clients in `dsh-yuyuan-m` 0.0.1, and how MetasteerTeams cooperates with the official DeepSeek Harness Agent Teams task board.

## External context intelligence

Context statistics and all context access are exposed to external clients only. The plugin registers no context page, sidebar entry, or command inside DeepSeek Harness, and it does not read or rewrite system prompts, inject prompt sections, or register model tools. It therefore does not compete with the official context panel or other DSH context plugins for UI, prompt space, or tool names.

- **Projection namespace**: `metasteerContextTimeline`, `metasteerContextHeaders`, `metasteerContextActivity`.
- **Route namespace**: `/api/metasteer-context/`.
- **Read-only analysis endpoint**: `POST /api/metasteer-context/intelligence`.
- **External memory bank endpoint**: `POST /api/metasteer-context/memory`.

`intelligence` request body:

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
| `compression` | duplicate-context clusters, stale tool-result pruning, large-injection summaries and old-reasoning distillation, estimated reclaimable tokens, and `guard` protection statistics |
| `quality` | context-rot risk, density, redundancy ratio, unsummarized tokens, and signal list |
| `recommendations` | suggestions such as running native compaction, creating a summary checkpoint, stabilizing the system prefix, deduplicating, pruning tool output, or using guarded hybrid compression |
| `memoryBank` | session memory-bank health snapshot when the bank already exists; older clients can ignore it |
| `isolation` | fixed flags `externalOnly: true`, `dshUi: false`, `promptInjection: false`, `conflictsWithOfficialContext: false` |

### Guarded hybrid compression

`compression.guard` uses the `guarded-hybrid` policy and only produces external advice; `autoApplyInHost` is always `false`:

- Fenced and inline code, indented code, command lines, error stacks, and key numeric values count as protected spans (`protectedTokens`, `codeProtectedTokens`, `commandProtectedTokens`, `errorProtectedTokens`, `numericProtectedTokens`).
- Reclaimable tokens for stale tool results and large injections are discounted by the protected share; exact or near-duplicate content can still be deduplicated safely.
- It never automatically prunes or rewrites the DSH session and never overrides the official or third-party compression flow.
- Rationale: LLMLingua-family evaluations consistently show token pruning degrades code, structured, and numeric tasks, while SSGM and EvoMemBench warn that over-compression loses execution detail; the protection boundary is therefore modeled explicitly.

## External persistent memory bank

The memory bank belongs to the plugin alone. It is stored under `$DSH_HOME/yuyuan-host/memory/<bankId>.json` (or `~/.dsh/yuyuan-host/memory/` when `DSH_HOME` is unset). Each session is isolated by an irreversible hash; neither the file name nor its content contains the raw session ID. Directories use mode 0700, files mode 0600, and writes are atomic via a temporary file + rename. A corrupt file is renamed aside and the bank falls back to empty instead of blocking external clients.

The structure combines widely adopted open-source memory designs and paper ideas, implemented as deterministic local code with no model weights and no network calls:

| Source idea | Implementation in the plugin |
| --- | --- |
| Hindsight (four networks, retain / recall / reflect) | `world` / `experience` / `observation` / `opinion` networks; `retain` extracts coarse facts, `recall` performs hybrid retrieval, `reflect` creates and reinforces opinions with confidence; `compact` synthesizes the observation network |
| Graphiti / Zep bi-temporal knowledge graph | Each note stores `validFrom` / `validTo` (fact validity) plus `mentionedAt` / `invalidAt` / `expiredAt` (system time). Conflicting facts trigger non-destructive edge invalidation with `supersedes` / `supersededBy`; old facts stay auditable but are excluded from current recall |
| A-MEM Zettelkasten note network | Atomic notes carry `keywords`, `tags`, `context`, entities, and typed links (semantic / temporal / entity / causal). New notes trigger context/keyword/tag evolution on neighbors without overwriting original content. Two-step reads use `peek` and `drill` |
| MemOS MemCube lifecycle | Metadata and behavioral usage signals (access count, last access, importance, confidence, pinned); lifecycle `active → warm → archived → expired`, with frequent access promoting a note back |
| Mem0 conflict updates | Exact duplicates use NOOP/UPDATE and only add evidence; near duplicates merge; a different value for the same `key: value` or an explicit replacement statement invalidates the old fact |
| SSGM memory governance | Raw input is preserved in episodes as a ground-truth anchor. Weibull decay `w(Δτ)=exp(-(Δτ/η)^κ)` (default η=168h, κ=1.25) slows down with frequent use; capacity-bounded archiving/expiry/protection keeps pinned and high-importance decisions |
| TokenMizer three-layer checkpoint | Every response includes a compact `checkpoint` (goal, decisions, constraints, open tasks, errors, artifacts) and a resume block of about 360 characters |
| Memory safety | Private key blocks, common API keys, GitHub/GitLab tokens, JWTs, Bearer credentials, and `password/token/secret` assignments are redacted before storage; entries reduced to placeholders only are rejected |

### Recall pipeline

`recall` combines four parallel retrieval channels:

1. **dense** — local 64-dimensional signed feature hashing cosine similarity (CJK bigrams add semantic signal).
2. **bm25** — local BM25 keyword scoring.
3. **graph** — two-hop spreading activation from dense/bm25 seeds along typed links, weighted by link strength and 0.55 depth decay.
4. **temporal** — recognizes `YYYY-MM-DD`, `YYYY-MM`, today / yesterday / this week / last week / this month / last month, and filters by validity interval; without a date it supplies a recency channel.

Channels are fused with Reciprocal Rank Fusion (`rrfK = 60`), reranked by RRF, dense/lexical relevance, importance, confidence, freshness, pin, and lifecycle, then trimmed to `tokenBudget` (default 1200, range 48–8000). Recall updates access count and last access time; superseded facts are excluded from current results by default.

### Automatic maintenance and compaction

Maintenance runs automatically after writes, or explicitly via `compact`:

- **Trigger**: active + warm notes reach `max(autoCompactMinNotes, capacity × 0.8)` (defaults: capacity 1500, minimum 48), or stale ratio ≥ 35% with at least 20 notes. Automatic maintenance runs at most once per 10 minutes.
- **Dedupe merge**: normalized fingerprints plus near-duplicate clustering (≥ 0.90) inside same-kind keyword buckets. The survivor merges evidence, links, keywords, and access counts, preferring pinned and high-confidence notes.
- **Observation synthesis**: active facts sharing an entity or tag (≥ 3 sources) are synthesized into `observation` notes (up to 8 groups) linked back to their member facts.
- **Decay governance**: `active → warm → archived → expired`; expiry additionally requires low freshness, not pinned, confidence < 0.8, importance < 0.85, and long inactivity.
- **Capacity bound**: notes are kept by pin, constraint/goal/decision kind, importance, confidence, and freshness. Overflow is archived; in extreme cases low-value archived notes are removed while episode text remains.
- **Plugin memory only**: it never edits DSH sessions, official memory, or prompts.

### Memory API

`POST /api/metasteer-context/memory` fields: `sessionId` (required), `action`, `query`, `text`, `memoryId`, `tokenBudget`, `limit`, `tags`, `importance`, `pinned`, `network`, `profile`, `force`. When `action` is omitted, `text` implies `retain`, `query` implies `recall`, otherwise `status`.

| action | Purpose | Key fields |
| --- | --- | --- |
| `status` | Health, network/lifecycle counts, governance, checkpoint, isolation flags | — |
| `checkpoint` | Checkpoint only | — |
| `retain` | With `text`: manual memory (split into up to 6 coarse facts by line/sentence). Without `text`: ingest the current session's read-only view | `text`, `tags`, `importance`, `pinned`, `network` |
| `ingest` | Ingest current session timeline into the memory bank | — |
| `recall` | Hybrid retrieval trimmed by budget, with strategy metadata and checkpoint | `query`, `tokenBudget`, `limit` |
| `peek` | Lightweight metadata view; `content` is clipped and marked `contentTruncated: true` | `query`, `limit` |
| `drill` | Full note with evidence, links, and neighbor previews | `memoryId` |
| `reflect` | Build or reinforce the opinion network from recalled evidence | `query`, `profile: { skepticism, literalism, empathy, biasStrength }` |
| `compact` | Run maintenance immediately (`force: true` by default) | `force` |
| `forget` | Delete one note and clean dangling links | `memoryId` |

Examples:

```bash
curl -sS -X POST http://127.0.0.1:<port>/api/metasteer-context/memory \
  -H 'content-type: application/json' \
  -d '{"sessionId":"<session-id>","action":"retain","text":"Deployment decision: the host plugin uses PostgreSQL by default and supports Windows, macOS, and Linux.","tags":["deployment"]}'
```

```bash
curl -sS -X POST http://127.0.0.1:<port>/api/metasteer-context/memory \
  -H 'content-type: application/json' \
  -d '{"sessionId":"<session-id>","action":"recall","query":"database choice","tokenBudget":800}'
```

`reflect` profile: `skepticism`, `literalism`, and `empathy` are integers 1–5, `biasStrength` is 0–1. Higher skepticism lowers confidence; lower bias strength pulls confidence toward 0.5. Response `isolation` is fixed to `externalOnly: true`, `dshUi: false`, `promptInjection: false`, `conflictsWithOfficialContext: false`.

## MetasteerTeams orchestration enhancements

`metasteer_teams_status` now returns a read-only `orchestration` snapshot and renders the same information as text:

- **Health diagnostics**: `health.score` (0–100), grade, and signals (dependency cycles, failed tasks, stalled tasks, unassigned ready tasks, overloaded members, unfinished work with no active members).
- **Scheduling**: `readyTaskIds` ordered by priority and downstream impact, `blocked` dependencies, `criticalPath` (longest unfinished dependency chain), `failedTaskIds`, and `stalledTaskIds`.
- **Parallel waves**: `coordination.waves` groups remaining work by dependency level, `maxParallelism` shows how many tasks can progress together, and `suggestions` gives direct actions to break cycles, dispatch in parallel, protect the critical path, rebalance load, and inspect stalled or failed tasks.
- **Workload and assignment**: `workload` reports active/pending tasks, load score, and overload flags per member; `recommendations` suggests an owner and alternatives using role keywords, task kind, idle state, and current load.
- **Shared blackboard**: `blackboard` summarizes the goal, completed decisions, protocol and acceptance constraints, open tasks, blockers, failure lessons, and changed artifact paths so members share facts without polling each other.
- The analysis is read-only: it does not change team state or call a model.

Protocol item 12 tells captains to use `orchestration` as the scheduling cockpit: dispatch independent ready tasks in parallel, follow the critical path, rebalance members with workload and suggested assignments, fix cycles/stalls/failures before adding work, and stay aligned through the shared blackboard.

## Coordination with official Agent Teams

`metasteer-teams` keeps the full advanced orchestration layer: plan approval, member scheduling, dependency ordering, quality gates, repair rounds, and archived audit trails. At install time it checks for `ctx.get('agentTeams')`; when available, the task DAG is mirrored onto the official shared task board through the official service. On older DSH builds without that service, the bridge silently stands down and the existing workflow is unchanged.

Behavior:

- Running teams enable official Team mode automatically. Tasks are created on the official board in dependency order and tracked in `<stateRoot>/<teamId>/official-bridge.json`.
- Local subject, description, dependencies, owner, and status changes sync to the official task. The official state machine only accepts `pending → in_progress → completed`; the bridge emits the minimal mutation sequence with incrementing `expectedRevision` values.
- Tasks created on the official board are imported as local tasks with their dependency mapping preserved. Tasks completed on the official side write completion back to the local team with a source note.
- The first sync records the official board as a baseline, so tasks created before the bridge existed are not bulk-imported.
- If the bridge record is lost or rebuilt while the official board still has a mirror carrying `[MetasteerTeams <taskId> · `, the bridge adopts that official task and reconciles differences instead of creating a duplicate.
- If an official task is deleted, the mirror is recreated. Deleting a local task only drops the link and leaves the official task in place for audit history.
- Sync is serialized per team with a 120ms debounce. If one task hits unfinished dependencies or a CAS conflict, only that task is skipped; the next write retries it without blocking other tasks.
- The bridge record tracks sync health: `pendingTaskIds`, `conflicts`, `lastError`, `lastErrorAt`, and `syncCount`. `metasteer_teams_status` exposes these as `official_bridge` (`linked_tasks`, `pending_tasks`, `conflicts`, `last_sync_at`, `sync_count`, latest error).
- Orchestration truth stays in the `metasteer_teams_*` tools and team records. Do not duplicate the same task on the official board; official creations and completions write back automatically.

Projection namespaces remain separate: official DSH uses the `agentTeam` projection and `team/mode` / `team/task` events, and Metasteer registers neither, so both sides can run side by side.
