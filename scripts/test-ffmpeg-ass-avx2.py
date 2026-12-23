#!/usr/bin/env python3
"""Exercise AVX2 ASS blending against scalar output across supported layouts."""

from pathlib import Path
import subprocess
import sys
import tempfile


def run(
    ffmpeg: str,
    ass_path: Path,
    pixel_format: str,
    width: int,
    height: int,
    disable_avx2: bool,
) -> list[str]:
    args = [ffmpeg, "-hide_banner", "-loglevel", "error"]
    if disable_avx2:
        args += ["-cpuflags", "-avx2"]
    args += [
        "-f", "lavfi",
        "-i", f"color=c=gray:s={width}x{height}:r=30:d=2",
        # Use a path relative to the FFmpeg working directory. MSYS2's /tmp
        # path is not a native Windows path and libass cannot open it reliably.
        "-vf", f"format={pixel_format},ass=filename='{ass_path.relative_to(Path.cwd()).as_posix()}'",
        "-frames:v", "60",
        "-f", "framemd5",
        "-",
    ]
    result = subprocess.run(args, capture_output=True, text=True, timeout=120)
    if result.returncode != 0:
        raise RuntimeError(
            f"FFmpeg failed ({result.returncode}) for {pixel_format} {width}x{height}; "
            f"command={args!r}\\nstdout:\\n{result.stdout}\\nstderr:\\n{result.stderr}"
        )
    return [line for line in result.stdout.splitlines() if line and not line.startswith("#")]


def make_ass(path: Path, width: int, height: int) -> None:
    events = []
    for i in range(96):
        x = 4 + (i * 83) % max(1, width - 240)
        y = 4 + (i * 47) % max(1, height - 48)
        start = (i % 20) * 0.05
        end = min(2.0, start + 1.5)

        def stamp(value: float) -> str:
            centiseconds = round(value * 100)
            return f"0:00:{centiseconds // 100:02d}.{centiseconds % 100:02d}"

        alpha = (i * 13) % 100
        events.append(
            f"Dialogue: 0,{stamp(start)},{stamp(end)},Default,,0,0,0,,"
            f"{{\\an7\\pos({x},{y})\\bord1\\shad1\\alpha&H{alpha:02X}&}}"
            f"Dense danmaku {i:03d} AVX2 parity"
        )

    path.write_text(
        "[Script Info]\nScriptType: v4.00+\n"
        f"PlayResX: {width}\nPlayResY: {height}\n"
        "\n[V4+ Styles]\n"
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, "
        "Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, "
        "Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n"
        "Style: Default,DejaVu Sans,30,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,"
        "0,0,0,0,100,100,0,0,1,1,1,7,10,10,10,1\n"
        "\n[Events]\n"
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
        + "\n".join(events) + "\n",
        encoding="utf-8",
    )


def main() -> int:
    ffmpeg = sys.argv[1] if len(sys.argv) > 1 else "./ffmpeg"
    cases = [
        ("yuv420p", 1280, 720),  # AVX2 2x2 chroma aggregation
        ("yuv420p", 1279, 719),  # odd frame edges and partial chroma cells
        ("yuv444p", 1280, 720),  # AVX2 planar 1x1 path
        ("gray", 1279, 719),     # AVX2 single-plane path
        ("yuv422p", 1280, 720),  # scalar fallback for asymmetric subsampling
    ]

    with tempfile.TemporaryDirectory(prefix="ass-avx2-parity-", dir=Path.cwd()) as tmp:
        root = Path(tmp)
        for pixel_format, width, height in cases:
            ass_path = root / f"dense-{pixel_format}-{width}x{height}.ass"
            make_ass(ass_path, width, height)
            scalar = run(ffmpeg, ass_path, pixel_format, width, height, True)
            optimized = run(ffmpeg, ass_path, pixel_format, width, height, False)
            if len(scalar) != 60 or len(optimized) != 60:
                raise SystemExit(
                    f"{pixel_format} {width}x{height}: expected 60 frames, "
                    f"got scalar={len(scalar)} optimized={len(optimized)}"
                )
            if scalar != optimized:
                for index, (left, right) in enumerate(zip(scalar, optimized)):
                    if left != right:
                        raise SystemExit(
                            f"{pixel_format} {width}x{height}: frame {index} differs: "
                            f"{left} != {right}"
                        )
                raise SystemExit(f"{pixel_format} {width}x{height}: framehash output differs")
            print(
                f"PASS: {pixel_format} {width}x{height}: "
                "AVX2/scalar frame-identical (60 frames)"
            )

    print(f"PASS: all {len(cases)} ASS AVX2/scalar parity cases.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
