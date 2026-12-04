# Windows Authz expands domain and local groups for the two commissioned accounts.
# Include the extra SIDs IIS assigns to its worker token when checking the runtime.
if (-not ('Asap.HostAccess' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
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

        private static byte[] SidBytes(string value) {
            var sid = new SecurityIdentifier(value);
            var bytes = new byte[sid.BinaryLength];
            sid.GetBinaryForm(bytes, 0);
            return bytes;
        }
        private static void Check(bool success) {
            if (!success) { throw new Win32Exception(Marshal.GetLastWin32Error()); }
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
        @($Paths.Logs, ($read -bor $createFile), 0, 0),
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
}
