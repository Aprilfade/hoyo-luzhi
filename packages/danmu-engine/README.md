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

## Windows sidecar build

The GitHub Actions workflow `.github/workflows/rust-sidecar.yml` builds the Windows x64 release executable on `windows-latest`. It runs on manual dispatch and when the crate or workflow changes on the migration branch. The executable is uploaded as a 14-day workflow artifact.

This is a **build-artifact validation step only**. It does not yet copy the
binary into Electron resources, sign/notarize it, package it into installers,
or launch it from the application. Those lifecycle steps remain intentionally
out of scope until the TypeScript/Rust runtime adapter and fallback behavior
are implemented and tested.

## Streaming XML prototype (not production-enabled)

The experimental `parseXmlStream` operation reads a recorder XML file from a
path using a buffered reader and visits `d`, `sc`, `gift`, and `guard`
elements one at a time. The visitor receives each event as a small JSON object;
callers can process and discard it immediately instead of retaining a complete
XML string and parser DOM.

Example request:

```json
{
  "operation": "parseXmlStream",
  "inputPath": "C:\\recordings\\danmu.xml",
  "parseRaw": false
}
```

The `parseXmlStream` CLI operation returns per-type counts. The `streamXmlEvents` operation writes one JSON object per line (event type plus item), followed by a final summary line. This NDJSON protocol lets a TypeScript consumer apply existing JavaScript filters/transforms as events arrive without buffering the entire XML document. The library visitor is also available directly. It decodes XML entities and CDATA, supports empty
event elements, and can optionally preserve the `raw` attribute.

This is a compatibility prototype only. It does not replace
`fast-xml-parser` or generate merged XML. The separate experimental
`parseXmlMetadata` operation covers common BililiveRecorder attributes,
BLREC-style child elements, timestamp formats, platform/version fields, and
legacy plain-text comment aliases. It is checked against a shared fixture and
the existing TypeScript matchers, but real recorder-file parity remains open.
Do not route user conversions through it until differential fixtures cover
real recorder files and the Windows performance/memory benchmark is complete.
The NDJSON protocol is an integration seam only; no production task currently
launches it.

## Migration boundary

This crate does not launch FFmpeg or replace the production TypeScript path yet.
The existing implementation remains authoritative until parity tests cover
real-world presets and the Electron packaging/sidecar lifecycle is implemented.
Do not remove or change the legacy TypeScript implementation during this phase.

## Rust/TypeScript XML benchmark

The shared benchmark harness can include the Rust sidecar end-to-end path when
`DANMU_RUST_ENGINE_PATH` points to a built executable:

```powershell
cargo build --release --manifest-path packages/danmu-engine/Cargo.toml
$env:DANMU_RUST_ENGINE_PATH = (Resolve-Path "packages/danmu-engine/target/release/danmu-engine.exe").Path
$env:DANMU_XML_BENCH_COUNT = "10000"
$env:DANMU_XML_BENCH_ITERATIONS = "3"
pnpm --filter @biliLive-tools/shared run benchmark:danmu-xml
```

The Rust number includes process startup, XML parsing, JSON serialization, and
stdout IPC; it is an end-to-end comparison, not a parser-only microbenchmark.
On Windows, the final NDJSON summary also reports the sidecar's current working
set, peak working set, private bytes, and peak pagefile usage using the OS process
memory counters. The benchmark reports the median of those per-run measurements.
The CI smoke test uses a small fixture to validate the protocol and counts,
not to establish a performance claim. Record Node/Rust versions, input bytes,
median time, and memory snapshots when running the larger local profiles.

For a repeatable hosted Windows x64 profile, run the manual workflow
`.github/workflows/rust-xml-benchmark.yml`. It runs 10k, 50k, and 100k events
per type sequentially on one Windows runner, with one warm-up plus three
measured samples, and uploads JSON reports as a workflow artifact. The report
contains runtime/platform details, input sizes, timing medians, Node memory
snapshots, and Rust process-memory medians. This synthetic profile is a
baseline only; real recorder files are still required before enabling Rust in
the production conversion path.

Metadata parsing is exposed as a separate operation:

```json
{
  "operation": "parseXmlMetadata",
  "inputPath": "C:\\\\recordings\\\\danmu.xml"
}
```

It returns nullable start timestamp, room ID, title, username, platform, and BililiveRecorder version fields. This first pass covers common BililiveRecorder attributes, BLREC-style metadata elements, RFC3339 timestamps, numeric millisecond timestamps, and the legacy plain-text comment aliases. Rust and TypeScript tests share a metadata fixture and compare the existing TypeScript matchers. Source-priority precedence is preserved independently of XML element order. The parser only retains a bounded 16 KiB window when a legacy metadata marker is detected; real recorder-file parity remains open.

The next stages are:

1. expand golden parity fixtures from the existing DanmuConfig defaults and
   preset corpus;
2. benchmark large XML parsing/filtering workloads and port only measured
   bottlenecks;
3. add a platform-aware sidecar build/package step and an opt-in runtime adapter;
4. run old/new differential tests before enabling the Rust path by default.

This keeps the migration reversible and avoids breaking existing users' presets.


## XML event structure compatibility guard

The streaming visitor enables closing-tag name validation. It currently rejects
nested child elements inside a recorder event instead of flattening their text
into `#text`, because that would silently differ from fast-xml-parser's nested
object representation. This is intentional fail-closed behavior: if a real
recorder fixture contains nested markup, extend the visitor and shared parity
fixtures before considering it supported. The TypeScript production parser is
unchanged.


## Shared XML parity fixture

The Rust integration tests consume the same
`packages/shared/test/fixtures/danmu-xml-stream.json` golden fixture as the
TypeScript parity tests. Both `parseRaw=false` and `parseRaw=true` compare all
four event collections against the shared expected objects. This validates the
cross-language contract for the covered fixture; representative real recorder
files are still required before production cutover.


## Persistent Windows sidecar protocol (experimental)

The executable now has an opt-in `--server` mode. It stays alive and accepts one JSON request per stdin line; every output record is newline-delimited JSON and carries the matching `requestId`.

Supported operations in server mode:

- `genDanmuArgs`
- `processDanmuOffset`
- `parseXmlMetadata`
- `parseXmlStream`
- `streamXmlEvents` (emits `type: "event"` records followed by a `type: "summary"` record)
- `shutdown`

Recoverable request failures are returned as `type: "error"` records and do not terminate the process. Malformed JSON is also reported and the server continues. Requests are processed sequentially in arrival order; this first version does not support cancellation or parallel execution. Each request line is limited to 8 MiB.

Example:

```powershell
'{"requestId":"one","operation":"genDanmuArgs","resolution":[1920,1080]}' |
  .\\danmu-engine.exe --server
```

This is a protocol/lifecycle prototype, not yet the production Electron adapter. The caller must keep stdin/stdout pipes alive, correlate records by `requestId`, apply timeouts, and shut down the process. Production routing remains TypeScript until the Node client, cancellation policy, crash recovery, Windows resources packaging, and installer tests are complete.


A Node client prototype lives at `packages/shared/src/task/danmuEngineSidecar.ts`. It starts `--server`, correlates records by requestId, dispatches streamed events, applies per-request timeouts, rejects pending calls on process exit, and performs bounded graceful shutdown. A timeout only stops waiting; it does not cancel an in-flight Rust operation. Windows CI builds the sidecar before shared tests and runs a real client/server integration test. The client remains opt-in and is not imported by the production conversion flow.

The Node client also enforces the 8 MiB request-line limit before writing to stdin. `RestartingDanmuSidecar` is an opt-in supervisor: it lazily starts the process and can retry one unexpected crash only when the caller explicitly opts in and the operation is replay-safe. For streamed XML it will not retry after any event has already been delivered, avoiding duplicate partial callbacks. This is recovery scaffolding, not a production integration; restart behavior still needs end-to-end fault-injection tests in the packaged Windows app.
