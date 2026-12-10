# Production IIS Deployment

## 1. Install prerequisites

On the production web server, install:

- [IIS (Web Server role)](https://learn.microsoft.com/en-us/windows-server/networking/core-network-guide/cncg/server-certs/install-the-web-server-web1), including management tools and the WebAdministration PowerShell module.
- [.NET 10 ASP.NET Core Hosting Bundle](https://dotnet.microsoft.com/en-us/download/dotnet/10.0) — select **Hosting Bundle** under ASP.NET Core Runtime for Windows. Install IIS first; repair the bundle if it was installed before IIS.
- [PowerShell 7.5 or newer](https://learn.microsoft.com/en-us/powershell/scripting/install/install-powershell-on-windows#install-the-msi-package) — use a supported stable Windows x64 MSI.
- [SqlPackage](https://learn.microsoft.com/en-us/sql/tools/sqlpackage/sqlpackage-download) — use the standalone Windows download or MSI.
- [Microsoft ODBC Driver for SQL Server](https://learn.microsoft.com/en-us/sql/connect/odbc/download-odbc-driver-for-sql-server) — install before sqlcmd.
- [Microsoft Command Line Utilities for SQL Server (ODBC sqlcmd)](https://learn.microsoft.com/en-us/sql/tools/sqlcmd/sqlcmd-download-install#download-and-install-sqlcmd-odbc) — use the Windows x64 ODBC version, not Go sqlcmd.

On existing production and test IIS hosts, schedule a maintenance window to
install the ASP.NET Core Hosting Bundle for .NET 10.0.16 or a later .NET 10 patch.
Restart IIS and use `dotnet --list-runtimes` to verify that both
`Microsoft.NETCore.App` and `Microsoft.AspNetCore.App` are at 10.0.16 or later
on the .NET 10 line. This updates the shared runtime used by the deployed
application. [Microsoft security advisory](https://github.com/advisories/GHSA-jhxf-6qff-p2jg)

## 2. Provision service accounts

Provision two dedicated Windows service accounts. The operator creates the
accounts and manages local group membership.

- Run the IIS application pool as a non-administrator runtime account.
- Run the GitHub Actions runner service as a deployment account in local
  Administrators. Its filesystem access comes from that group.

## 3. Initialize the application directories and permissions

Copy the following files from `scripts/deployment` into a temporary directory on the server:

- `Initialize-AsapHost.ps1`
- `Get-AsapDeploymentDirectory.ps1`
- `Set-AsapHostPermissions.ps1`
- `Test-AsapHostAccess.ps1`
- `New-AsapDataProtectionCertificate.ps1`

Keep the scripts together. From an elevated PowerShell 7 session, run:

```powershell
.\Initialize-AsapHost.ps1 `
    -DeploymentTarget Production `
    -Initialize `
    -RuntimeIdentity 'DOMAIN\asap-runtime'
```

The command creates the directories and JSON templates under the OS common
application data directory and applies NTFS permissions before IIS setup.
Automated ACL provisioning requires this directory layout.

```text
C:\ProgramData\clc-asap\
    Application\
    Config\
        application.json
    Keys\
    Logs\
    Deployment\
        deployment.json
        deployment-state.json (written by deployment)
        Staging\
        Backups\
    EmailCapture\ (optional)
```

On an existing standard-layout host, stop the app pool and pause deployments
before rerunning the same command. Reruns restore ACL inheritance in the managed
directories while preserving configuration, keys, logs, and deployment evidence.
Omit `-RuntimeIdentity` to create directories and templates only.

### Permissions reference

Administrators and SYSTEM retain Full Control.

| Directory | Runtime identity |
| --- | --- |
| ASAP host root | Read, list, and traverse on the root only |
| `Application`, `Config` | Read and execute |
| `Keys`, `Logs` | Modify |
| `Deployment` | None |
| `EmailCapture` when configured | Modify |

For optional file capture, set `EmailSafety.DeliveryMode` to `capture` and
`EmailSafety.CapturePath` to the `EmailCapture` directory directly under
the host root. Rerun initialization before enabling delivery.

### Named application directories

Run `dotnet Asap.Web.dll --clc-appdata-directory` from the qualified payload to
identify the named host root under common application data. Use that root
in place of `C:\ProgramData\clc-asap` throughout this guide. Pass it to
initialization and validation with `-RootPath`, and pass its
`Config\application.json` path to the certificate helper with
`-ApplicationConfigPath`. Set the runner service's `ASAP_DEPLOYMENT_CONFIG_PATH`
to the absolute path of the commissioned `deployment.json`.
The installer verifies the published application's discovery output against
`ExternalApplicationConfigPath`.

## 4. Configure IIS

Create the IIS site and application pool using the following settings:

| Setting | Value |
| --- | --- |
| Site name | `asap` |
| Application pool | `asap` |
| Physical path | `C:\ProgramData\clc-asap\Application` |
| .NET CLR version | No Managed Code |
| Managed pipeline mode | Integrated |
| Identity | Dedicated runtime account |
| Maximum worker processes | 1 |
| ASPNETCORE_ENVIRONMENT | `Production` |

Configure production DNS and an HTTPS binding with a trusted certificate. Verify that the server resolves and trusts its own production hostname. This pool must own all workers using the databases.

Leave the application pool stopped.

## 5. Configure Data Protection

From the same elevated PowerShell session, run the certificate helper, substituting your runtime account and secure backup location:

```powershell
.\New-AsapDataProtectionCertificate.ps1 `
    -EnvironmentName Production `
    -RuntimeIdentity 'DOMAIN\asap-runtime' `
    -PfxBackupPath 'X:\SecureBackup\asap-production.pfx'
```

The backup directory must already exist and be secured.

The script provisions the certificate, grants private-key access, exports and verifies a recovery PFX and updates the certificate thumbprint in `application.json`.

Securely retain the PFX and its password separately. Back up the persistent `Keys` directory after first startup and on rotation. Both the keys and certificate are required for recovery.

## 6. Prepare SQL Server

Create empty production ASAP and Hangfire databases on SQL Server 2022. Both may use the same database.

- Grant the runtime account application DML/EXECUTE and Hangfire runtime permissions only; no database ownership, DDL or backup rights.
- Grant the deployment account schema installation, metadata visibility, backup and verification permissions.
- Configure database recovery models and regular backups.
- Verify SQL Server has sufficient space and access to its default backup directory.

Do not manually install the database schemas. The deployment workflow handles this.

Run the following against each intended database and retain the exact results, including case:

```sql
SELECT SERVERPROPERTY('ServerName'), DB_NAME();
```

These values are required in `deployment.json` to prevent deployment against an unintended database.

## 7. Configure Microsoft Entra ID

Create a production application registration with:

- Web redirect URI: `https://<production-hostname>/signin-oidc`
- ID tokens enabled under the Web authentication implicit/hybrid settings.
- Appropriate tenant access.

Record the application client ID, allowed tenant IDs and initial super-admin account.

An Entra client secret is not required.

## 8. Complete the configuration files

### Application configuration

Edit:

`C:\ProgramData\clc-asap\Config\application.json`

Complete all remaining placeholders, including:

- ASAP and Hangfire SQL connection strings.
- Entra client ID and allowed tenants.
- Initial super-admin details.

Review the Data Protection settings, business timezone, logging settings and background job schedules.

Retain `Environment.Name` as `Production` and `Environment.IsNonProduction` as `false`.

### Deployment configuration

Edit:

`C:\ProgramData\clc-asap\Deployment\deployment.json`

Complete:

- IIS site and application pool names, if different from the defaults. Use the
  initialized `Application` directory for both the IIS physical path and
  `DeploymentPath`.
- HTTPS readiness URL: `https://<production-hostname>/health/ready`
- ASAP and Hangfire deployment connection strings.
- `ProductionSqlTargets` using the exact SQL server and database identities recorded earlier.
- SqlPackage and sqlcmd paths, if not available on PATH.

Use Windows Integrated Security. The application and deployment connection strings must target the same databases.

Retain `DeploymentTarget` as `Production` and `AllowSqlDataLoss` as `false`.

## 9. Configure GitHub Actions

| Setting | Required configuration |
| --- | --- |
| Runner | Dedicated to this repository, with the deployment service account in local Administrators |
| Runner labels | `self-hosted`, `Windows`, `X64`, `asap-production` |
| Environment | `asap-production` |
| Environment tag policy | Allow `v*.*.*` tags |
| Environment branch policy | None |
| Administrator bypass of environment protections | Disabled |
| Required environment reviewers, wait timer and required secrets | None |
| Deployment trigger | New stable `vX.Y.Z` tag |
| Repository variable | `ASAP_PRODUCTION_DEPLOYMENT_ENABLED` |
| Required CI check | Build, test and package |

Apply an **Active** Actions execution policy targeting all workflows. Use its
actor restriction to allow only explicitly authorized, trusted CLC users.
The repository-specific runner relies on this independently enforced policy.
Authorized actors must be trusted with administrative access to the production
host because the runner service runs as a local administrator.
[GitHub workflow execution policies](https://docs.github.com/en/actions/how-tos/administer/control-workflow-execution)

- Require pull requests and the **Build, test and package** status check on the default branch (`main`).
- Restrict version tag creation to authorized release actors. Use a separate tag
  immutability ruleset that blocks updates and deletions with an empty bypass list.

Do not bring the production runner online until these restrictions are enforced.

Leave `ASAP_PRODUCTION_DEPLOYMENT_ENABLED` disabled until host validation passes. Do not override the repository variable at environment scope.

## 10. Validate the host

From elevated PowerShell, validate the non-administrator runtime account and
the deployment account in local Administrators. Validation is read-only.

```powershell
.\Initialize-AsapHost.ps1 `
    -DeploymentTarget Production `
    -RuntimeIdentity 'DOMAIN\asap-runtime' `
    -DeploymentIdentity 'DOMAIN\asap-deploy'
```

Resolve all reported errors.

Verify SQL connectivity, filesystem permissions, certificate access and logging (including Windows Application event-log fallback) under the intended service accounts. Confirm that persistent application data is not exposed through IIS and that the production hostname reaches only the intended site. Record the validation results.

## 11. Deploy the first release

Before deploying, have the production Polaris credentials, connection settings, organization mappings and Postmark configuration ready.

1. Set the repository variable `ASAP_PRODUCTION_DEPLOYMENT_ENABLED` to `true` after host validation.
2. Select the reviewed commit on `main`.
3. Have an authorized release actor create and push a new stable release tag, such as `v1.0.0` if unused. This tag constitutes deliberate production deployment authorization.

The workflow validates the stable tag against the exact commit reachable from
`main` and requires all three Full CI suites and package validation. The
production job verifies the package commit, release label and SHA-256 digest
before extraction. It then installs the database schemas, deploys the
application files and starts IIS.

**First deployment:** Sign in as the initial super-admin and save the System Polaris settings and credentials within the ten-minute readiness window. Keep general staff and patron access restricted until validation is complete.

## 12. Verify the deployment

- [ ] Production deployment reports `deployed` or `already-deployed`.
- [ ] `/health/ready` returns HTTP 200.
- [ ] `Deployment\deployment-state.json` matches the target, release tag, commit, package digest and successful deployment run.
- [ ] No unresolved `.in-progress` marker remains.
- [ ] ASAP schema 13, compatibility level 160, and Hangfire schema 9 are installed.
- [ ] Staff Entra sign-in and library access work.
- [ ] Application logs and background workers operate correctly.
- [ ] Polaris integration has been tested.
- [ ] Postmark configuration and delivery have been tested.
- [ ] Database, Data Protection and configuration backups are protected.

Review queued work and sandbox/live email settings before admitting traffic. Use controlled test requests and recipients with separate authorization for real provider mutations and email delivery. See the [email testing procedure](../operations/test-email.md).

## Subsequent deployments

Create and push a new stable release tag using the same authorization procedure. Host initialization does not need to be repeated.

The deployment workflow verifies release identity and ordering, preserves the database recovery model, protects existing databases before schema changes, and replaces the application files while preserving configuration, keys and logs. Preserve the successful receipt; older tags and same-version tags pointing at different commits are rejected. Exact-artifact retries check the installed files, SQL and readiness.

Existing databases requiring schema changes receive a full `COPY_ONLY` backup with checksums and `RESTORE VERIFYONLY WITH CHECKSUM` before activation. Only verified empty databases with no prior receipt qualify for the initial-install exemption. Retain backups off-host according to the production backup policy and rehearse an actual restore with the normal backup/log chain and recovery keys.

## Failed deployments

Review the GitHub Actions failure and retained deployment evidence:

| Location | Contents |
| --- | --- |
| `Logs` | Application logs |
| `Deployment\Staging` | SQL plans and staged files |
| `Deployment\Backups` | Previous application files |
| `Deployment\deployment-state.json` | Last successful deployment |
| `Deployment\deployment-state.json.in-progress` | Unresolved deployment attempt |

For a preflight failure with no pending marker and no changes to the existing installation, correct the problem and retry the authorized release.

If a pending marker exists (even if empty or malformed):

1. Set `ASAP_PRODUCTION_DEPLOYMENT_ENABLED` to `false` and pause the production
   runner. An already-running deployment continues after you disable future
   deployments. Confirm the deployment process has exited before continuing.
2. Isolate traffic and stop the application pool.
3. Preserve the marker, receipts (including `.tmp` and `.bak` candidates), SQL plans, backup filenames and backups.
4. With the DBA and application owner, establish a consistent database and application baseline through forward repair or compatible recovery. Treat a downgrade as a separate recovery decision.
5. Verify the full DACPAC state, both schema versions, installed application bytes against the qualified artifact, deployment receipt and readiness as applicable. For an interrupted first installation, retry from an empty baseline only after verifying empty databases and the original pre-install web state.

Archive the pending marker outside `Deployment` only after the recovered state has been verified, documented and approved. If the baseline is uncertain, retain the marker. Do not delete it simply to permit another deployment.

Do not restart an older application against a potentially incompatible database.
