[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$FixtureRoot,

  [Parameter(Mandatory = $true)]
  [string]$FfmpegPath,

  [Parameter(Mandatory = $true)]
  [string]$FfprobePath,

  [string]$ReportDirectory = "",

  [switch]$CudaAss,

  [switch]$HardwareDecode,

  [ValidateRange(2, 10)]
  [int]$MaxWorkers = 4,

  [switch]$Benchmark,

  [string]$WorkerCounts = "4"
)

$ErrorActionPreference = "Stop"
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$fixtureRoot = (Resolve-Path $FixtureRoot).Path
$FfmpegPath = (Resolve-Path $FfmpegPath).Path
$FfprobePath = (Resolve-Path $FfprobePath).Path

# This compatibility run is intentionally restricted to the target RTX 4060 Laptop GPU.
$nvidiaSmi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
if (-not $nvidiaSmi) {
  throw "NVIDIA RTX 4060 Laptop GPU required: nvidia-smi was not found."
}
$gpuIdentity = (& $nvidiaSmi.Source --query-gpu=name,memory.total --format=csv,noheader 2>$null | Select-Object -First 1)
if ($LASTEXITCODE -ne 0 -or
    $gpuIdentity -notmatch "RTX 4060 Laptop GPU" -or
    $gpuIdentity -notmatch "8\d{3} MiB") {
  throw "This E2E is restricted to NVIDIA GeForce RTX 4060 Laptop GPU with approximately 8 GB VRAM. Detected: $gpuIdentity"
}

foreach ($required in @(
  (Join-Path $fixtureRoot "scripts/verify_video_burn.py"),
  (Join-Path $fixtureRoot "manifests/video-burn.json")
)) {
  if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
    throw "Missing fixture repository file: $required"
  }
}

Push-Location $fixtureRoot
try {
  python scripts/verify_video_burn.py
  if ($LASTEXITCODE -ne 0) { throw "Fixture verification failed." }
} finally {
  Pop-Location
}

$video = Join-Path $fixtureRoot "video-burn/dense/dense-1080p.mp4"
$ass = Join-Path $fixtureRoot "video-burn/dense/dense-1080p.ass"
foreach ($input in @($video, $ass, $FfmpegPath, $FfprobePath)) {
  if (-not (Test-Path -LiteralPath $input -PathType Leaf)) {
    throw "Required E2E input not found: $input"
  }
}

if ($CudaAss) {
  $filterHelp = (& $FfmpegPath -hide_banner -h filter=subtitles 2>&1 | Out-String)
  if ($LASTEXITCODE -ne 0 -or $filterHelp -notmatch "cuda") {
    throw "The selected FFmpeg does not expose subtitles=cuda=1. Use the CUDA-enabled FFmpeg test artifact."
  }
  $encoderList = (& $FfmpegPath -hide_banner -encoders 2>&1 | Out-String)
  if ($LASTEXITCODE -ne 0 -or $encoderList -notmatch "h264_nvenc") {
    throw "The selected FFmpeg does not expose h264_nvenc."
  }
  $hwaccels = (& $FfmpegPath -hide_banner -hwaccels 2>&1 | Out-String)
  if ($LASTEXITCODE -ne 0 -or $hwaccels -notmatch "cuda") {
    throw "The selected FFmpeg does not expose CUDA hardware acceleration."
  }
}
foreach ($input in @($video, $ass)) {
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

if ([string]::IsNullOrWhiteSpace($ReportDirectory)) {
  $ReportDirectory = Join-Path $repoRoot "benchmark-results/parallel-burn-e2e"
}
New-Item -ItemType Directory -Force -Path $ReportDirectory | Out-Null
$ReportDirectory = (Resolve-Path $ReportDirectory).Path

if ($CudaAss) {
  & (Join-Path $PSScriptRoot "test-ffmpeg-ass-cuda-parity.ps1") `
    -Video $video `
    -Ass $ass `
    -FfmpegPath $FfmpegPath `
    -Seconds 10 `
    -ReportDirectory (Join-Path $ReportDirectory "cuda-parity")
}
$stamp = "{0}-{1}" -f (Get-Date -Format "yyyyMMdd-HHmmss-fff"), ([guid]::NewGuid().ToString("N").Substring(0, 8))
$output = Join-Path $ReportDirectory "dense-output-$stamp.mp4"
$logPath = Join-Path $ReportDirectory "dense-e2e-$stamp.log"
$summaryPath = Join-Path $ReportDirectory "dense-e2e-$stamp-summary.json"

$systemInfo = [ordered]@{
  computer = Get-CimInstance -ClassName Win32_ComputerSystem -ErrorAction SilentlyContinue |
    Select-Object Manufacturer, Model
  bios = Get-CimInstance -ClassName Win32_BIOS -ErrorAction SilentlyContinue |
    Select-Object SMBIOSBIOSVersion, ReleaseDate
  activePowerScheme = (& powercfg.exe /getactivescheme 2>$null | Out-String).Trim()
  displayAdapters = @(Get-CimInstance -ClassName Win32_VideoController -ErrorAction SilentlyContinue |
    Select-Object Name, DriverVersion, CurrentHorizontalResolution, CurrentVerticalResolution, CurrentRefreshRate)
}

$envNames = @(
  "BILI_E2E", "BILI_E2E_BENCHMARK", "BILI_E2E_VIDEO", "BILI_E2E_ASS",
  "BILI_E2E_HOT", "BILI_E2E_OUTPUT", "BILI_E2E_FFMPEG", "BILI_E2E_FFPROBE",
  "BILI_E2E_GPU_INFO", "BILI_E2E_SYSTEM_INFO", "BILI_E2E_CUDA_ASS", "BILI_E2E_HARDWARE_DECODE", "BILI_E2E_MAX_WORKERS", "BILI_E2E_WORKER_COUNTS"
)
$previousEnv = @{}
foreach ($name in $envNames) {
  $previousEnv[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
}

$startedAt = [DateTimeOffset]::UtcNow
$testExitCode = 1
$gpuDetails = $null
try {
  $env:BILI_E2E = "1"
  $env:BILI_E2E_BENCHMARK = if ($Benchmark) { "1" } else { "0" }
  $env:BILI_E2E_CUDA_ASS = if ($CudaAss) { "1" } else { "0" }
  $env:BILI_E2E_HARDWARE_DECODE = if ($HardwareDecode) { "1" } else { "0" }
  $env:BILI_E2E_MAX_WORKERS = [string]$MaxWorkers
  $env:BILI_E2E_WORKER_COUNTS = $WorkerCounts
  $env:BILI_E2E_VIDEO = $video
  $env:BILI_E2E_ASS = $ass
  $env:BILI_E2E_HOT = ""
  $env:BILI_E2E_OUTPUT = $output
  $env:BILI_E2E_FFMPEG = $FfmpegPath
  $env:BILI_E2E_FFPROBE = $FfprobePath
  $gpuDetails = (& $nvidiaSmi.Source --query-gpu=name,driver_version,memory.total,memory.used,utilization.gpu,power.draw,power.limit,clocks.gr,temperature.gpu --format=csv,noheader 2>$null | Select-Object -First 1)
  $env:BILI_E2E_GPU_INFO = $gpuDetails
  $env:BILI_E2E_SYSTEM_INFO = $systemInfo | ConvertTo-Json -Depth 6 -Compress

  Write-Host "Running one compatibility E2E only; performance benchmark remains disabled."
  Write-Host "CUDA ASS opt-in: $([bool]$CudaAss)"
  Write-Host "Parallel NVDEC hardware decode: $($HardwareDecode -or $CudaAss)"
  Write-Host "Parallel worker cap: $MaxWorkers"
  Write-Host "Performance benchmark enabled: $([bool]$Benchmark); worker counts: $WorkerCounts"
  Write-Host "GPU: $gpuIdentity"
  Write-Host "Video: $video"
  Write-Host "ASS: $ass"
  Write-Host "Output: $output"
  Push-Location (Join-Path $repoRoot "packages/shared")
  try {
    & pnpm exec vitest run test/task/parallelBurnE2E.test.ts 2>&1 |
      Tee-Object -FilePath $logPath
    $testExitCode = $LASTEXITCODE
  } finally {
    Pop-Location
  }
} finally {
  foreach ($name in $envNames) {
    if ($null -eq $previousEnv[$name]) {
      Remove-Item "Env:$name" -ErrorAction SilentlyContinue
    } else {
      [Environment]::SetEnvironmentVariable($name, $previousEnv[$name], "Process")
    }
  }
}

$finishedAt = [DateTimeOffset]::UtcNow
$summary = [ordered]@{
  schemaVersion = 1
  purpose = "single-parallel-burn-compatibility-e2e"
  startedAtIso = $startedAt.ToString("o")
  finishedAtIso = $finishedAt.ToString("o")
  elapsedMs = [math]::Round(($finishedAt - $startedAt).TotalMilliseconds, 3)
  exitCode = $testExitCode
  gpu = $gpuIdentity
  gpuDetails = $gpuDetails
  system = $systemInfo
  fixtureVideo = [System.IO.Path]::GetFileName($video)
  fixtureAss = [System.IO.Path]::GetFileName($ass)
  outputFile = [System.IO.Path]::GetFileName($output)
  outputExists = Test-Path -LiteralPath $output -PathType Leaf
  outputBytes = if (Test-Path -LiteralPath $output -PathType Leaf) { (Get-Item -LiteralPath $output).Length } else { $null }
  logFile = [System.IO.Path]::GetFileName($logPath)
  performanceBenchmarkEnabled = $false
  cudaAssEnabled = [bool]$CudaAss
  hardwareDecodeEnabled = $HardwareDecode -or $CudaAss
  maxWorkers = $MaxWorkers
  benchmarkEnabled = [bool]$Benchmark
  benchmarkWorkerCounts = $WorkerCounts
}
$summary | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $summaryPath -Encoding UTF8
Write-Host "E2E summary: $summaryPath"
Write-Host "E2E log: $logPath"
if ($testExitCode -ne 0) {
  throw "Parallel burn compatibility E2E failed with exit code $testExitCode. Preserve the output, summary and log for diagnosis."
}
