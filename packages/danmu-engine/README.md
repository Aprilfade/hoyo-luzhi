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

## Cross-platform sidecar build (initial)

The GitHub Actions workflow `.github/workflows/rust-sidecar.yml` builds release
executables on Windows x64, Linux x64, and the native architecture of the current macOS hosted runner. It runs on
manual dispatch and when the crate or workflow changes on the migration branch.
Successful builds are uploaded as separate 14-day workflow artifacts.

This is a **build-artifact validation step only**. It does not yet copy the
binary into Electron resources, sign/notarize it, package it into installers,
or launch it from the application. Those lifecycle steps remain intentionally
out of scope until the TypeScript/Rust runtime adapter and fallback behavior
are implemented and tested.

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
