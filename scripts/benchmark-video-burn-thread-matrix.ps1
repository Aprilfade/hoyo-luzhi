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

  [ValidateRange(1, 60)]
  [int]$MinSegmentSeconds = 3,

  [switch]$IncludeHotProgress,

  [string]$ReportDirectory = "",

  [ValidateRange(100, 5000)]
  [int]$TelemetryIntervalMs = 250
)

$ErrorActionPreference = "Stop"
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

$summaryRows = @()
foreach ($threads in $threadValues) {
  $threadDirectory = Join-Path $ReportDirectory ("threads-{0}" -f $threads)
  New-Item -ItemType Directory -Force -Path $threadDirectory | Out-Null

  Write-Host ""
  Write-Host "=== Encoder thread matrix: $threads ==="
  $benchmarkArguments = @{
    FixtureRoot = $FixtureRoot
    FfmpegPath = $FfmpegPath
    FfprobePath = $FfprobePath
    Case = $Case
    WorkerCounts = $WorkerCounts
    MinSegmentSeconds = $MinSegmentSeconds
    EncoderThreads = $threads
    ReportDirectory = $threadDirectory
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

  $reports = @(Get-ChildItem -LiteralPath $threadDirectory -Filter "*.json" -File)
  $expectedCases = if ($Case -eq "both") { 2 } else { 1 }
  $expectedRunModes = if ($IncludeHotProgress) { 2 } else { 1 }
  $expectedReportCount = $expectedCases * $expectedRunModes
  if ($reports.Count -ne $expectedReportCount) {
    throw "Expected $expectedReportCount benchmark reports for encoderThreads=$threads, found $($reports.Count)."
  }

  foreach ($reportFile in $reports) {
    $report = Get-Content -LiteralPath $reportFile.FullName -Raw | ConvertFrom-Json
    if ($null -eq $report.benchmarkTuning -or
        [int]$report.benchmarkTuning.requestedEncoderThreads -ne $threads -or
        [int]$report.encoder.encoderThreads -ne $threads -or
        [int]$report.benchmarkTuning.minSegmentDurationSeconds -ne $MinSegmentSeconds) {
      throw "Benchmark report tuning mismatch: $($reportFile.FullName)"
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
        $summaryRows += [pscustomobject]@{
          requestedEncoderThreads = $threads
          parallelWorkerThreads = $parallelWorkerThreads
          minSegmentSeconds = $MinSegmentSeconds
          case = $report.benchmarkContext.case
          runMode = $report.benchmarkContext.runMode
          strategy = $strategyName
          workerLimit = [int]$worker.Name
          actualWorkerCount = $actualWorkerCount
          measuredRuns = $samples.Count
          medianMs = $worker.Value.medianMs
          speedupVsSerial = $worker.Value.speedupVsSerial
          ssimAll = $worker.Value.qualityComparison.ssimAll
          telemetryReliability = $telemetryReliability
          telemetryAcceptedRuns = $telemetryAcceptedRuns
        }
      }
    }
  }
}

if ($summaryRows.Count -eq 0) {
  throw "The encoder thread matrix completed without any comparable worker results."
}

$summaryJson = Join-Path $ReportDirectory "encoder-thread-matrix-summary.json"
$summaryCsv = Join-Path $ReportDirectory "encoder-thread-matrix-summary.csv"
$summaryArray = @($summaryRows)
ConvertTo-Json -InputObject $summaryArray -Depth 8 | Set-Content -LiteralPath $summaryJson -Encoding UTF8
$summaryRows | Export-Csv -LiteralPath $summaryCsv -NoTypeInformation -Encoding UTF8

Write-Host ""
Write-Host "Encoder thread matrix completed."
Write-Host "Summary JSON: $summaryJson"
Write-Host "Summary CSV: $summaryCsv"
$summaryRows |
  Sort-Object case, runMode, strategy, workerLimit, requestedEncoderThreads |
  Format-Table requestedEncoderThreads, parallelWorkerThreads, case, strategy, workerLimit, actualWorkerCount, medianMs, speedupVsSerial, telemetryReliability -AutoSize
