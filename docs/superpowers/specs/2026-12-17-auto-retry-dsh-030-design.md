# dsh-auto-retry 0.6.10 — DSH 0.3.0-rc.3 compatibility design

## Intent

Adapt the linked desktop plugin to the currently running DSH `0.3.0-rc.3`, after the read-only compatibility audit found several 0.3 API and policy changes. Preserve the official request retry executor and the plugin's existing user-selected retry settings while restoring the affected UI routes and keeping startup recovery single-owner.

## Goals

- Make the plugin's `/api/auto-retry/{apply,catalog,version}` routes use the authenticated WebServer contract.
- Source the provider/model catalogue from the 0.3 model controller, retaining a compatibility fallback for the declared lower bound `0.2.2-rc.2`.
- Include `INVALID_TOOL_ARGUMENTS` in the plugin's built-in retry presets; this code is safe to retry because the failed tool call has not executed.
- Append `INVALID_TOOL_ARGUMENTS` to each existing explicit desktop provider allowlist without changing its budget, backoff, or other error codes.
- When the official `session-auto-resume` service is present, let it own cold recovery for open/interrupted turns; keep this plugin's cold scan for eligible terminal errors. Preserve prior behavior when the official service is absent.
- Keep the existing user-facing settings and retry behavior otherwise unchanged.

## Non-goals

- Do not replace or wrap the official `dsh-llm-retry` executor.
- Do not add a new statistics dashboard, offline network hold, persistent breaker, or third-party dependency.
- Do not change retry budgets/backoff or provider ordering during the desktop policy migration.
- Do not publish to GitHub or npm without a separate explicit release request.

## Approaches considered

1. **Preserve the old Connection rejection shim and feature-detect both APIs.** Rejected per the user's choice: it retains a legacy branch around a route API removed since `0.2.2-rc.2` and makes the security boundary depend on a removed method.
2. **Raise the minimum DSH version and use the authenticated WebRoute contract, with a model-catalog fallback for the intermediate `0.2.2-rc.2` line.** Selected: minimum becomes `>=0.2.2-rc.2`; all registered routes declare `auth: 'required'`; current 0.3 uses `modelController.catalog()`, while the pre-migration `sessionController.modelCatalog()` remains a guarded fallback.
3. **Disable all plugin cold scanning and rely entirely on official session auto-resume.** Rejected: official recovery concerns restart-interrupted marked Sessions, while this plugin also recovers eligible terminal model errors. The plugin will skip only open/interrupted cold records when the official service is mounted.

## Constraints and decisions

- Runtime behavior is verified against the installed DSH `0.3.0-rc.3`, not a package copy under a profile.
- This is a linked Host plugin with no build step; `lib/index.js` is the shipped Host artifact.
- Preserve same-origin authentication: `/api/auto-retry/*` must not become anonymous.
- User-approved desktop migration is additive: append only `INVALID_TOOL_ARGUMENTS` to each existing retry list in the 13 `llm-pi-ai` providers and the `llm-deepseek` provider. Leave every other setting byte-for-byte/semantically unchanged.
- All code changes follow RED/GREEN tests. Isolated route tests can verify registration and handler behavior; a real authenticated browser round trip remains a separate runtime acceptance check.
- Implementation is isolated on branch `dsh-030-compat`; production profile migration is authorized separately and preserves pre-existing retry fields.

## Design

- Host routes are registered with WebServer `auth: 'required'`; delete direct calls to `connection.requestRejection()`. Each handler requires an owner Peer after admission (missing Peer 401, non-owner 403).
- `/catalog` prefers `ctx.get('modelController')?.catalog()`; if absent on the declared older supported release, fall back to `ctx.get('sessionController')?.modelCatalog()`.
- Add `INVALID_TOOL_ARGUMENTS` to `RETRYABLE_CODES`, which also adds it to the persistent transient preset while continuing to exclude `QUOTA` there.
- Desktop's explicit provider lists receive one additive code through guarded, literal targeted edits after checking all 14 lists. Reparse with the installation's YAML parser and retry resolver; removing only the new code must reproduce every pre-existing policy field.
- In the cold scan, classify an open turn or an `interrupted` last turn separately. If `ctx.get('sessionAutoResume')` exists, leave that interruption to the official service; continue scanning ended, retryable errors. Keep the 10-minute freshness window and five-session cap.

## Acceptance

- Unit tests prove all route registrations require authentication and test catalogue lookup via both the 0.3 controller and the compatibility fallback.
- A regression test proves `INVALID_TOOL_ARGUMENTS` is eligible under normal/long/always policy, while the persistent preset still excludes `QUOTA`.
- Cold-scan tests prove an active official resume service suppresses only open/interrupted recovery, not terminal retryable errors; with the service absent, legacy scan behavior remains.
- A desktop migration check proves 14 explicit provider allowlists gained only `INVALID_TOOL_ARGUMENTS`, preserving budgets, backoff, and every other setting.
- Full `npm test` passes. Before any release: independent review, clean working tree, verify supported-version declaration, and run a real authenticated route/catalog smoke check where possible.
