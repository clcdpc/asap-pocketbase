# Test IIS Deployment Setup

Initial test-IIS activation is verified (`test_cd_activation: active`). The
[deployment receipt](https://github.com/clcdpc/asap-pocketbase/actions/runs/42135741938/job/127625203451)
records `v1.0.0-test.32`, commit `46c60a8cdb1218f34622620cbf0b31cc92e6bd07`,
on November 5, 2026 at 7:23 p.m. Eastern (`2026-11-06T00:23:12Z`). The log
explicitly records activation, HTTPS readiness and deployment-state recording;
this was an actual deployment, not a safely skipped job. This historical receipt
does not establish current-main deployment, today's host health, production
readiness, live-provider validation or human acceptance.

The provisioning instructions below apply to a clean or rebuilt Windows Server.
Further host access, activation and deployment require separate authorization.

After host/runner activation and the administrator configuration below, each
push to `main` automatically deploys its exact tested package to DEVWEB after
the required Full CI and `Build, test and package` gate succeed. No dispatch,
version increment or tag is needed. Trusted test-evidence reuse remains valid;
the current commit is always built, published, packaged and integrity checked.
Failed, cancelled, skipped or incomplete qualification cannot deploy.

Automatic snapshots and manual dispatches from `main` use
`test-<first 12 lowercase characters of the full commit SHA>`, for example
`test-8f3c2a1d92b4`. The manifest separately retains the complete 40-character
`commitSha`. Explicit `vX.Y.Z-test.N` tag deployments retain the exact tag as
`versionOrLabel`. Formal `vX.Y.Z` release numbering remains Git-tag-authoritative:
these test snapshot labels are not SemVer application/assembly versions, and
ordinary merges never create tags or change release versions. Stable production releases follow the [production setup guide](production-iis.md).

The responsibility boundary is deliberate:

- ASAP bootstrap owns ASAP directories and initial host configuration.
- The operator owns Windows, IIS, identities, certificates, permissions, SQL,
  Entra ID, and the GitHub Actions runner.
- Deployment operates against the already-provisioned host and verifies the
  running application.

`Deploy-Asap.ps1` requires the external application configuration to contain
`Environment.IsNonProduction=true` (a JSON boolean). After non-mutating host
preflight, it checks the configured ASAP application database and enforces
SIMPLE recovery, including when the exact artifact is already installed and
ready. An already-SIMPLE database needs no change; a change is queried again
and must be verified. A separately configured Hangfire database is not altered.

SqlPackage publishes with `ScriptDatabaseOptions=False` so generic DACPAC
database options do not overwrite environment policy. The explicit
post-deployment compatibility-level requirement of 160 still executes.
Production recovery mode is an operations decision and is not set by the
application DACPAC. `-ValidateOnly` validates the artifact without reading host
configuration or enforcing recovery.

## Existing DEVWEB upgrade

Before merging, confirm the current site and pool, external Config/application.json,
Config/deployment.json, receipt, backups and retained SQL plans under the existing
deployment identity. Resolve any pending deployment first. Keep the existing IIS
physical path, DataProtection-Keys directory, certificate thumbprint, application
discriminator, capture directory and historical logs. Verify that Application.LogPath
matches the OS common data root's clc-asap/Logs and that the runtime can write there.
Check that the runner can read the config and that capture is protected outside IIS.
Keep the legacy deployment.json in its current location. A second deployment.json,
orphaned deployment evidence, or an unreadable evidence directory blocks preflight.

If these checks pass, existing operational JSON and keys can remain unchanged.
Point any external JSON log parser at the new plaintext format before enabling it.
Restart after edits. Moving DEVWEB to the fresh-host layout is an optional,
separate maintenance operation with backups and receipt reconciliation.

## Step 1 - Copy The Provisioning Scripts

Copy `Initialize-AsapHost.ps1`, `Get-AsapDeploymentDirectory.ps1`, `Test-AsapHostAccess.ps1` and
`New-AsapDataProtectionCertificate.ps1` from the reviewed repository to the
host. A repository clone and the repository directory structure are not
required on the IIS server.

## Step 2 - Initialize

From an elevated PowerShell 7 session in the directory containing the copied
script, run:

```powershell
pwsh -File .\Initialize-AsapHost.ps1 -DeploymentTarget Dev -Initialize
```

The script creates the ASAP-owned structure and safe configuration templates:

```text
C:\ProgramData\clc-asap\
    Application\
    Config\
        application.json
    Keys\
    EmailCapture\
    Logs\
    Deployment\
        deployment.json
        Staging\
        Backups\
```

The generated `application.json` comes from the readable operational template
embedded in the bootstrap. The script substitutes the paths derived from
`RootPath` before writing the file.

Operators provision IIS resources, identities,
certificates, ACLs, SQL objects, Entra applications, and the runner separately. It never overwrites an
existing `application.json` or `deployment.json`.
`deployment-state.json` is absent initially; deployment writes it only after a
successful readiness check.

## Step 3 - Manually Configure Host Infrastructure

Complete all work in this section before validation.

### Install prerequisites and identities

Use two dedicated, environment-specific domain identities:

- **ASAP runtime identity:** the `ASAP` IIS app-pool identity. It runs the web
  application and connects to SQL with Windows Integrated Security.
- **ASAP deployment identity:** the GitHub Actions runner service identity. It
  controls the app pool, stages and replaces files, and performs deployment SQL
  operations.

Do not grant deployment, schema, or backup rights to the runtime identity.
Production must use separate identities.

Install and configure:

- IIS, its management tools, and the `WebAdministration` PowerShell module;
- the .NET 10 ASP.NET Core Hosting Bundle;
- PowerShell 7 (`pwsh`);
- `SqlPackage.exe` from the SQL Server DAC tooling;
- `sqlcmd.exe`, either on `PATH` or at the path in `deployment.json`;
- DNS and a trusted TLS certificate for the test hostname;
- a dedicated GitHub Actions self-hosted runner;
- network access to GitHub, SQL Server, Entra ID, and required providers.

Create and configure the `asap` app pool with its dedicated runtime identity
before provisioning the Data Protection certificate, so Windows can resolve
the account to its SID. From an elevated PowerShell 7 session, run:

```powershell
pwsh -File .\New-AsapDataProtectionCertificate.ps1 `
    -RuntimeIdentity 'DOMAIN\asap-test' `
    -PfxBackupPath 'X:\SecureBackup\asap-test-data-protection.pfx'
```

The backup directory must already exist and be secured by the operator. The
helper prompts twice for the PFX password as a secure string; it does not
accept, print, or persist that password. It creates an exportable,
environment-specific RSA certificate in `LocalMachine\My`, grants the resolved
runtime SID read access to its private key, verifies the PFX contains that
private key, and atomically replaces only the bootstrap certificate-thumbprint
placeholder in `application.json`.

If a real thumbprint is already configured, the helper retains that
certificate, requires it to resolve with a compatible private key, ensures the
requested runtime SID has read access, and exports a recovery PFX to the new
operator-selected path. It never silently rebinds the configuration or
overwrites an existing PFX. Securely retain the PFX and its separately managed
password before continuing.

### Apply filesystem and certificate permissions

Select the initialized deployment directory `C:\ProgramData\clc-asap\Application` while creating
the IIS site. Use narrow ACLs rather than broad inherited access.

| Resource | Runtime identity | Deployment identity |
| --- | --- | --- |
| `C:\ProgramData\clc-asap\Application` | Read and execute | Modify |
| `Config\application.json` | Read | Read |
| `Deployment\deployment.json` | None | Read |
| `Deployment\deployment-state.json` and its unique `.tmp`/`.bak` siblings | None | Read, write, delete/rename; replacement sibling also needs WRITE_DAC |
| `Keys` | Read, create, and modify | Read/traverse for preflight |
| `Logs` | List and create files. Grant inherited Modify on log files for rotation and retention. | As required for diagnostics |
| `EmailCapture` | Read and execute plus create files on this directory only. Grant write and delete on child files for temporary writes, rename and cleanup. | Read directory attributes and traverse for preflight |
| `Deployment\Staging` | None | Create, modify, and delete |
| `Deployment\Backups` | None | Create and modify |

Receipt publication needs create-file/list/traverse rights in its parent and
delete rights on the receipt and its temporary/backup siblings. Keep unrelated
configuration files explicitly read-only, with protected ACLs when parent
inheritance grants sibling file rights. Do not grant parent DeleteChild or broad
Modify over the directory containing deployment.json: that could permit deleting the read-only configuration.
The replacement file needs WRITE_DAC to preserve the existing receipt DACL;
metadata/ACL merge errors remain fatal. The deployment script does not change
host ACLs. `tests/test_deployment_receipts.ps1` verifies this layout with a native
Windows disposable ACL fixture under the current deployment-like token.

Give the runner list and traverse access to Config and to any existing legacy or
canonical deployment evidence directories it must inspect. Keep file ACLs narrow.
The read-only check verifies that the runtime can delete new and existing ASAP
log files through inherited file permissions or the Logs directory's delete-child
right. Confirm log rotation under the actual IIS identity.
Confirm the intended IIS identity can write to the Windows Application event log
and that operators can retrieve ASAP fallback events during commissioning.

Protect the `EmailCapture` DACL before enabling capture. Remove inherited
general-user access, retain administrator and SYSTEM control, and make the
runtime file rights inheritable by files. Keep the directory separate from the
ASAP deployment path. Captured HTML includes addresses and message bodies.

Restrict configuration-file modification to administrators. Grant the
deployment identity permission to query the `ASAP` site and app pool and to
stop/start the pool during deployment.

Install the trusted TLS certificate and configure its IIS HTTPS binding. These
are operator tasks; the bootstrap only validates their presence.

### Prepare SQL and Entra ID

1. Create the test ASAP and Hangfire databases. They may initially be the same
   database, but retain separate connection strings.
2. Grant the runtime identity only required application DML/EXECUTE rights and
   minimum runtime rights over existing Hangfire objects. Do not grant
   `db_owner`, schema deployment, or backup rights.
3. Grant the deployment identity rights to publish the ASAP DACPAC and install
   or upgrade the packaged Hangfire schema.
4. Verify both identities can connect to the intended databases with Windows
   Integrated Security, and that the runtime identity cannot perform schema or
   deployment operations.
5. Register the nonproduction Entra application with a Web platform. Configure
   `https://<test-host>/signin-oidc` as its redirect URI, enable ID tokens under
   the web authentication implicit/hybrid settings, record the client ID and
   allowed tenant IDs, and identify the initial super-admin. ASAP uses the
   signed ID token only and issues its own staff cookie. No Entra client secret
   or client certificate is required by ASAP.

DEV uses operator-provisioned SQL databases and its existing backup policy. Legacy DEV deployment.json files without DeploymentTarget remain usable only for Dev.

### Complete application.json

Edit the template at:

```text
C:\ProgramData\clc-asap\Config\application.json
```

Replace every remaining `REPLACE-*` placeholder. The certificate helper has
already replaced the Data Protection certificate-thumbprint placeholder. Keep:

- a nonproduction environment with `IsNonProduction: true` and a visible
  banner;
- separate runtime `AsapDatabase` and `HangfireDatabase` Integrated Security
  connection strings;
- Entra client ID, allowed tenants, and initial super-admin values;
- `DataProtectionKeysPath` as
  `C:\ProgramData\clc-asap\Keys`;
- the Data Protection certificate thumbprint;
- shared logging file options (an existing `Application.LogPath` may name the conventional Logs directory);
- `EmailSafety.CapturePath` as `C:\ProgramData\clc-asap\EmailCapture` for file capture;
- nonproduction recipient-domain restrictions;
- the `PatronLoginRateLimit` section with the template defaults unless a
  reviewed environment-specific policy requires different values;
- all Hangfire schedules and processing-limit keys in the template.

This host-owned file may contain sensitive operational configuration. Never
commit it or place it under `C:\ProgramData\clc-asap\Application`.
The published application resolves this file through Clc.Configuration.

For an existing DEVWEB host using file capture, preserve its protected capture
directory. When moving capture out of the legacy web directory, create
`C:\ProgramData\clc-asap\EmailCapture` explicitly, apply the ACL above and set
`EmailSafety.CapturePath` in `application.json`. The initializer preserves a
commissioned layout. Stop the old pool while reviewing `.artifacts\dev-email`
under the commissioned IIS physical path. If it contains messages, preserve
them in operator-approved protected storage, verify the copy and clear the
old directory before restarting or deploying. DEVWEB excludes the legacy
capture directory from web backups and checks for messages after stopping
the pool. Activation stops for operator action if any remain.

The Data Protection certificate above remains required and is unrelated to
Entra authentication credentials. ASAP's Entra login requires no client secret
or client certificate. The Data Protection certificate encrypts the persistent
ASP.NET Core key ring used for ASAP cookies, antiforgery, and protected values;
removing the Entra credential requirement does not remove that certificate or
its backup and recovery obligations.

The helper does not create Data Protection key files. On first successful
startup, ASP.NET Core generates the initial key ring under
`C:\ProgramData\clc-asap\Keys`, encrypts it with the configured
certificate, and owns later rotation. The recovery PFX/private key and the
generated `Keys` directory are both required disaster-recovery
material. Back them up securely and separately from ordinary deployment files,
along with the separately retained PFX password.

### Complete deployment.json

For a fresh host, edit the template at
`C:\ProgramData\clc-asap\Deployment\deployment.json`.
On an [existing DEVWEB host](#existing-devweb-upgrade), edit the commissioned
`C:\ProgramData\clc-asap\Config\deployment.json` and preserve its paths.

Use the following shape for a fresh host.

```json
{
  "DeploymentTarget": "Dev",
  "IisSiteName": "asap",
  "IisAppPoolName": "asap",
  "AllowSqlDataLoss": false,
  "DeploymentPath": "C:\\ProgramData\\clc-asap\\Application",
  "StagingRoot": "C:\\ProgramData\\clc-asap\\Deployment\\Staging",
  "BackupRoot": "C:\\ProgramData\\clc-asap\\Deployment\\Backups",
  "ExternalApplicationConfigPath": "C:\\ProgramData\\clc-asap\\Config\\application.json",
  "ReadinessUrl": "https://test.example.invalid/health/ready",
  "AsapDatabaseConnectionString": "Server=TEST-SQL;Database=AsapTest;Integrated Security=True;Encrypt=True;TrustServerCertificate=False",
  "HangfireDatabaseConnectionString": "Server=TEST-SQL;Database=AsapTest;Integrated Security=True;Encrypt=True;TrustServerCertificate=False",
  "SqlPackagePath": "C:\\Program Files\\Microsoft SQL Server\\DAC\\170\\SqlPackage.exe",
  "SqlCmdPath": "sqlcmd.exe"
}
```

The deployment SQL connections run as the deployment identity and use Windows
Integrated Security. Deployment preflight runs `dotnet Asap.Web.dll --clc-appdata-directory`
against the integrity-checked staged web payload and compares its Config/application.json
path with ExternalApplicationConfigPath. It then runs the staged application's read-only
`--asap-validate-configuration` command against that file. Runtime identity checks,
including certificate private-key access, remain part of commissioning.

### Configure IIS

1. Create app pool `asap` with **No Managed Code**, Integrated pipeline mode,
   `AlwaysRunning`, and the ASAP runtime identity.
2. Create site `asap` at `C:\ProgramData\clc-asap\Application` and assign app pool `asap`.
3. Enable site/application preload.
4. Add the HTTPS binding for the test hostname and trusted TLS certificate.
5. Confirm the deployment identity can inspect the site/app pool and stop/start
   the app pool through `WebAdministration`.
6. Leave the app pool stopped until validation succeeds and deployment is
   enabled.

### Configure the GitHub runner

1. Register a dedicated repository self-hosted runner on the IIS host.
2. Install it as a Windows service using the deployment identity.
3. Assign labels `self-hosted`, `windows`, `x64`, and `asap-test-iis`.
4. Restrict it to deployment; do not use it for PR or hosted build jobs.
5. Configure the `asap-test-iis` repository environment as described below.
6. Confirm the runner can reach GitHub and reports online.

The deployment job downloads the exact hosted-build artifact. It does not
check out or build the repository on the IIS host.
For a [named application layout](../../README.md#deployed-configuration-and-logs),
set `ASAP_DEPLOYMENT_CONFIG_PATH` in the runner service environment to the absolute
path of the commissioned `deployment.json`. Use the same runner setting for
test eligibility and activation.

### Required GitHub environment policy

An administrator must allow the **branch** `main` in the `asap-test-iis`
environment's selected deployment branches/tags policy, retaining the existing
**tag** rule `v*.*.*-test.*`. A tag-only policy blocks automatic main pushes
and manual main dispatches even when the repository enable gate is true.
Keep unrelated branches and production tags outside the allowed deployment
policy. Manual deployments from other reviewed refs still work where the
environment explicitly permits those refs; they do not gain a DEV SQL override
merely from an arbitrary label.

Unattended main deployment requires removing required reviewer approval and
any custom protection rule that demands human intervention. Account for any
configured wait timer: it delays deployment but does not itself require human
action. Review existing protection rules and change them deliberately if needed;
the normal PR review and required Full CI gates remain in place. The workflow cannot bypass an
environment approval or a branch/tag restriction. Repository implementation
does not change live environment policies, settings, secrets or runner
configuration. Host provisioning, runner registration/activation and first
successful live verification remain separately authorized operational work.

The job uses the environment with `deployment: false`: built-in environment
policy and variables still apply, but GitHub does not create an implicit
deployment record that could mark a safely skipped job as a successful new
activation. The host state and Actions summaries are authoritative. Custom
deployment-protection GitHub Apps require a deployment object and are
incompatible with this mode; an administrator must review any such proposed
protection before enabling unattended CD.

## Step 4 - Validate

Validate the selected DEV host:

```powershell
pwsh -File .\Initialize-AsapHost.ps1 -DeploymentTarget Dev -DeploymentIdentity DOMAIN\asap-deploy
```

Validation checks the ProgramData layout and JSON, unchanged placeholders,
canonical path and pointer contracts, the Data Protection certificate in
`LocalMachine\My`, .NET 10 Hosting Bundle, PowerShell and SQL tools. IIS
validation covers the configured ASAP site, physical path, app pool and HTTPS
binding. Host validation also checks that the ASAP configuration, keys, logs,
email captures, staging and backups are separate from the deployment directory.
Application domain validation remains owned by `ExternalConfigurationValidator`
at startup. Validation does not
repair or create anything and exits nonzero for blocking failures.
Validation is read-only. A failed validation never
triggers initialization or any other mutating setup.

The provisioning helper verifies the certificate, machine-key file, explicit
SID ACL, and exported PFX as the elevated operator. It does not impersonate the
IIS runtime identity. The application's startup Protect/Unprotect probe remains
the authoritative verification that the runtime identity can perform Data
Protection cryptographic operations.

Validation checks only that `ReadinessUrl` is configured correctly. It does
not request `/health/ready`; no application exists to answer it before the
first deployment.

## Step 5 - Enable Deployment

Only after validation succeeds, set the repository variable:

```text
ASAP_TEST_DEPLOYMENT_ENABLED=true
```

Keep the gate unset or false while any prerequisite is incomplete.
To disable automatic deployments, set `ASAP_TEST_DEPLOYMENT_ENABLED=false`
(or remove it). This same gate also disables manual/tag activation. Do not
cancel an activation already modifying SQL/IIS; let it finish, then change the
gate before the next run. There is no per-run data-loss approval toggle.

## Step 6 - Deploy And Verify

Once enabled, merge a reviewed PR to `main` and follow its `.NET baseline` push
run. Full CI success queues the tested package for DEVWEB without another
manual action. For an intentional manual deployment of `main`, run:

```text
gh workflow run dotnet.yml --repo clcdpc/asap-pocketbase --ref main -f deploy_test_iis=true
```

Explicit reviewed test-release tags such as `v1.0.0-test.1` continue to deploy
on matching tag pushes. They can also be dispatched from GitHub Actions:

```text
gh workflow run dotnet.yml --repo clcdpc/asap-pocketbase --ref v1.0.0-test.1 -f deploy_test_iis=true
```

To intentionally redeploy a previously tested revision, dispatch its existing
reviewed test tag or other explicitly permitted immutable ref and verify the
full commit in the resulting manifest/summary. Alternatively rerun the
deployment job from its original manual/tag workflow while the exact tested
artifact is still retained (14 days). Manual/tag deployment bypasses the
automatic freshness rule and still requires the enable/environment gates,
successful Full CI and all package/host checks. A rerun of an old automatic
main push remains automatic and will skip if superseded. If its artifact has
expired, dispatch the permitted ref to qualify and package that commit again.
Reruns and dispatches at historical refs execute that revision's workflow and
packaged installer. These new safeguards are not retroactive; use only reviewed
revisions with the required deployment policy, and never assume an old artifact
contains the current authorization/freshness checks.

The hosted job builds, tests, publishes, packages, and hashes the exact commit.
The ZIP excludes host-owned `application.json`, `deployment.json`, keys, logs,
staging data, and backups. The self-hosted job verifies the ZIP and manifest,
validates the two application-config pointers and existing IIS/SQL state, and
preflights the protected SQL plan before stopping the app pool. It retains the
previous web payload before stopping IIS, publishes required schema changes, replaces files, starts the
pool, and polls `/health/ready` with normal TLS validation.

### Automatic freshness and concurrency

The existing hosted reporting job first checks that a main push still matches
live `main`, avoiding an unnecessary privileged-runner allocation for an
already superseded artifact. Under the shared `asap-test-iis` concurrency
group, the installer checks live `main` and the last successful deployed
commit before SQL planning and again immediately before the first live
mutation. The candidate must still be `main` and descend from the recorded
commit (or equal it). Older/divergent revisions, including a backward force
push, are skipped; use an explicit manual dispatch for an intentional change
of revision. GitHub API/ancestry uncertainty fails closed before mutation.

GitHub's native `queue: max` retains up to 100 pending deployment jobs, with
`cancel-in-progress: false`. The default one-pending replacement policy could
discard a newer eligible run when an older workflow finishes late. The bounded
native queue avoids that loss without an external queue; final freshness checks
remain necessary because concurrency order is not guaranteed. A merge arriving
after the final check may let the active deployment finish; the newer qualified
run then follows. New merges never cancel an in-progress activation.
Exceeding GitHub's 100-pending limit needs operator investigation/rerun; this
workflow does not provide an unbounded queue.

The pinned actionlint version predates native `queue`; workflow lint suppresses
only that exact unsupported-key diagnostic. The executable safety contract
requires `queue: max` solely on the non-cancelling IIS job and rejects invalid
values or placement. Other workflow lint diagnostics remain errors.

### Persistent DEV SQL data-loss setting

The operator sets this host-owned policy in the commissioned `deployment.json`.
On existing DEVWEB, use `C:\ProgramData\clc-asap\Config\deployment.json`.
On a fresh DEV host, use `C:\ProgramData\clc-asap\Deployment\deployment.json`.

```json
{
  "AllowSqlDataLoss": true,
  "SqlDataLossTarget": {
    "machineName": "DEVWEB",
    "iisHostName": "devasap.clcohio.org",
    "sqlServerName": "OPERATOR-VERIFIED-CANONICAL-SQL-SERVER",
    "databaseName": "OPERATOR-VERIFIED-DEV-DATABASE"
  }
}
```

Merge these fields into the existing host file; retain its paths, tools, IIS
and connection settings. These are illustrative SQL placeholders, not verified
DEV SQL identities. Before enabling the switch, independently verify the exact
canonical SQL server/database reached by the deployment identity and confirm
that they are the intended disposable DEV target. Do not copy connection strings
or credentials into this policy or into logs.

`AllowSqlDataLoss` must be a JSON boolean. Missing or `false` keeps
`BlockOnPossibleDataLoss=True`; malformed values fail before deployment effects.
Bootstrap writes `false`. **True persists across subsequent authorized test deployments
until an operator changes it to false.** There is no automatic reset, approval
hash input, or per-run approval prompt. Setting it false restores the protected
publish path for subsequent deployments. It does not alter an already running
deployment, so change it between runs.

Production safety is independent of remembering to turn the setting off:

- the override requires an explicit test-tag label, or a strictly matched
  `test-<12 lowercase hex>` identity from the gated GitHub main push/manual-main
  dispatch receipt bound to the full tested commit, and the fixed DEVWEB machine and
  `devasap.clcohio.org` hostname, even if another host copies the setting;
- the actual configured site/pool/path and HTTPS binding must match;
- the external application configuration must have a real boolean
  `Environment.IsNonProduction=true` and Name Test, Development or Dev;
- runtime/deployment SQL connection targets must agree, and the connected
  `SERVERPROPERTY('ServerName')`/`DB_NAME()` must match the verified policy;
- system databases, ambiguous aliases and failover/file-attachment routing
  are rejected. An environment label/boolean alone is never proof of DEV.

Normal main pushes, explicit manual-main dispatches and `v1.0.0-test.NN` tag
pushes use this host setting automatically. A commit-based label alone grants
no permission: PRs, arbitrary branches, mismatched event SHAs, missing workflow
authorization and malformed labels fail before host access. Existing
activation, allowed-branch/tag environment policy, exact-commit Full CI and artifact
verification still apply. No GitHub Actions variable or new permission on
repository/environment variables is required. This does not change production
deployment configuration or repository security settings.
The IIS activation job is serialized for this target and never cancels an
already running activation when another main merge or test tag arrives.

### Plans and DEV authorization

SqlPackage's false flag permits **all** possible data-loss changes in a plan;
it is not a three-column SQL switch. Before stopping IIS or changing recovery
options, the installer generates and retains the complete `deployment.sql`,
`deployment.xml` and `plan.json`. Logs identify that the persistent override is
enabled and display plan alerts and operation counts. The workflow uploads
SQL-plan artifacts for automatic, tag and manual runs, including blocked runs, for
seven days.

On the independently verified DEV target, `AllowSqlDataLoss=true` authorizes
the complete tested DACPAC plan, including column/table drops, constraint
replacements and data motion. There is no per-object allowlist or extra
approval for individual schema changes. This permission remains enabled until
the operator sets it false. Treat DEV data as disposable while it is enabled.
Missing or false retains SqlPackage's normal possible-data-loss protection.
Malformed settings, target mismatches and invalid report formats still stop
before activation.

The plan receipt binds its exact tested DACPAC digest, target, commit and
enabled state to the generated SQL/report bytes. The DACPAC and plan integrity
are rechecked immediately before activation/execution; legitimate future
DACPAC pre/post script changes do not require updating a separate fingerprint
allowlist. The installer still executes the DACPAC's schema identity/version
preflight and then that exact checked script with `sqlcmd -b`, rather than
asking unprotected Publish to replan.
Schema identity/version guards, Hangfire checks, readiness and successful-state
recording remain mandatory. No database reset is performed.

Each plan receipt records source commit, target identity, SQL/report hash and
binary DACPAC digest. Same-source builds can change `Origin.xml` packaging
metadata; ZIP/manifest/DACPAC integrity is still checked independently for
every exact tested artifact.

Optional plan-only diagnostics remain available on a permitted test tag:

```text
gh workflow run dotnet.yml --repo clcdpc/asap-pocketbase --ref <reviewed-test-tag> -f deploy_test_iis=true -f test_sql_plan_only=true -f force_full_ci=true
```

This reads the target and writes plan files only. It does not execute pre/post
SQL, change recovery, stop/start IIS, replace web files, or record deployment
success. It works while the persistent setting is either enabled or disabled.
`-ValidateOnly` remains package-only and does not read host configuration.
The test.26 ZIP predates this setting: build/qualify the updated installer;
do not patch/repackage an old artifact.

SqlPackage documents the non-executing
[Script action](https://learn.microsoft.com/en-us/sql/tools/sqlpackage/sqlpackage-script?view=sql-server-ver17)
and the scope of
[BlockOnPossibleDataLoss](https://learn.microsoft.com/en-us/sql/tools/sqlpackage/sqlpackage-publish?view=sql-server-ver17).

### Verification Evidence

After the workflow succeeds, verify:

- `https://<test-host>/health/live` returns HTTP 200;
- `https://<test-host>/health/ready` returns HTTP 200 with
  `{"status":"healthy"}`;
- the configured site and app pool are started and the site's physical path
  matches `DeploymentPath` in the commissioned `deployment.json`;
- logs contain current application activity without secrets;
- Data Protection keys exist and the runtime identity can use the certificate;
- the initial super-admin can complete Entra sign-in;
- `deployment-state.json` records the expected label, exact commit, ZIP hash,
  DACPAC hash, deployment time, source (`automatic`, `manual` or `tagged`),
  successful outcome, target environment `DEVWEB` and Actions run ID/attempt/URL
  where available. Existing state files remain readable; new fields are optional
  on old records.

The Actions deployment summary shows Environment, Deployment, full Commit link,
Source, Status, reason and run link. `Success` means activation, readiness and
state recording completed. `Already deployed and healthy` means the exact
recorded artifact matched the installed web payload and passed readiness
without a new activation. `SQL plan only`
is diagnostic. `Skipped (superseded; no activation)` identifies stale automatic
runs and leaves the last successful state untouched; a green safely-skipped
job is not evidence of a new deployment. Read the state file on DEVWEB to
identify the last successful installation, and follow its run URL to CI
evidence. After a failed mutation, inspect SQL and web files too; the last
successful state is not proof that those files remain installed or healthy.

Initial activation is already recorded above. A newer installation claim needs
its own exact receipt with actual activation/readiness/state recording.
On an exact-release retry, a missing, modified or extra installed file sends
DEVWEB through normal protected activation, including backup, replacement,
readiness and receipt publication. External captures survive replacement.
An installed filesystem link blocks verification and backup. Inspect the link
and its target before removing the link and retrying deployment.
Backups are not automatically pruned.

## Failure Behavior

- For superseded runs, read the hosted/deployment summary reason and follow
  the current main run. A pending eligible run remains queued; do not cancel an
  active mutation to accelerate it. Failed freshness/API verification is a
  failure, not a skipped success. For a genuine queue-limit/missing-artifact
  issue, use a permitted intentional dispatch after checking the recorded state.
- For failed activation, inspect the failing Actions step, uploaded SQL plan
  (seven-day retention), retained host plan/backup paths and last successful
  `deployment-state.json` and any reported receipt recovery candidates. A failed
  run or uncertain publication cannot establish deployment success from a
  receipt alone; a skipped run leaves previous state untouched.
- Package, configuration, path, IIS, SQL, or pointer preflight failures occur
  before the app pool is stopped and leave the live site untouched.
- A failed backup leaves the pool untouched. A stop failure before any schema
  or file mutation restores a previously Started pool; an initially Stopped
  pool remains stopped. Transitional pool states fail before activation.
- Once a DACPAC/Hangfire execution or web replacement has been attempted, any
  failure causes a bounded attempt to stop the pool. Partial SQL execution is
  possible; there is no automatic restart or restoration of old web files.
  Inspect SQL/files and confirm compatibility before separately authorizing recovery.
- A readiness or state-write failure also stops the pool, retains new files and
  the prior web backup for repair-forward, and does not report deployment success.
  State writing serializes the complete UTF-8 (no BOM) receipt, flushes/closes a
  unique sibling temporary file, then renames it for initial creation or uses
  same-volume `File.Replace` with a unique backup for an existing receipt. Only
  confirmed publication permits disposal of that previous-receipt backup.
  Publication errors retain every remaining temporary/backup/destination
  candidate and identify their paths. Windows replacement can fail after renaming
  the old destination; do not delete candidates or automatically retry activation.
  Inspect the candidates and installed SQL/web state under operator review.
  See [ReplaceFileW](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-replacefilew)
  and [File.Replace](https://learn.microsoft.com/en-us/dotnet/api/system.io.file.replace?view=net-10.0)
  for partial-failure and ACL semantics. This does not make Web/database deployment
  atomic, provide rollback, or guarantee power-loss durability. An older receipt
  is historical evidence and cannot establish installed contents or current health.
- Recovery failures report uncertain pool state while retaining the original
  deployment error and backup path. A terminated/killed runner cannot guarantee
  catch/finally recovery. This implementation does not inspect or repair a pool
  left stopped by an earlier installer, including test.26.
- Deployment performs no automatic SQL backup, database rollback, file
  rollback, or production deployment behavior.

Never commit runner tokens, PATs, connection secrets, certificates,
private keys, Data Protection keys, or either host-local JSON file.
