import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import {
  findDeclaration,
  rankSymbols,
  renderSymbolSource,
  splitQualifiedName,
  type DocSymbol,
  type OutlineEntry,
} from "../core/symbol-source";
import { symbolKindToString } from "../core/types";

/** The slice of LSPClient read_symbol needs. */
export interface SymbolClient {
  workspaceSymbol(query: string): Promise<any[]>;
  documentSymbols(uri: string): Promise<any[]>;
  getOpenText(uri: string): string | undefined;
}

export interface SymbolCandidate {
  name: string;
  kind: string;
  file: string;
  line: number;
  column: number;
  containerName?: string;
}

export type ReadSymbolResult =
  | {
      found: true;
      name: string;
      kind: string;
      container: string;
      file: string;
      startLine: number;
      endLine: number;
      truncated: boolean;
      outline?: OutlineEntry[];
      source: string;
    }
  | { found: false; ambiguous: boolean; message: string; candidates: SymbolCandidate[] };

const toPath = (uri: string) => (uri.startsWith("file://") ? fileURLToPath(uri) : uri);

export function toCandidate(s: any): SymbolCandidate {
  return {
    name: s.name,
    kind: symbolKindToString(s.kind),
    file: s.location?.uri ? toPath(s.location.uri) : "",
    line: (s.location?.range?.start?.line ?? 0) + 1,
    column: (s.location?.range?.start?.character ?? 0) + 1,
    containerName: s.containerName || undefined,
  };
}

/** Workspace symbol search with exact-first ranking and "Type.Member" support. */
export async function searchSymbols(client: SymbolClient, query: string): Promise<SymbolCandidate[]> {
  const { name, container } = splitQualifiedName(query);
  const raw = await client.workspaceSymbol(name);
  return rankSymbols(raw.map(toCandidate), name, container);
}

/**
 * Resolve a symbol (by name, "Type.Member", or file+line) to the exact source of its declaration.
 * Name lookups that match several declarations return the candidates instead of guessing.
 */
export async function readSymbol(
  client: SymbolClient,
  params: { query?: string; file?: string; line?: number; column?: number; maxLines: number },
): Promise<ReadSymbolResult> {
  let file = params.file;
  let line = params.line;
  let column = params.column;

  if (!file && params.query) {
    const { name } = splitQualifiedName(params.query);
    const ranked = await searchSymbols(client, params.query);
    const exact = ranked.filter((s) => s.name === name);
    const matches = exact.length > 0 ? exact : ranked.filter((s) => s.name.toLowerCase() === name.toLowerCase());
    if (matches.length === 0) {
      return {
        found: false,
        ambiguous: false,
        message: `No declaration named "${params.query}". Closest matches listed.`,
        candidates: ranked.slice(0, 10),
      };
    }
    if (matches.length > 1) {
      return {
        found: false,
        ambiguous: true,
        message: `${matches.length} declarations match "${params.query}". Call again with file + line, or qualify it as Type.Member.`,
        candidates: matches.slice(0, 20),
      };
    }
    ({ file, line, column } = matches[0]!);
  }

  if (!file || !line) {
    throw new Error("Provide a symbol name, or file + line.");
  }

  const path = toPath(file);
  const text = client.getOpenText(path) ?? readFileSync(path, "utf-8");
  const lines = text.split(/\r\n|\r|\n/);
  const lineText = lines[line - 1] ?? "";
  const character = column ? column - 1 : Math.max(0, lineText.search(/\S/));

  const symbols = (await client.documentSymbols(path)) as DocSymbol[];
  if (symbols.length > 0 && !("range" in symbols[0]!)) {
    throw new Error("Language server returned flat symbols; hierarchical document symbols are required.");
  }
  const hit = findDeclaration(symbols, { line: line - 1, character });
  if (!hit) {
    throw new Error(`No declaration found at ${path}:${line}.`);
  }

  const rendered = renderSymbolSource(text, hit.symbol, { maxLines: params.maxLines });
  return {
    found: true,
    name: hit.symbol.name,
    kind: symbolKindToString(hit.symbol.kind),
    container: hit.container.join("."),
    file: path,
    ...rendered,
  };
}
