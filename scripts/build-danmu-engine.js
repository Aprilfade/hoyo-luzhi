import { spawnSync } from "node:child_process";
import { copyFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import sidecarVerifier from "../packages/app/build/verify-danmu-engine.cjs";

const { verifyWindowsSidecar } = sidecarVerifier;

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

if (process.platform !== "win32" || process.arch !== "x64") {
  throw new Error(
    `Rust Sidecar packaging is supported only on Windows x64 (current: ${process.platform}/${process.arch}).`,
  );
}

const manifest = path.join(repositoryRoot, "packages", "danmu-engine", "Cargo.toml");
const build = spawnSync(
  "cargo",
  ["build", "--release", "--manifest-path", manifest],
  { cwd: repositoryRoot, stdio: "inherit", windowsHide: true },
);

if (build.error) throw build.error;
if (build.status !== 0) {
  throw new Error(`cargo build failed with exit code ${build.status ?? "unknown"}`);
}

const source = path.join(
  repositoryRoot,
  "packages",
  "danmu-engine",
  "target",
  "release",
  "danmu-engine.exe",
);
const destination = path.join(
  repositoryRoot,
  "packages",
  "app",
  "resources",
  "bin",
  "danmu-engine.exe",
);

await mkdir(path.dirname(destination), { recursive: true });
await copyFile(source, destination);
const verified = await verifyWindowsSidecar(destination);
console.log(
  `Windows x64 Rust Sidecar staged: ${destination} (${verified.sizeBytes} bytes)`,
);
