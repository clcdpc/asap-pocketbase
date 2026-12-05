$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$DeploymentTarget = 'Dev'
$scriptPath = Join-Path (Split-Path -Parent $PSScriptRoot) 'scripts/deployment/Deploy-Asap.ps1'
$tokens = $null; $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($scriptPath, [ref] $tokens, [ref] $errors)
if ($errors.Count) { throw 'Deployment script must parse.' }
foreach ($definition in $ast.FindAll({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] }, $false)) {
    Invoke-Expression $definition.Extent.Text
}
function Assert-True([bool] $Condition, [string] $Message) { if (-not $Condition) { throw $Message } }
function Set-FixtureAcl([string] $Path, [Security.AccessControl.FileSystemSecurity] $Acl) {
    if ([IO.Directory]::Exists($Path)) { [IO.FileSystemAclExtensions]::SetAccessControl([IO.DirectoryInfo]::new($Path), $Acl) }
    else { [IO.FileSystemAclExtensions]::SetAccessControl([IO.FileInfo]::new($Path), $Acl) }
}
function Get-Failure([scriptblock] $Action) {
    try { & $Action }
    catch { return $_.Exception.Message }
    throw 'Expected receipt publication failure.'
}
if ($IsWindows) {
    # Actual-token access probes, plus a security-only handle acquired before
    # restricting OWNER RIGHTS. It grants no data/delete access that could
    # conflict with ReplaceFile's unshared replacement-file open.
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using Microsoft.Win32.SafeHandles;
public static class ReceiptNativeAccess
{
    public const uint WriteDac = 0x00040000;
    public const uint Delete = 0x00010000;
    public const uint ReplacementAccess = 0xc0150000; // GENERIC_READ/WRITE, SYNCHRONIZE, DELETE, WRITE_DAC
    public const uint DestinationAccess = 0x80110000; // GENERIC_READ, SYNCHRONIZE, DELETE
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(string path, uint access, uint share,
        IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("advapi32.dll")]
    private static extern uint SetSecurityInfo(SafeFileHandle handle, uint objectType, uint information,
        IntPtr owner, IntPtr group, byte[] dacl, IntPtr sacl);
    public static int Probe(string path, uint access, uint share, bool directory)
    {
        using (SafeFileHandle handle = CreateFileW(path, access, share, IntPtr.Zero, 3,
            directory ? 0x02000000u : 0u, IntPtr.Zero))
        {
            return handle.IsInvalid ? Marshal.GetLastWin32Error() : 0;
        }
    }
    public static SafeFileHandle HoldDaclRestore(string path, bool directory = false)
    {
        SafeFileHandle handle = CreateFileW(path, WriteDac | 0x00020000, 7, IntPtr.Zero, 3,
            directory ? 0x02000000u : 0u, IntPtr.Zero);
        if (handle.IsInvalid)
        {
            int error = Marshal.GetLastWin32Error();
            handle.Dispose();
            throw new Win32Exception(error);
        }
        return handle;
    }
    public static void RestoreDacl(SafeFileHandle handle, byte[] descriptor)
    {
        RawSecurityDescriptor security = new RawSecurityDescriptor(descriptor, 0);
        byte[] dacl = new byte[security.DiscretionaryAcl.BinaryLength];
        security.DiscretionaryAcl.GetBinaryForm(dacl, 0);
        uint protection = (security.ControlFlags & ControlFlags.DiscretionaryAclProtected) != 0
            ? 0x80000000u : 0x20000000u;
        uint error = SetSecurityInfo(handle, 1, 4 | protection, IntPtr.Zero, IntPtr.Zero, dacl, IntPtr.Zero);
        if (error != 0)
        {
            throw new Win32Exception((int)error);
        }
    }
}
'@
}
$fixture = Join-Path ([IO.Path]::GetTempPath()) ('asap-receipt-test-' + [guid]::NewGuid().ToString('N'))
$script:publisher = (Get-Command Publish-DeploymentStateFile).ScriptBlock
$script:fault = ''
$script:lastTemporary = ''; $script:lastBackup = ''
$script:nativePublicationFailure = $null
$script:daclRecovery = $null
$roleFixtureRecovery = [Collections.Generic.List[object]]::new()

function Set-RoleFixtureAcl([string] $Path, [string] $Role, $RuntimeSid, $DeploySid) {
    $directory = [IO.Directory]::Exists($Path)
    $roleFixtureRecovery.Add([pscustomobject]@{
        Handle = [ReceiptNativeAccess]::HoldDaclRestore($Path, $directory)
        Descriptor = (Get-Acl -LiteralPath $Path).GetSecurityDescriptorBinaryForm()
    })
    $acl = if ($directory) { [Security.AccessControl.DirectorySecurity]::new() } else { [Security.AccessControl.FileSecurity]::new() }
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($rule in Get-AsapAclRules $Role $RuntimeSid $DeploySid) {
        # Restrict the actual test token to the role even on an elevated runner.
        if ($rule.IdentityReference.Value -ne 'S-1-5-32-544') { $acl.AddAccessRule($rule) }
    }
    Set-FixtureAcl $Path $acl
}

function Get-FixtureAclSnapshot([string] $Path) {
    $items = @(Get-Item -LiteralPath $Path) + @(Get-ChildItem -LiteralPath $Path -Recurse -Force)
    return ($items | Sort-Object FullName | ForEach-Object {
        $content = if (-not $_.PSIsContainer) { (Get-FileHash -LiteralPath $_.FullName).Hash }
        "$($_.FullName) | $((Get-Acl -LiteralPath $_.FullName).Sddl) | $content"
    }) -join [Environment]::NewLine
}

function Get-HostFixturePaths([string] $Root, [string] $DeploymentRoot = "$Root\Deployment") {
    @{
        Web = "$Root\Application"; Keys = "$Root\Keys"; Logs = "$Root\Logs"
        ApplicationConfig = "$Root\Config\application.json"
        DeploymentConfig = "$DeploymentRoot\deployment.json"
        Receipt = "$DeploymentRoot\deployment-state.json"
        Staging = "$DeploymentRoot\Staging"; Backups = "$DeploymentRoot\Backups"
    }
}

function Get-FixtureGranted([string] $Path, [string] $Sid, [string[]] $Groups = @()) {
    [Asap.HostAccess]::Granted((Get-Acl -LiteralPath $Path).GetSecurityDescriptorBinaryForm(), $Sid, $Groups)
}

function Test-HostInitializationAcls {
    param([string] $Fixture, [string] $Initializer)

    $runtimeSid = [Security.Principal.SecurityIdentifier] 'S-1-5-19'
    $deploySid = [Security.Principal.SecurityIdentifier] 'S-1-5-20'
    $identities = @{
        RuntimeIdentity = $runtimeSid.Translate([Security.Principal.NTAccount]).Value
        DeploymentIdentity = $deploySid.Translate([Security.Principal.NTAccount]).Value
    }
    $workerGroups = @('S-1-5-32-568')
    $fresh = Join-Path $Fixture 'fresh-production'
    foreach ($invalid in @(
        @{ RuntimeIdentity = $identities.RuntimeIdentity },
        @{ DeploymentIdentity = $identities.DeploymentIdentity },
        @{ RuntimeIdentity = ''; DeploymentIdentity = $identities.DeploymentIdentity },
        @{ RuntimeIdentity = 'ASAP-ACCOUNT-DOES-NOT-EXIST'; DeploymentIdentity = $identities.DeploymentIdentity },
        @{ RuntimeIdentity = ([Security.Principal.SecurityIdentifier] 'S-1-5-32-545').Translate([Security.Principal.NTAccount]).Value
           DeploymentIdentity = $identities.DeploymentIdentity },
        @{ RuntimeIdentity = $identities.RuntimeIdentity; DeploymentIdentity = $identities.RuntimeIdentity }
    )) {
        $message = Get-Failure { & $Initializer -DeploymentTarget Production -Initialize -RootPath $fresh @invalid }
        Assert-True ($message -match 'together|requires a Windows service account|Cannot resolve|distinct') "Unexpected identity diagnostic: $message"
        Assert-True (-not (Test-Path -LiteralPath $fresh)) 'Invalid identities must fail before filesystem changes.'
    }

    & $Initializer -DeploymentTarget Production -Initialize -RootPath $fresh @identities
    $freshPaths = Get-HostFixturePaths $fresh
    Test-AsapHostAccess $freshPaths $runtimeSid.Value $workerGroups $deploySid.Value
    foreach ($path in @($freshPaths.ApplicationConfig, $freshPaths.DeploymentConfig)) {
        Assert-True (Get-Acl -LiteralPath $path).AreAccessRulesProtected "Configuration ACL must be protected at '$path'."
    }
    $webFile = Join-Path $freshPaths.Web 'Asap.Web.dll'
    [IO.File]::WriteAllText($webFile, 'fixture web payload')
    $webAcl = Get-Acl -LiteralPath $webFile
    $workerAce = $webAcl.GetAccessRules($false, $true, [Security.Principal.SecurityIdentifier]) |
        Where-Object { $_.IdentityReference -eq $runtimeSid }
    Assert-True (@($workerAce).Count -eq 1 -and ((Get-FixtureGranted $webFile $runtimeSid.Value $workerGroups) -band 0x21) -eq 0x21) 'New web files must inherit access through the runtime SID.'
    Assert-True (-not ((Get-FixtureGranted $webFile $runtimeSid.Value $workerGroups) -band 0xD0156)) 'Runtime must lack web file mutation rights.'
    $before = Get-FixtureAclSnapshot $fresh
    $validation = & (Join-Path $PSHOME 'pwsh.exe') -NoProfile -File $Initializer -DeploymentTarget Production -RootPath $fresh @identities 2>&1
    Assert-True ($LASTEXITCODE -ne 0 -and "$validation" -match 'unchanged REPLACE-') 'Validation must report the unfinished fixture configuration.'
    Assert-True ((Get-FixtureAclSnapshot $fresh) -ceq $before) 'Validation must preserve filesystem contents and ACLs.'
    & $Initializer -DeploymentTarget Production -Initialize -RootPath $fresh @identities
    Assert-True ((Get-FixtureAclSnapshot $fresh) -ceq $before) 'Repeated ACL provisioning must leave the same ACLs and contents.'

    $existing = Join-Path $Fixture 'previous-production'
    $plain = & $Initializer -DeploymentTarget Production -Initialize -RootPath $existing 6>&1 | Out-String
    Assert-True ($plain -match 'ACL provisioning was skipped') 'Directory-only initialization must report its scope.'
    $paths = Get-HostFixturePaths $existing
    Assert-True (-not (Get-Acl -LiteralPath $paths.ApplicationConfig).AreAccessRulesProtected) 'Directory-only initialization must retain default inheritance.'
    $capture = Join-Path $existing 'EmailCapture'
    $app = Get-Content -LiteralPath $paths.ApplicationConfig -Raw | ConvertFrom-Json
    $app.EmailSafety.DeliveryMode = 'capture'
    Add-Member -InputObject $app.EmailSafety -NotePropertyName CapturePath -NotePropertyValue $capture
    $app | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $paths.ApplicationConfig
    $pending = "$($paths.Receipt).in-progress"
    $receiptBackup = "$($paths.Receipt).$('a' * 32).bak"
    $priorData = @{
        $paths.Receipt = 'existing receipt'; $pending = 'pending marker'; $receiptBackup = 'old receipt'
        "$($paths.Keys)\existing.xml" = 'existing key'; "$($paths.Logs)\previous.log" = 'existing log'
        "$($paths.Web)\Asap.Web.dll" = 'existing application'
        "$($paths.Staging)\deployment.sql" = 'existing plan'; "$($paths.Backups)\Asap.Web.dll" = 'existing backup'
    }
    foreach ($file in $priorData.Keys) { [IO.File]::WriteAllText($file, $priorData[$file]) }
    $configurationBefore = @($paths.ApplicationConfig, $paths.DeploymentConfig | Get-FileHash).Hash
    $keyFile = Join-Path $paths.Keys 'existing.xml'
    $oldKeyAcl = Get-Acl -LiteralPath $keyFile
    $oldKeyAcl.SetAccessRuleProtection($true, $false)
    $oldKeyAcl.AddAccessRule((Get-AsapAclRule ([Security.Principal.WindowsIdentity]::GetCurrent().User) FullControl))
    $oldKeyAcl.AddAccessRule((Get-AsapAclRule 'S-1-1-0' FullControl))
    Set-FixtureAcl $keyFile $oldKeyAcl
    & $Initializer -DeploymentTarget Production -Initialize -RootPath $existing @identities
    foreach ($file in $priorData.Keys) {
        Assert-True ([IO.File]::ReadAllText($file) -ceq $priorData[$file]) "Existing data must be preserved at '$file'."
    }
    Assert-True ((@($paths.ApplicationConfig, $paths.DeploymentConfig | Get-FileHash).Hash -join ',') -eq
        ($configurationBefore -join ',')) 'Both configuration files must remain byte-for-byte intact.'
    $paths.Capture = $capture
    Test-AsapHostAccess $paths $runtimeSid.Value $workerGroups $deploySid.Value
    $captured = Join-Path $capture 'captured.eml'
    [IO.File]::WriteAllText($captured, 'fixture email')
    foreach ($file in @($paths.DeploymentConfig, $paths.Receipt, $pending, $receiptBackup, "$($paths.Backups)\Asap.Web.dll")) {
        Assert-True ((Get-FixtureGranted $file $runtimeSid.Value $workerGroups) -eq 0) "Runtime must lack access to '$file'."
    }
    foreach ($file in @($keyFile, "$($paths.Logs)\previous.log", $captured)) {
        Assert-True (((Get-FixtureGranted $file $runtimeSid.Value $workerGroups) -band 0x10003) -eq 0x10003) "Runtime must have read/write/delete rights on '$file'."
    }
    Assert-True ((Get-FixtureGranted $captured $deploySid.Value) -eq 0) 'Deployment must lack access to captured messages.'
    $generalUser = 'S-1-5-32-545'
    foreach ($file in @($keyFile, $captured, $paths.ApplicationConfig, $paths.Receipt)) {
        Assert-True ((Get-FixtureGranted $file $generalUser @('S-1-1-0', 'S-1-5-11')) -eq 0) "General users must lack access to '$file'."
    }
    foreach ($file in @($paths.ApplicationConfig, $paths.DeploymentConfig, $keyFile, $captured, $pending, $receiptBackup)) {
        foreach ($sid in @('S-1-5-32-544', 'S-1-5-18')) {
            Assert-True (((Get-FixtureGranted $file $sid) -band 0x1F01FF) -eq 0x1F01FF) "Administrator and SYSTEM Full Control is required on '$file'."
        }
    }

    $legacy = Join-Path $Fixture 'named-devweb'
    $legacyWeb = Join-Path $Fixture 'IIS-site'
    $legacyPaths = Get-HostFixturePaths $legacy "$legacy\Config"
    $legacyPaths.Web = $legacyWeb
    $legacyPaths.Keys = "$legacy\DataProtection-Keys"
    $legacyPaths.Staging = "$legacy\Staging"
    $legacyPaths.Backups = "$legacy\Backups"
    $legacyPaths.Capture = "$legacy\EmailCapture"
    foreach ($directory in @($legacyWeb, "$legacy\Config", $legacyPaths.Keys, $legacyPaths.Logs, $legacyPaths.Staging, $legacyPaths.Backups, $legacyPaths.Capture)) {
        [void] [IO.Directory]::CreateDirectory($directory)
    }
    [IO.File]::WriteAllText("$legacyWeb\Asap.Web.dll", 'fixture legacy payload')
    [IO.File]::WriteAllText("$legacyWeb\web.config", '<configuration />')
    @{
        Environment = @{ Name = 'Test'; IsNonProduction = $true }
        Application = @{ DataProtectionKeysPath = $legacyPaths.Keys; LogPath = $legacyPaths.Logs }
        EmailSafety = @{ DeliveryMode = 'capture'; CapturePath = $legacyPaths.Capture }
    } | ConvertTo-Json | Set-Content -LiteralPath $legacyPaths.ApplicationConfig
    @{
        DeploymentPath = $legacyPaths.Web; StagingRoot = $legacyPaths.Staging; BackupRoot = $legacyPaths.Backups
        ExternalApplicationConfigPath = $legacyPaths.ApplicationConfig
    } | ConvertTo-Json | Set-Content -LiteralPath $legacyPaths.DeploymentConfig
    & $Initializer -DeploymentTarget Dev -Initialize -RootPath $legacy @identities
    Test-AsapHostAccess $legacyPaths $runtimeSid.Value $workerGroups $deploySid.Value
    Assert-True (-not (Test-Path -LiteralPath "$legacy\Deployment")) 'Legacy named host paths must remain authoritative.'

    $unrelated = Join-Path $Fixture 'unrelated'
    [void] [IO.Directory]::CreateDirectory($unrelated)
    $unrelatedFile = Join-Path $unrelated 'outside.txt'
    [IO.File]::WriteAllText($unrelatedFile, 'outside ACL scope')
    $outsideBefore = Get-FixtureAclSnapshot $unrelated
    $junction = Join-Path $freshPaths.Backups 'junction'
    $hardLink = Join-Path $freshPaths.Web 'hard-linked.txt'
    try {
        $null = New-Item -ItemType Junction -Path $junction -Target $unrelated
        $message = Get-Failure { & $Initializer -DeploymentTarget Production -Initialize -RootPath $fresh @identities }
        Assert-True ($message -match 'reparse point') 'A nested reparse point must block provisioning.'
        [IO.Directory]::Delete($junction)
        $null = New-Item -ItemType HardLink -Path $hardLink -Target $unrelatedFile
        $message = Get-Failure { & $Initializer -DeploymentTarget Production -Initialize -RootPath $fresh @identities }
        Assert-True ($message -match 'hard link') 'A hard link to an unrelated file must block provisioning.'
    }
    finally {
        if ([IO.Directory]::Exists($junction)) { [IO.Directory]::Delete($junction) }
        [IO.File]::Delete($hardLink)
    }
    Assert-True ((Get-FixtureAclSnapshot $fresh) -ceq $before) 'Link rejection must preserve the commissioned ACLs and files.'
    $deploy = Get-Content -LiteralPath $freshPaths.DeploymentConfig -Raw | ConvertFrom-Json
    $deploy.DeploymentPath = $unrelated
    $deploy | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $freshPaths.DeploymentConfig
    $message = Get-Failure { & $Initializer -DeploymentTarget Production -Initialize -RootPath $fresh @identities }
    Assert-True ($message -match 'must contain the commissioned ASAP web payload') 'Unrecognized external IIS content must be out of scope.'
    $deploy.DeploymentPath = $freshPaths.Web
    $deploy.BackupRoot = $freshPaths.Staging
    $deploy | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $freshPaths.DeploymentConfig
    $message = Get-Failure { & $Initializer -DeploymentTarget Production -Initialize -RootPath $fresh @identities }
    Assert-True ($message -match 'Overlapping ASAP') 'Overlapping commissioned paths must be rejected.'
    Assert-True ((Get-FixtureAclSnapshot $unrelated) -ceq $outsideBefore) 'Unsafe paths must not change unrelated ACLs.'
    Write-Host 'Native Windows fresh, repeat, existing-data, legacy, read-only and unsafe-layout ACL fixtures passed.'
}
function Publish-DeploymentStateFile {
    param($TemporaryPath, $Path, $BackupPath)
    $script:lastTemporary = $TemporaryPath; $script:lastBackup = $BackupPath
    $script:nativePublicationFailure = $null
    # These are simulated documented ReplaceFile outcomes, not native error-code
    # injection. The real publication adapter is used for ordinary/locked files.
    switch ($script:fault) {
        'before' { throw 'fixture before replacement' }
        '1175' { throw 'fixture unable to remove replaced file' }
        '1176' { throw 'fixture unable to move replacement' }
        '1177' { [IO.File]::Move($Path, $BackupPath); throw 'fixture destination renamed to backup' }
        'uncertain-success' {
            & $script:publisher -TemporaryPath $TemporaryPath -Path $Path -BackupPath $BackupPath
            throw 'fixture error after replacement'
        }
        'no-write-dac' {
            $acl = Get-Acl -LiteralPath $TemporaryPath
            $script:daclRecovery = [pscustomobject]@{
                Handle = [ReceiptNativeAccess]::HoldDaclRestore($TemporaryPath)
                Descriptor = $acl.GetSecurityDescriptorBinaryForm()
            }
            Assert-True ([ReceiptNativeAccess]::Probe($TemporaryPath, [ReceiptNativeAccess]::ReplacementAccess, 0, $false) -eq 0) 'Recovery handle must not obstruct an unshared replacement open before the fault.'
            # Owners normally receive implicit WRITE_DAC despite a user deny.
            # OWNER RIGHTS suppresses that grant; keep READ_CONTROL available.
            $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
                [Security.Principal.SecurityIdentifier]::new('S-1-3-4'), [Security.AccessControl.FileSystemRights]::ChangePermissions,
                [Security.AccessControl.AccessControlType]::Deny))
            $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
                [Security.Principal.WindowsIdentity]::GetCurrent().User, [Security.AccessControl.FileSystemRights]::ChangePermissions,
                [Security.AccessControl.AccessControlType]::Deny))
            Set-FixtureAcl $TemporaryPath $acl
            Assert-True ([ReceiptNativeAccess]::Probe($TemporaryPath, [ReceiptNativeAccess]::WriteDac, 7, $false) -eq 5) 'Replacement WRITE_DAC must be effectively denied with ERROR_ACCESS_DENIED (5), including owner rights.'
            Assert-True ([ReceiptNativeAccess]::Probe($TemporaryPath, ([ReceiptNativeAccess]::ReplacementAccess -bxor [ReceiptNativeAccess]::WriteDac), 0, $false) -eq 0) 'All other replacement rights and its unshared open must still succeed.'
            Assert-True ([ReceiptNativeAccess]::Probe($Path, [ReceiptNativeAccess]::DestinationAccess, 7, $false) -eq 0) 'Destination read/delete rights must remain available during the isolated WRITE_DAC fault.'
        }
    }
    try { & $script:publisher -TemporaryPath $TemporaryPath -Path $Path -BackupPath $BackupPath }
    catch { $script:nativePublicationFailure = $_.Exception.GetBaseException(); throw }
    if ($script:fault -eq 'cleanup-backup') {
        $acl = Get-Acl -LiteralPath $BackupPath
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            [Security.Principal.WindowsIdentity]::GetCurrent().User, [Security.AccessControl.FileSystemRights]::Delete,
            [Security.AccessControl.AccessControlType]::Deny))
        Set-FixtureAcl $BackupPath $acl
    }
}
try {
    New-Item -ItemType Directory -Path $fixture | Out-Null
    $manifest = [pscustomobject]@{ versionOrLabel = 'test-aaaaaaaaaaaa'; commitSha = 'a' * 40; dacpacSha256 = 'd' * 64 }
    $path = Join-Path $fixture 'deployment-state.json'
    $arguments = @{ Path = $path; Manifest = $manifest; ZipHash = 'b' * 64; Source = 'automatic' }
    Write-DeploymentState @arguments
    $bytes = [IO.File]::ReadAllBytes($path)
    Assert-True (-not ($bytes[0] -eq 0xef -and $bytes[1] -eq 0xbb -and $bytes[2] -eq 0xbf)) 'Receipt must be UTF-8 without BOM.'
    $state = Read-DeploymentState -StatePath $path
    Assert-True ($state.schemaVersion -eq 1 -and $state.commitSha -ceq $manifest.commitSha -and
        $state.versionOrLabel -ceq $manifest.versionOrLabel -and $state.dacpacSha256 -ceq $manifest.dacpacSha256 -and
        $state.deploymentZipSha256 -ceq ('b' * 64) -and $state.outcome -ceq 'success' -and
        $state.source -ceq 'automatic' -and $state.targetEnvironment -ceq 'DEVWEB') 'Initial publication must preserve schema and complete metadata.'
    Assert-True (@(Get-ChildItem $fixture -Filter '*.tmp').Count -eq 0 -and @(Get-ChildItem $fixture -Filter '*.bak').Count -eq 0) 'Initial rename consumes its temporary file.'

    $old = [IO.File]::ReadAllBytes($path)
    $manifest.versionOrLabel = 'test-éééééééééééé'
    Write-DeploymentState @arguments
    Assert-True ((Read-DeploymentState -StatePath $path).versionOrLabel -ceq $manifest.versionOrLabel) 'Replacement must preserve Unicode content.'
    Assert-True (@(Get-ChildItem $fixture -Filter '*.tmp').Count -eq 0 -and @(Get-ChildItem $fixture -Filter '*.bak').Count -eq 0) 'Successful replacement consumes temp and cleans its backup.'

    $old = [IO.File]::ReadAllBytes($path)
    $bad = [pscustomobject]@{ commitSha = 'a' * 40; dacpacSha256 = 'd' * 64 }
    $null = Get-Failure { Write-DeploymentState -Path $path -Manifest $bad -ZipHash ('b' * 64) }
    Assert-True ([Convert]::ToBase64String([IO.File]::ReadAllBytes($path)) -ceq [Convert]::ToBase64String($old)) 'Serialization/metadata failure must preserve old bytes.'
    foreach ($caseFault in @('before', '1175', '1176', '1177', 'uncertain-success')) {
        $script:fault = ''
        Write-DeploymentState @arguments
        $old = [IO.File]::ReadAllBytes($path)
        $script:fault = $caseFault
        $message = Get-Failure { Write-DeploymentState @arguments }
        Assert-True ($message -like '*Could not publish receipt*' -and $message.Contains($script:lastTemporary) -and
            $message.Contains($script:lastBackup) -and $message.Contains($path) -and $message -like '*outcome may be uncertain*') 'Failure must identify operation and every retained recovery candidate.'
        if ($caseFault -eq '1177') {
            Assert-True (-not [IO.File]::Exists($path) -and [IO.File]::Exists($script:lastTemporary)) 'Renamed-destination failure must retain complete replacement at temporary path.'
            Assert-True ([Convert]::ToBase64String([IO.File]::ReadAllBytes($script:lastBackup)) -ceq [Convert]::ToBase64String($old)) 'Renamed-destination failure must retain old complete backup.'
            [IO.File]::Move($script:lastBackup, $path)
        }
        elseif ($caseFault -eq 'uncertain-success') {
            Assert-True ([IO.File]::Exists($path) -and [IO.File]::Exists($script:lastBackup) -and -not [IO.File]::Exists($script:lastTemporary)) 'Uncertain successful rename must retain old backup and new receipt.'
        }
        else {
            Assert-True ([Convert]::ToBase64String([IO.File]::ReadAllBytes($path)) -ceq [Convert]::ToBase64String($old)) 'Pre-replacement failure must preserve exact old bytes.'
            Assert-True ([IO.File]::Exists($script:lastTemporary)) 'Complete temporary receipt must remain available after publication failure.'
        }
        $script:fault = ''
    }

    foreach ($badJson in @('{broken', '{"schemaVersion":2}', '{"schemaVersion":1,"versionOrLabel":"x"}')) {
        $badPath = Join-Path $fixture 'bad.json'
        [IO.File]::WriteAllText($badPath, $badJson)
        $null = Get-Failure { Read-DeploymentState -StatePath $badPath }
    }

    if ($IsWindows) {
        $provisioner = Split-Path -Parent $scriptPath
        . (Join-Path $provisioner 'Set-AsapHostPermissions.ps1')
        Test-HostInitializationAcls $fixture (Join-Path $provisioner 'Initialize-AsapHost.ps1')

        # Real native sharing failure: replacement cannot rename a receipt whose
        # open handle does not permit FILE_SHARE_DELETE.
        $old = [IO.File]::ReadAllBytes($path)
        $lock = [IO.FileStream]::new($path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
        try { $message = Get-Failure { Write-DeploymentState @arguments } }
        finally { $lock.Dispose() }
        Assert-True ($message -like '*Could not publish receipt*' -and [IO.File]::Exists($script:lastTemporary)) 'Native sharing failure must retain temporary receipt.'
        Assert-True ([Convert]::ToBase64String([IO.File]::ReadAllBytes($path)) -ceq [Convert]::ToBase64String($old)) 'Native sharing failure preserves old complete bytes.'

        # Exercise the commissioned receipt and configuration ACLs using the actual token.
        $aclRoot = Join-Path $fixture 'acl'
        New-Item -ItemType Directory -Path $aclRoot | Out-Null
        $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
        $other = [Security.Principal.SecurityIdentifier] 'S-1-5-19'
        $configPaths = @()
        foreach ($name in @('application.json', 'deployment.json')) {
            $configPath = Join-Path $aclRoot $name
            [IO.File]::WriteAllText($configPath, 'configuration stays read-only')
            $configPaths += $configPath
            $role = if ($name -eq 'application.json') { 'ApplicationConfig' } else { 'DeploymentConfig' }
            Set-RoleFixtureAcl $configPath $role $other $sid
        }
        Set-RoleFixtureAcl $aclRoot LegacyConfig $other $sid
        $aclPath = Join-Path $aclRoot 'deployment-state.json'
        $marker = "$aclPath.in-progress"
        $candidate = @{ Manifest = $manifest; ZipHash = 'b' * 64 }
        New-ProductionDeploymentMarker -Path $marker -Archive $candidate
        $markerText = [IO.File]::ReadAllText($marker)
        $null = Get-Failure { New-ProductionDeploymentMarker -Path $marker -Archive $candidate }
        Assert-True ([IO.File]::ReadAllText($marker) -ceq $markerText) 'Exclusive creation must preserve an existing marker under the runner ACL.'
        [IO.File]::AppendAllText($marker, ' ')
        Remove-Item -LiteralPath $marker -ErrorAction Stop
        $aclArguments = @{ Path = $aclPath; Manifest = $manifest; ZipHash = 'b' * 64 }
        Write-DeploymentState @aclArguments
        $receiptAcl = Get-Acl -LiteralPath $aclPath
        $receiptAcl.SetAccessRuleProtection($true, $true)
        Set-FixtureAcl $aclPath $receiptAcl
        $originalSddl = (Get-Acl -LiteralPath $aclPath).Sddl
        $originalDacl = (Get-Acl -LiteralPath $aclPath).GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access)
        Write-DeploymentState @aclArguments
        Assert-True ((Get-Acl -LiteralPath $aclPath).Sddl -ceq $originalSddl) 'Native replacement must preserve protected receipt DACL exactly.'
        foreach ($configPath in $configPaths) {
            $null = Get-Failure { [IO.File]::WriteAllText($configPath, 'forbidden') }
            $null = Get-Failure { [IO.File]::Delete($configPath) }
            $replacement = "$configPath.tmp"
            [IO.File]::WriteAllText($replacement, 'forbidden replacement')
            $null = Get-Failure { [IO.File]::Move($replacement, $configPath, $true) }
            [IO.File]::Delete($replacement)
            Assert-True ([IO.File]::ReadAllText($configPath) -ceq 'configuration stays read-only') 'Receipt rights must not grant write/delete/replace on protected configuration.'
        }
        # Prove plain read/write is insufficient: replacement additionally needs
        # delete permission on the receipt (no parent DeleteChild fallback).
        $deniedAcl = Get-Acl -LiteralPath $aclPath
        $deniedAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,
            [Security.AccessControl.FileSystemRights]::Delete, [Security.AccessControl.AccessControlType]::Deny))
        Set-FixtureAcl $aclPath $deniedAcl
        Assert-True ([ReceiptNativeAccess]::Probe($aclRoot, 0x40, 7, $true) -eq 5) 'Parent must not provide DeleteChild as an alternative to receipt Delete.'
        Assert-True ([ReceiptNativeAccess]::Probe($aclPath, [ReceiptNativeAccess]::Delete, 7, $false) -eq 5) 'Receipt Delete must be effectively denied with ERROR_ACCESS_DENIED (5).'
        $old = [IO.File]::ReadAllBytes($aclPath)
        $message = Get-Failure { Write-DeploymentState @aclArguments }
        Assert-True ($message -like '*Could not publish receipt*' -and [IO.File]::Exists($script:lastTemporary)) 'Native missing delete right must fail with recovery path.'
        Assert-True ($null -ne $script:nativePublicationFailure -and $script:nativePublicationFailure.HResult -eq -2147024891) 'Delete-denial failure must originate in the native publication adapter with HRESULT 0x80070005, not fixture setup.'
        Assert-True ([Convert]::ToBase64String([IO.File]::ReadAllBytes($aclPath)) -ceq [Convert]::ToBase64String($old)) 'Missing delete permission must preserve old receipt bytes.'
        Assert-True ((Read-DeploymentState -StatePath $script:lastTemporary).versionOrLabel -ceq $manifest.versionOrLabel) 'Delete-denial failure must retain a complete replacement receipt.'
        Write-Host 'Native Delete denial: receipt DELETE and parent DELETE_CHILD probes returned 5; publication HRESULT 0x80070005; old receipt and complete temporary receipt retained.'

        # Persist clears modification flags. Rehydrate the saved DACL so this
        # write actually removes the denial instead of reusing $receiptAcl.
        $restoredAcl = [Security.AccessControl.FileSecurity]::new()
        $restoredAcl.SetSecurityDescriptorSddlForm($originalDacl, [Security.AccessControl.AccessControlSections]::Access)
        Set-FixtureAcl $aclPath $restoredAcl
        Assert-True ((Get-Acl -LiteralPath $aclPath).GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access) -ceq $originalDacl) 'Destination DACL must read back exactly after removing Delete denial.'
        Assert-True ([ReceiptNativeAccess]::Probe($aclPath, [ReceiptNativeAccess]::DestinationAccess, 7, $false) -eq 0) 'Restored destination must again grant native read/delete access.'
        $manifest.versionOrLabel = 'test-restored-control'
        Write-DeploymentState @aclArguments
        Assert-True ((Read-DeploymentState -StatePath $aclPath).versionOrLabel -ceq $manifest.versionOrLabel -and
            -not [IO.File]::Exists($script:lastTemporary) -and -not [IO.File]::Exists($script:lastBackup)) 'Control publication after DACL restoration must succeed and clean its own siblings.'
        Assert-True ((Get-Acl -LiteralPath $aclPath).Sddl -ceq $originalSddl) 'Control publication must preserve the restored protected receipt DACL.'
        Write-Host 'Destination DACL restored and read back exactly; native read/delete probe returned 0; control publication and sibling cleanup succeeded.'

        $old = [IO.File]::ReadAllBytes($aclPath)
        $manifest.versionOrLabel = 'test-isolated-write-dac'
        $script:fault = 'no-write-dac'
        try { $message = Get-Failure { Write-DeploymentState @aclArguments } }
        finally { $script:fault = '' }
        Assert-True ($message -like '*Could not publish receipt*' -and $message.Contains($script:lastTemporary) -and
            $message.Contains($script:lastBackup) -and $message.Contains($aclPath) -and [IO.File]::Exists($script:lastTemporary)) 'Native missing replacement WRITE_DAC must fail and identify retained recovery candidates.'
        Assert-True ($null -ne $script:nativePublicationFailure -and $script:nativePublicationFailure.HResult -eq -2147024891) 'WRITE_DAC failure must originate in the native publication adapter with HRESULT 0x80070005, not fixture setup or a sharing violation.'
        Assert-True ([Convert]::ToBase64String([IO.File]::ReadAllBytes($aclPath)) -ceq [Convert]::ToBase64String($old)) 'Isolated WRITE_DAC failure must preserve exact old receipt bytes.'
        Assert-True ((Read-DeploymentState -StatePath $script:lastTemporary).versionOrLabel -ceq $manifest.versionOrLabel -and
            -not [IO.File]::Exists($script:lastBackup)) 'Isolated WRITE_DAC failure must retain a complete new temporary receipt without renaming the destination.'
        Assert-True ((Get-Acl -LiteralPath $aclPath).Sddl -ceq $originalSddl) 'WRITE_DAC failure must leave the destination protected DACL unchanged.'
        Write-Host 'Native WRITE_DAC denial with OWNER RIGHTS: WRITE_DAC probe returned 5; other replacement rights (unshared) and destination read/delete probes returned 0; publication HRESULT 0x80070005; both receipts retained.'

        # Paired native control: identical files, paths, and recovery handle;
        # restore only the temporary DACL, then retry the real adapter.
        $replacementBytes = [IO.File]::ReadAllBytes($script:lastTemporary)
        [ReceiptNativeAccess]::RestoreDacl($script:daclRecovery.Handle, $script:daclRecovery.Descriptor)
        $savedAcl = [Security.AccessControl.FileSecurity]::new()
        $savedAcl.SetSecurityDescriptorBinaryForm($script:daclRecovery.Descriptor)
        Assert-True ((Get-Acl -LiteralPath $script:lastTemporary).GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access) -ceq
            $savedAcl.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access)) 'Replacement DACL must read back exactly after handle-based restoration.'
        Assert-True ([ReceiptNativeAccess]::Probe($script:lastTemporary, [ReceiptNativeAccess]::ReplacementAccess, 0, $false) -eq 0) 'Restored replacement must grant every native replacement right with the same recovery handle open.'
        & $script:publisher -TemporaryPath $script:lastTemporary -Path $aclPath -BackupPath $script:lastBackup
        Assert-True ([Convert]::ToBase64String([IO.File]::ReadAllBytes($aclPath)) -ceq [Convert]::ToBase64String($replacementBytes) -and
            [Convert]::ToBase64String([IO.File]::ReadAllBytes($script:lastBackup)) -ceq [Convert]::ToBase64String($old) -and
            -not [IO.File]::Exists($script:lastTemporary)) 'Same-files retry must publish successfully after restoring only replacement WRITE_DAC.'
        [IO.File]::Delete($script:lastBackup)
        Write-Host 'WRITE_DAC paired control: restored replacement DACL read back exactly; unshared full-rights probe returned 0; same-files native retry succeeded.'

        $script:fault = 'cleanup-backup'
        $cleanupWarnings = @()
        Write-DeploymentState @aclArguments -WarningVariable cleanupWarnings -WarningAction SilentlyContinue
        $script:fault = ''
        Assert-True ($cleanupWarnings.Count -eq 1 -and $cleanupWarnings[0].ToString().Contains($script:lastBackup) -and
            [IO.File]::Exists($script:lastBackup) -and [IO.File]::Exists($aclPath)) 'Confirmed publication with failed backup cleanup must retain the backup and diagnose its path.'
        foreach ($role in @('Logs', 'Keys', 'Capture')) {
            $directory = Join-Path $fixture $role
            [void] [IO.Directory]::CreateDirectory($directory)
            Set-RoleFixtureAcl $directory $role $sid $other
            $original = Join-Path $directory 'file.tmp'
            $rotated = Join-Path $directory 'file.archive'
            [IO.File]::WriteAllText($original, 'fixture data')
            [IO.File]::Move($original, $rotated)
            [IO.File]::AppendAllText($rotated, ' updated')
            Assert-True ([IO.File]::ReadAllText($rotated) -ceq 'fixture data updated') "$role file operations must succeed as runtime."
            [IO.File]::Delete($rotated)
        }
        Write-Host 'Native Windows marker, receipt replacement, protected configuration, and runtime file operations passed.'
    }
    else { Write-Host 'Windows ACL/sharing fixtures require native Windows; not covered by this platform.' }
    Write-Host 'Deployment receipt creation, replacement, encoding, failure and recovery-retention fixtures passed.'
}
finally {
    $resolvedFixture = [IO.Path]::GetFullPath($fixture)
    $tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
    if (-not $resolvedFixture.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -or
        [IO.Path]::GetFileName($resolvedFixture) -cnotmatch '^asap-receipt-test-[0-9a-f]{32}$') { throw 'Unexpected fixture cleanup path.' }
    $cleanupFailures = [Collections.Generic.List[string]]::new()
    if ($null -ne $script:daclRecovery) {
        # This preauthorized handle can restore WRITE_DAC even when OWNER RIGHTS
        # denies reopening the file. Run this independently of all assertions.
        try { [ReceiptNativeAccess]::RestoreDacl($script:daclRecovery.Handle, $script:daclRecovery.Descriptor) }
        catch { $cleanupFailures.Add("Handle-based DACL restoration: $($_.Exception.Message)") }
        finally { $script:daclRecovery.Handle.Dispose() }
    }
    foreach ($recovery in $roleFixtureRecovery) {
        try { [ReceiptNativeAccess]::RestoreDacl($recovery.Handle, $recovery.Descriptor) }
        catch { $cleanupFailures.Add("Role fixture DACL restoration: $($_.Exception.Message)") }
        finally { $recovery.Handle.Dispose() }
    }
    if ($IsWindows -and (Test-Path -LiteralPath $resolvedFixture)) {
        # Restore only disposable fixture ACLs so failure cases cannot obstruct
        # independent cleanup. No application/host ACL is ever touched.
        $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
        foreach ($item in @(Get-Item -LiteralPath $resolvedFixture) + @(Get-ChildItem -LiteralPath $resolvedFixture -Recurse -Force)) {
            try {
                $security = Get-Acl -LiteralPath $item.FullName
                $security.SetAccessRuleProtection($true, $false)
                $security.PurgeAccessRules($sid)
                $security.PurgeAccessRules([Security.Principal.SecurityIdentifier]::new('S-1-3-4'))
                $security.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, [Security.AccessControl.FileSystemRights]::FullControl, [Security.AccessControl.AccessControlType]::Allow))
                Set-FixtureAcl $item.FullName $security
            }
            catch { $cleanupFailures.Add("ACL cleanup at '$($item.FullName)': $($_.Exception.Message)") }
        }
    }
    try { if (Test-Path -LiteralPath $resolvedFixture) { Remove-Item -LiteralPath $resolvedFixture -Recurse -Force } }
    catch { $cleanupFailures.Add("File cleanup: $($_.Exception.Message)") }
    if (Test-Path -LiteralPath $resolvedFixture) { $cleanupFailures.Add("Fixture remains at '$resolvedFixture'.") }
    if ($cleanupFailures.Count) { throw ($cleanupFailures -join [Environment]::NewLine) }
    Write-Host 'Independent fixture DACL restoration and file cleanup succeeded.'
}
