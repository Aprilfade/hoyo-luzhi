# Rust Danmaku Engine

This crate is the first isolated Rust port in the biliLive-tools migration. It
currently ports the pure, deterministic parts of the existing TypeScript
DanmakuFactory adapter:

- responsive font-size interpolation/extrapolation;
- legacy DanmakuFactory CLI argument generation;
- timestamp filtering and offset shifting for regular danmaku and other event types;
- a JSON stdin/stdout executable contract.

The TypeScript package tests and Rust integration tests consume the same
fixture file at `packages/shared/test/fixtures/danmu-engine-parity.json`. This
keeps the expected outputs shared instead of maintaining two independent sets
of examples.

## Build and test

From the repository root:

```bash
cargo test --manifest-path packages/danmu-engine/Cargo.toml
cargo build --release --manifest-path packages/danmu-engine/Cargo.toml
```

The executable reads one JSON request from stdin and prints JSON to stdout. The default
operation is `genDanmuArgs`; `processDanmuOffset` accepts `items`, `videoDuration`,
`startOffset`, and optional `isP` fields and returns the processed `items`.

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
