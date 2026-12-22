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

  [switch]$IncludeHotProgress,

  [string]$ReportDirectory = ""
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

function ConvertTo-GpuNumber([string]$Value) {
  if ([string]::IsNullOrWhiteSpace($Value)) { return $null }
  $parsed = 0.0
  if ([double]::TryParse($Value.Trim(), [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$parsed)) {
    return $parsed
  }
  return $null
}

function Get-GpuTelemetrySummary($Rows, [string]$CsvName, [string]$StartedAtIso = "", [string]$FinishedAtIso = "") {
  $windowStart = $null
  $windowEnd = $null
  if ($StartedAtIso -and $FinishedAtIso) {
    try {
      $windowStart = [DateTimeOffset]::Parse($StartedAtIso).UtcDateTime
      $windowEnd = [DateTimeOffset]::Parse($FinishedAtIso).UtcDateTime
    } catch {
      return [ordered]@{
        status = "invalid-window"; sampleCount = 0; invalidTimestampCount = 0
        startedAtIso = $StartedAtIso; finishedAtIso = $FinishedAtIso
        samplesCsv = $CsvName
      }
    }
  }

  $selected = @($Rows | Where-Object {
    $null -ne $_.timestampUtc -and
    ($null -eq $windowStart -or $_.timestampUtc -ge $windowStart) -and
    ($null -eq $windowEnd -or $_.timestampUtc -le $windowEnd)
  })
  $summaryStatus = if ($selected.Count -gt 0) { "available" } else { "no-samples" }
  $summaryStartedAt = if ($StartedAtIso) { $StartedAtIso } else { $null }
  $summaryFinishedAt = if ($FinishedAtIso) { $FinishedAtIso } else { $null }
  $summary = [ordered]@{
    status = $summaryStatus
    sampleCount = $selected.Count
    invalidTimestampCount = 0
    startedAtIso = $summaryStartedAt
    finishedAtIso = $summaryFinishedAt
    maxGpuUtilizationPercent = $null
    averageGpuUtilizationPercent = $null
    maxPowerDrawW = $null
    averagePowerDrawW = $null
    maxVramUsedMiB = $null
    averageVramUsedMiB = $null
    maxGraphicsClockMHz = $null
    averageGraphicsClockMHz = $null
    maxMemoryClockMHz = $null
    averageMemoryClockMHz = $null
    maxTemperatureC = $null
    averageTemperatureC = $null
    samplesCsv = $CsvName
  }
  if ($selected.Count -eq 0) { return $summary }

  $metrics = @(
    @{ field = "gpuUtilizationPercent"; max = "maxGpuUtilizationPercent"; avg = "averageGpuUtilizationPercent" },
    @{ field = "powerDrawW"; max = "maxPowerDrawW"; avg = "averagePowerDrawW" },
    @{ field = "memoryUsedMiB"; max = "maxVramUsedMiB"; avg = "averageVramUsedMiB" },
    @{ field = "graphicsClockMHz"; max = "maxGraphicsClockMHz"; avg = "averageGraphicsClockMHz" },
    @{ field = "memoryClockMHz"; max = "maxMemoryClockMHz"; avg = "averageMemoryClockMHz" },
    @{ field = "temperatureC"; max = "maxTemperatureC"; avg = "averageTemperatureC" }
  )
  foreach ($metric in $metrics) {
    $values = @($selected | ForEach-Object { $_.metrics[$metric.field] } | Where-Object { $null -ne $_ })
    if ($values.Count -gt 0) {
      $summary[$metric.max] = ($values | Measure-Object -Maximum).Maximum
      $summary[$metric.avg] = [math]::Round(($values | Measure-Object -Average).Average, 2)
    }
  }
  return $summary
}

function Add-GpuTelemetryToSamples($Items, $Rows, [string]$CsvName) {
  foreach ($item in $Items) {
    $summary = Get-GpuTelemetrySummary $Rows $CsvName $item.startedAtIso $item.finishedAtIso
    $item | Add-Member -NotePropertyName gpuTelemetry -NotePropertyValue $summary -Force
  }
}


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

      $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
      $report = Join-Path $ReportDirectory "$caseName-$runMode-$stamp.json"
      $env:BILI_E2E = "1"
      $env:BILI_E2E_BENCHMARK = "1"
      $env:BILI_E2E_VIDEO = $video
      $env:BILI_E2E_ASS = $ass
      $env:BILI_E2E_HOT = $hotPath
      $env:BILI_E2E_OUTPUT = Join-Path $ReportDirectory "$caseName-$runMode-output.mp4"
      $env:BILI_E2E_FFMPEG = $FfmpegPath
      $env:BILI_E2E_FFPROBE = $FfprobePath
      $env:BILI_E2E_WORKER_COUNTS = $WorkerCounts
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

      Write-Host ""
      Write-Host "=== $caseName / $runMode ==="
      Write-Host "Video: $video"
      Write-Host "ASS: $ass"
      Write-Host "Workers: $WorkerCounts"
      Write-Host "Report: $report"

      try {
        # Sample RTX 4060 Laptop power, utilization, clocks, temperature and VRAM once per second.
        $telemetryArguments = @(
          "--query-gpu=timestamp,power.draw,utilization.gpu,memory.used,clocks.gr,clocks.mem,temperature.gpu",
          "--format=csv,noheader,nounits",
          "--loop=1"
        )
        $telemetryProcess = Start-Process -FilePath $nvidiaSmi.Source -ArgumentList $telemetryArguments -PassThru -WindowStyle Hidden -RedirectStandardOutput $telemetryPath
        Start-Sleep -Milliseconds 500
        pnpm exec vitest run test/task/parallelBurnE2E.test.ts -t "真实 FFmpeg 压制性能对照"
        $benchmarkExitCode = $LASTEXITCODE
      } finally {
        if ($telemetryProcess -and -not $telemetryProcess.HasExited) {
          Stop-Process -Id $telemetryProcess.Id -Force -ErrorAction SilentlyContinue
          $telemetryProcess.WaitForExit()
        }
      }
      if ($benchmarkExitCode -ne 0) {
        throw "Burn benchmark failed for $caseName / $runMode."
      }

      if (-not (Test-Path -LiteralPath $report -PathType Leaf)) {
        throw "Benchmark completed without producing the expected report: $report"
      }

      $result = Get-Content -LiteralPath $report -Raw | ConvertFrom-Json
      $gpuRows = @()
      $invalidTimestampCount = 0
      if (Test-Path -LiteralPath $telemetryPath -PathType Leaf) {
        $rawRows = @(Import-Csv -LiteralPath $telemetryPath -Header @(
          "timestamp", "powerDrawW", "gpuUtilizationPercent", "memoryUsedMiB",
          "graphicsClockMHz", "memoryClockMHz", "temperatureC"
        ))
        foreach ($row in $rawRows) {
          $timestampUtc = $null
          $parsedTimestamp = [DateTimeOffset]::MinValue
          if ([DateTimeOffset]::TryParse(
            ([string]$row.timestamp).Trim(),
            [Globalization.CultureInfo]::InvariantCulture,
            [Globalization.DateTimeStyles]::AssumeLocal,
            [ref]$parsedTimestamp
          )) {
            $timestampUtc = $parsedTimestamp.UtcDateTime
          } else {
            $invalidTimestampCount++
          }
          $metrics = [ordered]@{}
          foreach ($field in @("powerDrawW", "gpuUtilizationPercent", "memoryUsedMiB", "graphicsClockMHz", "memoryClockMHz", "temperatureC")) {
            $metrics[$field] = ConvertTo-GpuNumber $row.$field
          }
          $gpuRows += [pscustomobject]@{ timestampUtc = $timestampUtc; metrics = $metrics }
        }
      }

      # Keep the environment-wide rollup, but also attach telemetry to each timed encode.
      $environmentTelemetry = Get-GpuTelemetrySummary $gpuRows ([System.IO.Path]::GetFileName($telemetryPath))
      $environmentTelemetry["invalidTimestampCount"] = $invalidTimestampCount
      $result.environment | Add-Member -NotePropertyName gpuTelemetry -NotePropertyValue $environmentTelemetry -Force

      Add-GpuTelemetryToSamples @($result.videoOnly) $gpuRows ([System.IO.Path]::GetFileName($telemetryPath))
      Add-GpuTelemetryToSamples @($result.serial) $gpuRows ([System.IO.Path]::GetFileName($telemetryPath))
      foreach ($groupName in @("parallel", "workloadBalanced")) {
        $group = $result.$groupName
        if ($null -eq $group) { continue }
        foreach ($workerGroup in $group.PSObject.Properties) {
          Add-GpuTelemetryToSamples @($workerGroup.Value.samples) $gpuRows ([System.IO.Path]::GetFileName($telemetryPath))
        }
      }

      $result | ConvertTo-Json -Depth 100 | Set-Content -LiteralPath $report -Encoding UTF8
      Write-Host ("GPU telemetry: {0} timestamped samples; {1} invalid timestamps" -f $gpuRows.Count, $invalidTimestampCount)
      Write-Host ("Video-only median: {0:N0} ms" -f $result.videoOnlyMedianMs)
      Write-Host ("Serial ASS median: {0:N0} ms" -f $result.serialMedianMs)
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
  Remove-Item Env:BILI_E2E_REPORT_PATH -ErrorAction SilentlyContinue
  Remove-Item Env:BILI_E2E_GPU_INFO -ErrorAction SilentlyContinue
  Remove-Item Env:BILI_E2E_SYSTEM_INFO -ErrorAction SilentlyContinue
  Pop-Location
}
