[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$Video,

  [Parameter(Mandatory = $true)]
  [string]$Ass,

  [Parameter(Mandatory = $true)]
  [string]$FfmpegPath,

  [ValidateRange(1, 120)]
  [int]$Seconds = 10,

  [string]$ReportDirectory = ""
)

$ErrorActionPreference = "Stop"
$Video = (Resolve-Path -LiteralPath $Video).Path
$Ass = (Resolve-Path -LiteralPath $Ass).Path
$FfmpegPath = (Resolve-Path -LiteralPath $FfmpegPath).Path

$filterHelp = (& $FfmpegPath -hide_banner -h filter=subtitles 2>&1 | Out-String)
if ($LASTEXITCODE -ne 0 -or $filterHelp -notmatch "cuda") {
  throw "The selected FFmpeg does not expose subtitles=cuda=1."
}
$hwaccels = (& $FfmpegPath -hide_banner -hwaccels 2>&1 | Out-String)
if ($LASTEXITCODE -ne 0 -or $hwaccels -notmatch "cuda") {
  throw "The selected FFmpeg does not expose CUDA hardware acceleration."
}

$filterList = (& $FfmpegPath -hide_banner -filters 2>&1 | Out-String)
if ($LASTEXITCODE -ne 0 -or $filterList -notmatch "hwupload_cuda") {
  throw "The selected FFmpeg does not expose hwupload_cuda."
}

if ([string]::IsNullOrWhiteSpace($ReportDirectory)) {
  $ReportDirectory = Join-Path $PSScriptRoot "..\benchmark-results\cuda-ass-parity"
}
New-Item -ItemType Directory -Force -Path $ReportDirectory | Out-Null
$ReportDirectory = (Resolve-Path $ReportDirectory).Path
$stamp = Get-Date -Format "yyyyMMdd-HHmmss-fff"
$cpuHash = Join-Path $ReportDirectory "cpu-nvdec-$stamp.framemd5"
$cudaHash = Join-Path $ReportDirectory "cuda-ass-$stamp.framemd5"
$cpuLog = Join-Path $ReportDirectory "cpu-nvdec-$stamp.log"
$cudaLog = Join-Path $ReportDirectory "cuda-ass-$stamp.log"
$summaryPath = Join-Path $ReportDirectory "cuda-ass-parity-$stamp.json"
$tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("bililive-cuda-ass-parity-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $tempRoot | Out-Null
Copy-Item -LiteralPath $Ass -Destination (Join-Path $tempRoot "dense.ass")

$startedAt = [DateTimeOffset]::UtcNow
$cpuExit = 1
$cudaExit = 1
$identical = $false
$cpuRows = @()
$cudaRows = @()
$firstMismatch = $null
try {
  Push-Location $tempRoot
  try {
    # Decode the same source in software for both paths. The reference keeps
    # the software subtitles filter; the candidate uploads NV12 and composites on CUDA.
    $cpuArgs = @(
      "-hide_banner", "-loglevel", "error", "-y",
      "-i", $Video,
      "-t", [string]$Seconds,
      "-vf", "subtitles=dense.ass,format=yuv420p",
      "-an", "-sn", "-dn",
      "-fps_mode", "passthrough",
      "-f", "framemd5", $cpuHash
    )
    & $FfmpegPath @cpuArgs 2>&1 | Tee-Object -FilePath $cpuLog
    $cpuExit = $LASTEXITCODE
    if ($cpuExit -ne 0) {
      throw "NVDEC + software subtitles reference failed with exit code $cpuExit."
    }

    $cudaArgs = @(
      "-hide_banner", "-loglevel", "error", "-y",
      "-i", $Video,
      "-t", [string]$Seconds,
      "-vf", "format=nv12,hwupload_cuda,subtitles=dense.ass:cuda=1,hwdownload,format=nv12,format=yuv420p",
      "-an", "-sn", "-dn",
      "-fps_mode", "passthrough",
      "-f", "framemd5", $cudaHash
    )
    & $FfmpegPath @cudaArgs 2>&1 | Tee-Object -FilePath $cudaLog
    $cudaExit = $LASTEXITCODE
    if ($cudaExit -ne 0) {
      throw "NVDEC + CUDA ASS candidate failed with exit code $cudaExit."
    }

    $cpuRows = @(Get-Content -LiteralPath $cpuHash | Where-Object { $_ -and $_ -notmatch "^\s*#" })
    $cudaRows = @(Get-Content -LiteralPath $cudaHash | Where-Object { $_ -and $_ -notmatch "^\s*#" })
    if ($cpuRows.Count -eq 0 -or $cudaRows.Count -eq 0) {
      throw "Frame-hash output was empty."
    }
    if ($cpuRows.Count -ne $cudaRows.Count) {
      $firstMismatch = [math]::Min($cpuRows.Count, $cudaRows.Count)
    } else {
      for ($i = 0; $i -lt $cpuRows.Count; $i++) {
        $cpuFields = @($cpuRows[$i].Split(",") | ForEach-Object { $_.Trim() })
        $cudaFields = @($cudaRows[$i].Split(",") | ForEach-Object { $_.Trim() })
        if ($cpuFields.Count -lt 6 -or $cudaFields.Count -lt 6 -or
            $cpuFields[2] -ne $cudaFields[2] -or $cpuFields[5] -ne $cudaFields[5]) {
          $firstMismatch = $i
          break
        }
      }
    }
    $identical = $null -eq $firstMismatch
  } finally {
    Pop-Location
  }
} finally {
  $finishedAt = [DateTimeOffset]::UtcNow
  $summary = [ordered]@{
    schemaVersion = 1
    purpose = "software-subtitles-vs-uploaded-cuda-ass-pixel-parity"
    startedAtIso = $startedAt.ToString("o")
    finishedAtIso = $finishedAt.ToString("o")
    elapsedMs = [math]::Round(($finishedAt - $startedAt).TotalMilliseconds, 3)
    seconds = $Seconds
    cpuExitCode = $cpuExit
    cudaExitCode = $cudaExit
    cpuFrameCount = $cpuRows.Count
    cudaFrameCount = $cudaRows.Count
    identical = $identical
    firstMismatchFrame = $firstMismatch
    video = [System.IO.Path]::GetFileName($Video)
    ass = [System.IO.Path]::GetFileName($Ass)
    cpuHashFile = [System.IO.Path]::GetFileName($cpuHash)
    cudaHashFile = [System.IO.Path]::GetFileName($cudaHash)
    cpuLogFile = [System.IO.Path]::GetFileName($cpuLog)
    cudaLogFile = [System.IO.Path]::GetFileName($cudaLog)
  }
  $summary | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $summaryPath -Encoding UTF8
  Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
}
Write-Host "CUDA ASS parity summary: $summaryPath"
if (-not $identical) {
  throw "CUDA ASS output differs from the NVDEC software-subtitles reference. Inspect frame hashes and logs before using this path."
}
Write-Host "PASS: $($cpuRows.Count) NVDEC frames are pixel-identical between software subtitles and CUDA ASS."
