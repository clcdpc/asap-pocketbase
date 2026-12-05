using namespace System.Security.AccessControl
using namespace System.Security.Principal

. (Join-Path $PSScriptRoot 'Test-AsapHostAccess.ps1')

function Resolve-AsapServiceSid {
    param([string] $Identity, [string] $Parameter)

    if ([string]::IsNullOrWhiteSpace($Identity)) { throw "$Parameter requires a Windows service account name." }
    try { $sid = [Asap.HostAccess]::ServiceSid($Identity) }
    catch { throw "Cannot resolve $Parameter '$Identity' as a Windows service account. $($_.Exception.GetBaseException().Message)" }

    $adminOnly = [FileSecurity]::new()
    $adminOnly.SetSecurityDescriptorSddlForm('O:BAG:SYD:(A;;FA;;;BA)(A;;FA;;;SY)')
    if ([Asap.HostAccess]::Granted($adminOnly.GetSecurityDescriptorBinaryForm(), $sid.Value, @()) -band
        [int] [FileSystemRights]::ChangePermissions) {
        throw "$Parameter '$Identity' must use a non-administrator service account."
    }
    return $sid
}

function Get-AsapAclPath {
    param([string] $Path, [switch] $File)

    if ($Path -notmatch '^[A-Za-z]:[\\/]' -or $Path.Substring(2) -match '[:*?"<>|\x00-\x1f]' -or
        $Path.TrimEnd('/', '\') -match '[. ]([\\/]|$)') {
        throw "Use a fully qualified, local path for ACL provisioning. Invalid path '$Path'."
    }
    $fullPath = [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($Path))
    $parents = [Collections.Generic.Stack[string]]::new()
    for ($current = $fullPath; $current; $current = [IO.Path]::GetDirectoryName($current)) { $parents.Push($current) }
    foreach ($current in $parents) {
        try { $attributes = [IO.File]::GetAttributes($current) }
        catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { break }

        if ($attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "ACL provisioning requires physical paths. Remove the reparse point from '$current'."
        }
        if ([Asap.HostAccess]::PhysicalPath($current) -ne $current) {
            throw "Use the physical local filesystem path for '$current' to provision ACLs."
        }
        $directory = ($attributes -band [IO.FileAttributes]::Directory) -ne 0
        if ($directory -eq ($File -and $current -eq $fullPath)) { throw "Unexpected filesystem object at '$current'." }
        if (-not $directory -and (Get-Item -LiteralPath $current -Force).LinkType -eq 'HardLink') {
            throw "ACL provisioning cannot modify a hard-linked file at '$current'."
        }
    }
    return $fullPath
}

function Get-AsapAclRule {
    param([SecurityIdentifier] $Sid, [FileSystemRights] $Rights,
        [InheritanceFlags] $Inheritance = 'None', [PropagationFlags] $Propagation = 'None')

    [FileSystemAccessRule]::new($Sid, $Rights, $Inheritance, $Propagation, [AccessControlType]::Allow)
}

function Get-AsapAclRules {
    param([string] $Role, [SecurityIdentifier] $RuntimeSid, [SecurityIdentifier] $DeploySid)

    $tree = [InheritanceFlags]'ContainerInherit, ObjectInherit'
    $inheritance = if ($Role -in @('ApplicationConfig', 'DeploymentConfig', 'Receipt')) { 'None' } else { $tree }
    Get-AsapAclRule 'S-1-5-32-544' FullControl $inheritance
    Get-AsapAclRule 'S-1-5-18' FullControl $inheritance
    # Owners of existing service-created files must not retain implicit WRITE_DAC.
    Get-AsapAclRule 'S-1-3-4' ReadPermissions $inheritance

    $traverse = [FileSystemRights]'Traverse, ReadAttributes'
    switch ($Role) {
        'Root' {
            Get-AsapAclRule $RuntimeSid ReadAndExecute
            Get-AsapAclRule $DeploySid ReadAndExecute
        }
        { $_ -in @('Config', 'LegacyConfig') } {
            Get-AsapAclRule $RuntimeSid $traverse
            Get-AsapAclRule $DeploySid ReadAndExecute
        }
        { $_ -in @('Deployment', 'LegacyConfig') } {
            Get-AsapAclRule $DeploySid 'ReadAndExecute, CreateFiles'
            # Only the creator can write new files here. Admin-created config and
            # certificate-helper temporary files stay outside the runner grant.
            Get-AsapAclRule 'S-1-3-0' 'Read, Write, Delete, ChangePermissions' ObjectInherit InheritOnly
        }
        'ApplicationConfig' {
            Get-AsapAclRule $RuntimeSid Read
            Get-AsapAclRule $DeploySid Read
        }
        'DeploymentConfig' { Get-AsapAclRule $DeploySid Read }
        'Receipt' { Get-AsapAclRule $DeploySid 'Read, Write, Delete, ChangePermissions' }
        'Web' { Get-AsapAclRule $RuntimeSid ReadAndExecute $tree }
        { $_ -in @('Keys', 'Logs') } {
            Get-AsapAclRule $DeploySid ReadAndExecute ContainerInherit
            Get-AsapAclRule $DeploySid Read ObjectInherit InheritOnly
        }
        'Capture' { Get-AsapAclRule $DeploySid $traverse }
        'EvidenceDirectory' { Get-AsapAclRule $DeploySid ReadAndExecute }
    }

    $writer = switch ($Role) {
        { $_ -in @('Web', 'Staging', 'Backups') } { $DeploySid }
        { $_ -in @('Keys', 'Logs', 'Capture') } { $RuntimeSid }
    }
    if ($writer) {
        Get-AsapAclRule $writer ([FileSystemRights]::Modify -bxor [FileSystemRights]::Delete)
        Get-AsapAclRule $writer Modify $tree InheritOnly
    }
}

function Get-AsapUpdatedAcl {
    param([string] $Path, [string] $Role, [hashtable] $Principals)

    $acl = Get-Acl -LiteralPath $Path
    $before = $acl.GetSecurityDescriptorSddlForm([AccessControlSections]::Access)
    if (-not $acl.AreAccessRulesCanonical) { throw "Review the noncanonical ACL at '$Path' before provisioning." }

    $explicit = $acl.GetAccessRules($true, $false, [SecurityIdentifier])
    $inherited = $acl.GetAccessRules($false, $true, [SecurityIdentifier])
    $acl.SetAccessRuleProtection([bool] $Role, $false)
    foreach ($rule in $explicit) {
        $sid = $rule.IdentityReference.Value
        if ($sid -in @('S-1-5-32-544', 'S-1-5-18', $Principals.Operator.Value)) {
            if ($rule.AccessControlType -eq 'Deny') { throw "Review the administrator or SYSTEM deny entry at '$Path' ($sid)." }
            continue
        }
        if ($sid -notin @($Principals.Runtime.Value, $Principals.Deployment.Value, 'S-1-1-0', 'S-1-5-11',
                'S-1-5-4', 'S-1-5-17', 'S-1-5-32-545', 'S-1-5-32-546', 'S-1-5-32-568', 'S-1-3-0', 'S-1-3-4') -and
            $sid -notmatch '^S-1-5-(82-|21-(?:\d+-){3}51[34]$)') {
            throw "Review the existing ACL entry for $sid at '$Path'. Remove it or reconcile this custom ACL before rerunning."
        }
        $acl.RemoveAccessRuleSpecific($rule)
    }
    if ($Role) {
        # Retain a grant already made to the commissioning operator.
        foreach ($rule in $inherited) {
            if ($rule.IdentityReference -eq $Principals.Operator -and $rule.AccessControlType -eq 'Allow') {
                $acl.AddAccessRule((Get-AsapAclRule $Principals.Operator $rule.FileSystemRights $rule.InheritanceFlags $rule.PropagationFlags))
            }
        }
        foreach ($rule in Get-AsapAclRules $Role $Principals.Runtime $Principals.Deployment) { $acl.AddAccessRule($rule) }
    }
    if ($before -cne $acl.GetSecurityDescriptorSddlForm([AccessControlSections]::Access)) { return $acl }
}

function Set-AsapPathAcl {
    param([string] $Path, [string] $Role, [hashtable] $Principals)

    try {
        $acl = Get-AsapUpdatedAcl $Path $Role $Principals
        if ($acl) {
            $item = Get-Item -LiteralPath $Path -Force
            $null = Get-AsapAclPath $Path -File:(-not $item.PSIsContainer)
            [IO.FileSystemAclExtensions]::SetAccessControl($item, $acl)
        }
    }
    catch { throw "Could not provision the ASAP ACL on '$Path'. $($_.Exception.Message)" }
}

function Get-AsapAclLayout {
    param([string] $HostRoot, [string] $DeploymentRoot, [hashtable] $Paths)

    $config = Join-Path $HostRoot 'Config'
    $canonical = Join-Path $HostRoot 'Deployment'
    $layout = @{}
    $layout[$HostRoot] = 'Root'
    $layout[$config] = if ($DeploymentRoot -eq $config) { 'LegacyConfig' } else { 'Config' }
    if ($DeploymentRoot -eq $canonical) { $layout[$canonical] = 'Deployment' }
    elseif ([IO.Directory]::Exists($canonical)) { $layout[$canonical] = 'EvidenceDirectory' }

    foreach ($entry in $Paths.GetEnumerator()) {
        $role = $entry.Key
        if (-not $entry.Value) { throw "The commissioned $role directory path is missing." }
        $path = Get-AsapAclPath $entry.Value
        $parent = [IO.Path]::GetDirectoryName($path)
        if ($layout.ContainsKey($path)) { throw "Overlapping ASAP $role directory '$path'." }
        if ($parent -ne $HostRoot -and -not ($role -in @('Staging', 'Backups') -and $parent -eq $DeploymentRoot -and $parent -eq $canonical)) {
            if ($role -ne 'Web') { throw "$role must be in its own directory under the commissioned ASAP root. Invalid path '$path'." }
            Assert-AsapDirectorySeparation $path @($HostRoot)
            # Existing DEVWEB uses a separate IIS physical directory. Require
            # evidence of the installed ASAP payload before touching its ACL.
            foreach ($name in @('Asap.Web.dll', 'web.config')) {
                $payload = Get-AsapAclPath (Join-Path $path $name) -File
                if (-not [IO.File]::Exists($payload)) { throw "External IIS path '$path' must contain the commissioned ASAP web payload." }
            }
        }
        $layout[$path] = $role
    }

    # Discovery inspects both layouts even when only one contains deployment.json.
    $inactiveStorage = if ($DeploymentRoot -eq $canonical) { $HostRoot } else { $canonical }
    foreach ($name in @('Staging', 'Backups')) {
        $path = Join-Path $inactiveStorage $name
        if ($layout.ContainsKey($path)) { throw "'$path' is reserved for evidence discovery in the inactive deployment layout." }
        if ([IO.Directory]::Exists($path)) { $layout[$path] = 'EvidenceDirectory' }
    }
    foreach ($name in @('Application', 'Keys')) {
        $path = Join-Path $HostRoot $name
        if (-not $layout.ContainsKey($path) -and [IO.Directory]::Exists($path) -and
            -not (Test-AsapDirectoryEvidence $path '*')) { $layout[$path] = 'Dormant' }
    }
    return $layout
}

function Get-AsapAclInventory {
    param([IO.DirectoryInfo] $Directory, [hashtable] $Layout, [string] $DeploymentRoot, [string] $ApplicationConfig)

    foreach ($item in Get-ChildItem -LiteralPath $Directory.FullName -Force) {
        $path = $item.FullName
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint -or $item.LinkType -eq 'HardLink') {
            throw "ACL provisioning cannot traverse a reparse point or hard link at '$path'."
        }
        $role = $Layout[$path]
        if ($Layout[$Directory.FullName] -eq 'Root' -and -not $role) {
            throw "Unexpected path '$path' at the ASAP host root. Verify the commissioned paths before provisioning."
        }
        if ($path -eq $ApplicationConfig) { $role = 'ApplicationConfig' }
        if ($Directory.FullName -eq $DeploymentRoot) {
            if ($item.Name -eq 'deployment.json') { $role = 'DeploymentConfig' }
            elseif ($item.Name -match '^deployment-state\.json(?:\.in-progress|\.[0-9a-f]{32}\.(tmp|bak))?$') { $role = 'Receipt' }
        }
        if ($role -in @('ApplicationConfig', 'DeploymentConfig', 'Receipt') -and $item.PSIsContainer) {
            throw "Expected a regular file at '$path'."
        }
        [pscustomobject]@{ Path = $path; Role = $role }
        if ($item.PSIsContainer) { Get-AsapAclInventory $item $Layout $DeploymentRoot $ApplicationConfig }
    }
}

function Initialize-AsapHostPermissions {
    param([string] $HostRoot, [string] $DeploymentRoot, [hashtable] $Paths, [hashtable] $Principals)

    $layout = Get-AsapAclLayout $HostRoot $DeploymentRoot $Paths
    $web = Get-AsapAclPath $Paths.Web
    $roots = @($HostRoot)
    if ([IO.Path]::GetDirectoryName($web) -ne $HostRoot) { $roots += $web }
    foreach ($root in $roots) {
        $parent = [IO.Path]::GetDirectoryName($root)
        $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($root))
        if (-not $parent -or -not [IO.Directory]::Exists($parent) -or
            $drive.DriveType -ne [IO.DriveType]::Fixed -or $drive.DriveFormat -ne 'NTFS') {
            throw "ACL provisioning requires an ASAP directory with an existing parent on local NTFS. Invalid root '$root'."
        }
        $descriptor = (Get-Acl -LiteralPath $parent).GetSecurityDescriptorBinaryForm()
        foreach ($sid in @($Principals.Runtime, $Principals.Deployment)) {
            $groups = @()
            if ($sid -eq $Principals.Runtime) { $groups += 'S-1-5-32-568' }
            if ([Asap.HostAccess]::Granted($descriptor, $sid.Value, $groups) -band 0xC0040) {
                throw "Remove delete-child or ACL/owner access for $sid on parent '$parent' before provisioning '$root'."
            }
        }
    }

    $legacyCapture = Get-AsapAclPath (Join-Path $web '.artifacts/dev-email')
    if (Test-AsapDirectoryEvidence $legacyCapture '*') {
        throw "Preserve and move the legacy captured email out of '$legacyCapture' before provisioning the IIS directory."
    }

    $appConfig = Join-Path $HostRoot 'Config/application.json'
    $existing = @(foreach ($root in $roots) {
        if ([IO.Directory]::Exists($root)) {
            [pscustomobject]@{ Path = $root; Role = $layout[$root] }
            Get-AsapAclInventory (Get-Item -LiteralPath $root -Force) $layout $DeploymentRoot $appConfig
        }
    })
    foreach ($entry in $existing) { $null = Get-AsapUpdatedAcl $entry.Path $entry.Role $Principals }

    foreach ($path in ($layout.Keys | Sort-Object Length)) {
        if (-not [IO.Directory]::Exists($path)) {
            [void] [IO.Directory]::CreateDirectory($path)
            Write-Host "Created ASAP-owned directory: $path"
        }
    }
    foreach ($entry in $existing | Where-Object { $_.Role -in @('ApplicationConfig', 'DeploymentConfig', 'Receipt') }) {
        Set-AsapPathAcl $entry.Path $entry.Role $Principals
    }
    foreach ($path in ($layout.Keys | Sort-Object Length -Descending)) {
        $role = $layout[$path]
        Set-AsapPathAcl $path $role $Principals
        $grants = foreach ($rule in Get-AsapAclRules $role $Principals.Runtime $Principals.Deployment) {
            $label = if ($rule.IdentityReference -eq $Principals.Runtime) { 'runtime' }
                elseif ($rule.IdentityReference -eq $Principals.Deployment) { 'deployment' }
            if ($label) {
                $suffix = if ($rule.InheritanceFlags) { ' (inheritable)' } else { '' }
                "$label $($rule.FileSystemRights)$suffix"
            }
        }
        $summary = if ($grants) { $grants -join '; ' } else { 'Administrators and SYSTEM' }
        Write-Host "Applied $role permissions to '$path' ($summary)."
    }
    foreach ($entry in $existing | Where-Object { -not $_.Role }) { Set-AsapPathAcl $entry.Path '' $Principals }
}
