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

  [string]$EncoderThreadMatrix = "2,4,6,8",

  [switch]$HardwareDecode,

  [string]$FilterComplexThreadMatrix = "0,1,2,4",

  [string]$MinSegmentMatrix = "",

  [ValidateRange(1, 60)]
  [int]$MinSegmentSeconds = 3,

  [switch]$IncludeHotProgress,

  [string]$ReportDirectory = "",

  [ValidateRange(100, 5000)]
  [int]$TelemetryIntervalMs = 250
)

$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "gpu-telemetry.ps1")
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$benchmarkScript = Join-Path $PSScriptRoot "benchmark-video-burn.ps1"

if ([string]::IsNullOrWhiteSpace($ReportDirectory)) {
  $ReportDirectory = Join-Path $repoRoot "benchmark-results/video-burn-thread-matrix"
}
New-Item -ItemType Directory -Force -Path $ReportDirectory | Out-Null
$ReportDirectory = (Resolve-Path $ReportDirectory).Path

# Every invocation gets a fresh run directory. Re-running the same matrix must
# never ingest stale reports from an earlier case, FFmpeg build, or GPU session.
$runStamp = "{0}-{1}" -f (Get-Date -Format "yyyyMMdd-HHmmss-fff"), ([guid]::NewGuid().ToString("N").Substring(0, 8))
$ReportDirectory = Join-Path $ReportDirectory $runStamp
New-Item -ItemType Directory -Force -Path $ReportDirectory | Out-Null

$threadValues = @()
$seenThreads = @{}
foreach ($rawValue in $EncoderThreadMatrix.Split(",")) {
  $value = 0
  $trimmed = $rawValue.Trim()
  if (-not [int]::TryParse($trimmed, [ref]$value) -or $value -lt 1 -or $value -gt 16) {
    throw "EncoderThreadMatrix must contain comma-separated integers in the range 1..16. Invalid value: '$trimmed'."
  }
  if ($seenThreads.ContainsKey($value)) {
    throw "EncoderThreadMatrix must not contain duplicate values: $value."
  }
  $seenThreads[$value] = $true
  $threadValues += $value
}
if ($threadValues.Count -eq 0) {
  throw "EncoderThreadMatrix must contain at least one encoder thread value."
}

$filterThreadValues = @()
$seenFilterThreads = @{}
foreach ($rawValue in $FilterComplexThreadMatrix.Split(",")) {
  $value = 0
  $trimmed = $rawValue.Trim()
  if (-not [int]::TryParse($trimmed, [ref]$value) -or $value -lt 0 -or $value -gt 32) {
    throw "FilterComplexThreadMatrix must contain comma-separated integers in the range 0..32. Invalid value: '$trimmed'."
  }
  if ($seenFilterThreads.ContainsKey($value)) {
    throw "FilterComplexThreadMatrix must not contain duplicate values: $value."
  }
  $seenFilterThreads[$value] = $true
  $filterThreadValues += $value
}
if ($filterThreadValues.Count -eq 0) {
  throw "FilterComplexThreadMatrix must contain at least one filter thread value."
}

$segmentValues = @()
$segmentInput = if ([string]::IsNullOrWhiteSpace($MinSegmentMatrix)) { [string]$MinSegmentSeconds } else { $MinSegmentMatrix }
$seenSegments = @{}
foreach ($rawValue in $segmentInput.Split(",")) {
  $value = 0
  $trimmed = $rawValue.Trim()
  if (-not [int]::TryParse($trimmed, [ref]$value) -or $value -lt 1 -or $value -gt 60) {
    throw "MinSegmentMatrix must contain comma-separated integers in the range 1..60. Invalid value: '$trimmed'."
  }
  if ($seenSegments.ContainsKey($value)) {
    throw "MinSegmentMatrix must not contain duplicate values: $value."
  }
  $seenSegments[$value] = $true
  $segmentValues += $value
}
if ($segmentValues.Count -eq 0) {
  throw "MinSegmentMatrix must contain at least one segment duration."
}

$summaryRows = @()
foreach ($segmentSeconds in $segmentValues) {
  $segmentDirectory = Join-Path $ReportDirectory ("segments-{0}s" -f $segmentSeconds)
  New-Item -ItemType Directory -Force -Path $segmentDirectory | Out-Null

  foreach ($threads in $threadValues) {
    $threadDirectory = Join-Path $segmentDirectory ("threads-{0}" -f $threads)
    New-Item -ItemType Directory -Force -Path $threadDirectory | Out-Null

    foreach ($filterThreads in $filterThreadValues) {
      $filterDirectory = Join-Path $threadDirectory ("filter-threads-{0}" -f $filterThreads)
      New-Item -ItemType Directory -Force -Path $filterDirectory | Out-Null

      Write-Host ""
      Write-Host "=== Segment duration: $segmentSeconds seconds / encoder threads: $threads / filter threads: $filterThreads ==="
  $benchmarkArguments = @{
    FixtureRoot = $FixtureRoot
    FfmpegPath = $FfmpegPath
    FfprobePath = $FfprobePath
    Case = $Case
    WorkerCounts = $WorkerCounts
    MinSegmentSeconds = $segmentSeconds
    EncoderThreads = $threads
    HardwareDecode = [bool]$HardwareDecode
    FilterComplexThreads = $filterThreads
    ReportDirectory = $filterDirectory
    TelemetryIntervalMs = $TelemetryIntervalMs
  }
  if ($IncludeHotProgress) {
    $benchmarkArguments.IncludeHotProgress = $true
  }

  # The child script is invoked in-process and explicitly throws for every
  # failed native benchmark command. $LASTEXITCODE is process-global state and
  # may contain a stale value from an earlier nvidia-smi / pnpm invocation;
  # do not use it as the success signal for a PowerShell script invocation.
  & $benchmarkScript @benchmarkArguments

  $reports = @(Get-ChildItem -LiteralPath $filterDirectory -Filter "*.json" -File)
  $expectedCases = if ($Case -eq "both") { 2 } else { 1 }
  $expectedRunModes = if ($IncludeHotProgress) { 2 } else { 1 }
  $expectedReportCount = $expectedCases * $expectedRunModes
  if ($reports.Count -ne $expectedReportCount) {
    throw "Expected $expectedReportCount benchmark reports for minSegmentSeconds=$segmentSeconds / encoderThreads=$threads, found $($reports.Count) in filterComplexThreads=$filterThreads."
  }

  foreach ($reportFile in $reports) {
    $report = Get-Content -LiteralPath $reportFile.FullName -Raw | ConvertFrom-Json
    $reportedFilterComplexThreads = 0
    if ($null -ne $report.benchmarkTuning.filterComplexThreads) {
      $reportedFilterComplexThreads = [int]$report.benchmarkTuning.filterComplexThreads
    }
    if ($null -eq $report.benchmarkTuning -or
        [int]$report.benchmarkTuning.requestedEncoderThreads -ne $threads -or
        [int]$report.encoder.encoderThreads -ne $threads -or
        [int]$report.benchmarkTuning.minSegmentDurationSeconds -ne $segmentSeconds -or
        $reportedFilterComplexThreads -ne $filterThreads) {
      throw "Benchmark report tuning mismatch for minSegmentSeconds=${segmentSeconds} / encoderThreads=${threads}: $($reportFile.FullName)"
    }

    foreach ($strategyName in @("parallel", "workloadBalanced")) {
      $strategy = $report.$strategyName
      if ($null -eq $strategy) {
        throw "Report is missing strategy '$strategyName': $($reportFile.FullName)"
      }
      foreach ($worker in $strategy.PSObject.Properties) {
        $samples = @($worker.Value.samples)
        $firstSample = if ($samples.Count -gt 0) { $samples[0] } else { $null }
        $telemetry = $worker.Value.runTelemetryStats
        $actualWorkerCount = $null
        if ($null -ne $firstSample) {
          $actualWorkerCount = $firstSample.actualWorkerCount
        }
        $parallelWorkerThreads = $null
        if ($null -ne $actualWorkerCount -and [int]$actualWorkerCount -gt 0) {
          $parallelWorkerThreads = [math]::Max(1, [math]::Min(2, [math]::Floor($threads / [int]$actualWorkerCount)))
        }
        $telemetryReliability = "missing"
        $telemetryAcceptedRuns = 0
        if ($null -ne $telemetry) {
          $telemetryReliability = $telemetry.reliabilityStatus
          $telemetryAcceptedRuns = $telemetry.telemetryAcceptedRunCount
        }
        # Keep older schema reports readable without inventing phase measurements.
        $phaseSummary = Get-BenchmarkPhaseTimingSummary $worker.Value
        $workerBatchMedianMs = $phaseSummary.workerBatchMedianMs
        $concatMedianMs = $phaseSummary.concatMedianMs
        $launchPreparationStats = Get-BenchmarkMetricStats @($samples | ForEach-Object { $_.launchPreparationElapsedMs })
        $frameSummary = Get-BenchmarkWorkerFrameSummary $samples
        $resourceSummary = $worker.Value.workerResourceSummary
        $summaryRows += [pscustomobject]@{
          requestedEncoderThreads = $threads
          hardwareDecode = [bool]$HardwareDecode
          filterComplexThreads = $filterThreads
          parallelWorkerThreads = $parallelWorkerThreads
          minSegmentSeconds = $segmentSeconds
          case = $report.benchmarkContext.case
          runMode = $report.benchmarkContext.runMode
          strategy = $strategyName
          workerLimit = [int]$worker.Name
          actualWorkerCount = $actualWorkerCount
          measuredRuns = $samples.Count
          medianMs = $worker.Value.medianMs
          launchPreparationMedianMs = $launchPreparationStats.median
          workerBatchMedianMs = $workerBatchMedianMs
          concatMedianMs = $concatMedianMs
          frameMetricsStatus = $frameSummary.frameMetricsStatus
          frameSampleCount = $frameSummary.frameSampleCount
          medianEncodedFramesPerRun = $frameSummary.medianEncodedFramesPerRun
          medianWorkerEncodeFps = $frameSummary.medianWorkerEncodeFps
          minWorkerEncodeFps = $frameSummary.minWorkerEncodeFps
          maxWorkerEncodeFps = $frameSummary.maxWorkerEncodeFps
          workerEncodeFpsRange = $frameSummary.workerEncodeFpsRange
          workerResourceSampleCount = if ($null -ne $resourceSummary) { $resourceSummary.workerSampleCount } else { 0 }
          workerCpuUserSecondsMedian = if ($null -ne $resourceSummary) { $resourceSummary.cpuUserSecondsMedian } else { $null }
          workerCpuSystemSecondsMedian = if ($null -ne $resourceSummary) { $resourceSummary.cpuSystemSecondsMedian } else { $null }
          workerRealSecondsMedian = if ($null -ne $resourceSummary) { $resourceSummary.realSecondsMedian } else { $null }
          workerMaxRssMedianKb = if ($null -ne $resourceSummary) { $resourceSummary.maxRssKbMedian } else { $null }
          workerMaxRssPeakKb = if ($null -ne $resourceSummary) { $resourceSummary.maxRssKbPeak } else { $null }
          speedupVsSerial = $worker.Value.speedupVsSerial
          ssimAll = $worker.Value.qualityComparison.ssimAll
          telemetryReliability = $telemetryReliability
          telemetryAcceptedRuns = $telemetryAcceptedRuns
        }
      }
    }
  }
    }
  }
}

if ($summaryRows.Count -eq 0) {
  throw "The segment × encoder × filter thread matrix completed without any comparable worker results."
}

$summaryJson = Join-Path $ReportDirectory "segment-filter-thread-matrix-summary.json"
$summaryCsv = Join-Path $ReportDirectory "segment-filter-thread-matrix-summary.csv"
$summaryArray = @($summaryRows)
ConvertTo-Json -InputObject $summaryArray -Depth 8 | Set-Content -LiteralPath $summaryJson -Encoding UTF8
$summaryRows | Export-Csv -LiteralPath $summaryCsv -NoTypeInformation -Encoding UTF8

Write-Host ""
Write-Host "Segment × encoder × filter thread matrix completed."
Write-Host "Summary JSON: $summaryJson"
Write-Host "Summary CSV: $summaryCsv"
$summaryRows |
  Sort-Object case, runMode, strategy, workerLimit, minSegmentSeconds, requestedEncoderThreads, filterComplexThreads, hardwareDecode |
  Format-Table minSegmentSeconds, requestedEncoderThreads, filterComplexThreads, hardwareDecode, parallelWorkerThreads, case, strategy, workerLimit, actualWorkerCount, medianMs, launchPreparationMedianMs, workerBatchMedianMs, concatMedianMs, medianWorkerEncodeFps, workerEncodeFpsRange, workerCpuUserSecondsMedian, workerCpuSystemSecondsMedian, workerMaxRssPeakKb, speedupVsSerial, telemetryReliability -AutoSize
