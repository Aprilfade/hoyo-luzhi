[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$FixtureRoot,

  [Parameter(Mandatory = $true)]
  [string]$FfmpegPath,

  [Parameter(Mandatory = $true)]
  [string]$FfprobePath,

  [ValidateSet("normal", "dense", "both")]
  [string]$Case = "dense",

  [string]$WorkerCounts = "2,4,6,8,10",

  [ValidateRange(1, 60)]
  [int]$MinSegmentSeconds = 3,

  [ValidateRange(1, 16)]
  [int]$EncoderThreads = 6,

  [switch]$HardwareDecode,

  [ValidateRange(0, 32)]
  [int]$FilterComplexThreads = 0,

  [switch]$IncludeHotProgress,

  [string]$ReportDirectory = "",
  [ValidateRange(100, 5000)]
  [int]$TelemetryIntervalMs = 250
)

$ErrorActionPreference = "Stop"
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$fixtureRoot = (Resolve-Path $FixtureRoot).Path
$FfmpegPath = (Resolve-Path $FfmpegPath).Path
$FfprobePath = (Resolve-Path $FfprobePath).Path

# This benchmark is intentionally scoped to the user's NVIDIA RTX 4060 Laptop GPU (8 GB).
$nvidiaSmi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
if (-not $nvidiaSmi) {
  throw "NVIDIA RTX 4060 Laptop GPU required: nvidia-smi was not found."
}
$gpuIdentity = (& $nvidiaSmi.Source --query-gpu=name,memory.total --format=csv,noheader 2>$null | Select-Object -First 1)
if ($LASTEXITCODE -ne 0 -or
    $gpuIdentity -notmatch "RTX 4060 Laptop GPU" -or
    $gpuIdentity -notmatch "8\d{3} MiB") {
  throw "This benchmark is restricted to NVIDIA GeForce RTX 4060 Laptop GPU with approximately 8 GB VRAM. Detected: $gpuIdentity"
}

foreach ($required in @(
  (Join-Path $fixtureRoot "scripts/verify_video_burn.py"),
  (Join-Path $fixtureRoot "manifests/video-burn.json")
)) {
  if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
    throw "Missing fixture repository file: $required"
  }
}

Write-Host "Verifying fixture sizes and SHA-256 against the private fixture manifest..."
Push-Location $fixtureRoot
try {
  python scripts/verify_video_burn.py
  if ($LASTEXITCODE -ne 0) { throw "Fixture verification failed." }
} finally {
  Pop-Location
}

foreach ($tool in @($FfmpegPath, $FfprobePath)) {
  if (-not (Test-Path -LiteralPath $tool -PathType Leaf)) {
    throw "FFmpeg tool not found: $tool"
  }
}

if ([string]::IsNullOrWhiteSpace($ReportDirectory)) {
  $ReportDirectory = Join-Path $repoRoot "benchmark-results/video-burn"
}
New-Item -ItemType Directory -Force -Path $ReportDirectory | Out-Null
$ReportDirectory = (Resolve-Path $ReportDirectory).Path

$cases = if ($Case -eq "both") { @("normal", "dense") } else { @($Case) }
$runModes = if ($IncludeHotProgress) { @("without-hot", "with-hot") } else { @("without-hot") }

. (Join-Path $PSScriptRoot "gpu-telemetry.ps1")


Push-Location (Join-Path $repoRoot "packages/shared")
try {
  foreach ($caseName in $cases) {
    $video = Join-Path $fixtureRoot "video-burn/$caseName/$caseName-1080p.mp4"
    $ass = Join-Path $fixtureRoot "video-burn/$caseName/$caseName-1080p.ass"
    $hot = Join-Path $fixtureRoot "video-burn/$caseName/$caseName-hotprogress.mp4"

    foreach ($input in @($video, $ass)) {
      if (-not (Test-Path -LiteralPath $input -PathType Leaf)) {
        throw "Missing $caseName benchmark input: $input"
      }
      $stream = [System.IO.File]::OpenRead($input)
      try {
        $buffer = New-Object byte[] 40
        $read = $stream.Read($buffer, 0, $buffer.Length)
        $prefix = [System.Text.Encoding]::ASCII.GetString($buffer, 0, $read)
      } finally {
        $stream.Dispose()
      }
      if ($prefix.StartsWith("version https://git-lfs.github.com/spec/v1")) {
        throw "Git LFS pointer detected instead of real file: $input. Run 'git lfs pull' in the fixture repository."
      }
    }

    foreach ($runMode in $runModes) {
      $hotPath = ""
      if ($runMode -eq "with-hot") {
        if (-not (Test-Path -LiteralPath $hot -PathType Leaf)) {
          throw "Missing hot-progress fixture: $hot"
        }
        $hotPath = $hot
      }

      $stamp = "{0}-{1}" -f (Get-Date -Format "yyyyMMdd-HHmmss-fff"), ([guid]::NewGuid().ToString("N").Substring(0, 8))
      $report = Join-Path $ReportDirectory "$caseName-$runMode-$stamp.json"
      $env:BILI_E2E = "1"
      $env:BILI_E2E_BENCHMARK = "1"
      $env:BILI_E2E_VIDEO = $video
      $env:BILI_E2E_ASS = $ass
      $env:BILI_E2E_HOT = $hotPath
      $env:BILI_E2E_OUTPUT = Join-Path $ReportDirectory "$caseName-$runMode-$stamp-output.mp4"
      $env:BILI_E2E_FFMPEG = $FfmpegPath
      $env:BILI_E2E_FFPROBE = $FfprobePath
      $env:BILI_E2E_WORKER_COUNTS = $WorkerCounts
      $env:BILI_E2E_MIN_SEGMENT_SECONDS = [string]$MinSegmentSeconds
      $env:BILI_E2E_ENCODER_THREADS = [string]$EncoderThreads
      $env:BILI_E2E_HARDWARE_DECODE = if ($HardwareDecode) { "1" } else { "0" }
      $env:BILI_E2E_FILTER_COMPLEX_THREADS = [string]$FilterComplexThreads
      $env:BILI_E2E_REPORT_PATH = $report
      $gpuInfo = $null
      if (Get-Command nvidia-smi -ErrorAction SilentlyContinue) {
        $gpuInfo = (& $nvidiaSmi.Source --query-gpu=name,driver_version,memory.total,memory.used,utilization.gpu,power.draw,power.limit,power.default_limit,power.max_limit,clocks.gr,temperature.gpu --format=csv,noheader 2>$null) -join "; "
      }
      $env:BILI_E2E_GPU_INFO = $gpuInfo
      $systemInfo = [ordered]@{
        computer = Get-CimInstance -ClassName Win32_ComputerSystem -ErrorAction SilentlyContinue |
          Select-Object Manufacturer, Model
        bios = Get-CimInstance -ClassName Win32_BIOS -ErrorAction SilentlyContinue |
          Select-Object SMBIOSBIOSVersion, ReleaseDate
        activePowerScheme = (& powercfg.exe /getactivescheme 2>$null | Out-String).Trim()
        displayAdapters = @(Get-CimInstance -ClassName Win32_VideoController -ErrorAction SilentlyContinue |
          Select-Object Name, DriverVersion, CurrentHorizontalResolution, CurrentVerticalResolution, CurrentRefreshRate)
      }
      $env:BILI_E2E_SYSTEM_INFO = $systemInfo | ConvertTo-Json -Depth 6 -Compress
      $telemetryPath = Join-Path $ReportDirectory "$caseName-$runMode-$stamp-gpu.csv"
      $telemetryProcess = $null
      $telemetryStarted = $false
      $telemetryExitedUnexpectedly = $false
      $telemetryExitCode = 0
      $baselineBeforeStartedAtIso = $null
      $baselineBeforeFinishedAtIso = $null
      $baselineAfterStartedAtIso = $null
      $baselineAfterFinishedAtIso = $null

      Write-Host ""
      Write-Host "=== $caseName / $runMode ==="
      Write-Host "Video: $video"
      Write-Host "ASS: $ass"
      Write-Host "Workers: $WorkerCounts"
      Write-Host "Minimum segment: $MinSegmentSeconds seconds"
      Write-Host "Encoder threads: $EncoderThreads"
      Write-Host "Hardware decode (NVDEC): $([bool]$HardwareDecode)"
      Write-Host "Complex filter threads: $(if ($FilterComplexThreads -eq 0) { 'FFmpeg default' } else { $FilterComplexThreads })"
      Write-Host "Report: $report"

      try {
        # Sample RTX 4060 Laptop power, utilization, clocks, temperature and VRAM at the configured interval.
        $telemetryArguments = @(
          "--query-gpu=timestamp,power.draw,utilization.gpu,memory.used,clocks.gr,clocks.mem,temperature.gpu",
          "--format=csv,noheader,nounits",
          "-lms",
          "$TelemetryIntervalMs"
        )
        $telemetryProcess = Start-Process -FilePath $nvidiaSmi.Source -ArgumentList $telemetryArguments -PassThru -WindowStyle Hidden -RedirectStandardOutput $telemetryPath
        $telemetryStarted = $true
        Start-Sleep -Milliseconds 500
        if ($telemetryProcess.HasExited) {
          $telemetryExitedUnexpectedly = $true
          $telemetryExitCode = $telemetryProcess.ExitCode
          throw "nvidia-smi telemetry process exited during startup (exit code $telemetryExitCode)."
        }
        $baselineBeforeStartedAtIso = [DateTimeOffset]::UtcNow.ToString("o")
        Start-Sleep -Seconds 3
        $baselineBeforeFinishedAtIso = [DateTimeOffset]::UtcNow.ToString("o")
        pnpm exec vitest run test/task/parallelBurnE2E.test.ts -t "真实 FFmpeg 压制性能对照"
        $benchmarkExitCode = $LASTEXITCODE
        if ($benchmarkExitCode -eq 0) {
          $baselineAfterStartedAtIso = [DateTimeOffset]::UtcNow.ToString("o")
          Start-Sleep -Seconds 3
          $baselineAfterFinishedAtIso = [DateTimeOffset]::UtcNow.ToString("o")
        }
      } finally {
        if ($telemetryProcess) {
          if (-not $telemetryProcess.HasExited) {
            Stop-Process -Id $telemetryProcess.Id -Force -ErrorAction SilentlyContinue
            $telemetryProcess.WaitForExit()
          } else {
            $telemetryExitedUnexpectedly = $true
            $telemetryExitCode = $telemetryProcess.ExitCode
          }
        }
      }
      if ($telemetryExitedUnexpectedly) {
        throw "nvidia-smi telemetry process exited before the harness stopped it (exit code $telemetryExitCode). The benchmark report is not accepted."
      }
      if ($benchmarkExitCode -ne 0) {
        throw "Burn benchmark failed for $caseName / $runMode."
      }

      if (-not (Test-Path -LiteralPath $report -PathType Leaf)) {
        throw "Benchmark completed without producing the expected report: $report"
      }

      $result = Get-Content -LiteralPath $report -Raw | ConvertFrom-Json
      $reportedFilterComplexThreads = 0
      if ($null -ne $result.benchmarkTuning.filterComplexThreads) {
        $reportedFilterComplexThreads = [int]$result.benchmarkTuning.filterComplexThreads
      }
      if ($null -eq $result.benchmarkTuning -or
          [int]$result.benchmarkTuning.minSegmentDurationSeconds -ne $MinSegmentSeconds -or
          [int]$result.benchmarkTuning.requestedEncoderThreads -ne $EncoderThreads -or
          [bool]$result.benchmarkTuning.hardwareDecode -ne [bool]$HardwareDecode -or
          $reportedFilterComplexThreads -ne $FilterComplexThreads) {
        throw "Benchmark report tuning values do not match the requested harness configuration."
      }
      if ([int]$result.encoder.encoderThreads -ne $EncoderThreads -or
          [bool]$result.encoder.decode -ne [bool]$HardwareDecode) {
        throw "Benchmark report encoder settings do not match the requested harness configuration."
      }
      [void](Assert-BenchmarkReportCompleteness $result 3 @($WorkerCounts.Split(",") | ForEach-Object { [int]$_.Trim() }))
      $result | Add-Member -NotePropertyName benchmarkContext -NotePropertyValue ([ordered]@{
        case = $caseName
        runMode = $runMode
        includesHotProgress = ($runMode -eq "with-hot")
        configuredWorkerLimits = @($WorkerCounts.Split(",") | ForEach-Object { [int]$_.Trim() })
        minSegmentDurationSeconds = $MinSegmentSeconds
        requestedEncoderThreads = $EncoderThreads
        hardwareDecode = [bool]$HardwareDecode
        filterComplexThreads = $FilterComplexThreads
        plannerSaturationProbeLimit = 10
        note = "Worker limit 10 is a planner saturation probe and is not eligible for a default recommendation."
      }) -Force
      $gpuRows = @()
      $invalidTimestampCount = 0
      if (Test-Path -LiteralPath $telemetryPath -PathType Leaf) {
        $rawRows = @(Import-Csv -LiteralPath $telemetryPath -Header @(
          "timestamp", "powerDrawW", "gpuUtilizationPercent", "memoryUsedMiB",
          "graphicsClockMHz", "memoryClockMHz", "temperatureC"
        ))
        foreach ($row in $rawRows) {
          $timestampUtc = ConvertTo-GpuTimestampUtc ([string]$row.timestamp)
          if ($null -eq $timestampUtc) {
            $invalidTimestampCount++
          }
          $metrics = [ordered]@{}
          foreach ($field in @("powerDrawW", "gpuUtilizationPercent", "memoryUsedMiB", "graphicsClockMHz", "memoryClockMHz", "temperatureC")) {
            $metrics[$field] = ConvertTo-GpuNumber $row.$field
          }
          $gpuRows += [pscustomobject]@{ timestampUtc = $timestampUtc; metrics = $metrics }
        }
      }

      $validSampleCount = @($gpuRows | Where-Object { $null -ne $_.timestampUtc }).Count
      $telemetryProcessStatus = Get-GpuTelemetryProcessStatus $telemetryStarted $telemetryExitedUnexpectedly $telemetryExitCode (Test-Path -LiteralPath $telemetryPath -PathType Leaf) $validSampleCount
      if ($telemetryProcessStatus.status -ne "stopped-by-harness") {
        throw "GPU telemetry is incomplete ($($telemetryProcessStatus.status)); refusing to accept benchmark results."
      }

      # Keep the environment-wide rollup, but also attach telemetry to each timed encode.
      $environmentTelemetry = Get-GpuTelemetrySummary $gpuRows ([System.IO.Path]::GetFileName($telemetryPath))
      $environmentTelemetry["invalidTimestampCount"] = $invalidTimestampCount
      $result.environment | Add-Member -NotePropertyName gpuTelemetry -NotePropertyValue $environmentTelemetry -Force
      $result.environment | Add-Member -NotePropertyName gpuTelemetryProcess -NotePropertyValue $telemetryProcessStatus -Force
      $result.environment | Add-Member -NotePropertyName gpuTelemetryIntervalMs -NotePropertyValue $TelemetryIntervalMs -Force
      $result.environment | Add-Member -NotePropertyName gpuTelemetryBaseline -NotePropertyValue ([ordered]@{
        before = Get-GpuTelemetrySummary $gpuRows ([System.IO.Path]::GetFileName($telemetryPath)) $baselineBeforeStartedAtIso $baselineBeforeFinishedAtIso
        after = Get-GpuTelemetrySummary $gpuRows ([System.IO.Path]::GetFileName($telemetryPath)) $baselineAfterStartedAtIso $baselineAfterFinishedAtIso
        note = "Whole-GPU idle-window reference; includes OS, display, and background activity."
      }) -Force

      Add-GpuTelemetryToSamples @($result.videoOnly) $gpuRows ([System.IO.Path]::GetFileName($telemetryPath)) $TelemetryIntervalMs $result.environment.gpuTelemetryBaseline.before
      Add-GpuTelemetryToSamples @($result.serial) $gpuRows ([System.IO.Path]::GetFileName($telemetryPath)) $TelemetryIntervalMs $result.environment.gpuTelemetryBaseline.before
      foreach ($groupName in @("parallel", "workloadBalanced")) {
        $group = $result.$groupName
        if ($null -eq $group) { continue }
        foreach ($workerGroup in $group.PSObject.Properties) {
          Add-GpuTelemetryToSamples @($workerGroup.Value.samples) $gpuRows ([System.IO.Path]::GetFileName($telemetryPath)) $TelemetryIntervalMs $result.environment.gpuTelemetryBaseline.before
          $workerRunStats = Get-BenchmarkRunTelemetryStats $workerGroup.Value.samples
          $workerGroup.Value | Add-Member -NotePropertyName runTelemetryStats -NotePropertyValue $workerRunStats -Force
          $configuredWorkerLimit = [int]$workerGroup.Name
          $workerGroup.Value | Add-Member -NotePropertyName configuredWorkerLimit -NotePropertyValue $configuredWorkerLimit -Force
          $workerGroup.Value | Add-Member -NotePropertyName isPlannerSaturationProbe -NotePropertyValue ($configuredWorkerLimit -eq 10) -Force
          $workerGroup.Value | Add-Member -NotePropertyName recommendationEligible -NotePropertyValue ($configuredWorkerLimit -ne 10) -Force
        }
      }

      if ($null -ne $result.parallel -and $null -ne $result.workloadBalanced) {
        foreach ($workloadGroup in $result.workloadBalanced.PSObject.Properties) {
          $uniformGroup = $null
          foreach ($candidate in $result.parallel.PSObject.Properties) {
            if ($candidate.Name -eq $workloadGroup.Name) {
              $uniformGroup = $candidate.Value
              break
            }
          }
          if ($null -ne $uniformGroup -and $null -ne $uniformGroup.runTelemetryStats -and $null -ne $workloadGroup.Value.runTelemetryStats) {
            $tierComparison = Get-BenchmarkTierComparison $uniformGroup.runTelemetryStats $workloadGroup.Value.runTelemetryStats
            $workloadGroup.Value | Add-Member -NotePropertyName telemetryComparisonVsUniform -NotePropertyValue $tierComparison -Force
          }
        }
      }

      $result | ConvertTo-Json -Depth 100 | Set-Content -LiteralPath $report -Encoding UTF8
      Write-Host ("GPU telemetry: {0} valid timestamped samples; {1} invalid timestamps; requested interval {2}ms" -f $validSampleCount, $invalidTimestampCount, $TelemetryIntervalMs)
      Write-Host ("Video-only median: {0:N0} ms" -f $result.videoOnlyMedianMs)
      Write-Host ("Serial ASS median: {0:N0} ms" -f $result.serialMedianMs)
      $displaySamples = @()
      $displaySamples += @($result.videoOnly)
      $displaySamples += @($result.serial)
      foreach ($sample in $displaySamples) {
        if ($null -ne $sample.gpuTelemetryCoverage) {
          Write-Host ("  GPU coverage: {0}% ({1}/{2}); max gap {3}ms; duplicates {4}" -f
            $sample.gpuTelemetryCoverage.coveragePercent,
            $sample.gpuTelemetryCoverage.sampleCount,
            $sample.gpuTelemetryCoverage.expectedSampleCount,
            $sample.gpuTelemetryCoverage.maxGapMs,
            $sample.gpuTelemetryCoverage.duplicateSampleCount)
        }
      }
      Write-Host ("Estimated ASS overhead: {0:N0} ms ({1:N1}%)" -f
        $result.estimatedSubtitleOverheadMs,
        $result.estimatedSubtitleOverheadPercent)
      foreach ($worker in $result.parallel.PSObject.Properties) {
        Write-Host ("{0} workers (actual {1}) median: {2:N0} ms; speedup: {3:N2}x" -f
          $worker.Name,
          $worker.Value.samples[0].actualWorkerCount,
          $worker.Value.medianMs,
          $worker.Value.speedupVsSerial)
        Write-Host ("  SSIM vs serial reference: {0:N6}" -f
          $worker.Value.qualityComparison.ssimAll)
        $stats = $worker.Value.runTelemetryStats
        Write-Host ("  Repeats: {0} ({1} runs); telemetry: {2} ({3}/{4} accepted)" -f
          $stats.runCountStatus,
          $stats.runCount,
          $stats.reliabilityStatus,
          $stats.telemetryAcceptedRunCount,
          $stats.runCount)
        Write-Host ("  Elapsed median: {0:N0} ± {1:N0}ms; GPU avg power median: {2}W; peak temp median: {3}C; peak VRAM median: {4}MiB" -f
          $stats.elapsedMs.median,
          $stats.elapsedMs.standardDeviation,
          $(if ($null -ne $stats.gpuAveragePowerW.median) { "{0:N1}" -f $stats.gpuAveragePowerW.median } else { "n/a" }),
          $(if ($null -ne $stats.gpuPeakTemperatureC.median) { "{0:N1}" -f $stats.gpuPeakTemperatureC.median } else { "n/a" }),
          $(if ($null -ne $stats.gpuPeakVramMiB.median) { "{0:N0}" -f $stats.gpuPeakVramMiB.median } else { "n/a" }))
      }
      foreach ($worker in $result.workloadBalanced.PSObject.Properties) {
        Write-Host ("{0} workers workload-balanced (actual {1}) median: {2:N0} ms; speedup: {3:N2}x" -f
          $worker.Name,
          $worker.Value.samples[0].actualWorkerCount,
          $worker.Value.medianMs,
          $worker.Value.speedupVsSerial)
        Write-Host ("  Speedup vs uniform: {0:N2}x; time saved: {1:N0} ms" -f
          $worker.Value.speedupVsUniform,
          $worker.Value.timeSavedVsUniformMs)
        Write-Host ("  SSIM vs serial: {0:N6}; SSIM vs uniform: {1:N6}" -f
          $worker.Value.qualityComparison.ssimAll,
          $worker.Value.qualityComparison.ssimVsUniformAll)
        $stats = $worker.Value.runTelemetryStats
        Write-Host ("  Repeats: {0} ({1} runs); telemetry: {2} ({3}/{4} accepted)" -f
          $stats.runCountStatus,
          $stats.runCount,
          $stats.reliabilityStatus,
          $stats.telemetryAcceptedRunCount,
          $stats.runCount)
        Write-Host ("  Elapsed median: {0:N0} ± {1:N0}ms; GPU avg power median: {2}W; peak temp median: {3}C; peak VRAM median: {4}MiB" -f
          $stats.elapsedMs.median,
          $stats.elapsedMs.standardDeviation,
          $(if ($null -ne $stats.gpuAveragePowerW.median) { "{0:N1}" -f $stats.gpuAveragePowerW.median } else { "n/a" }),
          $(if ($null -ne $stats.gpuPeakTemperatureC.median) { "{0:N1}" -f $stats.gpuPeakTemperatureC.median } else { "n/a" }),
          $(if ($null -ne $stats.gpuPeakVramMiB.median) { "{0:N0}" -f $stats.gpuPeakVramMiB.median } else { "n/a" }))
        $comparison = $worker.Value.telemetryComparisonVsUniform
        if ($null -ne $comparison) {
          if ($comparison.status -eq "comparable") {
            Write-Host ("  Telemetry comparison vs uniform: comparable; elapsed {0:N1}%; GPU power {1:N1}W; peak temp {2:N1}C; peak VRAM {3:N0}MiB" -f
              $comparison.elapsedMedianDeltaPercent,
              $comparison.gpuAveragePowerMedianDeltaW,
              $comparison.gpuPeakTemperatureMedianDeltaC,
              $comparison.gpuPeakVramMedianDeltaMiB)
          } else {
            Write-Host ("  Telemetry comparison vs uniform: {0}; deltas suppressed" -f $comparison.status)
          }
        }
      }
    }
  }
} finally {
  Remove-Item Env:BILI_E2E -ErrorAction SilentlyContinue
  Remove-Item Env:BILI_E2E_BENCHMARK -ErrorAction SilentlyContinue
  Remove-Item Env:BILI_E2E_VIDEO -ErrorAction SilentlyContinue
  Remove-Item Env:BILI_E2E_ASS -ErrorAction SilentlyContinue
  Remove-Item Env:BILI_E2E_HOT -ErrorAction SilentlyContinue
  Remove-Item Env:BILI_E2E_OUTPUT -ErrorAction SilentlyContinue
  Remove-Item Env:BILI_E2E_FFMPEG -ErrorAction SilentlyContinue
  Remove-Item Env:BILI_E2E_FFPROBE -ErrorAction SilentlyContinue
  Remove-Item Env:BILI_E2E_WORKER_COUNTS -ErrorAction SilentlyContinue
  Remove-Item Env:BILI_E2E_MIN_SEGMENT_SECONDS -ErrorAction SilentlyContinue
  Remove-Item Env:BILI_E2E_ENCODER_THREADS -ErrorAction SilentlyContinue
  Remove-Item Env:BILI_E2E_HARDWARE_DECODE -ErrorAction SilentlyContinue
  Remove-Item Env:BILI_E2E_REPORT_PATH -ErrorAction SilentlyContinue
  Remove-Item Env:BILI_E2E_GPU_INFO -ErrorAction SilentlyContinue
  Remove-Item Env:BILI_E2E_SYSTEM_INFO -ErrorAction SilentlyContinue
  Pop-Location
}
