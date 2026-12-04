# Auto Suggest a Purchase (ASAP)

ASAP is a self-hosted material-suggestion system for public libraries using
the Polaris ILS. Patrons submit suggestions through the public portal; staff
review, purchase, place holds, and track fulfillment from the staff portal.

The shipped application is ASP.NET Core 10 on .NET 10 with SQL Server 2022.
Schema is owned by the SDK-style DACPAC in `database/Asap.Database`. The web
application uses Entra authentication, direct EF Core for ordinary persistence,
feature services with selective parameterized ADO.NET/raw SQL where the feature
contract needs it, and Hangfire for recurring work. The tracked frontend lives
under `src/Asap.Web/Frontend` and is copied to generated `wwwroot` by MSBuild.

The development-ready .NET port includes staff/patron parity from
[PR #344](https://github.com/clcdpc/asap-pocketbase/pull/344) and integrates into
`main` through [PR #264](https://github.com/clcdpc/asap-pocketbase/pull/264).
Use `main` for subsequent development. See the
[current status](docs/implementation/PORT-STATUS.md) and the original
[completion record](docs/implementation/final-development-completion.md) for
validation and accepted history. Production readiness remains deferred; the
verified initial test-IIS activation and its evidence limits are recorded below.

## Prerequisites

- .NET SDK 10.0.303 or the compatible SDK selected by `global.json`.
- SQL Server 2022 for development and real-SQL tests.
- Node.js 24 for frontend tests; installed Chromium for browser suites.
- Python 3 on Linux for owned test subprocess cleanup (hosted CI supplies it).
- An Entra test identity/configuration for local authenticated journeys.

## Local development

1. Copy `src/Asap.Web/Development.local.example.json` to the ignored
   `src/Asap.Web/Development.local.json` and replace local paths, connection
   strings, and test credentials. Keep this file outside commits. Build and
   publish output exclude it.
2. Start the application with the configured `https` launch profile:

   ```powershell
   dotnet run --project src/Asap.Web/Asap.Web.csproj --launch-profile https
   ```

   Development reads the private file with the shared configuration reader. Local hosts log to stderr.
   The application serves both portals and exposes `/health/live` and `/health/ready`.

3. Apply the current DACPAC to a development SQL database using the normal
   SQL Server deployment tooling before exercising persistence features.

Operational configuration, Data Protection keys, and logs belong outside the
application directory. The application does not create or overwrite those
files during deployment.

## Deployed configuration and logs

ASAP uses Clc.Configuration 0.1.0-beta.7 to load one restart-only snapshot from
`<CommonApplicationData>/clc-asap/Config/application.json`. Run
`dotnet Asap.Web.dll --clc-appdata-directory` in the publish directory to print the
effective root before provisioning. A deployment-specific name belongs in
`ClcConfiguration.ApplicationDirectoryName` in the payload's adjacent `appsettings.json`.
Include that identity in the qualified payload before hashing. The installer checks
its discovery output against the commissioned configuration and asks the staged app
to validate the file before activation.
For a named IIS layout, set `ASAP_DEPLOYMENT_CONFIG_PATH` on the deployment runner service
to the absolute path of its commissioned `deployment.json`. A manual `-ConfigPath`
argument takes precedence.
Operational values belong in the external file. The host ignores ambient overrides.

Clc.Logging 0.2.0-beta.2 writes local timestamps with offsets, category, level,
correlation ID when present, message and exception details to
`Logs/<application-directory-name>-yyyy-MM-dd.log`. Write failures and overlapping
writers on Windows fall back to the Application event log. Local hosts use stderr.
Existing logs stay in place. The file policy defaults to
10 MiB rollover, 30 days and 300 archives. Edit `Logging:File` keys `Enabled`,
`MaxFileSizeBytes`, `RetentionDays` and `MaxArchiveFiles` in the external JSON.
`Logging:LogLevel` accepts Microsoft category prefixes and named levels.
ASAP, Hangfire and Microsoft.Hosting.Lifetime default to Information, all other
categories to Warning. Existing validated category-specific Debug/Trace
`LogLevelOverrides` continue to work. A native setting for the same category wins.

A missing, unreadable or malformed deployed file stops startup and reports a redacted
configuration diagnostic on stderr. A parsed file that fails ASAP validation keeps
readiness unhealthy, with business services and workers disabled. Restart after corrections.
See the [production commissioning guide](docs/implementation/production-iis.md)
and [DEVWEB upgrade prerequisites](docs/implementation/test-iis-activation.md#existing-devweb-upgrade).

## Build and test

```powershell
dotnet restore Asap.sln
dotnet build Asap.sln --configuration Release
npm ci
npm test
```

The Node suite discovers `tests/*.test.js` plus the explicit portable acceptance
files in `tests/frontend-tests.json` (authentication and runner contracts).
File receipts and node:test subtest counts are separate. See the
[acceptance prerequisites](tests/acceptance/README.md) for other, separately invoked suites.
The complete .NET suite uses real SQL Server and deterministic
Polaris/Postmark boundaries:

```powershell
dotnet test --project tests/Asap.Tests/Asap.Tests.csproj --configuration Release
```

Set `ASAP_TEST_SQL_CONNECTION_STRING` when the local SQL connection is not the
default integrated localhost connection. The browser fixture methods are part
of the .NET test project and are also selected by the normal browser command:

```powershell
npm run test:browser
```

That command runs the patron, staff, and native request-link Playwright
journeys against loopback Kestrel with real SQL. No live Polaris, Postmark, or
IIS host is required for ordinary development CI.

## Database lifecycle

PocketBase was an internal proof of concept and had no production deployment or
data to migrate. Its executable, source contracts, mapping table and upgrade
compatibility have been retired. Git history preserves that implementation.

The DACPAC supports fresh SQL Server 2022 databases and repeat deployments of
schema 13. Older and newer schemas fail explicitly. Existing data and data-loss
guards remain protected; any reset of a pre-production database requires a
separate explicit decision. Current hold/pickup journals remain authoritative.

## IIS deployment

The repository workflow builds and validates the Web publish, DACPAC,
and a target-specific IIS ZIP. The package uses the
exact tested commit and a digest-before-extract gate. The deployment script's
`-ValidateOnly` mode checks extraction and manifest integrity without mutating
an IIS host. See [test-IIS activation](docs/implementation/test-iis-activation.md)
for host provisioning and the dated initial-activation receipt. The IIS job requires
`ASAP_TEST_DEPLOYMENT_ENABLED=true` and an explicit deployment dispatch or a
matching test-tag push, or a current `main` push after successful Full CI.
Main snapshots use `test-<first 12 lowercase commit characters>`; explicit
`vX.Y.Z-test.N` tags keep their exact labels. These deployment identities do
not change application versions or create Git tags. The environment must allow
the `main` branch and permit unattended jobs before automatic CD can run.
`test_cd_activation: active` records the verified initial deployment of
`v1.0.0-test.32` at `46c60a8cdb1218f34622620cbf0b31cc92e6bd07` on November 5,
2026 at approximately 7:23 p.m. Eastern. That receipt proves activation, HTTPS
readiness and state recording then; it does not identify today's installed
commit or establish current host health. Further deployment/infrastructure work
requires separate authorization.

Production uses the same qualification and installer. A new stable version tag on a commit reachable from main, the production enablement variable, and the production environment authorize activation. See the [production setup and recovery guide](docs/implementation/production-iis.md).

## Scope and release boundary

Production provider validation, live Polaris/Postmark mutations, production
tagging, cutover and backup/recovery rehearsal remain deferred.
The temporary email transport is a deterministic development/test boundary,
not production evidence.

See [ARCHITECTURE.md](ARCHITECTURE.md), [DESIGN.md](DESIGN.md),
[PRODUCT.md](PRODUCT.md), [STACK.md](STACK.md), and the current
[port status](docs/implementation/PORT-STATUS.md) for the maintained project
contracts. Obsolete porting and migration contracts are archived in Git history.
See [CI execution and evidence](scripts/ci/test-selection.md) for current qualification.

## License

This project is licensed under the terms included in
[COPYING.md](COPYING.md).
