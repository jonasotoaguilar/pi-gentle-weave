import { describe, expect, it } from "vitest";
import { scanSymbols } from "../../../lib/content-quality/extract/symbols.ts";

function byName(file: string, text: string, name: string) {
  return scanSymbols(file, text).symbols.find((s) => s.name === name);
}

describe("scanSymbols — TypeScript", () => {
  const ts = [
    "/** Adds one to the value. */",
    "export function alpha(a: number): number {",
    "  // alpha body note",
    "  return a + 1;",
    "}",
    "",
    "export const beta = (x: number): number => {",
    "  /* beta block",
    "     spans lines */",
    "  return x;",
    "};",
    "",
    "export class Widget {",
    "  /** Greets by name. */",
    "  greet(name: string): string {",
    "    return name;",
    "  }",
    "}",
    "",
  ].join("\n");

  it("finds functions, arrow functions, classes and bare class methods", () => {
    const names = scanSymbols("a.ts", ts).symbols.map((s) => s.name);
    expect(names).toContain("alpha");
    expect(names).toContain("beta");
    expect(names).toContain("Widget");
    expect(names).toContain("greet");
  });

  it("attaches a leading doc block to the following declaration", () => {
    const alpha = byName("a.ts", ts, "alpha");
    expect(alpha?.attachedComments.map((c) => c.text)).toContain("Adds one to the value.");
    const greet = byName("a.ts", ts, "greet");
    expect(greet?.attachedComments.map((c) => c.text)).toContain("Greets by name.");
  });

  it("owns comments inside a body, with multi-line block comments owned whole", () => {
    const alpha = byName("a.ts", ts, "alpha");
    expect(alpha?.bodyComments.map((c) => c.text)).toContain("alpha body note");
    const beta = byName("a.ts", ts, "beta");
    const block = beta?.bodyComments.find((c) => c.text.includes("beta block"));
    expect(block).toBeDefined();
    expect(block?.endLine).toBe((block?.startLine ?? 0) + 1);
  });

  it("ends a brace symbol at its matching closing brace", () => {
    const alpha = byName("a.ts", ts, "alpha");
    expect(alpha?.endLine).toBe(5);
    const widget = byName("a.ts", ts, "Widget");
    expect(widget?.endLine).toBe(18);
  });

  it("does not attach a comment before if/return to any symbol", () => {
    const source = [
      "export function check(x: number): number {",
      "  /** Guard reason for the branch below. */",
      "  if (x > 0) {",
      "    return x;",
      "  }",
      "  return 0;",
      "}",
      "",
      "export function later(): number {",
      "  return 1;",
      "}",
      "",
    ].join("\n");
    const scan = scanSymbols("a.ts", source);
    const check = scan.symbols.find((s) => s.name === "check");
    expect(check?.attachedComments.map((c) => c.text)).not.toContain(
      "Guard reason for the branch below.",
    );
    expect(check?.bodyComments.map((c) => c.text)).toContain("Guard reason for the branch below.");
  });
});

describe("scanSymbols — file-level comments", () => {
  it("treats a header comment before imports as file-level", () => {
    const source = [
      "/* Module license header text. */",
      'import { readFile } from "node:fs";',
      "",
      "export function loadIt(): string {",
      '  return readFile("x", "utf8");',
      "}",
      "",
    ].join("\n");
    const scan = scanSymbols("mod.ts", source);
    expect(scan.fileComments.map((c) => c.text)).toContain("Module license header text.");
    const loadIt = scan.symbols.find((s) => s.name === "loadIt");
    expect(loadIt?.attachedComments).toEqual([]);
  });

  it("treats a standalone comment between top-level symbols as file-level", () => {
    const source = [
      "export function first(): number {",
      "  return 1;",
      "}",
      "",
      "// Standalone note between symbols.",
      "",
      "export function second(): number {",
      "  return 2;",
      "}",
      "",
    ].join("\n");
    const scan = scanSymbols("mod.ts", source);
    expect(scan.fileComments.map((c) => c.text)).toContain("Standalone note between symbols.");
  });

  it("treats Rust inner doc comments as file-level", () => {
    const source = ["//! Crate level documentation here.", "", "pub fn run() {}", ""].join("\n");
    const scan = scanSymbols("lib.rs", source);
    expect(scan.fileComments.map((c) => c.text)).toContain("Crate level documentation here.");
  });
});

describe("scanSymbols — Python indent ends", () => {
  const py = [
    "def alpha():",
    "    # alpha step explanation",
    "    return 1",
    "",
    "",
    "def beta():",
    "    # beta step explanation",
    "    return 2",
    "",
  ].join("\n");

  it("ends a Python def at the next line with indent <= declaration indent", () => {
    const scan = scanSymbols("app.py", py);
    const alpha = scan.symbols.find((s) => s.name === "alpha");
    const beta = scan.symbols.find((s) => s.name === "beta");
    expect(alpha?.declStartLine).toBe(1);
    expect(alpha?.endLine).toBe(3);
    expect(beta?.declStartLine).toBe(6);
    expect(beta?.endLine).toBe(8);
  });

  it("owns Python comments inside the indented body", () => {
    const scan = scanSymbols("app.py", py);
    const alpha = scan.symbols.find((s) => s.name === "alpha");
    const beta = scan.symbols.find((s) => s.name === "beta");
    expect(alpha?.bodyComments.map((c) => c.text)).toContain("alpha step explanation");
    expect(beta?.bodyComments.map((c) => c.text)).toContain("beta step explanation");
  });
});

describe("scanSymbols — Go, Rust impl, Java", () => {
  it("matches braces for Go functions", () => {
    const go = [
      "package demo",
      "",
      "// Alpha explanation text.",
      "func Alpha() int {",
      "  // alpha body note",
      "  return 1",
      "}",
      "",
      "func Beta() int {",
      "  return 2",
      "}",
      "",
    ].join("\n");
    const scan = scanSymbols("main.go", go);
    const alpha = scan.symbols.find((s) => s.name === "Alpha");
    const beta = scan.symbols.find((s) => s.name === "Beta");
    expect(alpha?.endLine).toBe(7);
    expect(beta?.declStartLine).toBe(9);
    expect(alpha?.bodyComments.map((c) => c.text)).toContain("alpha body note");
  });

  it("finds methods inside a Rust impl block", () => {
    const rs = [
      "pub struct Widget;",
      "",
      "impl Widget {",
      "    /// Returns the greeting length.",
      "    fn greet(&self) -> usize {",
      "        // greet body note",
      "        3",
      "    }",
      "}",
      "",
    ].join("\n");
    const scan = scanSymbols("lib.rs", rs);
    const greet = scan.symbols.find((s) => s.name === "greet");
    expect(greet).toBeDefined();
    expect(greet?.attachedComments.map((c) => c.text)).toContain("Returns the greeting length.");
    expect(greet?.bodyComments.map((c) => c.text)).toContain("greet body note");
  });

  it("finds a Java class and its methods with Javadoc attachment", () => {
    const java = [
      "public class Calc {",
      "  /** Adds two values together. */",
      "  public int add(int a, int b) {",
      "    // add body note",
      "    return a + b;",
      "  }",
      "}",
      "",
    ].join("\n");
    const scan = scanSymbols("Calc.java", java);
    const calc = scan.symbols.find((s) => s.name === "Calc");
    const add = scan.symbols.find((s) => s.name === "add");
    expect(calc?.kind).toBe("class");
    expect(calc?.endLine).toBe(7);
    expect(add?.attachedComments.map((c) => c.text)).toContain("Adds two values together.");
    expect(add?.bodyComments.map((c) => c.text)).toContain("add body note");
  });
});
