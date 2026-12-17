# Support

[简体中文](SUPPORT.zh-CN.md) · English

## Before opening an issue

1. Read the [README](README.md#quick-start) quick start and troubleshooting sections, and the [RELEASE](RELEASE.md) notes for your version.
2. Search existing GitHub issues and releases to avoid duplicates.
3. Run the built-in diagnostics in the access panel and save a **redacted** report.

## Where to get help

| Topic | Channel |
| --- | --- |
| Bug report / reproducible defect | [GitHub issue form](https://github.com/su-jiner/dsh-yuyuan-m/issues/new/choose) (English-first) |
| Feature or device request | [GitHub issue form](https://github.com/su-jiner/dsh-yuyuan-m/issues/new/choose) or [GitX Chinese tracker](https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin/-/issues) |
| Security vulnerability | Private [GitHub Security Advisory](https://github.com/su-jiner/dsh-yuyuan-m/security/advisories/new) — see [SECURITY.md](SECURITY.md) |
| Documentation or translation fix | Use the documentation issue form or open a PR |
| Internal / Chinese-first coordination | [GitX project](https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin) |

## What to include

- Plugin version (`package.json` or the DSH plugin page), DeepSeek Harness version, Node.js version.
- Host OS/architecture and client platform/build number.
- Connection channel: LAN, Tailscale Funnel, cpolar, cloudflared, self-hosted FRP, reverse proxy, Caddy, or account P2P.
- Smallest reproducible steps, expected result, actual result, and redacted logs/screenshots.
- Whether official DSH plugins (especially the adaptive directory picker) are enabled, and whether the issue reproduces with third-party plugins disabled.

## What not to send

Never post device tokens, pairing secrets, cookies, private keys, TLS certificates, or personal absolute paths. Redact LAN IPs and hostnames if you consider them private.

## Response expectations

This is a community-maintained project; responses are best effort. Security reports are prioritized per [SECURITY.md](SECURITY.md). Issues without reproduction steps or version information may be labeled `needs-triage` and closed if they cannot be reproduced.
