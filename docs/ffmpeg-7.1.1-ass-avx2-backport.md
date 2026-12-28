# FFmpeg 7.1.1 ASS AVX2 + CUDA backport

This patch backports the CPU-side ASS mask compositing optimization from
[renmu123/FFmpeg-Builds](https://github.com/renmu123/FFmpeg-Builds), specifically
the `drawutils.c` AVX2 path, to the exact FFmpeg source revision used by the
current Windows application:

- FFmpeg: `n7.1.1-5-g276bd388f3-20250322`
- Source commit: `276bd388f33b5071799691aee6e0cd99c7133d61`
- Target CPU: x86-64 with runtime AVX2 (the Ryzen 7 8845H supports AVX2).

## Scope

- Accelerates eligible 8-bit planar ASS mask blending when the destination
  plane has a one-byte pixel step and symmetric horizontal/vertical subsampling.
- Runtime dispatches only when AVX2 is available; other CPUs and unsupported
  pixel layouts retain the original scalar path.
- Includes the 4:2:0 chroma aggregation path and the planar 4:4:4 / grayscale
  path. Asymmetric subsampling such as 4:2:2 deliberately remains scalar.
- The CPU AVX2 path does not require NVDEC, CUDA frames, or a newer NVENC API;
  unsupported CPUs and pixel layouts retain the scalar fallback.
- The AVX2-only path does not change ASS content, fonts, subtitle timing, frame
  rate, encoder settings, worker scheduling, or output quality by design.
- The companion CUDA compositor is included as a separate opt-in patch below;
  it has a different hardware-frame contract and is not enabled by default.

## Validation status

The initial Linux x86-64 build and 60-frame dense-ASS frame-hash comparison
passed on the pinned source revision. A broader parity matrix is now included
for:

- `yuv420p` at even and odd frame dimensions (including partial chroma edges);
- `yuv444p`;
- `gray`;
- `yuv422p` as a scalar-fallback layout.

Each case compares all 60 output frame hashes with AVX2 enabled and disabled
using `-cpuflags -avx2`. All five cases passed with identical frame hashes.

A native Windows x64 MinGW build and runtime parity workflow has now passed.
The Windows build produced `ffmpeg.exe`, confirmed its ASS filter and runtime
DLL dependencies, and passed all five 60-frame AVX2/scalar frame-hash cases.
The Linux workflow also passed the same five cases. The first parity-passing
Windows build was a correctness-only build and did not include NVENC or ffprobe.
The follow-up workflow now pins the FFmpeg 7.1.1-compatible `nv-codec-headers`
release `n12.2.72.0`, enables NVENC, retains ffprobe, and packages both
executables plus their MinGW runtime DLL dependencies, build metadata, and
SHA-256 checksums as an isolated CI artifact. This expanded build is pending CI.
Even when it passes, it remains a controlled local-evaluation build, not a
drop-in replacement for the application's bundled FFmpeg: compiler/runtime ABI,
full feature parity, fonts, and application integration still require validation.

## Application binary compatibility investigation

The private RTX 4060 acceptance bundle records the actual bundled executable as
`n7.1.1-5-g276bd388f3-20250322` built with the static FFmpeg-Builds
`win64-gpl-7.1` toolchain profile and a much broader feature set than the
initial MSYS2 proof build (including x264/x265, SVT-AV1, AMF, NVENC, QSV/VPL,
and many demuxers/filters). Therefore the MSYS2 artifact is only a patch/build
proof and must not be installed over the application's bundled FFmpeg.

A second CI job now builds the exact same FFmpeg source commit with the
FFmpeg-Builds Windows GPL 7.1 cross-toolchain image and mirrors the recorded
application's relevant codec/filter configuration. The container lacks the
optional `libzvbi` dependency, so that non-core feature is explicitly disabled.
The image also carries a newer SVT-AV1 API than FFmpeg 7.1.1 supports, so
`libsvtav1` is disabled in this test build; the image's third-party library
versions are not claimed to be identical to the 2025 bundle build. The target
RTX 4060 burn benchmark uses H.264 NVENC, so these unrelated optional encoders
are not required to validate the ASS compositor. The job asserts the ASS/CUDA filters and important
software/hardware encoders, runs the five-case AVX2/scalar parity suite under
Wine, and packages a static test build with a feature manifest and verified
checksums. It is a matching-profile test candidate, not a drop-in replacement;
local application validation and the real RTX 4060 fixture are still required.

## CUDA compositor backport

The author's 9.1 patch contains two distinct optimizations: the CPU AVX2 mask
blend and a CUDA NV12 compositor. The AVX2 portion is already isolated in
`7.1.1-ass-avx2.patch`. A second, separate backport now lives in
`7.1.1-ass-cuda-backport.patch`: it carries the CUDA kernel/PTX and adapts
`vf_subtitles.c` to FFmpeg 7.1.1's older filter-format and draw-init APIs.
It deliberately exposes `cuda=1` on both `ass=` and `subtitles=`.
That second option is essential because the application's parallel burn graph
currently uses `subtitles=`, not `ass=`.

The Windows builds pin `nv-codec-headers` to `n12.2.72.0` rather than using a newer NVENC API that may require a newer display driver than the bundled FFmpeg 7.1.1 baseline.

The CUDA filter only accepts even-sized 8-bit NV12 CUDA hardware frames. It
still asks libass to render glyph masks on the CPU, packs those masks, then
composites on the GPU and emits a new CUDA frame. It therefore needs NVDEC
hardware frames (`-hwaccel cuda -hwaccel_output_format cuda`) and a
compatible NVENC output path. Merely setting `-hwaccel cuda` is not
enough: the application's existing path downloads decoded frames to system
memory for the software subtitles filter.

A benchmark-only `parallelBurnCudaAss` opt-in now exercises this exact
path. It refuses unsupported pixel formats, odd dimensions, non-NVENC encoders,
and the hot-progress overlay path rather than silently changing their behavior.
The Windows runner accepts `-CudaAss` and preflights the CUDA subtitles
option, CUDA hwaccel, and H.264 NVENC before starting the real RTX 4060 E2E.
The option remains off by default; no normal user task is switched to CUDA.

The static Windows CI job now applies both patches and builds against the
application's pinned FFmpeg 7.1.1 source using the FFmpeg-Builds win64-gpl-7.1
toolchain profile. It must prove that both filter help pages expose `cuda`,
the expected software/hardware encoders remain present, and CPU AVX2/scalar
output stays frame-identical. CI cannot validate CUDA execution without an
NVIDIA GPU; that final check must run on the RTX 4060 laptop.

## Fixture eligibility

The private dense fixture manifest confirms the input is 1920×1080 H.264,
`yuv420p`, 30 fps, even dimensions, and 27,005 frames. Its ASS file contains
2,487 dialogues with an average of 38.68 concurrent events and a peak of 199.
It therefore meets the current CUDA filter's 8-bit 4:2:0 input guard. The
compatibility runner intentionally does not include the hot-progress overlay
asset, because the CUDA overlay graph has not been ported yet.

## RTX 4060 comparison commands

After the CUDA-enabled static artifact is built, run the same private fixture in
three modes from PowerShell. Each invocation creates a separate output, log and
JSON summary; repeat each mode three times for stable medians.

```powershell
# 1. Original software decode + software ASS compositor
pwsh -File .\scripts\run-parallel-burn-e2e.ps1 -FixtureRoot <fixture-root> -FfmpegPath <baseline-ffmpeg.exe> -FfprobePath <baseline-ffprobe.exe> -MaxWorkers 4

# 2. NVDEC + software ASS compositor (isolates the decode contribution)
pwsh -File .\scripts\run-parallel-burn-e2e.ps1 -FixtureRoot <fixture-root> -FfmpegPath <patched-ffmpeg.exe> -FfprobePath <patched-ffprobe.exe> -HardwareDecode -MaxWorkers 4

# 3. NVDEC + CUDA ASS compositor (the experimental path)
pwsh -File .\scripts\run-parallel-burn-e2e.ps1 -FixtureRoot <fixture-root> -FfmpegPath <patched-ffmpeg.exe> -FfprobePath <patched-ffprobe.exe> -CudaAss -MaxWorkers 4
```


For the longer repeated performance matrix, add `-Benchmark -WorkerCounts "4"`.
Run it once with `-HardwareDecode` for NVDEC + software subtitles and once with
`-CudaAss` for NVDEC + CUDA ASS. The benchmark collects three measured samples
per strategy/worker limit plus warmups, process CPU time, peak RSS, phase timing,
and output compatibility checks. It is intentionally a long-running test; start
with four workers before testing higher concurrency.

```powershell
# NVDEC + software subtitles
pwsh -File .\scripts\run-parallel-burn-e2e.ps1 -FixtureRoot <fixture-root> -FfmpegPath <patched-ffmpeg.exe> -FfprobePath <patched-ffprobe.exe> -HardwareDecode -Benchmark -WorkerCounts "4" -MaxWorkers 4

# NVDEC + CUDA ASS
pwsh -File .\scripts\run-parallel-burn-e2e.ps1 -FixtureRoot <fixture-root> -FfmpegPath <patched-ffmpeg.exe> -FfprobePath <patched-ffprobe.exe> -CudaAss -Benchmark -WorkerCounts "4" -MaxWorkers 4
```
The runner first compares 10 seconds of software-decoded software subtitles
against software-decoded NV12-uploaded CUDA ASS using per-frame hashes. This
isolates compositor correctness from NVDEC differences and refuses to continue
if the frames differ. The subsequent full E2E exercises NVDEC + CUDA ASS. The
runner also requires the subtitles filter to expose `cuda=1`, CUDA hwaccel,
`hwupload_cuda`, and `h264_nvenc`. The CUDA path is deliberately not enabled
for the hot-progress overlay variant yet.

## Required before shipping

1. Pass the static Windows build with pinned NVENC headers, CUDA filter checks,
   required encoder checks, artifact packaging, and checksum verification.
2. Inspect the artifact's build configuration and feature manifest. Keep it
   separate from the currently bundled executable.
3. Run the software-vs-CUDA frame-hash preflight and the full 27,005-frame E2E
   on the RTX 4060 laptop, using the same fixture, font environment, encoder
   settings, and 4-worker cap.
4. Compare three modes: original software decode/software subtitles; NVDEC
   with software subtitles; NVDEC with CUDA ASS. Repeat each mode three times
   and compare median elapsed time, CPU time, output quality, frame count,
   audio sync, and GPU VRAM/utilization.
5. Test other worker caps only after the 4-worker CUDA run is stable. Verify
   AVX2 runtime dispatch on the Ryzen 7 8845H and scalar fallback on unsupported
   CPUs.
6. Keep the original binary as fallback. Do not enable CUDA by default or ship
   the replacement until the real-machine results demonstrate a stable gain.

The author's reported ~50% speedup is a hypothesis for this workload, not an
assumed result. This branch is a targeted backport and validation candidate.
