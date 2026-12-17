# Changelog

[简体中文](CHANGELOG.zh-CN.md) · English

## 0.0.1 — 2026-12-17

- Initial public release: version line unified at `0.0.1` and published to both GitHub and GitX.
- Unified the DSH slash command as `/yym <request>`, the state/customization directory as `$DSH_HOME/yuyuan-host/`, and the package/CLI name as `dsh-yuyuan-m`.
- LAN, FRP, and account P2P now share one device pairing and access controller. One computer keeps one connection record, prefers LAN, falls back to remote, and switches without overwriting credentials.
- The client asks before adding remote access when it detects a verified FRP entry while on LAN. Confirming stores both remote and LAN origins; starting from remote also keeps the LAN origin.
- Account-service endpoints ship as a binary blob with numeric key shares and are hidden from the UI; after login the client switches to the built-in service address automatically.
- Account login continues to carry full HTTP / WebSocket traffic over the P2P data plane, reducing relay usage while preserving the remote experience.
- Release archives include the Yuyuan chibi mascot `logo.png`; README, installer notes, and release pages use the same mark.
- `cordis.patch.yml` stays additive: official DSH components, including the adaptive directory picker, remain enabled on macOS, Windows, and Linux.
- macOS, Linux, Windows, and universal installer archives plus `SHA256SUMS-0.0.1.txt`, with English-first GitHub docs and Chinese-first GitX docs.
