/**
 * Pure helpers for read_symbol: locate a declaration in LSP document symbols and slice its
 * exact source span (plus leading doc comments/attributes) out of the file text.
 */
import { symbolKindToString } from "./types";

export interface Position {
  line: number;      // 0-based
  character: number; // 0-based
}

export interface Range {
  start: Position;
  end: Position;
}

/** LSP DocumentSymbol (hierarchical). */
export interface DocSymbol {
  name: string;
  kind: number;
  detail?: string;
  range: Range;
  selectionRange: Range;
  children?: DocSymbol[];
}

export interface OutlineEntry {
  name: string;
  kind: string;
  startLine: number; // 1-based
  endLine: number;   // 1-based
}

export interface SymbolSource {
  startLine: number; // 1-based, includes leading doc comments/attributes
  endLine: number;   // 1-based, inclusive
  source: string;
  truncated: boolean;
  /** Child members with their line spans — present when the body was truncated. */
  outline?: OutlineEntry[];
}

function contains(range: Range, pos: Position): boolean {
  const afterStart = pos.line > range.start.line ||
    (pos.line === range.start.line && pos.character >= range.start.character);
  // Half-open: the end position is the first character after the declaration
  const beforeEnd = pos.line < range.end.line ||
    (pos.line === range.end.line && pos.character < range.end.character);
  return afterStart && beforeEnd;
}

/** Innermost symbol whose declaration range contains `pos`, with the names of its containers. */
export function findDeclaration(
  symbols: DocSymbol[],
  pos: Position,
  container: string[] = [],
): { symbol: DocSymbol; container: string[] } | undefined {
  for (const symbol of symbols) {
    if (!contains(symbol.range, pos)) continue;
    const inner = findDeclaration(symbol.children ?? [], pos, [...container, symbol.name]);
    return inner ?? { symbol, container };
  }
  return undefined;
}

// Doc comments (///, /** */, //!, //), C#/Rust attributes, TS decorators
const LEADING_LINE = /^\s*(\/\/|\/\*|\*|\[[A-Za-z]|#\[|#!\[|@[A-Za-z])/;

/** First line (0-based) of the comment/attribute block directly above `line`. Stops at blank lines. */
export function includeLeadingComments(lines: string[], line: number): number {
  let start = line;
  while (start > 0 && LEADING_LINE.test(lines[start - 1] ?? "")) start--;
  return start;
}

export function renderSymbolSource(text: string, symbol: DocSymbol, opts: { maxLines: number }): SymbolSource {
  const lines = text.split(/\r\n|\r|\n/);
  const { start, end } = symbol.range;
  const last = Math.min(end.line, lines.length - 1);
  // Whole lines (keeps indentation and doc comments) unless other code shares the first/last line
  const sharedStart = (lines[start.line] ?? "").slice(0, start.character).trim() !== "";
  const sharedEnd = end.line <= last && (lines[end.line] ?? "").slice(end.character).trim() !== "";
  const first = sharedStart ? start.line : includeLeadingComments(lines, start.line);
  const span = lines.slice(first, last + 1);
  if (sharedEnd) span[span.length - 1] = span[span.length - 1]!.slice(0, end.character);
  if (sharedStart) span[0] = span[0]!.slice(start.character);
  const truncated = span.length > opts.maxLines;

  return {
    startLine: first + 1,
    endLine: last + 1,
    source: (truncated ? span.slice(0, opts.maxLines) : span).join("\n"),
    truncated,
    ...(truncated
      ? {
          outline: (symbol.children ?? []).map((child) => ({
            name: child.name,
            kind: symbolKindToString(child.kind),
            startLine: child.range.start.line + 1,
            endLine: child.range.end.line + 1,
          })),
        }
      : {}),
  };
}

/** "Type.Member" / "a::B::c" → member name + container hint. Strips call parens and generics. */
export function splitQualifiedName(query: string): { name: string; container: string | undefined } {
  const cleaned = query.trim().replace(/\(.*\)$/, "").replace(/<[^<>]*>/g, "");
  const separator = cleaned.includes("::") ? "::" : ".";
  const idx = cleaned.lastIndexOf(separator);
  if (idx <= 0) return { name: cleaned, container: undefined };
  return { name: cleaned.slice(idx + separator.length), container: cleaned.slice(0, idx) };
}

/**
 * Order workspace-symbol hits: exact name, case-insensitive exact, prefix, then everything else
 * (servers like Roslyn match fuzzily). Stable within each tier. Optional container filter.
 */
export function rankSymbols<T extends { name: string; containerName?: string }>(
  symbols: T[],
  query: string,
  container?: string,
): T[] {
  const lower = query.toLowerCase();
  const tier = (s: T) =>
    s.name === query ? 0 :
    s.name.toLowerCase() === lower ? 1 :
    s.name.toLowerCase().startsWith(lower) ? 2 : 3;
  const lastSegment = container?.split(/::|\./).pop();
  const escaped = lastSegment?.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const wholeWord = escaped ? new RegExp(`(^|[^\\w])${escaped}($|[^\\w])`) : undefined;
  return symbols
    .filter((s) => !wholeWord || wholeWord.test(s.containerName ?? ""))
    .map((s, i) => ({ s, i, t: tier(s) }))
    .sort((a, b) => a.t - b.t || a.i - b.i)
    .map(({ s }) => s);
}
