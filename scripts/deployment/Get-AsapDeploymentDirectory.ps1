function Get-AsapDeploymentDirectory {
    param([Parameter(Mandatory)][string] $HostRoot)

    $legacy = Join-Path $HostRoot 'Config'
    $canonical = Join-Path $HostRoot 'Deployment'
    $locations = @(foreach ($dir in @($legacy, $canonical)) {
        $config = Join-Path $dir 'deployment.json'
        $receipt = Join-Path $dir 'deployment-state.json'
        if (Test-Path -LiteralPath "$receipt.in-progress") {
            throw "Unresolved deployment marker in '$dir'. Reconcile the deployment before continuing."
        }
        if (Test-Path -LiteralPath $config -PathType Leaf) {
            $dir
            continue
        }
        $storage = if ($dir -eq $legacy) { $HostRoot } else { $dir }
        $evidence = @(foreach ($name in @('Staging', 'Backups')) {
            $path = Join-Path $storage $name
            if (Test-Path -LiteralPath $path) { Get-ChildItem -LiteralPath $path -Force | Select-Object -First 1 }
        })
        $stateFiles = if (Test-Path -LiteralPath $dir -PathType Container) {
            Get-ChildItem -LiteralPath $dir -Filter 'deployment-state.json*' -Force | Select-Object -First 1
        }
        if ($stateFiles -or $evidence.Count -or ($dir -eq $legacy -and (Test-Path -LiteralPath (Join-Path $HostRoot 'DataProtection-Keys')))) {
            throw "Deployment evidence exists without deployment.json in '$dir'. Reconcile the host layout."
        }
    })
    if ($locations.Count -gt 1) {
        throw 'Conflicting canonical and legacy deployment configurations. Reconcile the host layout.'
    }
    if ($locations.Count) { return $locations[0] }
    return $canonical
}

function Assert-AsapDirectorySeparation {
    param([string] $WebPath, [string[]] $PersistentPaths)

    $web = [IO.Path]::GetFullPath($WebPath)
    foreach ($physical in @($web) + $PersistentPaths) {
        for ($item = [IO.DirectoryInfo]::new($physical); $item; $item = $item.Parent) {
            if ($item.LinkTarget) { throw "IIS and persistent directory paths must be physical: '$($item.FullName)'." }
        }
    }
    foreach ($path in $PersistentPaths) {
        if (-not [IO.Path]::IsPathFullyQualified($path)) { throw 'Persistent paths must be absolute.' }
        $directory = [IO.Path]::GetFullPath($path)
        foreach ($relative in @([IO.Path]::GetRelativePath($web, $directory), [IO.Path]::GetRelativePath($directory, $web))) {
            if (-not [IO.Path]::IsPathRooted($relative) -and $relative -ne '..' -and
                -not $relative.StartsWith('..' + [IO.Path]::DirectorySeparatorChar)) {
                throw "Persistent directory '$directory' must be separate from IIS content '$web'."
            }
        }
    }
}

function Assert-AsapIisContentSeparation {
    param([string[]] $PersistentPaths)

    foreach ($site in Get-Website) {
        $paths = @($site.PhysicalPath)
        $paths += @(Get-WebVirtualDirectory -Site $site.Name | ForEach-Object { $_.PhysicalPath })
        foreach ($app in Get-WebApplication -Site $site.Name) {
            $paths += $app.PhysicalPath
            $paths += @(Get-WebVirtualDirectory -Site $site.Name -Application $app.Path.TrimStart('/') | ForEach-Object { $_.PhysicalPath })
        }
        foreach ($path in $paths) {
            Assert-AsapDirectorySeparation ([Environment]::ExpandEnvironmentVariables($path)) $PersistentPaths
        }
    }
}
