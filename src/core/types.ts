import type { Diagnostic, DiagnosticSeverity } from "vscode-languageserver-protocol";

export interface DiagnosticEntry {
  severity: "error" | "warning" | "info" | "hint";
  line: number;
  column: number;
  endLine?: number;
  endColumn?: number;
  message: string;
  code?: string | number;
  source?: string;
}

export interface FileDiagnostics {
  uri: string;
  path: string;
  diagnostics: DiagnosticEntry[];
}

export interface DiagnosticSummary {
  errors: number;
  warnings: number;
  info: number;
  hints: number;
}

export interface DiagnosticsResult {
  solution: string;
  timestamp: string;
  summary: DiagnosticSummary;
  clean: boolean;
  files: FileDiagnostics[];
}

export interface LSPClientOptions {
  manifestPath: string;      // .sln/.slnx, Cargo.toml, or tsconfig.json
  serverBinary: string;      // absolute path to LSP server binary
  serverArgs: string[];      // arguments to pass to the LSP server
  languageId: "csharp" | "typescript" | "rust";  // daemon language — maps to LSP languageId via resolveLanguageId()
  rootUri: string;           // pre-computed file:// URI for workspace root
  timeout: number;
  quietPeriod: number;       // ms to wait after last diagnostic before considering scan complete
  initializationOptions?: object; // LSP initializationOptions (e.g. tsserver config)
  diagnosticsMode?: "push" | "pull"; // pull = LSP 3.17 textDocument/diagnostic (Roslyn); default push
  configuration?: (section: string) => unknown; // answers workspace/configuration requests
  serverEnv?: Record<string, string | undefined>; // environment for the server process (default: process.env)
}

export function severityToString(severity: DiagnosticSeverity | undefined): DiagnosticEntry["severity"] {
  switch (severity) {
    case 1: return "error";
    case 2: return "warning";
    case 3: return "info";
    case 4: return "hint";
    default: return "info";
  }
}

/** Match a file path by exact match or path-separated suffix. */
export function matchFilePath(filePath: string, filter: string): boolean {
  const fp = filePath.replace(/\\/g, "/");
  const norm = filter.replace(/\\/g, "/");
  return fp === norm || fp.endsWith("/" + norm);
}

/** Calculate summary counts from a list of file diagnostics. */
export function calculateSummary(files: FileDiagnostics[]): DiagnosticSummary {
  const summary: DiagnosticSummary = { errors: 0, warnings: 0, info: 0, hints: 0 };
  for (const file of files) {
    for (const diag of file.diagnostics) {
      switch (diag.severity) {
        case "error": summary.errors++; break;
        case "warning": summary.warnings++; break;
        case "hint": summary.hints++; break;
        default: summary.info++; break;
      }
    }
  }
  return summary;
}

// ── Symbol / reference types (find_symbol, find_usages) ──────────────────

export interface SymbolResult {
  name: string;
  kind: string;
  file: string;
  line: number;
  column: number;
  containerName?: string;
}

export interface UsageLocation {
  file: string;
  line: number;
  column: number;
  endLine?: number;
  endColumn?: number;
}

const SYMBOL_KIND_MAP: Record<number, string> = {
  1: "File", 2: "Module", 3: "Namespace", 4: "Package",
  5: "Class", 6: "Method", 7: "Property", 8: "Field",
  9: "Constructor", 10: "Enum", 11: "Interface", 12: "Function",
  13: "Variable", 14: "Constant", 15: "String", 16: "Number",
  17: "Boolean", 18: "Array", 19: "Object", 20: "Key",
  21: "Null", 22: "EnumMember", 23: "Struct", 24: "Event",
  25: "Operator", 26: "TypeParameter",
};

export function symbolKindToString(kind: number): string {
  return SYMBOL_KIND_MAP[kind] ?? "Unknown";
}

export function diagnosticToEntry(diag: Diagnostic): DiagnosticEntry {
  let code: string | number | undefined;
  if (diag.code !== undefined) {
    if (typeof diag.code === "object" && diag.code !== null && "value" in diag.code) {
      code = (diag.code as { value: string | number }).value;
    } else if (typeof diag.code === "string" || typeof diag.code === "number") {
      code = diag.code;
    }
  }
  const message = diag.message;
  return {
    severity: severityToString(diag.severity),
    line: diag.range.start.line + 1,
    column: diag.range.start.character + 1,
    endLine: diag.range.end.line + 1,
    endColumn: diag.range.end.character + 1,
    message: typeof message === "string" ? message : (message?.value ?? ""),
    code,
    source: diag.source,
  };
}
