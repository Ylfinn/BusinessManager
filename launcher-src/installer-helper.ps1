param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('discover', 'check', 'stop', 'resolve-root', 'stage-previous', 'validate-launchers', 'cleanup-launcher', 'cleanup-workspace')]
  [string] $Action,
  [Parameter(Mandatory = $true)]
  [string] $InstallRoot,
  [string] $ManifestPath = '',
  [string] $TargetVersion = '',
  [string] $RegisteredRoot = '',
  [string] $SourceStage = '',
  [string] $SourceVersion = '',
  [string] $SourceInstall = '',
  [string] $DestinationSlot = '',
  [ValidateSet('', 'launcher.next', 'launcher.previous')]
  [string] $LauncherDirectory = '',
  [ValidateSet('', 'stage', 'probe')]
  [string] $WorkspaceKind = '',
  [string] $WorkspacePath = '',
  [string] $AttemptId = ''
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

function Get-InstallationRoot {
  if (-not [IO.Path]::IsPathRooted($InstallRoot)) { throw 'Installation root must be absolute.' }
  $resolved = [IO.Path]::GetFullPath($InstallRoot).TrimEnd([char[]]'\/')
  $drive = [IO.Path]::GetPathRoot($resolved).TrimEnd([char[]]'\/')
  if (-not $resolved -or $resolved -eq $drive) { throw 'A drive root is not an installation root.' }
  return $resolved
}

function Resolve-LayoutRoot {
  $resolved = Get-InstallationRoot
  $parent = [IO.Path]::GetDirectoryName($resolved)
  $version = [IO.Path]::GetFileName($resolved)
  $result = $resolved
  # An automatic update targets a not-yet-created slot. Its own marker cannot
  # exist yet; accept only the exact target under the registered installation.
  if ($RegisteredRoot -and [IO.Path]::IsPathRooted($RegisteredRoot) -and $TargetVersion -match '^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$') {
    $registered = [IO.Path]::GetFullPath($RegisteredRoot).TrimEnd([char[]]'\/')
    $expected = Join-Path (Join-Path $registered 'versions') $TargetVersion
    if ($resolved -ieq $expected -and (Test-Path -LiteralPath $registered -PathType Container)) { $result = $registered }
  }
  if ([IO.Path]::GetFileName($parent) -ieq 'versions' -and $version -match '^(\d+(\.\d+){1,3}([-+][0-9A-Za-z.-]+)?|legacy-unknown-[a-z0-9-]+)$') {
    $candidateRoot = [IO.Path]::GetDirectoryName($parent)
    $hasLauncher = Test-Path -LiteralPath (Join-Path $candidateRoot 'launcher\BusinessManagerLauncher.exe') -PathType Leaf
    $valid = $false
    $markerPath = Join-Path $resolved '.business-manager-slot.json'
    if (Test-Path -LiteralPath $markerPath -PathType Leaf) {
      try { $m = [IO.File]::ReadAllText($markerPath, [Text.Encoding]::UTF8) | ConvertFrom-Json; $valid = $m.product -eq 'BusinessManager' -and $m.layoutVersion -eq 1 -and $m.version -eq $version } catch {}
    }
    foreach ($name in @('current.json','pending-update.json')) {
      try {
        $p = [IO.File]::ReadAllText((Join-Path $candidateRoot $name), [Text.Encoding]::UTF8) | ConvertFrom-Json
        if ($name -eq 'current.json') {
          if (($hasLauncher -or $p.layoutVersion -eq 1) -and $p.version -eq $version -and [IO.Path]::IsPathRooted($p.slot) -and [IO.Path]::GetFullPath($p.slot) -ieq $resolved) { $valid = $true }
        } elseif ($p.layoutVersion -eq 1) {
          $slotsValid = [IO.Path]::IsPathRooted($p.candidateSlot) -and [IO.Path]::IsPathRooted($p.previousSlot) -and
            [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($p.candidateSlot)) -ieq $parent -and
            [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($p.previousSlot)) -ieq $parent
          if ($slotsValid -and (($p.targetVersion -eq $version -and [IO.Path]::GetFullPath($p.candidateSlot) -ieq $resolved) -or
            ($p.fromVersion -eq $version -and [IO.Path]::GetFullPath($p.previousSlot) -ieq $resolved))) { $valid = $true }
        }
      } catch {}
    }
    if ($hasLauncher) { try { $active = [IO.File]::ReadAllText((Join-Path $candidateRoot 'active-install-path.txt'), [Text.Encoding]::UTF8).Trim(); if ([IO.Path]::IsPathRooted($active) -and [IO.Path]::GetFullPath($active) -ieq $resolved) { $valid = $true } } catch {} }
    if ($valid) { $result = $candidateRoot }
  }
  $probe = $resolved
  while ($probe) {
    if (Test-Path -LiteralPath $probe) { if ((Get-Item -LiteralPath $probe -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Update paths cannot cross links or junctions.' } }
    $probe = [IO.Path]::GetDirectoryName($probe)
  }
  if (-not $ManifestPath -or -not [IO.Path]::IsPathRooted($ManifestPath)) { throw 'Root resolution requires an absolute manifest path.' }
  if ($result.TrimEnd([char[]]'\/') -eq [IO.Path]::GetPathRoot($result).TrimEnd([char[]]'\/')) { throw 'A drive root is not an installation root.' }
  [IO.File]::WriteAllText($ManifestPath, "[root]`r`npath=$result`r`n", [Text.Encoding]::Unicode)
}

function Test-InstallationPath([string] $ExecutablePath) {
  if (-not $ExecutablePath -or -not [IO.Path]::IsPathRooted($ExecutablePath)) { return $false }
  $resolved = [IO.Path]::GetFullPath($ExecutablePath)
  return $resolved.StartsWith($script:InstallationPrefix, [StringComparison]::OrdinalIgnoreCase)
}

function Get-InstallationProcesses {
  # Never infer ownership from a process name or command-line argument. An
  # unreadable executable path is not permission to terminate that process.
  @(Get-CimInstance -ClassName Win32_Process -Filter "Name = 'BusinessManager.exe' OR Name = 'BusinessManagerLauncher.exe' OR Name = 'cloudflared.exe'" |
    Where-Object { $_.ProcessId -ne $PID -and (Test-InstallationPath $_.ExecutablePath) })
}

function Stop-InstallationProcesses {
  $stopped = [Collections.Generic.HashSet[int]]::new()
  $deadline = [DateTime]::UtcNow.AddSeconds(15)
  do {
    $installationProcesses = @(Get-InstallationProcesses)
    if ($installationProcesses.Count -eq 0) { return @($stopped) }
    foreach ($match in $installationProcesses) {
      # Reopen and validate the live process, not just a PID from an earlier
      # snapshot. Stop-Process receives this same object with its opened handle.
      $process = Get-Process -Id ([int] $match.ProcessId) -ErrorAction SilentlyContinue
      if (-not $process) { continue }
      try {
        if (-not (Test-InstallationPath $process.Path)) { continue }
        if (-not [string]::Equals($process.Path, $match.ExecutablePath, [StringComparison]::OrdinalIgnoreCase)) { continue }
        $started = $process.StartTime.ToUniversalTime()
        if ($match.CreationDate -and [Math]::Abs(($started - $match.CreationDate.ToUniversalTime()).TotalSeconds) -gt 1) { continue }
        Stop-Process -InputObject $process -Force -ErrorAction Stop
        [void] $stopped.Add([int] $match.ProcessId)
        if (-not $process.WaitForExit(5000)) { throw "Process $($match.ProcessId) did not exit." }
      } catch {
        if (-not $process.HasExited) { throw }
      } finally {
        $process.Dispose()
      }
    }
    Start-Sleep -Milliseconds 100
  } while ([DateTime]::UtcNow -lt $deadline)
  if (@(Get-InstallationProcesses).Count -gt 0) { throw 'Installation processes are still running; update must stop.' }
  return @($stopped)
}

function Invoke-IncomingDiscovery {
  if (-not $ManifestPath -or -not [IO.Path]::IsPathRooted($ManifestPath)) { throw 'Discovery requires an absolute manifest path.' }
  $incomingScript = Join-Path $PSScriptRoot 'launcher.js'
  if (-not (Test-Path -LiteralPath $incomingScript -PathType Leaf)) { throw 'Incoming discovery script is missing.' }
  $runtimes = @(
    (Join-Path $script:InstallationRoot 'launcher\BusinessManagerLauncher.exe'),
    (Join-Path $script:InstallationRoot 'BusinessManager.exe')
  )
  $versions = Join-Path $script:InstallationRoot 'versions'
  if (Test-Path -LiteralPath $versions -PathType Container) {
    $runtimes += @(Get-ChildItem -LiteralPath $versions -Directory |
      Where-Object { -not $_.Name.StartsWith('.') } |
      ForEach-Object { Join-Path $_.FullName 'BusinessManager.exe' })
  }
  $runtime = $runtimes | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
  if (-not $runtime) {
    [IO.File]::WriteAllText($ManifestPath, "[source]`r`nstatus=none`r`ncandidateCount=0`r`n", [Text.Encoding]::Unicode)
    return 2
  }
  # The installed executable supplies only the interpreter. RUN_AS_NODE keeps
  # its app/launcher entry point from running; all discovery code is embedded in
  # this incoming installer. These env changes are local to this helper process.
  $env:ELECTRON_RUN_AS_NODE = '1'
  $env:NODE_OPTIONS = ''
  $env:BUSINESS_MANAGER_UPDATE_ROOT = $script:InstallationRoot
  & $runtime $incomingScript --discover-source $ManifestPath $TargetVersion $script:InstallationRoot | Out-Host
  $result = $LASTEXITCODE
  if ($result -notin @(0, 2) -or -not (Test-Path -LiteralPath $ManifestPath -PathType Leaf)) {
    throw "Incoming discovery failed (exit $result)."
  }
  # NSIS ReadINIStr uses the Windows INI API. Preserve non-ASCII install paths.
  $manifest = [IO.File]::ReadAllText($ManifestPath, [Text.Encoding]::UTF8)
  [IO.File]::WriteAllText($ManifestPath, $manifest, [Text.Encoding]::Unicode)
  return $result
}

function Get-PathEntry([string] $Value) {
  try { return Get-Item -LiteralPath $Value -Force -ErrorAction Stop }
  catch [System.Management.Automation.ItemNotFoundException] { return $null }
}

function Assert-UnlinkedPath([string] $Value) {
  if (-not [IO.Path]::IsPathRooted($Value)) { throw 'Expected an absolute installation path.' }
  $resolvedPath = [IO.Path]::GetFullPath($Value)
  $currentPath = $resolvedPath
  while ($currentPath) {
    $entry = Get-PathEntry $currentPath
    if ($entry -and ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Installation path crosses a link or junction.' }
    $currentPath = [IO.Path]::GetDirectoryName($currentPath)
  }
  return $resolvedPath
}

function Get-VerifiedTreeEntries([string] $Directory) {
  $resolved = Assert-UnlinkedPath $Directory
  $directoryEntry = Get-PathEntry $resolved
  if (-not $directoryEntry) { return }
  if (-not $directoryEntry.PSIsContainer) { throw 'Expected a directory; the existing file was preserved.' }
  foreach ($entry in Get-ChildItem -LiteralPath $resolved -Force) {
    if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Application tree contains a link or junction.' }
    $entry
    if ($entry.PSIsContainer) { Get-VerifiedTreeEntries $entry.FullName }
  }
}

function Remove-VerifiedTree([string] $Directory) {
  $resolved = Assert-UnlinkedPath $Directory
  $rootEntry = Get-PathEntry $resolved
  if (-not $rootEntry) { return }
  # Enumerate and validate the entire tree before deleting any entry. NSIS
  # RMDir /r follows nested junctions; a top-level attribute check is not enough.
  $entries = @(Get-VerifiedTreeEntries $resolved) + @($rootEntry)
  foreach ($entry in ($entries | Sort-Object { $_.FullName.Length } -Descending)) {
    $target = Assert-UnlinkedPath $entry.FullName
    $live = Get-PathEntry $target
    if (-not $live) { continue }
    if ($live.PSIsContainer) {
      # Never recurse during removal. Unexpected new children stop cleanup.
      [IO.Directory]::Delete($target, $false)
    } else {
      Remove-Item -LiteralPath $target -Force -ErrorAction Stop
    }
  }
}

function Assert-LauncherTrees {
  $rootPath = Assert-UnlinkedPath (Get-InstallationRoot)
  foreach ($name in @('launcher', 'launcher.next', 'launcher.previous')) {
    $null = @(Get-VerifiedTreeEntries (Join-Path $rootPath $name))
  }
}

function Remove-LauncherStaging {
  if ($LauncherDirectory -notin @('launcher.next', 'launcher.previous')) { throw 'Only launcher staging directories may be cleaned.' }
  Assert-LauncherTrees
  $rootPath = Assert-UnlinkedPath (Get-InstallationRoot)
  if ($LauncherDirectory -eq 'launcher.previous' -and (Get-PathEntry (Join-Path $rootPath $LauncherDirectory))) {
    foreach ($file in @('BusinessManagerLauncher.exe', 'resources\app\launcher.js')) {
      $activeFile = Assert-UnlinkedPath (Join-Path (Join-Path $rootPath 'launcher') $file)
      if (-not (Test-Path -LiteralPath $activeFile -PathType Leaf)) { throw 'The active launcher is incomplete; the recovery copy was preserved.' }
    }
  }
  Remove-VerifiedTree (Join-Path $rootPath $LauncherDirectory)
}

function Remove-InstallerWorkspace {
  # Paths are derived from the same dedicated locations as the installer, not
  # an arbitrary deletion argument. Every existing ancestor and child is checked.
  $null = Assert-UnlinkedPath (Get-InstallationRoot)
  if ($WorkspaceKind -eq 'stage') {
    $bases = @((Join-Path $env:LOCALAPPDATA 'BusinessManager\update-bootstrap'),
      (Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'BusinessManager\update-bootstrap'))
    if ($env:BUSINESS_MANAGER_UPDATE_TEST_STAGE_ROOT) { $bases = @($env:BUSINESS_MANAGER_UPDATE_TEST_STAGE_ROOT) }
    $allowed = @($bases | ForEach-Object { [IO.Path]::GetFullPath((Join-Path $_ 'program')) })
  } elseif ($WorkspaceKind -eq 'probe') {
    if ($AttemptId -notmatch '^bootstrap-[0-9A-Za-z.+_-]+$') { throw 'Invalid installer probe identity.' }
    $allowed = @([IO.Path]::GetFullPath((Join-Path ([IO.Path]::GetTempPath()) ('business-manager-update-probe-' + $AttemptId))))
  } else { throw 'Unknown installer workspace; no files were removed.' }
  $selected = $allowed[0]
  if ($WorkspacePath) { $selected = Assert-UnlinkedPath $WorkspacePath }
  if (-not ($allowed | Where-Object { $_ -ieq $selected })) { throw 'Installer workspace does not match its declared dedicated path.' }
  Remove-VerifiedTree $selected
}

function Get-VerifiedFiles([string] $Directory) {
  $null = Assert-UnlinkedPath $Directory
  foreach ($entry in Get-ChildItem -LiteralPath $Directory -Force) {
    if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Application tree contains a link or junction.' }
    if ($entry.PSIsContainer) { Get-VerifiedFiles $entry.FullName }
    else { $entry.FullName }
  }
}

function Get-AppIdentity([string] $Directory) {
  $executable = Join-Path $Directory 'BusinessManager.exe'
  if (-not (Test-Path -LiteralPath $executable -PathType Leaf)) { throw 'Application executable is missing.' }
  $files = @(Get-ChildItem -LiteralPath $Directory -File -Force | Where-Object { $_.Extension -match '^\.(exe|dll|bin|dat|pak)$' } | Sort-Object Name | ForEach-Object { $_.FullName })
  $archive = Join-Path $Directory 'resources\app.asar'
  if (-not (Test-Path -LiteralPath $archive -PathType Leaf)) {
    $application = Join-Path $Directory 'resources\app'
    if (-not (Test-Path -LiteralPath (Join-Path $application 'package.json') -PathType Leaf)) { throw 'Application payload is missing.' }
  }
  foreach ($tree in @('resources','locales','swiftshader')) {
    $treePath = Join-Path $Directory $tree
    if (Test-Path -LiteralPath $treePath) { $files += @(Get-VerifiedFiles $treePath | Sort-Object) }
  }
  return (($files | ForEach-Object {
    $hasher = [Security.Cryptography.SHA256]::Create()
    $stream = [IO.File]::OpenRead((Assert-UnlinkedPath $_))
    try { $_.Substring($Directory.TrimEnd([char[]]'\/').Length).ToLowerInvariant() + ':' + [BitConverter]::ToString($hasher.ComputeHash($stream)).Replace('-', '') }
    finally { $stream.Dispose(); $hasher.Dispose() }
  }) -join ':')
}

function Stage-PreviousSlot {
  $rootPath = Assert-UnlinkedPath (Get-InstallationRoot)
  $versionsPath = Join-Path $rootPath 'versions'
  $destinationPath = Assert-UnlinkedPath $DestinationSlot
  $sourcePath = Assert-UnlinkedPath $SourceInstall
  if ($SourceVersion -notmatch '^(\d+(\.\d+){1,3}([-+][0-9A-Za-z.-]+)?|legacy-unknown(-[0-9A-Za-z._-]+)?)$') { throw 'Invalid source version; no files were removed.' }
  $leaf = [IO.Path]::GetFileName($destinationPath)
  if ($sourcePath -ine $rootPath -and ([IO.Path]::GetDirectoryName($sourcePath) -ine $versionsPath -or
      ([IO.Path]::GetFileName($sourcePath) -cne $SourceVersion -and -not ($SourceVersion -eq 'legacy-unknown' -and [IO.Path]::GetFileName($sourcePath) -match '^legacy-unknown-[0-9A-Za-z._-]+$')))) { throw 'Source installation does not match the verified version slot.' }
  if ([IO.Path]::GetDirectoryName($destinationPath) -ine $versionsPath -or
      ($SourceVersion -ne 'legacy-unknown' -and $leaf -cne $SourceVersion) -or
      ($SourceVersion -eq 'legacy-unknown' -and $leaf -notmatch '^legacy-unknown-[0-9A-Za-z._-]+$')) { throw 'Rollback slot is outside the verified installation root.' }
  if ($sourcePath -ieq $destinationPath) { $null = Get-AppIdentity $sourcePath; return }
  $stagePath = Assert-UnlinkedPath $SourceStage
  $null = @(Get-VerifiedFiles $stagePath)
  $identity = Get-AppIdentity $stagePath
  if (Test-Path -LiteralPath $destinationPath) {
    $markerPath = Join-Path $destinationPath '.business-manager-slot.json'
    $marker = [IO.File]::ReadAllText((Assert-UnlinkedPath $markerPath), [Text.Encoding]::UTF8) | ConvertFrom-Json
    if ($marker.product -ne 'BusinessManager' -or $marker.layoutVersion -ne 1 -or $marker.version -cne $leaf -or (Get-AppIdentity $destinationPath) -cne $identity) { throw 'Existing rollback slot has unknown or different contents; it was preserved.' }
    return
  }
  [IO.Directory]::CreateDirectory($versionsPath) | Out-Null
  $temporaryPath = Join-Path $versionsPath ('.stage-' + [Guid]::NewGuid().ToString('N'))
  [IO.Directory]::CreateDirectory($temporaryPath) | Out-Null
  & (Join-Path $env:SystemRoot 'System32\robocopy.exe') $stagePath $temporaryPath /E /XJ /R:1 /W:1 | Out-Host
  if ($LASTEXITCODE -ge 8 -or (Get-AppIdentity $temporaryPath) -cne $identity) { throw 'Rollback staging failed; source and partial stage were preserved.' }
  $null = @(Get-VerifiedFiles $temporaryPath)
  $marker = @{ product='BusinessManager'; layoutVersion=1; version=$leaf } | ConvertTo-Json -Compress
  [IO.File]::WriteAllText((Join-Path $temporaryPath '.business-manager-slot.json'), $marker, [Text.UTF8Encoding]::new($false))
  $null = Assert-UnlinkedPath $destinationPath
  if (Test-Path -LiteralPath $destinationPath) { throw 'Rollback destination changed during staging; all files were preserved.' }
  Move-Item -LiteralPath $temporaryPath -Destination $destinationPath
}

try {
  if ($Action -eq 'resolve-root') { Resolve-LayoutRoot; exit 0 }
  if ($Action -eq 'stage-previous') { Stage-PreviousSlot; exit 0 }
  if ($Action -eq 'validate-launchers') { Assert-LauncherTrees; exit 0 }
  if ($Action -eq 'cleanup-launcher') { Remove-LauncherStaging; exit 0 }
  if ($Action -eq 'cleanup-workspace') { Remove-InstallerWorkspace; exit 0 }
  $script:InstallationRoot = Get-InstallationRoot
  $script:InstallationPrefix = $script:InstallationRoot + [IO.Path]::DirectorySeparatorChar
  if ($Action -eq 'discover') {
    $result = Invoke-IncomingDiscovery
    exit $result
  }
  if ($Action -eq 'check') {
    $installationProcesses = @(Get-InstallationProcesses)
    if ($installationProcesses.Count -gt 0) { exit 10 }
    exit 0
  }
  $stopped = @(Stop-InstallationProcesses)
  @{ ok = $true; stoppedPids = $stopped } | ConvertTo-Json -Compress
  exit 0
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
