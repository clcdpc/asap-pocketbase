$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$DeploymentTarget = 'Dev'

$scriptPath = Join-Path (Split-Path -Parent $PSScriptRoot) 'scripts/deployment/Deploy-Asap.ps1'
$tokens = $null
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($scriptPath, [ref] $tokens, [ref] $errors)
if ($errors.Count) { throw 'Deployment script must parse.' }
foreach ($definition in $ast.FindAll({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] }, $false)) {
    Invoke-Expression $definition.Extent.Text
}
function Assert-True([bool] $Condition, [string] $Message) {
    if (-not $Condition) { throw $Message }
}
function Assert-Failure([scriptblock] $Action, [string] $Pattern) {
    try { & $Action }
    catch {
        if ($_.Exception.Message -notlike $Pattern) { throw "Expected '$Pattern', got '$($_.Exception.Message)'." }
        return
    }
    throw "Expected failure '$Pattern'."
}

$fixture = Join-Path ([IO.Path]::GetTempPath()) ('asap-automatic-test-' + [guid]::NewGuid().ToString('N'))
try {
    New-Item -ItemType Directory -Path $fixture | Out-Null
    $commit = '8f3c2a1d92b456789012345678901234567890ab'
    $label = 'test-8f3c2a1d92b4'
    Assert-CommitDeploymentLabel -Label $label -Commit $commit
    foreach ($bad in @('test-8f3c2a1d92b5', 'test-8F3C2A1D92B4', 'TEST-8f3c2a1d92b4', 'test-anything', 'test-8f3c2a1d92b4-extra', 'test-')) {
        Assert-Failure { Assert-CommitDeploymentLabel -Label $bad -Commit $commit } '*first 12 lowercase*'
    }
    Assert-Failure { Assert-CommitDeploymentLabel -Label $label -Commit $commit.ToUpperInvariant() } '*first 12 lowercase*'
    foreach ($tag in @('v1.2.0-test.28', 'v1.2.0')) {
        Assert-CommitDeploymentLabel -Label $tag -Commit $commit
    }

    $eligibilityOutput = Join-Path $fixture 'eligibility.outputs'
    $previousOutputPath = $env:GITHUB_OUTPUT
    try {
        $env:GITHUB_OUTPUT = $eligibilityOutput
        Write-DeploymentEligibilityResult `
            -Decision 'eligible' `
            -ReasonCode 'eligible' `
            -Reason 'Current main passed the fixture freshness check.' `
            -Source 'automatic'
        $eligibilityValues = @(Get-Content -LiteralPath $eligibilityOutput)
        Assert-True ($eligibilityValues -join "`n" -ceq "decision=eligible`nreason_code=eligible`nreason=Current main passed the fixture freshness check.`nsource=automatic") 'Eligibility must emit all four canonical output fields.'

        foreach ($invalidOutput in @(
            @{ Decision = 'Eligible'; ReasonCode = 'eligible'; Reason = 'Fixture reason'; Source = 'automatic' },
            @{ Decision = 'eligible'; ReasonCode = 'ELIGIBLE'; Reason = 'Fixture reason'; Source = 'automatic' },
            @{ Decision = 'eligible'; ReasonCode = 'eligible'; Reason = 'Fixture reason'; Source = 'Automatic' },
            @{ Decision = 'eligible'; ReasonCode = 'not-applicable'; Reason = 'Fixture reason'; Source = 'automatic' },
            @{ Decision = 'skip'; ReasonCode = 'main-moved'; Reason = 'Fixture reason'; Source = 'manual' },
            @{ Decision = 'eligible'; ReasonCode = 'unknown'; Reason = 'Fixture reason'; Source = 'automatic' }
        )) {
            Assert-Failure { Write-DeploymentEligibilityResult @invalidOutput } '*'
        }
        Assert-Failure {
            Write-DeploymentEligibilityResult -Decision 'eligible' -ReasonCode 'eligible' -Reason '' -Source 'automatic'
        } '*'
        Assert-Failure {
            Write-DeploymentEligibilityResult -Decision 'eligible' -ReasonCode 'eligible' -Reason '   ' -Source 'automatic'
        } '*Deployment eligibility reason is missing*'
        Assert-True ((Get-Content -LiteralPath $eligibilityOutput) -join "`n" -ceq ($eligibilityValues -join "`n")) 'Invalid eligibility outputs must not append partial fields.'
    }
    finally {
        $env:GITHUB_OUTPUT = $previousOutputPath
    }

    # Exercise the real HTTP adapter with a disposable API boundary. No live
    # GitHub/DEVWEB request is made, and API errors must not echo credentials.
    $env:GH_TOKEN = 'fixture-read-only-token'
    $script:apiFailure = $false
    $script:apiCancellation = $false
    $script:apiHeadSha = $commit
    $script:apiCompareStatus = 'ahead'
    $script:apiMergeBaseSha = 'c' * 40
    function Invoke-RestMethod {
        param($Uri, $Method, $Headers, $TimeoutSec)
        Assert-True ($Uri.StartsWith('https://api.github.com/repos/clcdpc/asap-pocketbase/', [StringComparison]::Ordinal) -and $Method -eq 'Get' -and $TimeoutSec -eq 30) 'Freshness must query the pinned repository using bounded read-only HTTP.'
        Assert-True ($Headers.Authorization -ceq 'Bearer fixture-read-only-token') 'GitHub token must be a header, never a URL or log field.'
        if ($script:apiCancellation) { throw [System.OperationCanceledException]::new('fixture cancellation') }
        if ($script:apiFailure) { throw 'failure containing fixture-read-only-token' }
        if ($Uri.EndsWith('/git/ref/heads/main', [StringComparison]::Ordinal)) {
            return [pscustomobject]@{ object = [pscustomobject]@{ sha = $script:apiHeadSha } }
        }
        if ($Uri.EndsWith("/compare/$('c' * 40)...$commit", [StringComparison]::Ordinal)) {
            return [pscustomobject]@{
                status = $script:apiCompareStatus
                merge_base_commit = [pscustomobject]@{ sha = $script:apiMergeBaseSha }
            }
        }
        throw "Unexpected fixture API path: $Uri"
    }
    Assert-True ((Get-GitHubDeploymentData -Path 'git/ref/heads/main').object.sha -ceq $commit) 'Freshness adapter must return the full GitHub commit.'
    $eligible = Get-AutomaticDeploymentEligibility -Commit $commit -State $null
    Assert-True ($eligible.Decision -ceq 'eligible' -and $eligible.ReasonCode -ceq 'eligible' -and
        -not [string]::IsNullOrWhiteSpace($eligible.Reason)) 'Current main without a recorded deployment must be explicitly eligible.'
    $script:apiHeadSha = 'e' * 40
    $staleEligibility = Get-AutomaticDeploymentEligibility -Commit $commit -State $null
    Assert-True ($staleEligibility.Decision -ceq 'skip' -and $staleEligibility.ReasonCode -ceq 'main-moved' -and
        $staleEligibility.Reason -like 'Superseded: current main is*') 'A newer main head must produce an explicit skip reason code and reason.'
    $script:apiHeadSha = $commit
    $ancestorState = [pscustomobject]@{ commitSha = 'c' * 40 }
    $ancestorEligibility = Get-AutomaticDeploymentEligibility -Commit $commit -State $ancestorState
    Assert-True ($ancestorEligibility.Decision -ceq 'eligible') 'A recorded ancestor must permit automatic deployment.'
    $script:apiCompareStatus = 'diverged'
    $divergedEligibility = Get-AutomaticDeploymentEligibility -Commit $commit -State $ancestorState
    Assert-True ($divergedEligibility.Decision -ceq 'skip' -and $divergedEligibility.ReasonCode -ceq 'recorded-deployment-not-ancestor' -and
        $divergedEligibility.Reason -like 'Superseded: recorded deployment*unrelated*') 'Diverged ancestry must produce a proven skip.'
    $script:apiCompareStatus = 'ahead'
    Assert-Failure { Assert-AutomaticDeploymentEligible -Commit $commit -State ([pscustomobject]@{ commitSha = 'invalid' }) } '*Recorded deployment commit is invalid*'
    $script:apiFailure = $true
    Assert-Failure { Get-GitHubDeploymentData -Path 'git/ref/heads/main' } 'Could not verify deployment source with GitHub; no activation is authorized.'
    Assert-Failure { Get-AutomaticDeploymentEligibility -Commit $commit -State $null } 'Could not verify deployment source with GitHub; no activation is authorized.'
    $script:apiFailure = $false
    $script:apiCancellation = $true
    try { $null = Get-GitHubDeploymentData -Path 'git/ref/heads/main'; throw 'Expected GitHub cancellation to propagate.' }
    catch [System.OperationCanceledException] { Assert-True ($_.Exception.Message -eq 'fixture cancellation') 'GitHub cancellation must keep its original reason.' }
    $script:apiCancellation = $false
    $env:GH_TOKEN = ''
    Assert-Failure { Get-GitHubDeploymentData -Path 'git/ref/heads/main' } '*read-only GitHub token*'

    $legacyStatePath = Join-Path $fixture 'legacy-state.json'
    [IO.File]::WriteAllText($legacyStatePath, (@{
        schemaVersion = 1; versionOrLabel = 'v1.2.0-test.28'; commitSha = $commit
        deploymentZipSha256 = 'b' * 64; dacpacSha256 = 'd' * 64; deployedUtc = '2026-11-02T00:00:00.000Z'
    } | ConvertTo-Json))
    Assert-True ((Read-DeploymentState -StatePath $legacyStatePath).commitSha -ceq $commit) 'Existing schema-1 deployment state must remain readable without new metadata.'

    # Use real archive validation to prove manifest/full-SHA/label integrity.
    $package = Join-Path $fixture 'package'
    foreach ($directory in @('web/Database', 'deployment', 'hangfire/1.8.25')) {
        New-Item -ItemType Directory -Path (Join-Path $package $directory) -Force | Out-Null
    }
    foreach ($file in @('web/Asap.Web.dll', 'web/staff.js', 'web/Database/Asap.Database.dacpac', 'deployment/Deploy-Asap.ps1', 'deployment/Get-AsapDeploymentDirectory.ps1', 'hangfire/1.8.25/install.sql')) {
        [IO.File]::WriteAllText((Join-Path $package $file), $file)
    }
    $identity = Get-WebPayloadIdentity -WebRoot (Join-Path $package 'web')
    $manifest = [ordered]@{
        schemaVersion = 1; deploymentKind = 'asap-test-iis'; versionOrLabel = $label; commitSha = $commit
        buildUtc = '2026-11-03T00:00:00.000Z'; applicationSchemaVersion = 13; hangfireSchemaVersion = 9
        dacpacSha256 = (Get-FileHash (Join-Path $package 'web/Database/Asap.Database.dacpac')).Hash.ToLowerInvariant()
        hangfireInstallSha256 = (Get-FileHash (Join-Path $package 'hangfire/1.8.25/install.sql')).Hash.ToLowerInvariant()
        webPayloadSha256 = $identity.Hash; webFileCount = $identity.FileCount; webPayloadBytes = $identity.Bytes
    }
    $number = 0
    foreach ($case in @(
        @{ Label = $label; Commit = $commit; Valid = $true },
        @{ Label = 'v1.2.0-test.28'; Commit = $commit; Valid = $true },
        @{ Label = 'test-8f3c2a1d92b5'; Commit = $commit; Valid = $false },
        @{ Label = $label; Commit = '0' * 40; Valid = $false },
        @{ Label = $label; Commit = $commit.Substring(0, 12) + ('0' * 28); Valid = $false }
    )) {
        $number++
        $manifest.versionOrLabel = $case.Label
        $manifest.commitSha = $case.Commit
        [IO.File]::WriteAllText((Join-Path $package 'manifest.json'), ($manifest | ConvertTo-Json))
        $zip = Join-Path $fixture "package-$number.zip"
        Compress-Archive -Path (Join-Path $package '*') -DestinationPath $zip
        $arguments = @{ ZipPath = $zip; ExpectedHash = (Get-FileHash $zip).Hash; ExpectedCommit = $commit; ExpectedLabel = $case.Label; StagingPath = Join-Path $fixture "stage-$number" }
        if ($case.Valid) {
            $archive = Test-DeploymentArchive @arguments
            Assert-True ($archive.Manifest.commitSha -ceq $commit -and $archive.Manifest.versionOrLabel -ceq $case.Label) 'Archive must preserve full commit and exact label independently.'
        }
        else { Assert-Failure { Test-DeploymentArchive @arguments } '*' }
    }

    # Run the actual entrypoint statements in isolated processes with disposable
    # archive, host/SQL/IIS and GitHub HTTP fixtures.
    $main = ($ast.EndBlock.Statements | Where-Object { $_ -isnot [Management.Automation.Language.FunctionDefinitionAst] } |
        ForEach-Object { $_.Extent.Text }) -join "`n"
    Copy-Item (Join-Path (Split-Path -Parent $scriptPath) 'Get-AsapDeploymentDirectory.ps1') $fixture
    $harness = Join-Path $fixture 'entrypoint.ps1'
    $preamble = @'
param([string] $Mode, [string] $ScriptPath, [string] $EventsPath)
$DeploymentTarget = 'Dev'
$tokens = $null; $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($ScriptPath, [ref] $tokens, [ref] $errors)
foreach ($definition in $ast.FindAll({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] }, $false)) { Invoke-Expression $definition.Extent.Text }
function Event([string] $Text) { Add-Content -LiteralPath $EventsPath -Value $Text }
$ExpectedCommitSha = '8f3c2a1d92b456789012345678901234567890ab'
$ExpectedDeploymentLabel = 'test-8f3c2a1d92b4'
$ExpectedZipSha256 = 'b' * 64; $DeploymentZip = 'fixture'; $ConfigPath = 'fixture'
$ReadinessTimeoutSeconds = 1; $ReadinessPollSeconds = 1
$ValidateOnly = $false; $CheckDeploymentEligibility = $Mode -like 'preflight-*'; $SqlPlanOnly = $Mode -eq 'plan-main'
$SqlPlanOutputDirectory = Split-Path -Parent $EventsPath
$env:GITHUB_ACTIONS = 'true'; $env:GITHUB_REPOSITORY = 'clcdpc/asap-pocketbase'
$env:GITHUB_SHA = $ExpectedCommitSha; $env:GITHUB_REF = 'refs/heads/main'; $env:GITHUB_EVENT_NAME = 'push'
$env:ASAP_TEST_DEPLOYMENT_ENABLED = 'true'; $env:EXPLICIT_TEST_DEPLOYMENT = 'false'
$env:GITHUB_RUN_ID = '123'; $env:GITHUB_RUN_ATTEMPT = '2'; $env:GH_TOKEN = 'fixture-read-only-token'
$env:GITHUB_OUTPUT = "$EventsPath.outputs"
$env:GITHUB_EVENT_PATH = "$EventsPath.event.json"
$receipt = @{ repository = @{ full_name = $env:GITHUB_REPOSITORY }; ref = 'refs/heads/main'; after = $ExpectedCommitSha; deleted = $false }
switch ($Mode) {
    'pr' { $env:GITHUB_EVENT_NAME = 'pull_request' }
    'branch' { $env:GITHUB_REF = 'refs/heads/other'; $receipt.ref = $env:GITHUB_REF }
    'wrong-repository' { $receipt.repository.full_name = 'outsider/asap-pocketbase' }
    'disabled' { $env:ASAP_TEST_DEPLOYMENT_ENABLED = 'false' }
    'outside-actions' { $env:GITHUB_ACTIONS = 'false' }
    'wrong-sha' { $env:GITHUB_SHA = 'c' * 40 }
    'wrong-event-sha' { $receipt.after = 'c' * 40 }
    'wrong-event-type' { $receipt.after = $true }
    'wrong-receipt-ref' { $receipt.ref = $true }
    'deleted' { $receipt.deleted = $true }
    'mismatched-label' { $ExpectedDeploymentLabel = 'test-8f3c2a1d92b5' }
    'malformed-label' { $ExpectedDeploymentLabel = 'test-whatever' }
    'manual-main' { $env:GITHUB_EVENT_NAME = 'workflow_dispatch'; $env:EXPLICIT_TEST_DEPLOYMENT = 'true'; $receipt.ref = 'main'; $receipt.inputs = @{ deploy_test_iis = 'true' } }
    'manual-not-requested' { $env:GITHUB_EVENT_NAME = 'workflow_dispatch'; $receipt.ref = 'main'; $receipt.inputs = @{ deploy_test_iis = 'false' } }
    'tagged' { $ExpectedDeploymentLabel = 'v1.2.0-test.28'; $env:GITHUB_REF = "refs/tags/$ExpectedDeploymentLabel" }
    'preflight-manual-main' { $env:GITHUB_EVENT_NAME = 'workflow_dispatch'; $env:EXPLICIT_TEST_DEPLOYMENT = 'true'; $receipt.ref = 'main'; $receipt.inputs = @{ deploy_test_iis = 'true' } }
    'preflight-tagged' { $ExpectedDeploymentLabel = 'v1.2.0-test.28'; $env:GITHUB_REF = "refs/tags/$ExpectedDeploymentLabel" }
    'manual-branch' { $ExpectedDeploymentLabel = 'manual-other'; $env:GITHUB_REF = 'refs/heads/other'; $env:GITHUB_EVENT_NAME = 'workflow_dispatch' }
}
if ($Mode -like 'production-*') {
    $DeploymentTarget = 'Production'
    $ExpectedDeploymentLabel = 'v1.2.0'
    $env:GITHUB_REF = "refs/tags/$ExpectedDeploymentLabel"
    $env:ASAP_PRODUCTION_DEPLOYMENT_ENABLED = 'true'
    $receipt.ref = $env:GITHUB_REF
    $receipt.created = $true
    if ($Mode -eq 'production-disabled') { $env:ASAP_PRODUCTION_DEPLOYMENT_ENABLED = 'TRUE' }
    if ($Mode -eq 'production-dispatch') { $env:GITHUB_EVENT_NAME = 'workflow_dispatch' }
}
[IO.File]::WriteAllText($env:GITHUB_EVENT_PATH, ($receipt | ConvertTo-Json -Depth 5))
if ($Mode -eq 'bad-receipt') { [IO.File]::WriteAllText($env:GITHUB_EVENT_PATH, '{broken') }
$script:statePath = "$EventsPath.state.json"
$script:archive = [pscustomobject]@{
    Manifest = [pscustomobject]@{ versionOrLabel = $ExpectedDeploymentLabel; commitSha = $ExpectedCommitSha; dacpacSha256 = 'd' * 64 }
    DacpacHash = 'd' * 64; ZipHash = 'b' * 64; WebRoot = 'fixture'; DacpacPath = 'fixture'; HangfireScriptPath = 'fixture'
}
$script:state = if ($Mode -like 'repair-*' -or $Mode -in @('already-deployed', 'linked-release', 'unhealthy', 'stale', 'newer-state', 'diverged-state', 'ancestor-state', 'state-changed', 'preflight-newer-state', 'preflight-diverged-state', 'preflight-invalid-state')) {
    [pscustomobject]@{ schemaVersion = 1; versionOrLabel = $ExpectedDeploymentLabel; commitSha = $ExpectedCommitSha; dacpacSha256 = 'd' * 64; deploymentZipSha256 = 'b' * 64; deployedUtc = '2026-11-02T00:00:00.000Z' }
} else { $null }
if ($Mode -like 'repair-*' -or $Mode -in @('already-deployed', 'linked-release', 'unhealthy')) {
    $script:archive.WebRoot = Join-Path (Split-Path -Parent $EventsPath) 'package/web'
    $hash = (Get-WebPayloadIdentity $script:archive.WebRoot).Hash
    $script:archive.Manifest | Add-Member -NotePropertyName webPayloadSha256 -NotePropertyValue $hash
    Copy-Item -LiteralPath $script:archive.WebRoot -Destination "$EventsPath.web" -Recurse
    [IO.File]::WriteAllText("$EventsPath.capture.html", 'retained outside web')
    $script:state | ConvertTo-Json | Set-Content -LiteralPath $script:statePath
    switch ($Mode) {
        'repair-missing' { [IO.File]::Delete("$EventsPath.web/staff.js") }
        'repair-modified' { [IO.File]::WriteAllText("$EventsPath.web/staff.js", 'modified') }
        'repair-extra' { [IO.File]::WriteAllText("$EventsPath.web/extra", 'unexpected') }
        'repair-failure' { [IO.File]::WriteAllText("$EventsPath.web/extra", 'unexpected') }
        'repair-legacy' {
            $null = [IO.Directory]::CreateDirectory("$EventsPath.web/.artifacts/dev-email")
            [IO.File]::WriteAllText("$EventsPath.web/.artifacts/dev-email/message.html", 'legacy')
            [IO.File]::WriteAllText("$EventsPath.web/.artifacts/keep.txt", 'ordinary backup')
        }
        'linked-release' {
            $null = [IO.Directory]::CreateDirectory("$EventsPath.external")
            [IO.File]::WriteAllText("$EventsPath.external/keep.txt", 'external contents')
            $linkType = if ($IsWindows) { 'Junction' } else { 'SymbolicLink' }
            $null = New-Item -ItemType $linkType -Path "$EventsPath.web/Database/assets" -Target "$EventsPath.external"
        }
    }
}
if ($Mode -in @('newer-state', 'diverged-state', 'ancestor-state', 'preflight-newer-state', 'preflight-diverged-state')) { $script:state.commitSha = 'c' * 40 }
if ($Mode -eq 'preflight-invalid-state') { $script:state.commitSha = 'invalid' }
if ($Mode -eq 'state-changed') { $script:state.dacpacSha256 = 'e' * 64 }
$script:headReads = 0
$script:stateReads = 0
function Get-GitHubDeploymentData {
    param($Path)
    Event "github:$Path"
    if ($Path -ceq 'commits/refs%2Ftags%2Fv1.2.0') { return @{ sha = $ExpectedCommitSha } }
    if ($Path -ceq "compare/$ExpectedCommitSha...refs%2Fheads%2Fmain?per_page=1") {
        $base = if ($Mode -eq 'production-unreachable') { 'c' * 40 } else { $ExpectedCommitSha }
        return @{ status = 'ahead'; merge_base_commit = @{ sha = $base } }
    }
    if ($Mode -eq 'preflight-cancelled') { throw [System.OperationCanceledException]::new('fixture cancellation') }
    if ($Mode -in @('api-failure', 'preflight-api-failure')) { throw 'fixture API unavailable' }
    if ($Path -eq 'git/ref/heads/main') {
        $script:headReads++
        $sha = if ($Mode -in @('stale', 'preflight-stale') -or ($Mode -eq 'head-changed' -and $script:headReads -eq 2)) { 'e' * 40 } else { $ExpectedCommitSha }
        return [pscustomobject]@{ object = [pscustomobject]@{ sha = $sha } }
    }
    if ($Path -cne "compare/$('c' * 40)...$ExpectedCommitSha") { throw "Wrong ancestry request $Path" }
    $status = switch ($Mode) { { $_ -in @('newer-state', 'preflight-newer-state') } { 'behind' }; { $_ -in @('diverged-state', 'preflight-diverged-state', 'state-changed') } { 'diverged' }; default { 'ahead' } }
    return [pscustomobject]@{ status = $status; merge_base_commit = [pscustomobject]@{ sha = 'c' * 40 } }
}
function Read-HostConfiguration {
    param($Path)
    Event 'host'
    return [pscustomobject]@{
        AllowSqlDataLoss = $Mode -in @('automatic', 'automatic-again', 'manual-main', 'tagged')
        SqlDataLossTarget = [pscustomobject]@{ machineName = 'DEVWEB' }
        ProductionSqlTargets = @{ AsapDatabase = @{ ServerName = 'SQL'; DatabaseName = 'App' }; HangfireDatabase = @{ ServerName = 'SQL'; DatabaseName = 'Jobs' } }
        StagingRoot = Split-Path -Parent $EventsPath; StatePath = $script:statePath
        DeploymentPath = "$EventsPath.web"; BackupRoot = "$EventsPath.backups"
        ExternalApplicationConfigPath = 'fixture'; IisSiteName = 'ASAP'; IisAppPoolName = 'ASAP'; ReadinessUrl = 'https://devasap.clcohio.org/health/ready'
        ExternalConfiguration = 'fixture'; SqlCmdPath = 'fixture'; SqlPackagePath = 'fixture'
        AsapDatabaseConnectionString = 'fixture'; HangfireDatabaseConnectionString = 'fixture'
    }
}
function Test-DeploymentArchive {
    param($ZipPath, $ExpectedHash, $ExpectedCommit, $ExpectedLabel, $StagingPath)
    Event "archive:$StagingPath"
    $null = New-Item -ItemType Directory -Path $StagingPath -Force
    return $script:archive
}
function Test-PublishedApplicationConfiguration {
    param($WebRoot, $ExternalApplicationConfigPath)
    Event 'pointer'
    if ($Mode -in @('invalid-config', 'preflight-invalid-config')) { throw 'Published application rejected the external configuration.' }
}
function Import-Module {
    [CmdletBinding()] param([string] $Name)
    if ($Name -cne 'WebAdministration') { throw "Unexpected management module: $Name" }
}
function Get-Website {
    [CmdletBinding()] param([string] $Name)
    if ($Name -cne 'ASAP') { throw 'Only the configured IIS site is available.' }
    Event 'iis'
    return @{ PhysicalPath = "$EventsPath.web"; ApplicationPool = 'ASAP' }
}
function Get-WebApplication { throw 'IIS application enumeration is unavailable.' }
function Get-WebVirtualDirectory { throw 'IIS virtual directory enumeration is unavailable.' }
function Get-WebBinding {
    [CmdletBinding()] param([string] $Name, [string] $Protocol)
    if ($Name -cne 'ASAP' -or $Protocol -cne 'https') { throw 'Expected the configured HTTPS site.' }
    return @{ bindingInformation = '*:443:devasap.clcohio.org' }
}
function Read-DeploymentState {
    param($StatePath)
    $script:stateReads++
    Event "state-read:$script:stateReads"
    return $script:state
}
function Assert-SqlDataLossTarget { param($Config, $ExpectedTarget) Event 'target'; return $Config.SqlDataLossTarget }
function New-DacpacPlan {
    param($Config, $Archive, $Target, $OutputDirectory, [switch] $AllowSqlDataLoss)
    Event "plan:$([bool] $AllowSqlDataLoss)"
    if ($Mode -eq 'state-changed') { $script:state.commitSha = 'c' * 40 }
    return @{ ReportPath = 'fixture' }
}
function Read-DacpacPlanReport { param($Path) Event 'protected-report' }
function Invoke-ProductionDatabaseCheck {
    param($Config, $Role, $Operation, $AllowFresh)
    Event "$Operation/$Role"
    if ($Mode -eq 'production-backup-failure' -and $Operation -eq 'Backup') { throw 'Backup failed' }
}
function Assert-DevSqlPlan { param($Plan) Event 'plan-checked' }
function Get-HangfireSchemaVersion { param($SqlCmdPath, $ConnectionString) Event 'hangfire'; return 9 }
function Set-NonProductionDatabaseRecovery { param($ExternalConfiguration, $SqlCmdPath, $ConnectionString) Event 'recovery-write' }
function Test-Ready { param($Uri, $TimeoutSeconds, $PollSeconds) Event 'ready'; return $Mode -notin @('unhealthy', 'repair-failure') }
function Get-WebAppPoolState { return @{ Value = 'Started' } }
function Stop-AsapAppPool { Event 'stop' }
function Start-AsapAppPool { Event 'start' }
$activate = (Get-Command Invoke-AsapDeployment).ScriptBlock
function Invoke-AsapDeployment {
    param($Config, $Archive, $NeedsDacpac, $NeedsHangfire, [switch] $AllowSqlDataLoss, $SqlPlan, $Source, $TimeoutSeconds, $PollSeconds)
    Event "activation:$Source/$([bool] $AllowSqlDataLoss)"
    if ($Mode -like 'repair-*') {
        & $activate @PSBoundParameters
        return
    }
    Write-DeploymentState -Path $Config.StatePath -Manifest $Archive.Manifest -ZipHash $Archive.ZipHash -Source $Source
}
'@
    [IO.File]::WriteAllText($harness, $preamble + "`n" + $main)
    $denied = @('pr', 'branch', 'wrong-repository', 'disabled', 'outside-actions', 'wrong-sha', 'wrong-event-sha', 'wrong-event-type', 'wrong-receipt-ref', 'deleted', 'mismatched-label', 'malformed-label', 'bad-receipt', 'manual-not-requested', 'plan-main')
    $preflightModes = @('preflight-eligible', 'preflight-stale', 'preflight-newer-state', 'preflight-diverged-state', 'preflight-invalid-state', 'preflight-api-failure', 'preflight-cancelled', 'preflight-manual-main', 'preflight-tagged')
    $productionModes = @('production-success', 'production-backup-failure', 'production-disabled', 'production-dispatch', 'production-unreachable')
    $repairs = @('repair-missing', 'repair-modified', 'repair-extra', 'repair-failure', 'repair-legacy')
    $invalidConfigModes = @('invalid-config', 'preflight-invalid-config')
    foreach ($mode in @('automatic', 'automatic-again', 'automatic-default', 'manual-main', 'tagged', 'manual-branch', 'stale', 'newer-state', 'diverged-state', 'ancestor-state', 'head-changed', 'state-changed', 'api-failure', 'already-deployed', 'linked-release', 'unhealthy') + $repairs + $preflightModes + $invalidConfigModes + $denied + $productionModes) {
        $eventsPath = Join-Path $fixture "$mode.events"
        $output = & (Get-Process -Id $PID).Path -NoLogo -NoProfile -File $harness -Mode $mode -ScriptPath $scriptPath -EventsPath $eventsPath 2>&1
        $exitCode = $LASTEXITCODE
        $events = @(if (Test-Path $eventsPath) { Get-Content $eventsPath })
        $outputs = if (Test-Path "$eventsPath.outputs") { Get-Content "$eventsPath.outputs" -Raw } else { '' }
        $outputText = $output -join [Environment]::NewLine
        $archiveEvent = @($events | Where-Object { $_ -like 'archive:*' } | Select-Object -Last 1)
        if ($archiveEvent.Count -gt 0) {
            $stagingPath = $archiveEvent[0].Substring('archive:'.Length)
            Assert-True (-not (Test-Path -LiteralPath $stagingPath)) "$mode must remove temporary package staging on every exit path."
        }
        if ($mode -in $invalidConfigModes) {
            Assert-True ($exitCode -ne 0 -and $outputText -like '*Published application rejected the external configuration*' -and
                ($events -join ',') -like 'host,archive:*,pointer' -and $events.Count -eq 3 -and
                $outputs -notmatch 'decision=|deployment_status=' -and -not (Test-Path "$eventsPath.state.json")) "$mode must stop before IIS, SQL or receipt work."
            continue
        }
        if ($mode -in $productionModes) {
            Assert-True ($events -notcontains 'recovery-write' -and $events -notcontains 'plan:True') 'Production must preserve SQL recovery and data-loss protection.'
            if ($mode -eq 'production-success') {
                Assert-True ($exitCode -eq 0 -and ($events -join ',') -like '*plan:False,protected-report,Preflight/AsapDatabase,Preflight/HangfireDatabase,Backup/AsapDatabase,activation:tagged/False*') "Production sequencing failed: $output"
                Assert-True ((Get-Content "$eventsPath.state.json" -Raw | ConvertFrom-Json).targetEnvironment -ceq 'Production') 'Success must record the correct target.'
            }
            else {
                Assert-True ($exitCode -ne 0 -and -not ($events -like 'activation:*')) "$mode must fail before activation."
                if ($mode -ne 'production-backup-failure') { Assert-True ($events -notcontains 'host') "$mode must fail before host access." }
            }
            continue
        }
        if ($mode -in $denied) {
            Assert-True ($exitCode -ne 0 -and $events.Count -eq 0) "Untrusted $mode must fail before host/archive/SQL access: $output"
            continue
        }
        if ($mode -in $preflightModes) {
            if ($mode -in @('preflight-api-failure', 'preflight-invalid-state', 'preflight-cancelled')) {
                Assert-True ($exitCode -ne 0 -and $outputs -notmatch 'decision=' -and
                    $events -notcontains 'recovery-write' -and -not ($events -like 'activation:*')) "$mode must fail closed without emitting a skip decision or mutating the target: $output"
                if ($mode -eq 'preflight-cancelled') { Assert-True ($outputText -like '*fixture cancellation*') 'Preflight cancellation must retain its original cancellation reason.' }
            }
            else {
                Assert-True ($exitCode -eq 0 -and $events -contains 'iis') "Expected a successful eligibility check against the configured IIS site for $mode. Output: $output"
                Assert-True ($events -notcontains 'recovery-write' -and -not ($events -like 'activation:*') -and
                    -not ($events -like 'plan:*') -and -not (Test-Path "$eventsPath.state.json")) "$mode must remain read-only and must not write deployment state."
                if ($mode -in @('preflight-eligible', 'preflight-manual-main', 'preflight-tagged')) {
                        Assert-True ($outputs -match 'decision=eligible' -and $outputs -match 'reason_code=.+\r?\nreason=.+') "$mode must emit a complete eligible decision, reason code and reason."
                    if ($mode -eq 'preflight-manual-main') {
                        Assert-True ($outputs -match 'source=manual' -and $outputs -match 'reason_code=not-applicable' -and
                            -not ($events -like 'github:*')) 'Authorized manual main preflight must preserve manual routing and bypass automatic freshness.'
                    }
                    elseif ($mode -eq 'preflight-tagged') {
                        Assert-True ($outputs -match 'source=tagged' -and $outputs -match 'reason_code=not-applicable' -and
                            -not ($events -like 'github:*')) 'Tagged preflight must preserve tag routing and bypass automatic freshness.'
                    }
                    else {
                        Assert-True ($outputs -match 'source=automatic' -and $outputs -match 'reason_code=eligible' -and
                            $events -contains 'github:git/ref/heads/main') 'Automatic preflight must verify current main.'
                    }
                }
                else {
                    Assert-True ($outputs -match 'decision=skip' -and $outputs -match 'reason=Superseded:') "$mode must emit a proven freshness skip and reason."
                    if ($mode -eq 'preflight-stale') { Assert-True ($outputs -match 'reason_code=main-moved') 'A stale main head must be identified by its structured reason code.' }
                    else { Assert-True ($outputs -match 'reason_code=recorded-deployment-not-ancestor') 'A divergent recorded deployment must be identified by its structured reason code.' }
                    if ($mode -eq 'preflight-stale') { Assert-True (@($events | Where-Object { $_ -like 'github:compare/*' }).Count -eq 0) 'A stale main artifact must skip without an unnecessary ancestry request.' }
                    if ($mode -ne 'preflight-stale') { Assert-True (@($events | Where-Object { $_ -like 'github:compare/*' }).Count -gt 0) 'Recorded deployment freshness must use the existing GitHub ancestry comparison.' }
                }
            }
            continue
        }
        if ($mode -eq 'api-failure') {
            Assert-True ($exitCode -ne 0 -and $events -notcontains 'recovery-write' -and -not ($events -like 'activation:*')) 'Unverifiable freshness must fail before mutation.'
            continue
        }
        if ($mode -in @('stale', 'newer-state', 'diverged-state', 'head-changed', 'state-changed')) {
            Assert-True ($exitCode -ne 0) "$mode must fail once deployment execution has started: $output"
            Assert-True ($events -notcontains 'recovery-write' -and -not ($events -like 'activation:*') -and
                $outputs -notmatch 'deployment_status=skipped' -and -not (Test-Path "$eventsPath.state.json")) "$mode must fail before mutation and must not report a successful skip or write a receipt."
            if ($mode -in @('stale', 'newer-state', 'diverged-state')) { Assert-True (-not ($events -like 'plan:*')) "$mode must fail before SQL planning when already stale at deploy start." }
            if ($mode -in @('head-changed', 'state-changed')) {
                Assert-True (@($events | Where-Object { $_ -like 'plan:*' }).Count -gt 0) "$mode must change after planning has begun."
                Assert-True ($outputText -like '*blocked before target mutation*') "$mode must explain that the final automatic guard blocked mutation."
            }
            if ($mode -eq 'state-changed') {
                Assert-True (@($events | Where-Object { $_ -like 'state-read:*' }).Count -eq 2) 'The late guard must re-read deployment state after planning.'
            }
            continue
        }
        if ($mode -eq 'linked-release') {
            Assert-True ($exitCode -ne 0 -and $outputText -like '*Web payload contains a filesystem link*' -and
                $events -notcontains 'ready' -and -not ($events -like 'activation:*') -and
                $outputs -notmatch 'deployment_status=') 'An exact receipt with a linked directory must block before readiness or activation.'
            Assert-Failure { Backup-WebPayload "$eventsPath.web" "$eventsPath.backups" } '*Web payload contains a filesystem link*'
            Assert-True (-not (Get-ChildItem -LiteralPath "$eventsPath.backups" -Recurse -Force -Filter keep.txt) -and
                [IO.File]::ReadAllText("$eventsPath.external/keep.txt") -ceq 'external contents') 'Backup must leave link targets untouched.'
            continue
        }
        if ($mode -in $repairs) {
            Assert-True ($events -contains 'activation:automatic/False' -and [IO.File]::ReadAllText("$eventsPath.capture.html") -ceq 'retained outside web') 'Repair must use protected activation and preserve external captures.'
            if ($mode -in @('repair-failure', 'repair-legacy')) {
                $previous = Get-Content "$eventsPath.state.json" -Raw | ConvertFrom-Json -DateKind String
                Assert-True ($exitCode -ne 0 -and $outputs -notmatch 'deployment_status=' -and $previous.deployedUtc -ceq '2026-11-02T00:00:00.000Z') 'Failed repair must retain the previous receipt without reporting success.'
                if ($mode -eq 'repair-failure') {
                    Assert-True ($events[-1] -ceq 'stop' -and (Get-ChildItem "$eventsPath.backups" -Recurse -File -Filter extra)) 'Failed readiness must stop the pool and retain the previous payload.'
                }
                else {
                    Assert-True ($events[-1] -ceq 'start' -and [IO.File]::ReadAllText("$eventsPath.web/.artifacts/dev-email/message.html") -ceq 'legacy') 'Legacy messages must block replacement and restore the running pool.'
                    $backup = Get-ChildItem -LiteralPath "$eventsPath.backups" -Directory
                    Assert-True (-not (Test-Path -LiteralPath (Join-Path $backup.FullName '.artifacts/dev-email')) -and
                        [IO.File]::ReadAllText((Join-Path $backup.FullName '.artifacts/keep.txt')) -ceq 'ordinary backup') 'The backup must omit the legacy subtree and retain its ordinary siblings.'
                }
                continue
            }
            Assert-True ((Get-WebPayloadIdentity "$eventsPath.web").Hash -ceq $identity.Hash) 'Repair must restore the qualified payload.'
        }
        Assert-True ($exitCode -eq 0) "Entrypoint $mode failed: $output"
        if ($mode -eq 'already-deployed') {
            Assert-True ($outputs -match 'deployment_status=already-deployed' -and $events -contains 'ready' -and
                $events -contains 'recovery-write' -and -not ($events -like 'activation:*')) 'Exact healthy artifact must retain recovery enforcement and idempotency without a new activation.'
        }
        else {
            Assert-True ($outputs -match 'deployment_status=deployed') 'Success must be explicit and follow durable state.'
            $state = Get-Content "$eventsPath.state.json" -Raw | ConvertFrom-Json -DateKind String
            Assert-True ((Read-DeploymentState -StatePath "$eventsPath.state.json").commitSha -ceq $commit) 'New metadata must preserve existing deployment-state schema compatibility.'
            $source = switch ($mode) { 'manual-main' { 'manual' }; 'manual-branch' { 'manual' }; 'tagged' { 'tagged' }; default { 'automatic' } }
            Assert-True ($state.source -ceq $source -and $state.outcome -ceq 'success' -and $state.targetEnvironment -ceq 'DEVWEB') 'State must record deployment source/outcome/environment.'
            Assert-True ($state.commitSha -ceq $commit -and $state.githubRunId -eq '123' -and $state.githubRunAttempt -eq '2' -and $state.githubRunUrl -ceq 'https://github.com/clcdpc/asap-pocketbase/actions/runs/123' -and $state.deployedUtc.EndsWith('Z')) 'State must retain full commit, run link and UTC timestamp.'
            if ($mode -in @('manual-main', 'manual-branch', 'tagged')) {
                Assert-True (-not ($events -like 'github:*')) 'Intentional manual/tag deployment must bypass automatic freshness.'
            }
            else { Assert-True (@($events | Where-Object { $_ -eq 'github:git/ref/heads/main' }).Count -eq 2) 'Automatic deployment must check live main before planning and again before mutation.' }
            if ($mode -in @('automatic', 'automatic-again', 'manual-main')) {
                Assert-True ($events -contains "activation:$source/True") 'Persistent DEV SQL override must accept each authorized main deployment without per-run opt-in.'
            }
            if ($mode -eq 'automatic-default') {
                Assert-True ($events -contains 'plan:False' -and $events -contains 'activation:automatic/False') 'Automatic deployment must retain default-off SQL data-loss protection.'
            }
        }
    }
    Write-Host 'Automatic deployment identity, event authorization, freshness, idempotency and traceability entrypoint fixtures passed.'
}
finally {
    $resolvedFixture = [IO.Path]::GetFullPath($fixture)
    if (-not $resolvedFixture.StartsWith([IO.Path]::GetTempPath(), [StringComparison]::OrdinalIgnoreCase)) { throw 'Unexpected fixture cleanup path.' }
    Remove-Item -LiteralPath $resolvedFixture -Recurse -Force -ErrorAction SilentlyContinue
}
