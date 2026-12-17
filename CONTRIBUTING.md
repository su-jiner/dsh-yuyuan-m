# Contributing

[English](CONTRIBUTING.md) · [简体中文](CONTRIBUTING.zh-CN.md)

This repository is the Metasteer Host plugin codebase. Primary development lives on GitHub: <https://github.com/su-jiner/dsh-yuyuan-m>; the Chinese-first internal mirror is on GitX: <https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin>. GitHub README, issue/PR templates, and workflows are English-first; GitX issue/MR templates and project notes are Chinese-first. Both remotes share the same code, contracts, and release artifacts.

## Ground rules

- Keep changes focused on observable behavior and explain what changed and which login/pairing/install path is affected.
- Never put real credentials, device tokens, or certificate private keys into code, tests, or documentation.
- Update docs with code. README, RELEASE, and installer notes must not keep stale version numbers or old repository URLs.

## Local setup

Use the Node version declared in `package.json` `engines.node` (`^22.19.0` or `>=24`).

```sh
npm ci
npm run build          # tsdown + client bundle verification
npm test               # Vitest
npm run lint           # tsc --noEmit
npm run check:version  # release version consistency
```

Baseline: 22 test files, including one environment-dependent live test skipped by default.

## Repository collaboration and internationalization

- `main` stays releasable. Use short-lived branches: `feat/*`, `fix/*`, `device/*`, `docs/*`, `chore/*`, `release/*`, and `hotfix/*`.
- Merge through Pull Requests on GitHub or Merge Requests on GitX. Required governance, typecheck, test, and build gates must pass before merge.
- Follow Conventional Commits (for example `fix(watch): ...`, `docs(repo): ...`); one commit should solve one clear problem.
- Bilingual docs are paired: `README.md`, `CONTRIBUTING.md`, `SECURITY.md`, `SUPPORT.md`, `CODE_OF_CONDUCT.md`, `CHANGELOG.md`, and `RELEASE.md` are English; `*.zh-CN.md` are Simplified Chinese; `docs/governance/*.md` follows the same pattern. Update both files in the same PR/MR.
- Use `.github/` English-first templates and English labels on GitHub; use `.gitlab/` Chinese-first templates and Chinese labels (`缺陷`, `功能`, `设备适配`, `文档`, `待分诊`) on GitX. Include platform, version, reproduction steps, and redacted evidence.
- See [docs/governance/BRANCHING.md](docs/governance/BRANCHING.md) and [docs/governance/I18N.md](docs/governance/I18N.md) for details; run `node scripts/check-repo-governance.mjs` before submitting.

## Code and comment conventions

These conventions draw on GB/T 8567-2006 (software documentation), GB/T 25000.51-2016 (understandability and maintainability), the ISO/IEC 25010 maintainability model, the Google TypeScript Style Guide, and Node.js/OWASP security practices. Apply the following in order; do not add comments for the sake of adding comments.

1. **Module headers state responsibility and boundaries.** The first paragraph of every `src/**/*.ts(x)` file uses one or two sentences to explain what the file does and does not do. Keep protocol names, error codes, and field names in English.
2. **Public exports get JSDoc.** Exported functions, classes, and interfaces must describe parameter meanings, return values, and thrown errors; any side effects (writing files, spawning processes, mutating global state) get their own sentence.
3. **Comments explain “why”, not “what”.** Record past pitfalls, compatibility compromises, security boundaries, and performance trade-offs — for example “do not use `sort` here; the session cap is only a few dozen” or “older versions leave device-revocation tombstones; clean them during upgrade”. Do not add noise such as `// loop through array`.
4. **Security comments state the threat model.** For authentication, cookies/CSRF, path traversal, symlinks, download verification, and child-process arguments, say what an attacker controls, whether failure denies or falls back, and why internal paths or tokens cannot leak into error responses or logs.
5. **Keep a natural tone.** Write like a normal developer talking in short sentences; technical English terms may stay inside Chinese text. Avoid template phrasing such as “this module aims to…” or “by means of…”. Keep large mixed-language paragraphs out of the same file.
6. **Deleting stale comments matters more than adding new ones.** Update comments in the same function when logic changes; remove comments for deleted features instead of leaving archaeology, unless the history explains a compatibility constraint.
7. **Performance changes need evidence.** Check call frequency and data-structure complexity before optimizing hot paths; lock edge cases with unit tests (see `tests/rate-limiter.test.ts`).

## Pre-submit checklist

1. `npm run check:version` passes.
2. `npm test` passes.
3. Changes touching mobile layout, pairing, or the gateway include a reproducible verification step.
4. Changes touching release packaging run `npm pack` and `sh installer/build-release.sh` and confirm all four artifacts are produced.

## Release

Version numbers, tags, and release archives must match. See [RELEASE.md](RELEASE.md) for the release flow and [installer/README-INSTALL.md](installer/README-INSTALL.md) for installer details.

Public download mirror: <https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin>

## License

By contributing, you agree that your contributions are released under AGPL-3.0-only; see [LICENSE](LICENSE).
