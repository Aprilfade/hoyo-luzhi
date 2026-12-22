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
    $summary.invalidMetricCount += ($selected.Count - $values.Count)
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

function Get-GpuTelemetryProcessStatus([bool]$Started, [bool]$ExitedUnexpectedly, [int]$ExitCode, [bool]$CsvExists, [int]$ValidSampleCount) {
  if (-not $Started) { return [ordered]@{ status = 'not-started'; exitCode = $null; validSampleCount = $ValidSampleCount } }
  if ($ExitedUnexpectedly) { return [ordered]@{ status = 'exited-unexpectedly'; exitCode = $ExitCode; validSampleCount = $ValidSampleCount } }
  if (-not $CsvExists) { return [ordered]@{ status = 'missing-output'; exitCode = $null; validSampleCount = $ValidSampleCount } }
  if ($ValidSampleCount -le 0) { return [ordered]@{ status = 'no-valid-samples'; exitCode = $null; validSampleCount = $ValidSampleCount } }
  return [ordered]@{ status = 'stopped-by-harness'; exitCode = $null; validSampleCount = $ValidSampleCount }
}
