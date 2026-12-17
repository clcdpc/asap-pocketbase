# Settings lifecycle implementation plan

> **For agentic workers** Follow the approved execution order below with independent test authors and final review.

**Goal** Discover and reproduce failures across Settings, Staff Access and navigation before functional audit.

**Architecture** Exercise the shipped shell with controlled reads in Node and a smaller set of Chromium journeys against disposable SQL. Keep the expectation model in tests. Keep production decisions with the existing draft, read and feedback owners.

**Tech stack** Node 24, Playwright, WSLC, SQL Server 2022 and .NET 10.

**Spec** [Ownership and transitions](../specs/2026-12-14-staff-validation-design.md) and [#588](https://github.com/clcdpc/asap-pocketbase/issues/588).

## Global constraints

Use PR #591 and the existing launcher. Keep guards, concurrency, mutation locks, session checks, cleanup evidence and hosted qualification policy intact. No server or schema changes, live providers, deployment or full qualification.

## Review focus

- A second editor remains dirty when one reverts. Only authorized edits can be consumed.
- Roster failure after configuration acceptance must be apparent on Patron, including by keyboard.
- A later read, scope or actor owns its own result and feedback.
- A committed or uncertain mutation remains locked through incomplete evidence.
- Same-name editors retain distinguishable corrections and rejections in either order.

### Task 1: Freeze independent regressions

- [ ] Pin the suite IDs and write flags in `tests/acceptance/runner.test.cjs`. Verify missing registration with `node --test --test-name-pattern "registered suites match" tests/acceptance/runner.test.cjs`.
- [ ] Register `settings-lifecycle.cjs` in `tests/acceptance/suites/registry.json`. Exercise the five original cases in `helpers/settings-reentry.cjs`, B1–B4 and the four findings in the suite. Check actual requests, persisted versions, focus and accessible feedback.
- [ ] Drive `helpers/settings-lifecycle-model.cjs` from `tests/staff_navigation_drafts_ui.test.js`. Run `node tests/staff_navigation_drafts_ui.test.js "Settings exploration"`. Classify each discrepancy and check all five review risks.
- [ ] Pass the registry check and commit tests separately. Run `./scripts/review/Invoke-AsapReview.ps1 -Commit 370ea963de6dd42ab8a80b849e616cfe73fe0e83 -Suite settings-lifecycle`. Verify four behavioral failures and record both identities.

### Task 2: Reconcile independently owned results

- [ ] In `src/Asap.Web/Frontend/staff/js/settings.js` check remaining edits at roster acceptance, including full reversion and protected peers. Check the next Save version in the exploration run.
- [ ] Reconcile both read outcomes in `load` and restore focus when the footer disappears. Verify failure, partial, newer edit and success paths without stealing focus.
- [ ] Label validation using all applicable owners. Check both orders and retirement without disturbing unrelated notices.
- [ ] Replay exploration after each change, reduce new failures and commit passing candidates. Run the same launcher with `-Commit HEAD` and check actual SQL and Chromium outcomes.

### Task 3: Challenge and verify the final tree

- [ ] Reverse each correction separately in temporary test inputs. Require four targeted failures and a clean replay.
- [ ] Run `npm test`, the launcher and runner contracts, complete Settings accessibility and staff presentation browser tests, the targeted launcher and `git diff --check origin/main`. Verify receipts and cleanup.
- [ ] Obtain fresh independent adversarial review from `7a68aeed` through the exact candidate. Reproduce and correct substantive findings and repeat verification and independent review after changes. Push the verified head and report evidence and limits on PR #591.
