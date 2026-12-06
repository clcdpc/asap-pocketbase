#Requires -Version 7.0

[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidateSet('Dev', 'Production')]
    [string] $DeploymentTarget,

    [switch] $Initialize,
    [switch] $ContractSelfTest,
    [string] $DeploymentIdentity,
    [string] $RuntimeIdentity,

    [Parameter(DontShow = $true)]
    [string] $RootPath = (Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'clc-asap')
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'Get-AsapDeploymentDirectory.ps1')
$script:ValidationErrors = [System.Collections.Generic.List[string]]::new()
$script:InitializationRequired = $false

$applicationTemplateJson = @'
{
  "Environment": {
    "Name": "Test",
    "IsNonProduction": true,
    "UiBannerText": "NON-PRODUCTION"
  },
  "ConnectionStrings": {
    "AsapDatabase": "Server=REPLACE-SQL-SERVER;Database=REPLACE-ASAP-DATABASE;Integrated Security=True;Encrypt=True;TrustServerCertificate=False",
    "HangfireDatabase": "Server=REPLACE-SQL-SERVER;Database=REPLACE-HANGFIRE-DATABASE;Integrated Security=True;Encrypt=True;TrustServerCertificate=False"
  },
  "Authentication": {
    "Entra": {
      "ClientId": "REPLACE-CLIENT-ID",
      "AllowedTenantIds": [
        "REPLACE-TENANT-ID"
      ],
      "InitialSuperAdmin": {
        "UserPrincipalName": "REPLACE-ADMIN-EMAIL",
        "DisplayName": "ASAP Initial Administrator",
        "NotificationEmail": "REPLACE-ADMIN-EMAIL"
      }
    }
  },
  "Application": {
    "BusinessTimeZone": "America/New_York",
    "DataProtectionKeysPath": "REPLACE-DATA-PROTECTION-KEYS-PATH",
    "DataProtectionKeyEncryptionCertificateThumbprint": "REPLACE-DATA-PROTECTION-CERTIFICATE-THUMBPRINT"
  },
  "Logging": {
    "File": { "MaxFileSizeBytes": 10485760, "RetentionDays": 30, "MaxArchiveFiles": 300 }
  },
  "EmailSafety": {
    "DeliveryMode": "capture",
    "CapturePath": "C:\\ProgramData\\clc-asap\\EmailCapture",
    "AllowedRecipientDomains": [
      "REPLACE-ALLOWED-DOMAIN"
    ]
  },
  "PatronLoginRateLimit": {
    "PermitLimit": 20,
    "WindowSeconds": 300
  },
  "Hangfire": {
    "Schedules": {
      "WorkflowProcessing": "0 * * * *",
      "IdentifierProcessing": "*/5 * * * *",
      "OrganizationRefresh": "0 2 * * *",
      "WeeklyStaffSummary": "0 20 * * 0",
      "EmailOutboxSweep": "*/5 * * * *",
      "PatronSessionCleanup": "0 3 * * *",
      "EmailPayloadCleanup": "30 3 * * *"
    },
    "ProcessingLimits": {
      "Default": {
        "PageSize": 50,
        "MaxPerRun": 500
      },
      "Timeouts": {
        "PageSize": null,
        "MaxPerRun": null
      },
      "Queues": {
        "IdentifierProcessing": {
          "PageSize": null,
          "MaxPerRun": null
        },
        "PurchasePromotion": {
          "PageSize": null,
          "MaxPerRun": null
        },
        "HoldPlacement": {
          "PageSize": null,
          "MaxPerRun": null
        },
        "FulfillmentTracking": {
          "PageSize": null,
          "MaxPerRun": null
        },
        "OutstandingTimeout": {
          "PageSize": null,
          "MaxPerRun": null
        },
        "PendingHoldTimeout": {
          "PageSize": null,
          "MaxPerRun": null
        },
        "HoldPickupTimeout": {
          "PageSize": null,
          "MaxPerRun": null
        },
        "AdditionalCopyTimeout": {
          "PageSize": null,
          "MaxPerRun": null
        }
      }
    }
  }
}
'@

function Get-Value {
    param([object] $Object, [string] $Name)

    if ($null -eq $Object) {
        return $null
    }

    $property = $Object.PSObject.Properties[$Name]
    if ($null -eq $property) {
        return $null
    }

    return $property.Value
}

function Get-NestedValue {
    param([object] $Object, [string[]] $Names)

    $value = $Object

    foreach ($name in $Names) {
        $value = Get-Value $value $name

        if ($null -eq $value) {
            return $null
        }
    }

    return $value
}

function Add-ValidationError {
    param([string] $Message)

    $script:ValidationErrors.Add($Message)
}

function Require-Text {
    param([object] $Value, [string] $Name)

    $text = [string] $Value

    if ([string]::IsNullOrWhiteSpace($text) -or $text -match 'REPLACE-') {
        Add-ValidationError "$Name requires a non-placeholder value."
        return $null
    }

    return $text
}

function Test-EquivalentPath {
    param([object] $Actual, [string] $Expected)

    try {
        if ([string]::IsNullOrWhiteSpace([string] $Actual)) {
            return $false
        }

        $actualPath = [IO.Path]::GetFullPath([string] $Actual).TrimEnd('\', '/')
        $expectedPath = [IO.Path]::GetFullPath($Expected).TrimEnd('\', '/')

        return $actualPath.Equals($expectedPath, [StringComparison]::OrdinalIgnoreCase)
    }
    catch {
        return $false
    }
}

function Write-TemplateIfMissing {
    param([string] $Path, [object] $Value)

    if (Test-Path -LiteralPath $Path -PathType Leaf) {
        Write-Host "Preserved existing operator configuration: $Path"
        return
    }

    $temporaryPath = Join-Path (Split-Path -Parent $Path) ('.' + [IO.Path]::GetFileName($Path) + '.' + [guid]::NewGuid().ToString('N') + '.tmp')

    try {
        [IO.File]::WriteAllText($temporaryPath, ($Value | ConvertTo-Json -Depth 12), [Text.UTF8Encoding]::new($false))
        [IO.File]::Move($temporaryPath, $Path, $false)
        Write-Host "Created template configuration: $Path"
    }
    catch [IO.IOException] {
        if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
            throw
        }

        Write-Host "Preserved configuration created concurrently: $Path"
    }
    finally {
        if ([IO.File]::Exists($temporaryPath)) {
            [IO.File]::Delete($temporaryPath)
        }
    }
}

function New-ApplicationTemplate {
    param([string] $HostRoot)

    $template = $applicationTemplateJson | ConvertFrom-Json
    if ($DeploymentTarget -eq 'Production') {
        $template.Environment.Name = 'Production'
        $template.Environment.IsNonProduction = $false
        $template.Environment.UiBannerText = ''
        $template.EmailSafety.DeliveryMode = 'postmark'
        $template.EmailSafety.PSObject.Properties.Remove('CapturePath')
        $template.EmailSafety.AllowedRecipientDomains = @()
    }
    else {
        $template.EmailSafety.CapturePath = Join-Path $HostRoot 'EmailCapture'
    }
    $template.Application.DataProtectionKeysPath = Join-Path $HostRoot 'Keys'

    return $template
}

function New-DeploymentTemplate {
    param([string] $HostRoot)

    $template = [ordered]@{
        DeploymentTarget = $DeploymentTarget
        IisSiteName = 'asap'
        IisAppPoolName = 'asap'
        AllowSqlDataLoss = $false
        DeploymentPath = Join-Path $HostRoot 'Application'
        StagingRoot = Join-Path $HostRoot 'Deployment/Staging'
        BackupRoot = Join-Path $HostRoot 'Deployment/Backups'
        ExternalApplicationConfigPath = Join-Path $HostRoot 'Config\application.json'
        ReadinessUrl = 'https://REPLACE-HOST.example.invalid/health/ready'
        AsapDatabaseConnectionString = 'Server=REPLACE-SQL-SERVER;Database=REPLACE-ASAP-DATABASE;Integrated Security=True;Encrypt=True;TrustServerCertificate=False'
        HangfireDatabaseConnectionString = 'Server=REPLACE-SQL-SERVER;Database=REPLACE-HANGFIRE-DATABASE;Integrated Security=True;Encrypt=True;TrustServerCertificate=False'
        SqlPackagePath = 'SqlPackage.exe'
        SqlCmdPath = 'sqlcmd.exe'
    }
    if ($DeploymentTarget -eq 'Production') {
        $template.ProductionSqlTargets = [ordered]@{
            AsapDatabase = @{ ServerName = 'REPLACE-ASAP-SERVER-IDENTITY'; DatabaseName = 'REPLACE-ASAP-DATABASE' }
            HangfireDatabase = @{ ServerName = 'REPLACE-HANGFIRE-SERVER-IDENTITY'; DatabaseName = 'REPLACE-HANGFIRE-DATABASE' }
        }
    }
    return $template
}

function Test-ApplicationTarget {
    param([object] $Application)
    $marker = Get-NestedValue $Application @('Environment', 'IsNonProduction')
    $name = Get-NestedValue $Application @('Environment', 'Name')
    if ($marker -isnot [bool]) { return $false }
    if ($DeploymentTarget -eq 'Production') { return -not $marker -and $name -ceq 'Production' }
    return $marker -and $name -ne 'Production'
}

function Test-DeploymentTarget {
    param([object] $Deployment)
    $property = $Deployment.PSObject.Properties['DeploymentTarget']
    if ($null -eq $property) { return $DeploymentTarget -eq 'Dev' }
    return $property.Value -ceq $DeploymentTarget
}

function Initialize-HostFiles {
    param([string] $HostRoot, [Security.Principal.SecurityIdentifier] $RuntimeSid)

    $configRoot = Join-Path $HostRoot 'Config'
    $appPath = Join-Path $configRoot 'application.json'
    $standardDeploymentRoot = Join-Path $HostRoot 'Deployment'
    if ($RuntimeSid) {
        $directoryNames = @((Get-AsapRuntimeDirectoryRights).GetEnumerator() | Where-Object Key -ne '.' | ForEach-Object Key)
        $existing = @(if (Test-Path -LiteralPath $HostRoot) { Get-AsapAclInventory $HostRoot $directoryNames })
        foreach ($name in $directoryNames + @('Deployment/Staging', 'Deployment/Backups')) {
            $null = Get-AsapAclPath (Join-Path $HostRoot $name)
        }
        foreach ($path in @($appPath, (Join-Path $configRoot 'deployment.json'),
                (Join-Path $standardDeploymentRoot 'deployment.json'),
                (Join-Path $standardDeploymentRoot 'deployment-state.json'),
                (Join-Path $standardDeploymentRoot 'deployment-state.json.in-progress'))) {
            $null = Get-AsapAclPath $path -File
        }
    }
    $deploymentRoot = Get-AsapDeploymentDirectory $HostRoot -AllowPendingMarker:([bool] $RuntimeSid)
    if ($RuntimeSid -and $deploymentRoot -ne $standardDeploymentRoot) {
        throw "ACL provisioning requires '$standardDeploymentRoot\deployment.json'. Continue using read-only validation for the legacy layout."
    }
    $deployPath = Join-Path $deploymentRoot 'deployment.json'
    $appExists = Test-Path -LiteralPath $appPath
    $deploymentExists = Test-Path -LiteralPath $deployPath
    if ($appExists) {
        $application = Get-Content -LiteralPath $appPath -Raw | ConvertFrom-Json
        if (-not (Test-ApplicationTarget $application)) {
            throw 'Existing application environment does not match the selected deployment target.'
        }
    }
    else { $application = New-ApplicationTemplate $HostRoot }
    if ($deploymentExists) {
        $deployment = Get-Content -LiteralPath $deployPath -Raw | ConvertFrom-Json
        if (-not (Test-DeploymentTarget $deployment)) {
            throw 'Existing host deployment target does not match the selected deployment target.'
        }
        if (-not $appExists) { throw 'Restore the missing commissioned application configuration before continuing.' }
        Write-Host 'Preserved commissioned host layout.'
        if (-not $RuntimeSid) { return }
    }
    else { $deployment = [pscustomobject] (New-DeploymentTemplate $HostRoot) }

    if ($RuntimeSid) {
        Assert-AsapAclSetting DeploymentPath (Get-Value $deployment 'DeploymentPath') (Join-Path $HostRoot 'Application')
        Assert-AsapAclSetting ExternalApplicationConfigPath (Get-Value $deployment 'ExternalApplicationConfigPath') $appPath -File
        Assert-AsapAclSetting StagingRoot (Get-Value $deployment 'StagingRoot') (Join-Path $deploymentRoot 'Staging')
        Assert-AsapAclSetting BackupRoot (Get-Value $deployment 'BackupRoot') (Join-Path $deploymentRoot 'Backups')
        Assert-AsapAclSetting Application.DataProtectionKeysPath (Get-NestedValue $application @('Application', 'DataProtectionKeysPath')) (Join-Path $HostRoot 'Keys')
        $configuredLogs = Get-NestedValue $application @('Application', 'LogPath')
        if ($null -ne $configuredLogs) {
            Assert-AsapAclSetting Application.LogPath $configuredLogs (Join-Path $HostRoot 'Logs')
        }
        $mode = Get-NestedValue $application @('EmailSafety', 'DeliveryMode')
        if ($mode -cnotin @('capture', 'postmark')) {
            throw 'Specify capture or postmark for EmailSafety.DeliveryMode before provisioning ACLs.'
        }
        $capture = Join-Path $HostRoot 'EmailCapture'
        $configuredCapture = Get-NestedValue $application @('EmailSafety', 'CapturePath')
        if ($mode -ceq 'capture' -or $configuredCapture) {
            Assert-AsapAclSetting EmailSafety.CapturePath $configuredCapture $capture
        }
        Initialize-AsapHostPermissions $HostRoot $RuntimeSid $existing ($mode -ceq 'capture' -or (Test-Path -LiteralPath $capture))
    }
    else {
        $directories = @('Application', 'Config', 'Keys', 'Logs', 'Deployment/Staging', 'Deployment/Backups')
        if ($DeploymentTarget -eq 'Dev') { $directories += 'EmailCapture' }
        foreach ($name in $directories) {
            $directory = Join-Path $HostRoot $name
            if (-not (Test-Path -LiteralPath $directory -PathType Container)) {
                [void] [IO.Directory]::CreateDirectory($directory)
                Write-Host "Created ASAP-owned directory: $directory"
            }
        }
    }

    if (-not $deploymentExists) {
        Write-TemplateIfMissing $appPath $application
        Write-TemplateIfMissing $deployPath $deployment
    }
}

function Read-JsonConfiguration {
    param([string] $Path, [string] $Name)

    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        $script:InitializationRequired = $true
        Add-ValidationError "$Name does not exist at $Path."
        return $null
    }

    try {
        return Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json
    }
    catch {
        Add-ValidationError "$Name is not valid JSON: $($_.Exception.Message)"
        return $null
    }
}

function Test-SqlConnectionString {
    param([object] $Value, [string] $Name)

    $text = Require-Text $Value $Name

    if (-not $text) {
        return
    }

    try {
        $builder = [Data.Common.DbConnectionStringBuilder]::new()

        # DbConnectionStringBuilder implements IDictionary. Access the actual
        # ConnectionString property explicitly so PowerShell does not treat
        # "ConnectionString" as a dictionary key instead of parsing the value.
        $builder.PSObject.Properties['ConnectionString'].Value = $text

        $server = if ($builder.ContainsKey('Server')) {
            [string] $builder['Server']
        }
        elseif ($builder.ContainsKey('Data Source')) {
            [string] $builder['Data Source']
        }
        else {
            $null
        }

        $database = if ($builder.ContainsKey('Database')) {
            [string] $builder['Database']
        }
        elseif ($builder.ContainsKey('Initial Catalog')) {
            [string] $builder['Initial Catalog']
        }
        else {
            $null
        }

        $integrated = if ($builder.ContainsKey('Integrated Security')) {
            [string] $builder['Integrated Security']
        }
        elseif ($builder.ContainsKey('Trusted_Connection')) {
            [string] $builder['Trusted_Connection']
        }
        else {
            $null
        }

        if ([string]::IsNullOrWhiteSpace($server) -or [string]::IsNullOrWhiteSpace($database)) {
            throw 'server and database are required'
        }

        if ($integrated -notmatch '^(?i:true|yes|sspi|1)$') {
            throw 'Windows Integrated Security is required'
        }

        if ($builder.ContainsKey('User ID') -or $builder.ContainsKey('Password')) {
            throw 'embedded SQL credentials are forbidden'
        }
        return [pscustomobject]@{ Server = $server; Database = $database }
    }
    catch {
        Add-ValidationError "$Name is invalid: $($_.Exception.Message)."
    }
}

function Test-Tool {
    param([object] $ConfiguredPath, [string] $Name)

    $path = Require-Text $ConfiguredPath $Name

    if (-not $path) {
        return
    }

    $found = if ([IO.Path]::IsPathRooted($path)) {
        Test-Path -LiteralPath $path -PathType Leaf
    }
    else {
        $null -ne (Get-Command $path -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1)
    }

    if (-not $found) {
        Add-ValidationError "$Name was not found at or through '$path'."
    }
}

function Test-Certificate {
    param([object] $Thumbprint)

    $normalized = Require-Text $Thumbprint 'Application.DataProtectionKeyEncryptionCertificateThumbprint'

    if (-not $normalized) {
        return
    }

    $normalized = $normalized.Replace(' ', '')
    $store = 'Cert:\LocalMachine\My'

    if (Test-Path -LiteralPath $store) {
        $certificate = Get-ChildItem -LiteralPath $store | Where-Object {
            $_.Thumbprint.Replace(' ', '').Equals($normalized, [StringComparison]::OrdinalIgnoreCase)
        } | Select-Object -First 1

        if ($certificate -and $certificate.HasPrivateKey) {
            return
        }
    }

    Add-ValidationError "Data Protection certificate '$normalized' did not resolve with a private key in LocalMachine\My."
}

function Test-DotNetHosting {
    $dotnet = Get-Command 'dotnet' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1

    if (-not $dotnet) {
        Add-ValidationError 'dotnet was not found.'
    }
    elseif (-not (@(& $dotnet.Source --list-runtimes 2>$null) -match '^Microsoft\.AspNetCore\.App 10\.')) {
        Add-ValidationError 'Microsoft.AspNetCore.App 10 is not installed.'
    }

    $programFiles = [Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFiles)
    $aspNetCoreModule = if ($programFiles) { Join-Path $programFiles 'IIS\Asp.Net Core Module\V2\aspnetcorev2.dll' } else { $null }

    if (-not $aspNetCoreModule -or -not (Test-Path -LiteralPath $aspNetCoreModule -PathType Leaf)) {
        Add-ValidationError 'The .NET 10 ASP.NET Core Hosting Bundle/IIS module is not installed.'
    }
}

function Get-AsapIisProcessModel {
    param([string] $PoolName)

    $readProcessModel = {
        param([string] $Name)

        $model = (Get-Item -LiteralPath "IIS:\AppPools\$Name" -ErrorAction Stop).processModel
        [pscustomobject]@{
            IdentityType = [string] $model.identityType
            UserName = [string] $model.userName
            ManualGroupMembership = [bool] $model.manualGroupMembership
        }
    }

    if (Get-PSDrive -Name IIS -ErrorAction SilentlyContinue) {
        return & $readProcessModel $PoolName
    }

    # WebAdministration can expose the IIS provider only in the compatibility session.
    $session = Get-PSSession -Name WinPSCompatSession -ErrorAction Stop
    Invoke-Command -Session $session -ScriptBlock $readProcessModel -ArgumentList $PoolName -ErrorAction Stop
}

function Test-HostServiceAccess {
    param([hashtable] $Paths, [string] $Runtime, [string[]] $WorkerGroups = @())

    try {
        . (Join-Path $PSScriptRoot 'Test-AsapHostAccess.ps1')
        $runtimeSid = Resolve-AsapServiceSid $Runtime RuntimeIdentity
        $deploySid = Resolve-AsapServiceSid $DeploymentIdentity DeploymentIdentity
        Test-AsapHostAccess $Paths $runtimeSid.Value $WorkerGroups $deploySid.Value
    }
    catch { Add-ValidationError $_.Exception.Message }
}

function Test-IisConfiguration {
    param([object] $Deployment, [hashtable] $AccessPaths)

    if (-not $IsWindows) {
        Add-ValidationError 'IIS validation must run on the provisioned Windows host.'
        return
    }

    try {
        Import-Module WebAdministration -ErrorAction Stop
    }
    catch {
        Add-ValidationError "WebAdministration is unavailable: $($_.Exception.Message)"
        if ($RuntimeIdentity -and $DeploymentIdentity) { Test-HostServiceAccess $AccessPaths $RuntimeIdentity }
        return
    }

    $siteName = Require-Text (Get-Value $Deployment 'IisSiteName') 'IisSiteName'
    $poolName = Require-Text (Get-Value $Deployment 'IisAppPoolName') 'IisAppPoolName'
    $deploymentPath = Require-Text (Get-Value $Deployment 'DeploymentPath') 'DeploymentPath'

    if (-not $siteName -or -not $poolName -or -not $deploymentPath) {
        return
    }

    if ($DeploymentIdentity) {
        $runtime = $RuntimeIdentity
        $workerGroups = @()
        try {
            $processModel = Get-AsapIisProcessModel $poolName
            $configuredRuntime = switch ($processModel.IdentityType) {
                'SpecificUser' { $processModel.UserName }
                'ApplicationPoolIdentity' { "IIS AppPool\$poolName" }
                default { throw 'Use a dedicated runtime identity for the ASAP application pool.' }
            }
            $configuredSid = ([Security.Principal.NTAccount] $configuredRuntime).Translate([Security.Principal.SecurityIdentifier])
            if ($RuntimeIdentity) {
                $suppliedSid = ([Security.Principal.NTAccount] $RuntimeIdentity).Translate([Security.Principal.SecurityIdentifier])
                if ($suppliedSid -ne $configuredSid) {
                    Add-ValidationError "RuntimeIdentity '$RuntimeIdentity' does not match '$configuredRuntime' configured for IIS app pool '$poolName'."
                }
            }
            else { $runtime = $configuredRuntime }
            $poolSid = ([Security.Principal.NTAccount] "IIS AppPool\$poolName").Translate([Security.Principal.SecurityIdentifier])
            $workerGroups = @($poolSid.Value)
            if (-not $processModel.ManualGroupMembership) { $workerGroups += 'S-1-5-32-568' }
        }
        catch { Add-ValidationError $_.Exception.Message }
        if ($runtime) { Test-HostServiceAccess $AccessPaths $runtime $workerGroups }
    }
    else {
        Add-ValidationError 'Specify -DeploymentIdentity with the runner service account to validate runtime and deployment permissions.'
    }
    $site = Get-Website -Name $siteName -ErrorAction SilentlyContinue

    if (-not $site) {
        Add-ValidationError "IIS site '$siteName' does not exist."
    }
    else {
        if (-not (Test-EquivalentPath ([Environment]::ExpandEnvironmentVariables([string] $site.PhysicalPath)) $deploymentPath)) {
            Add-ValidationError "IIS site '$siteName' does not point at '$deploymentPath'."
        }

        if (-not ([string] $site.ApplicationPool).Equals($poolName, [StringComparison]::OrdinalIgnoreCase)) {
            Add-ValidationError "IIS site '$siteName' does not use app pool '$poolName'."
        }

        $readinessText = [string] (Get-Value $Deployment 'ReadinessUrl')
        $readinessUri = $null
        $httpsBindings = @(Get-WebBinding -Name $siteName -Protocol 'https' -ErrorAction SilentlyContinue)
        $hasExpectedBinding = $false

        if ([Uri]::TryCreate($readinessText, [UriKind]::Absolute, [ref] $readinessUri)) {
            $bindingSuffix = ":$($readinessUri.Port):$($readinessUri.DnsSafeHost)"

            $hasExpectedBinding = $null -ne ($httpsBindings | Where-Object {
                ([string] $_.bindingInformation).EndsWith($bindingSuffix, [StringComparison]::OrdinalIgnoreCase)
            } | Select-Object -First 1)
        }

        if (-not $hasExpectedBinding) {
            Add-ValidationError "IIS site '$siteName' has no HTTPS binding for the configured readiness host and port."
        }
    }

    if ($null -eq (Get-WebAppPoolState -Name $poolName -ErrorAction SilentlyContinue)) {
        Add-ValidationError "IIS app pool '$poolName' does not exist."
    }
}

function Test-HostPrerequisites {
    param([string] $HostRoot)

    $configRoot = Join-Path $HostRoot 'Config'
    $applicationPath = Join-Path $configRoot 'application.json'
    $deploymentRoot = Get-AsapDeploymentDirectory $HostRoot
    $logsPath = Join-Path $HostRoot 'Logs'

    $application = Read-JsonConfiguration $applicationPath 'application.json'
    $deployment = Read-JsonConfiguration (Join-Path $deploymentRoot 'deployment.json') 'deployment.json'
    $keysPath = Get-NestedValue $application @('Application', 'DataProtectionKeysPath')
    foreach ($directory in @($configRoot, $keysPath, $logsPath, (Get-Value $deployment 'StagingRoot'), (Get-Value $deployment 'BackupRoot'))) {
        if (-not $directory -or -not [IO.Path]::IsPathFullyQualified($directory) -or
            -not (Test-Path -LiteralPath $directory -PathType Container)) {
            $script:InitializationRequired = $true
            Add-ValidationError "Required ASAP directory is missing or invalid: $directory"
        }
    }

    if ($application) {
        if (-not (Test-ApplicationTarget $application)) {
            Add-ValidationError 'Application environment does not match the selected deployment target.'
        }
        if ((Get-Content -LiteralPath $applicationPath -Raw) -match 'REPLACE-') {
            Add-ValidationError 'application.json contains an unchanged REPLACE-* placeholder.'
        }

        $configuredLogs = Get-NestedValue $application @('Application', 'LogPath')
        if ($null -ne $configuredLogs -and -not (Test-EquivalentPath $configuredLogs $logsPath)) {
            Add-ValidationError "Application.LogPath must be '$logsPath'."
        }

        if ((Get-NestedValue $application @('EmailSafety', 'DeliveryMode')) -cne 'postmark') {
            $capturePath = Get-NestedValue $application @('EmailSafety', 'CapturePath')
            if (-not $capturePath -or -not [IO.Path]::IsPathFullyQualified($capturePath) -or
                -not (Test-Path -LiteralPath $capturePath -PathType Container)) {
                Add-ValidationError "Set EmailSafety.CapturePath to the commissioned directory '$capturePath'."
            }
        }
        Test-Certificate (Get-NestedValue $application @('Application', 'DataProtectionKeyEncryptionCertificateThumbprint'))
    }

    if ($deployment) {
        if (-not (Test-DeploymentTarget $deployment)) {
            Add-ValidationError 'Host deployment target does not match the selected deployment target.'
        }
        if ($DeploymentTarget -eq 'Production') {
            $override = Get-Value $deployment 'AllowSqlDataLoss'
            if ($null -ne $deployment.PSObject.Properties['AllowSqlDataLoss'] -and
                ($override -isnot [bool] -or $override)) {
                Add-ValidationError 'Production forbids AllowSqlDataLoss.'
            }
            foreach ($role in @('AsapDatabase', 'HangfireDatabase')) {
                foreach ($name in @('ServerName', 'DatabaseName')) {
                    $null = Require-Text (Get-NestedValue $deployment @('ProductionSqlTargets', $role, $name)) "$role.$name"
                }
            }
        }
        if (-not (Test-EquivalentPath (Get-Value $deployment 'ExternalApplicationConfigPath') $applicationPath)) {
            Add-ValidationError "ExternalApplicationConfigPath must be '$applicationPath'."
        }

        $deploymentDirectory = Require-Text (Get-Value $deployment 'DeploymentPath') 'DeploymentPath'

        if ($deploymentDirectory -and -not (Test-Path -LiteralPath $deploymentDirectory -PathType Container)) {
            Add-ValidationError "DeploymentPath '$deploymentDirectory' does not exist; the operator must create it with the IIS site."
        }

        $readinessText = Require-Text (Get-Value $deployment 'ReadinessUrl') 'ReadinessUrl'
        $readinessUri = $null

        if ($readinessText -and (
            -not [Uri]::TryCreate($readinessText, [UriKind]::Absolute, [ref] $readinessUri) -or
            $readinessUri.Scheme -ne 'https' -or
            $readinessUri.AbsolutePath.TrimEnd('/') -ne '/health/ready'
        )) {
            Add-ValidationError 'ReadinessUrl must be an absolute HTTPS /health/ready URL for deployment-time use.'
        }

        foreach ($role in @('AsapDatabase', 'HangfireDatabase')) {
            $deploySql = Test-SqlConnectionString (Get-Value $deployment "${role}ConnectionString") "${role}ConnectionString"
            $runtimeSql = Test-SqlConnectionString (Get-NestedValue $application @('ConnectionStrings', $role)) "ConnectionStrings.$role"
            if ($deploySql -and $runtimeSql -and ($deploySql.Server -ne $runtimeSql.Server -or
                $deploySql.Database -cne $runtimeSql.Database -or $deploySql.Database -in @('master','model','msdb','tempdb'))) {
                Add-ValidationError "$role runtime and deployment targets must identify the same user database."
            }
            if ($DeploymentTarget -eq 'Production' -and $deploySql -and $deploySql.Database -cne
                (Get-NestedValue $deployment @('ProductionSqlTargets', $role, 'DatabaseName'))) {
                Add-ValidationError "$role must match the pinned database name."
            }
        }
        Test-Tool (Get-Value $deployment 'SqlPackagePath') 'SqlPackage'
        Test-Tool (Get-Value $deployment 'SqlCmdPath') 'sqlcmd'
    }

    if ($PSVersionTable.PSVersion.Major -lt 7) {
        Add-ValidationError 'Validation requires PowerShell 7 or later.'
    }

    Test-DotNetHosting

    if ($deployment) {
        $persistent = @($configRoot, $deploymentRoot, $keysPath, $logsPath,
            (Get-Value $deployment 'BackupRoot'), (Get-Value $deployment 'StagingRoot'))
        if ((Get-NestedValue $application @('EmailSafety', 'DeliveryMode')) -ceq 'capture') {
            $persistent += Get-NestedValue $application @('EmailSafety', 'CapturePath')
        }
        if ($deploymentDirectory) {
            try {
                Assert-AsapDirectorySeparation $deploymentDirectory $persistent
            }
            catch {
                Add-ValidationError $_.Exception.Message
            }
        }
        $accessPaths = @{
            Web = Get-Value $deployment 'DeploymentPath'
            ApplicationConfig = $applicationPath
            DeploymentConfig = Join-Path $deploymentRoot 'deployment.json'
            Receipt = Join-Path $deploymentRoot 'deployment-state.json'
            Keys = $keysPath
            Logs = $logsPath
            Staging = Get-Value $deployment 'StagingRoot'
            Backups = Get-Value $deployment 'BackupRoot'
        }
        if ((Get-NestedValue $application @('EmailSafety', 'DeliveryMode')) -ceq 'capture') {
            $accessPaths.Capture = Get-NestedValue $application @('EmailSafety', 'CapturePath')
        }
        Test-IisConfiguration $deployment $accessPaths
    }

    return $script:ValidationErrors.Count -eq 0
}

function Invoke-ContractSelfTest {
    $testRoot = Join-Path ([IO.Path]::GetTempPath()) ('asap-host-bootstrap-' + [guid]::NewGuid().ToString('N'))

    try {
        Initialize-HostFiles $testRoot

        foreach ($name in @('Application', 'Config', 'Keys', 'Logs', 'Deployment/Staging', 'Deployment/Backups')) {
            if (-not (Test-Path -LiteralPath (Join-Path $testRoot $name) -PathType Container)) {
                throw "Initialization did not create $name."
            }
        }

        $applicationPath = Join-Path $testRoot 'Config\application.json'
        $original = Get-Content -LiteralPath $applicationPath -Raw

        Initialize-HostFiles $testRoot

        if ((Get-Content -LiteralPath $applicationPath -Raw) -cne $original) {
            throw 'Initialization overwrote existing application configuration.'
        }

        $validationErrorCount = $script:ValidationErrors.Count

        Test-SqlConnectionString `
            'Server=devdb;Database=asap;Integrated Security=True;Encrypt=True;TrustServerCertificate=True' `
            'ContractSelfTestDatabase'

        if ($script:ValidationErrors.Count -ne $validationErrorCount) {
            $newErrors = @($script:ValidationErrors | Select-Object -Skip $validationErrorCount)
            throw "A valid SQL Server connection string failed validation: $($newErrors -join '; ')"
        }

        Write-Host 'ASAP host bootstrap self-test passed.'
    }
    finally {
        if ([IO.Directory]::Exists($testRoot)) {
            [IO.Directory]::Delete($testRoot, $true)
        }
    }
}

if ($ContractSelfTest -and $Initialize) {
    throw '-ContractSelfTest and -Initialize cannot be combined.'
}

if ($ContractSelfTest) {
    Invoke-ContractSelfTest
    return
}

if ($Initialize) {
    if ($PSBoundParameters.ContainsKey('DeploymentIdentity')) {
        throw '-DeploymentIdentity is available only for read-only host validation. Remove it when using -Initialize.'
    }
    if ($PSBoundParameters.ContainsKey('RuntimeIdentity')) {
        if (-not $IsWindows) { throw 'ASAP ACL provisioning requires Windows and a local NTFS filesystem.' }
        . (Join-Path $PSScriptRoot 'Set-AsapHostPermissions.ps1')
        $runtimeSid = Resolve-AsapServiceSid $RuntimeIdentity RuntimeIdentity
        Assert-AsapAccountRole $runtimeSid.Value
        $operator = [Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()
        if (-not $operator.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
            throw 'Run ACL provisioning from an elevated PowerShell session.'
        }
        Write-Host "Initializing ASAP directories and ACLs for runtime identity '$RuntimeIdentity' ($runtimeSid)."
        Initialize-HostFiles (Get-AsapAclRoot $RootPath $runtimeSid) $runtimeSid
        Write-Host 'ASAP filesystem ACL provisioning completed.'
    }
    else {
        Initialize-HostFiles ([IO.Path]::GetFullPath($RootPath))
        Write-Host 'Directory and template initialization completed. Supply -RuntimeIdentity to apply filesystem ACLs.'
    }

    Write-Host ''
    Write-Host 'ASAP-owned files and directories are initialized.'
    Write-Host '1. Edit application.json and deployment.json.'
    Write-Host '2. Configure IIS, Data Protection, SQL, Entra, and the GitHub Actions runner.'
    Write-Host "3. Rerun this script with -DeploymentTarget $DeploymentTarget -DeploymentIdentity <runner-account> to perform read-only validation."

    return
}

$valid = Test-HostPrerequisites ([IO.Path]::GetFullPath($RootPath))

if (-not $valid) {
    $message = "ASAP host validation failed:`n - " + ($script:ValidationErrors -join "`n - ")

    if ($script:InitializationRequired) {
        $message += "`nRun 'pwsh -File .\Initialize-AsapHost.ps1 -DeploymentTarget $DeploymentTarget -Initialize -RuntimeIdentity <app-pool-account>' to provision the ASAP directories and ACLs."
    }

    Write-Error $message
    exit 1
}

Write-Host 'ASAP host validation passed. The deployment gate may now be enabled.'
