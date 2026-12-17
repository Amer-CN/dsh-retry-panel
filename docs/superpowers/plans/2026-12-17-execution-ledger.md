# DSH 0.3 compatibility execution ledger

- Approved design and implementation plan: `2026-12-17-auto-retry-dsh-030-design.md` and `2026-12-17-auto-retry-0.6.10-compat-plan.md`.
- Isolation: branch `dsh-030-compat`, base `aeaddee`; canonical repository remains linked to desktop. Worktree is under canonical `.worktrees/`, ignored.
- Baseline: `npm test` passed 55 server + 5 version + 17 client tests.
- Ruling: keep both WebServer authentication and explicit owner checks in all handlers — the installed WebServer authenticates any admitted Peer, while these deployment settings operations must not be writable by an authenticated non-owner. A missing Peer fails closed; the cost is that manual direct handler tests must explicitly model an admitted owner.
- Ruling: declare the DSH floor in root `engines.dsh`, not `dsh.engines.dsh` — the installed `dsh-app-boot/src/plugin-compatibility.ts` only reads the root field and uses `includePrerelease:true`. The old nested field is not authoritative; leaving it there would falsely claim compatibility gating.
- Ruling: implement/test in the isolated worktree before integrating the linked canonical code; production profile migration is explicitly authorized but is kept separate from repository commits.
- Release boundary: no push, tag, npm publication or GitHub Release without another explicit user release request.

## Task results

1. Routes/catalog: RED observed (missing auth registration and old catalog dispatch); GREEN after required auth + explicit owner gate and new controller preference. Anonymous/missing Peer returns 401, non-owner returns 403, catalog fallback and error paths covered.
2. Retry code/profile migration: RED observed (new code missing), GREEN after addition. Desktop 13 pi-ai providers + DeepSeek updated via targeted additive edits; installed YAML + official resolver verify all 14 lists have the code exactly once, and removing that code equals every original `normal/999` policy including original backoff and codes.
3. Cold-resume ownership: RED observed (plugin continued an open turn despite the official service), GREEN after skipping open/interrupted cold records when the service exists; terminal SERVER error still continues. Additional RED/GREEN tests cover stale loaded terminal agents, in-flight scan cancellation after disposal, and DSH 0.3 sticky max-tokens success.
4. Target runtime: `npm run test:runtime` passed on DSH 0.3.0-rc.3 with actual WebServer/Connection HTTP (anonymous 401, non-owner 403, hostile Origin 403, owner routes 200, method 405), actual ModelController catalogue builder, official retry executor (off remains off), and installed AssistantStreamAccumulator durable shape. No production credentials, profile or LLM network calls used. Fresh post-commit verification: 67 server + 5 version + 17 client passed; runtime smoke, diff check, node checks and pack dry-run passed.

Ruling: migration used guarded text edits, not a runtime business-service injection — no public tool invokes settings mutations from this session. The installed parser/resolver verified every resulting policy, including the exact original policy equality after removing the added code; an unexpected baseline or count would have stopped migration. These edits did trigger the existing profile watcher, but the canonical source remains 0.6.9 until explicit local integration.

## Review-driven regression checks

- Review findings fell into two incomplete-lifecycle patterns: cancellation must be scoped per injection generation (old async read must stop, replacement scope must run), and success must reset the entire recovery streak (both live state and persistent reconstruction), not merely suppress the next followup.
- Confirmed RED evidence: with the old code, successful in-turn recovery still produced an extra followup; clearing only that followup left the next task blocked (1 versus 2 followups). Persistent history counted three failures instead of one. An injected outer-scoped cancellation flag prevented replacement scanning (1 versus 2 reads).
- Added checks cover all these paths, plus unresolved truncation and different-turn stop negative controls. Installed `AssistantStreamAccumulator` output is also fed into the history boundary check, so the durable event representation is verified against the authoritative runtime, not just a duplicate fixture.
- Not performed: production browser Cookie/IPC UI acceptance, live model requests, whole-host restart, or execution on an actual 0.2.2-rc.2 installation. These remain explicit validation limits; synthetic credentials and in-memory services avoid disrupting the user's running session.
- Local branch commit created with subject `fix: adapt auto-retry to dsh 0.3`; worktree clean. No merge, push, tag or release performed. The canonical linked desktop source remains 0.6.9 until the user chooses integration.
