# Staff Access feedback implementation plan

> **For agentic workers** Use superpowers:executing-plans for this approved sequence.

**Goal** Keep each correction, rejection and verification result available for its own lifetime.

**Architecture** Keep control and draft notices with the mounted editor owners, roster evidence with its scope and verification with the mutation. Reconcile returned accounts against the retained baseline on each accepted roster.

**Tech stack** Browser JavaScript, Node, Playwright Chromium, .NET 10 and SQL Server 2022.

**Spec** [December 15 ownership and transition contract](../specs/2026-12-14-staff-validation-design.md)

## Global constraints

Stay on PR #591. Preserve draft admission, request currency, optimistic concurrency, cleanup receipts, disclosure, native validation and shell announcements. No manual full qualification or deployment.

## Review Focus

- Two rows and Add submit in either order. Each invalid field keeps its help and unique description.
- A later correction on a still-invalid field survives an earlier discard decision.
- A rejected identity changes or is retried while a different editor and a failed read still need feedback.
- Verification fails during a lock or a scope transition. Current guidance stays accessible without stale details or additional writes.
- Retained and discarded accounts return. Only the current roster and the retained version determine recovery.

### Task 1: Freeze and implement the feedback contract

- [ ] Independently add B1–B4 journeys in `tests/staff_navigation_drafts_ui.test.js` and browser checks in `tests/browser/settings-accessibility.cjs`. Check actual descriptions, focus, locks, recovery, writes and versions.
- [ ] Run the new cases against `92bcf0a2`. Confirm an observable failure in each family and commit the tests separately with the approved design.
- [ ] In `src/Asap.Web/Frontend/staff/js/settings.js` track corrections per control and snapshot them per read. Retire only the resolved or retired owner. Keep roster evidence, rejections and transient actions independent.
- [ ] Expose locked review details outside the inert form in `src/Asap.Web/Frontend/staff/index.html`. Reconcile retained conflicts and discard messages on roster acceptance.
- [ ] Rerun the focused cases, then `npm test` and the complete Settings accessibility and Staff presentation browser fixtures. Require no failures or skipped cases. Check both diffs and commit the implementation.

## Functional checkpoint

Obtain independent adversarial review of the branch. Reproduce and resolve substantive findings within this mechanism. Verify the candidate, push to PR #591, and record the exact SHA, matrix, review disposition and verification limits for the next closure audit.
