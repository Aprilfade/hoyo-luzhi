const assert = require("node:assert/strict");
const { mkdtemp, rm, writeFile } = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { verifyWindowsSidecar } = require("../packages/app/build/verify-danmu-engine.cjs");

async function writePe(filePath, machine = 0x8664) {
  const bytes = Buffer.alloc(0x80);
  bytes[0] = 0x4d;
  bytes[1] = 0x5a;
  bytes.writeUInt32LE(0x40, 0x3c);
  bytes.write("PE\0\0", 0x40, 4, "binary");
  bytes.writeUInt16LE(machine, 0x44);
  await writeFile(filePath, bytes);
}

test("accepts a valid Windows x64 PE executable", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "danmu-sidecar-pe-"));
  const filePath = path.join(directory, "danmu-engine.exe");
  try {
    await writePe(filePath);
    const result = await verifyWindowsSidecar(filePath);
    assert.equal(result.machine, 0x8664);
    assert.equal(result.sizeBytes, 0x80);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rejects a Windows ARM64 executable", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "danmu-sidecar-pe-"));
  const filePath = path.join(directory, "danmu-engine.exe");
  try {
    await writePe(filePath, 0xaa64);
    await assert.rejects(verifyWindowsSidecar(filePath), /Expected Windows x64 PE machine/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rejects a non-PE file", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "danmu-sidecar-pe-"));
  const filePath = path.join(directory, "danmu-engine.exe");
  try {
    await writeFile(filePath, "not an executable");
    await assert.rejects(verifyWindowsSidecar(filePath), /Invalid or truncated DOS executable header/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
