function Get-BenchmarkPhaseTimingSummary($Tier) {
  $workerBatchMedianMs = $null
  $concatMedianMs = $null
  if ($null -ne $Tier -and $null -ne $Tier.phaseTimingSummary) {
    $workerBatch = $Tier.phaseTimingSummary.'worker-batch'
    $concat = $Tier.phaseTimingSummary.concat
    if ($null -ne $workerBatch) { $workerBatchMedianMs = $workerBatch.medianMs }
    if ($null -ne $concat) { $concatMedianMs = $concat.medianMs }
  }
  return [pscustomobject]@{
    workerBatchMedianMs = $workerBatchMedianMs
    concatMedianMs = $concatMedianMs
  }
}


function Get-BenchmarkWorkerFrameSummary($Samples) {
  $sampleFrameTotals = @()
  $workerEncodeRates = @()
  $sampleCount = @($Samples).Count
  if ($sampleCount -eq 0) {
    return [pscustomobject]@{
      frameMetricsStatus = "missing"
      frameSampleCount = 0
      medianEncodedFramesPerRun = $null
      medianWorkerEncodeFps = $null
      minWorkerEncodeFps = $null
      maxWorkerEncodeFps = $null
      workerEncodeFpsRange = $null
    }
  }

  foreach ($sample in @($Samples)) {
    $workers = @($sample.workerTimings)
    if ($workers.Count -eq 0 -or $null -eq $sample.actualWorkerCount -or
        $workers.Count -ne [int]$sample.actualWorkerCount) {
      return [pscustomobject]@{
        frameMetricsStatus = "incomplete"
        frameSampleCount = 0
        medianEncodedFramesPerRun = $null
        medianWorkerEncodeFps = $null
        minWorkerEncodeFps = $null
        maxWorkerEncodeFps = $null
        workerEncodeFpsRange = $null
      }
    }

    $sampleTotal = 0
    foreach ($worker in $workers) {
      $frameValue = if ($null -eq $worker.frameCount) { [double]::NaN } else { [double]$worker.frameCount }
      $elapsedValue = if ($null -eq $worker.elapsedMs) { [double]::NaN } else { [double]$worker.elapsedMs }
      if ([double]::IsNaN($frameValue) -or [double]::IsInfinity($frameValue) -or
          $frameValue -lt 0 -or $frameValue -ne [math]::Floor($frameValue) -or
          [double]::IsNaN($elapsedValue) -or [double]::IsInfinity($elapsedValue) -or
          $elapsedValue -le 0) {
        return [pscustomobject]@{
          frameMetricsStatus = "incomplete"
          frameSampleCount = 0
          medianEncodedFramesPerRun = $null
          medianWorkerEncodeFps = $null
          minWorkerEncodeFps = $null
          maxWorkerEncodeFps = $null
          workerEncodeFpsRange = $null
        }
      }
      $frameCount = $frameValue
      $sampleTotal += $frameCount
      # Normalize encoded frames by the worker's measured wall-clock duration,
      # not source duration (which only reproduces the video's nominal FPS).
      $workerEncodeRates += ($frameCount * 1000 / $elapsedValue)
    }
    $sampleFrameTotals += $sampleTotal
  }

  $sortedTotals = @($sampleFrameTotals | Sort-Object)
  $middleTotal = [int][math]::Floor($sortedTotals.Count / 2)
  $medianTotal = if ($sortedTotals.Count % 2 -eq 1) {
    [double]$sortedTotals[$middleTotal]
  } else {
    ([double]$sortedTotals[$middleTotal - 1] + [double]$sortedTotals[$middleTotal]) / 2
  }

  $sortedRates = @($workerEncodeRates | Sort-Object)
  $middleRate = [int][math]::Floor($sortedRates.Count / 2)
  $medianRate = if ($sortedRates.Count % 2 -eq 1) {
    [double]$sortedRates[$middleRate]
  } else {
    ([double]$sortedRates[$middleRate - 1] + [double]$sortedRates[$middleRate]) / 2
  }
  $minimumRate = [double]$sortedRates[0]
  $maximumRate = [double]$sortedRates[$sortedRates.Count - 1]

  return [pscustomobject]@{
    frameMetricsStatus = "available"
    frameSampleCount = $sampleCount
    medianEncodedFramesPerRun = $medianTotal
    medianWorkerEncodeFps = $medianRate
    minWorkerEncodeFps = $minimumRate
    maxWorkerEncodeFps = $maximumRate
    workerEncodeFpsRange = $maximumRate - $minimumRate
  }
}

function Assert-BenchmarkReportCompleteness(
  $Report,
  [int]$ExpectedRunCount = 3,
  [int[]]$ExpectedWorkerLimits = @(2, 4, 6, 8, 10)
) {
  # Schema v5-v10 add diagnostics while retaining the v4 report fields used here.
  if ($Report.schemaVersion -lt 4 -or $Report.schemaVersion -gt 10) {
    throw "Unsupported benchmark report schemaVersion '$($Report.schemaVersion)'; supported versions are 4 through 10."
  }
  if ($ExpectedRunCount -le 0 -or $ExpectedWorkerLimits.Count -eq 0) {
    throw "Expected run count and worker limits must be non-empty positive values."
  }
  foreach ($groupName in @("parallel", "workloadBalanced")) {
    $tierGroup = $Report.$groupName
    if ($null -eq $tierGroup) {
      throw "Benchmark report is missing required strategy group '$groupName'."
    }
    $actualLimits = @($tierGroup.PSObject.Properties | ForEach-Object { [int]$_.Name } | Sort-Object)
    $expectedLimits = @($ExpectedWorkerLimits | Sort-Object)
    if (($actualLimits -join ",") -ne ($expectedLimits -join ",")) {
      throw "Benchmark report $groupName worker limits '$($actualLimits -join ',')' do not match expected '$($expectedLimits -join ',')'."
    }
    foreach ($tier in $tierGroup.PSObject.Properties) {
      $workerLimit = [int]$tier.Name
      $samples = @($tier.Value.samples)
      if ($samples.Count -ne $ExpectedRunCount) {
        throw "Benchmark report $groupName/$($tier.Name) has $($samples.Count) measured runs; expected exactly $ExpectedRunCount."
      }
      foreach ($sample in $samples) {
        if ([string]::IsNullOrWhiteSpace([string]$sample.startedAtIso) -or
            [string]::IsNullOrWhiteSpace([string]$sample.finishedAtIso) -or
            $null -eq $sample.elapsedMs -or $sample.elapsedMs -le 0) {
          throw "Benchmark report $groupName/$($tier.Name) contains a sample without a valid timed window."
        }
        if ([int]$Report.schemaVersion -ge 10 -and [bool]$Report.benchmarkTuning.collectWorkerResourceStats) {
          $workers = @($sample.workerTimings)
          if ($workers.Count -ne [int]$sample.actualWorkerCount) {
            throw "Benchmark report $groupName/$($tier.Name) is missing per-worker resource samples."
          }
          foreach ($worker in $workers) {
            $stats = $worker.benchmarkStats
            if ($null -eq $stats) {
              throw "Benchmark report $groupName/$($tier.Name) contains a worker without FFmpeg benchmark metrics."
            }
            foreach ($metricName in @("cpuUserSeconds", "cpuSystemSeconds", "realSeconds")) {
              $metric = if ($null -eq $stats.$metricName) { [double]::NaN } else { [double]$stats.$metricName }
              if ([double]::IsNaN($metric) -or [double]::IsInfinity($metric) -or $metric -lt 0) {
                throw "Benchmark report $groupName/$($tier.Name) contains invalid FFmpeg metric '$metricName'."
              }
            }
          }
        }
        if ([int]$Report.schemaVersion -ge 8) {
          $preparationMs = if ($null -eq $sample.launchPreparationElapsedMs) { [double]::NaN } else { [double]$sample.launchPreparationElapsedMs }
          if ([double]::IsNaN($preparationMs) -or [double]::IsInfinity($preparationMs) -or $preparationMs -le 0) {
            throw "Benchmark report $groupName/$($tier.Name) contains a sample without valid launch preparation timing."
          }
        }
        if ($null -eq $sample.workerLimit -or [int]$sample.workerLimit -ne $workerLimit) {
          throw "Benchmark report $groupName/$($tier.Name) contains a sample with a mismatched worker limit."
        }
        if ($null -eq $sample.actualWorkerCount -or
            [int]$sample.actualWorkerCount -lt 1 -or
            [int]$sample.actualWorkerCount -gt $workerLimit) {
          throw "Benchmark report $groupName/$($tier.Name) contains an invalid actual worker count."
        }
      }
      if ([int]$Report.schemaVersion -ge 8) {
        $preparationSummary = $tier.Value.launchPreparationTimingSummary
        $preparationValues = @($samples | ForEach-Object { [double]$_.launchPreparationElapsedMs } | Sort-Object)
        $expectedPreparationMedian = [double]$preparationValues[[int][math]::Floor($preparationValues.Count / 2)]
        if ($null -eq $preparationSummary -or
            $null -eq $preparationSummary.medianMs -or
            [int]$preparationSummary.sampleCount -ne $samples.Count -or
            [math]::Abs([double]$preparationSummary.medianMs - $expectedPreparationMedian) -gt 0.001) {
          throw "Benchmark report $groupName/$($tier.Name) has a launch preparation summary inconsistent with its samples."
        }
      }
      if ([int]$Report.schemaVersion -ge 7) {
        foreach ($sample in $samples) {
          try {
            $sampleStart = [DateTimeOffset]::Parse([string]$sample.startedAtIso)
            $sampleFinish = [DateTimeOffset]::Parse([string]$sample.finishedAtIso)
          } catch {
            throw "Benchmark report $groupName/$($tier.Name) contains an unparseable sample timestamp."
          }
          if ($sampleFinish -lt $sampleStart) {
            throw "Benchmark report $groupName/$($tier.Name) contains a sample that finishes before it starts."
          }
          $phaseNames = @($sample.phaseTimings | ForEach-Object { $_.phase } | Sort-Object)
          if (($phaseNames -join ",") -ne "concat,worker-batch") {
            throw "Benchmark report $groupName/$($tier.Name) contains missing or duplicate phase timings."
          }
          $phaseWindows = @{}
          foreach ($phase in $sample.phaseTimings) {
            if ($null -eq $phase.elapsedMs -or [double]$phase.elapsedMs -le 0 -or
                [string]::IsNullOrWhiteSpace([string]$phase.startedAtIso) -or
                [string]::IsNullOrWhiteSpace([string]$phase.finishedAtIso)) {
              throw "Benchmark report $groupName/$($tier.Name) contains an invalid phase timing."
            }
            try {
              $phaseStart = [DateTimeOffset]::Parse([string]$phase.startedAtIso)
              $phaseFinish = [DateTimeOffset]::Parse([string]$phase.finishedAtIso)
            } catch {
              throw "Benchmark report $groupName/$($tier.Name) contains an unparseable phase timestamp."
            }
            if ($phaseFinish -lt $phaseStart) {
              throw "Benchmark report $groupName/$($tier.Name) contains a phase that finishes before it starts."
            }
            $timestampElapsedMs = ($phaseFinish - $phaseStart).TotalMilliseconds
            if ([math]::Abs($timestampElapsedMs - [double]$phase.elapsedMs) -gt 5) {
              throw "Benchmark report $groupName/$($tier.Name) contains a phase duration inconsistent with its timestamps."
            }
            if ($phaseStart -lt $sampleStart -or $phaseFinish -gt $sampleFinish) {
              throw "Benchmark report $groupName/$($tier.Name) contains a phase outside its sample timing window."
            }
            $phaseWindows[[string]$phase.phase] = @{ start = $phaseStart; finish = $phaseFinish }
          }
          if ($phaseWindows["concat"].start -lt $phaseWindows["worker-batch"].finish) {
            throw "Benchmark report $groupName/$($tier.Name) contains overlapping or out-of-order worker-batch and concat phases."
          }
        }
        foreach ($phaseName in @("worker-batch", "concat")) {
          $phaseSummary = $tier.Value.phaseTimingSummary.$phaseName
          if ($null -eq $phaseSummary -or $null -eq $phaseSummary.medianMs -or [double]$phaseSummary.medianMs -le 0) {
            throw "Benchmark report $groupName/$($tier.Name) is missing a valid $phaseName phase summary."
          }
          $phaseDurations = @($samples | ForEach-Object {
            $matchingPhase = @($_.phaseTimings | Where-Object { $_.phase -eq $phaseName })
            if ($matchingPhase.Count -eq 1) { [double]$matchingPhase[0].elapsedMs }
          } | Where-Object { $null -ne $_ } | Sort-Object)
          if ($phaseDurations.Count -ne $samples.Count) {
            throw "Benchmark report $groupName/$($tier.Name) has an incomplete $phaseName phase duration set."
          }
          $expectedMedian = [double]$phaseDurations[[int][math]::Floor($phaseDurations.Count / 2)]
          if ($null -eq $phaseSummary.sampleCount -or [int]$phaseSummary.sampleCount -ne $samples.Count -or
              [math]::Abs([double]$phaseSummary.medianMs - $expectedMedian) -gt 0.001) {
            throw "Benchmark report $groupName/$($tier.Name) has a $phaseName summary inconsistent with its samples."
          }
        }
      }
      $ssim = $tier.Value.qualityComparison.ssimAll
      if ($null -eq $ssim -or [double]$ssim -lt 0 -or [double]$ssim -gt 1) {
        throw "Benchmark report $groupName/$($tier.Name) is missing a valid SSIM score in the range 0..1."
      }
    }
  }
  return $true
}

function Get-BenchmarkTierComparison($UniformStats, $WorkloadStats) {
  $minimumRecommendedRunCount = 3
  $uniformReliable = $UniformStats.reliabilityStatus -eq "reliable"
  $workloadReliable = $WorkloadStats.reliabilityStatus -eq "reliable"
  $uniformHasEnoughRuns = $UniformStats.runCount -ge $minimumRecommendedRunCount -and $UniformStats.telemetryAcceptedRunCount -ge $minimumRecommendedRunCount
  $workloadHasEnoughRuns = $WorkloadStats.runCount -ge $minimumRecommendedRunCount -and $WorkloadStats.telemetryAcceptedRunCount -ge $minimumRecommendedRunCount
  $uniformWorkerCountConsistent = $UniformStats.actualWorkerCount.count -gt 0 -and $UniformStats.actualWorkerCount.min -eq $UniformStats.actualWorkerCount.max
  $workloadWorkerCountConsistent = $WorkloadStats.actualWorkerCount.count -gt 0 -and $WorkloadStats.actualWorkerCount.min -eq $WorkloadStats.actualWorkerCount.max
  $workerCountsMatch = $uniformWorkerCountConsistent -and $workloadWorkerCountConsistent -and $UniformStats.actualWorkerCount.median -eq $WorkloadStats.actualWorkerCount.median
  $comparisonStatus = if (-not $uniformReliable -or -not $workloadReliable) { "insufficient-telemetry" } elseif (-not $uniformHasEnoughRuns -or -not $workloadHasEnoughRuns) { "insufficient-runs" } elseif (-not $workerCountsMatch) { "worker-count-mismatch" } else { "comparable" }
  $uniformElapsed = $UniformStats.elapsedMs.median
  $workloadElapsed = $WorkloadStats.elapsedMs.median
  $elapsedDelta = $null
  $elapsedDeltaPercent = $null
  if ($null -ne $uniformElapsed -and $null -ne $workloadElapsed -and $uniformElapsed -ne 0) {
    $elapsedDelta = [math]::Round(($workloadElapsed - $uniformElapsed), 3)
    $elapsedDeltaPercent = [math]::Round((($workloadElapsed - $uniformElapsed) / $uniformElapsed) * 100, 3)
  }
  $powerDelta = $null
  if ($null -ne $UniformStats.gpuAveragePowerW.median -and $null -ne $WorkloadStats.gpuAveragePowerW.median) {
    $powerDelta = [math]::Round(($WorkloadStats.gpuAveragePowerW.median - $UniformStats.gpuAveragePowerW.median), 3)
  }
  $temperatureDelta = $null
  if ($null -ne $UniformStats.gpuPeakTemperatureC.median -and $null -ne $WorkloadStats.gpuPeakTemperatureC.median) {
    $temperatureDelta = [math]::Round(($WorkloadStats.gpuPeakTemperatureC.median - $UniformStats.gpuPeakTemperatureC.median), 3)
  }
  $vramDelta = $null
  if ($null -ne $UniformStats.gpuPeakVramMiB.median -and $null -ne $WorkloadStats.gpuPeakVramMiB.median) {
    $vramDelta = [math]::Round(($WorkloadStats.gpuPeakVramMiB.median - $UniformStats.gpuPeakVramMiB.median), 3)
  }
  $utilizationDelta = $null
  if ($null -ne $UniformStats.gpuAverageUtilizationPercent.median -and $null -ne $WorkloadStats.gpuAverageUtilizationPercent.median) {
    $utilizationDelta = [math]::Round(($WorkloadStats.gpuAverageUtilizationPercent.median - $UniformStats.gpuAverageUtilizationPercent.median), 3)
  }
  $graphicsClockDelta = $null
  if ($null -ne $UniformStats.gpuAverageGraphicsClockMHz.median -and $null -ne $WorkloadStats.gpuAverageGraphicsClockMHz.median) {
    $graphicsClockDelta = [math]::Round(($WorkloadStats.gpuAverageGraphicsClockMHz.median - $UniformStats.gpuAverageGraphicsClockMHz.median), 3)
  }
  $memoryClockDelta = $null
  if ($null -ne $UniformStats.gpuAverageMemoryClockMHz.median -and $null -ne $WorkloadStats.gpuAverageMemoryClockMHz.median) {
    $memoryClockDelta = [math]::Round(($WorkloadStats.gpuAverageMemoryClockMHz.median - $UniformStats.gpuAverageMemoryClockMHz.median), 3)
  }
  if ($comparisonStatus -ne "comparable") {
    $elapsedDelta = $null
    $elapsedDeltaPercent = $null
    $powerDelta = $null
    $temperatureDelta = $null
    $vramDelta = $null
    $utilizationDelta = $null
    $graphicsClockDelta = $null
    $memoryClockDelta = $null
  }
  return [ordered]@{
    status = $comparisonStatus
    minimumRecommendedRunCount = $minimumRecommendedRunCount
    uniformRunCount = $UniformStats.runCount
    workloadRunCount = $WorkloadStats.runCount
    uniformAcceptedTelemetryRunCount = $UniformStats.telemetryAcceptedRunCount
    workloadAcceptedTelemetryRunCount = $WorkloadStats.telemetryAcceptedRunCount
    workerCountMatch = $workerCountsMatch
    uniformActualWorkerCount = $UniformStats.actualWorkerCount.median
    workloadActualWorkerCount = $WorkloadStats.actualWorkerCount.median
    comparison = "workload-balanced-minus-uniform"
    elapsedMedianDeltaMs = $elapsedDelta
    elapsedMedianDeltaPercent = $elapsedDeltaPercent
    gpuAveragePowerMedianDeltaW = $powerDelta
    gpuAverageUtilizationMedianDeltaPercent = $utilizationDelta
    gpuAverageGraphicsClockMedianDeltaMHz = $graphicsClockDelta
    gpuAverageMemoryClockMedianDeltaMHz = $memoryClockDelta
    gpuPeakTemperatureMedianDeltaC = $temperatureDelta
    gpuPeakVramMedianDeltaMiB = $vramDelta
    uniformReliability = $UniformStats.reliabilityStatus
    workloadReliability = $WorkloadStats.reliabilityStatus
    note = "Negative elapsed delta means workload-balanced was faster. GPU deltas compare whole-GPU task windows, not per-worker attribution."
  }
}


function ConvertTo-ValidatedIntegerMatrix(
  [string]$Value,
  [int]$Minimum,
  [int]$Maximum,
  [string]$Name
) {
  if ([string]::IsNullOrWhiteSpace($Value)) {
    throw "$Name must contain at least one comma-separated integer."
  }
  $values = New-Object 'System.Collections.Generic.List[int]'
  $seen = New-Object 'System.Collections.Generic.HashSet[int]'
  foreach ($rawValue in $Value.Split(",")) {
    $trimmed = $rawValue.Trim()
    $parsed = 0
    if (-not [int]::TryParse($trimmed, [ref]$parsed) -or $parsed -lt $Minimum -or $parsed -gt $Maximum) {
      throw "$Name must contain comma-separated integers in the range $Minimum..$Maximum. Invalid value: '$trimmed'."
    }
    if (-not $seen.Add($parsed)) {
      throw "$Name must not contain duplicate values: $parsed."
    }
    $values.Add($parsed)
  }
  return ,$values.ToArray()
}

function Get-BenchmarkMetricStats($Values) {
  $numbers = @($Values | Where-Object { $null -ne $_ -and [double]::IsNaN([double]$_) -eq $false -and [double]::IsInfinity([double]$_) -eq $false } | ForEach-Object { [double]$_ } | Sort-Object)
  if ($numbers.Count -eq 0) {
    return [ordered]@{ count = 0; mean = $null; median = $null; standardDeviation = $null; min = $null; max = $null }
  }
  $mean = ($numbers | Measure-Object -Average).Average
  $middle = [int][math]::Floor($numbers.Count / 2)
  $median = if (($numbers.Count % 2) -eq 1) { $numbers[$middle] } else { ($numbers[$middle - 1] + $numbers[$middle]) / 2 }
  $sumSquares = 0.0
  foreach ($number in $numbers) { $sumSquares += [math]::Pow(($number - $mean), 2) }
  $standardDeviation = [math]::Sqrt($sumSquares / $numbers.Count)
  return [ordered]@{
    count = $numbers.Count
    mean = [math]::Round($mean, 3)
    median = [math]::Round($median, 3)
    standardDeviation = [math]::Round($standardDeviation, 3)
    min = [math]::Round($numbers[0], 3)
    max = [math]::Round($numbers[$numbers.Count - 1], 3)
  }
}

function Get-BenchmarkRunTelemetryStats($Samples) {
  $items = @($Samples)
  $acceptedItems = @($items | Where-Object {
    $summary = $_.gpuTelemetry
    $sampleCount = if ($null -ne $summary.sampleCount) { [int]$summary.sampleCount } else { 0 }
    $metricCounts = $summary.metricSampleCounts
    $utilizationCount = if ($null -ne $metricCounts.gpuUtilizationPercent) { [int]$metricCounts.gpuUtilizationPercent } else { 0 }
    $powerCount = if ($null -ne $metricCounts.powerDrawW) { [int]$metricCounts.powerDrawW } else { 0 }
    $requiredMetricCoverage = if ($sampleCount -gt 0) {
      [math]::Min(($utilizationCount / $sampleCount) * 100, ($powerCount / $sampleCount) * 100)
    } else { 0 }
    $_.gpuTelemetryCoverage.status -eq "available" -and
    $null -ne $_.gpuTelemetryCoverage.coveragePercent -and
    $_.gpuTelemetryCoverage.coveragePercent -ge 80 -and
    $requiredMetricCoverage -ge 80
  })
  $rejectedCount = $items.Count - $acceptedItems.Count
  $reliabilityStatus = if ($items.Count -eq 0) { "no-runs" } elseif ($acceptedItems.Count -eq $items.Count) { "reliable" } elseif ($acceptedItems.Count -eq 0) { "insufficient-telemetry" } else { "partial-telemetry" }
  return [ordered]@{
    runCount = $items.Count
    telemetryAcceptedRunCount = $acceptedItems.Count
    telemetryRejectedRunCount = $rejectedCount
    telemetryMinimumCoveragePercent = 80
    minimumRecommendedRunCount = 3
    runCountStatus = if ($items.Count -ge 3) { "sufficient-runs" } else { "insufficient-runs" }
    reliabilityStatus = $reliabilityStatus
    elapsedMs = Get-BenchmarkMetricStats @($items | ForEach-Object { $_.elapsedMs })
    gpuAverageUtilizationPercent = Get-BenchmarkMetricStats @($acceptedItems | ForEach-Object { $_.gpuTelemetry.averageGpuUtilizationPercent })
    gpuPeakUtilizationPercent = Get-BenchmarkMetricStats @($acceptedItems | ForEach-Object { $_.gpuTelemetry.maxGpuUtilizationPercent })
    gpuAveragePowerW = Get-BenchmarkMetricStats @($acceptedItems | ForEach-Object { $_.gpuTelemetry.averagePowerDrawW })
    gpuPeakPowerW = Get-BenchmarkMetricStats @($acceptedItems | ForEach-Object { $_.gpuTelemetry.maxPowerDrawW })
    gpuAverageGraphicsClockMHz = Get-BenchmarkMetricStats @($acceptedItems | ForEach-Object { $_.gpuTelemetry.averageGraphicsClockMHz })
    gpuAverageMemoryClockMHz = Get-BenchmarkMetricStats @($acceptedItems | ForEach-Object { $_.gpuTelemetry.averageMemoryClockMHz })
    gpuAverageTemperatureC = Get-BenchmarkMetricStats @($acceptedItems | ForEach-Object { $_.gpuTelemetry.averageTemperatureC })
    gpuPeakTemperatureC = Get-BenchmarkMetricStats @($acceptedItems | ForEach-Object { $_.gpuTelemetry.maxTemperatureC })
    gpuAverageVramMiB = Get-BenchmarkMetricStats @($acceptedItems | ForEach-Object { $_.gpuTelemetry.averageVramUsedMiB })
    gpuPeakVramMiB = Get-BenchmarkMetricStats @($acceptedItems | ForEach-Object { $_.gpuTelemetry.maxVramUsedMiB })
    gpuAveragePowerDeltaW = Get-BenchmarkMetricStats @($acceptedItems | ForEach-Object { $_.gpuTelemetryDeltaFromIdleBefore.averagePowerDrawDeltaW })
    gpuCoveragePercent = Get-BenchmarkMetricStats @($items | ForEach-Object { $_.gpuTelemetryCoverage.coveragePercent })
    actualWorkerCount = Get-BenchmarkMetricStats @($items | ForEach-Object { $_.actualWorkerCount })
  }
}

function ConvertTo-GpuTimestampUtc([string]$Value) {
  if ([string]::IsNullOrWhiteSpace($Value)) { return $null }
  $parsed = [DateTimeOffset]::MinValue
  if ([DateTimeOffset]::TryParse(
    $Value.Trim(),
    [Globalization.CultureInfo]::InvariantCulture,
    [Globalization.DateTimeStyles]::AssumeLocal,
    [ref]$parsed
  )) {
    return $parsed.UtcDateTime
  }
  return $null
}

function ConvertTo-GpuNumber([string]$Value) {
  if ([string]::IsNullOrWhiteSpace($Value)) { return $null }
  $parsed = 0.0
  if ([double]::TryParse($Value.Trim(), [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$parsed) -and
      -not [double]::IsNaN($parsed) -and -not [double]::IsInfinity($parsed)) {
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
      if ($windowEnd -lt $windowStart) {
        throw "Finished timestamp precedes start timestamp."
      }
    } catch {
      return [ordered]@{
        status = "invalid-window"; sampleCount = 0; invalidTimestampCount = 0
        startedAtIso = $StartedAtIso; finishedAtIso = $FinishedAtIso
        samplesCsv = $CsvName
      }
    }
  }

  $rawSelected = @($Rows | Where-Object {
    $null -ne $_.timestampUtc -and
    ($null -eq $windowStart -or $_.timestampUtc -ge $windowStart) -and
    ($null -eq $windowEnd -or $_.timestampUtc -le $windowEnd)
  })
  # Preserve input order while deduplicating: sorting equal timestamps first can reorder
  # observations and make the retained sample nondeterministic.
  # Keep one observation per timestamp so duplicate nvidia-smi rows cannot overweight a sample.
  $uniqueSelected = New-Object 'System.Collections.Generic.List[object]'
  $seenTimestamps = New-Object 'System.Collections.Generic.HashSet[long]'
  foreach ($row in $rawSelected) {
    if ($seenTimestamps.Add([long]$row.timestampUtc.Ticks)) {
      $uniqueSelected.Add($row)
    }
  }
  $selected = @($uniqueSelected.ToArray() | Sort-Object timestampUtc)
  $duplicateCount = $rawSelected.Count - $selected.Count
  $summaryStatus = if ($selected.Count -gt 0) { "available" } else { "no-samples" }
  $summaryStartedAt = if ($StartedAtIso) { $StartedAtIso } else { $null }
  $summaryFinishedAt = if ($FinishedAtIso) { $FinishedAtIso } else { $null }
  $summary = [ordered]@{
    status = $summaryStatus
    sampleCount = $selected.Count
    duplicateSampleCount = $duplicateCount
    invalidTimestampCount = 0
    invalidMetricCount = 0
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
    metricSampleCounts = [ordered]@{}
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
    $values = @($selected | ForEach-Object { $_.metrics[$metric.field] } | Where-Object {
      $null -ne $_ -and
      [double]::IsNaN([double]$_) -eq $false -and
      [double]::IsInfinity([double]$_) -eq $false
    })
    $summary.metricSampleCounts[$metric.field] = $values.Count
    $summary.invalidMetricCount += ($selected.Count - $values.Count)
    if ($values.Count -gt 0) {
      $summary[$metric.max] = ($values | Measure-Object -Maximum).Maximum
      $summary[$metric.avg] = [math]::Round(($values | Measure-Object -Average).Average, 2)
    }
  }
  return $summary
}

function Add-GpuTelemetryToSamples($Items, $Rows, [string]$CsvName, [int]$IntervalMs = 1000, $IdleBaseline = $null) {
  foreach ($item in $Items) {
    $summary = Get-GpuTelemetrySummary $Rows $CsvName $item.startedAtIso $item.finishedAtIso
    $item | Add-Member -NotePropertyName gpuTelemetry -NotePropertyValue $summary -Force
    $coverage = Get-GpuTelemetryCoverage $Rows $item.startedAtIso $item.finishedAtIso $IntervalMs
    $item | Add-Member -NotePropertyName gpuTelemetryCoverage -NotePropertyValue $coverage -Force
    $workerCount = $item.actualWorkerCount
    $attribution = [ordered]@{
      scope = "whole-gpu-task-window"
      actualWorkerCount = $workerCount
      workerLimit = $item.workerLimit
      sharedAcrossWorkers = ($null -ne $workerCount -and $workerCount -gt 1)
      perWorkerGpuAttributionAvailable = $false
      note = "GPU metrics cover the complete task window and include all concurrent workers plus system/display activity; they are not per-worker measurements."
    }
    $item | Add-Member -NotePropertyName gpuTelemetryAttribution -NotePropertyValue $attribution -Force
    $delta = [ordered]@{
      baselineStatus = if ($null -ne $IdleBaseline) { $IdleBaseline.status } else { "not-provided" }
      scope = "whole-gpu-task-window-vs-pre-run-idle"
      averagePowerDrawDeltaW = $null
      maxPowerDrawDeltaW = $null
      averageTemperatureDeltaC = $null
      maxTemperatureDeltaC = $null
      averageGpuUtilizationDeltaPercent = $null
      averageVramUsedDeltaMiB = $null
      note = "Differences are whole-GPU task-window averages/maxima minus the pre-run idle-window average; they are not per-worker attribution or energy measurements."
    }
    if ($null -ne $IdleBaseline -and $IdleBaseline.status -eq "available" -and $summary.status -eq "available") {
      if ($null -ne $summary.averagePowerDrawW -and $null -ne $IdleBaseline.averagePowerDrawW) {
        $delta.averagePowerDrawDeltaW = [math]::Round(($summary.averagePowerDrawW - $IdleBaseline.averagePowerDrawW), 2)
      }
      if ($null -ne $summary.maxPowerDrawW -and $null -ne $IdleBaseline.averagePowerDrawW) {
        $delta.maxPowerDrawDeltaW = [math]::Round(($summary.maxPowerDrawW - $IdleBaseline.averagePowerDrawW), 2)
      }
      if ($null -ne $summary.averageTemperatureC -and $null -ne $IdleBaseline.averageTemperatureC) {
        $delta.averageTemperatureDeltaC = [math]::Round(($summary.averageTemperatureC - $IdleBaseline.averageTemperatureC), 2)
      }
      if ($null -ne $summary.maxTemperatureC -and $null -ne $IdleBaseline.averageTemperatureC) {
        $delta.maxTemperatureDeltaC = [math]::Round(($summary.maxTemperatureC - $IdleBaseline.averageTemperatureC), 2)
      }
      if ($null -ne $summary.averageGpuUtilizationPercent -and $null -ne $IdleBaseline.averageGpuUtilizationPercent) {
        $delta.averageGpuUtilizationDeltaPercent = [math]::Round(($summary.averageGpuUtilizationPercent - $IdleBaseline.averageGpuUtilizationPercent), 2)
      }
      if ($null -ne $summary.averageVramUsedMiB -and $null -ne $IdleBaseline.averageVramUsedMiB) {
        $delta.averageVramUsedDeltaMiB = [math]::Round(($summary.averageVramUsedMiB - $IdleBaseline.averageVramUsedMiB), 2)
      }
    }
    $item | Add-Member -NotePropertyName gpuTelemetryDeltaFromIdleBefore -NotePropertyValue $delta -Force
  }
}

function Get-GpuTelemetryProcessStatus([bool]$Started, [bool]$ExitedUnexpectedly, [int]$ExitCode, [bool]$CsvExists, [int]$ValidSampleCount) {
  if (-not $Started) { return [ordered]@{ status = 'not-started'; exitCode = $null; validSampleCount = $ValidSampleCount } }
  if ($ExitedUnexpectedly) { return [ordered]@{ status = 'exited-unexpectedly'; exitCode = $ExitCode; validSampleCount = $ValidSampleCount } }
  if (-not $CsvExists) { return [ordered]@{ status = 'missing-output'; exitCode = $null; validSampleCount = $ValidSampleCount } }
  if ($ValidSampleCount -le 0) { return [ordered]@{ status = 'no-valid-samples'; exitCode = $null; validSampleCount = $ValidSampleCount } }
  return [ordered]@{ status = 'stopped-by-harness'; exitCode = $null; validSampleCount = $ValidSampleCount }
}


function Get-GpuTelemetryCoverage($Rows, [string]$StartedAtIso, [string]$FinishedAtIso, [int]$IntervalMs) {
  if ($IntervalMs -le 0) {
    return [ordered]@{ status = "invalid-interval"; expectedSampleCount = $null; sampleCount = 0; duplicateSampleCount = 0; coveragePercent = $null; medianIntervalMs = $null; maxGapMs = $null }
  }
  try {
    $start = [DateTimeOffset]::Parse($StartedAtIso).UtcDateTime
    $finish = [DateTimeOffset]::Parse($FinishedAtIso).UtcDateTime
    if ($finish -lt $start) { throw "Reversed telemetry window." }
  } catch {
    return [ordered]@{ status = "invalid-window"; expectedSampleCount = $null; sampleCount = 0; duplicateSampleCount = 0; coveragePercent = $null; medianIntervalMs = $null; maxGapMs = $null }
  }

  $rawSelected = @($Rows | Where-Object { $null -ne $_.timestampUtc -and $_.timestampUtc -ge $start -and $_.timestampUtc -le $finish } | Sort-Object timestampUtc)
  $uniqueSelected = New-Object 'System.Collections.Generic.List[object]'
  $seenTimestamps = New-Object 'System.Collections.Generic.HashSet[long]'
  foreach ($row in $rawSelected) {
    $ticks = [long]$row.timestampUtc.Ticks
    if ($seenTimestamps.Add($ticks)) { $uniqueSelected.Add($row) }
  }
  $selected = @($uniqueSelected.ToArray())
  $duplicateCount = $rawSelected.Count - $selected.Count
  $durationMs = ($finish - $start).TotalMilliseconds
  $expected = [math]::Max(1, [math]::Floor($durationMs / $IntervalMs) + 1)
  $coverage = if ($expected -gt 0) { [math]::Round([math]::Min(100, ($selected.Count / $expected) * 100), 2) } else { $null }

  $gaps = @()
  if ($selected.Count -gt 0) {
    $gaps += ($selected[0].timestampUtc - $start).TotalMilliseconds
    for ($i = 1; $i -lt $selected.Count; $i++) {
      $gaps += ($selected[$i].timestampUtc - $selected[$i - 1].timestampUtc).TotalMilliseconds
    }
    $gaps += ($finish - $selected[$selected.Count - 1].timestampUtc).TotalMilliseconds
  }
  $medianGap = $null
  $maxGap = $null
  if ($gaps.Count -gt 0) {
    $orderedGaps = @($gaps | Sort-Object)
    $middle = [math]::Floor($orderedGaps.Count / 2)
    if (($orderedGaps.Count % 2) -eq 1) { $medianGap = $orderedGaps[$middle] }
    else { $medianGap = ($orderedGaps[$middle - 1] + $orderedGaps[$middle]) / 2 }
    $medianGap = [math]::Round($medianGap, 2)
    $maxGap = [math]::Round(($gaps | Measure-Object -Maximum).Maximum, 2)
  }
  $status = if ($selected.Count -eq 0) { "no-samples" } elseif ($coverage -lt 50 -or ($null -ne $maxGap -and $maxGap -gt ($IntervalMs * 4))) { "low-coverage" } else { "available" }
  return [ordered]@{
    status = $status
    expectedSampleCount = [int]$expected
    sampleCount = $selected.Count
    duplicateSampleCount = $duplicateCount
    coveragePercent = $coverage
    medianIntervalMs = $medianGap
    maxGapMs = $maxGap
    requestedIntervalMs = $IntervalMs
  }
}
