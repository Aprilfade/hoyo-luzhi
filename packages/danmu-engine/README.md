# Rust Danmaku Engine

This crate is the first isolated Rust port in the biliLive-tools migration. It
currently ports the pure, deterministic parts of the existing TypeScript
DanmakuFactory adapter:

- responsive font-size interpolation/extrapolation;
- legacy DanmakuFactory CLI argument generation;
- a JSON stdin/stdout executable contract.

## Build and test

From the repository root:

```bash
cargo test --manifest-path packages/danmu-engine/Cargo.toml
cargo build --release --manifest-path packages/danmu-engine/Cargo.toml
```

The executable reads one JSON DanmuConfig object from stdin and prints an
object containing args and effectiveConfig to stdout.

## Migration boundary

This crate does not launch FFmpeg or replace the production TypeScript path yet.
The existing implementation remains authoritative until parity tests cover
real-world presets and the Electron packaging/sidecar lifecycle is implemented.
Do not remove or change the legacy TypeScript implementation during this phase.

The next stages are:

1. expand golden parity fixtures from the existing DanmuConfig defaults and
   preset corpus;
2. benchmark large XML parsing/filtering workloads and port only measured
   bottlenecks;
3. add a platform-aware sidecar build/package step and an opt-in runtime adapter;
4. run old/new differential tests before enabling the Rust path by default.

This keeps the migration reversible and avoids breaking existing users' presets.
