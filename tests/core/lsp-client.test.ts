import { describe, test, expect } from "bun:test";
import { fullDocumentRange } from "../../src/core/lsp-client";

describe("fullDocumentRange", () => {
  const end = (text: string) => fullDocumentRange(text).end;

  test("empty text", () => {
    expect(end("")).toEqual({ line: 0, character: 0 });
  });

  test("trailing newline ends at column 0 of the next line", () => {
    expect(end("a\n")).toEqual({ line: 1, character: 0 });
  });

  test("CRLF counts as one line break", () => {
    expect(end("ab\r\ncd")).toEqual({ line: 1, character: 2 });
    expect(end("ab\r\n")).toEqual({ line: 1, character: 0 });
  });

  test("lone CR is a line break", () => {
    expect(end("ab\rcd\r")).toEqual({ line: 2, character: 0 });
  });

  test("characters are UTF-16 code units (non-BMP counts as 2)", () => {
    expect(end("x😀")).toEqual({ line: 0, character: 3 });
  });
});
