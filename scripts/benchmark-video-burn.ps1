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

  [ValidateRange(2, 32)]
  [int]$CudaDecodeWorkerLimit = 8,

  [ValidateRange(1, 32)]
  [int]$EncoderThreadBudget = 6,

  [switch]$IncludeHotProgress,

  [string]$ReportDirectory = ""
)

$ErrorActionPreference = "Stop"
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$fixtureRoot = (Resolve-Path $FixtureRoot).Path
$FfmpegPath = (Resolve-Path $FfmpegPath).Path
$FfprobePath = (Resolve-Path $FfprobePath).Path

$normalizedWorkerCounts = @($WorkerCounts -split "," | ForEach-Object { $_.Trim() })
if ($normalizedWorkerCounts -notcontains "$CudaDecodeWorkerLimit") {
  throw "CudaDecodeWorkerLimit ($CudaDecodeWorkerLimit) must be included in WorkerCounts ($WorkerCounts)."
}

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

# Verify the actual FFmpeg build before spending time on the long benchmark matrix.
# nvidia-smi alone only proves that the driver/GPU is visible; it does not prove
# that this FFmpeg binary was built with CUDA decode and NVENC encode support.
$ffmpegHwaccels = (& $FfmpegPath -hide_banner -hwaccels 2>&1 | Out-String)
if ($LASTEXITCODE -ne 0 -or $ffmpegHwaccels -notmatch "(?m)^\\s*cuda\\s*$") {
  throw "Selected FFmpeg does not advertise CUDA hardware acceleration: $FfmpegPath"
}
$ffmpegEncoders = (& $FfmpegPath -hide_banner -encoders 2>&1 | Out-String)
if ($LASTEXITCODE -ne 0 -or $ffmpegEncoders -notmatch "(?m)^\\s*V.....\\s+h264_nvenc\\b") {
  throw "Selected FFmpeg does not advertise the h264_nvenc encoder: $FfmpegPath"
}
$ffmpegFilters = (& $FfmpegPath -hide_banner -filters 2>&1 | Out-String)
if ($LASTEXITCODE -ne 0 -or $ffmpegFilters -notmatch "(?m)\\bsubtitles\\b") {
  throw "Selected FFmpeg does not advertise the subtitles/libass filter: $FfmpegPath"
}
Write-Host "FFmpeg capabilities verified: CUDA hwaccel, h264_nvenc and subtitles filter."

if ([string]::IsNullOrWhiteSpace($ReportDirectory)) {
  $ReportDirectory = Join-Path $repoRoot "benchmark-results/video-burn"
}
New-Item -ItemType Directory -Force -Path $ReportDirectory | Out-Null
$ReportDirectory = (Resolve-Path $ReportDirectory).Path

$cases = if ($Case -eq "both") { @("normal", "dense") } else { @($Case) }
$runModes = if ($IncludeHotProgress) { @("without-hot", "with-hot") } else { @("without-hot") }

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

    # Capability-list checks are not enough: exercise the selected FFmpeg binary
    # against the real fixture and the RTX 4060 before starting the long matrix.
    Write-Host "Smoke-testing CUDA decode against $caseName fixture..."
    & $FfmpegPath -hide_banner -loglevel error -hwaccel cuda -i $video -map 0:v:0 -frames:v 1 -f null NUL
    if ($LASTEXITCODE -ne 0) {
      throw "FFmpeg CUDA decode smoke test failed for $video."
    }

    Write-Host "Smoke-testing NVENC encode..."
    & $FfmpegPath -hide_banner -loglevel error -f lavfi -i "color=c=black:s=1280x720:d=0.04" -frames:v 1 -an -c:v h264_nvenc -preset p1 -f null NUL
    if ($LASTEXITCODE -ne 0) {
      throw "FFmpeg h264_nvenc encode smoke test failed."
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
      $env:BILI_E2E_CUDA_DECODE_WORKER_LIMIT = "$CudaDecodeWorkerLimit"
      $env:BILI_E2E_ENCODER_THREAD_BUDGET = "$EncoderThreadBudget"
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
      Write-Host "CUDA decode worker limit: $CudaDecodeWorkerLimit"
      Write-Host "Encoder thread budget: $EncoderThreadBudget"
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
      if (Test-Path -LiteralPath $telemetryPath -PathType Leaf) {
        $samples = @(Import-Csv -LiteralPath $telemetryPath -Header @(
          "timestamp", "powerDrawW", "gpuUtilizationPercent", "memoryUsedMiB",
          "graphicsClockMHz", "memoryClockMHz", "temperatureC"
        ) | ForEach-Object {
          foreach ($field in @("powerDrawW", "gpuUtilizationPercent", "memoryUsedMiB", "graphicsClockMHz", "memoryClockMHz", "temperatureC")) {
            if ($null -ne $_.$field) { $_.$field = $_.$field.Trim() }
          }
          $_
        } | Where-Object { $_.gpuUtilizationPercent -match "^\d+(\.\d+)?$" })
        if ($samples.Count -gt 0) {
          $gpuUtil = @($samples | ForEach-Object { [double]$_.gpuUtilizationPercent })
          $power = @($samples | Where-Object { $_.powerDrawW -match "^\d+(\.\d+)?$" } | ForEach-Object { [double]$_.powerDrawW })
          $vram = @($samples | Where-Object { $_.memoryUsedMiB -match "^\d+(\.\d+)?$" } | ForEach-Object { [double]$_.memoryUsedMiB })
          $clocks = @($samples | Where-Object { $_.graphicsClockMHz -match "^\d+(\.\d+)?$" } | ForEach-Object { [double]$_.graphicsClockMHz })
          $temps = @($samples | Where-Object { $_.temperatureC -match "^\d+(\.\d+)?$" } | ForEach-Object { [double]$_.temperatureC })
          $maxPowerDraw = $null
          $averagePowerDraw = $null
          $maxVramUsed = $null
          $maxGraphicsClock = $null
          $maxTemperature = $null
          if ($power.Count) {
            $maxPowerDraw = ($power | Measure-Object -Maximum).Maximum
            $averagePowerDraw = [math]::Round(($power | Measure-Object -Average).Average, 2)
          }
          if ($vram.Count) { $maxVramUsed = ($vram | Measure-Object -Maximum).Maximum }
          if ($clocks.Count) { $maxGraphicsClock = ($clocks | Measure-Object -Maximum).Maximum }
          if ($temps.Count) { $maxTemperature = ($temps | Measure-Object -Maximum).Maximum }
          $telemetrySummary = [ordered]@{
            sampleCount = $samples.Count
            maxGpuUtilizationPercent = ($gpuUtil | Measure-Object -Maximum).Maximum
            averageGpuUtilizationPercent = [math]::Round(($gpuUtil | Measure-Object -Average).Average, 2)
            maxPowerDrawW = $maxPowerDraw
            averagePowerDrawW = $averagePowerDraw
            maxVramUsedMiB = $maxVramUsed
            maxGraphicsClockMHz = $maxGraphicsClock
            maxTemperatureC = $maxTemperature
            samplesCsv = [System.IO.Path]::GetFileName($telemetryPath)
          }
          $result.environment | Add-Member -NotePropertyName gpuTelemetry -NotePropertyValue $telemetrySummary -Force
          $result | ConvertTo-Json -Depth 100 | Set-Content -LiteralPath $report -Encoding UTF8
          Write-Host ("GPU telemetry: max {0}% utilization, {1:N0} MiB VRAM, {2:N1} W, {3:N0}°C" -f
            $telemetrySummary.maxGpuUtilizationPercent,
            $telemetrySummary.maxVramUsedMiB,
            $telemetrySummary.maxPowerDrawW,
            $telemetrySummary.maxTemperatureC)
        } else {
          Write-Warning "nvidia-smi telemetry file had no parseable samples: $telemetryPath"
        }
      }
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
      if ($result.cudaDecode) {
        Write-Host ("CUDA decode ({0} workers, actual {1}) median: {2:N0} ms; speedup: {3:N2}x" -f
          $result.cudaDecode.workerLimit,
          $result.cudaDecode.samples[0].actualWorkerCount,
          $result.cudaDecode.medianMs,
          $result.cudaDecode.speedupVsSerial)
        Write-Host ("  Speedup vs uniform: {0:N2}x; time saved: {1:N0} ms; SSIM vs serial: {2:N6}" -f
          $result.cudaDecode.speedupVsUniform,
          $result.cudaDecode.timeSavedVsUniformMs,
          $result.cudaDecode.qualityComparison.ssimAll)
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
  Remove-Item Env:BILI_E2E_CUDA_DECODE_WORKER_LIMIT -ErrorAction SilentlyContinue
  Remove-Item Env:BILI_E2E_REPORT_PATH -ErrorAction SilentlyContinue
  Remove-Item Env:BILI_E2E_GPU_INFO -ErrorAction SilentlyContinue
  Remove-Item Env:BILI_E2E_SYSTEM_INFO -ErrorAction SilentlyContinue
  Pop-Location
}
