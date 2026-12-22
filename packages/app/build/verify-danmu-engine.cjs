const { readFile } = require("node:fs/promises");

/**
 * Validate the PE signature and machine type before the executable is shipped.
 * This deliberately checks the Windows x64 architecture, not just file existence.
 */
async function verifyWindowsSidecar(filePath) {
  const executable = await readFile(filePath);
  if (executable.length < 0x46 || executable[0] !== 0x4d || executable[1] !== 0x5a) {
    throw new Error("Invalid or truncated DOS executable header");
  }

  const peOffset = executable.readUInt32LE(0x3c);
  if (peOffset < 0x40 || peOffset + 6 > executable.length) {
    throw new Error("Invalid or truncated PE header offset");
  }
  if (
    executable[peOffset] !== 0x50 ||
    executable[peOffset + 1] !== 0x45 ||
    executable[peOffset + 2] !== 0x00 ||
    executable[peOffset + 3] !== 0x00
  ) {
    throw new Error("Invalid PE signature");
  }

  const machine = executable.readUInt16LE(peOffset + 4);
  if (machine !== 0x8664) {
    throw new Error(`Expected Windows x64 PE machine 0x8664, received 0x${machine.toString(16)}`);
  }

  return { sizeBytes: executable.length, machine };
}

module.exports = { verifyWindowsSidecar };
