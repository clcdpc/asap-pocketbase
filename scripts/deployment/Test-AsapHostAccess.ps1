using namespace System.Security.AccessControl
using namespace System.Security.Principal

# Windows Authz expands domain and local groups for the two commissioned accounts.
# Include the extra SIDs IIS assigns to its worker token when checking the runtime.
if (-not ('Asap.HostAccess' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace Asap {
    public static class HostAccess {
        [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
        private static extern bool LookupAccountName(string system, string account, byte[] sid,
            ref uint sidSize, StringBuilder domain, ref uint domainSize, out uint use);
        [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
        private static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security,
            uint disposition, uint flags, IntPtr template);
        [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
        private static extern uint GetFinalPathNameByHandle(SafeFileHandle file, StringBuilder path, uint capacity, uint flags);

        public static string PhysicalPath(string path) {
            // Open the entry itself, including directories, without following a final reparse point.
            using var file = CreateFile(path, 0, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
            Check(!file.IsInvalid);
            var expanded = new StringBuilder(32768);
            uint length = GetFinalPathNameByHandle(file, expanded, (uint)expanded.Capacity, 0);
            Check(length != 0);
            string result = expanded.ToString();
            return result.StartsWith(@"\\?\") ? result.Substring(4) : result;
        }

        public static SecurityIdentifier ServiceSid(string account) {
            uint sidSize = 0, domainSize = 0;
            LookupAccountName(null, account, null, ref sidSize, null, ref domainSize, out _);
            if (Marshal.GetLastWin32Error() != 122) { throw new Win32Exception(Marshal.GetLastWin32Error()); }
            var sid = new byte[sidSize];
            Check(LookupAccountName(null, account, sid, ref sidSize, new StringBuilder((int)domainSize),
                ref domainSize, out uint use));
            var result = new SecurityIdentifier(sid, 0);
            // User, managed service account, or a Windows service/app-pool identity.
            bool virtualAccount = result.Value.Split('-').Length == 9 &&
                (result.Value.StartsWith("S-1-5-80-") || result.Value.StartsWith("S-1-5-82-"));
            if (use != 1 && use != 9 && result.Value != "S-1-5-18" && result.Value != "S-1-5-19" && result.Value != "S-1-5-20" && !virtualAccount) {
                throw new ArgumentException("Specify a service account, not a group.");
            }
            return result;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct Request {
            public uint Desired;
            public IntPtr Self, Objects;
            public uint Count;
            public IntPtr Arguments;
        }
        [StructLayout(LayoutKind.Sequential)]
        private struct Reply {
            public uint Count;
            public IntPtr Granted, Audit, Error;
        }
        [StructLayout(LayoutKind.Sequential)]
        private struct Group { public IntPtr Sid; public uint Attributes; }

        [DllImport("authz.dll", SetLastError=true, CharSet=CharSet.Unicode)]
        private static extern bool AuthzInitializeResourceManager(uint flags, IntPtr check, IntPtr compute,
            IntPtr free, string name, out IntPtr manager);
        [DllImport("authz.dll", SetLastError=true)]
        private static extern bool AuthzInitializeContextFromSid(uint flags, byte[] sid, IntPtr manager,
            IntPtr expiration, long id, IntPtr args, out IntPtr context);
        [DllImport("authz.dll", SetLastError=true)]
        private static extern bool AuthzAddSidsToContext(IntPtr context, Group[] groups, uint count,
            IntPtr restricted, uint restrictedCount, out IntPtr result);
        [DllImport("authz.dll", SetLastError=true)]
        private static extern bool AuthzAccessCheck(uint flags, IntPtr context, ref Request request, IntPtr audit,
            byte[] descriptor, IntPtr additional, uint count, ref Reply reply, IntPtr results);
        [DllImport("authz.dll")] private static extern bool AuthzFreeContext(IntPtr context);
        [DllImport("authz.dll")] private static extern bool AuthzFreeResourceManager(IntPtr manager);

        [StructLayout(LayoutKind.Sequential)]
        private struct GenericMapping { public uint Read, Write, Execute, All; }

        [DllImport("advapi32.dll", SetLastError=true)]
        private static extern bool CreatePrivateObjectSecurityEx(byte[] parent, byte[] creator, out IntPtr descriptor,
            IntPtr objectType, bool container, uint flags, IntPtr token, ref GenericMapping mapping);
        [DllImport("advapi32.dll")]
        private static extern uint GetSecurityDescriptorLength(IntPtr descriptor);
        [DllImport("advapi32.dll")]
        private static extern bool DestroyPrivateObjectSecurity(ref IntPtr descriptor);

        private static byte[] SidBytes(string value) {
            var sid = new SecurityIdentifier(value);
            var bytes = new byte[sid.BinaryLength];
            sid.GetBinaryForm(bytes, 0);
            return bytes;
        }
        private static void Check(bool success) {
            if (!success) { throw new Win32Exception(Marshal.GetLastWin32Error()); }
        }

        public static int GrantedOnNewFile(byte[] parent, string sid, string[] extraGroups) {
            // Compute inherited file access in memory so commissioning does not create a probe file.
            var creator = new RawSecurityDescriptor(ControlFlags.DiscretionaryAclPresent,
                new SecurityIdentifier(sid), null, null, new RawAcl(2, 0));
            var creatorBytes = new byte[creator.BinaryLength];
            creator.GetBinaryForm(creatorBytes, 0);
            var mapping = new GenericMapping { Read = 0x120089, Write = 0x120116, Execute = 0x1200a0, All = 0x1f01ff };
            const uint inheritWithoutToken = 0x59; // Inherit the DACL, skip token checks, and use the parent group.
            Check(CreatePrivateObjectSecurityEx(parent, creatorBytes, out var descriptor, IntPtr.Zero,
                false, inheritWithoutToken, IntPtr.Zero, ref mapping));
            try {
                var bytes = new byte[GetSecurityDescriptorLength(descriptor)];
                Marshal.Copy(descriptor, bytes, 0, bytes.Length);
                return Granted(bytes, sid, extraGroups);
            } finally {
                DestroyPrivateObjectSecurity(ref descriptor);
            }
        }

        public static int Granted(byte[] descriptor, string sid, string[] extraGroups) {
            IntPtr manager = IntPtr.Zero, context = IntPtr.Zero, worker = IntPtr.Zero;
            var groups = new Group[extraGroups.Length];
            var result = Marshal.AllocHGlobal(8);
            try {
                Check(AuthzInitializeResourceManager(1, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, null, out manager));
                Check(AuthzInitializeContextFromSid(0, SidBytes(sid), manager, IntPtr.Zero, 0, IntPtr.Zero, out context));
                for (int i = 0; i < groups.Length; i++) {
                    var bytes = SidBytes(extraGroups[i]);
                    groups[i].Sid = Marshal.AllocHGlobal(bytes.Length);
                    Marshal.Copy(bytes, 0, groups[i].Sid, bytes.Length);
                    groups[i].Attributes = 7;
                }
                if (groups.Length > 0) {
                    Check(AuthzAddSidsToContext(context, groups, (uint)groups.Length, IntPtr.Zero, 0, out worker));
                }
                var request = new Request { Desired = 0x02000000 }; // MAXIMUM_ALLOWED
                var reply = new Reply { Count = 1, Granted = result, Error = IntPtr.Add(result, 4) };
                Check(AuthzAccessCheck(0, worker == IntPtr.Zero ? context : worker, ref request, IntPtr.Zero,
                    descriptor, IntPtr.Zero, 0, ref reply, IntPtr.Zero));
                int error = Marshal.ReadInt32(reply.Error);
                if (error == 5) { return 0; }
                if (error != 0) { throw new Win32Exception(error); }
                return Marshal.ReadInt32(reply.Granted);
            } finally {
                if (worker != IntPtr.Zero) { AuthzFreeContext(worker); }
                if (context != IntPtr.Zero) { AuthzFreeContext(context); }
                if (manager != IntPtr.Zero) { AuthzFreeResourceManager(manager); }
                foreach (var group in groups) { Marshal.FreeHGlobal(group.Sid); }
                Marshal.FreeHGlobal(result);
            }
        }
    }
}
'@
}

function Get-AsapRuntimeDirectoryRights {
    [ordered]@{
        '.' = [FileSystemRights]::ReadAndExecute
        Application = [FileSystemRights]::ReadAndExecute
        Config = [FileSystemRights]::ReadAndExecute
        Keys = [FileSystemRights]::Modify
        Logs = [FileSystemRights]::Modify
        Deployment = 0
        EmailCapture = [FileSystemRights]::Modify
    }
}

function Resolve-AsapServiceSid {
    param([string] $Identity, [string] $Parameter)

    if ([string]::IsNullOrWhiteSpace($Identity)) {
        throw "$Parameter requires a Windows service account name."
    }
    try { return [Asap.HostAccess]::ServiceSid($Identity) }
    catch { throw "Cannot resolve $Parameter '$Identity' as a Windows service account. $($_.Exception.GetBaseException().Message)" }
}

function Assert-AsapAccountRole {
    param([string] $Sid, [switch] $Deployment)

    $acl = [FileSecurity]::new()
    $sddl = 'O:SYG:SYD:(A;;FR;;;BA)'
    if (-not $Deployment) {
        # SYSTEM and operator groups can bypass filesystem restrictions.
        $sddl += '(A;;FR;;;SY)(A;;FR;;;BO)(A;;FR;;;SO)(A;;FR;;;AO)'
    }
    $acl.SetSecurityDescriptorSddlForm($sddl)
    $privileged = [Asap.HostAccess]::Granted($acl.GetSecurityDescriptorBinaryForm(), $Sid, @()) -band [int] [FileSystemRights]::ReadData
    if ($Deployment -and -not $privileged) {
        throw "Deployment identity $Sid must be a local administrator."
    }
    if (-not $Deployment -and $privileged) {
        throw "Runtime identity $Sid must be a non-administrator account without privileged operator membership."
    }
}

function Test-AsapLogAccess {
    param([string] $Path, [string] $RuntimeSid, [string[]] $WorkerGroups)

    $descriptor = (Get-Acl -LiteralPath $Path -ErrorAction Stop).GetSecurityDescriptorBinaryForm()
    $access = [Asap.HostAccess]::Granted($descriptor, $RuntimeSid, $WorkerGroups)
    $listAndCreate = 3
    $deleteChild = 0x40
    $delete = 0x10000
    if (($access -band $listAndCreate) -ne $listAndCreate) {
        throw "Runtime identity must have list and create access to '$Path'."
    }
    if ($access -band $deleteChild) { return }

    if (-not ([Asap.HostAccess]::GrantedOnNewFile($descriptor, $RuntimeSid, $WorkerGroups) -band $delete)) {
        throw "Runtime identity must inherit delete access on new log files in '$Path'."
    }
    $applicationDirectoryName = Split-Path -Leaf (Split-Path -Parent $Path)
    $logName = '^' + [regex]::Escape($applicationDirectoryName) + '-[0-9]{4}-[0-9]{2}-[0-9]{2}(\.[0-9]{3,})?\.log$'
    $checked = [Collections.Generic.HashSet[string]]::new()
    foreach ($file in Get-ChildItem -LiteralPath $Path -File -Force -Filter '*.log' -ErrorAction Stop) {
        if ($file.Name -notmatch $logName) { continue }
        $fileDescriptor = (Get-Acl -LiteralPath $file.FullName -ErrorAction Stop).GetSecurityDescriptorBinaryForm()
        if ($checked.Add([Convert]::ToBase64String($fileDescriptor)) -and
            -not ([Asap.HostAccess]::Granted($fileDescriptor, $RuntimeSid, $WorkerGroups) -band $delete)) {
            throw "Runtime identity must have delete access to log file '$($file.FullName)'."
        }
    }
}

function Test-AsapHostAccess {
    param([hashtable] $Paths, [string] $RuntimeSid, [string[]] $WorkerGroups, [string] $DeploySid)

    Assert-AsapAccountRole $RuntimeSid
    Assert-AsapAccountRole $DeploySid -Deployment
    $rights = Get-AsapRuntimeDirectoryRights
    $control = [FileSystemRights]'ChangePermissions, TakeOwnership'
    $mutate = $control -bor [FileSystemRights]'Write, Delete, DeleteSubdirectoriesAndFiles'
    $private = $mutate -bor [FileSystemRights]'ReadData, ReadExtendedAttributes, ReadAttributes, ExecuteFile'
    $delete = [FileSystemRights]::Delete
    $configDirectory = Split-Path -Parent $Paths.ApplicationConfig
    $hostRoot = Split-Path -Parent $configDirectory
    $receiptDirectory = Split-Path -Parent $Paths.Receipt
    $legacy = $receiptDirectory -eq $configDirectory
    $rootRights = if ($legacy) { [FileSystemRights]::Traverse } else { $rights['.'] }
    $configRights = if ($legacy) { [FileSystemRights]::Traverse } else { $rights.Config }
    $webRights = if ($legacy) { [FileSystemRights]'ReadData, Traverse' } else { $rights.Application }
    $appConfigRights = if ($legacy) { [FileSystemRights]::ReadData } else { [FileSystemRights]::Read }
    $checks = @(
        @($hostRoot, $rootRights, $mutate),
        @($Paths.Web, $webRights, $mutate),
        @($configDirectory, $configRights, $mutate),
        @($Paths.ApplicationConfig, $appConfigRights, $mutate),
        @($Paths.DeploymentConfig, 0, $private)
    )

    $writable = @{ Keys = $Paths.Keys; Logs = $Paths.Logs }
    if ($Paths.ContainsKey('Capture')) { $writable.EmailCapture = $Paths.Capture }
    foreach ($entry in $writable.GetEnumerator()) {
        $required = if ($legacy) { [FileSystemRights]'ReadData, CreateFiles' } else { $rights[$entry.Key] -band (-bnot $delete) }
        $checks += ,@($entry.Value, $required, $control)
    }
    $webContentRights = if ($legacy) { 0 } else { $rights.Application }
    $checks += @(foreach ($item in Get-ChildItem -LiteralPath $Paths.Web -Force -Recurse) {
        ,@($item.FullName, $webContentRights, $mutate)
    })

    $privateDirectories = @($Paths.Staging, $Paths.Backups)
    if ($legacy) {
        $checks += @(foreach ($item in Get-ChildItem -LiteralPath $receiptDirectory -Force -File -Filter 'deployment-state.json*') {
            ,@($item.FullName, 0, $private)
        })
    }
    else {
        $privateDirectories = @($receiptDirectory) + @($privateDirectories | Where-Object {
            (Split-Path -Parent $_) -ne $receiptDirectory
        })
    }
    $checks += @(foreach ($directory in $privateDirectories) {
        ,@($directory, 0, $private)
        foreach ($item in Get-ChildItem -LiteralPath $directory -Force -Recurse) {
            ,@($item.FullName, 0, $private)
        }
    })
    $grants = [Collections.Generic.Dictionary[string, int]]::new([StringComparer]::Ordinal)
    foreach ($check in $checks) {
        $sd = (Get-Acl -LiteralPath $check[0] -ErrorAction Stop).GetSecurityDescriptorBinaryForm()
        $key = [Convert]::ToBase64String($sd)
        if (-not $grants.ContainsKey($key)) {
            $grants[$key] = [Asap.HostAccess]::Granted($sd, $RuntimeSid, $WorkerGroups)
        }
        Assert-AsapAccess $check[0] 'Runtime' $RuntimeSid $grants[$key] $check[1] $check[2]
    }
    if (-not $legacy) {
        foreach ($entry in $writable.GetEnumerator()) {
            $sd = (Get-Acl -LiteralPath $entry.Value -ErrorAction Stop).GetSecurityDescriptorBinaryForm()
            $required = $rights[$entry.Key]
            if ([Asap.HostAccess]::Granted($sd, $RuntimeSid, $WorkerGroups) -band [int] [FileSystemRights]::DeleteSubdirectoriesAndFiles) {
                $required = $required -band (-bnot $delete)
            }
            $newFileAccess = [Asap.HostAccess]::GrantedOnNewFile($sd, $RuntimeSid, $WorkerGroups)
            Assert-AsapAccess "a new file in '$($entry.Value)'" 'Runtime' $RuntimeSid $newFileAccess $required 0
        }
    }

    $deployChecks = @(
        @($Paths.Web, [FileSystemRights]'ReadAndExecute, Write'),
        @($Paths.DeploymentConfig, [FileSystemRights]::Read),
        @($Paths.Staging, [FileSystemRights]'ReadAndExecute, Write'),
        @($Paths.Backups, [FileSystemRights]'ReadAndExecute, Write'),
        @($receiptDirectory, [FileSystemRights]'ReadAndExecute, CreateFiles')
    )
    if (Test-Path -LiteralPath $Paths.Receipt) { $deployChecks += ,@($Paths.Receipt, [FileSystemRights]'Read, Delete') }
    foreach ($check in $deployChecks) {
        $sd = (Get-Acl -LiteralPath $check[0] -ErrorAction Stop).GetSecurityDescriptorBinaryForm()
        Assert-AsapAccess $check[0] 'Deployment' $DeploySid ([Asap.HostAccess]::Granted($sd, $DeploySid, @())) $check[1] 0
    }
    $parent = (Get-Acl -LiteralPath $receiptDirectory -ErrorAction Stop).GetSecurityDescriptorBinaryForm()
    $replacementRights = [FileSystemRights]'Read, Write, Delete, ChangePermissions, Synchronize'
    $replacementAccess = [Asap.HostAccess]::GrantedOnNewFile($parent, $DeploySid, @())
    Assert-AsapAccess "a new receipt sibling in '$receiptDirectory'" 'Deployment' $DeploySid $replacementAccess $replacementRights 0
    Test-AsapLogAccess $Paths.Logs $RuntimeSid $WorkerGroups
}

function Assert-AsapAccess {
    param([string] $Path, [string] $Role, [string] $Sid, [int] $Granted, [int] $Required, [int] $Forbidden)

    $missing = [Security.AccessControl.FileSystemRights] ($Required -band (-bnot $Granted))
    $excess = [Security.AccessControl.FileSystemRights] ($Forbidden -band $Granted)
    if ($missing -or $excess) {
        throw "$Role identity $Sid has incorrect access to $Path. Missing rights: $missing. Forbidden rights granted: $excess."
    }
}
