# ASAP automated acceptance

## Portable contracts in normal qualification

`npm test` runs every root `tests/*.test.js` file and exactly the portable
`authentication.test.cjs` / `runner.test.cjs` subset declared in
`tests/frontend-tests.json`. `npm test -- acceptance` filters to those two files;
a filtered run cannot qualify the full frontend suite. The CI frontend/package
worker runs the two mandatory safety files fresh, then executes only the
remaining files when frontend execution is needed. Aggregated file receipts
must cover current discovery exactly once. File counts are distinct from the
node:test subtests printed inside each file.

These contracts use deterministic doubles and disposable files; they do not
run a review runtime or imply browser/provider/human acceptance. They preserve
registry agreement, required scenario identities/write boundaries, runtime and
reviewer verification, mutation guards, safe diagnostics, cleanup reporting,
and PASS/FAIL/BLOCKED/NOT RUN/human distinctions without old Git objects.

Other acceptance development checks remain separate. Invoke named files with
`node --test --test-concurrency=1 tests/acceptance/<name>.test.cjs`:

| Files | Additional prerequisites |
| --- | --- |
| `launcher` | PowerShell 7 and Git; launcher fixture scripts exercise actual PowerShell |
| `infrastructure` | Release Web and review-provider build output, .NET SDK, installed Playwright Chromium and its native dependencies |
| `direct-actions`, `format-rules`, `workflow-settings` | Installed Playwright Chromium, native zoom extension support and native browser dependencies |
| `transport` | .NET SDK/TLS probe project, generated disposable review TLS material, Playwright Chromium and native browser dependencies |

Do not recursively add every acceptance test to the portable subset. Live
scenario suites below additionally need the disposable review runtime and
their declared SQL/fixture/browser prerequisites. Neither the separate checks
nor those runtime suites are claimed by a normal portable-contract pass.


The focused `i467` suite checks Search ASAP against a pinned application in a
fresh disposable SQL Server 2022 runtime with the normal reviewer cookie:

```powershell
.\scripts\review\Invoke-AsapReview.ps1 -Commit <full-application-sha> -Suite i467
```

Seven read-only scenarios cover all seven status/type groups, literal and exact
matching, full patron names, independent library/all-library counts, stable
pagination, entry from five staff sections, keyboard/IME/focus, full results,
fresh typed details, failure/retry/stale responses, Settings draft cancellation,
and desktop/mobile/short/native-200% geometry. Existing synthetic fixtures are
reused without changing their values. Each scenario verifies that the fixture
rows/versions and outbox evidence are unchanged. The existing browser, external
request, image, overflow and serious/critical axe guards remain active.
The header scenario also opens Search from custom-date Analytics, checks the
selected library, visits request Activity and returns with both the applied
report dates and newer unapplied date drafts intact.

The exact same-origin `POST /api/asap/staff/search` is a read, including with
`-ReadOnly`; it is not recorded as a workflow mutation. No sibling path, other
method or remote request receives this exemption. Retained guard tests prove
the boundary. This suite does not impersonate library staff, alter identities,
or replace the retained direct-HTTP role/revocation tests and 12,038-row SQL
performance receipt. Those two coverage-gap rows and actual human visual/screen
reader acceptance stay explicit in its report. See [i467-evidence.md](i467-evidence.md).

The targeted `i479` suite covers Requests cleanup (#457, #476 and #458).
Run `./scripts/review/Invoke-AsapReview.ps1 -Pr 480 -Suite i479` from this
tooling checkout. Six scenarios cover 84 Claims/status/scope cells against
authoritative SQL-backed rows, both queues, replacement/refresh/reload,
15 desktop/mobile/native-200 queue layouts, accessible filter names and focus,
contained scrolling, upper patron-name/barcode links without the lower duplicate,
research draft updates, six injected unavailable/unsafe patron-link cases and
guarded Close/Reopen follow-up refresh retention.
Only the mutation-retention scenario writes, through the existing D1 fixture and
confirmation helper. `-ReadOnly` skips that required scenario and exits incomplete.
The suite adds no fixture, auth endpoint, provider call or mutation permission.
The disposable default omits LEAP patterns. The link scenarios inject valid or
invalid patterns into real initial/later read responses while keeping the SQL
fixture's patron identity; they do not claim persisted provider configuration.

The retained `shared-claims.cjs` native SQL/browser owner and focused frontend
tests additionally own actor isolation, delayed old-actor reads, Profile fallback
and preference saves. `leap-consumers.cjs` and focused research/details tests own
delayed valid-link upgrade cases. Those are declared gaps
in this single-reviewer runner suite, not fabricated execution. Exact LEAP hrefs,
new-tab and safe-rel semantics are verified locally; no external LEAP navigation
is attempted. Human visual/screen-reader acceptance remains under #398.

## Settings lifecycle

Run the targeted development suite from the tooling checkout. Commit the
application candidate first. The launcher records its resolved SHA separately
from the local tooling SHA, dirty flag and digest.

```powershell
./scripts/review/Invoke-AsapReview.ps1 -Commit HEAD -Suite settings-lifecycle
node tests/staff_navigation_drafts_ui.test.js "Settings exploration"
```

The 16 fixed Chromium scenarios cover the five [#588](https://github.com/clcdpc/asap-pocketbase/issues/588)
journeys, the [Staff Access contract](../../docs/superpowers/specs/2026-12-14-staff-validation-design.md),
full reversion, partial Discard, native keyboard focus, both feedback orders,
retained edit notices on departure, explicit staff access destinations, a rejected
deactivation with an absent account and replacement verification after a conflict.
Four additional scenarios sample the deterministic matrix at seed 588.
Their IDs, seed and event tuples are in `results.json`. Replay the same application
SHA and tooling revision with the full suite for fresh SQL state. Compare the
matching scenario ID and its state or failure trace. Ten scenarios require
writes. `-ReadOnly` skips them and reports incomplete acceptance.

Settings writers use separate seeded libraries 47102 and 47104 and compare
requests, authoritative reads and SQL audits. Staff writers create distinct
synthetic accounts. The destination check disables synthetic libraries 47108
and 47107, verifies a rejected creation and compares the explicitly reselected
role and library with the saved account. Read-only roster journeys use the untouched Q1 claimant.
Stalled, missing, incomplete, failed and projected reads are controlled GET
conditions. Projected values are never submitted as SQL versions. Browser
snapshots cover Chromium accessibility, while human acceptance stays with #398.

The fast harness runs 123 sequences per seed. Fifteen check destinations across
catalog changes, rejections, saved access and role transitions. It crosses three read actions,
three edit states and three outcomes, then checks 14 owner and timing variants,
four validation/rejection orders, four recovery paths, two category round
trips during global reads, four supersessions and both completion orders
for a roster failure and a failed configuration retry. Ten sequences continue
Discard with a staff Save while the roster is pending or after a partial
failure. They check rejection and Cancel, committed and uncertain writes,
immediate or retried verification, available controls and both next Save
versions. Eight Cancel cases distinguish draft lifetimes, seven check rejected
or conflicted account actions, and five follow a 409 through a replacement roster
read. Eleven overlapping reads check consent after an accepted reset and
nine decisions check lifecycle admission against the latest account. One
journey checks competing Add, existing account and Settings edits.
The disposable journeys also exercise repeated edits after a roster discard,
an obsolete confirmation, cross-category conflict instructions in Chromium's
accessibility tree and explicit Save after recovery.
The seed varies scope, category and focus where the actions are available.
The fixture controls read completion at request barriers. The failure line is
a literal name filter. For example, replay grid index 6 with

```powershell
$env:ASAP_LIFECYCLE_SEED = '588'
node tests/staff_navigation_drafts_ui.test.js "Settings exploration 588 6 "
Remove-Item Env:ASAP_LIFECYCLE_SEED
```

For a different seed, run the whole fast filter first and copy the new name
from its output. Feedback, recovery and context cases have stable names
independent of seed. The focused suite is separate from hosted qualification.

## Settings identities and inheritance

The focused `i471` suite checks Settings identities and history, Add rule,
inheritance, compact rows, draft blockers and save recovery using disposable SQL.
Run from this tooling checkout against an immutable application commit:

```powershell
.\scripts\review\Invoke-AsapReview.ps1 -Commit <full-application-sha> -Suite i471
```

Its eleven independent scenarios, lower-level evidence, injected empty-catalog boundary,
human checks and integration instructions are mapped in [i471-evidence.md](i471-evidence.md).
`-ReadOnly` runs only the empty-catalog scenario and reports ten required write
scenarios NOT RUN (exit 2). Normal runs need no endpoint/record/scope permissions.


```powershell
.\scripts\review\Invoke-AsapReview.ps1 -Pr 415 -Suite s1,d1,q1
```

Run from a tooling checkout containing the selected suite, with PowerShell 7, Git and working Microsoft
WSLC (WSL 2.9.3+). The command resolves one immutable application commit and
captures one tooling version/digest, then builds one invocation-owned image for all
selected suites. It executes exactly the selected suites once each, sequentially
in caller order, with a fresh disposable container, SQL database and synthetic
fixtures for every suite. Each runs headed Chromium/Playwright on Xvfb, exports
its own evidence and removes its container before the next suite starts. The
invocation removes its image after the final container teardown.
It needs no application configuration, Entra sign-in or human browser interaction.
See [prerequisites and image design](../../dev/review/README.md).

`smoke-authenticated-review` checks the authorized System super-admin session,
Review Library (2), SQL-backed Suggestion details and an unmasked synthetic screenshot.
`smoke-synthetic-close` confirms Close silently through the real UI, verifies
one action POST, persisted Closed status and a changed SQL rowversion.

The default runs complete functional checks, including allowed writes to
disposable synthetic resources. `-ReadOnly` explicitly prevents scenario writes;
in smoke, the first scenario runs and closure is NOT RUN, making acceptance
incomplete (exit 2). The deprecated `-AllowReviewWrites` switch is accepted for
compatibility, has no additional effect, and conflicts with `-ReadOnly`.

Run the existing feature suite with:

```powershell
.\scripts\review\Invoke-AsapReview.ps1 -Pr 415 -Suite pr410
```

Issue #403 adds `i403` for measured title-row action overflow. Run it with its
relevant regressions, directly from PowerShell 7 in a tooling checkout containing
the suite:

```powershell
.\scripts\review\Invoke-AsapReview.ps1 -Pr <PR_NUMBER> -Suite i403,d1,q1,pr410
```

Its six scenarios cover Closed's sole direct Reopen, protected Closed rows with
zero commands, row/title detail opening, all five tabs' primary workflows,
two and six eligible commands, real column/container resizing, promotion and
demotion, changed font metrics, Enter/Space/Escape, menu/focus reconciliation,
one guarded Purchase submission, sorting/paging/filtering/refresh/scope retirement,
desktop/mobile/native 200% geometry, forced colors and the existing checkpoint
guards. The sixteen existing cardinality/pagination/scope fixtures are preserved.
Five additional read-only SQL rows supply AutoHold on/off outstanding purchases,
eligible/blocked Pending holds and a Placed hold. Each primary enters its inline
confirmation and Cancel without a mutation. Eligible Suggestions show Purchase
first, followed by Reject when it fits. Geometry and screenshots cover centered
action groups across all five stages from 390 to 2560 pixels. Assign is checked
in direct/overflow forms. Existing D1 Closed/protected fixtures prove one/zero commands.
Existing mutation fixtures remain independent.
Their existing `ACCEPTANCE-I403-*` barcodes identify both seeding and API lookup
on current schema 13; the retired `LegacyId` column/DTO is not used.
The Purchase scenario is NOT RUN with `-ReadOnly`, making acceptance incomplete.
`i403-*-geometry.json` and matching PNGs stay in the suite's normal evidence
directory; native captures use the existing verified CDP viewport path.
Zero eligible commands and sole workflow commands additionally have focused
component coverage. Open details is absent from every Actions cell; the accessible
title link and row background still open details.
Role/capability revocation, sign-out and retired handler cleanup remain covered
by the retained table/controller tests. D1 and Q1 protect their all-direct toolbars.
Human visual/screen-reader acceptance remains tracked by #398.

For a focused local Chromium regression without SQL/WSLC:

```powershell
node --test tests/acceptance/direct-actions.test.cjs
```

The `i390` Format rules suite reviews real synthetic SQL settings in System and
Review Library scopes. It checks complete collapsed cards, effective configured
names and retained identities, Required/Optional/Hidden summaries (including enabled
and retained disabled custom rules), independent keyboard disclosures, Tab behavior
and dirty-state restoration.
Live Material formats draft names update expanded/collapsed headers and accessible
names, including positional move/delete context for duplicate labels, without
replacing controls or independently dirtying Format rules. In either scope, a
malformed collapsed requirement blocks redraw and global Save before any POST.
The library draft also removes a hidden control deliberately, checks that Add field
cannot repair it with a default, and verifies global Save fails before any POST.
Geometry, axe and screenshots cover desktop, a 540px editor inside a wide window,
390px mobile, forced colors/reduced motion, and verified native 200% zoom, expanded
and collapsed. It uses the existing read-only runner guards; this suite submits no Settings POST. Persisted Save/inheritance and hidden-DOM failure cases remain in the
retained Settings SQL/browser journeys; `pr410` covers global Discard and Reset.

Run the issue suite and selected regressions exactly once in order from PowerShell 7:

```powershell
.\scripts\review\Invoke-AsapReview.ps1 -Pr <PR_NUMBER> -Suite i390,s1,pr410
```

Each suite receives its own fresh database/container and evidence directory under
`$HOME/ASAP-Acceptance/`. I390 captures are `i390-{draft,layout}-{system,2}-*.png`
with matching `*-geometry.json`; native zoom evidence retains CDP metrics and uses
the existing verified viewport capture. Generated evidence is never committed.
Final human visual/screen-reader acceptance remains tracked by #398.

The S1 Workflow Settings suite is entirely read-only and can also be run alone:

```powershell
.\scripts\review\Invoke-AsapReview.ps1 -Pr 415 -Suite s1
```

Its six scenarios cover real SQL-backed selected IDs (including an unavailable
saved ID), description/ID filtering, keyboard selection/removal, counts,
inheritance and explicit empty browser drafts, a failed catalog GET with retry,
provider draft edits/ordering/stable keys, zero/one/all configured rows, persistent template
help, and System/library geometry at 1440px, 1000px, 390px and native 200% zoom.
Screenshots and geometry JSON accompany axe/image/overflow checks. Catalog failure
is an injected pre-dispatch GET failure; successful choices come from the real
deterministic backend. Each scenario verifies stored Settings and their version
are unchanged. No persistence is claimed for these browser drafts.
Persisted Save, Discard, explicit `[]`, inherited `null`, scope/version races and
patron policy remain the retained SQL integration/browser tests' responsibility.

The two responsive-layout scenarios explicitly place the picker halfway behind
an active Unsaved changes footer before focusing it, in both scopes at 100% and
native 200% zoom. Bounding rectangles and hit tests verify the complete input,
dropdown, active option, footer status and controls; overflow-ancestor and text
checks reject clipping. ArrowDown/ArrowUp, Enter, Escape, Tab/Shift+Tab and
empty/no-match queries verify focus and scroll stability. The existing
`s1-layout-{system,2}-native-200-picker.png` captures now show this dirty-footer
condition, with the input/list/footer measurements in matching geometry JSON.

Use a current local tooling checkout containing all three integrated suites. The
launcher discovers suites locally; `-Pr` selects the application revision only.
Run complete D1 and Q1 regressions once each alongside S1:

```powershell
.\scripts\review\Invoke-AsapReview.ps1 -Pr 415 -Suite s1,d1,q1
# Equivalent explicit array; a single name remains supported.
.\scripts\review\Invoke-AsapReview.ps1 -Pr 415 -Suite @('s1', 'd1', 'q1')
```

The five read-only D1 scenarios check direct actions, cancellation/focus, the
combined research row and generated URLs, patron plus placement, Closed and
retained-protection fields, and newest-first Activity with bigint ties. Toolbar
evidence covers wide, medium, narrow, very narrow, short-height and native 200%
views; Closed/locked-field screenshots include desktop, mobile and native 200%.
Each checkpoint retains the existing runtime/reviewer proof, axe, image and
overflow guards. Research destinations are inspected without external navigation.
Geometry and synthetic screenshots stay beside the report under
`$HOME/ASAP-Acceptance/<run>/`.

`d1-close-reopen-refresh` is NOT RUN in explicit read-only mode. By default
it consumes only the existing `close-reopen` fixture and checks
the accessible confirmations, authoritative status/field refresh and Activity
after each mutation. The three extra fixtures are `d1-closed` (rejected with no
hold), `d1-protected` (a successful current hold-operation journal), and `d1-history` (three
fixed events, including timestamp ties and IDs above JavaScript's safe range).
They never reset consumed data. Existing PR410 fixtures and scenario behavior
remain independent. Role variants, incomplete operations, quick-create
completion and LEAP configurations retain focused controller/SQL/browser
coverage; the suite reports those limits. Human visual/screen-reader acceptance
remains open under #398.

`-Commit <revision>` replaces PR selection; omitting both selectors resolves
`HEAD`. Normal builds reuse cached layers while assigning a unique image tag per
invocation. `-Rebuild` bypasses that layer cache once, including for multiple suites.
Reports record independent application and tooling SHAs, suite, mode, scenario
status and actual container exit code. A build/startup blocker leaves the tested
application SHA empty until runtime verification succeeds.

Q1 and S1 are inherently read-only and need no extra flag. Do not repeat them in
read-only mode. Use `smoke` for infrastructure diagnosis and the complete
`pr410` regression only when a specific Settings reset,
mutation-guard, fixture or retained-scenario risk warrants it.

The five read-only Q1 scenarios exercise Additional copies at 1440, 1280,
1024 and 390 CSS-pixel widths, a 640px container inside a desktop window,
and native 200% zoom. They check six grouped columns, long/missing values,
the five primary sorts, underlying-field searches, claims, paging, refresh,
Open/Closed and library scope, safe row/button/BIB activation, keyboard focus
and Escape. Each screenshot retains the existing runtime, axe, image, page-error,
external-request and overflow guards. BIB links are inspected and clicked with
navigation prevented; the catalog is never contacted.

The review-only SQL seed adds 24 open tasks to the existing two (enough for a
second page), one closed task, and one task in a second synthetic library.
One synthetic claimant supplies claim/wrapping coverage. No Q1 scenario writes
tasks or changes the signed-in actor. Session replacement and reinserted stale
rows also have real Grid.js regression coverage in `staff_copy_table.test.js`.
Desktop screenshots are `q1-desktop-1440/1280/1024.png`; cards are
`q1-narrow-container.png` and `q1-mobile-390.png`; zoom is `q1-native-200.png`.
Matching `*-geometry.json` files record cells, buttons and scroll extents;
`q1-native-200-browser.json` records actual CDP viewport/zoom metrics. Evidence
at native zoom uses a verified CDP viewport capture, avoiding the pinned
Playwright clip bug on scrolled pages. Runtime/identity verification, PNG
dimension checks and all checkpoint guards still apply; a real-browser pixel
regression checks the scrolled capture.
Evidence
remains beneath `$HOME/ASAP-Acceptance`. Human visual and screen-reader review
remains tracked by #398.

## Runtime checks and authorization

The review-only HostingStartup provides local cookie bootstrap and a fixed,
credential-protected read-only runtime/SQL projection. The runner verifies the
built application SHA, tooling SHA, Testing environment, Local authentication,
SQL Server 2022 Developer database `AsapReview`, deterministic provider marker,
email capture and expected fixtures. Staff eligibility and Review Library access
are rechecked before scenarios, mutations and every screenshot. Capture requires
a page bound by the scenario executor to that verifier, the fixed
`https://localhost:8080/staff/` application and its authenticated workspace.
Unverified, external and authentication pages cannot export screenshots.

The synthetic `reviewer@example.org` account uses the normal secure HttpOnly
staff cookie, SQL authorization and antiforgery. No arbitrary identity headers
are installed on browser requests. Synthetic Entra placeholders never cause a
Microsoft request; production authentication is unchanged. The runtime creates
protected synthetic Polaris settings for the normal readiness checks. No live
Polaris or Postmark calls are authorized.

Normal runs may mutate any application operation on the verified local disposable
app/database, including Settings POST/reset and Staff POST/PUT/DELETE. No fixture,
endpoint, scope, version or request permission grants are installed by the runner.
Application authorization, antiforgery, validation, transactions and rowversions
remain authoritative. Scenario `writes` metadata selects required skips in
`-ReadOnly` mode and describes coverage; it does not grant write permission.
Read-only mode blocks browser mutations even in a scenario mistakenly marked
read-only. Fixture-pristine checks and no-write assertions on navigation, Cancel
and Discard remain application-behavior assertions.

Unexpected external requests, read-only writes, native dialogs, page errors, serious or
critical axe findings, missing images and page overflow fail the run. Native
200% zoom uses the existing extension and verifies DPR/CDP zoom with CSS zoom 1.
Dialog checks use the visual viewport, text geometry, ancestor clipping,
keyboard focus and hit testing. Internal vertical scrolling is permitted only
when the message and focused controls remain reachable.

## Retained PR #410 coverage

The twenty existing browser scenarios are retained, with one additional
`settings-reset-approved` scenario: **21** in write mode. Read-only mode runs
**11** scenarios and marks **10** mutation scenarios NOT RUN, including reset;
`settings-discard` remains read-only.

| Requirement | Live suite implementation | Remaining obligations |
| --- | --- | --- |
| #401 shared dialog | Accessible name/description, safe initial focus, keyboard ring, Tab/Shift+Tab, Escape, Cancel, focus return, stacked detail modal | Human visual and screen-reader judgment |
| #407 Purchase | No-BIB reminder defaults/on/off and reminder outbox key, verified BIB to Pending hold or a linked additional-copy task and Closed source, inline approval, Cancel, exact one POST/transition | Live reviewer execution |
| #407 concurrency | Duplicate click, real stale-version conflict, unverified BIB Purchase review/submission with explicit local error and unchanged SQL state, dirty-editor gate, normalized success presentation | Retained lower-level authority/session tests remain separate |
| #401 rejection | Synthetic template, Cancel, final Reject and close, no second confirmation, Closed/rejected and local outbox evidence | Live mailbox/provider acceptance is separate |
| #401 navigation | Request/Profile drafts, close/status/view/history, Back/Forward, late event-free edit, competing newer intent | Remaining scope/library/sign-out/new-suggestion combinations are explicit report gaps |
| #401 other workflows | Revert preserves unrelated draft, Close silently/Reopen with authoritative claim, additional-copy close/reopen | Combined editor Save, other staff claim, hold/recovery/delete remain explicit gaps |
| #401 Settings/Profile | Discard, combined dirty-reset review with Cancel, approved reset and authoritative reload, Profile uncertain recovery after aborted dispatch | Broader owned configuration/history remains in existing real-SQL tests; admin/logo/diagnostic/roster/email-retirement paths remain explicit gaps |
| Browser safeguard | Unexpected native dialogs fail; real beforeunload is deliberately elicited/dismissed | Browser unload remains intentional |
| #398 accessibility | axe, images/errors/overflow, keyboard, desktop/390px/native 200% | NVDA/VoiceOver, live announcements, long text, forced colors and visual judgment require humans |

The reset scenario reuses the seeded Review Library PatronSettings SuccessTitle
and EmailSettings overrides. Approval discards the local draft, removes those
scalar override rows, changes the aggregate Settings version and restores the
effective system SuccessTitle. It verifies one reset POST and one subsequent
scoped UI reload. The seeded custom rejection template retains its ID, content
and SQL rowversion. `hasOverrides` remains true because the API also counts
library-owned configuration. EmailSettings is a resettable scalar domain, not
a preserved owned collection. No extra synthetic catalog is seeded. Preservation
of custom fields, formats, auto-claim rules and history remains in existing SQL
integration tests; this scenario does not duplicate that coverage.

At native 200%, the pinned Playwright full-page capture passes the reduced CSS
document width (about 633px in the live fixture) to Chromium's capture clip,
which uses device-independent pixels. This crops the rendered image despite
the dialog fitting the actual visual viewport. The zoom scenario now exports
a complete viewport `confirmation-desktop-mobile-zoom-zoom.png` and a
zoom-corrected `-zoom-dialog.png`, both showing the actual synthetic UI.
`-zoom-geometry.json` records DOM/text/focus bounds, viewport information,
CDP metrics and capture dimensions so reviewers can distinguish capture
artifacts from UI clipping. The real Chromium plumbing regression reproduces
the full-page crop, checks the reliable captures, permits internal scrolling
and rejects clipped message/action content even without page overflow.

Ordinary checkpoints capture the configured browser viewport (1280 × 900 on
desktop, 390 × 844 on mobile). The helper permits explicit `fullPage: true`
for a genuinely necessary page capture; the native-zoom scenario always uses
viewport capture plus its corrected crop. PNG dimensions must match the
viewport/crop. Checkpoints validate required headings, controls and messages
against viewport/ancestor clipping and hit testing, reject unrelated open More
menus, and check confirmation bounds and buttons. Primary action selection
leaves More closed; secondary actions use its normal open/select/dismiss flow.

Settings evidence scrolls through the existing page without changing its layout.
`settings-discard-discard-review.png` shows discard consent;
`settings-discard-reset-review.png` and `settings-reset-approved-review.png`
show complete reset warnings and controls. `settings-discard.png` shows the
draft retained by Cancel. `settings-reset-approved-complete.png` shows the
success message; `settings-reset-approved-complete-setting.png` separately
shows the authoritative inherited Success title. Profile evidence includes
the retained draft (`-draft.png`) and the restored form after Back/Forward.
Existing screenshot names remain indexed in the report. Capture/required
evidence failures fail or block the scenario and preserve sanitized diagnostics.

Checkpoint audit (all captures show the surrounding application viewport):

| Checkpoint | Intended visible evidence and readiness |
| --- | --- |
| `staff-shell` | Loaded queue heading and synthetic staff identity after queue loading completes |
| Five `purchase-*-review` captures | Purchase heading, consequence, reminder choice where applicable and final approval/Cancel controls (Create additional-copy task for a verified BIB with automatic hold off). The loaded review is in view with the toolbar hidden. |
| Five `purchase-*-complete` captures | Request title and resulting status after the response, UI badge and authoritative SQL/outbox/duplicate-submit assertions |
| `reject-template-review` / `-complete` | Selected rejection template and Reject and close/Cancel; then request title and Closed after authoritative rejection/outbox checks and UI refresh |
| `confirmation-desktop-mobile-zoom-{desktop,mobile,zoom}` / `-zoom-dialog` | Stacked discard dialog, warning and controls after keyboard/focus checks; viewport dimensions and zoom-corrected crop checked |
| `profile-navigation-and-history-draft` / base name | Retained preference after Cancel; then restored Profile after Back/Forward finishes |
| `settings-discard-discard-review` / `-reset-review` / base name | Discard warning; combined inherited-reset warning; retained draft after Cancel, scrolled to its field |
| `settings-reset-approved-review` / `-complete` / `-complete-setting` | Reset warning/buttons; successful reset message after authoritative reload; separate inherited setting and its scope label |
| `unverified-bib-blocked` | Still-open Purchase review after the specific BIB error, zero submissions and unchanged SQL assertions |
| Both smoke checkpoints | Synthetic request title and Suggestion/Closed badge after their corresponding authoritative assertions |
| `*-failure` | Best-effort diagnostic viewport through the same runtime/reviewer/local-page guard; failures remain FAIL/BLOCKED even if diagnostic capture is unavailable |


## Reports and privacy

Each suite's flat `$HOME/ASAP-Acceptance/pr-415_s1_2026-11-01_13-30-00/`
(or `commit-454d8676e666_s1_2026-11-01_13-30-00/`) contains `results.json`,
`report.md`, unmasked synthetic screenshots, sanitized failure traces and a diagnostics
directory with SQL, initializer, web, display and Playwright logs. Early failures
still export a BLOCKED report. SQL passwords, bootstrap credentials, cookies,
private certificates, raw network traces and browser profiles are not exported.
Screenshots display synthetic staff identities, library/patron/request details,
history and settings normally, with no masks or blurring. No real patron/staff
data is authorized in this disposable runner. Runtime secrets remain outside
the rendered/exported evidence; raw network traces and full Settings documents
are still excluded. Artifacts are local and are never automatically uploaded
to GitHub issues or PR comments. Inspect before sharing.
`settings-reset-approved-state.json` contains the chosen synthetic before/after
values, versions, reset response, reload order, mutation evidence and owned
template fingerprints. It excludes the full Settings document and template bodies.

The default root is the current user's profile directory, such as
`C:\Users\<username>\ASAP-Acceptance`, regardless of which checkout or worktree
launches acceptance. Override it with an absolute path if needed:

```powershell
.\scripts\review\Invoke-AsapReview.ps1 -Pr 415 -Suite pr410 -ArtifactsRoot 'D:\ASAP Acceptance'
```

Paths containing spaces work; invalid or unwritable roots fail without a fallback.
The launcher prints each resolved directory before its container starts and
consolidates suite status, duration, artifact directory, counts and overall exit
at completion. Reports, screenshots, state/geometry evidence, diagnostics and
any build/container logs stay together. Default artifacts survive deletion of
the originating worktree. Keep custom roots outside repositories/worktrees for
the same persistence. Runs are retained until explicitly deleted; earlier
worktree-local `.artifacts/acceptance/` evidence is not automatically migrated.
The temporary `.review/build` image-build context remains disposable.

Names use each suite's start in host-local date/24-hour time; UTC timestamps and
host-local timestamps with UTC offsets remain inside results to disambiguate
daylight-saving transitions. Atomic allocation claims a new directory without
reusing existing evidence. Same-name collisions append `-02`, `-03`, etc. The
random run ID remains in metadata and container names, never the run directory.
Historical directories remain untouched. No PR or batch parent directory is added.

Shared diagnostics (`invocation-<id>.log`, its aggregate `.json`, and a
`build-<id>.log` when building) live directly under the artifact root. Build logs
are copied into every suite that starts. A fatal shared build/prerequisite failure
leaves requested suites NOT RUN, without fabricated execution reports; its shared
logs explain the blocker. For a started suite, inspect `report.md`, `results.json`,
`container.log`, `diagnostics/` and scenario failure traces beside the screenshots.
Per-suite failures/blockers continue to later suites when cleanup succeeds.
Unconfirmed container cleanup stops later starts and prints a recovery command.
Final teardown removes only this invocation's image tag without `--force` or any
global prune. Concurrent invocations have distinct tags even for identical source.
Success, functional failure, startup failure and interruption all attempt image
cleanup; a failed build confirms that its tag was removed or never created.
Unconfirmed image cleanup makes the invocation BLOCKED (exit 2), preserves the
suite results and evidence, and prints an exact recovery command. Its outcome is
recorded in the aggregate invocation JSON's `imageCleanup` object and shared log.
After owned teardown, the launcher checks for running containers and active
BuildKit records, rechecks containers, then prunes unused cache from WSLC's
default builder. This intentionally includes unused cache from other projects
in that builder; subsequent builds may be slower. Images, volumes, other
builders and historical acceptance tags are not pruned. Referenced image layers
remain shared. BuildKit's in-use protections apply if external work starts after
the best-effort checks; the launcher does not stop that work or delete cache files.
Busy cleanup is SKIPPED until a later invocation. Uncertain activity or failed
pruning is BLOCKED (exit 2), without changing suite results. Aggregate JSON/logs
retain the separate `cacheCleanup` result. Unconfirmed image/container cleanup
also skips shared-cache pruning.

Cache pruning frees space inside the WSLC filesystem for reuse. It does not
guarantee a smaller Windows VHDX. WSLC 3.0.3 uses a non-sparse disk with online
discard; `.wslconfig` sparse settings do not apply to it. Compaction requires
detached/read-only storage and appropriate privileges, not merely zero running
containers. No automatic elevation, shared-session termination, WSL shutdown,
disk compaction or historical-image deletion is performed.

Optionally open the newest default run directory in File Explorer:

```powershell
$root = Join-Path $HOME 'ASAP-Acceptance'
$latest = Get-ChildItem -LiteralPath $root -Directory |
    Sort-Object LastWriteTime -Descending |
    Select-Object -First 1
if ($latest) { Invoke-Item $latest.FullName }
```

Exit 0 requires every required scenario in every requested suite to pass. Exit 1
means functional checks failed with no blocked/incomplete execution. Exit 2 means
blocked or incomplete acceptance, including required read-only skips or suites
that never started. The aggregate distinguishes PASS, FAIL, BLOCKED (could not
complete) and NOT RUN (never started). Mixed FAIL/BLOCKED preserves both and exits
2; scenario rows retain functional failures even when infrastructure also fails.
Per-suite reports retain NOT RUN and HUMAN REVIEW REQUIRED. Human visual and screen-reader
review remain required; overall acceptance stays INCOMPLETE. Automation does not
establish deployment readiness, close issues, approve or merge PRs.

## Developer checks and new suites

The native comma-array examples are for direct invocation in PowerShell 7,
not arbitrary shell or `pwsh -File` argument boundaries. No CSV parsing is used.
All selections are checked against the local `suites/registry.json` before any
revision fetch or execution. Unknown/empty/unsafe/duplicate (case-insensitive)
names fail with available names and a local-checkout update hint. Discover with
`Get-Content ./tests/acceptance/suites/registry.json`. Application PRs never supply
tooling automatically. Default omission still selects only `smoke`; select
`-Suite smoke,s1,d1,q1` explicitly when infrastructure diagnosis is useful.

Default writes require the verified local runtime and normal staff session. Never
use real/shared data or live providers. Containers publish no ports and mount only
their evidence directory, never a host checkout or persistent SQL volume. This
limits inbound access and shared-state exposure; **it is not outbound-network
isolation**. The browser route blocks external requests, Polaris uses deterministic
providers with synthetic `.invalid` credentials, and email uses local capture.
Container processes still have outbound network capability; this is a trusted
application-code test runner, not a sandbox for hostile source. Cleanup retains
sanitized evidence after failures and interruption.

Repository developers may use their existing .NET/Node/Chromium installation:

```powershell
dotnet build Asap.sln -c Release
dotnet build dev/review/src/Asap.ReviewInit/Asap.ReviewInit.csproj -c Release
dotnet build dev/review/src/Asap.ReviewProviders/Asap.ReviewProviders.csproj -c Release
dotnet build dev/review/src/Asap.ReviewBootstrap/Asap.ReviewBootstrap.csproj -c Release
node --test tests/acceptance/runner.test.cjs tests/acceptance/authentication.test.cjs tests/acceptance/launcher.test.cjs tests/acceptance/transport.test.cjs tests/acceptance/infrastructure.test.cjs
node --test tests/acceptance/workflow-settings.test.cjs
node --test tests/acceptance/format-rules.test.cjs
npm test
```

Plumbing tests check native multi-suite binding, complete selection validation,
single shared resolution/build (including forced rebuild), invocation-owned image
removal, concurrent isolation, idle/busy/failed cache cleanup, failed/interrupted builds, sequential fresh
containers, mixed outcomes, pipeline interruption, atomic timestamp collisions,
local-offset metadata, default/read-only/legacy modes, revision selection, tooling snapshots, reports, mutation
guards, TLS trust, normal cookie transport, HostingStartup loading, native zoom
and headed tab lifecycle. They do not replace live WSLC acceptance. Existing
SQL/.NET and browser journeys retain their CI entry points.
The focused Workflow browser regression uses the shipped DOM/CSS/editor with a
deterministic catalog, checks 100%/150%/200%, mobile and short-height layouts,
long labels, list scrolling, resize/scroll and footer-size changes. It also
proves the intersection assertion rejects the original obscured layout.

For an independently built diagnostic image, run real failure/cleanup checks
with its image tag and application SHA. Ordinary launcher invocations remove
their image at completion, so their finished tags cannot be used for this command:

```powershell
pwsh ./tests/acceptance/runtime.test.ps1 -Image <acceptance-image> -ApplicationSha <application-sha>
```

This deliberately fails a browser assertion, removes the DACPAC before startup,
interrupts initialization, and kills SQL unexpectedly. Each case must export
the correct nonzero result and diagnostics and leave no container behind.

Add a future suite as `suites/<id>.cjs` and add its name to `registry.json`.
Reuse the existing scenarios/helpers, fixture assertions and report contract.
The runner test derives its expected registry from sorted suite modules, checks
exact JSON/export coverage, and keeps the individual suites' scenario and write
invariants. Adding a suite does not require editing an expected suite count/list.

## Historical integration record

PRs [#420](https://github.com/clcdpc/asap-pocketbase/pull/420) and
[#421](https://github.com/clcdpc/asap-pocketbase/pull/421) completed the earlier
combined acceptance/native-zoom integration. Their merge-conflict instructions,
pinned registry list and rollout-specific CI deferral are historical. They do
not prescribe another merge or override current required qualification.

Keep tooling and application identities distinct, use the current suite
registry/discovery and declared prerequisites, and retain fixture identity,
read-only/mutation guards, native zoom, scoped axe and persisted-state checks.
Current three-worker hosted qualification and evidence policy are described in
[the CI contract](../../scripts/ci/test-selection.md). Human visual and
screen-reader acceptance remain tracked separately by #398.
