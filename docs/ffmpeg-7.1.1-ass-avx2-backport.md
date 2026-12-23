# FFmpeg 7.1.1 ASS AVX2 backport

This patch backports the CPU-side ASS mask compositing optimization from
[renmu123/FFmpeg-Builds](https://github.com/renmu123/FFmpeg-Builds), specifically
the `drawutils.c` AVX2 path, to the exact FFmpeg source revision bundled by
the current Windows application:

- FFmpeg: `n7.1.1-5-g276bd388f3-20250322`
- Source commit: `276bd388f33b5071799691aee6e0cd99c7133d61`
- Target CPU: x86-64 with runtime AVX2 (the Ryzen 7 8845H supports AVX2).

## Scope

- Accelerates the CPU ASS mask blending path for eligible 8-bit planar samples.
- Runtime dispatches only when AVX2 is available; other CPUs keep the scalar path.
- Does not require a newer NVIDIA driver, NVDEC, CUDA frames, or a new NVENC API.
- Does not change ASS content, fonts, subtitle timing, frame rate, encoder settings,
  worker scheduling, or output quality by design.
- The separate CUDA compositor in the author's FFmpeg 9.1 patch is deliberately
  not included in this first backport. It changes the hardware-frame/filter graph
  contract and must be ported and validated separately against the application's
  current FFmpeg 7.1.1 pipeline.

## Validation required before shipping

1. Apply this patch to the exact source commit above with `git apply --check`.
2. Build a separate Windows x64 FFmpeg binary; do not overwrite the current bundle.
3. Compare frame hashes with AVX2 enabled and disabled (`-cpuflags -avx2`).
4. Run the RTX 4060 dense ASS end-to-end matrix against the same source fixture,
   background application state, Worker count, encoder settings, and sync/quality
   assertions as the existing baseline.
5. Keep the old binary as fallback. No production default changes until repeated
   end-to-end measurements show a stable gain.

The author's reported speedup is not assumed to transfer unchanged to this
application. This patch is a targeted backport candidate, not a claim of a 50%
gain on the user's workload.
