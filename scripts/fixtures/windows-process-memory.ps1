param(
  [Parameter(Mandatory=$true)][int]$RootProcessId,
  [Parameter(Mandatory=$true)][int]$ControllerProcessId,
  [Parameter(Mandatory=$true)][string]$StopFile,
  [int]$SampleIntervalMs = 200,
  [int]$TreeIntervalMs = 1000,
  [string]$ExpectedRootStartTicks = ''
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$scaleClock = [System.Diagnostics.Stopwatch]::StartNew()
$scaleKnown = @{}
$scaleFatal = $false
$scaleSamples = 0
$scaleCompleteSamples = 0
$scaleReason = 'requested'
$scaleDiscoveryGeneration = 0
$scaleDiscoveryStartedMs = $null
$scaleLastDiscoveryStartedMs = $null
$scaleDiscoveryEndedMs = $null
$scaleDiscoverySucceeded = $false
$scaleLastSampleMs = $null
$scaleCim = $null
$scaleCimPending = $null
$scaleNextDiscoveryMs = 0.0
$scaleMaxTreeAgeMs = [Math]::Max(3000, $TreeIntervalMs * 3)
$scaleStaleReported = $false

function Write-ScaleRecord([hashtable]$Record) {
  $scaleJson = $Record | ConvertTo-Json -Depth 10 -Compress
  if (-not $Record.ContainsKey('elapsedMs')) {
    # Timestamp lifecycle events after JSON serialization (its first call can be
    # slow); memory rows already carry their explicit measurement-start time.
    $scaleNowText = $scaleClock.Elapsed.TotalMilliseconds.ToString('R', [Globalization.CultureInfo]::InvariantCulture)
    $scaleJson = $scaleJson.Substring(0, $scaleJson.Length - 1) + ',"elapsedMs":' + $scaleNowText + '}'
  }
  [Console]::Out.WriteLine($scaleJson)
  [Console]::Out.Flush()
}
function Write-ScaleError([string]$Code, [string]$Message, [hashtable]$Details = @{}) {
  $scaleRecord = @{ type = 'error'; code = $Code; message = $Message }
  foreach ($scaleKey in $Details.Keys) { $scaleRecord[$scaleKey] = $Details[$scaleKey] }
  Write-ScaleRecord $scaleRecord
}
function Get-ScaleIdentity([int]$ProcessId) {
  $scaleProcess = Get-Process -Id $ProcessId -ErrorAction Stop
  try {
    if ($null -eq $scaleProcess) { throw "Process $ProcessId exited before identity could be read" }
    $scaleStartTime = $scaleProcess.StartTime
    if ($null -eq $scaleStartTime) { throw "Process $ProcessId has no readable start time" }
    return @{ Id = $ProcessId; StartTimeTicks = $scaleStartTime.ToUniversalTime().Ticks.ToString([Globalization.CultureInfo]::InvariantCulture); ProcessName = $scaleProcess.ProcessName }
  } finally { if ($null -ne $scaleProcess) { $scaleProcess.Dispose() } }
}
function Test-ScaleCimIdentity([string]$Actual, [string]$Cim) {
  # CIM creation time can be truncated to microseconds; exact Get-Process ticks
  # remain the identity checked on every subsequent memory observation.
  return [Math]::Abs([decimal]$Actual - [decimal]$Cim) -le 10000
}
function Remove-ScaleProcess([int]$ProcessId, [string]$Reason, [string]$Actual = '') {
  $scalePrevious = $scaleKnown[$ProcessId]
  $scaleKnown.Remove($ProcessId)
  Write-ScaleRecord @{ type = 'process-exited'; processId = $ProcessId; startTimeTicks = $scalePrevious.StartTimeTicks; reason = $Reason; actualStartTimeTicks = $Actual }
}
function Receive-ScaleDiscovery($Rows) {
  $scaleSnapshot = @{}
  foreach ($scaleRow in $Rows) { $scaleSnapshot[[int]$scaleRow.ProcessId] = $scaleRow }
  if (-not $scaleSnapshot.ContainsKey($RootProcessId) -or -not (Test-ScaleCimIdentity $scaleKnown[$RootProcessId].StartTimeTicks $scaleSnapshot[$RootProcessId].StartTimeTicks)) {
    throw 'The original root identity is missing from the complete CIM process snapshot'
  }
  $scaleDiscoveryOkay = $true
  $scaleExcluded = [System.Collections.Generic.HashSet[int]]::new()
  [void]$scaleExcluded.Add($PID)
  do {
    $scaleChanged = $false
    foreach ($scaleRow in $Rows) {
      if ($scaleExcluded.Contains([int]$scaleRow.ParentProcessId) -and $scaleExcluded.Add([int]$scaleRow.ProcessId)) { $scaleChanged = $true }
    }
  } while ($scaleChanged)
  $scaleAdmitted = [System.Collections.Generic.HashSet[int]]::new()
  # A discovered child remains tracked if an intermediate parent exits. Live
  # descendants seed later discovery, so grandchildren do not disappear with it.
  foreach ($scaleProcessId in @($scaleKnown.Keys)) {
    if ($scaleSnapshot.ContainsKey($scaleProcessId) -and (Test-ScaleCimIdentity $scaleKnown[$scaleProcessId].StartTimeTicks $scaleSnapshot[$scaleProcessId].StartTimeTicks)) {
      [void]$scaleAdmitted.Add($scaleProcessId)
      $scaleKnown[$scaleProcessId].ParentProcessId = [int]$scaleSnapshot[$scaleProcessId].ParentProcessId
    }
  }
  do {
    $scaleChanged = $false
    foreach ($scaleRow in $Rows) {
      $scaleProcessId = [int]$scaleRow.ProcessId
      $scaleParentId = [int]$scaleRow.ParentProcessId
      if ($scaleExcluded.Contains($scaleProcessId) -or $scaleAdmitted.Contains($scaleProcessId) -or -not $scaleAdmitted.Contains($scaleParentId)) { continue }
      # An old orphan's numeric parent PID cannot make it a descendant of a
      # newly-created process which reused that PID.
      if ([decimal]$scaleRow.StartTimeTicks -lt ([decimal]$scaleKnown[$scaleParentId].StartTimeTicks - 10000)) { continue }
      try { $scaleIdentity = Get-ScaleIdentity $scaleProcessId }
      catch {
        if ($_.CategoryInfo.Category -eq 'ObjectNotFound') {
          Write-ScaleRecord @{ type = 'process-exited'; processId = $scaleProcessId; startTimeTicks = [string]$scaleRow.StartTimeTicks; reason = 'exited-during-discovery' }
        } else { Write-ScaleError 'MEMORY_PROCESS_DISCOVERY_FAILED' $_.Exception.Message @{ processId = $scaleProcessId }; $scaleDiscoveryOkay = $false }
        continue
      }
      if (-not (Test-ScaleCimIdentity $scaleIdentity.StartTimeTicks $scaleRow.StartTimeTicks)) {
        Write-ScaleRecord @{ type = 'process-exited'; processId = $scaleProcessId; startTimeTicks = [string]$scaleRow.StartTimeTicks; reason = 'identity-changed-during-discovery'; actualStartTimeTicks = $scaleIdentity.StartTimeTicks }
        $scaleDiscoveryOkay = $false
        continue
      }
      if ($scaleKnown.ContainsKey($scaleProcessId) -and $scaleKnown[$scaleProcessId].StartTimeTicks -ne $scaleIdentity.StartTimeTicks) { Remove-ScaleProcess $scaleProcessId 'pid-reused' $scaleIdentity.StartTimeTicks }
      if (-not $scaleKnown.ContainsKey($scaleProcessId)) {
        $scaleIdentity.ParentProcessId = $scaleParentId
        $scaleKnown[$scaleProcessId] = $scaleIdentity
        Write-ScaleRecord @{ type = 'process-started'; processId = $scaleProcessId; parentProcessId = $scaleParentId; startTimeTicks = $scaleIdentity.StartTimeTicks; processName = $scaleIdentity.ProcessName }
      }
      [void]$scaleAdmitted.Add($scaleProcessId)
      $scaleChanged = $true
    }
  } while ($scaleChanged)
  return $scaleDiscoveryOkay
}
function Get-ScaleMemoryRows {
  $scaleRows = [System.Collections.Generic.List[object]]::new()
  $scaleQueriesSucceeded = $true
  $scaleObserved = @{}
  # Enumerating once supplies a fresh OS memory snapshot. Refreshing every
  # Get-Process -Id object separately can repeat that system-wide enumeration
  # for each Electron child and destroy the intended 200 ms cadence.
  foreach ($scaleLiveProcess in @(Get-Process -ErrorAction Stop)) {
    if ($scaleKnown.ContainsKey([int]$scaleLiveProcess.Id)) { $scaleObserved[[int]$scaleLiveProcess.Id] = $scaleLiveProcess }
    else { $scaleLiveProcess.Dispose() }
  }
  # Root first: never publish a memory sample after its identity has disappeared.
  $scaleIds = @($RootProcessId) + @($scaleKnown.Keys | Where-Object { $_ -ne $RootProcessId } | Sort-Object)
  foreach ($scaleProcessId in $scaleIds) {
    $scaleProcess = $null
    try {
      if (-not $scaleObserved.ContainsKey($scaleProcessId)) {
        if ($scaleProcessId -eq $RootProcessId) {
          Write-ScaleError 'MEMORY_ROOT_UNAVAILABLE' 'The original root process has exited' @{ processId = $scaleProcessId; expectedStartTimeTicks = $scaleKnown[$scaleProcessId].StartTimeTicks }
          $script:scaleFatal = $true
          break
        }
        Remove-ScaleProcess $scaleProcessId 'exited'
        continue
      }
      $scaleProcess = $scaleObserved[$scaleProcessId]
      $scaleMemoryStart = $scaleProcess.StartTime
      if ($null -eq $scaleMemoryStart) { throw "Process $scaleProcessId has no readable start time during sampling" }
      $scaleActualStart = $scaleMemoryStart.ToUniversalTime().Ticks.ToString([Globalization.CultureInfo]::InvariantCulture)
      if ($scaleActualStart -ne $scaleKnown[$scaleProcessId].StartTimeTicks) {
        if ($scaleProcessId -eq $RootProcessId) {
          Write-ScaleError 'MEMORY_ROOT_IDENTITY_CHANGED' 'The root PID now identifies a different process' @{ processId = $scaleProcessId; expectedStartTimeTicks = $scaleKnown[$scaleProcessId].StartTimeTicks; actualStartTimeTicks = $scaleActualStart }
          $script:scaleFatal = $true
          break
        }
        Remove-ScaleProcess $scaleProcessId 'pid-reused' $scaleActualStart
        continue
      }
      [void]$scaleRows.Add(@{ Id = [int]$scaleProcessId; ProcessName = $scaleProcess.ProcessName; ParentProcessId = $scaleKnown[$scaleProcessId].ParentProcessId;
        StartTimeTicks = $scaleActualStart; WorkingSet64 = $scaleProcess.WorkingSet64; PrivateMemorySize64 = $scaleProcess.PrivateMemorySize64; PeakWorkingSet64 = $scaleProcess.PeakWorkingSet64 })
    } catch {
      if ($scaleProcessId -eq $RootProcessId) {
        Write-ScaleError 'MEMORY_ROOT_UNAVAILABLE' $_.Exception.Message @{ processId = $scaleProcessId; expectedStartTimeTicks = $scaleKnown[$scaleProcessId].StartTimeTicks }
        $script:scaleFatal = $true
        break
      }
      $scaleQueryError = $_
      $scaleHasExited = $scaleQueryError.CategoryInfo.Category -eq 'ObjectNotFound'
      if (-not $scaleHasExited -and $null -ne $scaleProcess) { try { $scaleHasExited = $scaleProcess.HasExited } catch {} }
      if ($scaleHasExited) { Remove-ScaleProcess $scaleProcessId 'exited' }
      else {
        Write-ScaleError 'MEMORY_PROCESS_QUERY_FAILED' $scaleQueryError.Exception.Message @{ processId = $scaleProcessId; expectedStartTimeTicks = $scaleKnown[$scaleProcessId].StartTimeTicks }
        $scaleQueriesSucceeded = $false
      }
    } finally { if ($null -ne $scaleProcess) { $scaleProcess.Dispose() } }
  }
  foreach ($scaleObservedProcess in $scaleObserved.Values) { $scaleObservedProcess.Dispose() }
  return @{ rows = @($scaleRows.ToArray()); succeeded = $scaleQueriesSucceeded }
}

try {
  if ($RootProcessId -eq $PID) { throw 'The monitor cannot measure itself as the root' }
  try { $scaleRoot = Get-ScaleIdentity $RootProcessId }
  catch {
    Write-ScaleError 'MEMORY_ROOT_NOT_FOUND' $_.Exception.Message @{ processId = $RootProcessId }
    $scaleFatal = $true
  }
  if (-not $scaleFatal -and $ExpectedRootStartTicks -and $scaleRoot.StartTimeTicks -ne $ExpectedRootStartTicks) {
    Write-ScaleError 'MEMORY_ROOT_START_MISMATCH' 'The supplied root start-time identity does not match the live process' @{ expectedStartTimeTicks = $ExpectedRootStartTicks; actualStartTimeTicks = $scaleRoot.StartTimeTicks }
    $scaleFatal = $true
  }
  if (-not $scaleFatal) {
    $scaleController = Get-ScaleIdentity $ControllerProcessId
    $scaleMonitor = Get-ScaleIdentity $PID
    $scaleRoot.ParentProcessId = $null
    $scaleKnown[$RootProcessId] = $scaleRoot
    $scaleCim = [powershell]::Create()
    $scaleDiscoveryScript = {
      $ErrorActionPreference = 'Stop'
      Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name -ErrorAction Stop | ForEach-Object {
        if ($null -ne $_.CreationDate) {
          [pscustomobject]@{ ProcessId = [int]$_.ProcessId; ParentProcessId = [int]$_.ParentProcessId; Name = $_.Name;
            StartTimeTicks = $_.CreationDate.ToUniversalTime().Ticks.ToString([Globalization.CultureInfo]::InvariantCulture) }
        }
      }
    }
    Write-ScaleRecord @{ type = 'ready'; rootStartTimeTicks = $scaleRoot.StartTimeTicks; monitorPid = $PID; monitorStartTimeTicks = $scaleMonitor.StartTimeTicks;
      sampleIntervalMs = $SampleIntervalMs; treeIntervalMs = $TreeIntervalMs; maxTreeAgeMs = $scaleMaxTreeAgeMs }
    $scaleNextSampleMs = 0.0
    $scaleNextControllerCheckMs = 0.0
    while (-not $scaleFatal) {
      if ([IO.File]::Exists($StopFile)) { break }
      $scaleNowMs = $scaleClock.Elapsed.TotalMilliseconds
      if ($scaleNowMs -ge $scaleNextControllerCheckMs) {
        try {
          $scaleLiveController = Get-ScaleIdentity $ControllerProcessId
          if ($scaleLiveController.StartTimeTicks -ne $scaleController.StartTimeTicks) { throw 'The controller PID now identifies a different process' }
        } catch {
          Write-ScaleError 'MEMORY_CONTROLLER_EXITED' $_.Exception.Message
          $scaleFatal = $true
          break
        }
        $scaleNextControllerCheckMs = $scaleNowMs + 1000
      }
      if ($null -ne $scaleCimPending -and $scaleCimPending.IsCompleted) {
        try {
          $scaleDiscovered = @($scaleCim.EndInvoke($scaleCimPending))
          if ($scaleCim.Streams.Error.Count -gt 0) { throw ($scaleCim.Streams.Error | Out-String) }
          $scaleDiscoverySucceeded = Receive-ScaleDiscovery $scaleDiscovered
          $scaleDiscoveryGeneration++
          $scaleLastDiscoveryStartedMs = $scaleDiscoveryStartedMs
          $scaleDiscoveryEndedMs = $scaleClock.Elapsed.TotalMilliseconds
          $scaleStaleReported = $false
        } catch {
          $scaleDiscoverySucceeded = $false
          Write-ScaleError 'MEMORY_TREE_DISCOVERY_FAILED' $_.Exception.Message
        } finally { $scaleCimPending = $null }
      }
      if ($null -eq $scaleCimPending -and $scaleClock.Elapsed.TotalMilliseconds -ge $scaleNextDiscoveryMs) {
        $scaleCim.Commands.Clear()
        $scaleCim.Streams.Error.Clear()
        [void]$scaleCim.AddScript($scaleDiscoveryScript.ToString())
        $scaleDiscoveryStartedMs = $scaleClock.Elapsed.TotalMilliseconds
        $scaleNextDiscoveryMs = $scaleDiscoveryStartedMs + $TreeIntervalMs
        $scaleCimPending = $scaleCim.BeginInvoke()
      }
      if ($scaleClock.Elapsed.TotalMilliseconds -ge $scaleNextSampleMs) {
        $scaleSampleStartedMs = $scaleClock.Elapsed.TotalMilliseconds
        $scaleMemory = Get-ScaleMemoryRows
        if ($scaleFatal) { break }
        $scaleTreeAge = if ($null -eq $scaleLastDiscoveryStartedMs) { $null } else { $scaleSampleStartedMs - $scaleLastDiscoveryStartedMs }
        $scaleTreeFresh = $scaleDiscoverySucceeded -and $null -ne $scaleTreeAge -and $scaleTreeAge -le $scaleMaxTreeAgeMs
        if ($null -ne $scaleTreeAge -and $scaleTreeAge -gt $scaleMaxTreeAgeMs -and -not $scaleStaleReported) {
          Write-ScaleError 'MEMORY_TREE_STALE' 'No recent complete CIM process-tree discovery is available' @{ treeAgeMs = $scaleTreeAge; treeGeneration = $scaleDiscoveryGeneration }
          $scaleStaleReported = $true
        }
        $scaleComplete = $scaleTreeFresh -and $scaleMemory.succeeded
        $scaleGapMs = if ($null -eq $scaleLastSampleMs) { $null } else { $scaleSampleStartedMs - $scaleLastSampleMs }
        Write-ScaleRecord @{ type = 'sample'; elapsedMs = $scaleSampleStartedMs; rows = $scaleMemory.rows; complete = [bool]$scaleComplete;
          sampleGapMs = $scaleGapMs; scheduledElapsedMs = $scaleNextSampleMs; latenessMs = [Math]::Max(0, $scaleSampleStartedMs - $scaleNextSampleMs);
          queryDurationMs = $scaleClock.Elapsed.TotalMilliseconds - $scaleSampleStartedMs; treeGeneration = $scaleDiscoveryGeneration;
          treeAgeMs = $scaleTreeAge; treeDiscoveryStartedMs = $scaleLastDiscoveryStartedMs; treeDiscoveryEndedMs = $scaleDiscoveryEndedMs;
          treeDiscoveryPendingStartedMs = $(if ($null -ne $scaleCimPending) { $scaleDiscoveryStartedMs } else { $null });
          treeDiscoveryPending = $null -ne $scaleCimPending; sampleIntervalMs = $SampleIntervalMs; treeIntervalMs = $TreeIntervalMs }
        $scaleSamples++
        if ($scaleComplete) { $scaleCompleteSamples++ }
        $scaleLastSampleMs = $scaleSampleStartedMs
        $scaleNextSampleMs = $scaleSampleStartedMs + $SampleIntervalMs
      }
      $scaleSleepMs = [Math]::Max(1, [Math]::Min(20, $scaleNextSampleMs - $scaleClock.Elapsed.TotalMilliseconds))
      [Threading.Thread]::Sleep([int]$scaleSleepMs)
    }
  }
} catch {
  $scaleFatal = $true
  Write-ScaleError 'MEMORY_MONITOR_FAILED' $_.Exception.Message @{ scriptStackTrace = $_.ScriptStackTrace }
} finally {
  if ($null -ne $scaleCim) {
    try { if ($null -ne $scaleCimPending) { $scaleCim.Stop() }; $scaleCim.Dispose() }
    catch { Write-ScaleError 'MEMORY_DISCOVERY_STOP_FAILED' $_.Exception.Message }
  }
  if ($scaleFatal) { $scaleReason = 'failure' }
  Write-ScaleRecord @{ type = 'stopped'; reason = $scaleReason; samples = $scaleSamples; completeSamples = $scaleCompleteSamples; treeGeneration = $scaleDiscoveryGeneration }
}
