using namespace System.Security.AccessControl
using namespace System.Security.Principal

. (Join-Path $PSScriptRoot 'Test-AsapHostAccess.ps1')

function Get-AsapAclPath {
    param([string] $Path, [switch] $File)

    if ($Path -notmatch '^[A-Za-z]:[\\/]' -or $Path.Substring(2) -match '[:*?"<>|\x00-\x1f]' -or
        $Path.TrimEnd('/', '\') -match '[. ]([\\/]|$)') {
        throw "Use a fully qualified local path for ACL provisioning. Invalid path '$Path'."
    }

    $fullPath = [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($Path))
    $parents = [Collections.Generic.Stack[string]]::new()
    for ($current = $fullPath; $current; $current = [IO.Path]::GetDirectoryName($current)) {
        $parents.Push($current)
    }
    foreach ($current in $parents) {
        try { $attributes = [IO.File]::GetAttributes($current) }
        catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { break }
        if ($attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "Remove the reparse point at '$current' before provisioning ACLs."
        }
        if ([Asap.HostAccess]::PhysicalPath($current) -ne $current) {
            throw "Use the physical path for '$current' to provision ACLs."
        }
        $isDirectory = ($attributes -band [IO.FileAttributes]::Directory) -ne 0
        if ($isDirectory -eq ($File -and $current -eq $fullPath)) {
            throw "Unexpected filesystem object at '$current'. Check the standard ASAP layout."
        }
    }
    return $fullPath
}

function Get-AsapAclRoot {
    param([string] $Path, [SecurityIdentifier] $RuntimeSid)

    $root = Get-AsapAclPath $Path
    $commonData = [Environment]::GetFolderPath('CommonApplicationData')
    $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($root))
    if ([IO.Path]::GetDirectoryName($root) -ne $commonData -or
        $drive.DriveType -ne [IO.DriveType]::Fixed -or $drive.DriveFormat -ne 'NTFS') {
        throw "Use an ASAP application directory directly under '$commonData' on local NTFS. Invalid root '$root'."
    }

    $descriptor = (Get-Acl -LiteralPath $commonData).GetSecurityDescriptorBinaryForm()
    $access = [Asap.HostAccess]::Granted($descriptor, $RuntimeSid.Value, @('S-1-5-32-568'))
    if ($access -band [int] [FileSystemRights]'DeleteSubdirectoriesAndFiles, ChangePermissions, TakeOwnership') {
        throw "Remove the runtime account's delete-child or security control access to '$commonData' before provisioning."
    }

    return $root
}

function Get-AsapAclInventory {
    param([string] $Directory, [string[]] $RootDirectoryNames)

    foreach ($item in Get-ChildItem -LiteralPath $Directory -Force) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint -or $item.LinkType -eq 'HardLink') {
            throw "Remove or replace the reparse point or hard link at '$($item.FullName)' before provisioning ACLs."
        }
        if ($RootDirectoryNames -and ($item.Name -notin $RootDirectoryNames -or $item -isnot [IO.DirectoryInfo])) {
            throw "Unexpected path '$($item.FullName)'. ACL provisioning requires the standard ASAP layout."
        }
        $item
        if ($item -is [IO.DirectoryInfo]) {
            Get-AsapAclInventory $item.FullName
        }
    }
}

function Assert-AsapAclSetting {
    param([string] $Setting, [string] $Configured, [string] $Expected, [switch] $File)

    $path = $Configured.Replace('/', '\')
    if (-not $File) { $path = $path.TrimEnd('\') }
    if ($path -ne $Expected) {
        throw "$Setting must be '$Expected' to provision ACLs on the standard ASAP layout."
    }
}

function Initialize-AsapHostPermissions {
    param([string] $Root, [SecurityIdentifier] $RuntimeSid, [IO.FileSystemInfo[]] $Existing, [bool] $IncludeCapture)

    $rights = Get-AsapRuntimeDirectoryRights
    if (-not $IncludeCapture) { $rights.Remove('EmailCapture') }
    $inherit = [InheritanceFlags]'ContainerInherit, ObjectInherit'
    $managedPaths = @(foreach ($entry in $rights.GetEnumerator()) {
        $path = if ($entry.Key -eq '.') { $Root } else { Join-Path $Root $entry.Key }
        $directory = [IO.Directory]::CreateDirectory($path)
        try {
            $acl = [DirectorySecurity]::new()
            # OWNER RIGHTS suppresses implicit permission changes without changing ownership.
            $acl.SetSecurityDescriptorSddlForm('D:P(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;OICI;RC;;;OW)', [AccessControlSections]::Access)
            if ($entry.Value) {
                $flags = if ($entry.Key -eq '.') { [InheritanceFlags]::None } else { $inherit }
                $acl.AddAccessRule([FileSystemAccessRule]::new($RuntimeSid, $entry.Value, $flags, 'None', 'Allow'))
            }
            [IO.FileSystemAclExtensions]::SetAccessControl($directory, $acl)
        }
        catch { throw "Could not apply the ASAP directory ACL at '$path'. $($_.Exception.Message)" }
        $runtime = if ($entry.Value) { [string] $entry.Value } else { 'no data access' }
        Write-Host "Applied Administrators and SYSTEM Full Control and runtime $runtime to '$path'."
        $path
    })

    foreach ($item in $Existing) {
        if ($item.FullName -in $managedPaths) { continue }
        try {
            $acl = if ($item -is [IO.DirectoryInfo]) { [DirectorySecurity]::new() } else { [FileSecurity]::new() }
            $acl.SetAccessRuleProtection($false, $false)
            [IO.FileSystemAclExtensions]::SetAccessControl($item, $acl)
        }
        catch { throw "Could not restore ACL inheritance at '$($item.FullName)'. Review the permissions on this path. $($_.Exception.Message)" }
    }

    foreach ($name in @('Staging', 'Backups')) {
        $path = Join-Path $Root "Deployment\$name"
        if (-not ($Existing | Where-Object FullName -eq $path)) {
            [void] [IO.Directory]::CreateDirectory($path)
        }
    }
}
