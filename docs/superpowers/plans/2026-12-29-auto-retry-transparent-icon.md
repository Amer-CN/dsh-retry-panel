# Auto-retry Transparent Icon Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `executing-plans` to implement this plan task-by-task. Steps use checkbox syntax for tracking.

**Goal:** Ship the already-confirmed transparent retry icon in npm 0.6.13 and the installed Desktop bundle.

**Architecture:** Keep the existing Cordis package and runtime code unchanged. Replace only its package icon, strengthen its existing metadata test and distribute an ordinary patch release. Update the independent collection only after public code is readable, then use the native manager for the installed registry bundle.

**Tech Stack:** Node.js tests, SVG, Git/GitHub/npm, DSH 0.4.0-rc.1 native plugin manager and official market-index parser.

**Spec:** `../specs/2026-12-29-auto-retry-transparent-icon-design.md`

## Global Constraints

- Exact package `@amer994/dsh-auto-retry`, version `0.6.13`, tag `v0.6.13`.
- `engines.dsh >=0.2.2-rc.2`, dependencies, permissions, locales and `lib/*` remain unchanged.
- Artwork SHA-256 `db4fda396a4ba94557fd57c40058f7cde541b56adc69147eceacecba0970f5fe`; existing Discover icon must remain identical.
- Preserve canonical dirty files, the old untracked worktree note, all backups and both profiles except the authorized Desktop retry upgrade.
- Never request/read/forward OTP or token values. Stop if npm requires interactive authentication.

## Review Focus

- Old dark icon silently returning: pin the approved SVG hash in the existing metadata test and prove RED against 0.6.12.
- SVG absent or altered in npm: extract the actual packed archive and compare exact bytes; retain `icon` and export fallback.
- Unrelated runtime or collection fields changing: compare runtime hashes with 0.6.12 and remove only the new index version in an in-memory semantic equality check.
- Active-profile install not applied: require native result `application=applied`, then verify registry dependency, lock, workspace declaration, package metadata and manager state.
- Mistaking installation for rendering: verify the existing UI when accessible and explicitly report an unobserved render otherwise.

---

### Task 1: Release candidate

**Files:** `icon.svg`, `package.json`, `tests/client.test.mjs`, `README.md`, `AGENTS.md`, `docs/releases/v0.6.13.md` and these design/plan documents.

**Interfaces:** Consumes public base `4026bd726e5382e9e75b7d7481379792abc06011` and the confirmed canonical SVG. Produces one reviewed code commit and a local npm archive with recorded SHA-512.

- [ ] Save canonical/worktree/profile fingerprints; confirm the 0.6.13 version and tag are unused.
- [x] Run baseline `npm test`: 73 server + 5 version + 20 client tests.
- [ ] Change the existing package-icon contract to require 36x36, no background tile and the approved normalized SVG hash. Run client tests against the old SVG: one expected failure.
- [ ] Copy the approved SVG without modifying its canonical source, bump only the manifest version, and update release facts/docs (not historical test claims).
- [ ] Run `npm test`, `npm run test:runtime`, `node --check lib/index.js`, `node --check lib/client.js`, `git diff --check` and `npm pack`; inspect archived manifest/icon/locales/runtime.
- [ ] Have an independent reviewer inspect the exact diff and gates; stage only the explicit task paths and commit.

### Task 2: Public distribution

**Files:** separate collection checkout `plugin-market.json`; local release artifacts outside the tracked source.

**Interfaces:** Consumes reviewed immutable code commit. Produces public GitHub/tag/npm and collection commit with verified archive and code identity.

- [ ] Recheck public main/tag/version. Push only reviewed code SHA to main and create/push annotated `v0.6.13`; create its GitHub Release from the reviewed release notes.
- [ ] Publish the inspected archive with explicit official registry, package scope and `latest`; if authentication fails, stop publication-dependent steps.
- [ ] Download official npm archive, verify registry integrity, exact icon and runtime equality to the inspected archive.
- [ ] Fetch the latest collection into an isolated checkout; prepend exactly one new retry version pinned to the release code SHA. Keep icon and every other field unchanged.
- [ ] Run official DSH market-index parsing and semantic-preservation checks; commit/push only the index; read its original public Raw URL back.

### Task 3: Installation and closeout

**Files:** manager-owned Desktop profile files; update local knowledge only after verified installation.

**Interfaces:** Consumes published registry package. Produces applied native Desktop installation and an evidence record that distinguishes runtime metadata from visible rendering.

- [ ] Back up both profile declaration/lock/workspace/config files and relevant installed-package fingerprints without exposing secrets.
- [ ] Use the installed Plugins UI's version-update action for the exact published registry version (native `pluginManager.updateBundle`). An install action is not an in-place update. Honor the manager result and stop at any unapproved build or compatibility gate.
- [ ] Compare Desktop profile deltas, registry/package icon and runtime state; verify Web remains unchanged and retry remains absent there.
- [ ] Observe the existing UI if safely available, without taking over an unrelated user view; otherwise state the render boundary.
- [ ] Preserve canonical dirty work and old untracked material, update relevant handoff facts, record release SHAs/artifact integrity/backups and close the Timeline only after gates are resolved.
