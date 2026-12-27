import { readdirSync, readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";

const testTargets = readdirSync(new URL(".", import.meta.url), { withFileTypes: true })
  .filter(
    (entry) => entry.isFile() && entry.name.startsWith("scroll") && entry.name.endsWith(".test.ts"),
  )
  .map((entry) => entry.name)
  .sort()
  .map((name) => new URL(`./${name}`, import.meta.url));

const targets = [new URL("../../src/danmu/scroll.ts", import.meta.url), ...testTargets];

it("keeps scroll source and tests valid UTF-8 without replacement or control characters", () => {
  for (const file of targets) {
    const bytes = readFileSync(file) as Uint8Array;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const controls = [...text].filter((char) => {
      const code = char.codePointAt(0)!;
      return code < 32 && code !== 9 && code !== 10 && code !== 13;
    });
    const source = ts.createSourceFile(
      file.href,
      text,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const diagnostics = (
      source as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }
    ).parseDiagnostics;

    const encoded = new TextEncoder().encode(text);
    expect(text.includes("\uFFFD"), file.href).toBe(false);
    expect(
      bytes.length === encoded.length && bytes.every((byte, index) => byte === encoded[index]),
      file.href,
    ).toBe(true);
    expect(controls, file.href).toEqual([]);
    expect(diagnostics, file.href).toEqual([]);
  }
});
