#!/usr/bin/env python3
"""Check that the AVX2 ASS blend path is pixel-identical to the scalar path."""

from pathlib import Path
import subprocess
import sys
import tempfile


def run(ffmpeg: str, ass_path: Path, disable_avx2: bool) -> list[str]:
    args = [ffmpeg, "-hide_banner", "-loglevel", "error"]
    if disable_avx2:
        args += ["-cpuflags", "-avx2"]
    args += [
        "-f", "lavfi",
        "-i", "color=c=gray:s=1280x720:r=30:d=2",
        "-vf", f"ass=filename='{ass_path.as_posix()}'",
        "-frames:v", "60",
        "-f", "framemd5",
        "-",
    ]
    result = subprocess.run(args, check=True, capture_output=True, text=True, timeout=120)
    return [line for line in result.stdout.splitlines() if line and not line.startswith("#")]


def main() -> int:
    ffmpeg = sys.argv[1] if len(sys.argv) > 1 else "./ffmpeg"
    with tempfile.TemporaryDirectory(prefix="ass-avx2-parity-") as tmp:
        root = Path(tmp)
        ass_path = root / "dense.ass"
        events = []
        for i in range(96):
            x = 20 + (i * 83) % 1120
            y = 20 + (i * 47) % 620
            start = (i % 20) * 0.05
            end = min(2.0, start + 1.5)
            def stamp(value: float) -> str:
                centiseconds = round(value * 100)
                return f"0:00:{centiseconds // 100:02d}.{centiseconds % 100:02d}"
            events.append(
                f"Dialogue: 0,{stamp(start)},{stamp(end)},Default,,0,0,0,,"
                f"{{\\an7\\pos({x},{y})\\bord1\\shad1}}Dense danmaku {i:03d} AVX2 parity"
            )
        ass_path.write_text(
            "[Script Info]\nScriptType: v4.00+\nPlayResX: 1280\nPlayResY: 720\n"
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
        scalar = run(ffmpeg, ass_path, True)
        optimized = run(ffmpeg, ass_path, False)
        if len(scalar) != 60 or len(optimized) != 60:
            raise SystemExit(f"expected 60 frames, got scalar={len(scalar)} optimized={len(optimized)}")
        if scalar != optimized:
            for index, (left, right) in enumerate(zip(scalar, optimized)):
                if left != right:
                    raise SystemExit(f"framehash mismatch at frame {index}: {left} != {right}")
            raise SystemExit("framehash output differs")
        print("PASS: AVX2 and scalar ASS output are frame-identical (60 frames, dense ASS).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
