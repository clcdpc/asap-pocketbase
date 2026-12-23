# Browser acceptance suite

`npm run test:browser` is the full browser-suite entry point. It selects the
current Browser category, discovered by the native test runner. SQL-backed
journeys use the Testing Kestrel fixtures:

- `patron.cjs` covers desktop and mobile patron journeys, including separate
  eBook and eAudiobook scans, narrow-screen cross-library access and sign-out,
  and authentication races. See the [patron runner](#patron-runner) for its screenshot inventory.
- `staff.cjs`: 83 desktop/mobile staff states covering scope, recovery,
  queue, analytics, assignment, stale mutations, draft guards, route/history
  round trips, repeated Operations actions, keyboard workflows, current-actor
  revisions, operational catalog retirement/reactivation after Settings commits,
  and stale rejection, queued notification, reopen and silent close.
  The same .NET test runs two sequential four-minute processes on its SQL fixture.
  Workspace navigation through analytics owns 24 states and operational workflows
  own 59. Each starts and closes its own browser. Both reports are required
  before the final SQL checks. `staff-timings.jsonl` records completed phases and
  checkpoint costs with elapsed milliseconds relative to each process start.
  The optional fixture spans `staff_browser_workspace` and `staff_browser_workflows`
  include process launch and cleanup.
  Analytics coverage includes unapplied custom drafts, scope retention,
  keyboard date entry and Apply, business-date and DST summaries, retry recovery,
  and a library-only mobile view.
- `request-links.cjs`: 18 desktop/mobile success and failure states covering
  native bigint links, scope, missing records, and type-qualified request links.
- `patron-submit-session.cjs`: controlled frontend response/session races.
  These simulate suggestion replies; they do not prove a server commit.
- `staff-request-contracts.cjs`: real request
  editing with a native current-schema SQL fixture. It checks effective
  configuration, staff authority, current successful hold journals, additional-copy
  links and new submission/automatic claiming through HTTP and SQL.
- `request-confirmations.cjs`: Purchase/Reject open, Cancel, keyboard/Escape,
  template loading, recoverable failures, duplicate activation and authorized
  retries; shared inline toolbar/focus behavior, saved-BIB policies and native
  200% zoom, with persisted transition and outbox checks in its SQL owner.
- `settings.cjs`: real Settings
  GET/editor POST/reload, ownership, override metadata and lossless identity;
  the Campaign 2 super-admin/library-admin cases cover automatically allocated immutable draft keys,
  collisions, placeholder focus ownership, conditional fields and scope guards.
  The focused Format rules draft case seeds colliding generated format/field
  names, then creates a format and custom field in one global Save. It verifies
  the original required rule and the new rule independently through POST,
  SQL and reload, with desktop/mobile axe and overflow checks.
- `functional-acceptance.cjs`: real Settings editor to patron form to SQL,
  required/hidden/optional fields, stale Settings writes, validation failures,
  one pickup write, committed response loss, patron switching, a current
  configuration change at a server barrier, weekly limit, revoked session,
  recovery and captured outbox delivery. Responses are forwarded from the
  actual server before being delayed or lost; pre-dispatch failure aborts
  the request. No fabricated JSON replaces an endpoint in this runner.
- `operations-dto-boundary.cjs`: SQL UTC timestamps, local-time/DST rendering,
  exact queue bigint strings and zero/null cycle states across scopes.
- `email-defaults.cjs`: all five built-in seeds, saved text and sparse inheritance.
- `staff-presentation.cjs`: header Profile routing and focus, lookup order,
  quiet completed loads, heading gaps and desktop/mobile tab geometry with
  overlay and persistent scrollbars. The SQL-backed
  `StaffPresentationBrowserPreservesHeaderNavigationLookupOrderAndTabGeometry`
  test has its own eight-minute deadline and writes `browser-results.json`
  under `.artifacts/browser/staff-presentation-*/`.
- `settings-accessibility.cjs`: the source-fixture
  `SettingsSourceFixturePreservesAccessibilityAtNativeZoom` test has its own
  eight-minute deadline in the Browser partition. It verifies desktop, mobile,
  native 200%, native 200% wrapped, and native 400% profiles, including picker
  scrollbars, wheel containment, focus, draft isolation, and 24 rendered
  forced-colors cases. Profile JSON and captures are saved under
  `.artifacts/browser/settings-accessibility-*/`. Human visual and screen-reader
  sign-off is tracked in [#398](https://github.com/clcdpc/asap-pocketbase/issues/398).
- `leap-consumers.cjs`: native-ID links in queues, details and verified patron
  context, upper patron links resolved after a missing snapshot, no duplicate
  lower patron action, safe plain-text fallbacks and a separate malformed-response probe.
- `shared-claims.cjs`: all four retained Claims choices and exact SQL-backed
  rows across both queues, every status, two libraries and two staff identities;
  Profile defaults, detail/navigation/refresh, claim mutation, same-session reload,
  delayed prior-account reads and safe malformed/disabled-storage fallbacks.
- `saved-email-test.cjs`: saved sender/recipient/mode context, draft guards,
  one click through the normal automatic worker and recording Postmark adapter,
  durable status/reference reload and scoped Operations handoff. No live mail.
- `staff-workflow-completion.cjs`: queue/detail quick-create, barcode-only
  authoritative verification, explicit All scope, live pickup context and real
  HTTP/SQL creation with deterministic provider boundaries. The request-table
  helper exercises 55 additional SQL requests, real delayed Title/Author search,
  sort/page/refresh/filter state, row/title/menu keyboard behavior, Purchase,
  Reject, Claim and Unclaim. An 80-event history checks the persistent footer.
  `staff-native-zoom.cjs` uses Chromium's tab zoom API through a test-only local
  extension at physical widths 1280 and 1440. Each width checks twelve named states:
  table, closed-actions, detail, confirmation, new-suggestion, workflow-picker,
  material-formats, format-rules-collapsed, format-rules-expanded, patron-placeholder,
  email-template-preview and email-template-picker. The 24 checkpoints retain
  both Format-rule scans and the action menu's full offscreen focus restoration.
  The checks require zoom 2, doubled DPR, CDP zoom 2, CSS zoom 1 and
  pinch scale 1; CSS zoom is not substituted for this acceptance evidence. Its
  detail journey tabs through to editable Notes, records scroll-pane movement,
  and checks the field against the persistent footer. The native date check
  targets the year segment with ArrowUp and restores the original value. Its
  Analytics helper adds four applied-range and invalid-range checkpoints at 200%.
- `staff-suggestion-recovery.cjs`: zero eligible formats, keyboard refresh and
  focus restoration, configuration rejection after a confirmed pickup change,
  retained draft and custom fields, removed publication choices with optional
  clearing, refreshed field modes/labels, and one corrected HTTP/SQL insertion.
  It checks desktop/mobile layout and native 200% browser zoom, plus delayed
  refresh responses retired by close/reopen, library, and identity changes in
  the controller contract suite.

- `frontend-cache.cjs`: published staff/patron files served through Program,
  with a controlled deployment, real Chromium cache, stale-module negative
  control, normal navigation/reload and unchanged-resource 304/vendor reuse.
  Request routing is deliberately disabled because routing disables caching.

`run.cjs` selects the Browser category. It includes frontend publish/cache and
asset-serving contracts as well as browser journeys; native discovery and exact
TRX identity verification determine the current population. Several methods own
more than one Node runner.
Counts refer to discovered .NET cases, not scanned states or assertions.

Portable acceptance authentication/runner contracts execute separately in the
frontend worker through npm test. Other acceptance checks are described in
[the acceptance prerequisites](../acceptance/README.md); a Browser-category
pass does not claim those separate commands ran.

The .NET browser launch sites and publication/cache wrapper use
OwnedTestProcess: a four-minute default complete-operation deadline (Campaign 2
retains four minutes; staff presentation explicitly allows eight minutes based
on its 4m08s Linux and 5m54s Windows receipts), concurrent bounded-memory output capture and a
separate ten-second terminate/reap/drain budget. Caller cancellation stays
cancellation. Windows job ownership and a dedicated Linux Python 3 subreaper
survive target exit, including Chromium's detached process groups; partial
output and cleanup errors remain in failure diagnostics. Linux test execution
requires Python 3 as supplied by hosted CI.
Caller-specific environments, including America/New_York where configured,
are retained. Deterministic child-process regressions run in the native core
partition without Chromium or SQL.

Each integration journey provisions its isolated SQL fixture, starts the Testing app with
deterministic providers, and tears down the host and browser in test cleanup.
The runners reject external requests, page errors, serious or critical axe
violations, horizontal overflow, and unintended missing images. Hosted CI
uploads `.artifacts/browser` only when the job fails; the directory contains
synthetic screenshots and JSON reports, not credentials or provider traffic.

The command requires the Release build, SQL Server 2022, installed npm
dependencies, and a Chromium browser. It is the CI-facing entry point; the
individual runners below are lower-level contracts for fixture-owned
integration tests.

## Patron runner

The patron browser journey is a plain Node.js + Playwright regression runner
for the hosted `Asap.Web` application. It does not start the application or
seed a database. The real-SQL integration test owns that lifecycle and passes
the runner a loopback base URL plus an isolated artifact directory.

The direct runner contract is:

```text
node tests/browser/patron.cjs <baseURL> <artifactDirectory>
```

The staff and legacy-link runners use the same loopback/artifact contract
followed by their fixture identifiers; their integration tests supply those
arguments. Run `npm run test:browser` instead of reproducing those argument
lists by hand.

The runner normalizes `baseURL` to its origin and aborts every browser request
to another origin. It exits nonzero for any failed browser assertion, serious
or critical axe violation, horizontal overflow, visible-image load failure,
uncaught page error, or unexpected external request. It never skips a missing
dependency or browser.

The exact local development dependencies are `playwright@1.62.1` and
`axe-core@4.10.3`. By default, Playwright resolves its own Chromium browser.
The parent machine may instead provide an existing executable through
`ASAP_TEST_CHROMIUM_EXECUTABLE_PATH`; no user-specific path is built into the
runner.

The patron journey uses these synthetic fixture barcodes, all with PIN `1234`,
library context `libraryOrgId=2`, and pickup branch `101`:

| Purpose | Barcode(s) |
| --- | --- |
| Desktop and mobile journey | `20000000000801`, `20000000000802` |
| Normal session-restore race | `20000000000901`, `20000000000902` |
| Startup config/login race | `20000000000911`, `20000000000912` |

The parent fixture provides deterministic wrong-PIN rejection, branch `101`,
publication option `Coming soon`, duplicate submission for the same
journey patron/title, and successful lookup for identifier `9780000000001`.
The synthetic `@example.org` recipients use the normal allowed-domain intent.

Use `browser-results.json` from a passing journey as the screenshot inventory.
The runner writes partial reports as it goes. Check the same directory for
each file below.

- Each `majorStates` entry has a `<viewport>-<state>.png`. For `signout-delayed-logo`
  and `expired-late-logo`, also check for `<state>-pending.png`.
- The separate `authRaces` entries record outcomes by `scenario`. Match
  `restore-200` to `auth-restore-race-normal.png`, `restore-401-after-revocation`
  to `auth-restore-race-revoked.png` and `startup-config-held-vs-new-login`
  to `auth-startup-race.png`.

Keep automated evidence under the ignored `.artifacts/` directory. Human
visual and screen-reader acceptance remains open under #398.
