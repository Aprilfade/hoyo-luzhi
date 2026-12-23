# FFmpeg 7.1.1 ASS AVX2 backport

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
- Does not require a newer NVIDIA driver, NVDEC, CUDA frames, or a new NVENC API.
- Does not change ASS content, fonts, subtitle timing, frame rate, encoder
  settings, worker scheduling, or output quality by design.
- The separate CUDA compositor in the author's FFmpeg 9.1 patch is deliberately
  not included in this first backport. It changes the hardware-frame/filter
  graph contract and must be ported and validated separately against the
  application's current FFmpeg 7.1.1 pipeline.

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

A native Windows x64 MinGW build workflow has also been added. Its first attempt
failed before compilation because two requested MSYS2 package names were not
available. The package list was corrected; the Windows build is being rerun.
This means Windows compilation and parity are not yet validated.

## Required before shipping

1. Complete the native Windows x64 FFmpeg build and pixel-format parity matrix.
2. Build a separate Windows x64 FFmpeg binary with the same toolchain family
   used for the application's FFmpeg distribution. Do not overwrite the
   current binary.
3. Verify runtime dispatch on the Ryzen 7 8845H and confirm unsupported CPUs
   fall back to scalar code.
4. Run the RTX 4060 dense ASS end-to-end matrix against the same source fixture,
   background application state, Worker count, encoder settings, and
   synchronization/quality assertions as the existing baseline.
5. Keep the old binary as fallback. No production default changes until
   repeated end-to-end measurements show a stable gain.

The author's reported speedup is not assumed to transfer unchanged to this
application. This patch is a targeted backport candidate, not a claim of a
50% gain on the user's workload.
