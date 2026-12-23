$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "gpu-telemetry.ps1")

function Assert-Equal($Actual, $Expected, [string]$Message) {
  if ($Actual -ne $Expected) {
    throw "$Message Expected '$Expected', got '$Actual'."
  }
}

$filterMatrix = @(ConvertTo-ValidatedIntegerMatrix "0, 1,2,4" 0 32 "FilterComplexThreadMatrix")
Assert-Equal ($filterMatrix -join ",") "0,1,2,4" "Filter thread matrix parsing accepts zero/default and explicit values"
$singleFilterMatrix = @(ConvertTo-ValidatedIntegerMatrix "0" 0 32 "FilterComplexThreadMatrix")
Assert-Equal ($singleFilterMatrix -join ",") "0" "Filter thread matrix accepts a single default value"
foreach ($invalidMatrix in @("", "33", "-1", "1.5", "1,1", "0,abc")) {
  $matrixRejected = $false
  try { [void](ConvertTo-ValidatedIntegerMatrix $invalidMatrix 0 32 "FilterComplexThreadMatrix") } catch { $matrixRejected = $true }
  Assert-Equal $matrixRejected $true "Invalid filter thread matrix '$invalidMatrix' must be rejected"
}


$phaseSummary = Get-BenchmarkPhaseTimingSummary ([pscustomobject]@{
  phaseTimingSummary = @{
    "worker-batch" = @{ medianMs = 1250 }
    concat = @{ medianMs = 340 }
  }
})
Assert-Equal $phaseSummary.workerBatchMedianMs 1250 "Worker batch phase median extraction"
Assert-Equal $phaseSummary.concatMedianMs 340 "Concat phase median extraction"

$legacyPhaseSummary = Get-BenchmarkPhaseTimingSummary ([pscustomobject]@{})
Assert-Equal $legacyPhaseSummary.workerBatchMedianMs $null "Legacy report worker phase remains null"
Assert-Equal $legacyPhaseSummary.concatMedianMs $null "Legacy report concat phase remains null"

$partialPhaseSummary = Get-BenchmarkPhaseTimingSummary ([pscustomobject]@{
  phaseTimingSummary = @{ concat = @{ medianMs = 220 } }
})
Assert-Equal $partialPhaseSummary.workerBatchMedianMs $null "Missing worker phase remains null"
Assert-Equal $partialPhaseSummary.concatMedianMs 220 "Available concat phase is retained"

$rows = @(
  [pscustomobject]@{
    timestampUtc = [DateTime]::Parse("2026-12-23T09:00:00Z").ToUniversalTime()
    metrics = @{ gpuUtilizationPercent = 20.0; powerDrawW = 35.0; memoryUsedMiB = 3000.0; graphicsClockMHz = 1200.0; memoryClockMHz = 7000.0; temperatureC = 60.0 }
  },
  [pscustomobject]@{
    timestampUtc = [DateTime]::Parse("2026-12-23T09:00:01Z").ToUniversalTime()
    metrics = @{ gpuUtilizationPercent = 80.0; powerDrawW = 75.0; memoryUsedMiB = 5000.0; graphicsClockMHz = 2400.0; memoryClockMHz = 8000.0; temperatureC = 75.0 }
  },
  [pscustomobject]@{
    timestampUtc = [DateTime]::Parse("2026-12-23T09:00:02Z").ToUniversalTime()
    metrics = @{ gpuUtilizationPercent = 99.0; powerDrawW = 100.0; memoryUsedMiB = 7000.0; graphicsClockMHz = 2600.0; memoryClockMHz = 9000.0; temperatureC = 85.0 }
  }
)

# Offset timestamps must compare correctly against UTC-normalized samples.
$window = Get-GpuTelemetrySummary $rows "test.csv" "2026-12-23T17:00:00+08:00" "2026-12-23T17:00:01+08:00"
Assert-Equal $window.status "available" "Window status"
Assert-Equal $window.sampleCount 2 "Window sample count"
Assert-Equal $window.maxGpuUtilizationPercent 80.0 "Window max utilization"
Assert-Equal $window.averagePowerDrawW 55.0 "Window average power"
Assert-Equal $window.maxVramUsedMiB 5000.0 "Window max VRAM"
Assert-Equal $window.maxTemperatureC 75.0 "Window max temperature"
Assert-Equal $window.metricSampleCounts.gpuUtilizationPercent 2 "Window utilization metric sample count"
Assert-Equal $window.metricSampleCounts.powerDrawW 2 "Window power metric sample count"

$empty = Get-GpuTelemetrySummary $rows "test.csv" "2026-12-23T10:00:00Z" "2026-12-23T10:00:01Z"
Assert-Equal $empty.status "no-samples" "Empty window status"
Assert-Equal $empty.sampleCount 0 "Empty window sample count"
Assert-Equal $empty.maxPowerDrawW $null "Empty window power must remain null"

$invalid = Get-GpuTelemetrySummary $rows "test.csv" "not-a-date" "also-not-a-date"
Assert-Equal $invalid.status "invalid-window" "Invalid window status"
$reversed = Get-GpuTelemetrySummary $rows "test.csv" "2026-12-23T09:00:02Z" "2026-12-23T09:00:00Z"
Assert-Equal $reversed.status "invalid-window" "Reversed window status"

$partialRows = @(
  [pscustomobject]@{
    timestampUtc = [DateTime]::Parse("2026-12-23T09:00:00Z").ToUniversalTime()
    metrics = @{ gpuUtilizationPercent = 50.0; powerDrawW = $null; memoryUsedMiB = 4000.0; graphicsClockMHz = $null; memoryClockMHz = 7000.0; temperatureC = 65.0 }
  }
)
$partial = Get-GpuTelemetrySummary $partialRows "test.csv" "2026-12-23T09:00:00Z" "2026-12-23T09:00:00Z"
Assert-Equal $partial.status "available" "Partial telemetry status"
Assert-Equal $partial.invalidMetricCount 2 "Missing metric count"
Assert-Equal $partial.averagePowerDrawW $null "Missing power remains null"
Assert-Equal $partial.metricSampleCounts.gpuUtilizationPercent 1 "Partial utilization metric count"
Assert-Equal $partial.metricSampleCounts.powerDrawW 0 "Partial power metric count"

Assert-Equal (ConvertTo-GpuNumber " 12.5 ") 12.5 "Invariant numeric parsing"
Assert-Equal (ConvertTo-GpuNumber "N/A") $null "Unavailable numeric parsing"
Assert-Equal (ConvertTo-GpuNumber "NaN") $null "NaN numeric parsing must be rejected"
Assert-Equal (ConvertTo-GpuNumber "Infinity") $null "Infinite numeric parsing must be rejected"

$duplicateMetricRows = @(
  [pscustomobject]@{
    timestampUtc = [DateTime]::Parse("2026-12-23T09:00:00Z").ToUniversalTime()
    metrics = @{ gpuUtilizationPercent = 20.0; powerDrawW = 40.0 }
  },
  [pscustomobject]@{
    timestampUtc = [DateTime]::Parse("2026-12-23T09:00:00Z").ToUniversalTime()
    metrics = @{ gpuUtilizationPercent = 100.0; powerDrawW = 100.0 }
  },
  [pscustomobject]@{
    timestampUtc = [DateTime]::Parse("2026-12-23T09:00:01Z").ToUniversalTime()
    metrics = @{ gpuUtilizationPercent = 80.0; powerDrawW = 60.0 }
  }
)
$deduplicatedSummary = Get-GpuTelemetrySummary $duplicateMetricRows "duplicates.csv"
Assert-Equal $deduplicatedSummary.sampleCount 2 "Duplicate timestamps must not inflate summary sample count"
Assert-Equal $deduplicatedSummary.duplicateSampleCount 1 "Summary duplicate timestamp count"
Assert-Equal $deduplicatedSummary.averageGpuUtilizationPercent 50.0 "Duplicate timestamps must not overweight GPU utilization"
Assert-Equal $deduplicatedSummary.averagePowerDrawW 50.0 "Duplicate timestamps must not overweight power"

$nonFiniteRows = @(
  [pscustomobject]@{
    timestampUtc = [DateTime]::Parse("2026-12-23T09:00:00Z").ToUniversalTime()
    metrics = @{ gpuUtilizationPercent = [double]::NaN; powerDrawW = [double]::PositiveInfinity }
  },
  [pscustomobject]@{
    timestampUtc = [DateTime]::Parse("2026-12-23T09:00:01Z").ToUniversalTime()
    metrics = @{ gpuUtilizationPercent = 60.0; powerDrawW = 50.0 }
  }
)
$nonFiniteSummary = Get-GpuTelemetrySummary $nonFiniteRows "non-finite.csv"
Assert-Equal $nonFiniteSummary.metricSampleCounts.gpuUtilizationPercent 1 "NaN GPU utilization must be excluded"
Assert-Equal $nonFiniteSummary.metricSampleCounts.powerDrawW 1 "Infinite power must be excluded"
# Six metrics are tracked per row; two are non-finite and the remaining eight are absent.
Assert-Equal $nonFiniteSummary.invalidMetricCount 10 "Non-finite and missing GPU metrics must count as invalid"

$nvidiaTimestamp = ConvertTo-GpuTimestampUtc "2026/12/23 17:00:00.250"
Assert-Equal ($null -ne $nvidiaTimestamp) $true "NVIDIA millisecond timestamp parsing"
Assert-Equal $nvidiaTimestamp.Millisecond 250 "NVIDIA timestamp millisecond precision"
Assert-Equal (ConvertTo-GpuTimestampUtc "not-a-timestamp") $null "Invalid NVIDIA timestamp parsing"
Assert-Equal (ConvertTo-GpuTimestampUtc "") $null "Empty NVIDIA timestamp parsing"

$item = [pscustomobject]@{ startedAtIso = "2026-12-23T09:00:00Z"; finishedAtIso = "2026-12-23T09:00:01Z" }
Add-GpuTelemetryToSamples @($item) $rows "test.csv"
Assert-Equal $item.gpuTelemetry.sampleCount 2 "Sample telemetry attachment"
Assert-Equal $item.gpuTelemetryAttribution.scope "whole-gpu-task-window" "GPU telemetry attribution scope"
Assert-Equal $item.gpuTelemetryAttribution.sharedAcrossWorkers $false "Serial task GPU attribution"
Assert-Equal $item.gpuTelemetryAttribution.perWorkerGpuAttributionAvailable $false "No false per-worker GPU attribution"

$parallelItem = [pscustomobject]@{
  startedAtIso = "2026-12-23T09:00:00Z"
  finishedAtIso = "2026-12-23T09:00:01Z"
  actualWorkerCount = 4
  workerLimit = 4
}
Add-GpuTelemetryToSamples @($parallelItem) $rows "test.csv" 250
Assert-Equal $parallelItem.gpuTelemetryAttribution.sharedAcrossWorkers $true "Parallel workers share whole-GPU telemetry"
Assert-Equal $parallelItem.gpuTelemetryAttribution.actualWorkerCount 4 "Actual worker count attribution metadata"
Assert-Equal $parallelItem.gpuTelemetryAttribution.perWorkerGpuAttributionAvailable $false "Parallel GPU data is not per-worker"

$idleBaseline = [ordered]@{
  status = "available"
  averagePowerDrawW = 40.0
  averageTemperatureC = 60.0
  averageGpuUtilizationPercent = 10.0
  averageVramUsedMiB = 3500.0
}
$deltaItem = [pscustomobject]@{
  startedAtIso = "2026-12-23T09:00:00Z"
  finishedAtIso = "2026-12-23T09:00:01Z"
  actualWorkerCount = 4
  workerLimit = 4
}
Add-GpuTelemetryToSamples @($deltaItem) $rows "test.csv" 250 $idleBaseline
Assert-Equal $deltaItem.gpuTelemetryDeltaFromIdleBefore.baselineStatus "available" "Idle baseline status"
Assert-Equal $deltaItem.gpuTelemetryDeltaFromIdleBefore.averagePowerDrawDeltaW 15.0 "Average power delta from idle"
Assert-Equal $deltaItem.gpuTelemetryDeltaFromIdleBefore.averageTemperatureDeltaC 7.5 "Average temperature delta from idle"
Assert-Equal $deltaItem.gpuTelemetryDeltaFromIdleBefore.averageGpuUtilizationDeltaPercent 40.0 "GPU utilization delta from idle"
Assert-Equal $deltaItem.gpuTelemetryDeltaFromIdleBefore.averageVramUsedDeltaMiB 500.0 "VRAM delta from idle"
Assert-Equal $deltaItem.gpuTelemetryDeltaFromIdleBefore.scope "whole-gpu-task-window-vs-pre-run-idle" "Idle delta scope"

$coverageRows = @()
foreach ($ms in @(0, 250, 500, 750, 1000)) {
  $coverageRows += [pscustomobject]@{
    timestampUtc = [DateTime]::Parse("2026-12-23T09:00:00Z").ToUniversalTime().AddMilliseconds($ms)
    metrics = @{}
  }
}
$coverage = Get-GpuTelemetryCoverage $coverageRows "2026-12-23T09:00:00Z" "2026-12-23T09:00:01Z" 250
Assert-Equal $coverage.status "available" "Full sampling coverage status"
Assert-Equal $coverage.expectedSampleCount 5 "Expected sample count"
Assert-Equal $coverage.sampleCount 5 "Actual sample count"
Assert-Equal $coverage.coveragePercent 100 "Sampling coverage percent"
Assert-Equal $coverage.medianIntervalMs 250 "Median sampling interval"
Assert-Equal $coverage.maxGapMs 250 "Maximum sampling gap"

$duplicateRows = @($coverageRows[0], $coverageRows[0], $coverageRows[1], $coverageRows[2], $coverageRows[3], $coverageRows[4])
$duplicateCoverage = Get-GpuTelemetryCoverage $duplicateRows "2026-12-23T09:00:00Z" "2026-12-23T09:00:01Z" 250
Assert-Equal $duplicateCoverage.status "available" "Duplicate sample coverage status"
Assert-Equal $duplicateCoverage.sampleCount 5 "Duplicate samples must not inflate sample count"
Assert-Equal $duplicateCoverage.duplicateSampleCount 1 "Duplicate sample count"

$middleOnlyCoverage = Get-GpuTelemetryCoverage @($coverageRows[2]) "2026-12-23T09:00:00Z" "2026-12-23T09:00:01Z" 250
Assert-Equal $middleOnlyCoverage.status "low-coverage" "Single middle sample status"
Assert-Equal $middleOnlyCoverage.maxGapMs 500 "Window edge gaps must be included"

$lowCoverageRows = @($coverageRows[0], $coverageRows[4])
$lowCoverage = Get-GpuTelemetryCoverage $lowCoverageRows "2026-12-23T09:00:00Z" "2026-12-23T09:00:01Z" 250
Assert-Equal $lowCoverage.status "low-coverage" "Low sampling coverage status"
Assert-Equal $lowCoverage.coveragePercent 40 "Low sampling coverage percent"

$invalidCoverage = Get-GpuTelemetryCoverage $coverageRows "2026-12-23T09:00:01Z" "2026-12-23T09:00:00Z" 250
Assert-Equal $invalidCoverage.status "invalid-window" "Invalid coverage window"

$processOk = Get-GpuTelemetryProcessStatus $true $false 0 $true 3
Assert-Equal $processOk.status "stopped-by-harness" "Expected telemetry process stop"
Assert-Equal $processOk.validSampleCount 3 "Telemetry valid sample count"

$processEarlyExit = Get-GpuTelemetryProcessStatus $true $true 7 $true 2
Assert-Equal $processEarlyExit.status "exited-unexpectedly" "Unexpected telemetry process exit"
Assert-Equal $processEarlyExit.exitCode 7 "Unexpected telemetry process exit code"

$processNoOutput = Get-GpuTelemetryProcessStatus $true $false 0 $false 0
Assert-Equal $processNoOutput.status "missing-output" "Missing telemetry CSV"

$processNoSamples = Get-GpuTelemetryProcessStatus $true $false 0 $true 0
Assert-Equal $processNoSamples.status "no-valid-samples" "Empty telemetry CSV"

$metricStats = Get-BenchmarkMetricStats @(100, 200, 300, $null)
Assert-Equal $metricStats.count 3 "Metric stats ignore null values"
Assert-Equal $metricStats.mean 200.0 "Metric stats mean"
Assert-Equal $metricStats.median 200.0 "Metric stats median"
Assert-Equal $metricStats.standardDeviation 81.65 "Metric stats population standard deviation"
Assert-Equal $metricStats.min 100.0 "Metric stats minimum"
Assert-Equal $metricStats.max 300.0 "Metric stats maximum"

$evenMetricStats = Get-BenchmarkMetricStats @(10, 20, 30, 40)
Assert-Equal $evenMetricStats.median 25.0 "Even metric stats median"
$emptyMetricStats = Get-BenchmarkMetricStats @($null, $null)
Assert-Equal $emptyMetricStats.count 0 "Empty metric stats count"
Assert-Equal $emptyMetricStats.median $null "Empty metric stats median"

$runStats = Get-BenchmarkRunTelemetryStats @(
  [pscustomobject]@{
    elapsedMs = 1000
    actualWorkerCount = 2
    gpuTelemetry = @{ sampleCount = 5; metricSampleCounts = @{ gpuUtilizationPercent = 5; powerDrawW = 5 }; averageGpuUtilizationPercent = 50; maxGpuUtilizationPercent = 70; averagePowerDrawW = 60; maxPowerDrawW = 90; averageGraphicsClockMHz = 1800; averageMemoryClockMHz = 7000; averageTemperatureC = 65; maxTemperatureC = 75; averageVramUsedMiB = 4000; maxVramUsedMiB = 4500 }
    gpuTelemetryDeltaFromIdleBefore = @{ averagePowerDrawDeltaW = 20 }
    gpuTelemetryCoverage = @{ status = "available"; coveragePercent = 100 }
  },
  [pscustomobject]@{
    elapsedMs = 1200
    actualWorkerCount = 4
    gpuTelemetry = @{ sampleCount = 5; metricSampleCounts = @{ gpuUtilizationPercent = 4; powerDrawW = 5 }; averageGpuUtilizationPercent = 60; maxGpuUtilizationPercent = 80; averagePowerDrawW = 80; maxPowerDrawW = 110; averageGraphicsClockMHz = 1900; averageMemoryClockMHz = 7200; averageTemperatureC = 70; maxTemperatureC = 80; averageVramUsedMiB = 5000; maxVramUsedMiB = 5500 }
    gpuTelemetryDeltaFromIdleBefore = @{ averagePowerDrawDeltaW = 40 }
    gpuTelemetryCoverage = @{ status = "available"; coveragePercent = 80 }
  },
  [pscustomobject]@{
    elapsedMs = 5000
    actualWorkerCount = 8
    gpuTelemetry = @{ sampleCount = 5; metricSampleCounts = @{ gpuUtilizationPercent = 5; powerDrawW = 5 }; averagePowerDrawW = 200; maxPowerDrawW = 250; averageTemperatureC = 90; maxTemperatureC = 95; averageVramUsedMiB = 7000; maxVramUsedMiB = 7800 }
    gpuTelemetryDeltaFromIdleBefore = @{ averagePowerDrawDeltaW = 160 }
    gpuTelemetryCoverage = @{ status = "low-coverage"; coveragePercent = 20 }
  }
)
Assert-Equal $runStats.runCount 3 "Repeated run stats count"
Assert-Equal $runStats.runCountStatus "sufficient-runs" "Three runs meet the recommended repeat count"
Assert-Equal $runStats.telemetryAcceptedRunCount 2 "Only sufficiently sampled runs accepted"
Assert-Equal $runStats.telemetryRejectedRunCount 1 "Low-coverage run rejected"
Assert-Equal $runStats.reliabilityStatus "partial-telemetry" "Partial telemetry reliability status"
Assert-Equal $runStats.elapsedMs.median 1200.0 "Repeated run elapsed median"
Assert-Equal $runStats.elapsedMs.standardDeviation 1840.29 "Repeated run elapsed deviation"
Assert-Equal $runStats.gpuAveragePowerW.median 70.0 "Repeated run GPU power median excludes low coverage"
Assert-Equal $runStats.gpuAverageUtilizationPercent.median 55.0 "Repeated run GPU utilization median excludes low coverage"
Assert-Equal $runStats.gpuPeakUtilizationPercent.median 75.0 "Repeated run GPU utilization peak median"
Assert-Equal $runStats.gpuAverageGraphicsClockMHz.median 1850.0 "Repeated run graphics clock median"
Assert-Equal $runStats.gpuAverageMemoryClockMHz.median 7100.0 "Repeated run memory clock median"
Assert-Equal $runStats.gpuCoveragePercent.min 20.0 "Repeated run minimum GPU coverage"
Assert-Equal $runStats.actualWorkerCount.max 8.0 "Actual worker count stats"
Assert-Equal $runStats.actualWorkerCount.max 8.0 "Actual worker count stats"

$timestampOnlySample = [pscustomobject]@{
  elapsedMs = 1000
  actualWorkerCount = 4
  gpuTelemetry = @{ sampleCount = 5; metricSampleCounts = @{ gpuUtilizationPercent = 0; powerDrawW = 0 } }
  gpuTelemetryCoverage = @{ status = "available"; coveragePercent = 100 }
}
$timestampOnlyStats = Get-BenchmarkRunTelemetryStats @($timestampOnlySample)
Assert-Equal $timestampOnlyStats.telemetryAcceptedRunCount 0 "Timestamp coverage without GPU metrics must be rejected"
Assert-Equal $timestampOnlyStats.reliabilityStatus "insufficient-telemetry" "Missing primary GPU metrics must not be reported as reliable"

$singleRunSample = [pscustomobject]@{ elapsedMs = 100; gpuTelemetryCoverage = @{ status = "available"; coveragePercent = 100 }; gpuTelemetry = @{} }
$singleRunStats = Get-BenchmarkRunTelemetryStats @($singleRunSample)
Assert-Equal $singleRunStats.runCountStatus "insufficient-runs" "Single run is flagged as insufficient"

$uniformComparisonStats = [ordered]@{
  reliabilityStatus = "reliable"
  runCount = 3
  telemetryAcceptedRunCount = 3
  actualWorkerCount = @{ count = 3; min = 4.0; max = 4.0; median = 4.0 }
  elapsedMs = @{ median = 1000.0 }
  gpuAveragePowerW = @{ median = 70.0 }
  gpuAverageUtilizationPercent = @{ median = 50.0 }
  gpuAverageGraphicsClockMHz = @{ median = 1800.0 }
  gpuAverageMemoryClockMHz = @{ median = 7000.0 }
  gpuPeakTemperatureC = @{ median = 75.0 }
  gpuPeakVramMiB = @{ median = 4500.0 }
}
$workloadComparisonStats = [ordered]@{
  reliabilityStatus = "reliable"
  runCount = 3
  telemetryAcceptedRunCount = 3
  actualWorkerCount = @{ count = 3; min = 4.0; max = 4.0; median = 4.0 }
  elapsedMs = @{ median = 900.0 }
  gpuAveragePowerW = @{ median = 65.0 }
  gpuAverageUtilizationPercent = @{ median = 60.0 }
  gpuAverageGraphicsClockMHz = @{ median = 1900.0 }
  gpuAverageMemoryClockMHz = @{ median = 7200.0 }
  gpuPeakTemperatureC = @{ median = 72.0 }
  gpuPeakVramMiB = @{ median = 4300.0 }
}
$tierComparison = Get-BenchmarkTierComparison $uniformComparisonStats $workloadComparisonStats
Assert-Equal $tierComparison.status "comparable" "Tier comparison requires reliable telemetry"
Assert-Equal $tierComparison.elapsedMedianDeltaMs -100.0 "Workload elapsed median delta"
Assert-Equal $tierComparison.elapsedMedianDeltaPercent -10.0 "Workload elapsed median delta percent"
Assert-Equal $tierComparison.gpuAveragePowerMedianDeltaW -5.0 "Workload GPU power median delta"
Assert-Equal $tierComparison.gpuAverageUtilizationMedianDeltaPercent 10.0 "Workload GPU utilization median delta"
Assert-Equal $tierComparison.gpuAverageGraphicsClockMedianDeltaMHz 100.0 "Workload graphics clock median delta"
Assert-Equal $tierComparison.gpuAverageMemoryClockMedianDeltaMHz 200.0 "Workload memory clock median delta"
Assert-Equal $tierComparison.gpuPeakTemperatureMedianDeltaC -3.0 "Workload peak temperature median delta"
Assert-Equal $tierComparison.gpuPeakVramMedianDeltaMiB -200.0 "Workload peak VRAM median delta"
Assert-Equal $tierComparison.workerCountMatch $true "Actual worker counts match"

$tooFewRunsStats = [ordered]@{
  reliabilityStatus = "reliable"
  runCount = 1
  telemetryAcceptedRunCount = 1
  actualWorkerCount = @{ count = 1; min = 4.0; max = 4.0; median = 4.0 }
  elapsedMs = @{ median = 1000.0 }
  gpuAveragePowerW = @{ median = 70.0 }
  gpuPeakTemperatureC = @{ median = 75.0 }
  gpuPeakVramMiB = @{ median = 4500.0 }
}
$tooFewRunsComparison = Get-BenchmarkTierComparison $tooFewRunsStats $tooFewRunsStats
Assert-Equal $tooFewRunsComparison.status "insufficient-runs" "One run cannot support a strategy comparison"
Assert-Equal $tooFewRunsComparison.elapsedMedianDeltaMs $null "Insufficient runs suppress comparison deltas"

$mismatchedWorkerStats = [ordered]@{
  reliabilityStatus = "reliable"
  runCount = 3
  telemetryAcceptedRunCount = 3
  actualWorkerCount = @{ count = 3; min = 6.0; max = 6.0; median = 6.0 }
  elapsedMs = @{ median = 900.0 }
  gpuAveragePowerW = @{ median = 65.0 }
  gpuPeakTemperatureC = @{ median = 72.0 }
  gpuPeakVramMiB = @{ median = 4300.0 }
}
$mismatchedComparison = Get-BenchmarkTierComparison $uniformComparisonStats $mismatchedWorkerStats
Assert-Equal $mismatchedComparison.status "worker-count-mismatch" "Different actual worker counts are not compared"
Assert-Equal $mismatchedComparison.elapsedMedianDeltaMs $null "Worker mismatch suppresses comparison deltas"

$lowCoverageStats = [ordered]@{
  reliabilityStatus = "partial-telemetry"
  runCount = 3
  telemetryAcceptedRunCount = 2
  actualWorkerCount = $workloadComparisonStats.actualWorkerCount
  elapsedMs = $workloadComparisonStats.elapsedMs
  gpuAveragePowerW = $workloadComparisonStats.gpuAveragePowerW
  gpuPeakTemperatureC = $workloadComparisonStats.gpuPeakTemperatureC
  gpuPeakVramMiB = $workloadComparisonStats.gpuPeakVramMiB
}
$unreliableComparison = Get-BenchmarkTierComparison $uniformComparisonStats $lowCoverageStats
Assert-Equal $unreliableComparison.status "insufficient-telemetry" "Unreliable tiers are not comparable"
Assert-Equal $unreliableComparison.gpuAveragePowerMedianDeltaW $null "Unreliable telemetry suppresses GPU deltas"

$completeSamples = @(
  [pscustomobject]@{ startedAtIso = "2026-12-23T09:00:00Z"; finishedAtIso = "2026-12-23T09:00:01Z"; elapsedMs = 1000; workerLimit = 4; actualWorkerCount = 4 },
  [pscustomobject]@{ startedAtIso = "2026-12-23T09:00:02Z"; finishedAtIso = "2026-12-23T09:00:03Z"; elapsedMs = 1000; workerLimit = 4; actualWorkerCount = 4 },
  [pscustomobject]@{ startedAtIso = "2026-12-23T09:00:04Z"; finishedAtIso = "2026-12-23T09:00:05Z"; elapsedMs = 1000; workerLimit = 4; actualWorkerCount = 4 }
)
$completeTier = [pscustomobject]@{
  samples = $completeSamples
  qualityComparison = @{ ssimAll = 0.99 }
}
$completeReport = [pscustomobject]@{
  schemaVersion = 4
  parallel = [pscustomobject]@{ "4" = $completeTier }
  workloadBalanced = [pscustomobject]@{ "4" = $completeTier }
}
Assert-Equal (Assert-BenchmarkReportCompleteness $completeReport 3 @(4)) $true "Complete report accepted"
$schemaV6Report = [pscustomobject]@{
  schemaVersion = 6
  parallel = [pscustomobject]@{ "4" = $completeTier }
  workloadBalanced = [pscustomobject]@{ "4" = $completeTier }
}
Assert-Equal (Assert-BenchmarkReportCompleteness $schemaV6Report 3 @(4)) $true "Schema v6 report accepted"
function New-SamplePhaseTimings([int]$StartSecond) {
  $sampleStart = [DateTimeOffset]::Parse("2026-12-23T09:00:00Z").AddSeconds($StartSecond)
  $workerEnd = $sampleStart.AddMilliseconds(800)
  $concatStart = $sampleStart.AddMilliseconds(1800)
  $sampleFinish = $sampleStart.AddSeconds(2)
  return @(
    @{ phase = "worker-batch"; startedAtIso = $sampleStart.ToString("o"); finishedAtIso = $workerEnd.ToString("o"); elapsedMs = 800 },
    @{ phase = "concat"; startedAtIso = $concatStart.ToString("o"); finishedAtIso = $sampleFinish.ToString("o"); elapsedMs = 200 }
  )
}
$phaseTimings = New-SamplePhaseTimings 0
$schemaV7Samples = @(
  [pscustomobject]@{ startedAtIso = "2026-12-23T09:00:00Z"; finishedAtIso = "2026-12-23T09:00:02Z"; elapsedMs = 2000; workerLimit = 4; actualWorkerCount = 4; phaseTimings = $phaseTimings },
  [pscustomobject]@{ startedAtIso = "2026-12-23T09:00:02Z"; finishedAtIso = "2026-12-23T09:00:04Z"; elapsedMs = 2000; workerLimit = 4; actualWorkerCount = 4; phaseTimings = (New-SamplePhaseTimings 2) },
  [pscustomobject]@{ startedAtIso = "2026-12-23T09:00:04Z"; finishedAtIso = "2026-12-23T09:00:06Z"; elapsedMs = 2000; workerLimit = 4; actualWorkerCount = 4; phaseTimings = (New-SamplePhaseTimings 4) }
)
$schemaV7Tier = [pscustomobject]@{
  samples = $schemaV7Samples
  qualityComparison = @{ ssimAll = 0.99 }
  phaseTimingSummary = @{
    "worker-batch" = @{ sampleCount = 3; medianMs = 800 }
    concat = @{ sampleCount = 3; medianMs = 200 }
  }
}
$schemaV7Report = [pscustomobject]@{
  schemaVersion = 7
  parallel = [pscustomobject]@{ "4" = $schemaV7Tier }
  workloadBalanced = [pscustomobject]@{ "4" = $schemaV7Tier }
}
Assert-Equal (Assert-BenchmarkReportCompleteness $schemaV7Report 3 @(4)) $true "Schema v7 report with phase timings accepted"

$schemaV8Samples = @(
  [pscustomobject]@{ startedAtIso = "2026-12-23T09:00:00Z"; finishedAtIso = "2026-12-23T09:00:02Z"; elapsedMs = 2000; workerLimit = 4; actualWorkerCount = 4; phaseTimings = $phaseTimings; launchPreparationElapsedMs = 300 },
  [pscustomobject]@{ startedAtIso = "2026-12-23T09:00:02Z"; finishedAtIso = "2026-12-23T09:00:04Z"; elapsedMs = 2000; workerLimit = 4; actualWorkerCount = 4; phaseTimings = (New-SamplePhaseTimings 2); launchPreparationElapsedMs = 400 },
  [pscustomobject]@{ startedAtIso = "2026-12-23T09:00:04Z"; finishedAtIso = "2026-12-23T09:00:06Z"; elapsedMs = 2000; workerLimit = 4; actualWorkerCount = 4; phaseTimings = (New-SamplePhaseTimings 4); launchPreparationElapsedMs = 500 }
)
$schemaV8Tier = [pscustomobject]@{
  samples = $schemaV8Samples
  qualityComparison = @{ ssimAll = 0.99 }
  phaseTimingSummary = $schemaV7Tier.phaseTimingSummary
  launchPreparationTimingSummary = @{ sampleCount = 3; medianMs = 400 }
}
$schemaV8Report = [pscustomobject]@{
  schemaVersion = 8
  parallel = [pscustomobject]@{ "4" = $schemaV8Tier }
  workloadBalanced = [pscustomobject]@{ "4" = $schemaV8Tier }
}
Assert-Equal (Assert-BenchmarkReportCompleteness $schemaV8Report 3 @(4)) $true "Schema v8 report with launch preparation timings accepted"


$resourceStats = [pscustomobject]@{
  cpuUserSeconds = 0.5
  cpuSystemSeconds = 0.1
  realSeconds = 0.7
  maxRssKb = 65536
}
$resourceWorkers = @(1..4 | ForEach-Object { [pscustomobject]@{ benchmarkStats = $resourceStats } })
$schemaV10Samples = @(
  [pscustomobject]@{ startedAtIso = "2026-12-23T09:00:00Z"; finishedAtIso = "2026-12-23T09:00:02Z"; elapsedMs = 2000; workerLimit = 4; actualWorkerCount = 4; phaseTimings = $phaseTimings; launchPreparationElapsedMs = 300; workerTimings = $resourceWorkers },
  [pscustomobject]@{ startedAtIso = "2026-12-23T09:00:02Z"; finishedAtIso = "2026-12-23T09:00:04Z"; elapsedMs = 2000; workerLimit = 4; actualWorkerCount = 4; phaseTimings = (New-SamplePhaseTimings 2); launchPreparationElapsedMs = 400; workerTimings = $resourceWorkers },
  [pscustomobject]@{ startedAtIso = "2026-12-23T09:00:04Z"; finishedAtIso = "2026-12-23T09:00:06Z"; elapsedMs = 2000; workerLimit = 4; actualWorkerCount = 4; phaseTimings = (New-SamplePhaseTimings 4); launchPreparationElapsedMs = 500; workerTimings = $resourceWorkers }
)
$schemaV10Tier = [pscustomobject]@{
  samples = $schemaV10Samples
  qualityComparison = @{ ssimAll = 0.99 }
  phaseTimingSummary = $schemaV7Tier.phaseTimingSummary
  launchPreparationTimingSummary = @{ sampleCount = 3; medianMs = 400 }
}
$schemaV10Report = [pscustomobject]@{
  schemaVersion = 10
  benchmarkTuning = @{ collectWorkerResourceStats = $true }
  parallel = [pscustomobject]@{ "4" = $schemaV10Tier }
  workloadBalanced = [pscustomobject]@{ "4" = $schemaV10Tier }
}
Assert-Equal (Assert-BenchmarkReportCompleteness $schemaV10Report 3 @(4)) $true "Schema v10 with per-worker resource stats accepted"

$missingResourceStatsSample = [pscustomobject]@{
  startedAtIso = "2026-12-23T09:00:00Z"
  finishedAtIso = "2026-12-23T09:00:02Z"
  elapsedMs = 2000
  workerLimit = 4
  actualWorkerCount = 4
  phaseTimings = $phaseTimings
  launchPreparationElapsedMs = 300
  workerTimings = @($resourceWorkers[0], $resourceWorkers[1])
}
$missingResourceStatsTier = [pscustomobject]@{
  samples = @($missingResourceStatsSample, $schemaV10Samples[1], $schemaV10Samples[2])
  qualityComparison = @{ ssimAll = 0.99 }
  phaseTimingSummary = $schemaV7Tier.phaseTimingSummary
  launchPreparationTimingSummary = @{ sampleCount = 3; medianMs = 400 }
}
$missingResourceStatsReport = [pscustomobject]@{
  schemaVersion = 10
  benchmarkTuning = @{ collectWorkerResourceStats = $true }
  parallel = [pscustomobject]@{ "4" = $missingResourceStatsTier }
  workloadBalanced = [pscustomobject]@{ "4" = $schemaV10Tier }
}
$missingResourceStatsRejected = $false
try { [void](Assert-BenchmarkReportCompleteness $missingResourceStatsReport 3 @(4)) } catch { $missingResourceStatsRejected = $true }
Assert-Equal $missingResourceStatsRejected $true "Schema v10 report missing worker resource metrics is rejected"

$missingPreparationTier = [pscustomobject]@{
  samples = @($schemaV8Samples[0], $schemaV8Samples[1], [pscustomobject]@{
    startedAtIso = "2026-12-23T09:00:04Z"; finishedAtIso = "2026-12-23T09:00:06Z"; elapsedMs = 2000; workerLimit = 4; actualWorkerCount = 4
    phaseTimings = (New-SamplePhaseTimings 4)
  })
  qualityComparison = @{ ssimAll = 0.99 }
  phaseTimingSummary = $schemaV7Tier.phaseTimingSummary
  launchPreparationTimingSummary = @{ sampleCount = 3; medianMs = 400 }
}
$missingPreparationReport = [pscustomobject]@{
  schemaVersion = 8
  parallel = [pscustomobject]@{ "4" = $missingPreparationTier }
  workloadBalanced = [pscustomobject]@{ "4" = $schemaV8Tier }
}
$missingPreparationRejected = $false
try { [void](Assert-BenchmarkReportCompleteness $missingPreparationReport 3 @(4)) } catch { $missingPreparationRejected = $true }
Assert-Equal $missingPreparationRejected $true "Schema v8 report missing launch preparation timing is rejected"

$inconsistentPreparationTier = [pscustomobject]@{
  samples = $schemaV8Samples
  qualityComparison = @{ ssimAll = 0.99 }
  phaseTimingSummary = $schemaV7Tier.phaseTimingSummary
  launchPreparationTimingSummary = @{ sampleCount = 3; medianMs = 999 }
}
$inconsistentPreparationReport = [pscustomobject]@{
  schemaVersion = 8
  parallel = [pscustomobject]@{ "4" = $inconsistentPreparationTier }
  workloadBalanced = [pscustomobject]@{ "4" = $schemaV8Tier }
}
$inconsistentPreparationRejected = $false
try { [void](Assert-BenchmarkReportCompleteness $inconsistentPreparationReport 3 @(4)) } catch { $inconsistentPreparationRejected = $true }
Assert-Equal $inconsistentPreparationRejected $true "Schema v8 report with inconsistent launch preparation median is rejected"

$missingPhaseTier = [pscustomobject]@{
  samples = @($schemaV7Samples[0], $schemaV7Samples[1], [pscustomobject]@{
    startedAtIso = "2026-12-23T09:00:04Z"; finishedAtIso = "2026-12-23T09:00:06Z"; elapsedMs = 2000; workerLimit = 4; actualWorkerCount = 4
    phaseTimings = @((New-SamplePhaseTimings 4)[0])
  })
  qualityComparison = @{ ssimAll = 0.99 }
  phaseTimingSummary = $schemaV7Tier.phaseTimingSummary
}
$missingPhaseReport = [pscustomobject]@{
  schemaVersion = 7
  parallel = [pscustomobject]@{ "4" = $missingPhaseTier }
  workloadBalanced = [pscustomobject]@{ "4" = $schemaV7Tier }
}
$missingPhaseRejected = $false
try { [void](Assert-BenchmarkReportCompleteness $missingPhaseReport 3 @(4)) } catch { $missingPhaseRejected = $true }
Assert-Equal $missingPhaseRejected $true "Schema v7 report missing a phase is rejected"
$reversedPhaseSamples = @(
  $schemaV7Samples[0],
  $schemaV7Samples[1],
  [pscustomobject]@{
    startedAtIso = "2026-12-23T09:00:04Z"; finishedAtIso = "2026-12-23T09:00:06Z"; elapsedMs = 2000; workerLimit = 4; actualWorkerCount = 4
    phaseTimings = @(
      (New-SamplePhaseTimings 4)[0],
      @{ phase = "concat"; startedAtIso = "2026-12-23T09:00:05.500Z"; finishedAtIso = "2026-12-23T09:00:05Z"; elapsedMs = 200 }
    )
  }
)
$reversedPhaseTier = [pscustomobject]@{
  samples = $reversedPhaseSamples
  qualityComparison = @{ ssimAll = 0.99 }
  phaseTimingSummary = $schemaV7Tier.phaseTimingSummary
}
$reversedPhaseReport = [pscustomobject]@{
  schemaVersion = 7
  parallel = [pscustomobject]@{ "4" = $reversedPhaseTier }
  workloadBalanced = [pscustomobject]@{ "4" = $schemaV7Tier }
}
$reversedPhaseRejected = $false
try { [void](Assert-BenchmarkReportCompleteness $reversedPhaseReport 3 @(4)) } catch { $reversedPhaseRejected = $true }
Assert-Equal $reversedPhaseRejected $true "Schema v7 report with reversed phase timestamps is rejected"
$outOfWindowSamples = @(
  $schemaV7Samples[0],
  $schemaV7Samples[1],
  [pscustomobject]@{
    startedAtIso = "2026-12-23T09:00:04Z"; finishedAtIso = "2026-12-23T09:00:06Z"; elapsedMs = 2000; workerLimit = 4; actualWorkerCount = 4
    phaseTimings = @(
      @{ phase = "worker-batch"; startedAtIso = "2026-12-23T08:59:59Z"; finishedAtIso = "2026-12-23T09:00:05.500Z"; elapsedMs = 800 },
      @{ phase = "concat"; startedAtIso = "2026-12-23T09:00:05.500Z"; finishedAtIso = "2026-12-23T09:00:06Z"; elapsedMs = 200 }
    )
  }
)
$outOfWindowTier = [pscustomobject]@{
  samples = $outOfWindowSamples
  qualityComparison = @{ ssimAll = 0.99 }
  phaseTimingSummary = $schemaV7Tier.phaseTimingSummary
}
$outOfWindowReport = [pscustomobject]@{
  schemaVersion = 7
  parallel = [pscustomobject]@{ "4" = $outOfWindowTier }
  workloadBalanced = [pscustomobject]@{ "4" = $schemaV7Tier }
}
$outOfWindowRejected = $false
try { [void](Assert-BenchmarkReportCompleteness $outOfWindowReport 3 @(4)) } catch { $outOfWindowRejected = $true }
Assert-Equal $outOfWindowRejected $true "Schema v7 report with phase outside sample window is rejected"
$inconsistentSummaryTier = [pscustomobject]@{
  samples = $schemaV7Samples
  qualityComparison = @{ ssimAll = 0.99 }
  phaseTimingSummary = @{
    "worker-batch" = @{ sampleCount = 3; medianMs = 999 }
    concat = @{ sampleCount = 3; medianMs = 200 }
  }
}
$inconsistentSummaryReport = [pscustomobject]@{
  schemaVersion = 7
  parallel = [pscustomobject]@{ "4" = $inconsistentSummaryTier }
  workloadBalanced = [pscustomobject]@{ "4" = $schemaV7Tier }
}
$inconsistentSummaryRejected = $false
try { [void](Assert-BenchmarkReportCompleteness $inconsistentSummaryReport 3 @(4)) } catch { $inconsistentSummaryRejected = $true }
Assert-Equal $inconsistentSummaryRejected $true "Schema v7 report with a phase summary inconsistent with samples is rejected"
$durationMismatchSamples = @(
  $schemaV7Samples[0],
  $schemaV7Samples[1],
  [pscustomobject]@{
    startedAtIso = "2026-12-23T09:00:04Z"; finishedAtIso = "2026-12-23T09:00:06Z"; elapsedMs = 2000; workerLimit = 4; actualWorkerCount = 4
    phaseTimings = @(
      @{ phase = "worker-batch"; startedAtIso = "2026-12-23T09:00:04Z"; finishedAtIso = "2026-12-23T09:00:04.800Z"; elapsedMs = 790 },
      @{ phase = "concat"; startedAtIso = "2026-12-23T09:00:05.800Z"; finishedAtIso = "2026-12-23T09:00:06Z"; elapsedMs = 200 }
    )
  }
)
$durationMismatchTier = [pscustomobject]@{
  samples = $durationMismatchSamples
  qualityComparison = @{ ssimAll = 0.99 }
  phaseTimingSummary = $schemaV7Tier.phaseTimingSummary
}
$durationMismatchReport = [pscustomobject]@{
  schemaVersion = 7
  parallel = [pscustomobject]@{ "4" = $durationMismatchTier }
  workloadBalanced = [pscustomobject]@{ "4" = $schemaV7Tier }
}
$durationMismatchRejected = $false
try { [void](Assert-BenchmarkReportCompleteness $durationMismatchReport 3 @(4)) } catch { $durationMismatchRejected = $true }
Assert-Equal $durationMismatchRejected $true "Schema v7 report with elapsedMs inconsistent with timestamps is rejected"


$overlappingPhaseSamples = @(
  $schemaV7Samples[0],
  $schemaV7Samples[1],
  [pscustomobject]@{
    startedAtIso = "2026-12-23T09:00:04Z"; finishedAtIso = "2026-12-23T09:00:06Z"; elapsedMs = 2000; workerLimit = 4; actualWorkerCount = 4
    phaseTimings = @(
      @{ phase = "worker-batch"; startedAtIso = "2026-12-23T09:00:04Z"; finishedAtIso = "2026-12-23T09:00:05.500Z"; elapsedMs = 800 },
      @{ phase = "concat"; startedAtIso = "2026-12-23T09:00:05Z"; finishedAtIso = "2026-12-23T09:00:05.800Z"; elapsedMs = 200 }
    )
  }
)
$overlappingPhaseTier = [pscustomobject]@{
  samples = $overlappingPhaseSamples
  qualityComparison = @{ ssimAll = 0.99 }
  phaseTimingSummary = $schemaV7Tier.phaseTimingSummary
}
$overlappingPhaseReport = [pscustomobject]@{
  schemaVersion = 7
  parallel = [pscustomobject]@{ "4" = $overlappingPhaseTier }
  workloadBalanced = [pscustomobject]@{ "4" = $schemaV7Tier }
}
$overlappingPhaseRejected = $false
try { [void](Assert-BenchmarkReportCompleteness $overlappingPhaseReport 3 @(4)) } catch { $overlappingPhaseRejected = $true }
Assert-Equal $overlappingPhaseRejected $true "Schema v7 report with overlapping phases is rejected"

$reversedSampleTier = [pscustomobject]@{
  samples = @(
    $schemaV7Samples[0],
    $schemaV7Samples[1],
    [pscustomobject]@{
      startedAtIso = "2026-12-23T09:00:06Z"; finishedAtIso = "2026-12-23T09:00:04Z"; elapsedMs = 2000; workerLimit = 4; actualWorkerCount = 4
      phaseTimings = $phaseTimings
    }
  )
  qualityComparison = @{ ssimAll = 0.99 }
  phaseTimingSummary = $schemaV7Tier.phaseTimingSummary
}
$reversedSampleReport = [pscustomobject]@{
  schemaVersion = 7
  parallel = [pscustomobject]@{ "4" = $reversedSampleTier }
  workloadBalanced = [pscustomobject]@{ "4" = $schemaV7Tier }
}
$reversedSampleRejected = $false
try { [void](Assert-BenchmarkReportCompleteness $reversedSampleReport 3 @(4)) } catch { $reversedSampleRejected = $true }
Assert-Equal $reversedSampleRejected $true "Schema v7 report with reversed sample timestamps is rejected"



$missingSsimTier = [pscustomobject]@{ samples = $completeSamples; qualityComparison = @{} }
$missingSsimReport = [pscustomobject]@{
  schemaVersion = 4
  parallel = [pscustomobject]@{ "4" = $missingSsimTier }
  workloadBalanced = [pscustomobject]@{ "4" = $completeTier }
}
$missingSsimRejected = $false
try { [void](Assert-BenchmarkReportCompleteness $missingSsimReport 3 @(4)) } catch { $missingSsimRejected = $true }
Assert-Equal $missingSsimRejected $true "Report without SSIM is rejected"

$shortRunTier = [pscustomobject]@{ samples = @($completeSamples[0]); qualityComparison = @{ ssimAll = 0.99 } }
$shortRunReport = [pscustomobject]@{
  schemaVersion = 4
  parallel = [pscustomobject]@{ "4" = $shortRunTier }
  workloadBalanced = [pscustomobject]@{ "4" = $completeTier }
}
$shortRunRejected = $false
try { [void](Assert-BenchmarkReportCompleteness $shortRunReport 3 @(4)) } catch { $shortRunRejected = $true }
Assert-Equal $shortRunRejected $true "Report with too few measured runs is rejected"

$wrongSchemaReport = [pscustomobject]@{
  schemaVersion = 3
  parallel = [pscustomobject]@{ "4" = $completeTier }
  workloadBalanced = [pscustomobject]@{ "4" = $completeTier }
}
$wrongSchemaRejected = $false
try { [void](Assert-BenchmarkReportCompleteness $wrongSchemaReport 3 @(4)) } catch { $wrongSchemaRejected = $true }
Assert-Equal $wrongSchemaRejected $true "Unsupported report schema is rejected"

$missingWorkerMatrixReport = [pscustomobject]@{
  schemaVersion = 4
  parallel = [pscustomobject]@{ "2" = $completeTier; "4" = $completeTier }
  workloadBalanced = [pscustomobject]@{ "2" = $completeTier; "4" = $completeTier }
}
$missingWorkerMatrixRejected = $false
try { [void](Assert-BenchmarkReportCompleteness $missingWorkerMatrixReport 3 @(2, 4, 6)) } catch { $missingWorkerMatrixRejected = $true }
Assert-Equal $missingWorkerMatrixRejected $true "Incomplete worker matrix is rejected"

$invalidWorkerSample = [pscustomobject]@{
  startedAtIso = "2026-12-23T09:00:00Z"
  finishedAtIso = "2026-12-23T09:00:01Z"
  elapsedMs = 1000
  workerLimit = 4
  actualWorkerCount = 5
}
$invalidWorkerTier = [pscustomobject]@{
  samples = @($invalidWorkerSample, $completeSamples[1], $completeSamples[2])
  qualityComparison = @{ ssimAll = 0.99 }
}
$invalidWorkerReport = [pscustomobject]@{
  schemaVersion = 4
  parallel = [pscustomobject]@{ "4" = $invalidWorkerTier }
  workloadBalanced = [pscustomobject]@{ "4" = $completeTier }
}
$invalidWorkerRejected = $false
try { [void](Assert-BenchmarkReportCompleteness $invalidWorkerReport 3 @(4)) } catch { $invalidWorkerRejected = $true }
Assert-Equal $invalidWorkerRejected $true "Actual worker count above configured limit is rejected"

$wrongWorkerLimitSample = [pscustomobject]@{
  startedAtIso = "2026-12-23T09:00:00Z"
  finishedAtIso = "2026-12-23T09:00:01Z"
  elapsedMs = 1000
  workerLimit = 2
  actualWorkerCount = 2
}
$wrongWorkerTier = [pscustomobject]@{
  samples = @($wrongWorkerLimitSample, $completeSamples[1], $completeSamples[2])
  qualityComparison = @{ ssimAll = 0.99 }
}
$wrongWorkerReport = [pscustomobject]@{
  schemaVersion = 4
  parallel = [pscustomobject]@{ "4" = $wrongWorkerTier }
  workloadBalanced = [pscustomobject]@{ "4" = $completeTier }
}
$wrongWorkerRejected = $false
try { [void](Assert-BenchmarkReportCompleteness $wrongWorkerReport 3 @(4)) } catch { $wrongWorkerRejected = $true }
Assert-Equal $wrongWorkerRejected $true "Sample worker limit mismatch is rejected"

Write-Host "GPU telemetry helper tests passed."


$frameSummary = Get-BenchmarkWorkerFrameSummary @(
  [pscustomobject]@{
    actualWorkerCount = 2
    workerTimings = @(
      [pscustomobject]@{ frameCount = 300; elapsedMs = 5000; sourceDurationSeconds = 10 }
      [pscustomobject]@{ frameCount = 600; elapsedMs = 15000; sourceDurationSeconds = 20 }
    )
  },
  [pscustomobject]@{
    actualWorkerCount = 2
    workerTimings = @(
      [pscustomobject]@{ frameCount = 330; elapsedMs = 6000; sourceDurationSeconds = 10 }
      [pscustomobject]@{ frameCount = 570; elapsedMs = 19000; sourceDurationSeconds = 20 }
    )
  }
)
Assert-Equal $frameSummary.frameMetricsStatus "available" "Worker frame summary status"
Assert-Equal $frameSummary.frameSampleCount 2 "Worker frame summary sample count"
Assert-Equal $frameSummary.medianEncodedFramesPerRun 900 "Median encoded frames per run"
Assert-Equal $frameSummary.medianWorkerEncodeFps 47.5 "Median worker encode throughput"
Assert-Equal $frameSummary.minWorkerEncodeFps 30.0 "Minimum worker encode throughput"
Assert-Equal $frameSummary.maxWorkerEncodeFps 60.0 "Maximum worker encode throughput"
Assert-Equal $frameSummary.workerEncodeFpsRange 30.0 "Worker encode throughput range"

$missingFrameSummary = Get-BenchmarkWorkerFrameSummary @(
  [pscustomobject]@{ actualWorkerCount = 2; workerTimings = @() }
)
Assert-Equal $missingFrameSummary.frameMetricsStatus "incomplete" "Missing worker frame timings must be explicit"
Assert-Equal $missingFrameSummary.medianEncodedFramesPerRun $null "Missing frame totals must remain null"

$invalidFrameSummary = Get-BenchmarkWorkerFrameSummary @(
  [pscustomobject]@{
    actualWorkerCount = 1
    workerTimings = @(
      [pscustomobject]@{ frameCount = [double]::PositiveInfinity; elapsedMs = 1000; sourceDurationSeconds = 10 }
    )
  }
)
Assert-Equal $invalidFrameSummary.frameMetricsStatus "incomplete" "Non-finite frame counts must be rejected"
Assert-Equal $invalidFrameSummary.medianWorkerEncodeFps $null "Invalid frame rates must remain null"

$invalidElapsedSummary = Get-BenchmarkWorkerFrameSummary @(
  [pscustomobject]@{
    actualWorkerCount = 1
    workerTimings = @(
      [pscustomobject]@{ frameCount = 300; elapsedMs = 0; sourceDurationSeconds = 10 }
    )
  }
)
Assert-Equal $invalidElapsedSummary.frameMetricsStatus "incomplete" "Invalid worker elapsed time must be rejected"
Assert-Equal $invalidElapsedSummary.medianWorkerEncodeFps $null "Invalid worker throughput must remain null"
