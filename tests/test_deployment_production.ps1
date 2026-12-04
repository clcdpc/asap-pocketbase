param([string] $Root, [string] $Label, [string] $Fault = '')

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$DeploymentTarget = 'Production'
$scriptPath = Join-Path (Split-Path -Parent $PSScriptRoot) 'scripts/deployment/Deploy-Asap.ps1'
$tokens = $null; $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($scriptPath, [ref] $tokens, [ref] $errors)
if ($errors.Count) { throw 'Deployment script must parse.' }
foreach ($definition in $ast.FindAll({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] }, $false)) {
    Invoke-Expression $definition.Extent.Text
}

if ($Root) {
    # Exercise both the production entry point and activation with persistent files across runs.
    # Only GitHub, package qualification, SQL and IIS are fixture boundaries.
    $statePath = Join-Path $Root 'deployment-state.json'
    $marker = "$statePath.in-progress"
    function Event($Name) { Add-Content -LiteralPath (Join-Path $Root 'events') -Value $Name }
    function Get-DeploymentSource { return 'tagged' }
    function Read-HostConfiguration {
        $pin = @{ ServerName = 'fixture'; DatabaseName = 'fixture' }
        return @{
            StatePath = $statePath; StagingRoot = $Root; BackupRoot = Join-Path $Root 'backup'
            DeploymentPath = Join-Path $Root 'web'; ProductionSqlTargets = @{ AsapDatabase = $pin; HangfireDatabase = $pin }
            AllowSqlDataLoss = $false; IisAppPoolName = 'fixture'; ReadinessUrl = 'fixture'
            SqlCmdPath = 'fixture'; SqlPackagePath = 'fixture'; ExternalApplicationConfigPath = 'fixture'
            AsapDatabaseConnectionString = 'fixture'; HangfireDatabaseConnectionString = 'fixture'
        }
    }
    function Test-DeploymentArchive {
        $web = Join-Path $Root 'package'
        return @{
            WebRoot = $web; ZipHash = $ExpectedZipSha256; DacpacHash = 'd' * 64; DacpacPath = 'fixture'
            Manifest = [pscustomobject]@{ versionOrLabel = $Label; commitSha = $ExpectedCommitSha
                webPayloadSha256 = (Get-WebPayloadIdentity -WebRoot $web).Hash; dacpacSha256 = 'd' * 64 }
        }
    }
    function Test-PublishedApplicationConfiguration {}
    function Test-IisConfiguration {}
    function Get-HangfireSchemaVersion { return 9 }
    function New-DacpacPlan { return @{ ReportPath = 'fixture' } }
    function Read-DacpacPlanReport {}
    function Invoke-ProductionDatabaseCheck { param($Config, $Role, $Operation, $AllowFresh) Event "$Operation/$Role" }
    function Get-WebAppPoolState { return @{ Value = 'Started' } }
    function Stop-AsapAppPool {
        $pending = Get-Content -LiteralPath $marker -Raw | ConvertFrom-Json
        if ($pending.versionOrLabel -cne $Label -or $pending.commitSha -cne $ExpectedCommitSha -or
            $pending.deploymentZipSha256 -cne $ExpectedZipSha256) { throw 'Missing candidate identity at pool stop.' }
        Event 'stop'
    }
    function Invoke-DacpacPublish { Event 'sql'; if ($Fault -eq 'sql') { throw 'fixture SQL mutation failure' } }
    $replace = (Get-Command Replace-WebPayload).ScriptBlock
    function Replace-WebPayload {
        param($StagedWebRoot, $DeploymentPath)
        & $replace -StagedWebRoot $StagedWebRoot -DeploymentPath $DeploymentPath
        Event 'web'
        if ($Fault -eq 'web') { throw 'fixture web mutation failure' }
    }
    function Start-AsapAppPool { Event 'start' }
    function Test-Ready { Event 'ready'; return $true }
    $publish = (Get-Command Publish-DeploymentStateFile).ScriptBlock
    function Publish-DeploymentStateFile {
        param($TemporaryPath, $Path, $BackupPath)
        if (-not (Test-ProductionStatePath -Path $marker)) { throw 'Marker missing before receipt publication.' }
        if ($Fault -eq 'interrupt') { exit 86 }
        & $publish -TemporaryPath $TemporaryPath -Path $Path -BackupPath $BackupPath
        if ($Fault -eq 'after-publish') { exit 87 }
        Event 'published'
    }
    $ValidateOnly = $false; $CheckDeploymentEligibility = $false; $SqlPlanOnly = $false
    $ExpectedDeploymentLabel = $Label; $ExpectedCommitSha = 'a' * 40; $ExpectedZipSha256 = 'b' * 64
    $ConfigPath = 'fixture'; $DeploymentZip = 'fixture'; $SqlPlanOutputDirectory = $Root
    $ReadinessTimeoutSeconds = 1; $ReadinessPollSeconds = 1
    $env:GITHUB_OUTPUT = Join-Path $Root 'outputs'
    $main = $ast.EndBlock.Statements | Where-Object { $_ -isnot [Management.Automation.Language.FunctionDefinitionAst] }
    # Retain the deployed script's directory for sibling helper imports.
    $entrypoint = ($main.Extent.Text -join [Environment]::NewLine).Replace('$PSScriptRoot', '$(Split-Path -Parent $scriptPath)')
    & ([scriptblock]::Create($entrypoint))
    exit 0
}

$fixture = Join-Path ([IO.Path]::GetTempPath()) ('asap-production-test-' + [guid]::NewGuid().ToString('N'))
$state = Join-Path $fixture 'deployment-state.json'
$marker = "$state.in-progress"
$events = Join-Path $fixture 'events'
function Assert-True([bool] $Condition, $Message) { if (-not $Condition) { throw $Message } }
function Run-Release($Version, $ExpectedExit, $Failure = '', $Message = '') {
    [IO.File]::WriteAllText($events, '')
    [IO.File]::WriteAllText((Join-Path $fixture 'outputs'), '')
    $log = & (Get-Process -Id $PID).Path -NoProfile -File $PSCommandPath -Root $fixture -Label $Version -Fault $Failure 2>&1
    Assert-True ($LASTEXITCODE -eq $ExpectedExit) "Unexpected exit $LASTEXITCODE for $Version/$Failure. $log"
    Assert-True (($log -join ' ') -like "*$Message*") "Expected '$Message' for $Version/$Failure. $log"
}
try {
    $null = New-Item -ItemType Directory -Path (Join-Path $fixture 'web'), (Join-Path $fixture 'package') -Force
    [IO.File]::WriteAllText((Join-Path $fixture 'package/app.dll'), 'qualified')
    Run-Release 'v1.9.0' 0
    Run-Release 'v1.10.0' 0
    $success = [IO.File]::ReadAllText($state)
    Assert-True ((ConvertFrom-Json $success).versionOrLabel -ceq 'v1.10.0' -and -not (Test-Path $marker)) 'Numeric upgrade must publish and clear the marker.'
    Assert-True (((Get-Content $events) -join ',') -like '*Verify/AsapDatabase,Verify/HangfireDatabase,web,start,ready,published') 'Both schemas and readiness must precede publication.'
    Run-Release 'v1.9.0' 1 '' 'older than recorded'
    Assert-True (-not (Get-Content $events)) 'A late older release must stop before backup or activation.'
    Run-Release 'v1.10.0' 0
    Assert-True (((Get-Content $events) -join ',') -ceq 'Preflight/AsapDatabase,Preflight/HangfireDatabase,ready' -and
        (Get-Content (Join-Path $fixture 'outputs') -Raw) -match 'deployment_status=already-deployed') 'Exact installed bytes must pass without activation.'
    [IO.File]::WriteAllText((Join-Path $fixture 'web/app.dll'), 'different')
    Run-Release 'v1.10.0' 1 '' 'does not match the installed payload'
    Assert-True ([IO.File]::ReadAllText((Join-Path $fixture 'web/app.dll')) -ceq 'different' -and
        (Get-Content $events) -notcontains 'stop' -and [IO.File]::ReadAllText($state) -ceq $success) 'A healthy endpoint must not hide or overwrite different bytes.'

    foreach ($invalid in @('v1.01.0', 'v1.10', 'v1.10.0-test.1')) {
        [IO.File]::WriteAllText($state, $success.Replace('v1.10.0', $invalid))
        Run-Release 'v1.11.0' 1 '' 'invalid release identity'
        Assert-True (-not (Get-Content $events)) 'Invalid receipt must block before SQL and IIS.'
    }
    [IO.File]::WriteAllText($state, $success.Replace(('a' * 40), ('c' * 40)))
    Run-Release 'v1.10.0' 1 '' 'different commit'
    Assert-True (-not (Get-Content $events)) 'Conflicting commit must block before backup and activation.'

    # Keep a valid historical success while forcing the new candidate to require SQL work.
    $previous = $success.Replace(('d' * 64), ('e' * 64))
    [IO.File]::WriteAllText($state, $previous)
    foreach ($failure in @('sql', 'web', 'interrupt')) {
        if ($failure -eq 'interrupt') { Run-Release 'v1.11.0' 86 $failure }
        else { Run-Release 'v1.11.0' 1 $failure "fixture $failure mutation failure" }
        Assert-True ((Get-Content $marker -Raw | ConvertFrom-Json).versionOrLabel -ceq 'v1.11.0' -and
            [IO.File]::ReadAllText($state) -ceq $previous) "Failed $failure must preserve pending identity and previous receipt."
        Run-Release 'v1.12.0' 1 '' 'Unresolved production deployment'
        Assert-True (-not (Get-Content $events)) 'Unresolved state must block the next release before SQL and IIS.'
        [IO.File]::Delete($marker)
    }
    [IO.File]::WriteAllText($marker, '{')
    Run-Release 'v1.10.0' 1 '' 'Unresolved production deployment'
    Assert-True ([IO.File]::ReadAllText($marker) -ceq '{' -and -not (Get-Content $events)) 'A partial marker must block even a matching receipt.'
    [IO.File]::Delete($marker)
    Run-Release 'v1.11.0' 87 'after-publish'
    Assert-True ((Get-Content $state -Raw | ConvertFrom-Json).versionOrLabel -ceq 'v1.11.0') 'Interruption can leave a new success receipt beside the marker.'
    Run-Release 'v1.11.0' 1 '' 'Unresolved production deployment'
    Assert-True ((Test-Path $marker) -and -not (Get-Content $events)) 'An exact receipt must never bypass an outstanding marker.'
    Write-Host 'Production release ordering, installed payload and interrupted activation contracts passed.'
}
finally {
    Remove-Item -LiteralPath $fixture -Recurse -Force
}
