# Settings operations implementation plan

> **For agentic workers** Follow the approved sequence using Superpowers test-driven development and independent review.

**Goal** Give an explicit destructive read one owner and one point at which it may consume edits.

**Architecture** Keep the current reentry, field feedback and mutation recovery owners. Main's simple independent roster read works for background visits but cannot authorize a coordinated discard. Stage validated configuration, catalog and any required roster under the same request, then apply them synchronously.

**Tech stack** Browser JavaScript, Node 24, Playwright Chromium and disposable .NET 10 with SQL Server 2022.

**Spec** [#588](https://github.com/clcdpc/asap-pocketbase/issues/588), the approved PR #591 simplification and [Staff Access feedback](../specs/2026-12-14-staff-validation-design.md). The coordinated acceptance below supersedes partial completion.

## Global constraints

Keep the existing branch, APIs, permissions, actor and scope checks, optimistic versions, explicit consent, independent corrections and cleanup receipts. Preserve recovery without replay. Run only settings-lifecycle for disposable acceptance.

## Review focus

- A draft goes clean and is recreated with identical values before a delayed response.
- Unchanged roster data leaves a valid decision open while a changed target needs new approval.
- An absent account returns while an independent validation remains.
- Session verification fails or replaces the actor before a write leaves the browser.
- A user moves focus or cancels at either read barrier while recovery remains outstanding.

### Task 1. Pin the operation boundaries

- [ ] In `tests/staff_navigation_drafts_ui.test.js` reproduce all four audit findings with controlled GETs. Run the targeted journeys on 79f19d18 and verify the lost replacement, dismissed decision, stale warning and false uncertainty.
- [ ] Revise `tests/acceptance/helpers/settings-lifecycle-model.cjs`, `tests/acceptance/suites/settings-lifecycle.cjs`, `tests/acceptance/helpers/settings-reentry.cjs` and `tests/browser/settings-accessibility.cjs`. Replace overlapping edits, cancellations, confirmations and writes with checks of blocked actions, explicit interruption, preserved versions, retry, focus and accessible progress. Keep automatic refresh editable.

### Task 2. Simplify the controller

- [ ] In `src/Asap.Web/Frontend/staff/js/settings.js` use the existing read owner for global and roster-only admission. Expose Cancel loading in `staff/index.html`. Retire partial results, separate read focus tokens and cross-request verification flags. Reuse roster validation and acceptance for independent reads.
- [ ] Track live edits in `staff/js/draft-scope.js`. Compare only relevant draft lifetimes and target state for confirmation. Retire account facts on authoritative evidence. Use the HTTP dispatch callback for all writes.
- [ ] Run `node tests/staff_navigation_drafts_ui.test.js "Settings exploration"` and `node tests/settings_staff_access.test.js`. Verify current request counts, payloads, focus and recovery, then commit passing changes.

### Task 3. Verify and publish

- [ ] Obtain independent simplification review and challenge the five boundaries above. Address confirmed findings and recheck the exact head.
- [ ] Run `npm test`, affected Chromium workflows, runner contracts and `./scripts/review/Invoke-AsapReview.ps1 -Commit HEAD -Suite settings-lifecycle`. Check results, identities and cleanup. Check both diffs against origin/main and 79f19d18.
- [ ] Push the candidate, update PR #591 with current evidence, verify the remote head and record hosted status. Keep broader disposable qualification pending approval.
