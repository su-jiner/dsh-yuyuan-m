# Branching, Review, and Release Model

[简体中文](BRANCHING.zh-CN.md) · English

This document is the default workflow for the `dsh-yuyuan-m` Host plugin repository. Both remotes share the same code, pairs of bilingual docs, and release artifacts:

- GitHub (public, English-first): <https://github.com/su-jiner/dsh-yuyuan-m>
- GitX (internal mirror, Chinese-first): <https://gitx.cn.xyaax.com/metasteer/metasteer-host-plugin>

## 1. Long-lived branches

- `main` is the only long-lived branch. It must stay releasable at every commit.
- Direct pushes to `main` are not allowed. Changes land through a Pull Request on GitHub or a Merge Request on GitX after required checks pass.
- Force pushes and branch deletion on `main` are disabled.

We intentionally do not keep a permanent `develop` branch: keeping a single releasable trunk makes the Host plugin easier to verify across macOS, Windows, Linux, iOS, and watch bridges.

## 2. Short-lived work branches

Create a branch from the latest `main` and open the PR/MR back to `main` as soon as possible:

| Prefix | Use for | Example |
| --- | --- | --- |
| `feat/<scope>` | New user-visible capability | `feat/watch-voice-input` |
| `fix/<scope>` | Reproducible defect fix | `fix/frp-reconnect-backoff` |
| `device/<platform>` | Platform or wearable adaptation | `device/harmonyos-watch-api10` |
| `docs/<scope>` | Documentation and repository governance | `docs/bilingual-repo-standard` |
| `chore/<scope>` | Dependencies, build scripts, tooling | `chore/dependabot-groups` |
| `release/vX.Y.Z` | Version bump and release preparation | `release/v0.4.5` |
| `hotfix/vX.Y.Z` | Urgent production fix on top of a release tag | `hotfix/v0.4.5` |

Rules for branch names:

- Use lowercase ASCII letters, digits, and hyphens; keep the scope short.
- Do not mix unrelated changes in one branch.
- Rebase or merge `main` into the work branch regularly; the final PR/MR must be conflict-free.

## 3. Commit messages

Use Conventional Commits with a short imperative subject:

```text
feat(watch): show account avatar and synced theme on watchOS
fix(host): keep official directory picker enabled in cordis.patch.yml
docs(repo): add bilingual governance and CI checks
```

Recommended types: `feat`, `fix`, `docs`, `chore`, `refactor`, `perf`, `test`, `ci`, `build`, `release`.
One commit should solve one clear problem. Release commits must keep `package.json`, `package-lock.json`, `CHANGELOG.md`, `README.md`, and `RELEASE.md` versions consistent.

## 4. Pull Request and Merge Request gates

Both platforms use the same review contract, expressed in the local language of each template:

- GitHub: `.github/pull_request_template.md` and `.github/ISSUE_TEMPLATE/*`.
- GitX: `.gitlab/merge_request_templates/Default.md` and `.gitlab/issue_templates/*`.

Required checks on GitHub (`.github/workflows/ci.yml`):

1. `repo-governance` — runs `node scripts/check-repo-governance.mjs` and validates installer shell syntax.
2. `typecheck-test` — runs `npm run typecheck` and `npm test` on Node 22 and Node 24.
3. `build-package` — runs `npm run check:version`, `npm run build`, `npm pack --dry-run --ignore-scripts`, and installer checks.

Required checks on GitX (`.gitlab-ci.yml`):

1. `repo_governance` — governance check, conflict markers, and installer syntax.
2. `node_typecheck` — dependency install and TypeScript check.
3. `unit_test` — Vitest unit and contract tests.
4. `build_package` — build and package dry-run.

Review rules:

- At least one CODEOWNERS approval from `@su-jiner` / `@Sujiner` is required.
- UI or device-adaptation changes must include screenshots or recordings from the affected platform and note any platform that was not tested.
- Changes to `cordis.patch.yml`, installers, authentication, origin checks, or download verification require explicit security notes.
- Do not commit credentials, device tokens, cookies, private keys, or personal absolute paths.

## 5. Release flow

1. Cut `release/vX.Y.Z` from `main`; update the version in `package.json`, `package-lock.json`, `README.md`, `CHANGELOG.md`, and `RELEASE.md` (plus the Chinese paired docs where the version is mentioned).
2. Run locally:
   ```sh
   npm ci
   npm run typecheck
   npm test
   npm run build
   npm run check:version
   npm pack
   sh installer/build-release.sh
   ```
3. Merge the release PR/MR into `main`.
4. Create and push an annotated tag `vX.Y.Z` on the release commit.
5. `.github/workflows/release.yml` verifies the tag against `package.json`, rebuilds the four platform archives, writes `SHA256SUMS-vX.Y.Z.txt`, and publishes a GitHub Release.
6. On GitX, a matching `vX.Y.Z` tag triggers the `release_artifacts` job, which verifies the version, builds the archives and checksums, and publishes a GitLab Release.

Hotfixes follow the same flow from a `hotfix/vX.Y.Z` branch, with the patch version increased.

## 6. Issues and triage

- GitHub uses English-first forms with labels `bug`, `enhancement`, `device`, `documentation`, `needs-triage`, `dependencies`, and `ci`.
- GitX uses Chinese-first templates with labels `缺陷`, `功能`, `设备适配`, `文档`, and `待分诊`.
- Security reports must go through GitHub Security Advisories (see [SECURITY.md](../../SECURITY.md)), never through a public issue.
- Every bug report should include plugin version, Host OS, client platform, connection channel, steps to reproduce, expected/actual behavior, and redacted logs.

## 7. Repository metadata and automation

- GitHub repository description is English-first; topics describe the plugin, supported desktop/mobile platforms, and transports.
- GitX project description and issue/MR templates are Chinese-first.
- Dependabot updates npm dependencies and GitHub Actions monthly in grouped PRs; dependency PRs still need the same CI gates.
- `node scripts/check-repo-governance.mjs` must pass locally before opening a PR/MR. It is safe to run on macOS, Windows, and Linux.
