# Changelog

[简体中文](CHANGELOG.zh-CN.md) · English

## 0.0.1 — 2026-12-18

- Initial public release: version line unified at `0.0.1` and published to both GitHub and GitX.
- Unified the DSH slash command as `/yym <request>`, the state/customization directory as `$DSH_HOME/yuyuan-host/`, and the package/CLI name as `dsh-yuyuan-m`.
- LAN, all five remote channels (Tailscale Funnel, cpolar, cloudflared, self-hosted FRP, origin/managed Caddy), and account P2P share one device pairing and access controller. One computer keeps one connection record, prefers LAN, falls back to remote, and switches without overwriting credentials.
- The unified connection page uses one pairing code, a master switch, and a remote switch that stays locked until the selected channel is configured and ready; the backend enforces the same per-channel checks.
- Account relay implements `chunk-v1`: 512 KiB chunks, 8-chunk ACK window, ordered outbox, and large HTTP / WebSocket frame reassembly, with automatic fallback for older clients. Active sessions renew on activity instead of expiring at a fixed two-hour mark.
- Account-service endpoints and the server runtime ship as a binary blob with numeric key shares and are hidden from the UI; after login the client switches to the built-in service address automatically.
- Account login continues to carry full HTTP / WebSocket traffic over the P2P data plane, reducing relay usage while preserving the remote experience.
- DeepSeek Harness 0.3.x compatibility expanded through 0.3.0-rc.4 surfaces, including universal bridge catalogs, approval display metadata, stream RPC, and official tool surfaces.
- `cordis.patch.yml` stays additive: official DSH components, including the adaptive directory picker, remain enabled on macOS, Windows, and Linux without platform-gated overrides.
- Package manifest declares `icon` and `./icon` (`assets/brand/yuyuan-plugin-icon.png`), so DeepSeek Harness Plugins shows the Yuyuan chibi mark.
- Release archives include the Yuyuan chibi `logo.png`; README, installer notes, screenshots, animated demo, and release pages share the same visual identity.
- Release pages on GitHub and GitX both list GitHub and GitX download links for every asset, including macOS, Linux, Windows, universal archives, `.tgz`, and `SHA256SUMS-0.0.1.txt`.
- Repository charts and Shields badges are generated from GitHub metadata, Releases, and traffic statistics by `scripts/update-repo-stats.mjs`.
- Context statistics and a read-only context intelligence API (`POST /api/metasteer-context/intelligence`) serve paired Metasteer clients only. The DSH-side context page and prompt injection were removed; projections and routes stay in the `metasteerContext*` and `/api/metasteer-context/` namespaces without registering UI, prompts, or tools.
- Context intelligence adds token-budget pressure, prompt-cache prefix stability, tiered working / recall / archival memory, a structured work ledger, duplicate and stale tool-context detection, compression opportunities, and context-health signals with bounded analysis for long sessions.
- MetasteerTeams now coordinates with the official `ctx.get('agentTeams')` shared task board: running teams enable official Team mode, mirror task DAG, subject, description, dependencies, owner, and status with CAS revisions, import official-board tasks, write back official completions, and fall back silently on older DSH builds.
- Added the plugin-owned persistent memory bank (`POST /api/metasteer-context/memory`) under `$DSH_HOME/yuyuan-host/memory/`: per-session irreversible hashing, 0600 atomic files, four-network retain / recall / reflect, bi-temporal fact invalidation, Zettelkasten links and note evolution, dense + BM25 + graph + temporal retrieval with RRF and heuristic reranking, Weibull decay governance, secret redaction, `peek` / `drill` reads, and automatic dedupe / observation synthesis / archiving / expiry compaction.
- Context compression advice now includes a `guarded-hybrid` policy that protects code blocks, command lines, error stacks, and precise numeric values from token-level pruning and discounts estimated savings accordingly; it remains advisory only.
- `metasteer_teams_status` now includes a read-only `orchestration` snapshot with health score and signals, ready tasks, critical path, failed/stalled tasks, workload and overload flags, parallel waves, suggested assignments, and a shared blackboard; team protocol item 12 instructs captains to use it as the scheduling cockpit.
- Official Agent Teams bridge now adopts existing official mirror tasks by their `[MetasteerTeams <taskId> · ` marker instead of creating duplicates, and records `pendingTaskIds`, `conflicts`, `lastError`, and `syncCount` surfaced as `official_bridge` diagnostics in status.
