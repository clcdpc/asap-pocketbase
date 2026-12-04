[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidateSet('Dev', 'Production')]
    [string] $DeploymentTarget,

    [Parameter(Mandatory = $true)]
    [ValidateScript({ Test-Path -LiteralPath $_ -PathType Leaf })]
    [string] $DeploymentZip,

    [Parameter(Mandatory = $true)]
    [ValidatePattern('^[0-9A-Fa-f]{64}$')]
    [string] $ExpectedZipSha256,

    [Parameter(Mandatory = $true)]
    [ValidatePattern('^[0-9A-Fa-f]{40}$')]
    [string] $ExpectedCommitSha,

    [Parameter(Mandatory = $true)]
    [ValidateNotNullOrEmpty()]
    [string] $ExpectedDeploymentLabel,

    [string] $ConfigPath,

    [ValidateRange(1, 600)]
    [int] $ReadinessTimeoutSeconds = 120,

    [ValidateRange(1, 30)]
    [int] $ReadinessPollSeconds = 2,

    [switch] $ValidateOnly,

    [switch] $CheckDeploymentEligibility,

    [switch] $SqlPlanOnly,

    [string] $SqlPlanOutputDirectory = ''
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

# Package validation never reads the persistent host deployment settings.
if ($ValidateOnly -and $SqlPlanOnly) {
    throw 'ValidateOnly cannot be combined with SQL plan or data-loss controls.'
}
if ($ValidateOnly -and $CheckDeploymentEligibility) {
    throw 'ValidateOnly cannot be combined with deployment eligibility checks.'
}
if ($CheckDeploymentEligibility -and $SqlPlanOnly) {
    throw 'Deployment eligibility checks cannot be combined with SQL plan diagnostics.'
}

. (Join-Path $PSScriptRoot 'Get-AsapDeploymentDirectory.ps1')

function Get-Sha256Hex {
    param(
        [Parameter(Mandatory = $true)]
        [byte[]] $Bytes
    )

    $hasher = [System.Security.Cryptography.SHA256]::Create()
    try {
        return [Convert]::ToHexString($hasher.ComputeHash($Bytes)).ToLowerInvariant()
    }
    finally {
        $hasher.Dispose()
    }
}

function Get-RequiredText {
    param(
        [Parameter(Mandatory = $true)]
        [object] $Object,

        [Parameter(Mandatory = $true)]
        [string] $Name
    )

    $property = $Object.PSObject.Properties[$Name]
    if ($null -eq $property -or [string]::IsNullOrWhiteSpace([string] $property.Value)) {
        throw "Host configuration is missing $Name."
    }

    return [string] $property.Value
}

function Get-ManifestText {
    param(
        [Parameter(Mandatory = $true)]
        [object] $Manifest,

        [Parameter(Mandatory = $true)]
        [string] $Name
    )

    $property = $Manifest.PSObject.Properties[$Name]
    if ($null -eq $property -or [string]::IsNullOrWhiteSpace([string] $property.Value)) {
        throw "Deployment manifest is missing $Name."
    }

    return [string] $property.Value
}

function Assert-CommitDeploymentLabel {
    param([string] $Label, [string] $Commit)

    if ($Label -imatch '^test-' -and
        ($Commit -cnotmatch '^[0-9a-f]{40}$' -or $Label -cne "test-$($Commit.Substring(0, 12))")) {
        throw 'Commit-based test deployment label must match the first 12 lowercase characters of the full commit SHA.'
    }
}

function Test-StableReleaseLabel {
    param($Label)

    return $Label -is [string] -and $Label -cmatch '^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\z'
}

function Get-DeploymentSource {
    param([string] $Label, [string] $Commit)

    if ($DeploymentTarget -eq 'Production') {
        if (-not (Test-StableReleaseLabel $Label) -or
            $env:GITHUB_ACTIONS -cne 'true' -or $env:GITHUB_REPOSITORY -cne 'clcdpc/asap-pocketbase' -or
            $env:ASAP_PRODUCTION_DEPLOYMENT_ENABLED -cne 'true' -or $env:GITHUB_EVENT_NAME -cne 'push' -or
            $env:GITHUB_REF -cne "refs/tags/$Label" -or $env:GITHUB_SHA -cne $Commit) {
            throw 'Production requires an enabled stable release tag push for this exact commit.'
        }
        $event = Get-Content -LiteralPath $env:GITHUB_EVENT_PATH -Raw | ConvertFrom-Json
        if ($event.repository.full_name -cne $env:GITHUB_REPOSITORY -or $event.ref -cne $env:GITHUB_REF -or
            $event.deleted -isnot [bool] -or $event.deleted -or $event.created -isnot [bool] -or -not $event.created) {
            throw 'Invalid production release event receipt.'
        }
        $tag = Get-GitHubDeploymentData -Path "commits/refs%2Ftags%2F$Label"
        $ancestry = Get-GitHubDeploymentData -Path "compare/$Commit...refs%2Fheads%2Fmain?per_page=1"
        if ($tag.sha -cne $Commit -or $ancestry.merge_base_commit.sha -cne $Commit -or
            $ancestry.status -cnotin @('ahead', 'identical')) {
            throw 'Production tag must still identify the qualified commit on main.'
        }
        return 'tagged'
    }
    Assert-CommitDeploymentLabel -Label $Label -Commit $Commit
    if ($Label -cmatch '^test-') {
        # A matching string is an identity, not permission. Only the gated
        # workflow's main push or explicit main dispatch may use this identity.
        if ($env:GITHUB_ACTIONS -cne 'true' -or $env:GITHUB_REPOSITORY -cne 'clcdpc/asap-pocketbase' -or
            $env:ASAP_TEST_DEPLOYMENT_ENABLED -cne 'true' -or $env:GITHUB_REF -cne 'refs/heads/main' -or
            $env:GITHUB_SHA -cne $Commit -or [string]::IsNullOrWhiteSpace($env:GITHUB_EVENT_PATH)) {
            throw 'Commit-based test deployment requires the authorized GitHub main workflow context.'
        }
        try {
            $event = Get-Content -LiteralPath $env:GITHUB_EVENT_PATH -Raw | ConvertFrom-Json
            if ($event.repository.full_name -isnot [string] -or
                $event.repository.full_name -cne $env:GITHUB_REPOSITORY -or $event.ref -isnot [string]) {
                throw 'Wrong event repository or ref.'
            }
            if ($env:GITHUB_EVENT_NAME -ceq 'push' -and $event.ref -ceq 'refs/heads/main' -and
                $event.after -is [string] -and $event.after -ceq $Commit -and
                $event.deleted -is [bool] -and $event.deleted -eq $false) {
                return 'automatic'
            }
            if ($env:GITHUB_EVENT_NAME -ceq 'workflow_dispatch') {
                $requested = $event.inputs.deploy_test_iis
                if ($event.ref -cin @('main', 'refs/heads/main') -and $env:EXPLICIT_TEST_DEPLOYMENT -ceq 'true' -and
                    (($requested -is [string] -and $requested -ceq 'true') -or
                    ($requested -is [bool] -and $requested -eq $true))) {
                    return 'manual'
                }
            }
        }
        catch {
            throw 'Commit-based test deployment has an invalid GitHub event receipt.'
        }
        throw 'Commit-based test deployment requires a main push or explicitly requested main dispatch.'
    }
    if ($env:GITHUB_EVENT_NAME -ceq 'workflow_dispatch') {
        return 'manual'
    }
    if ($Label -cmatch '^v[^/]*\.[^/]*\.[^/]*-test\.[^/]*$') {
        return 'tagged'
    }
    return 'manual'
}

function Get-GitHubDeploymentData {
    param([Parameter(Mandatory = $true)] [string] $Path)

    if ([string]::IsNullOrWhiteSpace($env:GH_TOKEN)) {
        throw 'Deployment authorization requires a read-only GitHub token.'
    }
    try {
        return Invoke-RestMethod -Uri "https://api.github.com/repos/clcdpc/asap-pocketbase/$Path" -Method Get `
            -Headers @{ Authorization = "Bearer $env:GH_TOKEN"; Accept = 'application/vnd.github+json'; 'X-GitHub-Api-Version' = '2022-11-28' } `
            -TimeoutSec 30
    }
    catch [System.OperationCanceledException] {
        throw
    }
    catch [System.Management.Automation.PipelineStoppedException] {
        throw
    }
    catch {
        # Do not include request headers or operational configuration in errors.
        throw 'Could not verify deployment source with GitHub; no activation is authorized.'
    }
}

function Get-AutomaticDeploymentSkip {
    param([string] $Commit, [object] $State)

    $head = Get-GitHubDeploymentData -Path 'git/ref/heads/main'
    if ($head.object.sha -cnotmatch '^[0-9a-f]{40}$') {
        throw 'GitHub main head did not contain a full commit SHA.'
    }
    if ($head.object.sha -cne $Commit) {
        return [pscustomobject]@{
            ReasonCode = 'main-moved'
            Reason = "Superseded: current main is $($head.object.sha); this artifact is $Commit."
        }
    }
    if ($null -ne $State) {
        $deployed = Get-ManifestText -Manifest $State -Name 'commitSha'
        if ($deployed -cnotmatch '^[0-9a-f]{40}$') {
            throw 'Recorded deployment commit is invalid; automatic freshness cannot be verified.'
        }
        if ($deployed -cne $Commit) {
            $comparison = Get-GitHubDeploymentData -Path "compare/$deployed...$Commit"
            if ($comparison.status -cnotin @('ahead', 'behind', 'diverged') -or
                $comparison.merge_base_commit.sha -cnotmatch '^[0-9a-f]{40}$') {
                throw 'GitHub deployment ancestry comparison is invalid.'
            }
            if ($comparison.status -cne 'ahead' -or $comparison.merge_base_commit.sha -cne $deployed) {
                return [pscustomobject]@{
                    ReasonCode = 'recorded-deployment-not-ancestor'
                    Reason = "Superseded: recorded deployment $deployed is newer than or unrelated to $Commit; use an explicit dispatch for intentional redeployment."
                }
            }
        }
    }
    return [pscustomobject]@{ ReasonCode = ''; Reason = '' }
}

function Get-AutomaticDeploymentEligibility {
    param([string] $Commit, [object] $State)

    $skip = Get-AutomaticDeploymentSkip -Commit $Commit -State $State
    if (-not [string]::IsNullOrWhiteSpace($skip.ReasonCode)) {
        return [pscustomobject]@{ Decision = 'skip'; ReasonCode = $skip.ReasonCode; Reason = $skip.Reason }
    }

    return [pscustomobject]@{
        Decision = 'eligible'
        ReasonCode = 'eligible'
        Reason = 'Current main and recorded deployment ancestry permit automatic deployment.'
    }
}

function Assert-AutomaticDeploymentEligible {
    param([string] $Commit, [object] $State)

    $eligibility = Get-AutomaticDeploymentEligibility -Commit $Commit -State $State
    if ($eligibility.Decision -ceq 'skip') {
        if ($eligibility.ReasonCode -cnotin @('main-moved', 'recorded-deployment-not-ancestor') -or
            [string]::IsNullOrWhiteSpace($eligibility.Reason)) {
            throw 'Automatic test-IIS deployment eligibility was missing or invalid; no activation is authorized.'
        }
        throw "Automatic test-IIS deployment was blocked before target mutation. $($eligibility.Reason)"
    }
    if ($eligibility.Decision -cne 'eligible' -or $eligibility.ReasonCode -cne 'eligible' -or
        [string]::IsNullOrWhiteSpace($eligibility.Reason)) {
        throw 'Automatic test-IIS deployment eligibility was missing or invalid; no activation is authorized.'
    }
}

function Write-DeploymentResult {
    param([string] $Status, [string] $Reason)

    Write-Host "$DeploymentTarget IIS status: $Status. $Reason"
    if (-not [string]::IsNullOrWhiteSpace($env:GITHUB_OUTPUT)) {
        Add-Content -LiteralPath $env:GITHUB_OUTPUT -Value "deployment_status=$Status"
        Add-Content -LiteralPath $env:GITHUB_OUTPUT -Value "deployment_reason=$Reason"
    }
}

function Write-DeploymentEligibilityResult {
    param(
        [ValidateSet('eligible', 'skip')]
        [string] $Decision,

        [Parameter(Mandatory = $true)]
        [ValidateSet('eligible', 'not-applicable', 'main-moved', 'recorded-deployment-not-ancestor')]
        [string] $ReasonCode,

        [Parameter(Mandatory = $true)]
        [ValidateNotNullOrEmpty()]
        [string] $Reason,

        [Parameter(Mandatory = $true)]
        [ValidateSet('automatic', 'manual', 'tagged')]
        [string] $Source
    )

    if ([string]::IsNullOrWhiteSpace($Reason)) {
        throw 'Deployment eligibility reason is missing.'
    }
    if ($Decision -cnotin @('eligible', 'skip') -or
        $ReasonCode -cnotin @('eligible', 'not-applicable', 'main-moved', 'recorded-deployment-not-ancestor') -or
        $Source -cnotin @('automatic', 'manual', 'tagged') -or
        ($Decision -ceq 'skip' -and
            ($Source -cne 'automatic' -or $ReasonCode -cnotin @('main-moved', 'recorded-deployment-not-ancestor'))) -or
        ($Decision -ceq 'eligible' -and
            (($Source -ceq 'automatic' -and $ReasonCode -cne 'eligible') -or
                ($Source -cne 'automatic' -and $ReasonCode -cne 'not-applicable')))) {
        throw 'Deployment eligibility decision, reason code and source do not agree.'
    }

    Write-Host "$DeploymentTarget IIS eligibility: $Decision. $Reason"
    if (-not [string]::IsNullOrWhiteSpace($env:GITHUB_OUTPUT)) {
        Add-Content -LiteralPath $env:GITHUB_OUTPUT -Value "decision=$Decision"
        Add-Content -LiteralPath $env:GITHUB_OUTPUT -Value "reason_code=$ReasonCode"
        Add-Content -LiteralPath $env:GITHUB_OUTPUT -Value "reason=$Reason"
        Add-Content -LiteralPath $env:GITHUB_OUTPUT -Value "source=$Source"
    }
}

function Get-FullPath {
    param(
        [Parameter(Mandatory = $true)]
        [string] $Path,

        [Parameter(Mandatory = $true)]
        [string] $Name
    )

    if (-not [System.IO.Path]::IsPathFullyQualified($Path)) {
        throw "$Name must be an absolute path."
    }

    try {
        return [System.IO.Path]::GetFullPath($Path).TrimEnd([char] '\', [char] '/')
    }
    catch {
        throw "$Name is not a valid path."
    }
}

function Test-PathWithin {
    param(
        [Parameter(Mandatory = $true)]
        [string] $CandidatePath,

        [Parameter(Mandatory = $true)]
        [string] $DirectoryPath
    )

    $candidate = [System.IO.Path]::GetFullPath($CandidatePath).TrimEnd([char] '\', [char] '/')
    $directory = [System.IO.Path]::GetFullPath($DirectoryPath).TrimEnd([char] '\', [char] '/')
    return $candidate.Equals($directory, [StringComparison]::OrdinalIgnoreCase) -or
        $candidate.StartsWith($directory + [System.IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase) -or
        $candidate.StartsWith($directory + [System.IO.Path]::AltDirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)
}

function Resolve-ToolPath {
    param(
        [Parameter(Mandatory = $true)]
        [string] $ConfiguredPath,

        [Parameter(Mandatory = $true)]
        [string] $Name
    )

    if ([System.IO.Path]::IsPathRooted($ConfiguredPath)) {
        if (-not (Test-Path -LiteralPath $ConfiguredPath -PathType Leaf)) {
            throw "$Name was not found at the configured path."
        }

        return [System.IO.Path]::GetFullPath($ConfiguredPath)
    }

    $command = Get-Command $ConfiguredPath -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if ($null -eq $command) {
        throw "$Name '$ConfiguredPath' was not found on PATH."
    }

    return $command.Source
}

function Get-WebPayloadItem {
    param([string] $Directory, [string] $SkipDirectory)

    foreach ($item in Get-ChildItem -LiteralPath $Directory -Force) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "Web payload contains a filesystem link at '$($item.FullName)'. Inspect the link before deployment."
        }
        if ($item.PSIsContainer -and $item.FullName -eq $SkipDirectory) {
            continue
        }
        $item
        if ($item.PSIsContainer) {
            Get-WebPayloadItem -Directory $item.FullName -SkipDirectory $SkipDirectory
        }
    }
}

function Get-WebPayloadIdentity {
    param(
        [Parameter(Mandatory = $true)]
        [string] $WebRoot
    )

    $entries = @(
        Get-WebPayloadItem -Directory $WebRoot |
            Where-Object { -not $_.PSIsContainer } |
            ForEach-Object {
                [pscustomobject]@{
                    RelativePath = [System.IO.Path]::GetRelativePath($WebRoot, $_.FullName).Replace([System.IO.Path]::DirectorySeparatorChar, '/')
                    Length = [long] $_.Length
                    Hash = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
                }
            } |
            Sort-Object RelativePath
    )

    if ($entries.Count -eq 0) {
        # No qualified archive can match an empty installation.
        return [pscustomobject]@{ Hash = ''; FileCount = 0; Bytes = 0 }
    }

    $identityText = ($entries | ForEach-Object { "$($_.RelativePath)|$($_.Length)|$($_.Hash)" }) -join "`n"
    [pscustomobject]@{
        Hash = Get-Sha256Hex -Bytes ([Text.Encoding]::UTF8.GetBytes($identityText))
        FileCount = $entries.Count
        Bytes = [long](($entries | Measure-Object -Property Length -Sum).Sum)
    }
}

function Test-DeploymentArchive {
    param(
        [Parameter(Mandatory = $true)]
        [string] $ZipPath,

        [Parameter(Mandatory = $true)]
        [string] $ExpectedHash,

        [Parameter(Mandatory = $true)]
        [string] $ExpectedCommit,

        [Parameter(Mandatory = $true)]
        [string] $ExpectedLabel,

        [Parameter(Mandatory = $true)]
        [string] $StagingPath
    )

    $actualZipHash = (Get-FileHash -LiteralPath $ZipPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if (-not $actualZipHash.Equals($ExpectedHash.ToLowerInvariant(), [StringComparison]::OrdinalIgnoreCase)) {
        throw "Deployment ZIP SHA-256 mismatch."
    }

    New-Item -ItemType Directory -Force -Path $StagingPath | Out-Null
    Expand-Archive -LiteralPath $ZipPath -DestinationPath $StagingPath -Force

    $files = @(Get-ChildItem -LiteralPath $StagingPath -Recurse -File -Force)
    foreach ($file in $files) {
        $relative = [System.IO.Path]::GetRelativePath($StagingPath, $file.FullName).Replace([System.IO.Path]::DirectorySeparatorChar, '/')
        $allowed = $relative.Equals('manifest.json', [StringComparison]::OrdinalIgnoreCase) -or
            $relative.StartsWith('web/', [StringComparison]::OrdinalIgnoreCase) -or
            $relative.StartsWith('deployment/', [StringComparison]::OrdinalIgnoreCase) -or
            $relative.StartsWith('hangfire/1.8.25/', [StringComparison]::OrdinalIgnoreCase)
        if (-not $allowed) {
            throw "Deployment ZIP contains an unexpected file: $relative"
        }

        if ($relative -match '(?i)(^|/)(node_modules|pb_data|\.git)(/|$)|(^|/)(application|deployment)\.json$|pocketbase|Asap\.Migration|dev-email|(^|/)(Logs|Keys|EmailCapture)(/|$)|(^|/)(Development\.local\.json|deployment-state\.json(\.in-progress)?|key-[^/]+\.xml)$|\.(log|eml|pfx|p12|key|pem)$') {
            throw "Deployment ZIP contains a forbidden deployment file: $relative"
        }
    }

    $manifestPath = Join-Path $StagingPath 'manifest.json'
    $webRoot = Join-Path $StagingPath 'web'
    $deploymentScriptPath = Join-Path $StagingPath 'deployment\Deploy-Asap.ps1'
    $hangfireScriptPath = Join-Path $StagingPath 'hangfire\1.8.25\install.sql'
    $dacpacPath = Join-Path $webRoot 'Database\Asap.Database.dacpac'
    if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf) -or
        -not (Test-Path -LiteralPath $webRoot -PathType Container) -or
        -not (Test-Path -LiteralPath $deploymentScriptPath -PathType Leaf) -or
        -not (Test-Path -LiteralPath (Join-Path $StagingPath 'deployment/Get-AsapDeploymentDirectory.ps1') -PathType Leaf) -or
        -not (Test-Path -LiteralPath $hangfireScriptPath -PathType Leaf) -or
        -not (Test-Path -LiteralPath $dacpacPath -PathType Leaf) -or
        -not (Test-Path -LiteralPath (Join-Path $webRoot 'Asap.Web.dll') -PathType Leaf)) {
        throw 'Deployment ZIP is missing a required web, DACPAC, deployment, or Hangfire payload.'
    }

    try {
        $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json -DateKind String
    }
    catch {
        throw 'Deployment manifest is not valid JSON.'
    }

    $expectedKind = if ($DeploymentTarget -eq 'Production') { 'asap-production' } else { 'asap-test-iis' }
    if ([int] $manifest.schemaVersion -ne 1 -or
        -not (Get-ManifestText -Manifest $manifest -Name 'deploymentKind').Equals($expectedKind, [StringComparison]::Ordinal)) {
        throw 'Deployment manifest schema or kind is unsupported.'
    }

    $manifestLabel = Get-ManifestText -Manifest $manifest -Name 'versionOrLabel'
    if ($DeploymentTarget -eq 'Production' -and
        (-not (Test-StableReleaseLabel $manifestLabel) -or
        -not (Test-Path -LiteralPath (Join-Path $StagingPath 'deployment/ProductionDatabase.sql') -PathType Leaf))) {
        throw 'Production package requires a stable version and the SQL verification script.'
    }
    $manifestCommit = Get-ManifestText -Manifest $manifest -Name 'commitSha'
    if (-not $manifestLabel.Equals($ExpectedLabel, [StringComparison]::Ordinal) -or
        -not $manifestCommit.Equals($ExpectedCommit, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Deployment manifest identity does not match the expected workflow identity.'
    }
    Assert-CommitDeploymentLabel -Label $manifestLabel -Commit $manifestCommit

    $buildUtc = Get-ManifestText -Manifest $manifest -Name 'buildUtc'
    $parsedBuildUtc = [DateTimeOffset]::MinValue
    if (-not $buildUtc.EndsWith('Z', [StringComparison]::Ordinal) -or
        -not [DateTimeOffset]::TryParse(
            $buildUtc,
            [Globalization.CultureInfo]::InvariantCulture,
            [Globalization.DateTimeStyles]::RoundtripKind,
            [ref] $parsedBuildUtc)) {
        throw 'Deployment manifest buildUtc is not a UTC timestamp.'
    }

    if ([int] $manifest.applicationSchemaVersion -ne 13 -or
        [int] $manifest.hangfireSchemaVersion -ne 9) {
        throw 'Deployment manifest contains an unsupported schema contract.'
    }

    $dacpacHash = (Get-FileHash -LiteralPath $dacpacPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if (-not $dacpacHash.Equals((Get-ManifestText -Manifest $manifest -Name 'dacpacSha256'), [StringComparison]::OrdinalIgnoreCase)) {
        throw 'DACPAC SHA-256 does not match the deployment manifest.'
    }

    $hangfireHash = (Get-FileHash -LiteralPath $hangfireScriptPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if (-not $hangfireHash.Equals((Get-ManifestText -Manifest $manifest -Name 'hangfireInstallSha256'), [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Hangfire schema asset SHA-256 does not match the deployment manifest.'
    }

    $webIdentity = Get-WebPayloadIdentity -WebRoot $webRoot
    if (-not $webIdentity.Hash.Equals((Get-ManifestText -Manifest $manifest -Name 'webPayloadSha256'), [StringComparison]::OrdinalIgnoreCase) -or
        [int] $manifest.webFileCount -ne $webIdentity.FileCount -or
        [long] $manifest.webPayloadBytes -ne $webIdentity.Bytes) {
        throw 'Published web payload identity does not match the deployment manifest.'
    }

    [pscustomobject]@{
        StagingPath = $StagingPath
        WebRoot = $webRoot
        DacpacPath = $dacpacPath
        HangfireScriptPath = $hangfireScriptPath
        DeploymentScriptPath = $deploymentScriptPath
        Manifest = $manifest
        ZipHash = $actualZipHash
        DacpacHash = $dacpacHash
    }
}

function Test-PublishedApplicationConfigPath {
    param(
        [Parameter(Mandatory = $true)]
        [string] $WebRoot,

        [Parameter(Mandatory = $true)]
        [string] $ExternalApplicationConfigPath
    )

    $dll = Join-Path $WebRoot 'Asap.Web.dll'
    $root = @(& dotnet $dll --clc-appdata-directory)
    if ($LASTEXITCODE -ne 0 -or $root.Count -ne 1 -or -not [IO.Path]::IsPathFullyQualified([string] $root[0])) {
        throw 'Published application directory discovery failed.'
    }
    $publishedConfigPath = Join-Path $root[0] 'Config/application.json'
    $deploymentConfigPath = Get-FullPath $ExternalApplicationConfigPath 'ExternalApplicationConfigPath'
    if (-not $publishedConfigPath.Equals($deploymentConfigPath, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Discovered configuration '$publishedConfigPath' does not match ExternalApplicationConfigPath '$deploymentConfigPath'."
    }
}

function Test-ProductionStatePath {
    param([string] $Path)

    # Only an absent file means clean state. Surface ACL, directory and I/O errors.
    try { $null = [IO.File]::GetAttributes($Path); return $true }
    catch [IO.FileNotFoundException] { return $false }
}

function Read-DeploymentState {
    param(
        [Parameter(Mandatory = $true)]
        [string] $StatePath
    )

    if ($DeploymentTarget -eq 'Production') {
        if (-not (Test-ProductionStatePath -Path $StatePath)) { return $null }
    }
    elseif (-not (Test-Path -LiteralPath $StatePath -PathType Leaf)) {
        return $null
    }

    try {
        $state = Get-Content -LiteralPath $StatePath -Raw | ConvertFrom-Json -NoEnumerate
    }
    catch {
        throw 'The previous deployment state file is not valid JSON.'
    }

    if ([int] $state.schemaVersion -ne 1) {
        throw 'The previous deployment state file has an unsupported schema.'
    }
    $recordedTarget = $state.PSObject.Properties['targetEnvironment']
    $expectedTarget = if ($DeploymentTarget -eq 'Production') { 'Production' } else { 'DEVWEB' }
    if (($null -eq $recordedTarget -and $DeploymentTarget -eq 'Production') -or
        ($null -ne $recordedTarget -and $recordedTarget.Value -cne $expectedTarget)) {
        throw 'Previous deployment receipt does not belong to the selected target.'
    }

    foreach ($name in @('versionOrLabel', 'commitSha', 'deploymentZipSha256', 'dacpacSha256', 'deployedUtc')) {
        [void] (Get-ManifestText -Manifest $state -Name $name)
    }

    if ($DeploymentTarget -eq 'Production' -and (
        $state -isnot [pscustomobject] -or $state.targetEnvironment -isnot [string] -or
        $state.outcome -isnot [string] -or $state.outcome -cne 'success' -or
        -not (Test-StableReleaseLabel $state.versionOrLabel) -or
        $state.commitSha -isnot [string] -or $state.commitSha -notmatch '^[0-9a-f]{40}\z' -or
        $state.deploymentZipSha256 -isnot [string] -or $state.deploymentZipSha256 -notmatch '^[0-9a-f]{64}\z' -or
        $state.dacpacSha256 -isnot [string] -or $state.dacpacSha256 -notmatch '^[0-9a-f]{64}\z')) {
        throw 'Previous production receipt has an invalid release identity or outcome.'
    }

    return $state
}

function Assert-ProductionReleaseOrder {
    param($State, [string] $Label, [string] $Commit)

    if ($null -eq $State) { return }
    # Both labels have passed stable-tag validation. Compare all three numeric components.
    $requested = $Label.Substring(1).Split('.')
    $recorded = $State.versionOrLabel.Substring(1).Split('.')
    for ($i = 0; $i -lt 3; $i++) {
        $order = ([bigint] $requested[$i]).CompareTo([bigint] $recorded[$i])
        if ($order -gt 0) { return }
        if ($order -lt 0) { throw "Production release $Label is older than recorded release $($State.versionOrLabel)." }
    }
    if ($State.commitSha -ne $Commit) { throw "Production release $Label is already recorded for a different commit." }
}

function New-ProductionDeploymentMarker {
    param([string] $Path, $Archive)

    $json = [ordered]@{
        versionOrLabel = $Archive.Manifest.versionOrLabel
        commitSha = $Archive.Manifest.commitSha
        deploymentZipSha256 = $Archive.ZipHash
        githubRunId = $env:GITHUB_RUN_ID
        githubRunAttempt = $env:GITHUB_RUN_ATTEMPT
    } | ConvertTo-Json
    # Reserve the final name exclusively. Even a partial write blocks later deployments.
    $stream = [IO.File]::Open($Path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try {
        $bytes = [Text.Encoding]::UTF8.GetBytes($json)
        $stream.Write($bytes, 0, $bytes.Length)
        $stream.Flush($true)
    }
    finally { $stream.Dispose() }
    if ([IO.File]::ReadAllText($Path) -cne $json) { throw "Could not verify production deployment marker at '$Path'." }
}

function Read-ExternalConfiguration {
    param(
        [Parameter(Mandatory = $true)]
        [string] $ApplicationConfigPath,

        [Parameter(Mandatory = $true)]
        [string] $DeploymentPath
    )

    try {
        $configuration = Get-Content -LiteralPath $ApplicationConfigPath -Raw | ConvertFrom-Json
        $keysPath = Get-RequiredText -Object $configuration.Application -Name 'DataProtectionKeysPath'
        $keysPath = Get-FullPath -Path $keysPath -Name 'Application.DataProtectionKeysPath'
    }
    catch {
        throw 'The external application configuration is missing or invalid.'
    }

    if ($DeploymentTarget -eq 'Production') {
        if ($configuration.Environment.Name -cne 'Production' -or
            $configuration.Environment.IsNonProduction -isnot [bool] -or $configuration.Environment.IsNonProduction) {
            throw 'Production requires Environment.Name=Production and Environment.IsNonProduction=false.'
        }
    }
    else {
        Assert-NonProductionConfiguration -Configuration $configuration
        if ($configuration.Environment.PSObject.Properties['Name'] -and $configuration.Environment.Name -eq 'Production') {
            throw 'DEV application configuration cannot identify itself as Production.'
        }
    }

    if (-not (Test-Path -LiteralPath $keysPath -PathType Container)) {
        throw 'The external Data Protection key directory is unavailable.'
    }

    if ((Test-PathWithin -CandidatePath $ApplicationConfigPath -DirectoryPath $DeploymentPath) -or
        (Test-PathWithin -CandidatePath $keysPath -DirectoryPath $DeploymentPath)) {
        throw 'External application configuration and Data Protection keys must be outside the replaceable web path.'
    }

    $logPath = $configuration.Application.PSObject.Properties['LogPath']
    $configDirectory = Split-Path -Parent $ApplicationConfigPath
    $expectedLogs = Join-Path (Split-Path -Parent $configDirectory) 'Logs'
    if ($null -eq $logPath) {
        $logs = $expectedLogs
    }
    elseif ($logPath.Value -isnot [string] -or [string]::IsNullOrWhiteSpace($logPath.Value)) {
        throw 'Set Application.LogPath to an absolute directory path outside the replaceable web path.'
    }
    else {
        $logs = $logPath.Value
    }
    # Compare the original absolute path so a volume root retains its separator.
    $null = Get-FullPath -Path $logs -Name 'Application.LogPath'
    if (Test-PathWithin -CandidatePath $logs -DirectoryPath $DeploymentPath) {
        throw 'Application.LogPath must be outside the replaceable web path.'
    }

    if (-not $expectedLogs.Equals([IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($logs)), [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Application.LogPath must match the shared application Logs directory.'
    }
    $physicalPaths = @($DeploymentPath, $keysPath, $configDirectory, $expectedLogs)
    $email = $configuration.PSObject.Properties['EmailSafety']
    $mode = if ($email -and $email.Value) { $email.Value.PSObject.Properties['DeliveryMode'] }
    if (-not $mode -or $mode.Value -cne 'postmark') {
        $capture = if ($email -and $email.Value) { $email.Value.PSObject.Properties['CapturePath'] }
        if (-not $capture -or $capture.Value -isnot [string] -or [string]::IsNullOrWhiteSpace($capture.Value)) {
            throw 'Set EmailSafety.CapturePath to a protected external directory before deployment.'
        }
        $null = Get-FullPath -Path $capture.Value -Name 'EmailSafety.CapturePath'
        if ((Test-PathWithin $capture.Value $DeploymentPath) -or (Test-PathWithin $DeploymentPath $capture.Value)) {
            throw 'EmailSafety.CapturePath must be separate from the replaceable web path.'
        }
        if (-not (Test-Path -LiteralPath $capture.Value -PathType Container)) {
            throw 'The commissioned EmailSafety.CapturePath directory is unavailable.'
        }
        $physicalPaths += $capture.Value
    }
    foreach ($path in $physicalPaths) {
        for ($dir = [IO.DirectoryInfo]::new($path); $null -ne $dir; $dir = $dir.Parent) {
            if ($dir.Exists -and $dir.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                throw "Deployment directories require physical paths without links. Found a link at '$($dir.FullName)'."
            }
        }
    }

    return $configuration
}

function Assert-NonProductionConfiguration {
    param([Parameter(Mandatory = $true)] [object] $Configuration)

    $environment = $Configuration.PSObject.Properties['Environment']
    $marker = if ($null -ne $environment -and $null -ne $environment.Value) {
        $environment.Value.PSObject.Properties['IsNonProduction']
    }
    if ($null -eq $marker -or $marker.Value -isnot [bool] -or $marker.Value -ne $true) {
        throw 'Test deployment requires external Environment.IsNonProduction to be exactly true.'
    }
}

function Get-SqlConnectionDetails {
    param(
        [Parameter(Mandatory = $true)]
        [string] $ConnectionString
    )

    try {
        $builder = [System.Data.Common.DbConnectionStringBuilder]::new()
        $builder.PSObject.Properties['ConnectionString'].Value = $ConnectionString
    }
    catch {
        throw 'SQL deployment connection string is not valid.'
    }

    if ($DeploymentTarget -eq 'Production') {
        # sqlcmd and SqlPackage must route identically. In particular neither
        # connection may redirect reads, attach a file or use failover routing.
        foreach ($key in $builder.Keys) {
            if ($key -notin @('Server','Data Source','Database','Initial Catalog','Integrated Security',
                'Trusted_Connection','Encrypt','TrustServerCertificate','MultipleActiveResultSets','Application Name')) {
                throw 'Unsupported production SQL connection option.'
            }
        }
    }
    foreach ($aliases in @(
        @('Data Source', 'Server', 'Address', 'Addr', 'Network Address'),
        @('Initial Catalog', 'Database'),
        @('Integrated Security', 'Trusted_Connection')
    )) {
        if (@($aliases | Where-Object { $builder.ContainsKey($_) }).Count -gt 1) {
            throw 'SQL connection string contains ambiguous aliases.'
        }
    }

    $dataSource = $null
    foreach ($name in @('Data Source', 'Server', 'Address', 'Addr', 'Network Address')) {
        if ($builder.ContainsKey($name)) {
            $dataSource = [string] $builder[$name]
            break
        }
    }
    $database = $null
    foreach ($name in @('Initial Catalog', 'Database')) {
        if ($builder.ContainsKey($name)) {
            $database = [string] $builder[$name]
            break
        }
    }
    $integratedValue = $null
    foreach ($name in @('Integrated Security', 'Trusted_Connection')) {
        if ($builder.ContainsKey($name)) {
            $integratedValue = [string] $builder[$name]
            break
        }
    }
    $trustValue = $null
    if ($builder.ContainsKey('TrustServerCertificate')) {
        $trustValue = [string] $builder['TrustServerCertificate']
    }

    if ([string]::IsNullOrWhiteSpace($dataSource) -or [string]::IsNullOrWhiteSpace($database)) {
        throw 'SQL deployment connection string must specify a server and database.'
    }

    [pscustomobject]@{
        DataSource = $dataSource
        Database = $database
        IntegratedSecurity = $integratedValue -match '^(?i:true|yes|sspi|1)$'
        TrustServerCertificate = $trustValue -match '^(?i:true|yes|1)$'
    }
}

function Get-DevSqlOverrideSettings {
    param([Parameter(Mandatory = $true)] [object] $Configuration)
    $property = $Configuration.PSObject.Properties['AllowSqlDataLoss']
    if ($null -ne $property -and $property.Value -isnot [bool]) {
        throw 'Host AllowSqlDataLoss must be a JSON boolean; missing defaults to false.'
    }
    $enabled = $null -ne $property -and $property.Value -eq $true
    if ($DeploymentTarget -eq 'Production' -and $enabled) {
        throw 'Production forbids AllowSqlDataLoss.'
    }
    $target = $Configuration.PSObject.Properties['SqlDataLossTarget']
    if ($enabled -and ($null -eq $target -or $null -eq $target.Value)) {
        throw 'Host AllowSqlDataLoss requires an operator-verified SqlDataLossTarget.'
    }
    return [pscustomobject]@{
        Enabled = $enabled
        Target = if ($null -ne $target) { $target.Value } else { $null }
    }
}

function Read-HostConfiguration {
    param([string] $Path)

    $hostRoot = if ($Path) {
        Split-Path -Parent (Split-Path -Parent (Get-FullPath $Path 'ConfigPath'))
    }
    else {
        Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'clc-asap'
    }
    $configPath = Join-Path (Get-AsapDeploymentDirectory $hostRoot) 'deployment.json'
    if ($Path -and $configPath -ne [IO.Path]::GetFullPath($Path)) {
        throw 'ConfigPath must select the commissioned canonical or legacy deployment configuration.'
    }
    if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) {
        throw "Host deployment configuration was not found at $configPath."
    }

    try {
        $config = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
    }
    catch {
        throw 'Host deployment configuration is not valid JSON.'
    }
    # Existing DEVWEB configuration predates DeploymentTarget and is DEV-only.
    $targetProperty = $config.PSObject.Properties['DeploymentTarget']
    $configuredTarget = if ($null -eq $targetProperty) { 'Dev' } else { $targetProperty.Value }
    if ($configuredTarget -cne $DeploymentTarget) {
        throw 'Host deployment target does not match the selected deployment target.'
    }
    $override = Get-DevSqlOverrideSettings -Configuration $config

    $deploymentPath = Get-FullPath -Path (Get-RequiredText -Object $config -Name 'DeploymentPath') -Name 'DeploymentPath'
    $stagingRoot = Get-FullPath -Path (Get-RequiredText -Object $config -Name 'StagingRoot') -Name 'StagingRoot'
    $backupRoot = Get-FullPath -Path (Get-RequiredText -Object $config -Name 'BackupRoot') -Name 'BackupRoot'
    $applicationConfigPath = Get-FullPath -Path (Get-RequiredText -Object $config -Name 'ExternalApplicationConfigPath') -Name 'ExternalApplicationConfigPath'
    $statePath = Join-Path (Split-Path -Parent $configPath) 'deployment-state.json'

    foreach ($directory in @(
        @{ Path = $deploymentPath; Name = 'DeploymentPath' },
        @{ Path = $stagingRoot; Name = 'StagingRoot' },
        @{ Path = $backupRoot; Name = 'BackupRoot' }
    )) {
        if (-not (Test-Path -LiteralPath $directory.Path -PathType Container)) {
            throw "$($directory.Name) does not exist."
        }
    }

    if (-not (Test-Path -LiteralPath $applicationConfigPath -PathType Leaf)) {
        throw 'ExternalApplicationConfigPath does not exist.'
    }

    if ((Test-PathWithin -CandidatePath $configPath -DirectoryPath $deploymentPath) -or
        (Test-PathWithin -CandidatePath $statePath -DirectoryPath $deploymentPath) -or
        (Test-PathWithin -CandidatePath $stagingRoot -DirectoryPath $deploymentPath) -or
        (Test-PathWithin -CandidatePath $backupRoot -DirectoryPath $deploymentPath)) {
        throw 'Host configuration, state, staging and backup paths must be outside the replaceable web path.'
    }

    $externalConfiguration = Read-ExternalConfiguration -ApplicationConfigPath $applicationConfigPath -DeploymentPath $deploymentPath

    $persistent = @((Split-Path -Parent $configPath), (Split-Path -Parent $applicationConfigPath),
        $externalConfiguration.Application.DataProtectionKeysPath, (Join-Path $hostRoot 'Logs'), $stagingRoot, $backupRoot)
    if ($externalConfiguration.EmailSafety.DeliveryMode -cne 'postmark') {
        $persistent += $externalConfiguration.EmailSafety.CapturePath
    }
    Assert-AsapDirectorySeparation $deploymentPath $persistent

    $readinessText = Get-RequiredText -Object $config -Name 'ReadinessUrl'
    try {
        $readinessUri = [Uri]::new($readinessText, [UriKind]::Absolute)
    }
    catch {
        throw 'ReadinessUrl is not an absolute HTTPS URL.'
    }
    if ($readinessUri.Scheme -ne 'https' -or
        $readinessUri.AbsolutePath.TrimEnd('/') -ne '/health/ready') {
        throw 'ReadinessUrl must be an HTTPS /health/ready URL.'
    }

    foreach ($connectionName in @('AsapDatabaseConnectionString', 'HangfireDatabaseConnectionString')) {
        $connectionString = Get-RequiredText -Object $config -Name $connectionName
        try {
            $connection = Get-SqlConnectionDetails -ConnectionString $connectionString
        }
        catch {
            throw "$connectionName is not a valid SQL connection string."
        }
        if (-not $connection.IntegratedSecurity) {
            throw "$connectionName must use Windows Integrated Security."
        }
        $runtimeName = $connectionName.Replace('ConnectionString', '')
        $runtimeText = Get-RequiredText -Object $externalConfiguration.ConnectionStrings -Name $runtimeName
        $runtime = Get-SqlConnectionDetails -ConnectionString $runtimeText
        if (-not $runtime.IntegratedSecurity -or $runtime.DataSource -ne $connection.DataSource -or
            $runtime.Database -cne $connection.Database -or $connection.Database -in @('master','model','msdb','tempdb')) {
            throw "$runtimeName runtime and deployment targets must identify the same user database."
        }
        if ($DeploymentTarget -eq 'Production') {
            $pin = $config.ProductionSqlTargets.$runtimeName
            [void] (Get-RequiredText -Object $pin -Name 'ServerName')
            if ((Get-RequiredText -Object $pin -Name 'DatabaseName') -cne $connection.Database) {
                throw "$runtimeName does not match the pinned production catalog."
            }
        }
    }

    $sqlPackagePath = Resolve-ToolPath -ConfiguredPath (Get-RequiredText -Object $config -Name 'SqlPackagePath') -Name 'SqlPackage'
    $sqlCmdPath = Resolve-ToolPath -ConfiguredPath (Get-RequiredText -Object $config -Name 'SqlCmdPath') -Name 'sqlcmd'

    [pscustomobject]@{
        PersistentDirectories = $persistent
        PlanDirectory = if ((Split-Path -Leaf (Split-Path -Parent $configPath)) -eq 'Deployment') { $stagingRoot }
        ConfigPath = $configPath
        StatePath = $statePath
        IisSiteName = Get-RequiredText -Object $config -Name 'IisSiteName'
        IisAppPoolName = Get-RequiredText -Object $config -Name 'IisAppPoolName'
        DeploymentPath = $deploymentPath
        StagingRoot = $stagingRoot
        BackupRoot = $backupRoot
        ExternalApplicationConfigPath = $applicationConfigPath
        ExternalConfiguration = $externalConfiguration
        ReadinessUrl = $readinessUri.AbsoluteUri
        AsapDatabaseConnectionString = Get-RequiredText -Object $config -Name 'AsapDatabaseConnectionString'
        HangfireDatabaseConnectionString = Get-RequiredText -Object $config -Name 'HangfireDatabaseConnectionString'
        SqlPackagePath = $sqlPackagePath
        SqlCmdPath = $sqlCmdPath
        AllowSqlDataLoss = $override.Enabled
        ProductionSqlTargets = if ($DeploymentTarget -eq 'Production') { $config.ProductionSqlTargets }
        SqlDataLossTarget = $override.Target
    }
}

function Get-SqlCmdArguments {
    param(
        [Parameter(Mandatory = $true)]
        [string] $ConnectionString
    )

    $connection = Get-SqlConnectionDetails -ConnectionString $ConnectionString
    if (-not $connection.IntegratedSecurity) {
        throw 'SQL deployment connections must use Windows Integrated Security.'
    }

    $arguments = @(
        '-S', [string] $connection.DataSource,
        '-d', [string] $connection.Database,
        '-E',
        '-b',
        '-I',
        '-h', '-1',
        '-W'
    )
    if ($connection.TrustServerCertificate) {
        $arguments += '-C'
    }

    return $arguments
}

function Invoke-ProductionDatabaseCheck {
    param(
        [object] $Config,
        [ValidateSet('AsapDatabase', 'HangfireDatabase')] [string] $Role,
        [ValidateSet('Preflight', 'Backup', 'Verify')] [string] $Operation,
        [bool] $AllowFresh
    )
    $pin = $Config.ProductionSqlTargets.$Role
    $server = Get-RequiredText -Object $pin -Name 'ServerName'
    $database = Get-RequiredText -Object $pin -Name 'DatabaseName'
    $connection = $Config."${Role}ConnectionString"
    $arguments = @(Get-SqlCmdArguments -ConnectionString $connection)
    # Pass identities as UTF-16 hex, never as interpolated SQL identifiers.
    $serverHex = [Convert]::ToHexString([Text.Encoding]::Unicode.GetBytes($server))
    $databaseHex = [Convert]::ToHexString([Text.Encoding]::Unicode.GetBytes($database))
    $fresh = if ($AllowFresh) { 'yes' } else { 'no' }
    & $Config.SqlCmdPath @arguments '-v' "Role=$Role" "Operation=$Operation" "AllowFresh=$fresh" `
        "ServerHex=$serverHex" "DatabaseHex=$databaseHex" '-i' (Join-Path $PSScriptRoot 'ProductionDatabase.sql')
    if ($LASTEXITCODE -ne 0) {
        throw "Production SQL $Operation failed for $Role."
    }
}

function Get-DatabaseRecoveryModel {
    param(
        [Parameter(Mandatory = $true)] [string] $SqlCmdPath,
        [Parameter(Mandatory = $true)] [string] $ConnectionString
    )

    $arguments = @(Get-SqlCmdArguments -ConnectionString $ConnectionString)
    $output = & $SqlCmdPath @arguments '-Q' 'SET NOCOUNT ON; SELECT recovery_model_desc FROM sys.databases WHERE database_id = DB_ID();' 2>&1
    if ($LASTEXITCODE -ne 0) {
        throw 'ASAP database recovery-model query failed.'
    }
    $models = @($output | ForEach-Object { ([string] $_).Trim() } | Where-Object { $_ -cmatch '^(SIMPLE|FULL|BULK_LOGGED)$' })
    if ($models.Count -ne 1) {
        throw 'ASAP database recovery-model query returned no unique usable model.'
    }
    return $models[0]
}

function Set-NonProductionDatabaseRecovery {
    param(
        [Parameter(Mandatory = $true)] [object] $ExternalConfiguration,
        [Parameter(Mandatory = $true)] [string] $SqlCmdPath,
        [Parameter(Mandatory = $true)] [string] $ConnectionString
    )

    Assert-NonProductionConfiguration -Configuration $ExternalConfiguration
    $model = Get-DatabaseRecoveryModel -SqlCmdPath $SqlCmdPath -ConnectionString $ConnectionString
    if ($model -eq 'SIMPLE') {
        Write-Host 'Non-production ASAP database recovery is already SIMPLE; no change required.'
        return
    }

    $arguments = @(Get-SqlCmdArguments -ConnectionString $ConnectionString)
    $null = & $SqlCmdPath @arguments '-Q' 'ALTER DATABASE CURRENT SET RECOVERY SIMPLE;' 2>&1
    if ($LASTEXITCODE -ne 0) {
        throw "Could not change the non-production ASAP database recovery model from $model to SIMPLE."
    }
    $verified = Get-DatabaseRecoveryModel -SqlCmdPath $SqlCmdPath -ConnectionString $ConnectionString
    if ($verified -ne 'SIMPLE') {
        throw "Non-production ASAP database recovery must be SIMPLE after enforcement (actual $verified)."
    }
    Write-Host "Changed non-production ASAP database recovery from $model to SIMPLE and verified it."
}

function Get-HangfireSchemaVersion {
    param(
        [Parameter(Mandatory = $true)]
        [string] $SqlCmdPath,

        [Parameter(Mandatory = $true)]
        [string] $ConnectionString
    )

    $query = "IF OBJECT_ID(N'[HangFire].[Schema]', N'U') IS NULL SELECT 0; ELSE SELECT ISNULL(MAX([Version]), 0) FROM [HangFire].[Schema];"
    $arguments = @(Get-SqlCmdArguments -ConnectionString $ConnectionString)
    $output = & $SqlCmdPath @arguments '-Q' $query 2>&1
    if ($LASTEXITCODE -ne 0) {
        throw 'The Hangfire schema preflight query failed.'
    }

    $values = @(
        $output |
            ForEach-Object { [string] $_ } |
            Where-Object { $_ -match '^\s*\d+\s*$' } |
            Select-Object -Last 1
    )
    if ($values.Count -ne 1) {
        throw 'The Hangfire schema preflight returned no usable version.'
    }

    return [int] $values[0].Trim()
}

function Invoke-HangfireSchemaInstall {
    param(
        [Parameter(Mandatory = $true)]
        [string] $SqlCmdPath,

        [Parameter(Mandatory = $true)]
        [string] $ConnectionString,

        [Parameter(Mandatory = $true)]
        [string] $InstallScriptPath
    )

    $arguments = @(Get-SqlCmdArguments -ConnectionString $ConnectionString)
    & $SqlCmdPath @arguments '-i' $InstallScriptPath
    if ($LASTEXITCODE -ne 0) {
        throw 'Hangfire schema 9 preparation failed.'
    }
}

function Invoke-DacpacPublish {
    param(
        [Parameter(Mandatory = $true)]
        [string] $SqlCmdPath,

        [Parameter(Mandatory = $true)]
        [string] $SqlPackagePath,

        [Parameter(Mandatory = $true)]
        [string] $ConnectionString,

        [Parameter(Mandatory = $true)]
        [string] $DacpacPath,

        [switch] $AllowSqlDataLoss,

        [object] $Plan
    )

    if ($AllowSqlDataLoss) {
        Assert-DevSqlPlan -Plan $Plan
    }

    # Execute the validated DACPAC's own idempotent schema guards/retirements
    # before any publish. The opt-in never bypasses schema identity/version checks.
    $package = [IO.Compression.ZipFile]::OpenRead($DacpacPath)
    $preflightPath = [IO.Path]::GetTempFileName()
    try {
        $entry = $package.GetEntry('predeploy.sql')
        if ($null -eq $entry) {
            throw 'Application DACPAC has no pre-deployment contract.'
        }
        $reader = [IO.StreamReader]::new($entry.Open())
        try {
            $preflight = $reader.ReadToEnd()
            if (-not $AllowSqlDataLoss -and $DeploymentTarget -eq 'Dev') {
                $preflight = "EXEC sys.sp_set_session_context N'AsapBeforeProtectedPlan', 1;`n" + $preflight
            }
            [IO.File]::WriteAllText($preflightPath, $preflight, [Text.UTF8Encoding]::new($false))
        }
        finally {
            $reader.Dispose()
        }
        $sqlArguments = @(Get-SqlCmdArguments -ConnectionString $ConnectionString)
        & $SqlCmdPath @sqlArguments '-i' $preflightPath
        if ($LASTEXITCODE -ne 0) {
            throw 'Application DACPAC pre-deployment contract failed.'
        }
    }
    finally {
        $package.Dispose()
        Remove-Item -LiteralPath $preflightPath -Force -ErrorAction SilentlyContinue
    }

    if ($AllowSqlDataLoss) {
        # Execute the integrity-checked bytes, rather than asking an unprotected
        # Publish action to generate a different plan after the checks.
        Assert-DevSqlPlan -Plan $Plan
        $sqlArguments = @(Get-SqlCmdArguments -ConnectionString $ConnectionString)
        & $SqlCmdPath @sqlArguments '-i' $Plan.ScriptPath
        if ($LASTEXITCODE -ne 0) {
            throw 'DEV application SQL plan execution failed; database state may have changed.'
        }
        return
    }

    $arguments = @(
        '/Action:Publish',
        "/SourceFile:$DacpacPath",
        "/TargetConnectionString:$ConnectionString",
        '/p:BlockOnPossibleDataLoss=True',
        '/p:CreateNewDatabase=False',
        '/p:DropObjectsNotInSource=False',
        '/p:ScriptDatabaseOptions=False'
    )
    & $SqlPackagePath @arguments
    if ($LASTEXITCODE -ne 0) {
        throw 'Application DACPAC publish failed.'
    }
}

function Get-DeploymentMachineName {
    return [Environment]::MachineName
}

function Assert-SqlDataLossTarget {
    param(
        [Parameter(Mandatory = $true)] [object] $Config,
        [Parameter(Mandatory = $true)] [string] $ExpectedTarget
    )

    Assert-NonProductionConfiguration -Configuration $Config.ExternalConfiguration
    try {
        $target = $ExpectedTarget | ConvertFrom-Json
        foreach ($name in @('machineName', 'iisHostName', 'sqlServerName', 'databaseName')) {
            [void] (Get-RequiredText -Object $target -Name $name)
        }
        $environmentName = Get-RequiredText -Object $Config.ExternalConfiguration.Environment -Name 'Name'
    }
    catch {
        throw 'SQL data-loss target identity is missing or malformed.'
    }
    $readiness = [Uri] $Config.ReadinessUrl
    if ($environmentName -notin @('Test', 'Development', 'Dev') -or
        -not $target.machineName.Equals('DEVWEB', [StringComparison]::OrdinalIgnoreCase) -or
        -not $target.iisHostName.Equals('devasap.clcohio.org', [StringComparison]::OrdinalIgnoreCase) -or
        -not $target.machineName.Equals((Get-DeploymentMachineName), [StringComparison]::OrdinalIgnoreCase) -or
        $readiness.Scheme -ne 'https' -or $readiness.Port -ne 443 -or $readiness.UserInfo -ne '' -or
        -not $target.iisHostName.Equals($readiness.DnsSafeHost, [StringComparison]::OrdinalIgnoreCase) -or
        $target.databaseName -in @('master', 'model', 'msdb', 'tempdb')) {
        throw 'SQL data-loss target does not match the pinned non-production machine/site/database.'
    }
    $bindings = @(Get-WebBinding -Name $Config.IisSiteName -Protocol 'https' -ErrorAction Stop)
    if (-not @($bindings | Where-Object {
        ([string] $_.bindingInformation).Equals("*:443:$($target.iisHostName)", [StringComparison]::OrdinalIgnoreCase) -or
        ([string] $_.bindingInformation) -match (':443:' + [regex]::Escape($target.iisHostName) + '$')
    }).Count) {
        throw 'SQL data-loss target host has no matching HTTPS IIS binding.'
    }

    $runtimeConnectionString = Get-RequiredText -Object $Config.ExternalConfiguration.ConnectionStrings -Name 'AsapDatabase'
    foreach ($text in @($Config.AsapDatabaseConnectionString, $runtimeConnectionString)) {
        $builder = [System.Data.Common.DbConnectionStringBuilder]::new()
        $builder.PSObject.Properties['ConnectionString'].Value = $text
        foreach ($key in @('Failover Partner', 'AttachDBFilename', 'Initial File Name', 'Extended Properties', 'User Instance')) {
            if ($builder.ContainsKey($key)) {
                throw 'SQL data-loss connections cannot use failover or file-attachment routing.'
            }
        }
    }
    $deploymentSql = Get-SqlConnectionDetails -ConnectionString $Config.AsapDatabaseConnectionString
    $runtimeSql = Get-SqlConnectionDetails -ConnectionString $runtimeConnectionString
    if (-not $runtimeSql.IntegratedSecurity -or -not $deploymentSql.IntegratedSecurity -or
        -not $runtimeSql.DataSource.Equals($deploymentSql.DataSource, [StringComparison]::OrdinalIgnoreCase) -or
        -not $runtimeSql.Database.Equals($deploymentSql.Database, [StringComparison]::OrdinalIgnoreCase) -or
        -not $deploymentSql.Database.Equals($target.databaseName, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'SQL data-loss runtime and deployment database targets do not match.'
    }

    # The connection's server text may be an alias. Verify the server/database
    # actually reached, rather than treating a label/boolean as proof of DEV.
    $arguments = @(Get-SqlCmdArguments -ConnectionString $Config.AsapDatabaseConnectionString)
    $query = "SET NOCOUNT ON; SELECT CONCAT('ASAP_TARGET|', CONVERT(nvarchar(128), SERVERPROPERTY('ServerName')), '|', DB_NAME());"
    $output = & $Config.SqlCmdPath @arguments '-w' '65535' '-Q' $query 2>&1
    if ($LASTEXITCODE -ne 0) {
        throw 'SQL data-loss target identity query failed.'
    }
    $identities = @($output | ForEach-Object { ([string] $_).Trim() } | Where-Object { $_ -cmatch '^ASAP_TARGET\|[^|]+\|[^|]+$' })
    $expectedIdentity = "ASAP_TARGET|$($target.sqlServerName)|$($target.databaseName)"
    if ($identities.Count -ne 1 -or -not $identities[0].Equals($expectedIdentity, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'SQL data-loss connected server/database does not match the independently pinned target.'
    }
    return [ordered]@{
        machineName = $target.machineName
        iisHostName = $target.iisHostName
        sqlServerName = $target.sqlServerName
        databaseName = $target.databaseName
    }
}

function Get-SqlPlanSha256 {
    param(
        [Parameter(Mandatory = $true)] [object] $Context,
        [Parameter(Mandatory = $true)] [string] $ScriptPath,
        [Parameter(Mandatory = $true)] [string] $ReportPath
    )
    $identity = [ordered]@{
        context = $Context
        scriptSha256 = (Get-FileHash -LiteralPath $ScriptPath -Algorithm SHA256).Hash.ToLowerInvariant()
        reportSha256 = (Get-FileHash -LiteralPath $ReportPath -Algorithm SHA256).Hash.ToLowerInvariant()
    } | ConvertTo-Json -Depth 5 -Compress
    return Get-Sha256Hex -Bytes ([Text.Encoding]::UTF8.GetBytes($identity))
}

function New-DacpacPlan {
    param(
        [Parameter(Mandatory = $true)] [object] $Config,
        [Parameter(Mandatory = $true)] [object] $Archive,
        [Parameter(Mandatory = $true)] [string] $OutputDirectory,
        [object] $Target,
        [switch] $AllowSqlDataLoss
    )
    $directory = Get-FullPath -Path $OutputDirectory -Name 'SqlPlanOutputDirectory'
    if ((Test-PathWithin -CandidatePath $directory -DirectoryPath $Config.DeploymentPath) -or
        (Test-PathWithin -CandidatePath $directory -DirectoryPath $Archive.StagingPath) -or
        (Test-Path -LiteralPath $directory)) {
        throw 'SQL plan output must be a new directory outside web and temporary package staging.'
    }
    New-Item -ItemType Directory -Path $directory | Out-Null
    $scriptPath = Join-Path $directory 'deployment.sql'
    $reportPath = Join-Path $directory 'deployment.xml'
    $blockOption = if ($AllowSqlDataLoss) { '/p:BlockOnPossibleDataLoss=False' } else { '/p:BlockOnPossibleDataLoss=True' }
    $options = @(
        "/SourceFile:$($Archive.DacpacPath)",
        "/TargetConnectionString:$($Config.AsapDatabaseConnectionString)",
        $blockOption,
        '/p:CreateNewDatabase=False',
        '/p:DropObjectsNotInSource=False',
        '/p:ScriptDatabaseOptions=False'
    )
    # Script/DeployReport only read the target. Neither publishes nor runs the
    # DACPAC's pre/post-deployment SQL. A candidate plan may describe ANY loss.
    foreach ($action in @(
        @{ Name = 'Script'; Path = $scriptPath },
        @{ Name = 'DeployReport'; Path = $reportPath }
    )) {
        $null = & $Config.SqlPackagePath "/Action:$($action.Name)" @options "/OutputPath:$($action.Path)" 2>&1
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $action.Path -PathType Leaf) -or
            (Get-Item -LiteralPath $action.Path).Length -eq 0) {
            throw "Application DACPAC $($action.Name) preflight failed; IIS and database were not changed."
        }
    }
    $context = [ordered]@{
        schemaVersion = 3
        commitSha = $Archive.Manifest.commitSha
        allowSqlDataLoss = [bool] $AllowSqlDataLoss
        target = $Target
        dacpacSha256 = $Archive.DacpacHash
    }
    $hash = Get-SqlPlanSha256 -Context $context -ScriptPath $scriptPath -ReportPath $reportPath
    # Bind the exact tested DACPAC as well as its generated SQL/report. A new
    # build receives its own plan; there is no per-run approval hash input.
    $receipt = [ordered]@{ context = $context; dacpacSha256 = $Archive.DacpacHash; planSha256 = $hash }
    [IO.File]::WriteAllText((Join-Path $directory 'plan.json'), ($receipt | ConvertTo-Json -Depth 6), [Text.UTF8Encoding]::new($false))
    Write-Host "SQL preflight plan: $directory; SHA-256: $hash."
    return [pscustomobject]@{ Context = $context; ScriptPath = $scriptPath; ReportPath = $reportPath; DacpacPath = $Archive.DacpacPath; Hash = $hash }
}

function Assert-DevSqlPlan {
    param([Parameter(Mandatory = $true)] [object] $Plan)
    if ($Plan.Context.schemaVersion -ne 3 -or $Plan.Hash -cnotmatch '^[0-9a-f]{64}$' -or
        $Plan.Context.allowSqlDataLoss -isnot [bool] -or $Plan.Context.allowSqlDataLoss -ne $true -or
        $Plan.Context.dacpacSha256 -cnotmatch '^[0-9a-f]{64}$' -or
        $null -eq $Plan.Context.target -or
        (Get-FileHash -LiteralPath $Plan.DacpacPath -Algorithm SHA256).Hash.ToLowerInvariant() -cne $Plan.Context.dacpacSha256 -or
        -not (Get-SqlPlanSha256 -Context $Plan.Context -ScriptPath $Plan.ScriptPath -ReportPath $Plan.ReportPath).Equals(
            $Plan.Hash, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'DEV SQL plan is invalid or changed after preflight.'
    }

    Read-DacpacPlanReport -Path $Plan.ReportPath
    Write-Host 'The verified DEV override authorizes this complete DACPAC plan, including possible data loss.'
}

function Read-DacpacPlanReport {
    param([string] $Path)
    $settings = [Xml.XmlReaderSettings]::new()
    $settings.DtdProcessing = [Xml.DtdProcessing]::Prohibit
    $settings.XmlResolver = $null
    $reader = [Xml.XmlReader]::Create($Path, $settings)
    $report = [Xml.XmlDocument]::new()
    $report.XmlResolver = $null
    try { $report.Load($reader) }
    finally { $reader.Dispose() }
    $ns = [Xml.XmlNamespaceManager]::new($report.NameTable)
    $ns.AddNamespace('r', 'http://schemas.microsoft.com/sqlserver/dac/DeployReport/2012/02')
    $root = $report.DocumentElement
    if ($root.LocalName -cne 'DeploymentReport' -or $root.NamespaceURI -cne $ns.LookupNamespace('r') -or
        $root.SelectNodes('r:Alerts', $ns).Count -ne 1 -or $root.SelectNodes('r:Operations', $ns).Count -ne 1) {
        throw 'SQL plan has an unrecognized deployment report format.'
    }
    foreach ($child in $root.ChildNodes | Where-Object NodeType -eq Element) {
        if ($child.NamespaceURI -cne $root.NamespaceURI -or $child.LocalName -cnotin @('Alerts', 'Operations')) {
            throw 'SQL plan has an unrecognized report section.'
        }
    }
    if ($DeploymentTarget -eq 'Production' -and $root.SelectNodes("r:Alerts/r:Alert[@Name='DataIssue']", $ns).Count) {
        throw 'Protected production SQL plan reports possible data loss.'
    }
    foreach ($issue in $root.SelectNodes('r:Alerts/r:Alert/r:Issue', $ns)) {
        Write-Warning "SQL plan alert: $($issue.GetAttribute('Value'))"
    }
    foreach ($operation in $root.SelectNodes('r:Operations/r:Operation', $ns)) {
        Write-Host "SQL plan $($operation.GetAttribute('Name')): $($operation.SelectNodes('r:Item', $ns).Count) item(s)."
    }
}

function Test-IisConfiguration {
    param(
        [Parameter(Mandatory = $true)]
        [object] $Config
    )

    try {
        Import-Module WebAdministration -ErrorAction Stop
        $site = Get-Website -Name $Config.IisSiteName -ErrorAction Stop
        $configuredPath = [System.IO.Path]::GetFullPath($Config.DeploymentPath)
        $sitePath = [System.IO.Path]::GetFullPath(
            [Environment]::ExpandEnvironmentVariables([string] $site.PhysicalPath))
        if (-not $configuredPath.Equals($sitePath, [StringComparison]::OrdinalIgnoreCase)) {
            throw 'Configured DeploymentPath does not match the IIS site physical path.'
        }
        if (-not ([string] $site.ApplicationPool).Equals($Config.IisAppPoolName, [StringComparison]::OrdinalIgnoreCase)) {
            throw 'Configured IisAppPoolName does not match the IIS site application pool.'
        }
        if ($DeploymentTarget -eq 'Production') {
            $uri = [Uri] $Config.ReadinessUrl
            $bindings = @(Get-WebBinding -Name $Config.IisSiteName -Protocol 'https' -ErrorAction Stop)
            if (-not @($bindings | Where-Object {
                ([string] $_.bindingInformation).EndsWith(":$($uri.Port):$($uri.DnsSafeHost)", [StringComparison]::OrdinalIgnoreCase)
            }).Count) {
                throw 'Production readiness host must match the HTTPS site binding.'
            }
        }

        Assert-AsapIisContentSeparation $Config.PersistentDirectories
        $poolState = Get-WebAppPoolState -Name $Config.IisAppPoolName -ErrorAction Stop
        if ($null -eq $poolState) {
            throw 'Configured IIS application pool was not found.'
        }
    }
    catch {
        throw "IIS preflight failed: $($_.Exception.Message)"
    }
}

function Wait-AppPoolState {
    param(
        [Parameter(Mandatory = $true)]
        [string] $AppPoolName,

        [Parameter(Mandatory = $true)]
        [string] $ExpectedState
    )

    for ($attempt = 0; $attempt -lt 30; $attempt++) {
        $state = (Get-WebAppPoolState -Name $AppPoolName -ErrorAction Stop).Value
        if ($state -eq $ExpectedState) {
            return
        }
        Start-Sleep -Seconds 1
    }

    throw "IIS application pool did not reach state $ExpectedState."
}

function Stop-AsapAppPool {
    param(
        [Parameter(Mandatory = $true)]
        [string] $AppPoolName
    )

    if ((Get-WebAppPoolState -Name $AppPoolName -ErrorAction Stop).Value -ne 'Stopped') {
        Stop-WebAppPool -Name $AppPoolName -ErrorAction Stop
    }

    Wait-AppPoolState -AppPoolName $AppPoolName -ExpectedState 'Stopped'
}

function Start-AsapAppPool {
    param(
        [Parameter(Mandatory = $true)]
        [string] $AppPoolName
    )

    if ((Get-WebAppPoolState -Name $AppPoolName -ErrorAction Stop).Value -ne 'Started') {
        Start-WebAppPool -Name $AppPoolName -ErrorAction Stop
    }

    Wait-AppPoolState -AppPoolName $AppPoolName -ExpectedState 'Started'
}

function Backup-WebPayload {
    param(
        [Parameter(Mandatory = $true)]
        [string] $DeploymentPath,

        [Parameter(Mandatory = $true)]
        [string] $BackupRoot
    )

    $timestamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssfffZ')
    $backupPath = Join-Path $BackupRoot "deployment-$timestamp"
    New-Item -ItemType Directory -Force -Path $backupPath | Out-Null
    $legacyCapture = if ($DeploymentTarget -eq 'Dev') {
        [IO.Path]::GetFullPath((Join-Path $DeploymentPath '.artifacts/dev-email'))
    }
    foreach ($item in Get-WebPayloadItem -Directory $DeploymentPath -SkipDirectory $legacyCapture) {
        $destination = Join-Path $backupPath ([IO.Path]::GetRelativePath($DeploymentPath, $item.FullName))
        Copy-Item -LiteralPath $item.FullName -Destination $destination -Force
    }

    return $backupPath
}

function Replace-WebPayload {
    param(
        [Parameter(Mandatory = $true)]
        [string] $StagedWebRoot,

        [Parameter(Mandatory = $true)]
        [string] $DeploymentPath
    )

    foreach ($child in Get-ChildItem -LiteralPath $DeploymentPath -Force) {
        Remove-Item -LiteralPath $child.FullName -Recurse -Force
    }
    foreach ($child in Get-ChildItem -LiteralPath $StagedWebRoot -Force) {
        Copy-Item -LiteralPath $child.FullName -Destination $DeploymentPath -Recurse -Force
    }
}

function Test-Ready {
    param(
        [Parameter(Mandatory = $true)]
        [string] $Uri,

        [Parameter(Mandatory = $true)]
        [int] $TimeoutSeconds,

        [Parameter(Mandatory = $true)]
        [int] $PollSeconds
    )

    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    do {
        try {
            $remaining = [math]::Max(1, [int] (($deadline - (Get-Date)).TotalSeconds))
            $redirectPolicy = if ($DeploymentTarget -eq 'Production') { @{ MaximumRedirection = 0 } } else { @{} }
            $response = Invoke-WebRequest -Uri $Uri -Method Get -TimeoutSec ([math]::Min(10, $remaining)) -UseBasicParsing @redirectPolicy
            if ($response.StatusCode -eq 200) {
                $payload = $response.Content | ConvertFrom-Json
                if ([string] $payload.status -eq 'healthy') {
                    return $true
                }
            }
        }
        catch {
            # The next bounded poll supplies the retry; the final error is reported by the caller.
        }

        if ((Get-Date) -lt $deadline) {
            Start-Sleep -Seconds $PollSeconds
        }
    } while ((Get-Date) -lt $deadline)

    return $false
}

function Publish-DeploymentStateFile {
    param([string] $TemporaryPath, [string] $Path, [string] $BackupPath)

    if ([IO.File]::Exists($Path)) {
        # All three siblings are on the same volume. Do not ignore ACL/metadata
        # errors. A backup is essential for ReplaceFile's partial-failure states.
        [IO.File]::Replace($TemporaryPath, $Path, $BackupPath, $false)
    }
    else {
        # First publication must not overwrite a concurrently created receipt.
        [IO.File]::Move($TemporaryPath, $Path)
    }
}

function Write-DeploymentState {
    param(
        [Parameter(Mandatory = $true)]
        [string] $Path,

        [Parameter(Mandatory = $true)]
        [object] $Manifest,

        [Parameter(Mandatory = $true)]
        [string] $ZipHash,

        [string] $Source = 'manual'
    )

    $state = [ordered]@{
        schemaVersion = 1
        versionOrLabel = Get-ManifestText -Manifest $Manifest -Name 'versionOrLabel'
        commitSha = Get-ManifestText -Manifest $Manifest -Name 'commitSha'
        deploymentZipSha256 = $ZipHash
        dacpacSha256 = Get-ManifestText -Manifest $Manifest -Name 'dacpacSha256'
        deployedUtc = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
        source = $Source
        outcome = 'success'
        targetEnvironment = if ($DeploymentTarget -eq 'Production') { 'Production' } else { 'DEVWEB' }
        githubRunId = $env:GITHUB_RUN_ID
        githubRunAttempt = $env:GITHUB_RUN_ATTEMPT
        githubRunUrl = if ($env:GITHUB_REPOSITORY -ceq 'clcdpc/asap-pocketbase' -and $env:GITHUB_RUN_ID -match '^[0-9]+$') {
            "https://github.com/clcdpc/asap-pocketbase/actions/runs/$($env:GITHUB_RUN_ID)"
        } else { $null }
    }
    $json = $state | ConvertTo-Json -Depth 3
    $bytes = [Text.UTF8Encoding]::new($false).GetBytes($json)
    $Path = [IO.Path]::GetFullPath($Path)
    $suffix = [guid]::NewGuid().ToString('N')
    $temporaryPath = "$Path.$suffix.tmp"
    $backupPath = "$Path.$suffix.bak"
    $operation = 'write/flush temporary receipt'
    try {
        $stream = [IO.FileStream]::new($temporaryPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
        try {
            $stream.Write($bytes, 0, $bytes.Length)
            $stream.Flush($true)
        }
        finally { $stream.Dispose() }
        $operation = 'publish receipt'
        Publish-DeploymentStateFile -TemporaryPath $temporaryPath -Path $Path -BackupPath $backupPath
    }
    catch {
        # ReplaceFile can leave the destination absent or renamed. Retain every
        # candidate, even when the result is uncertain; never retry activation.
        throw [IO.IOException]::new("Could not $operation at '$Path'. Retained recovery candidates (if present): '$temporaryPath', '$backupPath', '$Path'. Publication outcome may be uncertain; a historical receipt does not establish installed contents or host health. $($_.Exception.Message)", $_.Exception)
    }
    if ([IO.File]::Exists($backupPath)) {
        try { [IO.File]::Delete($backupPath) }
        catch { Write-Warning "Receipt published at '$Path'; could not remove previous-receipt backup '$backupPath': $($_.Exception.Message)" }
    }
}

function Invoke-AsapDeployment {
    param(
        [Parameter(Mandatory = $true)] [object] $Config,
        [Parameter(Mandatory = $true)] [object] $Archive,
        [bool] $NeedsDacpac,
        [bool] $NeedsHangfire,
        [switch] $AllowSqlDataLoss,
        [object] $SqlPlan,
        [string] $Source = 'manual',
        [int] $TimeoutSeconds,
        [int] $PollSeconds
    )
    if ($AllowSqlDataLoss) {
        Assert-DevSqlPlan -Plan $SqlPlan
        $null = Assert-SqlDataLossTarget -Config $Config -ExpectedTarget ($SqlPlan.Context.target | ConvertTo-Json -Compress)
    }
    $priorState = (Get-WebAppPoolState -Name $Config.IisAppPoolName -ErrorAction Stop).Value
    if ($priorState -notin @('Started', 'Stopped')) {
        throw "Application pool must be stably Started or Stopped before deployment (actual $priorState)."
    }
    # Failure to retain recovery material must leave IIS and the database alone.
    $backupPath = Backup-WebPayload -DeploymentPath $Config.DeploymentPath -BackupRoot $Config.BackupRoot
    Write-Host "Retained previous web payload at $backupPath."
    if ($DeploymentTarget -eq 'Production') {
        $markerPath = "$($Config.StatePath).in-progress"
        New-ProductionDeploymentMarker -Path $markerPath -Archive $Archive
    }
    $mutationStarted = $false
    try {
        Stop-AsapAppPool -AppPoolName $Config.IisAppPoolName
        if ($DeploymentTarget -eq 'Dev') {
            $legacyCapture = Join-Path $Config.DeploymentPath '.artifacts/dev-email'
            if ((Test-Path -LiteralPath $legacyCapture) -and (Get-ChildItem -LiteralPath $legacyCapture -Force | Select-Object -First 1)) {
                throw 'Preserve existing .artifacts/dev-email messages in protected external storage before replacing the web directory.'
            }
        }
        if ($NeedsDacpac) {
            # A failed native process can have partially committed. Never infer
            # rollback or old-web compatibility from its exit code/message.
            $mutationStarted = $true
            Invoke-DacpacPublish -SqlCmdPath $Config.SqlCmdPath -SqlPackagePath $Config.SqlPackagePath `
                -ConnectionString $Config.AsapDatabaseConnectionString -DacpacPath $Archive.DacpacPath `
                -AllowSqlDataLoss:$AllowSqlDataLoss -Plan $SqlPlan
        }
        if ($NeedsHangfire) {
            $mutationStarted = $true
            Invoke-HangfireSchemaInstall -SqlCmdPath $Config.SqlCmdPath `
                -ConnectionString $Config.HangfireDatabaseConnectionString -InstallScriptPath $Archive.HangfireScriptPath
            $installedVersion = Get-HangfireSchemaVersion -SqlCmdPath $Config.SqlCmdPath `
                -ConnectionString $Config.HangfireDatabaseConnectionString
            if ($installedVersion -ne 9) {
                throw "Hangfire schema preparation completed without expected version 9 (actual $installedVersion)."
            }
        }
        if ($DeploymentTarget -eq 'Production') {
            foreach ($role in @('AsapDatabase', 'HangfireDatabase')) {
                Invoke-ProductionDatabaseCheck -Config $Config -Role $role -Operation Verify
            }
        }
        $mutationStarted = $true
        Replace-WebPayload -StagedWebRoot $Archive.WebRoot -DeploymentPath $Config.DeploymentPath
        Start-AsapAppPool -AppPoolName $Config.IisAppPoolName
        if (-not (Test-Ready -Uri $Config.ReadinessUrl -TimeoutSeconds $TimeoutSeconds -PollSeconds $PollSeconds)) {
            throw 'IIS /health/ready did not return HTTP 200 with status healthy within the bounded timeout.'
        }
        Write-DeploymentState -Path $Config.StatePath -Manifest $Archive.Manifest -ZipHash $Archive.ZipHash -Source $Source
        if ($DeploymentTarget -eq 'Production') {
            Remove-Item -LiteralPath $markerPath -ErrorAction Stop
        }
    }
    catch {
        $failure = $_
        try {
            if (-not $mutationStarted -and $priorState -eq 'Started') {
                Start-AsapAppPool -AppPoolName $Config.IisAppPoolName
                Write-Warning 'Restored the previously running pool: no database or web mutation was attempted.'
            }
            else {
                Stop-AsapAppPool -AppPoolName $Config.IisAppPoolName
                Write-Warning "Pool retained Stopped. Database/web compatibility requires operator review; backup: $backupPath. No automatic database rollback or web restore."
            }
        }
        catch {
            Write-Warning "Pool recovery failed; current state is uncertain: $($_.Exception.Message). Backup: $backupPath."
        }
        throw $failure
    }
}

if ($ValidateOnly) {
    $validationStagingPath = Join-Path ([IO.Path]::GetTempPath()) ("asap-test-package-" + [guid]::NewGuid().ToString('N'))
    try {
        $archive = Test-DeploymentArchive `
            -ZipPath $DeploymentZip `
            -ExpectedHash $ExpectedZipSha256 `
            -ExpectedCommit $ExpectedCommitSha `
            -ExpectedLabel $ExpectedDeploymentLabel `
            -StagingPath $validationStagingPath
        Write-Host "Validated $DeploymentTarget IIS artifact $($archive.Manifest.versionOrLabel) for commit $($archive.Manifest.commitSha)."
        exit 0
    }
    finally {
        Remove-Item -LiteralPath $validationStagingPath -Recurse -Force -ErrorAction SilentlyContinue
    }
}

if ($CheckDeploymentEligibility) {
    $eligibilityStagingPath = Join-Path ([IO.Path]::GetTempPath()) ("asap-test-eligibility-" + [guid]::NewGuid().ToString('N'))
    try {
        $deploymentSource = Get-DeploymentSource -Label $ExpectedDeploymentLabel -Commit $ExpectedCommitSha
        $hostConfig = Read-HostConfiguration -Path $ConfigPath
        $archive = Test-DeploymentArchive `
            -ZipPath $DeploymentZip `
            -ExpectedHash $ExpectedZipSha256 `
            -ExpectedCommit $ExpectedCommitSha `
            -ExpectedLabel $ExpectedDeploymentLabel `
            -StagingPath $eligibilityStagingPath
        Test-PublishedApplicationConfigPath `
            -WebRoot $archive.WebRoot `
            -ExternalApplicationConfigPath $hostConfig.ExternalApplicationConfigPath
        $null = Test-IisConfiguration -Config $hostConfig

        if ($deploymentSource -ceq 'automatic') {
            $state = Read-DeploymentState -StatePath $hostConfig.StatePath
            $eligibility = Get-AutomaticDeploymentEligibility -Commit $ExpectedCommitSha -State $state
        }
        else {
            $reason = if ($deploymentSource -ceq 'manual') {
                'Explicitly authorized manual deployment; automatic freshness checks do not apply.'
            }
            else {
                'Authorized tagged test release; automatic freshness checks do not apply.'
            }
            $eligibility = [pscustomobject]@{ Decision = 'eligible'; ReasonCode = 'not-applicable'; Reason = $reason }
        }

        Write-DeploymentEligibilityResult `
            -Decision $eligibility.Decision `
            -ReasonCode $eligibility.ReasonCode `
            -Reason $eligibility.Reason `
            -Source $deploymentSource
        exit 0
    }
    finally {
        Remove-Item -LiteralPath $eligibilityStagingPath -Recurse -Force -ErrorAction SilentlyContinue
    }
}

$deploymentSource = Get-DeploymentSource -Label $ExpectedDeploymentLabel -Commit $ExpectedCommitSha
if (-not [string]::IsNullOrWhiteSpace($env:GITHUB_OUTPUT)) {
    Add-Content -LiteralPath $env:GITHUB_OUTPUT -Value "deployment_source=$deploymentSource"
}
if ($SqlPlanOnly -and $ExpectedDeploymentLabel -cnotmatch '^v[^/]*\.[^/]*\.[^/]*-test\.[^/]*$') {
    throw 'SQL plan-only diagnostics require a test release tag.'
}
$hostConfig = Read-HostConfiguration -Path $ConfigPath
$allowSqlDataLoss = $hostConfig.AllowSqlDataLoss
if ($allowSqlDataLoss -and $ExpectedDeploymentLabel -cnotmatch '^v[^/]*\.[^/]*\.[^/]*-test\.[^/]*$' -and
    $ExpectedDeploymentLabel -cnotmatch '^test-[0-9a-f]{12}$') {
    throw 'The persistent DEV SQL override requires a test release tag or authorized main commit identity; production labels are protected independently.'
}
if (($SqlPlanOnly -or $allowSqlDataLoss) -and
    ($null -eq $hostConfig.SqlDataLossTarget -or [string]::IsNullOrWhiteSpace($SqlPlanOutputDirectory))) {
    throw 'DEV SQL plan/override requires verified host SqlDataLossTarget and a plan output directory.'
}
$stagingPath = Join-Path $hostConfig.StagingRoot ("deployment-" + [guid]::NewGuid().ToString('N'))
try {
    $archive = Test-DeploymentArchive `
        -ZipPath $DeploymentZip `
        -ExpectedHash $ExpectedZipSha256 `
        -ExpectedCommit $ExpectedCommitSha `
        -ExpectedLabel $ExpectedDeploymentLabel `
        -StagingPath $stagingPath
    Test-PublishedApplicationConfigPath `
        -WebRoot $archive.WebRoot `
        -ExternalApplicationConfigPath $hostConfig.ExternalApplicationConfigPath
    $null = Test-IisConfiguration -Config $hostConfig
    if ($DeploymentTarget -eq 'Production' -and (Test-ProductionStatePath -Path "$($hostConfig.StatePath).in-progress")) {
        throw "Unresolved production deployment at '$($hostConfig.StatePath).in-progress'. Reconcile the host before another attempt."
    }
    $state = if (-not $SqlPlanOnly) { Read-DeploymentState -StatePath $hostConfig.StatePath } else { $null }
    if ($DeploymentTarget -eq 'Production') {
        Assert-ProductionReleaseOrder -State $state -Label $ExpectedDeploymentLabel -Commit $ExpectedCommitSha
    }
    if ($deploymentSource -ceq 'automatic') {
        Assert-AutomaticDeploymentEligible -Commit $ExpectedCommitSha -State $state
    }
    $sqlPlan = $null
    if ($hostConfig.PSObject.Properties['PlanDirectory'] -and $hostConfig.PlanDirectory -and
        $env:GITHUB_RUN_ID -match '^[0-9]+ -or $allowSqlDataLoss) {
        $target = Assert-SqlDataLossTarget -Config $hostConfig -ExpectedTarget ($hostConfig.SqlDataLossTarget | ConvertTo-Json -Compress)
        if ($allowSqlDataLoss) {
            Write-Warning 'Persistent DEV SQL data-loss override is ENABLED and permits the complete DACPAC plan, including data loss. It remains enabled across authorized test deployments until the environment setting is disabled.'
        }
        $sqlPlan = New-DacpacPlan -Config $hostConfig -Archive $archive -Target $target `
            -OutputDirectory $SqlPlanOutputDirectory -AllowSqlDataLoss
        if ($SqlPlanOnly) {
            Write-Host 'SQL PLAN ONLY: inspect deployment.sql, deployment.xml and plan.json. No SQL, recovery option, IIS state, web payload or deployment state was changed.'
            Write-DeploymentResult -Status 'plan-only' -Reason 'SQL diagnostics only; no activation was attempted.'
            exit 0
        }
        try {
            Assert-DevSqlPlan -Plan $sqlPlan
            [IO.File]::WriteAllText((Join-Path $SqlPlanOutputDirectory 'policy-result.txt'), 'ALLOWED: the verified DEV host setting authorizes this complete, integrity-checked DACPAC plan, including possible data loss.')
        }
        catch {
            [IO.File]::WriteAllText((Join-Path $SqlPlanOutputDirectory 'policy-result.txt'), "BLOCKED: $($_.Exception.Message)")
            throw
        }
    }
    $hangfireVersion = Get-HangfireSchemaVersion `
        -SqlCmdPath $hostConfig.SqlCmdPath `
        -ConnectionString $hostConfig.HangfireDatabaseConnectionString
    if ($hangfireVersion -gt 9) {
        throw "Hangfire schema version $hangfireVersion is newer than the tested version 9."
    }

    $needsDacpac = $null -eq $state -or
        -not (Get-ManifestText -Manifest $state -Name 'dacpacSha256').Equals($archive.DacpacHash, [StringComparison]::OrdinalIgnoreCase)
    $needsHangfire = $hangfireVersion -lt 9
    if ($needsDacpac -and -not $allowSqlDataLoss) {
        # Detect planning failures before stopping the existing application.
        if ($DeploymentTarget -eq 'Production' -and [string]::IsNullOrWhiteSpace($SqlPlanOutputDirectory)) {
            $SqlPlanOutputDirectory = Join-Path $hostConfig.StagingRoot "sql-plan-$env:GITHUB_RUN_ID-$env:GITHUB_RUN_ATTEMPT"
        }
        $protectedPlanDirectory = if ([string]::IsNullOrWhiteSpace($SqlPlanOutputDirectory)) {
            Join-Path ([IO.Path]::GetTempPath()) ("asap-protected-sql-plan-" + [guid]::NewGuid().ToString('N'))
        }
        else { $SqlPlanOutputDirectory }
        try {
            $protectedPlan = New-DacpacPlan -Config $hostConfig -Archive $archive -OutputDirectory $protectedPlanDirectory
            if ($DeploymentTarget -eq 'Production') {
                Read-DacpacPlanReport -Path $protectedPlan.ReportPath
            }
        }
        finally {
            if ([string]::IsNullOrWhiteSpace($SqlPlanOutputDirectory)) {
                Remove-Item -LiteralPath $protectedPlanDirectory -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
    }

    # Planning can take long enough for another merge. Check again immediately
    # before the first SQL/IIS/web mutation, while holding workflow concurrency.
    # Re-read state so a newer or divergent recorded deployment during planning
    # cannot be hidden by the pre-plan snapshot.
    if ($deploymentSource -ceq 'automatic') {
        $state = Read-DeploymentState -StatePath $hostConfig.StatePath
        Assert-AutomaticDeploymentEligible -Commit $ExpectedCommitSha -State $state
    }
    if ($DeploymentTarget -eq 'Production') {
        foreach ($role in @('AsapDatabase', 'HangfireDatabase')) {
            Invoke-ProductionDatabaseCheck -Config $hostConfig -Role $role -Operation Preflight -AllowFresh ($null -eq $state)
        }
    }
    else {
        Set-NonProductionDatabaseRecovery `
            -ExternalConfiguration $hostConfig.ExternalConfiguration `
            -SqlCmdPath $hostConfig.SqlCmdPath `
            -ConnectionString $hostConfig.AsapDatabaseConnectionString
    }

    $matchesReceipt = $null -ne $state -and
        (Get-ManifestText -Manifest $state -Name 'deploymentZipSha256').Equals($archive.ZipHash, [StringComparison]::OrdinalIgnoreCase) -and
        (Get-ManifestText -Manifest $state -Name 'commitSha').Equals($ExpectedCommitSha, [StringComparison]::OrdinalIgnoreCase) -and
        (Get-ManifestText -Manifest $state -Name 'versionOrLabel').Equals($ExpectedDeploymentLabel, [StringComparison]::Ordinal)
    $matchesPayload = $false
    if ($matchesReceipt) {
        $installed = Get-WebPayloadIdentity -WebRoot $hostConfig.DeploymentPath
        $matchesPayload = $installed.Hash -eq $archive.Manifest.webPayloadSha256
        if ($DeploymentTarget -eq 'Production' -and (-not $matchesPayload -or $needsDacpac)) {
            throw 'The recorded production release does not match the installed payload or qualified package. Reconcile before retrying.'
        }
    }
    if ($matchesPayload -and ($DeploymentTarget -eq 'Dev' -or -not $needsHangfire) -and
        (Test-Ready -Uri $hostConfig.ReadinessUrl -TimeoutSeconds $ReadinessTimeoutSeconds -PollSeconds $ReadinessPollSeconds)) {
        Write-Host 'The exact IIS artifact is already recorded and ready; deployment is idempotently complete.'
        Write-DeploymentResult -Status 'already-deployed' -Reason 'Receipt and installed web payload match the qualified artifact. Readiness passed without a new activation.'
        exit 0
    }

    if ($DeploymentTarget -eq 'Production') {
        if ($needsDacpac) {
            Invoke-ProductionDatabaseCheck -Config $hostConfig -Role AsapDatabase -Operation Backup -AllowFresh ($null -eq $state)
        }
        $pins = $hostConfig.ProductionSqlTargets
        $sameDatabase = $pins.AsapDatabase.ServerName -ceq $pins.HangfireDatabase.ServerName -and
            $pins.AsapDatabase.DatabaseName -ceq $pins.HangfireDatabase.DatabaseName
        if ($needsHangfire -and (-not $needsDacpac -or -not $sameDatabase)) {
            Invoke-ProductionDatabaseCheck -Config $hostConfig -Role HangfireDatabase -Operation Backup -AllowFresh ($null -eq $state)
        }
    }
    Invoke-AsapDeployment -Config $hostConfig -Archive $archive -NeedsDacpac $needsDacpac -NeedsHangfire $needsHangfire `
        -AllowSqlDataLoss:$allowSqlDataLoss -SqlPlan $sqlPlan `
        -Source $deploymentSource `
        -TimeoutSeconds $ReadinessTimeoutSeconds -PollSeconds $ReadinessPollSeconds
    Write-Host "$DeploymentTarget IIS deployment succeeded for $($archive.Manifest.versionOrLabel) at $($archive.Manifest.commitSha)."
    Write-DeploymentResult -Status 'deployed' -Reason 'Activation and HTTPS readiness succeeded; deployment state recorded.'
}
finally {
    Remove-Item -LiteralPath $stagingPath -Recurse -Force -ErrorAction SilentlyContinue
} -and $env:GITHUB_RUN_ATTEMPT -match '^[0-9]+ -or $allowSqlDataLoss) {
        $target = Assert-SqlDataLossTarget -Config $hostConfig -ExpectedTarget ($hostConfig.SqlDataLossTarget | ConvertTo-Json -Compress)
        if ($allowSqlDataLoss) {
            Write-Warning 'Persistent DEV SQL data-loss override is ENABLED and permits the complete DACPAC plan, including data loss. It remains enabled across authorized test deployments until the environment setting is disabled.'
        }
        $sqlPlan = New-DacpacPlan -Config $hostConfig -Archive $archive -Target $target `
            -OutputDirectory $SqlPlanOutputDirectory -AllowSqlDataLoss
        if ($SqlPlanOnly) {
            Write-Host 'SQL PLAN ONLY: inspect deployment.sql, deployment.xml and plan.json. No SQL, recovery option, IIS state, web payload or deployment state was changed.'
            Write-DeploymentResult -Status 'plan-only' -Reason 'SQL diagnostics only; no activation was attempted.'
            exit 0
        }
        try {
            Assert-DevSqlPlan -Plan $sqlPlan
            [IO.File]::WriteAllText((Join-Path $SqlPlanOutputDirectory 'policy-result.txt'), 'ALLOWED: the verified DEV host setting authorizes this complete, integrity-checked DACPAC plan, including possible data loss.')
        }
        catch {
            [IO.File]::WriteAllText((Join-Path $SqlPlanOutputDirectory 'policy-result.txt'), "BLOCKED: $($_.Exception.Message)")
            throw
        }
    }
    $hangfireVersion = Get-HangfireSchemaVersion `
        -SqlCmdPath $hostConfig.SqlCmdPath `
        -ConnectionString $hostConfig.HangfireDatabaseConnectionString
    if ($hangfireVersion -gt 9) {
        throw "Hangfire schema version $hangfireVersion is newer than the tested version 9."
    }

    $needsDacpac = $null -eq $state -or
        -not (Get-ManifestText -Manifest $state -Name 'dacpacSha256').Equals($archive.DacpacHash, [StringComparison]::OrdinalIgnoreCase)
    $needsHangfire = $hangfireVersion -lt 9
    if ($needsDacpac -and -not $allowSqlDataLoss) {
        # Detect planning failures before stopping the existing application.
        if ($DeploymentTarget -eq 'Production' -and [string]::IsNullOrWhiteSpace($SqlPlanOutputDirectory)) {
            $SqlPlanOutputDirectory = Join-Path $hostConfig.StagingRoot "sql-plan-$env:GITHUB_RUN_ID-$env:GITHUB_RUN_ATTEMPT"
        }
        $protectedPlanDirectory = if ([string]::IsNullOrWhiteSpace($SqlPlanOutputDirectory)) {
            Join-Path ([IO.Path]::GetTempPath()) ("asap-protected-sql-plan-" + [guid]::NewGuid().ToString('N'))
        }
        else { $SqlPlanOutputDirectory }
        try {
            $protectedPlan = New-DacpacPlan -Config $hostConfig -Archive $archive -OutputDirectory $protectedPlanDirectory
            if ($DeploymentTarget -eq 'Production') {
                Read-DacpacPlanReport -Path $protectedPlan.ReportPath
            }
        }
        finally {
            if ([string]::IsNullOrWhiteSpace($SqlPlanOutputDirectory)) {
                Remove-Item -LiteralPath $protectedPlanDirectory -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
    }

    # Planning can take long enough for another merge. Check again immediately
    # before the first SQL/IIS/web mutation, while holding workflow concurrency.
    # Re-read state so a newer or divergent recorded deployment during planning
    # cannot be hidden by the pre-plan snapshot.
    if ($deploymentSource -ceq 'automatic') {
        $state = Read-DeploymentState -StatePath $hostConfig.StatePath
        Assert-AutomaticDeploymentEligible -Commit $ExpectedCommitSha -State $state
    }
    if ($DeploymentTarget -eq 'Production') {
        foreach ($role in @('AsapDatabase', 'HangfireDatabase')) {
            Invoke-ProductionDatabaseCheck -Config $hostConfig -Role $role -Operation Preflight -AllowFresh ($null -eq $state)
        }
    }
    else {
        Set-NonProductionDatabaseRecovery `
            -ExternalConfiguration $hostConfig.ExternalConfiguration `
            -SqlCmdPath $hostConfig.SqlCmdPath `
            -ConnectionString $hostConfig.AsapDatabaseConnectionString
    }

    $matchesReceipt = $null -ne $state -and
        (Get-ManifestText -Manifest $state -Name 'deploymentZipSha256').Equals($archive.ZipHash, [StringComparison]::OrdinalIgnoreCase) -and
        (Get-ManifestText -Manifest $state -Name 'commitSha').Equals($ExpectedCommitSha, [StringComparison]::OrdinalIgnoreCase) -and
        (Get-ManifestText -Manifest $state -Name 'versionOrLabel').Equals($ExpectedDeploymentLabel, [StringComparison]::Ordinal)
    $matchesPayload = $false
    if ($matchesReceipt) {
        $installed = Get-WebPayloadIdentity -WebRoot $hostConfig.DeploymentPath
        $matchesPayload = $installed.Hash -eq $archive.Manifest.webPayloadSha256
        if ($DeploymentTarget -eq 'Production' -and (-not $matchesPayload -or $needsDacpac)) {
            throw 'The recorded production release does not match the installed payload or qualified package. Reconcile before retrying.'
        }
    }
    if ($matchesPayload -and ($DeploymentTarget -eq 'Dev' -or -not $needsHangfire) -and
        (Test-Ready -Uri $hostConfig.ReadinessUrl -TimeoutSeconds $ReadinessTimeoutSeconds -PollSeconds $ReadinessPollSeconds)) {
        Write-Host 'The exact IIS artifact is already recorded and ready; deployment is idempotently complete.'
        Write-DeploymentResult -Status 'already-deployed' -Reason 'Receipt and installed web payload match the qualified artifact. Readiness passed without a new activation.'
        exit 0
    }

    if ($DeploymentTarget -eq 'Production') {
        if ($needsDacpac) {
            Invoke-ProductionDatabaseCheck -Config $hostConfig -Role AsapDatabase -Operation Backup -AllowFresh ($null -eq $state)
        }
        $pins = $hostConfig.ProductionSqlTargets
        $sameDatabase = $pins.AsapDatabase.ServerName -ceq $pins.HangfireDatabase.ServerName -and
            $pins.AsapDatabase.DatabaseName -ceq $pins.HangfireDatabase.DatabaseName
        if ($needsHangfire -and (-not $needsDacpac -or -not $sameDatabase)) {
            Invoke-ProductionDatabaseCheck -Config $hostConfig -Role HangfireDatabase -Operation Backup -AllowFresh ($null -eq $state)
        }
    }
    Invoke-AsapDeployment -Config $hostConfig -Archive $archive -NeedsDacpac $needsDacpac -NeedsHangfire $needsHangfire `
        -AllowSqlDataLoss:$allowSqlDataLoss -SqlPlan $sqlPlan `
        -Source $deploymentSource `
        -TimeoutSeconds $ReadinessTimeoutSeconds -PollSeconds $ReadinessPollSeconds
    Write-Host "$DeploymentTarget IIS deployment succeeded for $($archive.Manifest.versionOrLabel) at $($archive.Manifest.commitSha)."
    Write-DeploymentResult -Status 'deployed' -Reason 'Activation and HTTPS readiness succeeded; deployment state recorded.'
}
finally {
    Remove-Item -LiteralPath $stagingPath -Recurse -Force -ErrorAction SilentlyContinue
}) {
        $SqlPlanOutputDirectory = Join-Path $hostConfig.PlanDirectory "sql-plan-$env:GITHUB_RUN_ID-$env:GITHUB_RUN_ATTEMPT"
        if ($env:GITHUB_OUTPUT) {
            Add-Content -LiteralPath $env:GITHUB_OUTPUT -Value "sql_plan_directory=$SqlPlanOutputDirectory"
        }
    }
    if ($SqlPlanOnly -or $allowSqlDataLoss) {
        $target = Assert-SqlDataLossTarget -Config $hostConfig -ExpectedTarget ($hostConfig.SqlDataLossTarget | ConvertTo-Json -Compress)
        if ($allowSqlDataLoss) {
            Write-Warning 'Persistent DEV SQL data-loss override is ENABLED and permits the complete DACPAC plan, including data loss. It remains enabled across authorized test deployments until the environment setting is disabled.'
        }
        $sqlPlan = New-DacpacPlan -Config $hostConfig -Archive $archive -Target $target `
            -OutputDirectory $SqlPlanOutputDirectory -AllowSqlDataLoss
        if ($SqlPlanOnly) {
            Write-Host 'SQL PLAN ONLY: inspect deployment.sql, deployment.xml and plan.json. No SQL, recovery option, IIS state, web payload or deployment state was changed.'
            Write-DeploymentResult -Status 'plan-only' -Reason 'SQL diagnostics only; no activation was attempted.'
            exit 0
        }
        try {
            Assert-DevSqlPlan -Plan $sqlPlan
            [IO.File]::WriteAllText((Join-Path $SqlPlanOutputDirectory 'policy-result.txt'), 'ALLOWED: the verified DEV host setting authorizes this complete, integrity-checked DACPAC plan, including possible data loss.')
        }
        catch {
            [IO.File]::WriteAllText((Join-Path $SqlPlanOutputDirectory 'policy-result.txt'), "BLOCKED: $($_.Exception.Message)")
            throw
        }
    }
    $hangfireVersion = Get-HangfireSchemaVersion `
        -SqlCmdPath $hostConfig.SqlCmdPath `
        -ConnectionString $hostConfig.HangfireDatabaseConnectionString
    if ($hangfireVersion -gt 9) {
        throw "Hangfire schema version $hangfireVersion is newer than the tested version 9."
    }

    $needsDacpac = $null -eq $state -or
        -not (Get-ManifestText -Manifest $state -Name 'dacpacSha256').Equals($archive.DacpacHash, [StringComparison]::OrdinalIgnoreCase)
    $needsHangfire = $hangfireVersion -lt 9
    if ($needsDacpac -and -not $allowSqlDataLoss) {
        # Detect planning failures before stopping the existing application.
        if ($DeploymentTarget -eq 'Production' -and [string]::IsNullOrWhiteSpace($SqlPlanOutputDirectory)) {
            $SqlPlanOutputDirectory = Join-Path $hostConfig.StagingRoot "sql-plan-$env:GITHUB_RUN_ID-$env:GITHUB_RUN_ATTEMPT"
        }
        $protectedPlanDirectory = if ([string]::IsNullOrWhiteSpace($SqlPlanOutputDirectory)) {
            Join-Path ([IO.Path]::GetTempPath()) ("asap-protected-sql-plan-" + [guid]::NewGuid().ToString('N'))
        }
        else { $SqlPlanOutputDirectory }
        try {
            $protectedPlan = New-DacpacPlan -Config $hostConfig -Archive $archive -OutputDirectory $protectedPlanDirectory
            if ($DeploymentTarget -eq 'Production') {
                Read-DacpacPlanReport -Path $protectedPlan.ReportPath
            }
        }
        finally {
            if ([string]::IsNullOrWhiteSpace($SqlPlanOutputDirectory)) {
                Remove-Item -LiteralPath $protectedPlanDirectory -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
    }

    # Planning can take long enough for another merge. Check again immediately
    # before the first SQL/IIS/web mutation, while holding workflow concurrency.
    # Re-read state so a newer or divergent recorded deployment during planning
    # cannot be hidden by the pre-plan snapshot.
    if ($deploymentSource -ceq 'automatic') {
        $state = Read-DeploymentState -StatePath $hostConfig.StatePath
        Assert-AutomaticDeploymentEligible -Commit $ExpectedCommitSha -State $state
    }
    if ($DeploymentTarget -eq 'Production') {
        foreach ($role in @('AsapDatabase', 'HangfireDatabase')) {
            Invoke-ProductionDatabaseCheck -Config $hostConfig -Role $role -Operation Preflight -AllowFresh ($null -eq $state)
        }
    }
    else {
        Set-NonProductionDatabaseRecovery `
            -ExternalConfiguration $hostConfig.ExternalConfiguration `
            -SqlCmdPath $hostConfig.SqlCmdPath `
            -ConnectionString $hostConfig.AsapDatabaseConnectionString
    }

    $matchesReceipt = $null -ne $state -and
        (Get-ManifestText -Manifest $state -Name 'deploymentZipSha256').Equals($archive.ZipHash, [StringComparison]::OrdinalIgnoreCase) -and
        (Get-ManifestText -Manifest $state -Name 'commitSha').Equals($ExpectedCommitSha, [StringComparison]::OrdinalIgnoreCase) -and
        (Get-ManifestText -Manifest $state -Name 'versionOrLabel').Equals($ExpectedDeploymentLabel, [StringComparison]::Ordinal)
    $matchesPayload = $false
    if ($matchesReceipt) {
        $installed = Get-WebPayloadIdentity -WebRoot $hostConfig.DeploymentPath
        $matchesPayload = $installed.Hash -eq $archive.Manifest.webPayloadSha256
        if ($DeploymentTarget -eq 'Production' -and (-not $matchesPayload -or $needsDacpac)) {
            throw 'The recorded production release does not match the installed payload or qualified package. Reconcile before retrying.'
        }
    }
    if ($matchesPayload -and ($DeploymentTarget -eq 'Dev' -or -not $needsHangfire) -and
        (Test-Ready -Uri $hostConfig.ReadinessUrl -TimeoutSeconds $ReadinessTimeoutSeconds -PollSeconds $ReadinessPollSeconds)) {
        Write-Host 'The exact IIS artifact is already recorded and ready; deployment is idempotently complete.'
        Write-DeploymentResult -Status 'already-deployed' -Reason 'Receipt and installed web payload match the qualified artifact. Readiness passed without a new activation.'
        exit 0
    }

    if ($DeploymentTarget -eq 'Production') {
        if ($needsDacpac) {
            Invoke-ProductionDatabaseCheck -Config $hostConfig -Role AsapDatabase -Operation Backup -AllowFresh ($null -eq $state)
        }
        $pins = $hostConfig.ProductionSqlTargets
        $sameDatabase = $pins.AsapDatabase.ServerName -ceq $pins.HangfireDatabase.ServerName -and
            $pins.AsapDatabase.DatabaseName -ceq $pins.HangfireDatabase.DatabaseName
        if ($needsHangfire -and (-not $needsDacpac -or -not $sameDatabase)) {
            Invoke-ProductionDatabaseCheck -Config $hostConfig -Role HangfireDatabase -Operation Backup -AllowFresh ($null -eq $state)
        }
    }
    Invoke-AsapDeployment -Config $hostConfig -Archive $archive -NeedsDacpac $needsDacpac -NeedsHangfire $needsHangfire `
        -AllowSqlDataLoss:$allowSqlDataLoss -SqlPlan $sqlPlan `
        -Source $deploymentSource `
        -TimeoutSeconds $ReadinessTimeoutSeconds -PollSeconds $ReadinessPollSeconds
    Write-Host "$DeploymentTarget IIS deployment succeeded for $($archive.Manifest.versionOrLabel) at $($archive.Manifest.commitSha)."
    Write-DeploymentResult -Status 'deployed' -Reason 'Activation and HTTPS readiness succeeded; deployment state recorded.'
}
finally {
    Remove-Item -LiteralPath $stagingPath -Recurse -Force -ErrorAction SilentlyContinue
}
