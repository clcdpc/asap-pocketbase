$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$DeploymentTarget = 'Dev'

$repositoryRoot = Split-Path -Parent $PSScriptRoot
. (Join-Path $repositoryRoot 'scripts/deployment/Get-AsapDeploymentDirectory.ps1')
$deploymentScriptPath = Join-Path $repositoryRoot 'scripts/deployment/Deploy-Asap.ps1'
$tokens = $null
$parseErrors = $null
$scriptAst = [System.Management.Automation.Language.Parser]::ParseFile(
    $deploymentScriptPath,
    [ref] $tokens,
    [ref] $parseErrors)
if ($parseErrors.Count -ne 0) {
    throw 'Deploy-Asap.ps1 has PowerShell parse errors.'
}

$functionNames = @(
    'Get-Sha256Hex',
    'Get-RequiredText',
    'Get-ManifestText',
    'Assert-CommitDeploymentLabel',
    'Test-StableReleaseLabel',
    'Get-FullPath',
    'Test-PathWithin',
    'Get-WebPayloadItem',
    'Get-WebPayloadIdentity',
    'Test-DeploymentArchive',
    'Test-PublishedApplicationConfiguration',
    'Get-SqlConnectionDetails',
    'Get-SqlCmdArguments',
    'Read-ExternalConfiguration',
    'Read-HostConfiguration',
    'Get-DevSqlOverrideSettings',
    'Resolve-ToolPath',
    'Assert-NonProductionConfiguration',
    'Get-DatabaseRecoveryModel',
    'Set-NonProductionDatabaseRecovery',
    'Wait-AppPoolState',
    'Stop-AsapAppPool',
    'Start-AsapAppPool'
)
foreach ($functionName in $functionNames) {
    $functionAst = $scriptAst.Find(
        {
            param($node)
            $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
                $node.Name -eq $functionName
        },
        $true)
    if ($null -eq $functionAst) {
        throw "Deployment function $functionName was not found."
    }

    Invoke-Expression $functionAst.Extent.Text
}

function Assert-ThrowsLike {
    param(
        [Parameter(Mandatory = $true)]
        [scriptblock] $Action,

        [Parameter(Mandatory = $true)]
        [string] $Pattern
    )

    try {
        & $Action
    }
    catch {
        if ($_.Exception.Message -notlike $Pattern) {
            throw "Expected error like '$Pattern', got '$($_.Exception.Message)'."
        }

        return
    }

    throw "Expected an error like '$Pattern'."
}

& {
    $bootstrap = Join-Path $repositoryRoot 'scripts/deployment/Initialize-AsapHost.ps1'
    $bootstrapAst = [System.Management.Automation.Language.Parser]::ParseFile($bootstrap, [ref] $null, [ref] $null)
    $reader = $bootstrapAst.Find({
        param($node)
        $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
            $node.Name -ceq 'Get-AsapIisProcessModel'
    }, $true)
    Invoke-Expression $reader.Extent.Text

    function Get-PSDrive { [CmdletBinding()] param([string] $Name) }
    function Get-PSSession {
        [CmdletBinding()]
        param([string] $Name)
        if ($Name -cne 'WinPSCompatSession') { throw 'Expected the WebAdministration compatibility session.' }
        return 'compatibility fixture'
    }
    function Get-Item { throw 'The caller has no IIS drive.' }
    function Invoke-Command {
        [CmdletBinding()]
        param([string] $Session, [scriptblock] $ScriptBlock, [object[]] $ArgumentList)
        if ($Session -cne 'compatibility fixture') { throw 'Expected the compatibility session fixture.' }
        function Get-Item {
            [CmdletBinding()]
            param([string] $LiteralPath)
            if ($LiteralPath -cne 'IIS:\AppPools\ASAP') { throw 'Expected the selected IIS pool.' }
            [pscustomobject]@{ processModel = @{
                identityType = 'SpecificUser'
                userName = 'FIXTURE\asap-runtime'
                manualGroupMembership = $false
            } }
        }
        & $ScriptBlock @ArgumentList
    }

    $model = Get-AsapIisProcessModel 'ASAP'
    if ($model.IdentityType -cne 'SpecificUser' -or $model.UserName -cne 'FIXTURE\asap-runtime' -or
        $model.ManualGroupMembership) {
        throw 'The host check must read the selected pool identity and group settings through the compatibility session.'
    }
}

$sqlArguments = @(
    Get-SqlCmdArguments `
        -ConnectionString 'Server=sql.example;Database=Asap;Integrated Security=True;TrustServerCertificate=False'
)
$expectedSqlArguments = @('-S', 'sql.example', '-d', 'Asap', '-E', '-b', '-I', '-h', '-1', '-W')
if (($sqlArguments -join "`n") -ne ($expectedSqlArguments -join "`n")) {
    throw "Unexpected sqlcmd arguments: $($sqlArguments -join ' ')"
}

$trustedSqlArguments = @(
    Get-SqlCmdArguments `
        -ConnectionString 'Server=sql.example;Database=Asap;Integrated Security=True;TrustServerCertificate=True'
)
$expectedTrustedSqlArguments = @($expectedSqlArguments) + '-C'
if (($trustedSqlArguments -join "`n") -ne ($expectedTrustedSqlArguments -join "`n")) {
    throw "Unexpected trusted sqlcmd arguments: $($trustedSqlArguments -join ' ')"
}

$script:appPoolState = 'Stopped'
$script:appPoolStateReads = 0
$script:stopWebAppPoolCalls = 0
function Get-WebAppPoolState {
    [CmdletBinding()]
    param([string] $Name)

    $script:appPoolStateReads++
    return [pscustomobject]@{ Value = $script:appPoolState }
}
function Stop-WebAppPool {
    [CmdletBinding()]
    param([string] $Name)

    $script:stopWebAppPoolCalls++
}

Stop-AsapAppPool -AppPoolName 'ASAP'
if ($script:stopWebAppPoolCalls -ne 0) {
    throw 'Stop-AsapAppPool must not stop an application pool that is already stopped.'
}
if ($script:appPoolStateReads -ne 2) {
    throw 'Stop-AsapAppPool must read the current state and verify the final stopped state.'
}

$script:appPoolState = 'Started'
$script:appPoolStateReads = 0
$script:startWebAppPoolCalls = 0
function Start-WebAppPool {
    [CmdletBinding()]
    param([string] $Name)

    $script:startWebAppPoolCalls++
}

Start-AsapAppPool -AppPoolName 'ASAP'
if ($script:startWebAppPoolCalls -ne 0) {
    throw 'Start-AsapAppPool must not start an application pool that is already started.'
}
if ($script:appPoolStateReads -ne 2) {
    throw 'Start-AsapAppPool must read the current state and verify the final started state.'
}

$fixtureRoot = Join-Path ([IO.Path]::GetTempPath()) ("asap-deployment-config-test-" + [guid]::NewGuid().ToString('N'))
$webRoot = Join-Path $fixtureRoot 'web'
$externalRoot = Join-Path $fixtureRoot 'Config'
try {
    New-Item -ItemType Directory -Force -Path $webRoot, $externalRoot | Out-Null
    $externalPath = Join-Path $externalRoot 'application.json'
    $keysPath = Join-Path $externalRoot 'keys'
    New-Item -ItemType Directory -Path $keysPath | Out-Null
    $application = @{ DataProtectionKeysPath = $keysPath; LogPath = (Join-Path $fixtureRoot 'Logs') }
    foreach ($environment in @(@{}, @{ IsNonProduction = $false }, @{ IsNonProduction = 'true' }, @{ IsNonProduction = 1 })) {
        $external = @{ Environment = $environment; Application = $application }
        [IO.File]::WriteAllText($externalPath, ($external | ConvertTo-Json -Depth 4))
        Assert-ThrowsLike -Action {
            Read-ExternalConfiguration -ApplicationConfigPath $externalPath -DeploymentPath $webRoot
        } -Pattern '*Environment.IsNonProduction to be exactly true*'
    }
    $external = @{ Environment = @{ IsNonProduction = $true }; Application = $application }
    [IO.File]::WriteAllText($externalPath, ($external | ConvertTo-Json -Depth 4))
    $readConfig = { Read-ExternalConfiguration -ApplicationConfigPath $externalPath -DeploymentPath $webRoot }
    Assert-ThrowsLike $readConfig '*EmailSafety.CapturePath*'
    $external.EmailSafety = @{ DeliveryMode = 'capture' }
    foreach ($capture in @($webRoot, (Join-Path $webRoot 'capture'), (Join-Path $externalRoot '../web/capture'),
        'relative', (Join-Path $fixtureRoot 'missing'))) {
        $external.EmailSafety.CapturePath = $capture
        $external | ConvertTo-Json | Set-Content -LiteralPath $externalPath
        Assert-ThrowsLike $readConfig '*EmailSafety.CapturePath*'
    }
    $capture = (New-Item -ItemType Directory -Path (Join-Path $fixtureRoot 'web-capture')).FullName
    if ($IsWindows) {
        $junction = New-Item -ItemType Junction -Path (Join-Path $fixtureRoot 'linked-web') -Target $webRoot
        $external.EmailSafety.CapturePath = $junction.FullName
        $external | ConvertTo-Json | Set-Content -LiteralPath $externalPath
        Assert-ThrowsLike $readConfig '*physical paths without links*'
        $junction.Delete()
    }
    $external.EmailSafety.CapturePath = $capture
    $external | ConvertTo-Json | Set-Content -LiteralPath $externalPath
    $validated = Read-ExternalConfiguration -ApplicationConfigPath $externalPath -DeploymentPath $webRoot
    if ($validated.Environment.IsNonProduction -ne $true) {
        throw 'Preflight must retain the validated external configuration.'
    }
    $script:publishedValidationExit = 0
    $script:publishedValidationCalls = 0
    function dotnet {
        if ($args[0] -ne (Join-Path $webRoot 'Asap.Web.dll')) { throw 'Unexpected published assembly.' }
        if ($args.Count -eq 2 -and $args[1] -ceq '--clc-appdata-directory') {
            $script:LASTEXITCODE = 0
            return $fixtureRoot
        }
        if ($args.Count -ne 3 -or $args[1] -cne '--asap-validate-configuration' -or
            $args[2] -cne $externalPath) { throw 'Unexpected validation command.' }
        $script:publishedValidationCalls++
        $script:LASTEXITCODE = $script:publishedValidationExit
    }
    $checkPublished = { Test-PublishedApplicationConfiguration -WebRoot $webRoot -ExternalApplicationConfigPath $externalPath }
    & $checkPublished
    $script:publishedValidationExit = 1
    Assert-ThrowsLike $checkPublished '*Published application rejected the external configuration*'
    if ($script:publishedValidationCalls -ne 2) { throw 'Both matching-path candidates must run application validation.' }

    $DeploymentTarget = 'Production'
    $external.EmailSafety = @{ DeliveryMode = 'postmark' }
    $connection = 'Server=fixture;Database=fixture;Integrated Security=True'
    $config = @{
        DeploymentTarget = 'Production'; DeploymentPath = $webRoot; StagingRoot = $externalRoot; BackupRoot = $externalRoot
        ExternalApplicationConfigPath = $externalPath; ReadinessUrl = 'https://fixture.invalid/health/ready'
        AsapDatabaseConnectionString = $connection; HangfireDatabaseConnectionString = $connection
        SqlPackagePath = (Get-Process -Id $PID).Path; SqlCmdPath = (Get-Process -Id $PID).Path
        ProductionSqlTargets = @{
            AsapDatabase = @{ ServerName = 'fixture'; DatabaseName = 'fixture' }
            HangfireDatabase = @{ ServerName = 'fixture'; DatabaseName = 'fixture' }
        }
        IisSiteName = 'fixture'; IisAppPoolName = 'fixture'
    }
    $configFile = Join-Path $externalRoot 'deployment.json'
    $config | ConvertTo-Json | Set-Content $configFile
    $external.Environment.Name = 'Production'
    $external.ConnectionStrings = @{ AsapDatabase = $connection; HangfireDatabase = $connection }
    $external | ConvertTo-Json | Set-Content $externalPath
    Assert-ThrowsLike { Read-HostConfiguration $configFile } '*IsNonProduction=false*'
    $external.Environment.IsNonProduction = $false
    $external | ConvertTo-Json | Set-Content $externalPath
    # Bind the actual entrypoint parameters without starting deployment or touching a commissioned host.
    $bindConfigPath = [scriptblock]::Create($scriptAst.ParamBlock.Extent.Text + "`n" + '$ConfigPath')
    $installerArguments = @{
        DeploymentTarget = 'Production'; DeploymentZip = $deploymentScriptPath
        ExpectedZipSha256 = 'a' * 64; ExpectedCommitSha = 'b' * 40; ExpectedDeploymentLabel = 'v1.2.3'
    }
    $previousRunnerConfig = $env:ASAP_DEPLOYMENT_CONFIG_PATH
    try {
        $env:ASAP_DEPLOYMENT_CONFIG_PATH = $configFile
        $boundPath = & $bindConfigPath @installerArguments
        if ($boundPath -cne $configFile) { throw 'Installer must select the named host config from the runner environment.' }
        $hostConfig = Read-HostConfiguration $boundPath
        if ($hostConfig.ExternalApplicationConfigPath -cne $externalPath -or
            $hostConfig.StatePath -cne (Join-Path $externalRoot 'deployment-state.json')) {
            throw 'The runner-selected host must retain the commissioned application config and receipt paths.'
        }
        $env:ASAP_DEPLOYMENT_CONFIG_PATH = 'relative.json'
        if ((& $bindConfigPath @installerArguments -ConfigPath $configFile) -cne $configFile) {
            throw 'Explicit ConfigPath must take precedence over the runner environment.'
        }
    }
    finally {
        $env:ASAP_DEPLOYMENT_CONFIG_PATH = $previousRunnerConfig
    }
    $config.BackupRoot = $fixtureRoot
    $config | ConvertTo-Json | Set-Content $configFile
    Assert-ThrowsLike { Read-HostConfiguration $configFile } '*Persistent directory*must be separate from IIS content*'
    $config.BackupRoot = $externalRoot
    $config | ConvertTo-Json | Set-Content $configFile
    foreach ($role in @('AsapDatabase', 'HangfireDatabase')) {
        $external.ConnectionStrings[$role] = $connection.Replace('Server=fixture', 'Server=other')
        $external | ConvertTo-Json | Set-Content $externalPath
        Assert-ThrowsLike { Read-HostConfiguration $configFile } '*same user database*'
        $external.ConnectionStrings[$role] = $connection
    }
    $DeploymentTarget = 'Dev'
    Assert-ThrowsLike { Read-HostConfiguration $configFile } '*Host deployment target*'

    foreach ($DeploymentTarget in @('Dev', 'Production')) {
        $external.Environment = @{ Name = $DeploymentTarget; IsNonProduction = ($DeploymentTarget -eq 'Dev') }
        $readConfig = { Read-ExternalConfiguration -ApplicationConfigPath $externalPath -DeploymentPath $webRoot }
        $external.Application.Remove('LogPath')
        $external | ConvertTo-Json | Set-Content $externalPath
        $null = & $readConfig
        foreach ($invalidPath in @($null, ' ', 'relative/logs', @($externalRoot), ($externalRoot + [char]0))) {
            $external.Application.LogPath = $invalidPath
            $external | ConvertTo-Json | Set-Content $externalPath
            Assert-ThrowsLike $readConfig '*Application.LogPath*'
        }
        foreach ($inside in @($webRoot, (Join-Path $webRoot 'logs'), [IO.Path]::Combine($externalRoot, '..', 'WEB', 'logs'))) {
            $external.Application.LogPath = $inside
            $external | ConvertTo-Json | Set-Content $externalPath
            Assert-ThrowsLike $readConfig '*Application.LogPath must be outside*'
        }
        $sibling = Join-Path $fixtureRoot 'Logs'
        $external.Application.LogPath = $sibling
        $external | ConvertTo-Json | Set-Content $externalPath
        $validated = & $readConfig
        if ($validated.Application.LogPath -cne $sibling -or (Test-Path -LiteralPath $sibling)) {
            throw 'Preflight must preserve the configured sibling log path without creating it.'
        }
        if ($IsWindows) {
            $child = New-Item -ItemType Directory -Force -Path (Join-Path $webRoot 'site')
            $sentinel = Join-Path $child.FullName 'retained.txt'
            [IO.File]::WriteAllText($sentinel, 'retained')
            $junction = New-Item -ItemType Junction -Path (Join-Path $fixtureRoot 'linked-web') -Target $webRoot
            try {
                foreach ($deploymentPath in @($junction.FullName, (Join-Path $junction.FullName 'site'))) {
                    Assert-ThrowsLike {
                        Read-ExternalConfiguration -ApplicationConfigPath $externalPath -DeploymentPath $deploymentPath
                    } '*physical paths without links*'
                }
                if ([IO.File]::ReadAllText($sentinel) -cne 'retained') {
                    throw 'Postmark preflight must preserve the junction target.'
                }
            }
            finally {
                $junction.Delete()
            }
        }
    }
    $DeploymentTarget = 'Dev'

    Assert-ThrowsLike `
        -Action {
            Test-PublishedApplicationConfiguration `
                -WebRoot $webRoot `
                -ExternalApplicationConfigPath (Join-Path $externalRoot 'different.json')
        } `
        -Pattern 'Discovered configuration * does not match ExternalApplicationConfigPath *'
    if ($script:publishedValidationCalls -ne 2) { throw 'Path mismatch must stop before application validation.' }

    if (Test-PathWithin -CandidatePath $externalPath -DirectoryPath $webRoot) {
        throw 'The external application configuration fixture must remain outside the replaceable web path.'
    }

    if ($IsWindows) {
        $layout = Join-Path $fixtureRoot 'layout'
        $legacy = (New-Item -ItemType Directory -Path (Join-Path $layout 'Config') -Force).FullName
        $canonical = (New-Item -ItemType Directory -Path (Join-Path $layout 'Deployment')).FullName
        [IO.File]::WriteAllText((Join-Path $canonical 'deployment.json'), '{}')
        $orphan = Join-Path $legacy 'deployment-state.json.bak'
        [IO.File]::WriteAllText($orphan, 'retained')
        Assert-ThrowsLike { Get-AsapDeploymentDirectory $layout } '*Deployment evidence exists without deployment.json*'

        $originalAcl = Get-Acl -LiteralPath $legacy
        $restrictedAcl = Get-Acl -LiteralPath $legacy
        $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
        $restrictedAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,
            [Security.AccessControl.FileSystemRights]::ListDirectory, [Security.AccessControl.AccessControlType]::Deny))
        try {
            Set-Acl -LiteralPath $legacy -AclObject $restrictedAcl
            if ([IO.File]::ReadAllText($orphan) -cne 'retained') { throw 'Fixture must still allow access by exact name.' }
            Assert-ThrowsLike { Get-AsapDeploymentDirectory $layout } '*Cannot inspect deployment evidence*'
        }
        finally {
            Set-Acl -LiteralPath $legacy -AclObject $originalAcl
        }
        [IO.File]::Delete($orphan)
        if ((Get-AsapDeploymentDirectory $layout) -cne $canonical) { throw 'An empty readable legacy directory must allow canonical deployment.' }

        . (Join-Path $repositoryRoot 'scripts/deployment/Test-AsapHostAccess.ps1')
        $logs = New-Item -ItemType Directory -Path (Join-Path $fixtureRoot 'Logs')
        $accessSection = [Security.AccessControl.AccessControlSections]::Access
        $originalLogsDacl = (Get-Acl -LiteralPath $logs.FullName).GetSecurityDescriptorSddlForm($accessSection)
        $logsAcl = [Security.AccessControl.DirectorySecurity]::new()
        $logsAcl.SetAccessRuleProtection($true, $false)
        $rights = [Security.AccessControl.FileSystemRights]
        $logsAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,
            ($rights::ReadAndExecute -bor $rights::Write), 'ObjectInherit', 'None', 'Allow'))
        $checkLogs = { Test-AsapLogAccess $logs.FullName $sid.Value @() }
        try {
            [IO.FileSystemAclExtensions]::SetAccessControl($logs, $logsAcl)
            Assert-ThrowsLike $checkLogs '*must inherit delete access on new log files*'
            $logsAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,
                $rights::Delete, 'ObjectInherit', 'InheritOnly', 'Allow'))
            [IO.FileSystemAclExtensions]::SetAccessControl($logs, $logsAcl)
            & $checkLogs
            if (Get-ChildItem -LiteralPath $logs.FullName -Force) { throw 'Log permission validation must be read-only.' }

            $archive = [IO.FileInfo]::new((Join-Path $logs.FullName ((Split-Path -Leaf $fixtureRoot) + '-2026-12-04.001.log')))
            [IO.File]::WriteAllText($archive.FullName, 'retained')
            $archiveAcl = Get-Acl -LiteralPath $archive.FullName
            $denyDelete = [Security.AccessControl.FileSystemAccessRule]::new($sid, $rights::Delete, 'Deny')
            $archiveAcl.AddAccessRule($denyDelete)
            try {
                [IO.FileSystemAclExtensions]::SetAccessControl($archive, $archiveAcl)
                Assert-ThrowsLike $checkLogs '*must have delete access to log file*'
                $logsAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,
                    $rights::DeleteSubdirectoriesAndFiles, 'Allow'))
                [IO.FileSystemAclExtensions]::SetAccessControl($logs, $logsAcl)
                & $checkLogs
            }
            finally {
                $archiveAcl.RemoveAccessRuleSpecific($denyDelete)
                [IO.FileSystemAclExtensions]::SetAccessControl($archive, $archiveAcl)
            }
        }
        finally {
            $restoredAcl = [Security.AccessControl.DirectorySecurity]::new()
            $restoredAcl.SetSecurityDescriptorSddlForm($originalLogsDacl, $accessSection)
            [IO.FileSystemAclExtensions]::SetAccessControl($logs, $restoredAcl)
        }
        Write-Host 'Windows log access preflight verified inherited Delete, existing file denial and parent DeleteChild.'
    }
}
finally {
    Remove-Item -LiteralPath $fixtureRoot -Recurse -Force -ErrorAction SilentlyContinue
}

$archiveFixtureRoot = Join-Path ([IO.Path]::GetTempPath()) ("asap-deployment-schema-test-" + [guid]::NewGuid().ToString('N'))
try {
    $packageRoot = Join-Path $archiveFixtureRoot 'package'
    $webRoot = Join-Path $packageRoot 'web'
    $databaseRoot = Join-Path $webRoot 'Database'
    $deploymentRoot = Join-Path $packageRoot 'deployment'
    $hangfireRoot = Join-Path $packageRoot 'hangfire\1.8.25'
    New-Item -ItemType Directory -Force -Path $databaseRoot, $deploymentRoot, $hangfireRoot | Out-Null
    [IO.File]::WriteAllText((Join-Path $webRoot 'Asap.Web.dll'), 'web', [Text.UTF8Encoding]::new($false))
    [IO.File]::WriteAllText((Join-Path $databaseRoot 'Asap.Database.dacpac'), 'dacpac', [Text.UTF8Encoding]::new($false))
    Copy-Item (Join-Path $repositoryRoot 'scripts/deployment/Get-AsapDeploymentDirectory.ps1') $deploymentRoot
    [IO.File]::WriteAllText((Join-Path $deploymentRoot 'Deploy-Asap.ps1'), 'deployment', [Text.UTF8Encoding]::new($false))
    [IO.File]::WriteAllText((Join-Path $hangfireRoot 'install.sql'), 'hangfire', [Text.UTF8Encoding]::new($false))

    $webIdentity = Get-WebPayloadIdentity -WebRoot $webRoot
    $manifest = [ordered]@{
        schemaVersion = 1
        deploymentKind = 'asap-test-iis'
        versionOrLabel = 'schema-contract-test'
        commitSha = '1111111111111111111111111111111111111111'
        buildUtc = '2026-09-17T00:00:00.000Z'
        applicationSchemaVersion = 13
        hangfireSchemaVersion = 9
        dacpacSha256 = (Get-FileHash -LiteralPath (Join-Path $databaseRoot 'Asap.Database.dacpac') -Algorithm SHA256).Hash.ToLowerInvariant()
        webPayloadSha256 = $webIdentity.Hash
        webFileCount = $webIdentity.FileCount
        webPayloadBytes = $webIdentity.Bytes
        hangfireInstallSha256 = (Get-FileHash -LiteralPath (Join-Path $hangfireRoot 'install.sql') -Algorithm SHA256).Hash.ToLowerInvariant()
    }
    $manifestPath = Join-Path $packageRoot 'manifest.json'
    [IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json), [Text.UTF8Encoding]::new($false))

    $validZip = Join-Path $archiveFixtureRoot 'valid.zip'
    Compress-Archive -Path (Join-Path $packageRoot '*') -DestinationPath $validZip
    $accepted = Test-DeploymentArchive `
        -ZipPath $validZip `
        -ExpectedHash (Get-FileHash -LiteralPath $validZip -Algorithm SHA256).Hash `
        -ExpectedCommit $manifest.commitSha `
        -ExpectedLabel $manifest.versionOrLabel `
        -StagingPath (Join-Path $archiveFixtureRoot 'valid-staging')
    if ([int] $accepted.Manifest.applicationSchemaVersion -ne 13) {
        throw 'Schema 13 deployment manifest was not accepted.'
    }

    $validationArguments = @('-NoLogo', '-NoProfile', '-File', $deploymentScriptPath, '-DeploymentTarget', 'Dev',
        '-DeploymentZip', $validZip, '-ExpectedZipSha256', (Get-FileHash -LiteralPath $validZip).Hash,
        '-ExpectedCommitSha', $manifest.commitSha, '-ExpectedDeploymentLabel', $manifest.versionOrLabel,
        '-ConfigPath', (Join-Path $archiveFixtureRoot 'must-not-read-host.json'), '-ValidateOnly')
    $validationOutput = & (Get-Process -Id $PID).Path @validationArguments 2>&1
    if ($LASTEXITCODE -ne 0 -or "$validationOutput" -notlike '*Validated Dev IIS artifact*') {
        throw "ValidateOnly must validate the real ZIP without reading host configuration: $validationOutput"
    }
    foreach ($invalidControl in @('-SqlPlanOnly')) {
        $rejectedOutput = & (Get-Process -Id $PID).Path @validationArguments $invalidControl 2>&1
        if ($LASTEXITCODE -eq 0 -or "$rejectedOutput" -notlike '*ValidateOnly cannot be combined*') {
            throw "ValidateOnly must reject $invalidControl before host access: $rejectedOutput"
        }
    }

    $DeploymentTarget = 'Production'
    $manifest.deploymentKind = 'asap-production'
    $manifest.versionOrLabel = 'v1.2.3'
    Copy-Item (Join-Path $repositoryRoot 'scripts/deployment/ProductionDatabase.sql') $deploymentRoot
    $manifest | ConvertTo-Json | Set-Content $manifestPath
    $productionZip = Join-Path $archiveFixtureRoot 'release.zip'
    Compress-Archive -Path (Join-Path $packageRoot '*') -DestinationPath $productionZip
    $release = @{
        ZipPath = $productionZip; ExpectedHash = (Get-FileHash $productionZip).Hash
        ExpectedCommit = $manifest.commitSha; ExpectedLabel = 'v1.2.3'
        StagingPath = Join-Path $archiveFixtureRoot 'release-staging'
    }
    $null = Test-DeploymentArchive @release
    $release.ExpectedLabel = 'v1.2.4'
    Assert-ThrowsLike { Test-DeploymentArchive @release } '*expected workflow identity*'
    $release.ExpectedLabel = 'v1.2.3'
    $release.ExpectedCommit = '2' * 40
    Assert-ThrowsLike { Test-DeploymentArchive @release } '*expected workflow identity*'
    $DeploymentTarget = 'Dev'
    Assert-ThrowsLike { Test-DeploymentArchive @release } '*schema or kind*'
    $manifest.deploymentKind = 'asap-test-iis'
    $manifest.applicationSchemaVersion = 6
    [IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
    $invalidZip = Join-Path $archiveFixtureRoot 'invalid.zip'
    Compress-Archive -Path (Join-Path $packageRoot '*') -DestinationPath $invalidZip
    Assert-ThrowsLike `
        -Action {
            Test-DeploymentArchive `
                -ZipPath $invalidZip `
                -ExpectedHash (Get-FileHash -LiteralPath $invalidZip -Algorithm SHA256).Hash `
                -ExpectedCommit $manifest.commitSha `
                -ExpectedLabel $manifest.versionOrLabel `
                -StagingPath (Join-Path $archiveFixtureRoot 'invalid-staging')
        } `
        -Pattern 'Deployment manifest contains an unsupported schema contract.'
}
finally {
    Remove-Item -LiteralPath $archiveFixtureRoot -Recurse -Force -ErrorAction SilentlyContinue
}

$script:recoveryModel = 'FULL'
$script:recoveryCalls = [Collections.Generic.List[object]]::new()
$script:recoveryFailure = ''
function Invoke-TestSqlCmd {
    $script:recoveryCalls.Add(@($args))
    $script:LASTEXITCODE = 0
    if ($args -notcontains 'asap-fixture' -or $args -notcontains '-E' -or $args -contains 'hangfire-fixture') {
        throw 'Recovery commands must use only the configured ASAP application database and integrated authentication.'
    }
    $isAlter = $args[-1] -eq 'ALTER DATABASE CURRENT SET RECOVERY SIMPLE;'
    if (($script:recoveryFailure -eq 'query' -and -not $isAlter) -or ($script:recoveryFailure -eq 'alter' -and $isAlter)) {
        $script:LASTEXITCODE = 1
        return 'sqlcmd failed'
    }
    if ($isAlter) {
        if ($script:recoveryFailure -ne 'verify') {
            $script:recoveryModel = 'SIMPLE'
        }
    }
    else {
        return $script:recoveryModel
    }
}
$recoveryParameters = @{
    ExternalConfiguration = [pscustomobject]@{ Environment = [pscustomobject]@{ IsNonProduction = $true } }
    SqlCmdPath = 'Invoke-TestSqlCmd'
    ConnectionString = 'Server=fixture;Database=asap-fixture;Integrated Security=True;TrustServerCertificate=True'
}
Set-NonProductionDatabaseRecovery @recoveryParameters
if ($script:recoveryCalls.Count -ne 3 -or $script:recoveryModel -ne 'SIMPLE') {
    throw 'FULL recovery must be queried, changed once and verified as SIMPLE.'
}
$script:recoveryCalls.Clear()
Set-NonProductionDatabaseRecovery @recoveryParameters
if ($script:recoveryCalls.Count -ne 1) {
    throw 'Already-SIMPLE recovery must require only a query.'
}
foreach ($failure in @('query', 'alter', 'verify')) {
    $script:recoveryModel = 'FULL'
    $script:recoveryFailure = $failure
    Assert-ThrowsLike -Action { Set-NonProductionDatabaseRecovery @recoveryParameters } -Pattern '*recovery*'
}
$script:recoveryFailure = ''
$script:recoveryModel = 'unusable'
Assert-ThrowsLike -Action { Set-NonProductionDatabaseRecovery @recoveryParameters } -Pattern '*no unique usable model*'
$script:recoveryCalls.Clear()
$recoveryParameters.ExternalConfiguration = [pscustomobject]@{ Environment = [pscustomobject]@{ IsNonProduction = $false } }
Assert-ThrowsLike -Action { Set-NonProductionDatabaseRecovery @recoveryParameters } -Pattern '*Environment.IsNonProduction to be exactly true*'
if ($script:recoveryCalls.Count -ne 0) {
    throw 'Production-marked configuration must fail before any recovery query or mutation.'
}

Write-Host 'Deployment application-configuration and recovery preflight tests passed.'
