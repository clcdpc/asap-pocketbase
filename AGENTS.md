# ASAP Repository Instructions

## Scope and simplicity

The shipped application is the .NET 10 / ASP.NET Core 10 solution under
`src/`, `database/`, and `tests/`. Implement the smallest straightforward
change that satisfies the current requirement and matches the surrounding
code. Keep ownership boundaries clear; avoid speculative abstractions,
compatibility layers, generalized infrastructure, and unrelated cleanup.

Prefer eliminating unnecessary states and conflicting interactions over adding
special cases to reconcile them. When repeated corrections introduce regressions
in the same mechanism, reassess its design and consider simpler ownership,
serialization or removal of unnecessary concurrency. Obtain approval before
changing established user-visible behavior. Do not preserve complexity merely
because it already exists. Fix defect families at their common cause; inspect
shared callers, equivalent paths and passing boundaries. Keep the approved
scope stable; apply the review and closure rules below.

Read the directly relevant current source and contract before editing. Preserve
existing user changes. Use `rg`/`rg --files` for discovery, `apply_patch` for
manual edits, and focused tests scaled to the behavioral risk.

In C#, always use braces for control-flow blocks, even for one statement. Keep
nesting minimal with guard clauses and small helpers when that makes the path
clearer. Make cancellation explicit across async boundaries: thread the
`CancellationToken` through calls, honor it promptly, and do not swallow or
misreport cancellation as an ordinary failure.

## Implementation and delivery

- For new implementation work, fetch the current remote `main` and create a
  short-lived branch from its tip. Never implement directly on `main`. Use
  `codex/i<issue-number>-<short-description>` for issue work, using the primary
  issue number for a batch. Use `codex/<short-description>` for unnumbered work.
  Continue follow-ups on the existing branch and PR without renaming either.
- Read the linked issues and approved decisions. For substantive work, map
  requirements and prohibited outcomes to evidence. Resolve material conflicts
  before changing the affected behavior.
- Handle batches sequentially in one implementation checkout and one PR unless
  directed otherwise. Follow the requested or dependency order. Verify affected
  paths as you go and interactions across the batch before delivery. Use parallel
  implementation agents or additional implementation worktrees only on explicit
  request. Preserve the independent review and hosted CI requirements below.
- Review the combined diff, correct defects and verify the final result. Commit
  and push the work, then open or update the PR against `main` by default.
  Report what was verified, skipped or blocked. Leave the PR open. Merge,
  close issues, tag, publish or deploy only with explicit authorization.

## Repository ownership

- `src/Asap.Web` owns the HTTP host, Entra authentication, authorization,
  feature services, JSON APIs, Hangfire registration, and static frontend
  delivery.
- `src/Asap.Web/Frontend` is tracked browser source. MSBuild copies it to the
  ignored generated `wwwroot` directory during build, publish, and F5.
- `database/Asap.Database` is the source of truth for the SQL Server 2022
  `Sql160` DACPAC and the `[asap]` schema. Hangfire owns `[HangFire]`.
- `tests/Asap.Tests` owns backend, SQL, and browser-fixture
  behavior. Retained Node tests cover shipped frontend contracts; Node/npm are
  development and CI tooling only.

## Data access and configuration

Use direct EF Core for ordinary aggregates and existing feature services. Use
selective ADO.NET and parameterized raw SQL where the feature boundary
already requires reporting, queue, reconciliation, or operational recovery.
Keep authorization, scope predicates, transactions, constraints, rowversion
checks, and outbox/event writes in the owning data/service layer. Do not use
in-memory or SQLite stand-ins for SQL behavior that needs real SQL Server.

The DACPAC owns schema changes. Only current schema 13 is supported. Older
pre-production schemas fail explicitly; never automatically reset a configured
database. Deliberate future upgrades belong in the DACPAC.

PocketBase was an internal proof of concept, never production, with no data to
migrate. Its migration implementation, historical compatibility, and frozen
source contracts are retired. Git history is the archive. Current native SQL
request links and durable hold/pickup operation journals remain required.

Keep infrastructure/bootstrap configuration in the restart-only external JSON file selected
by Clc.Configuration. Keep ordinary application settings in their owning SQL
tables. Never commit connection strings, credentials, private keys, Data
Protection keys, local logs, generated `wwwroot`, or development email output.

### Settings scope

Before adding a setting, declare whether it is system-only, library-only, or a
system default with a library override. Its default/load path, editor
population, save path, and runtime resolution must use that same scope model.

For system-default-with-library-override settings, resolve the library value
first and fall back to the system value only when no override exists. Save and
reset intentionally to the selected scope; do not treat a missing override and
a blank override as equivalent unless the contract says so.

Reset-inherited-overrides must preserve library-owned items, including custom
fields, custom formats, rejection templates, auto-claim rules, and their
history. Reset only the inherited override values that the operation owns.

System-only controls remain disabled in library context and library saves must
not submit system-only keys. Global records such as staff users are not
settings overrides: scope controls filter or preselect records, while
authorization and record fields govern create/update/delete.

## History and audit notes

Keep current state separate from accepted history, user draft comments,
pending generated audit text, and successful audit entries. Do not show a
past-tense system entry in an editable notes field before the action succeeds.
Append system history only after the action completes successfully.

Preserve deterministic fixture inputs, current behavior pins and durable recovery
evidence. Successful hold operations, existing-hold adoption, ambiguous provider
outcomes, idempotency and duplicate prevention are current safety contracts.

## State and operation ownership

Give authoritative data, drafts, confirmations, operations and recovery
obligations clear ownership and retirement boundaries. Derive control
availability and feedback from current state where practical. Validate required
authoritative evidence before accepting it, consuming drafts or releasing
recovery protections. Distinguish preparation, actual dispatch, definitive
rejection, confirmed commitment and genuinely uncertain outcomes. Revalidate
context, authorization, target and concurrency at execution. Asynchronous
continuations must not acquire additional consent implicitly. Do not silently
discard, redirect, rebase or replay user changes. Keep feedback applicable and
recovery instructions consistent with available actions.

Validate the identities, scope and editable values actually consumed by later
operations, including agreement between projections of the same authoritative
record. Preserve accepted raw values independently of display normalization,
draft redraws and reversion. Replacement payloads must retain unchanged data
unless the user intentionally changes or resets it.

## Frontend DOM and accessibility

Prefer DOM construction APIs: `document.createElement`, `textContent`, safe
attributes, `append`/`replaceChildren`, and `classList`. Never interpolate
patron, staff, API, settings, or other runtime data into arbitrary HTML. Static
developer-authored markup may use `innerHTML` only when the reason is
documented nearby and the rendered path is tested.

Use the established frontend request helpers. Pass plain objects for JSON
bodies and let the helper own serialization, headers, parsing, cache mode,
abort signals, and normalized errors. Keep authentication/session policy in
the feature-specific wrapper.

When scoped loads can overlap, prevent an older response from rendering over a
newer status, tab, workflow, analytics range, selected library/settings
context, or authentication context. Reuse the existing abort or stale-result
pattern where a real race exists, and keep cancellation visible at the caller
boundary. Route mutation follow-up loads through explicit refresh helpers.

Every interactive flow must remain keyboard reachable with visible focus,
correct labels, sensible dialog/tab/view focus, supported Escape behavior, and
useful live-region announcements. Keep desktop and mobile layouts free of
horizontal overflow and verify serious/critical axe findings are zero.

## Analytics and authorization

Define scope for every metric before implementation. Library users see only
their library; super-admin views may select one library or an explicitly
authorized all-library view. Apply scope in the query/data layer, not only in
the UI. Recheck role, active identity, effective library, and rowversion at
the mutation boundary.

## Testing norms

Test observable behavior and real failure modes. Use real SQL Server 2022 for
constraints, transactions, authorization, concurrency, settings scope,
and outbox/jobs. Use deterministic provider
boundaries with no live Polaris or Postmark calls in ordinary CI.

Keep the full .NET test guard, retained frontend suite, and Playwright browser
journeys. Browser checks must fail on external requests, page errors, serious
or critical axe findings, unexpected missing images, and horizontal overflow.
Keep compact deterministic fixtures and focused current-behavior regression
checks. A test count must represent current discovered tests; removed files
must not be counted as coverage.

Establish failing regression evidence for confirmed defects before production
changes. Cover the affected mechanism, materially equivalent paths and passing
controls. Use deterministic response barriers for asynchronous behavior and
assert intermediate states. Check prohibited outcomes directly, including wrong
targets or versions, unintended writes, unauthorized draft consumption, false
outcomes and premature recovery release. When approved behavior changes,
replace obsolete expectations while preserving independent safety properties.
Never weaken assertions merely to pass. Prefer stronger assertions and meaningful
transition coverage over larger test counts. Controlled response fixtures must
match the producer contract unless explicitly testing invalid evidence. Verify
actual persistence when the defect concerns unintended stored changes.

Full CI uses three concurrent standard GitHub-hosted Ubuntu 24.04 jobs after trust/current-head
preflight: frontend/CI safety/package, non-browser .NET/SQL, and browser/SQL.
Each independently builds the exact event SHA in Release with pinned configuration;
compiled outputs need not be byte-identical or transferred. The frontend job owns
the deployment ZIP. Each native job owns its SQL Server 2022 instance, ephemeral
credentials, dynamic loopback port, test databases, diagnostics and unconditional
cleanup. Keep fixture/test commands serial within each worker. Verify each fixed
job's assigned suite, and require all three verified suites plus package validation
at the hosted gate. Preserve independent evidence reuse and final revalidation;
reused native suites need neither SQL startup nor Chromium installation.
Build, test and package remains the reporting-only required full-validation
check; draft validation on Ubuntu 24.04 cannot substitute for it. Preserve the
hosted environment epoch and runner provenance checks. Keep DEVWEB/IIS deployment
on its existing local runner with unchanged authorization. See `scripts/ci/test-selection.md`.

Acceptance tooling is owned by the local checkout, independently of the selected
application PR. Validate all suites locally, pin one application SHA/tooling
snapshot/image, and run only the requested suites sequentially with fresh
containers and SQL state. Synthetic writes are enabled by default only behind
the existing disposable-runtime and scenario guards; explicit `-ReadOnly` must
prevent writes and required skips must never pass acceptance. Retain each suite's
evidence outside the worktree in flat local-time directories, allocate names
atomically, and clean up containers even after interruption. Keep generated
acceptance artifacts out of Git. Automation does not complete human visual or
screen-reader acceptance. See `tests/acceptance/README.md`.

Normal frontend qualification additionally runs exactly the portable acceptance
authentication/runner contracts declared in `tests/frontend-tests.json`, with
matching discovery, per-file receipts and reuse inputs. Other acceptance tests
retain their separate launcher/runtime/browser/TLS prerequisites and invocation.

## Independent review and closure

Agree on the acceptance contract before implementation; record explicitly
approved scope changes. Scale independent review to behavioral risk, especially
stateful, asynchronous, authorization-sensitive and recovery changes. Inspect
affected mechanisms, shared callers, equivalent failures and passing controls.
For comprehensive exploratory audits, use distinct source/ownership,
adversarial workflow, integrity and test-adequacy perspectives. Reconcile
findings into one disposition and disclose unavailable review capabilities.

Distinguish failures of approved requirements, introduced or worsened
regressions, newly discovered pre-existing defects, and improvement or coverage
opportunities. Require correction of substantive failures of the approved contract
and introduced or worsened regressions, even if earlier reviews missed them.
Report pre-existing defects separately with impact and baseline evidence.
Discovery alone does not expand scope or block closure. Escalate material
integrity, authorization or operational safety concerns for an explicit scope
decision. Proximity to changed code alone does not establish scope.

### PR closure audit procedure

Treat “Perform a closure audit of PR N”, “closure review” and “merge-readiness
review” as the same request. A PR number is enough to start. Apply this
procedure on every audit, including follow-ups. Ask for clarification only
when an unresolved decision materially affects the verdict.

Keep the review read-only unless explicitly authorized otherwise. Preserve
the user's checkout and use an isolated worktree when needed. Keep temporary
probes and evidence outside the repository. Do not edit tracked files, commit,
push, publish GitHub feedback, close issues, merge or deploy.

#### Establish the candidate and scope

- Fetch the published PR head and current target branch. Record both SHAs,
  the merge base, the tested merge and relevant tree identities. Recheck the
  remote head and target before declaring readiness. If either moves, reconcile
  the changes and evidence against the new candidate.
- Read the PR, linked issues, approved decisions, discussion and earlier
  findings. Build a PR-specific acceptance matrix from the approved contract.
  Check implementation claims against the source and evidence.

#### Review the complete PR on every pass

- Inspect every file in the full current PR diff against its integration base.
  Reassess every approved criterion and look for missed defects, including
  in code unchanged since the last review. On follow-ups, also verify each
  correction, interactions between fixes and previously passing behavior.
  Keep the approved scope stable. Earlier approval never exempts a behavior
  from review.
- Use the Superpowers skills `requesting-code-review` and
  `verification-before-completion` when available, and `systematic-debugging`
  for suspected defects. When subagents are available, obtain at least one
  independent review in a fresh context. Have the reviewer assess the full
  contract independently before comparing prior findings. Reconcile disagreements
  using evidence and disclose unavailable review capabilities.
- Trace shared callers, state ownership and failure paths. Check architectural
  guidance, test adequacy, weakened assertions and fixture fidelity. Design
  risk-based adversarial checks for meaningful transitions, equivalent paths
  and prohibited outcomes. Reproduce material findings independently and
  compare with the base to establish attribution.

#### Verify qualification selectively

Separate functional approval from final qualification. Verify the exact
candidate after the last substantive production change. Finish functional
verification before expensive manual qualification unless instructed otherwise.
Preserve normal hosted validation and all required gates.

- Verify the hosted run, candidate identities, worker results, evidence reuse,
  package validation and final gate. Investigate failures, skips, cancellations
  and timeouts for their effect on readiness.
- Select applicable disposable suites from the affected behavior and repository
  guidance. Check receipts against the application SHA, tooling, scenarios,
  safeguards and cleanup described in `dev/review/README.md`.
- Carry forward valid evidence. Run missing required checks and repeat checks
  only when changed inputs or assumptions invalidate evidence, a credible new
  concern warrants verification, or policy requires it. Documentation or
  fixture changes alone do not require repeating unaffected tests or revoking
  functional approval. Distinguish fresh results, inspected prior evidence
  and unverified claims. Never grant readiness with a required gate unverified.

#### Report one verdict

Report candidate identities, the acceptance matrix with evidence, independent
review conclusions, qualification results, blockers, separate non-blocking
findings and limitations. Use these verdicts.

- Functional approval — GRANTED / WITHHELD
- Hosted qualification — PASS / FAIL / UNVERIFIED
- Disposable qualification — PASS / FAIL / NOT REQUIRED / UNVERIFIED
- Merge readiness — READY / NOT READY

For each substantive finding include the source location, expected and actual
behavior, reproduction evidence, baseline comparison, impact, root cause and
smallest credible correction. Consolidate related findings. When fixes are
required, provide one follow-up Codex task in a single fenced `text` block.
Direct the implementer to commit and push to the existing PR branch, preserve
approved scope and leave the PR unmerged. Do not create a replacement branch
or PR.

Once the approved requirements pass, substantive introduced or worsened
regressions are resolved and required qualification is valid, declare readiness
and stop. Do not require further implementation or review solely to increase
coverage, discover more baseline defects or re-establish unaffected conclusions.

## Deployment boundaries

The test-IIS workflow builds the exact tested commit, publishes Web/DACPAC, validates ZIP identity and digest before
extraction, and keeps build/test/package jobs isolated from self-hosted
activation. The deployment script's `-ValidateOnly` must not mutate a host. Do not check out or build
on IIS, activate a runner, contact a host, create a production tag, deploy
production, or merge the draft PR as part of ordinary implementation.

Initial test-IIS activation is recorded as `test_cd_activation: active`: the
[November 5, 2026 receipt](https://github.com/clcdpc/asap-pocketbase/actions/runs/42135741938/job/127625203451)
verifies `v1.0.0-test.32` at `46c60a8cdb1218f34622620cbf0b31cc92e6bd07`.
This historical receipt does not establish current-main deployment or host health.
Production readiness, live providers, cutover, backup/recovery rehearsal, and
repository rename remain deferred.
