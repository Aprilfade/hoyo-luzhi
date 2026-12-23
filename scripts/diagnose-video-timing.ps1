[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$FfprobePath,
  [Parameter(Mandatory = $true)]
  [string]$SourcePath,
  [Parameter(Mandatory = $true)]
  [string]$OutputPath,
  [string]$ReportDirectory = ".\video-timing-diagnostics"
)
$ErrorActionPreference = "Stop"
$culture = [System.Globalization.CultureInfo]::InvariantCulture
foreach ($path in @($FfprobePath, $SourcePath, $OutputPath)) {
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "Required file does not exist: $path" }
}
$FfprobePath = (Resolve-Path -LiteralPath $FfprobePath).Path
$SourcePath = (Resolve-Path -LiteralPath $SourcePath).Path
$OutputPath = (Resolve-Path -LiteralPath $OutputPath).Path
$ReportDirectory = [System.IO.Path]::GetFullPath($ReportDirectory)
New-Item -ItemType Directory -Force -Path $ReportDirectory | Out-Null

function Get-PacketEvidence([string]$MediaPath, [string]$StreamSelector, [string]$Label) {
  $args = @("-v", "error", "-select_streams", $StreamSelector, "-show_packets",
    "-show_entries", "packet=pts_time,dts_time,duration_time,flags", "-of", "csv=p=0", $MediaPath)
  $lines = & $FfprobePath @args 2>&1
  if ($LASTEXITCODE -ne 0) { throw "ffprobe packet scan failed for $Label (exit $LASTEXITCODE): $($lines -join [Environment]::NewLine)" }
  $packets = [System.Collections.Generic.List[object]]::new()
  foreach ($line in $lines) {
    if ([string]::IsNullOrWhiteSpace([string]$line)) { continue }
    $parts = ([string]$line).Split(",")
    if ($parts.Count -lt 4) { throw "Unexpected packet CSV row for $Label : $line" }
    $pts = 0.0; $dts = 0.0; $duration = 0.0
    $hasPts = [double]::TryParse($parts[0], [System.Globalization.NumberStyles]::Float, $culture, [ref]$pts)
    $hasDts = [double]::TryParse($parts[1], [System.Globalization.NumberStyles]::Float, $culture, [ref]$dts)
    $hasDuration = [double]::TryParse($parts[2], [System.Globalization.NumberStyles]::Float, $culture, [ref]$duration)
    $packets.Add([pscustomobject]@{
      ptsTime = if ($hasPts) { $pts } else { $null }
      dtsTime = if ($hasDts) { $dts } else { $null }
      durationTime = if ($hasDuration) { $duration } else { $null }
      flags = $parts[3]
    })
  }
  if ($packets.Count -eq 0) { throw "No packets found for $Label ($StreamSelector)." }
  # Demux order is DTS order. B-frames make PTS non-monotonic in that order, so
  # PTS cadence/anomaly analysis must use presentation (PTS-ascending) order.
  $demuxOrderPtsReversalCount = 0
  for ($i = 1; $i -lt $packets.Count; $i++) {
    if ($null -ne $packets[$i].ptsTime -and $null -ne $packets[$i - 1].ptsTime -and
        [double]$packets[$i].ptsTime -lt [double]$packets[$i - 1].ptsTime) {
      $demuxOrderPtsReversalCount++
    }
  }
  $presentationPackets = @($packets | Sort-Object -Property ptsTime, dtsTime)
  $deltas = [System.Collections.Generic.List[double]]::new()
  for ($i = 1; $i -lt $presentationPackets.Count; $i++) {
    if ($null -ne $presentationPackets[$i].ptsTime -and $null -ne $presentationPackets[$i - 1].ptsTime) {
      $deltas.Add([double]($presentationPackets[$i].ptsTime - $presentationPackets[$i - 1].ptsTime))
    }
  }
  $sortedDeltas = @($deltas | Sort-Object)
  $medianDelta = $null
  if ($sortedDeltas.Count -gt 0) {
    $middle = [int][Math]::Floor($sortedDeltas.Count / 2)
    if ($sortedDeltas.Count % 2) { $medianDelta = [double]$sortedDeltas[$middle] }
    else { $medianDelta = ([double]$sortedDeltas[$middle - 1] + [double]$sortedDeltas[$middle]) / 2 }
  }
  $anomalies = @()
  if ($null -ne $medianDelta -and $medianDelta -gt 0) {
    for ($i = 0; $i -lt $deltas.Count; $i++) {
      if ([Math]::Abs($deltas[$i] - $medianDelta) -gt [Math]::Max(0.002, $medianDelta * 0.05)) {
        $anomalies += [pscustomobject]@{
          packetIndex = $i + 1
          previousPtsTime = $presentationPackets[$i].ptsTime
          currentPtsTime = $presentationPackets[$i + 1].ptsTime
          ptsDelta = $deltas[$i]
          deviationFromMedian = $deltas[$i] - $medianDelta
        }
      }
    }
  }
  $csvPath = Join-Path $ReportDirectory "$Label-packets.csv"
  $packets | Export-Csv -LiteralPath $csvPath -NoTypeInformation -Encoding UTF8
  $tailStart = [Math]::Max(0, $packets.Count - 30)
  $ptsPackets = @($packets | Where-Object { $null -ne $_.ptsTime })
  $minPtsTime = if ($ptsPackets.Count -gt 0) { ($ptsPackets | Measure-Object -Property ptsTime -Minimum).Minimum } else { $null }
  $maxPtsTime = if ($ptsPackets.Count -gt 0) { ($ptsPackets | Measure-Object -Property ptsTime -Maximum).Maximum } else { $null }
  $maxPresentationEndTime = $null
  foreach ($packet in $ptsPackets) {
    if ($null -ne $packet.durationTime) {
      $endTime = [double]$packet.ptsTime + [double]$packet.durationTime
      if ($null -eq $maxPresentationEndTime -or $endTime -gt $maxPresentationEndTime) {
        $maxPresentationEndTime = $endTime
      }
    }
  }
  return [pscustomobject]@{
    packetCount = $packets.Count
    firstPackets = @($packets | Select-Object -First 10)
    lastPackets = @($packets | Select-Object -Skip $tailStart)
    firstPacketsByPts = @($presentationPackets | Select-Object -First 10)
    lastPacketsByPts = @($presentationPackets | Select-Object -Skip $tailStart)
    minPtsTime = $minPtsTime
    maxPtsTime = $maxPtsTime
    maxPresentationEndTime = $maxPresentationEndTime
    demuxOrderPtsReversalCount = $demuxOrderPtsReversalCount
    ptsDeltaOrder = "pts-ascending"
    medianPtsDeltaSeconds = $medianDelta
    minPtsDeltaSeconds = if ($deltas.Count) { ($deltas | Measure-Object -Minimum).Minimum } else { $null }
    maxPtsDeltaSeconds = if ($deltas.Count) { ($deltas | Measure-Object -Maximum).Maximum } else { $null }
    ptsDeltaAnomalyCount = $anomalies.Count
    ptsDeltaAnomalies = @($anomalies | Select-Object -First 100)
    packetCsv = $csvPath
  }
}

$results = @()
foreach ($item in @(
  [pscustomobject]@{ label = "source"; path = $SourcePath },
  [pscustomobject]@{ label = "output"; path = $OutputPath }
)) {
  Write-Host "Probing $($item.label): $($item.path)"
  $metadataArgs = @("-v", "error", "-show_streams", "-show_format",
    "-show_entries", "stream=index,codec_type,codec_name,time_base,start_pts,start_time,duration_ts,duration,nb_frames,r_frame_rate,avg_frame_rate:format=start_time,duration",
    "-of", "json", $item.path)
  $rawMetadata = & $FfprobePath @metadataArgs 2>&1
  if ($LASTEXITCODE -ne 0) { throw "ffprobe metadata scan failed for $($item.label): $($rawMetadata -join [Environment]::NewLine)" }
  $metadata = ($rawMetadata -join [Environment]::NewLine) | ConvertFrom-Json
  $metadataPath = Join-Path $ReportDirectory "$($item.label)-metadata.json"
  $metadata | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $metadataPath -Encoding UTF8
  $video = Get-PacketEvidence $item.path "v:0" "$($item.label)-video"
  $audioStreams = @($metadata.streams | Where-Object { $_.codec_type -eq "audio" })
  $audio = @()
  for ($i = 0; $i -lt $audioStreams.Count; $i++) {
    $audio += Get-PacketEvidence $item.path "a:$i" "$($item.label)-audio-$i"
  }
  $results += [pscustomobject]@{
    label = $item.label
    path = $item.path
    metadata = $metadata
    metadataFile = $metadataPath
    videoPackets = $video
    audioPackets = $audio
  }
}
$summary = [pscustomobject]@{
  schema = "biliLive-tools/video-timing-diagnostics/v2"
  generatedAt = [DateTimeOffset]::Now.ToString("o")
  ffprobePath = $FfprobePath
  media = $results
}
$summaryPath = Join-Path $ReportDirectory "video-timing-summary.json"
$summary | ConvertTo-Json -Depth 16 | Set-Content -LiteralPath $summaryPath -Encoding UTF8
Write-Host ""
Write-Host "Diagnostics complete: $summaryPath"
Write-Host "Upload the summary JSON, both metadata JSON files, and the four packet CSV files."
