import { describe, test, expect } from "bun:test";
import {
  findDeclaration,
  includeLeadingComments,
  rankSymbols,
  renderSymbolSource,
  splitQualifiedName,
  type DocSymbol,
} from "../../src/core/symbol-source";

const range = (sl: number, sc: number, el: number, ec: number) => ({
  start: { line: sl, character: sc },
  end: { line: el, character: ec },
});

// 0-based lines, mirroring a C# file:
//  0 namespace Demo;
//  1
//  2 /// <summary>Greets.</summary>
//  3 public class Greeter
//  4 {
//  5     /// <summary>Say hi.</summary>
//  6     [Obsolete]
//  7     public string Greet(string name)
//  8     {
//  9         return name;
// 10     }
// 11
// 12     public int Count { get; }
// 13 }
const SOURCE = [
  "namespace Demo;",
  "",
  "/// <summary>Greets.</summary>",
  "public class Greeter",
  "{",
  "    /// <summary>Say hi.</summary>",
  "    [Obsolete]",
  "    public string Greet(string name)",
  "    {",
  "        return name;",
  "    }",
  "",
  "    public int Count { get; }",
  "}",
].join("\n");

const SYMBOLS: DocSymbol[] = [
  {
    name: "Greeter",
    kind: 5,
    range: range(3, 0, 13, 1),
    selectionRange: range(3, 13, 3, 20),
    children: [
      { name: "Greet", kind: 6, range: range(6, 4, 10, 5), selectionRange: range(7, 18, 7, 23), children: [] },
      { name: "Count", kind: 7, range: range(12, 4, 12, 29), selectionRange: range(12, 15, 12, 20), children: [] },
    ],
  },
];

describe("findDeclaration", () => {
  test("position on a member name resolves to that member, with its container path", () => {
    const hit = findDeclaration(SYMBOLS, { line: 7, character: 20 });
    expect(hit?.symbol.name).toBe("Greet");
    expect(hit?.container).toEqual(["Greeter"]);
  });

  test("position inside a body resolves to the innermost enclosing declaration", () => {
    expect(findDeclaration(SYMBOLS, { line: 9, character: 10 })?.symbol.name).toBe("Greet");
  });

  test("position on the class line resolves to the class", () => {
    expect(findDeclaration(SYMBOLS, { line: 3, character: 14 })?.symbol.name).toBe("Greeter");
  });

  test("ranges are half-open: the end position belongs to what follows", () => {
    const sameLine: DocSymbol[] = [
      { name: "A", kind: 6, range: range(0, 0, 0, 10), selectionRange: range(0, 5, 0, 6) },
      { name: "B", kind: 6, range: range(0, 10, 0, 20), selectionRange: range(0, 15, 0, 16) },
    ];
    expect(findDeclaration(sameLine, { line: 0, character: 10 })?.symbol.name).toBe("B");
  });

  test("position outside every symbol returns undefined", () => {
    expect(findDeclaration(SYMBOLS, { line: 0, character: 0 })).toBeUndefined();
  });
});

describe("includeLeadingComments", () => {
  test("extends upward over doc comments and attributes", () => {
    const lines = SOURCE.split("\n");
    expect(includeLeadingComments(lines, 6)).toBe(5);
    expect(includeLeadingComments(lines, 3)).toBe(2);
  });

  test("stops at blank lines and code", () => {
    const lines = SOURCE.split("\n");
    expect(includeLeadingComments(lines, 12)).toBe(12);
  });

  test("handles JSDoc blocks and Rust attributes", () => {
    const lines = ["code();", "/**", " * Adds.", " */", "#[inline]", "fn add() {}"];
    expect(includeLeadingComments(lines, 5)).toBe(1);
  });
});

describe("renderSymbolSource", () => {
  test("returns the full declaration including doc comment, 1-based line numbers", () => {
    const out = renderSymbolSource(SOURCE, SYMBOLS[0]!.children![0]!, { maxLines: 100 });
    expect(out.startLine).toBe(6);
    expect(out.endLine).toBe(11);
    expect(out.truncated).toBe(false);
    expect(out.source.split("\n")[0]).toContain("/// <summary>Say hi.");
    expect(out.source).toContain("return name;");
    expect(out.source.trimEnd().endsWith("}")).toBe(true);
  });

  test("two declarations on one line: only the requested one is returned", () => {
    const text = "    int A() => 1; int B() => 2;";
    const b: DocSymbol = { name: "B", kind: 6, range: range(0, 18, 0, 31), selectionRange: range(0, 22, 0, 23) };
    expect(renderSymbolSource(text, b, { maxLines: 10 }).source).toBe("int B() => 2;");
    const a: DocSymbol = { name: "A", kind: 6, range: range(0, 4, 0, 17), selectionRange: range(0, 8, 0, 9) };
    expect(renderSymbolSource(text, a, { maxLines: 10 }).source).toBe("    int A() => 1;");
    const middle = "x(); int M() => 3; y();";
    const m: DocSymbol = { name: "M", kind: 6, range: range(0, 5, 0, 18), selectionRange: range(0, 9, 0, 10) };
    expect(renderSymbolSource(middle, m, { maxLines: 10 }).source).toBe("int M() => 3;");
  });

  test("oversized symbols are truncated and list their members as an outline", () => {
    const out = renderSymbolSource(SOURCE, SYMBOLS[0]!, { maxLines: 4 });
    expect(out.truncated).toBe(true);
    expect(out.source.split("\n").length).toBe(4);
    expect(out.outline).toEqual([
      { name: "Greet", kind: "Method", startLine: 7, endLine: 11 },
      { name: "Count", kind: "Property", startLine: 13, endLine: 13 },
    ]);
  });
});

describe("splitQualifiedName", () => {
  test("Type.Member splits into member and container", () => {
    expect(splitQualifiedName("Greeter.Greet")).toEqual({ name: "Greet", container: "Greeter" });
  });

  test("plain names have no container; generic arity and call parens are ignored", () => {
    expect(splitQualifiedName("Greet")).toEqual({ name: "Greet", container: undefined });
    expect(splitQualifiedName("Greeter.Greet()")).toEqual({ name: "Greet", container: "Greeter" });
  });

  test("Rust paths use ::", () => {
    expect(splitQualifiedName("parser::Parser::parse")).toEqual({ name: "parse", container: "parser::Parser" });
  });
});

describe("rankSymbols", () => {
  const syms = [
    { name: "Configure_UsesCommandChaining", containerName: "in PcscProtocolTests" },
    { name: "ApduCommandFactory", containerName: "project Core" },
    { name: "ApduCommand", containerName: "in ApduCommand (project Core)" },
    { name: "apducommand", containerName: "x" },
    { name: "ApduCommand", containerName: "project Core" },
  ];

  test("exact matches first, then case-insensitive exact, then prefix, then the rest", () => {
    expect(rankSymbols(syms, "ApduCommand").map((s) => s.name)).toEqual([
      "ApduCommand", "ApduCommand", "apducommand", "ApduCommandFactory", "Configure_UsesCommandChaining",
    ]);
  });

  test("container filter matches whole names, not substrings", () => {
    const widgets = [
      { name: "Run", containerName: "in OtherWidget (project X)" },
      { name: "Run", containerName: "in Widget (project X)" },
    ];
    expect(rankSymbols(widgets, "Run", "A.Widget").map((s) => s.containerName)).toEqual(["in Widget (project X)"]);
  });

  test("container filter keeps only symbols whose container mentions it", () => {
    expect(rankSymbols(syms, "ApduCommand", "PcscProtocolTests").map((s) => s.name)).toEqual(["Configure_UsesCommandChaining"]);
    expect(rankSymbols(syms, "ApduCommand", "Core").length).toBe(3);
  });
});
