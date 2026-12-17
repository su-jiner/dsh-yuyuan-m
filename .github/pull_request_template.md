## Summary

<!-- What changed, and why? Keep the first paragraph short and concrete. English is preferred; 中文说明也可以。 -->

## Type of change

- [ ] Bug fix
- [ ] Feature / capability
- [ ] Device or platform adaptation
- [ ] Installer / packaging / release
- [ ] Documentation / governance / CI
- [ ] Refactor or performance
- [ ] Security hardening

## Scope

<!-- List the user-visible surfaces touched: Host plugin runtime, gateway, web panel, installer, iOS/watchOS bridge, Android/Wear OS, HarmonyOS, docs, CI. -->

## Verification

<!-- Paste exact commands and results. Include screenshots or recordings for UI changes. -->

- [ ] `npm run typecheck`
- [ ] `npm test`
- [ ] `npm run build`
- [ ] `npm run check:version` (when version or release files change)
- [ ] Manual pairing / connection check on the affected platforms

Tested platforms:

| Platform | Version | Result |
| --- | --- | --- |
|  |  |  |

## Compatibility and security

- [ ] Works alongside official DeepSeek Harness plugins; `cordis.patch.yml` does not disable official components.
- [ ] No credentials, device tokens, cookies, private keys, or personal absolute paths are committed or logged.
- [ ] Installer changes were checked on macOS, Windows, and Linux (or explain why not applicable).
- [ ] Public protocol or data-directory changes remain backward compatible, or migration is documented.

## Documentation and i18n

- [ ] User-facing docs updated in both English and Simplified Chinese where behavior changed.
- [ ] GitHub-facing templates/docs stay English-first; GitX-facing templates/docs stay Chinese-first.
- [ ] `CHANGELOG.md` / `RELEASE.md` updated when the change affects a release.

## Linked issue

<!-- Closes #... / Refs #... -->
