# Auto-retry transparent package icon

## Intent and approval

The user confirmed on 2026-12-29 that the installed plugin should use the existing transparent blue retry-arrow artwork instead of the dark rounded tile. The approved distribution approach is a new patch release and a Desktop upgrade, not another local edit to the installed package.

## Scope

- Publish `@amer994/dsh-auto-retry@0.6.13`, provided the version remains unused.
- Reuse the existing canonical `icon.svg` byte-for-byte: 700 bytes, SHA-256 `db4fda396a4ba94557fd57c40058f7cde541b56adc69147eceacecba0970f5fe`.
- Keep `icon`, `exports['./icon']` and the npm file list intact. Pin a regression check to the approved asset and prove the old dark asset fails it.
- Preserve all `lib/*`, locales, dependencies, permissions, stable IDs and the settings navigation's current-color line icon.
- Publish code/tag/npm before updating the personal Discover entry to the immutable release code commit. Preserve its existing transparent artwork, every old version and all usage-insights fields.
- Upgrade the currently installed Desktop registry bundle using the native Plugin Manager. Inspect both profiles, but do not add retry to Web, where it is absent.

## Approaches

1. **Versioned package and native Desktop upgrade (confirmed):** durable across reinstalls and consistent with Discover.
2. Local `node_modules` replacement: rejected because the same version reinstall would restore the old asset.
3. Discover-only edit: already done and cannot change installed-package metadata.

## Constraints and acceptance

Use the existing linked worktree at the public 0.6.12 commit. Preserve its old untracked release-design note and both canonical repositories' existing dirty files. Do not reset, stash, clean, force-push or alter authentication. Stop at any publication authentication gate rather than collecting secrets.

Run the 98-test baseline, demonstrate the new asset contract failing against the old icon, then run the full suite, installed-runtime smoke, syntax/whitespace and npm archive checks. Verify published archive SHA-512, icon bytes and unchanged runtime payload; separately verify official index parsing, native installation outcome, profile deltas and, where available, visible rendering. Never equate file or manager checks with observed UI rendering.
