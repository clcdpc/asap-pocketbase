# Windows Authz expands domain and local groups for the two commissioned accounts.
# Include the extra SIDs IIS assigns to its worker token when checking the runtime.
if (-not ('Asap.HostAccess' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;

namespace Asap {
    public static class HostAccess {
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
    $mutate = 0xD0156 # write/append, extended attributes, delete child, attributes, delete, DACL, owner
    $read = 1
    $createFile = 2
    $createDirectory = 4
    $traverse = 32
    $checks = @(
        # Path, required runtime rights, forbidden runtime rights, required runner rights.
        @($Paths.Web, ($read -bor $traverse), $mutate, ($read -bor $createFile -bor $createDirectory)),
        @($Paths.ApplicationConfig, $read, $mutate, $read),
        @((Split-Path -Parent $Paths.ApplicationConfig), $traverse, $mutate, ($read -bor $traverse)),
        @((Split-Path -Parent (Split-Path -Parent $Paths.ApplicationConfig)), $traverse, $mutate, $traverse),
        @($Paths.DeploymentConfig, 0, ($read -bor $mutate), $read),
        @($Paths.Keys, ($read -bor $createFile), 0, $traverse),
        @($Paths.Staging, 0, ($read -bor $mutate), ($read -bor $createDirectory)),
        @($Paths.Backups, 0, ($read -bor $mutate), ($read -bor $createDirectory)),
        @((Split-Path -Parent $Paths.Receipt), 0, $mutate, ($read -bor $createFile -bor $traverse))
    )
    if ($Paths.ContainsKey('Capture')) { $checks += ,@($Paths.Capture, ($read -bor $createFile), 0, $traverse) }
    if (Test-Path -LiteralPath $Paths.Receipt) { $checks += ,@($Paths.Receipt, 0, ($read -bor $mutate), ($read -bor 65536)) }
    foreach ($check in $checks) {
        $sd = (Get-Acl -LiteralPath $check[0] -ErrorAction Stop).GetSecurityDescriptorBinaryForm()
        $worker = [Asap.HostAccess]::Granted($sd, $RuntimeSid, $WorkerGroups)
        $runner = [Asap.HostAccess]::Granted($sd, $DeploySid, @())
        if (($worker -band $check[1]) -ne $check[1] -or ($worker -band $check[2]) -or
            ($runner -band $check[3]) -ne $check[3]) {
            throw "Runtime or deployment identity access is incorrect for '$($check[0])'. Verify its commissioning ACL."
        }
    }
    Test-AsapLogAccess $Paths.Logs $RuntimeSid $WorkerGroups
}
