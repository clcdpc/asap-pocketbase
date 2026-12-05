# Commission production IIS

The existing Full CI workflow builds one release ZIP. Production activation is enabled separately from DEVWEB. An operator must commission the host, access controls, providers and recovery procedures before authorizing the first release.

## Provision the host

1. On Windows Server, install IIS with WebAdministration, the .NET 10 Hosting Bundle, PowerShell 7.5 or newer, SqlPackage and ODBC sqlcmd. Use `asap` for the site and pool and `<CommonApplicationData>\clc-asap\Application` for the IIS physical path. Configure the pool for No Managed Code, a dedicated Windows runtime identity and the Production ASP.NET Core environment. Keep the runner on a separate deployment identity. The single pool must own all workers using these databases.
2. Provision production DNS and a trusted TLS certificate. Bind the production hostname and port to this site. Confirm that the host itself resolves and trusts the HTTPS name used for readiness. Leave the pool stopped for initial setup.
3. Copy `Initialize-AsapHost.ps1`, `Get-AsapDeploymentDirectory.ps1`, `Test-AsapHostAccess.ps1` and the Data Protection helper together to the server. Generate the two production examples in the host-owned ProgramData layout:

   ```powershell
   .\Initialize-AsapHost.ps1 -DeploymentTarget Production -Initialize
   ```

   Edit `C:\ProgramData\clc-asap\Config\application.json` and `C:\ProgramData\clc-asap\Deployment\deployment.json`. The initializer preserves existing files. Set the site, pool, actual deployment path and HTTPS `/health/ready` URL. Keep config, keys, logs, backups and staging outside the replaceable web directory. Apply the [shared filesystem and certificate ACL table](test-iis-activation.md#apply-filesystem-and-certificate-permissions), including the narrow receipt-replacement permissions.
4. Provision a distinct Data Protection certificate with `New-AsapDataProtectionCertificate.ps1 -EnvironmentName Production -RuntimeIdentity <runtime-account> -PfxBackupPath <secured-new-pfx-path>`. Use the [certificate procedure](test-iis-activation.md#install-prerequisites-and-identities) to grant private-key access, verify the PFX, and retain its password separately. Back up the persistent key ring after first startup and on rotation. Both the key files and certificate are needed to recover protected settings and sessions.
5. Register an Entra Web application with the production `https://<host>/signin-oidc` redirect and ID tokens enabled. Set the client ID, allowed tenant IDs and initial super-admin in application.json. Retain the production environment name, JSON boolean `IsNonProduction: false`, persistent key path, certificate thumbprint and shared log policy. Configure the intended timezone, schedules and limits.

The initializer creates `Application`, `Config`, `Keys`, `Logs`,
`Deployment/Staging` and `Deployment/Backups` under the OS common data directory.
Successful receipts, pending markers and retained production SQL plans belong under
`Deployment`. File capture also requires a protected `EmailCapture` directory.
The IIS runtime needs read/execute on Application, read on application.json,
modify on Keys and Logs, and access to the certificate private key. Reserve
Deployment and write access to Application for the deployment identity.

## Provision and protect SQL

On SQL Server 2022, pre-create empty ASAP and Hangfire databases, or one empty database for both roles. Choose recovery models, storage, backup frequency and retention with the DBA. The installer requires an existing user database and preserves its recovery model.

- Use Windows Integrated Security in both files. For each role the runtime and deployment connection strings must specify the same server and catalog. Use the standard generated connection options. Have the DBA independently identify each target with `SELECT SERVERPROPERTY('ServerName'), DB_NAME();` in the intended database. Enter the exact results, including case, in `deployment.json`. The initializer generates this section:

  ```json
  {
    "DeploymentTarget": "Production",
    "AllowSqlDataLoss": false,
    "ProductionSqlTargets": {
      "AsapDatabase": { "ServerName": "REPLACE-ASAP-SERVER-IDENTITY", "DatabaseName": "REPLACE-ASAP-DATABASE" },
      "HangfireDatabase": { "ServerName": "REPLACE-HANGFIRE-SERVER-IDENTITY", "DatabaseName": "REPLACE-HANGFIRE-DATABASE" }
    }
  }
  ```

- Grant the runtime identity only application DML/EXECUTE and Hangfire runtime access. Pre-provision database users and appropriate grants for first startup. Keep database ownership, DDL and backup permissions off this account. Grant the deployment identity the scoped DACPAC/Hangfire installation rights, metadata visibility, and DBA-approved permissions for backup and verification. SQL Server's service identity needs space and read/write access to its default backup directory. Verify these permissions before enablement. [Microsoft backup checksums](https://learn.microsoft.com/en-us/sql/relational-databases/backup-restore/enable-or-disable-backup-checksums-during-backup-or-restore-sql-server) and [VERIFYONLY permissions](https://learn.microsoft.com/en-us/sql/t-sql/statements/restore-statements-verifyonly-transact-sql).
- Before schema work on an existing database the installer takes a uniquely named full `COPY_ONLY` backup with checksums and runs `RESTORE VERIFYONLY WITH CHECKSUM`. It logs the database and filename. A shared database needs one backup. Only a database with no user objects, verified metadata visibility and no previous deployment receipt qualifies for the initial empty-database path. An unidentified populated database, a wrong target or a failed backup blocks activation before IIS stops. Include the backup files in operational retention and off-host protection. Rehearse an actual restore with the normal backup/log chain and recovery keys.

## Authorize releases in GitHub

The serialized production job reads the last successful host receipt before SQL backups or activation. Major, minor and patch numbers determine release order, so a queued `v1.9.0` following `v1.10.0` fails. A retry of the same version requires the same full commit SHA. An invalid production receipt blocks the release. Preserve the receipt when provisioning or recovering the host.

1. Protect `main` with reviewed changes and the required **Build, test and package** check. Require trusted review of workflow, packaging and installer changes.
2. Configure active tag rulesets covering stable version tags (a broader `v*.*.*` pattern also covers existing test releases, so account for DEV release actors). Restrict creation to the authorized release team or release app. Use separate update/deletion restrictions without a routine release-actor bypass. Preserve tag immutability and control administrative bypass.
3. Create the `asap-production` environment with selected **tag** deployment restrictions, no branches, required production reviewers and prevention of self-review. Restrict bypass. A tag filter is only a coarse filter. The workflow also requires a new stable numeric `vX.Y.Z` push and checks the tag's current commit and its ancestry on main.
4. Isolate the production Windows runner in a dedicated restricted runner group with the `asap-production` label. Grant access only to this repository and the reviewed `.github/workflows/dotnet.yml` at the authorized release ref. For an exact-ref allowlist, add the intended `@refs/tags/vX.Y.Z` before creating the protected tag and retire old entries under change control. Ensure branch/PR workflows and other repositories cannot schedule jobs on the host, including jobs that omit the environment. Verify the organization's runner-group workflow restrictions are available and enforced before bringing the runner online. [GitHub runner group access](https://docs.github.com/en/enterprise-cloud@latest/actions/how-tos/manage-runners/self-hosted-runners/manage-access).
5. After host validation and approval, set the **repository** variable `ASAP_PRODUCTION_DEPLOYMENT_ENABLED` to exactly `true`. Leave it disabled during setup. Avoid environment overrides of this variable. Production has its own serialized, non-cancelling deployment queue.

For a [named application layout](../../README.md#deployed-configuration-and-logs),
set `ASAP_DEPLOYMENT_CONFIG_PATH` in the production runner service environment to
the absolute path of the commissioned `deployment.json`.

## Validate, release and verify

Run `.\Initialize-AsapHost.ps1 -DeploymentTarget Production -DeploymentIdentity DOMAIN\asap-deploy` for read-only host validation. The IIS checks cover the configured ASAP site, physical path, app pool and HTTPS binding. Host validation also checks that ASAP's persistent directories are separate from its deployment directory. Resolve every reported error. Under the intended identities, verify SQL connectivity, filesystem access and private-key access. Confirm the production hostname reaches only this site. Preserve the result with commissioning evidence.

Prepare the Polaris host URL, access ID/key, staff domain, admin user/password, workstation and system Polaris user IDs, and organization/branch mappings. Configure them in their owning application settings. For Postmark, provision the verified sender, server token, protected System credential, scoped From addresses and intended delivery mode. Review queues and sandbox/live settings before admitting work. Keep provider canaries and any real patron or mailbox action under separate operational authorization. [Email operations and live-test procedure](../operations/test-email.md).

During the authorized release window, select the reviewed commit reachable from main, allow its release ref in the runner policy and have an authorized actor create and push its new stable tag. Inspect the tag run's exact SHA, all three Full CI suites, package validation and production environment approval. The host consumes the qualified ZIP after digest verification, checks the host and SQL identities, plans any DACPAC change, protects existing data, stops workers, installs schemas and starts the verified payload.

For a fresh database, have the initial super-admin ready to sign in as soon as the pool starts. Save the System Polaris settings and protected credentials during the ten-minute HTTPS readiness window. Settings access works once both schemas are healthy. Deployment readiness additionally requires locally usable Polaris configuration. Keep staff traffic closed during this step. If the window expires, follow the failed-release procedure.

Confirm the production job reports `deployed` or `already-deployed`. Verify the receipt in `Deployment\deployment-state.json` matches the target, tag, SHA, ZIP digest and successful activation run. An exact-artifact retry leaves that receipt in place. It checks for an unresolved marker, hashes the installed web files against the qualified manifest, checks SQL and requires HTTPS readiness. A payload mismatch stops the retry for reconciliation. Confirm schema 13 at compatibility 160, Hangfire schema 9, staff Entra sign-in, effective library scope, logs and worker health. Record these alongside the release run. A skipped job produces no new receipt. Provider validation and recovery rehearsal have their own evidence.

## Recover a failed release

Inspect the failing step, SQL output and retained host SQL plan under `Deployment\Staging\sql-plan-<run>-<attempt>`. Prior web payloads are under `Deployment\Backups`. Preserve these, SQL backup filenames, the successful receipt and any receipt `.tmp` or `.bak` files. Planning and backup take place before activation. For a failure confined to that phase, confirm the marker is absent and the prior site is intact, correct the cause and retry the authorized tag run.

Immediately before stopping the pool, the installer exclusively creates and flushes `Deployment\deployment-state.json.in-progress` with the candidate tag, commit, ZIP digest and workflow run/attempt. Commission its ACL alongside the receipt. The deployment identity needs directory list/traverse and create-file rights and inherited read, write and delete access on the new marker. Keep the runtime identity off these files and retain the protected ACLs on the two configuration files. Verify create, read and delete under the actual runner identity with a disposable sibling during commissioning.

The installer removes the marker only after schema verification, HTTPS readiness and publication of the successful receipt. Any marker, including an empty or incomplete one, blocks ordinary deployment. A stopped runner can leave the pool running and a receipt publication error can leave either receipt in place.

1. Suspend production approvals and confirm the deployment process has exited. Isolate traffic and workers. Keep the pool stopped while database and web compatibility are uncertain. Preserve the marker, all receipt candidates and the recovery evidence above outside the live paths.
2. Have the DBA and application owner identify the actual databases, inspect schema changes and data against the retained plan, and compare installed web bytes to the qualified package. Correlate the marker, artifacts, logs and backups with the exact workflow run. For a partial deployment, complete the approved forward repair or perform operator-managed recovery with a compatible database, web payload and keys. A downgrade requires a separate recovery decision.
3. Establish and document a consistent baseline before authorizing another run. Verify the full deployed DACPAC state as well as both schema versions, installed web identity and HTTPS readiness for an installed release. Reconcile the successful receipt with that verified release and its original qualification evidence. For an interrupted first installation, a retry from an empty baseline requires independently verified empty databases and the original pre-install web state.
4. Record the baseline, evidence and operator approval. Only then archive the live marker outside `Deployment`, re-enable approvals and retry the authorized tag run. If the state cannot be established, retain the marker and continue operator-led recovery.
