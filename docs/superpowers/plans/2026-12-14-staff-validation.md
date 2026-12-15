# Staff Access validation implementation plan

> **For agentic workers** Use superpowers:executing-plans for the approved sequence.

**Goal** Keep field corrections available through independent roster feedback and authorized draft reset.

**Architecture** Keep the two existing feedback owners. Use the actual invalid control, the validation captured at read start and the accepted values to decide when a correction expires.

**Tech stack** Browser JavaScript, Node, Playwright Chromium, .NET 10 and SQL Server 2022.

**Spec** [Approved contract](../specs/2026-12-14-staff-validation-design.md)

## Global constraints

Stay on PR #591. Independent tests precede product edits. No manual qualification, disposable acceptance or deployment.

## Review focus

Check repeated invalid submissions, role changes with no eligible library, option repopulation, same-account correction during Reload and recovery with competing edits.

## Task 1. Freeze the tests

- [ ] Review the independent additions to `tests/staff_navigation_drafts_ui.test.js` and `tests/browser/settings-accessibility.cjs`.
- [ ] Run `node tests/staff_navigation_drafts_ui.test.js 'Staff Access acceptance'` and each Chromium reproduction on ee1d8383. Record passing boundaries and both failures. Commit the tests separately.

## Task 2. Correct field ownership

- [ ] In `src/Asap.Web/Frontend/staff/index.html` and `js/settings.js`, keep the correction live alongside roster errors. Associate and focus the same control. Check role changes, option replacement, correction, closure and removal.
- [ ] Pass the validation captured by each read through `renderStaffUsers` to row acceptance. Retire superseded guidance and check the accepted values. Preserve draft and mutation guards.
- [ ] Rerun the frozen cases and check intentional creation, valid replacements, removals and incomplete recovery. Commit when green.

## Task 3. Reconcile and verify

- [ ] Trace the reentry route in `tests/browser/staff-presentation.cjs`. Require visible, ready Settings before fixture cleanup. Verify both messages and their retirement in the native zoom workflow in `tests/browser/settings-accessibility.cjs`.
- [ ] Run both complete browser files via the Release test harness, the relevant Settings and navigation suites and `git diff --check`. Commit fixture changes.
- [ ] Obtain a fresh adversarial review with distinct probes. Apply the review stop rule before any further correction. Verify the exact candidate, push once and update the open PR with evidence and limits.
