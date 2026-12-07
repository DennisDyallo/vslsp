#!/usr/bin/env bun
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { readFileSync } from "fs";
import { DiagnosticsCollector } from "./src/diagnostics/collector";
import { query, status, notify, stop, findSymbol, findUsages, verifyRemote, readSymbolRemote } from "./src/diagnostics/client";
import { map } from "./src/code-mapping/mapper";
import { matchFilePath, calculateSummary } from "./src/core/types";
import { collectRustDiagnostics } from "./src/diagnostics/rust";
import { collectTsDiagnostics } from "./src/diagnostics/typescript";
import { DEFAULT_PORT, DEFAULT_TS_PORT, DEFAULT_RUST_PORT, DEFAULT_VSLSP } from "./src/core/defaults";
import { detectLanguage, getLanguageConfig, type DaemonLanguage } from "./src/core/language";
import { setLogLevel, getLogLevel, log } from "./src/core/logger";
import pkg from "./package.json";

// Parse --log-level flag
const logLevelArg = process.argv.indexOf("--log-level");
const VALID_LOG_LEVELS = ["error", "warn", "info", "debug"] as const;
if (logLevelArg !== -1 && process.argv[logLevelArg + 1]) {
  const lvl = process.argv[logLevelArg + 1];
  if (VALID_LOG_LEVELS.includes(lvl as any)) {
    setLogLevel(lvl as "error" | "warn" | "info" | "debug");
  }
}

function ok(data: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function err(message: string) {
  return { content: [{ type: "text" as const, text: JSON.stringify({ error: message }, null, 2) }], isError: true };
}

// ── Output filter helpers ──────────────────────────────────────────────────

/** Kinds that count as "types" in the summary (excludes containers like Namespace/Mod/Impl). */
const TYPE_MEMBER_KINDS = new Set([
  "Class", "Struct", "Interface", "Enum", "Record", "Trait", "Type",
]);
/** Kinds kept by depth: "types" — includes containers so their type children are preserved. */
const TYPE_DEPTH_KINDS = new Set([
  ...TYPE_MEMBER_KINDS, "Namespace", "Mod", "Impl",
]);
const METHOD_MEMBER_KINDS = new Set(["Method", "Constructor", "Fn"]);

/** Recursively count types and methods in a members array. */
function countMembers(members: any[]): { types: number; methods: number } {
  let types = 0, methods = 0;
  for (const m of members) {
    if (TYPE_MEMBER_KINDS.has(m.type)) types++;
    if (METHOD_MEMBER_KINDS.has(m.type)) methods++;
    if (m.children?.length) {
      const c = countMembers(m.children);
      types += c.types;
      methods += c.methods;
    }
  }
  return { types, methods };
}

/** Strip member children according to depth level. */
function applyDepth(members: any[], depth: string): any[] {
  if (depth === "full") return members;
  if (depth === "types") {
    // Type names only — no methods, no children
    return members
      .filter(m => TYPE_DEPTH_KINDS.has(m.type))
      .map(m => ({ ...m, children: applyDepth(m.children ?? [], "types") }));
  }
  // depth === "signatures": all members with signatures, but leaf children stripped.
  // Container types (Namespace, Class, etc.) recurse so nested types keep their methods.
  return members.map(m => ({
    ...m,
    children: TYPE_DEPTH_KINDS.has(m.type)
      ? applyDepth(m.children ?? [], depth)        // recurse into containers
      : (m.children ?? []).map((c: any) => ({ ...c, children: [] })),  // leaf: strip grandchildren
  }));
}

// Match a file path against a glob pattern.
// Direct match handles relative paths (e.g. pattern "src/[star][star]" vs "src/core/types.ts").
// Fallback with a **/ prefix is only applied for filename-only patterns (no "/" in pattern)
// so that "*.ts" matches absolute paths.  Path-prefixed patterns like "src/**" are NOT
// broadened -- otherwise they would incorrectly match "tests/fixtures/src/foo.ts".
function matchGlob(filePath: string, pattern: string): boolean {
  const g1 = new Bun.Glob(pattern);
  if (g1.match(filePath)) return true;
  // Only apply **/ fallback for filename-only patterns (no path separators)
  if (!pattern.includes("/")) {
    const g2 = new Bun.Glob("**/" + pattern);
    return g2.match(filePath);
  }
  return false;
}

/**
 * AX context window budget: maximum response size for get_code_structure.
 * Responses exceeding this are automatically truncated (files removed from end)
 * with a warning field explaining what happened and how to scope further.
 */
const AX_BUDGET_BYTES = 200_000;

/**
 * AX warning threshold for get_diagnostics: when an unfiltered response exceeds
 * this size, a warning field is added directing the agent to use severity/limit.
 * No truncation — semantics are preserved. Warning only.
 */
const AX_DIAG_WARN_BYTES = 50_000;

/** Apply post-processing filters to a get_code_structure JSON result. */
function filterCodeStructure(
  parsed: any,
  opts: { file_filter?: string; max_files?: number; depth?: string; autoDetected: boolean }
): any {
  let files: any[] = parsed.files ?? [];

  // Glob filter
  const preFilterCount = files.length;
  if (opts.file_filter) {
    files = files.filter(f => matchGlob(f.filePath ?? "", opts.file_filter!));
  }
  // Depth filter — also prune files with no remaining members (avoids wasting max_files slots)
  if (opts.depth && opts.depth !== "full") {
    files = files
      .map(f => ({ ...f, members: applyDepth(f.members ?? [], opts.depth!) }))
      .filter(f => f.members.length > 0);
  }
  // Max files cap (explicit)
  if (opts.max_files !== undefined) {
    files = files.slice(0, opts.max_files);
  }

  // AX byte-budget truncation: if no explicit max_files and response exceeds budget,
  // progressively remove files from the end until under budget.
  // Note: budget is probed in JSON — conservative for text/yaml (always safe, may over-truncate).
  let axTruncated = false;
  let preCapFileCount = files.length;
  if (opts.max_files === undefined) {
    const probe = buildResult(files, opts.autoDetected);
    const probeSize = JSON.stringify(probe, null, 2).length;
    if (probeSize > AX_BUDGET_BYTES && files.length > 1) {
      // Binary search for the largest file count that fits within the JSON budget.
      let lo = 1, hi = files.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        const candidate = buildResult(files.slice(0, mid), opts.autoDetected);
        if (JSON.stringify(candidate, null, 2).length <= AX_BUDGET_BYTES) {
          lo = mid;
        } else {
          hi = mid - 1;
        }
      }
      files = files.slice(0, lo);
      axTruncated = true;
    }
  }

  const result = buildResult(files, opts.autoDetected);

  // Warn when an explicit file_filter matched 0 files (distinct from auto-detect empty)
  if (opts.file_filter && files.length === 0 && preFilterCount > 0) {
    const msg =
      `file_filter "${opts.file_filter}" matched 0 of ${preFilterCount} files. ` +
      `Check the glob pattern — use 'src/**' for a subtree or '**/*.ts' for all TypeScript files.`;
    result.warning = result.warning ? result.warning + " " + msg : msg;
  }

  // Build AX truncation warning — merged with any existing warning
  if (axTruncated) {
    const axMsg =
      `Response truncated from ${preCapFileCount} to ${files.length} files to fit context window budget (${Math.round(AX_BUDGET_BYTES / 1000)}KB). ` +
      `Use file_filter (e.g. "src/**") or max_files to scope results.`;
    result.warning = result.warning ? result.warning + " " + axMsg : axMsg;
  }

  // Single-file oversized flag: set on result so the handler can warn using the actual
  // serialized size (JSON, text, or yaml) rather than always probing JSON.
  if (!axTruncated && opts.max_files === undefined && files.length === 1) {
    const jsonSize = JSON.stringify(result, null, 2).length;
    if (jsonSize > AX_BUDGET_BYTES) {
      (result as any).__singleFileOversize = true;
    }
  }

  return result;
}

/** Serialize filtered code structure JSON to text tree format. */
function toTextFormat(data: any): string {
  const s = data.summary ?? {};
  const lines: string[] = [
    `# Summary: ${s.files ?? 0} files, ${s.namespaces ?? 0} namespaces, ${s.types ?? 0} types, ${s.methods ?? 0} methods`,
  ];
  function walkText(members: any[], indent: string) {
    for (const m of members ?? []) {
      const doc = m.docString ? ` // ${m.docString}` : "";
      lines.push(`${indent}[${m.type}] ${m.signature} :${m.lineNumber}${doc}`);
      if (m.children?.length) walkText(m.children, indent + "  ");
    }
  }
  for (const file of data.files ?? []) {
    lines.push("");
    lines.push(`# ${file.filePath ?? file.path ?? ""}`);
    walkText(file.members ?? [], "  ");
  }
  if (data.warning) lines.push("", `# Warning: ${data.warning}`);
  return lines.join("\n");
}

/** Serialize filtered code structure JSON to YAML format. */
function toYamlFormat(data: any): string {
  // Always quote strings — matches mapper binary output which quotes every string field.
  function yamlStr(s: string): string {
    return `"${(s ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }
  function member(m: any, indent: string): string[] {
    const out: string[] = [
      `${indent}- type: ${m.type}`,
      `${indent}  signature: ${yamlStr(m.signature ?? "")}`,
      `${indent}  lineNumber: ${m.lineNumber ?? 0}`,
      `${indent}  isStatic: ${!!m.isStatic}`,
      `${indent}  visibility: ${m.visibility ?? "public"}`,
    ];
    if (m.docString) out.push(`${indent}  docString: ${yamlStr(m.docString)}`);
    if (m.baseTypes?.length) out.push(`${indent}  baseTypes: [${m.baseTypes.map(yamlStr).join(", ")}]`);
    if (m.attributes?.length) out.push(`${indent}  attributes: [${m.attributes.map(yamlStr).join(", ")}]`);
    if (m.children?.length) {
      out.push(`${indent}  children:`);
      for (const c of m.children) out.push(...member(c, indent + "    "));
    }
    return out;
  }
  const s = data.summary ?? {};
  const lines = [
    "summary:",
    `  files: ${s.files ?? 0}`,
    `  namespaces: ${s.namespaces ?? 0}`,
    `  types: ${s.types ?? 0}`,
    `  methods: ${s.methods ?? 0}`,
    "",
    "files:",
  ];
  for (const file of data.files ?? []) {
    lines.push(`  - path: ${yamlStr(file.filePath ?? file.path ?? "")}`);
    if (file.members?.length) {
      lines.push("    members:");
      for (const m of file.members) lines.push(...member(m, "      "));
    } else {
      lines.push("    members: []");
    }
  }
  if (data.warning) lines.push("", `warning: ${yamlStr(data.warning)}`);
  return lines.join("\n");
}

/** Count Namespace/Mod members recursively (Rust uses "Mod" for modules). */
function countNamespaces(members: any[]): number {
  let count = 0;
  for (const m of members) {
    if (m.type === "Namespace" || m.type === "Mod") count++;
    if (m.children?.length) count += countNamespaces(m.children);
  }
  return count;
}

/** Build the final result object with recomputed summary and optional warnings. */
function buildResult(
  files: any[],
  autoDetected: boolean,
): any {
  const totalMembers = files.flatMap((f: any) => f.members ?? []);
  const { types, methods } = countMembers(totalMembers);
  const namespaces = countNamespaces(totalMembers);
  const summary = { files: files.length, namespaces, types, methods };

  const result: any = { summary, files };

  // Auto-detection warning: no explicit language and zero files returned
  if (autoDetected && files.length === 0) {
    result.warning =
      "Language was auto-detected but 0 files were found. " +
      "If this is a TypeScript, Rust, or C# project, pass language: \"typescript\", \"rust\", or \"csharp\" explicitly.";
  }

  return result;
}

/** Severity ordering: lower = more severe. */
const SEVERITY_ORDER: Record<string, number> = { error: 0, warning: 1, info: 2, hint: 3 };

/**
 * AX warning for get_diagnostics: when called without severity/limit filters
 * and the response exceeds AX_DIAG_WARN_BYTES, attach a warning field directing
 * the agent to scope results. Semantics are preserved — no truncation.
 */
function withDiagnosticsAxWarning(result: any, severity?: string, limit?: number): any {
  if (severity !== undefined || limit !== undefined) return result; // already filtered
  const size = JSON.stringify(result, null, 2).length;
  if (size <= AX_DIAG_WARN_BYTES) return result;
  const totalDiags = (result.files ?? []).reduce((n: number, f: any) => n + (f.diagnostics?.length ?? 0), 0);
  const msg =
    `Unfiltered response (${Math.round(size / 1000)}KB, ${totalDiags} diagnostics) may consume your context window budget. ` +
    `Use severity:'error' and limit:20 for a focused response under 10KB. ` +
    `Example: get_diagnostics({ project: "...", severity: "error", limit: 20 })`;
  return { ...result, warning: msg };
}

/** Filter a DiagnosticsResult by severity/limit and attach AX warning if unfiltered response is large. */
function applyDiagnosticsFilters(result: any, severity?: string, limit?: number): any {
  const filtered = filterDiagnosticsImpl(result, severity, limit);
  return withDiagnosticsAxWarning(filtered, severity, limit);
}

function filterDiagnosticsImpl(result: any, minSeverity?: string, limit?: number): any {
  if (!minSeverity && limit === undefined) return result;

  const maxLevel = minSeverity !== undefined ? (SEVERITY_ORDER[minSeverity] ?? 3) : 3;
  let remaining = limit ?? Infinity;
  const filteredFiles = [];

  for (const file of result.files ?? []) {
    if (remaining <= 0) break;
    // Side-effectful filter: decrements remaining to enforce cross-file limit
    const diags = (file.diagnostics ?? []).filter((d: any) => {
      if (remaining <= 0) return false;
      if ((SEVERITY_ORDER[d.severity] ?? 3) > maxLevel) return false;
      remaining--;
      return true;
    });
    if (diags.length > 0) filteredFiles.push({ ...file, diagnostics: diags });
  }

  // Recompute summary
  const summary = { errors: 0, warnings: 0, info: 0, hints: 0 };
  for (const file of filteredFiles) {
    for (const d of file.diagnostics) {
      if (d.severity === "error") summary.errors++;
      else if (d.severity === "warning") summary.warnings++;
      else if (d.severity === "info") summary.info++;
      else if (d.severity === "hint") summary.hints++;
    }
  }

  return { ...result, summary, files: filteredFiles, clean: summary.errors === 0 };
}

// Concurrency guard for verify_changes — prevents parallel calls from corrupting daemon state
let verifyLockChain: Promise<void> = Promise.resolve();
function acquireVerifyLock(): Promise<() => void> {
  let release: () => void;
  const prev = verifyLockChain;
  verifyLockChain = new Promise((r) => { release = r; });
  return prev.then(() => release!);
}

/** Validate that exactly one manifest path (solution, manifest, or project) is provided. */
function resolveManifestPath(solution?: string, manifest?: string, project?: string): string {
  const paths = [solution, manifest, project].filter(Boolean) as string[];
  if (paths.length !== 1) {
    throw new Error("Provide exactly one of: solution (C#), manifest (Rust), or project (TypeScript).");
  }
  return paths[0]!;
}

/**
 * Wait for the daemon's diagnostics to settle after a change.
 * Polls updateCount via /status — once it increments and then stays stable
 * for settle_ms, returns. Used by get_diagnostics, get_diagnostics_summary,
 * notify_file_changed, and verify_changes.
 */
async function waitForSettle(port: number, settleMs: number, timeoutMs: number = 30000): Promise<void> {
  if (settleMs <= 0) return;
  const initial = await status(port);
  // Pull-mode daemons (C#) finish analysis before acknowledging a change — nothing to settle.
  if (initial.diagnosticsMode === "pull") return;
  const startCount = initial.updateCount;
  const deadline = Date.now() + timeoutMs;
  let lastCount = startCount;
  let lastChangeAt = Date.now();

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    const s = await status(port);
    if (s.updateCount !== lastCount) {
      lastCount = s.updateCount;
      lastChangeAt = Date.now();
    }
    // Settled: updateCount changed at least once and has been stable for settleMs
    if (lastCount > startCount && Date.now() - lastChangeAt >= settleMs) return;
  }
}

/**
 * Read daemon diagnostics. Pull-mode daemons (C#) wait server-side for in-flight analysis
 * (exact, cross-file); push-mode daemons (TS/Rust) use the settle_ms heuristic.
 */
async function readDaemonDiagnostics(port: number, opts: { file?: string; summary: boolean; settleMs: number }) {
  const current = await status(port);
  if (current.diagnosticsMode === "pull") {
    return query({ port, file: opts.file, summary: opts.summary, fresh: true, timeoutMs: 120000 });
  }
  await waitForSettle(port, opts.settleMs);
  return query({ port, file: opts.file, summary: opts.summary });
}

/** Enrich raw errors with agent-actionable guidance for common OS error patterns. */
function enrichError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (msg.includes("ENOENT") || (msg.toLowerCase().includes("not found") && !msg.includes("install-mapper"))) {
    return msg + " Check the path is correct and the file or directory exists.";
  }
  if (msg.includes("EACCES") || msg.includes("permission denied")) {
    return msg + " Check file permissions.";
  }
  return msg;
}

const server = new McpServer({
  name: "vslsp",
  version: pkg.version,
});

// --- Diagnostics Tools ---

server.registerTool(
  "get_diagnostics",
  {
    title: "Get Diagnostics",
    description:
      "Get compilation diagnostics for C#, Rust, or TypeScript — one tool, three overloads. " +
      "Provide exactly one of: solution (C#), manifest (Rust), or project (TypeScript). " +
      "Returns the same DiagnosticsResult schema for all languages: file paths, line numbers, error codes, severity. " +
      "C#: runs Microsoft's Roslyn language server against a .sln/.slnx file (full-solution compiler diagnostics). " +
      "Rust: runs cargo check against a Cargo.toml. " +
      "TypeScript: runs tsc --noEmit against a tsconfig.json. " +
      "Use severity and limit to scope results — unfiltered responses on large codebases can return " +
      "hundreds of diagnostics. Start with severity:'error', limit:20 for a focused first pass.",
    inputSchema: z.object({
      // === Provide exactly one (selects language): ===
      solution: z.string().optional().describe(
        "C#: absolute path to .sln or .slnx file. Provide this OR manifest OR project."
      ),
      manifest: z.string().optional().describe(
        "Rust: path to Cargo.toml or directory containing one. Provide this OR solution OR project."
      ),
      project: z.string().optional().describe(
        "TypeScript: path to tsconfig.json or directory containing one. Provide this OR solution OR manifest."
      ),
      // === Shared (all languages): ===
      file: z.string().optional().describe("Filter diagnostics to a single source file path."),
      severity: z.enum(["error", "warning", "info", "hint"]).optional().describe(
        "Minimum severity to include. 'error' = errors only; 'warning' = errors + warnings; etc. Default: all. " +
        "Without this, large codebases may return hundreds of diagnostics — responses over 50KB include an AX warning. " +
        "Use 'error' to stay within the context window budget."
      ),
      limit: z.number().optional().describe(
        "Maximum total diagnostics to return across all files. Use 20–50 for a quick overview. " +
        "Without both severity and limit, responses over 50KB include an AX warning directing you to filter. " +
        "Combine with severity:'error' for a focused response under 10KB."
      ),
      // === C#-only (ignored for Rust/TypeScript): ===
      timeout: z.number().optional().default(300000).describe("C# only. Max wait in ms for the solution to load and be analyzed (one-shot mode)."),
      use_daemon: z.boolean().optional().default(false).describe("C# only. Query running daemon instead of one-shot analysis."),
      port: z.number().optional().default(DEFAULT_PORT).describe("C# only. Daemon port (only used with use_daemon)."),
      settle_ms: z.number().optional().default(0).describe(
        "Daemon only. Wait for diagnostics to stabilize before reading results. " +
        "Set to 2000–3000 after writing files to avoid stale results. " +
        "0 (default) reads immediately — use when no recent changes were made."
      ),
      // === Rust-only (ignored for C#/TypeScript): ===
      package: z.string().optional().describe("Rust only. Specific package name in a workspace."),
      all_targets: z.boolean().optional().default(false).describe("Rust only. Include tests, examples, and benches."),
    }).refine(
      (args) => [args.solution, args.manifest, args.project].filter(Boolean).length === 1,
      { message: "Provide exactly one of: solution (C#), manifest (Rust), or project (TypeScript)." }
    ),
    annotations: {
      title: "Get Diagnostics",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async ({ solution, manifest, project, file, severity, limit, timeout, use_daemon, port, settle_ms, package: rustPackage, all_targets }) => {
    try {
      // --- Rust ---
      if (manifest) {
        const raw = await collectRustDiagnostics({ manifest, package: rustPackage, file, allTargets: all_targets });
        const result = applyDiagnosticsFilters(raw, severity, limit);
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
      }

      // --- TypeScript ---
      if (project) {
        const raw = await collectTsDiagnostics({ project, file });
        const result = applyDiagnosticsFilters(raw, severity, limit);
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
      }

      // --- C# ---
      log("info", "get_diagnostics", { solution, use_daemon, file });
      if (use_daemon) {
        const raw = await readDaemonDiagnostics(port, { file, summary: false, settleMs: settle_ms });
        const result = applyDiagnosticsFilters(raw.data, severity, limit);
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
      }

      const collector = new DiagnosticsCollector({ solutionPath: solution!, timeout });

      let result = await collector.collect();

      if (file) {
        result.files = result.files.filter((f) => matchFilePath(f.path, file));
        result.summary = calculateSummary(result.files);
        result.clean = result.summary.errors === 0;
      }

      const filtered = applyDiagnosticsFilters(result, severity, limit);
      return { content: [{ type: "text" as const, text: JSON.stringify(filtered, null, 2) }] };
    } catch (e) {
      log("error", "tool error", { tool: "get_diagnostics", message: e instanceof Error ? e.message : String(e) });
      return err(enrichError(e));
    }
  }
);

server.registerTool(
  "get_diagnostics_summary",
  {
    title: "Get Diagnostics Summary",
    description:
      "Get a quick count of compilation diagnostics (errors, warnings, info, hints) for C#, TypeScript, or Rust. " +
      "Call this first to check whether there are any errors before deciding to pull full detail with get_diagnostics. " +
      "If summary.errors === 0 you can skip get_diagnostics entirely. " +
      "When use_daemon is true (or a daemon port is provided), queries the running daemon's summary endpoint — works for all languages. " +
      "One-shot mode (no daemon) is C#-only.",
    inputSchema: {
      solution: z.string().optional().describe("C#: absolute path to .sln or .slnx file. Provide this OR manifest OR project."),
      manifest: z.string().optional().describe("Rust: path to Cargo.toml or directory containing one. Provide this OR solution OR project."),
      project: z.string().optional().describe("TypeScript: path to tsconfig.json or directory containing one. Provide this OR solution OR manifest."),
      use_daemon: z.boolean().optional().default(false).describe("Query running daemon instead of one-shot analysis. Required for TypeScript and Rust."),
      port: z.number().optional().describe("Daemon port. Defaults: C#=7850, TS=7851, Rust=7852. Only used with use_daemon."),
      settle_ms: z.number().optional().default(0).describe(
        "Daemon only. Wait for diagnostics to stabilize before reading. " +
        "Set to 2000–3000 after writing files to avoid stale results."
      ),
    },
    annotations: {
      title: "Get Diagnostics Summary",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async ({ solution, manifest, project, use_daemon, port, settle_ms }) => {
    try {
      const manifestPath = resolveManifestPath(solution, manifest, project);

      if (use_daemon) {
        const lang = detectLanguage(manifestPath);
        const resolvedPort = port ?? getLanguageConfig(lang).defaultPort;
        const result = await readDaemonDiagnostics(resolvedPort, { summary: true, settleMs: settle_ms });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result.data, null, 2) }],
        };
      }

      // One-shot mode: C#-only
      if (!solution) {
        return err("One-shot diagnostics summary (without daemon) is only supported for C#. Use use_daemon: true for TypeScript and Rust.");
      }

      const collector = new DiagnosticsCollector({ solutionPath: solution, timeout: 300000 });

      const result = await collector.collect();
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result.summary, null, 2) }],
      };
    } catch (e) {
      return err(enrichError(e));
    }
  }
);

// --- Code Structure Tools ---

server.registerTool(
  "get_code_structure",
  {
    title: "Get Code Structure",
    description:
      "Map code structure using AST analysis. Returns classes, interfaces, methods, " +
      "properties, records, enums with their signatures, line ranges (lineNumber..endLineNumber), base types, and doc comments. " +
      "Supports C# (via Roslyn), Rust (via syn), and TypeScript (via TS Compiler API). " +
      "Language is auto-detected from file extensions; override with the language param. " +
      "Use this to understand a codebase without reading every file. " +
      "Pair with verify_changes to validate proposed edits compile before writing to disk. " +
      "AX WARNING: calling on a directory without filters returns 3–5MB of JSON on real codebases, " +
      "consuming your entire context window. Always pass depth:'signatures' and scope with " +
      "file_filter or max_files. The 200KB context window budget is enforced automatically — " +
      "oversized responses are truncated with a warning field.",
    inputSchema: {
      path: z.string().describe("Absolute path to directory or file to analyze"),
      format: z.enum(["text", "json", "yaml"]).optional().default("json").describe("Output format. Always respected — depth, file_filter, and max_files apply to all formats."),
      language: z.enum(["csharp", "rust", "typescript"]).optional().describe(
        "Language to analyze. Auto-detected from file extensions if omitted. " +
        "Auto-detection may silently return 0 files — pass explicitly for reliable results."
      ),
      depth: z.enum(["types", "signatures", "full"]).optional().default("signatures").describe(
        "Output detail level. " +
        "'types': type names only, no methods — fits within 30KB AX budget. " +
        "'signatures': types + method signatures, no nested children — fits within 200KB context window budget (default). " +
        "'full': complete recursive output — opt-in; use only for single files, on directories may exceed 1MB. Even single files over 200KB exceed the context budget — prefer 'signatures' in that case."
      ),
      file_filter: z.string().optional().describe(
        "Glob pattern to filter files (e.g. 'src/Core/**', '**/*.service.ts'). Applied before depth and max_files. " +
        "Without this on large codebases, response may exceed the 200KB context window budget even with depth:'signatures'."
      ),
      max_files: z.number().optional().describe(
        "Maximum number of files to return. Applied after file_filter. Use 10–20 for a focused overview. " +
        "If omitted and response exceeds 200KB, files are auto-truncated with a warning field."
      ),
      visibility: z.enum(["all", "public"]).optional().default("public").describe(
        "Visibility filter (C# only). 'public' (default) shows only public/internal members. " +
        "'all' includes private/protected members — useful for debugging internal sealed classes."
      ),
    },
    annotations: {
      title: "Get Code Structure",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async ({ path, format, language, depth, file_filter, max_files, visibility }) => {
    try {
      // Always request JSON from mapper — filtering (depth/file_filter/max_files/AX budget)
      // requires parsed JSON. After filtering, we serialize to the requested format.
      const result = await map({ path, format: "json", language, visibility });

      let parsed: any;
      try {
        parsed = JSON.parse(result.output);
      } catch {
        const detail = result.stderr ? ` Mapper stderr: ${result.stderr}` : "";
        return err(`Failed to parse mapper JSON output.${detail}`);
      }

      const filtered = filterCodeStructure(parsed, {
        file_filter,
        max_files,
        depth: depth ?? "signatures",
        autoDetected: !language,
      });

      const fmt = format ?? "json";
      let output: string;
      if (fmt === "text") {
        output = toTextFormat(filtered);
      } else if (fmt === "yaml") {
        output = toYamlFormat(filtered);
      } else {
        output = JSON.stringify(filtered, null, 2);
      }

      // Single-file oversized check: warn using actual serialized size, not JSON proxy.
      // filterCodeStructure sets __singleFileOversize when JSON size > budget; here we
      // confirm against the real output and emit the warning only if it actually exceeds.
      if ((filtered as any).__singleFileOversize) {
        delete (filtered as any).__singleFileOversize;
        if (output.length > AX_BUDGET_BYTES) {
          const sizeKB = Math.round(output.length / 1000);
          const msg =
            `Response (${sizeKB}KB) exceeds context window budget (${Math.round(AX_BUDGET_BYTES / 1000)}KB). ` +
            `Try depth: "signatures" to stay within budget — it reduces output ~10x. ` +
            `If you need complete output, read the file directly instead of using get_code_structure.`;
          // Re-serialize with warning injected
          filtered.warning = filtered.warning ? filtered.warning + " " + msg : msg;
          output = fmt === "text" ? toTextFormat(filtered) : fmt === "yaml" ? toYamlFormat(filtered) : JSON.stringify(filtered, null, 2);
        }
      }

      return { content: [{ type: "text" as const, text: output }] };
    } catch (e) {
      return err(enrichError(e));
    }
  }
);

// --- Daemon Management Tools ---

server.registerTool(
  "start_daemon",
  {
    title: "Start Diagnostics Daemon",
    description:
      "Start a persistent diagnostics daemon for a C#, TypeScript, or Rust project. " +
      "Provide exactly one of: solution (C#), manifest (Rust), or project (TypeScript). " +
      "Required before calling verify_changes — the daemon enables dry-run compilation without writing to disk. " +
      "Also speeds up repeated get_diagnostics calls (use use_daemon=true). " +
      "After calling this, poll get_daemon_status until ready=true before using verify_changes. " +
      "First startup takes 10–90s depending on project size. Daemon persists across tool calls.",
    inputSchema: {
      solution: z.string().optional().describe("C#: absolute path to .sln or .slnx file"),
      manifest: z.string().optional().describe("Rust: path to Cargo.toml or directory containing one"),
      project: z.string().optional().describe("TypeScript: path to tsconfig.json or directory containing one"),
      port: z.number().optional().describe("HTTP port for daemon. Defaults: C#=7850, TS=7851, Rust=7852"),
    },
    annotations: {
      title: "Start Diagnostics Daemon",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async ({ solution, manifest, project, port }) => {
    try {
      const manifestPath = resolveManifestPath(solution, manifest, project);
      const lang = detectLanguage(manifestPath);
      const resolvedPort = port ?? getLanguageConfig(lang).defaultPort;

      log("info", "start_daemon", { manifestPath, lang, port: resolvedPort });
      // Check if daemon is already running
      try {
        const existing = await status(resolvedPort);
        return ok({ status: "already_running", port: resolvedPort, solution: existing.solution, ready: existing.ready });
      } catch {
        // Not running, proceed to start
      }

      // Spawn daemon as detached subprocess using absolute path (avoids PATH issues in MCP context)
      // Forward --log-level so the daemon writes structured logs at the same level as the MCP server
      const flag = lang === "csharp" ? "--solution" : lang === "rust" ? "--manifest" : "--project";
      const spawnArgs = [DEFAULT_VSLSP, "serve", flag, manifestPath, "--port", String(resolvedPort)];
      const lvl = getLogLevel();
      if (lvl !== "error") spawnArgs.push("--log-level", lvl);
      // Explicitly pass process.env — Bun compiled binaries do not always propagate
      // the full environment to grandchild processes (e.g. DOTNET_ROOT for the Roslyn language server).
      Bun.spawn(spawnArgs, {
        stdout: "ignore",
        stderr: "ignore",
        stdin: "ignore",
        env: process.env,
      });

      // Wait a moment for it to start, then check status
      await new Promise((resolve) => setTimeout(resolve, 2000));

      try {
        const result = await status(resolvedPort);
        if (result.phase === "failed") {
          return err(`Daemon failed to start: ${result.error}`);
        }
        return ok({ status: "started", port: resolvedPort, solution: result.solution, ready: result.ready });
      } catch {
        return ok({ status: "starting", port: resolvedPort, solution: manifestPath, ready: false, message: "Initial analysis in progress. Poll get_daemon_status until ready=true." });
      }
    } catch (e) {
      log("error", "tool error", { tool: "start_daemon", message: e instanceof Error ? e.message : String(e) });
      return err(enrichError(e));
    }
  }
);

server.registerTool(
  "get_daemon_status",
  {
    title: "Get Daemon Status",
    description:
      "Check daemon status. Poll this after start_daemon until ready=true before calling verify_changes. " +
      "ready=true means the language server has fully loaded the project and diagnostics are live. " +
      "status is 'loading' while the workspace loads and 'error' (with an error message) if startup failed — stop polling then. " +
      "updateCount increments each time the server processes a file change — use it to detect when analysis has settled. " +
      "Default port 7850 (C#) — use 7851 for TypeScript or 7852 for Rust.",
    inputSchema: {
      port: z.number().optional().default(DEFAULT_PORT).describe("Daemon port to check"),
    },
    annotations: {
      title: "Get Daemon Status",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async ({ port }) => {
    try {
      const result = await status(port);
      if (result.phase === "failed") {
        return ok({ ...result, status: "error", message: `Daemon failed to start: ${result.error}` });
      }
      return ok({ status: result.ready ? "running" : "loading", ...result });
    } catch (e) {
      if ((e as any).code === "DAEMON_NOT_RUNNING") {
        return ok({ status: "not_running", port });
      }
      return err(enrichError(e));
    }
  }
);

server.registerTool(
  "stop_daemon",
  {
    title: "Stop Diagnostics Daemon",
    description:
      "Stop the running vslsp diagnostics daemon. " +
      "Use when done with a session or to restart with a different project. " +
      "Default port 7850 (C#) — use 7851 for TypeScript or 7852 for Rust.",
    inputSchema: {
      port: z.number().optional().default(DEFAULT_PORT).describe("Daemon port"),
    },
    annotations: {
      title: "Stop Diagnostics Daemon",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async ({ port }) => {
    try {
      await stop(port);
      return ok({ status: "stopped", port });
    } catch (e) {
      return err(enrichError(e));
    }
  }
);

// --- File Change Notification ---

server.registerTool(
  "notify_file_changed",
  {
    title: "Notify File Changed",
    description:
      "Tell the running daemon a source file changed so it re-analyzes. " +
      "Works for C#, TypeScript, and Rust projects. " +
      "If content is provided, updates in-memory only (no disk read). " +
      "If omitted, daemon reads the file from disk. " +
      "Pass settle_ms (e.g. 3000) to wait for the LSP server to finish reanalyzing before returning — " +
      "without this, a subsequent get_diagnostics call may return stale results. " +
      "Default port 7850 (C#) — use 7851 for TypeScript or 7852 for Rust.",
    inputSchema: {
      file: z.string().describe("Absolute path to the changed source file"),
      content: z.string().optional().describe("New file content for in-memory update. Omit to read from disk."),
      settle_ms: z.number().optional().default(0).describe(
        "Wait for diagnostics to stabilize after notifying. " +
        "Set to 2000–3000 when you plan to query diagnostics immediately after. " +
        "0 (default) returns immediately — fast but subsequent diagnostics may be stale."
      ),
      port: z.number().optional().default(DEFAULT_PORT).describe("Daemon port"),
    },
    annotations: {
      title: "Notify File Changed",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async ({ file, content, settle_ms, port }) => {
    try {
      const result = await notify({ port, file, content });
      if (settle_ms > 0) {
        await waitForSettle(port, settle_ms);
      }
      return ok({ ...result });
    } catch (e) {
      return err(enrichError(e));
    }
  }
);

// --- Dry-Run Verification ---

server.registerTool(
  "verify_changes",
  {
    title: "Verify Changes (Dry Run)",
    description:
      "Dry-run: send proposed code to the daemon WITHOUT writing to disk. " +
      "Returns compilation diagnostics for the proposed state, then reverts. " +
      "Works for C#, TypeScript, and Rust projects. " +
      "Supports multiple files for cross-file refactorings. " +
      "REQUIRES a running daemon (call start_daemon first). " +
      "Default port 7850 (C#) — use 7851 for TypeScript or 7852 for Rust.",
    inputSchema: {
      changes: z.array(z.object({
        file: z.string().describe("Absolute path to source file"),
        content: z.string().describe("Proposed file content"),
      })).describe("Files to verify"),
      settle_ms: z.number().optional().default(2000).describe("Push-mode servers (TypeScript, Rust) only: wait after the last diagnostics update. C# results are exact and need no settling."),
      timeout_ms: z.number().optional().default(30000).describe("Max wait for analysis"),
      port: z.number().optional().default(DEFAULT_PORT).describe("Daemon port"),
    },
    annotations: {
      title: "Verify Changes",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async ({ changes, settle_ms, timeout_ms, port }) => {
    // Pull-mode daemons (C#) run the dry run as one daemon-side transaction:
    // apply all edits, analyze the complete snapshot, restore exact prior state.
    try {
      if ((await status(port)).diagnosticsMode === "pull") {
        log("info", "verify_changes", { files: changes.map(c => c.file).join(", "), mode: "pull" });
        return ok(await verifyRemote(port, changes));
      }
    } catch (e) {
      log("error", "tool error", { tool: "verify_changes", message: e instanceof Error ? e.message : String(e) });
      return err(enrichError(e));
    }

    const release = await acquireVerifyLock();
    const paths: string[] = [];
    try {
      log("info", "verify_changes", { files: changes.map(c => c.file).join(", ") });
      // 1. Apply each change via in-memory notify (didChange). Pull-mode daemons re-analyze the
      //    changed files before responding; no workspace pass since we only report these files.
      for (const c of changes) {
        await notify({ port, file: c.file, content: c.content, workspace: false });
        paths.push(c.file);
      }

      // 2. Push-mode servers publish asynchronously: wait for them to settle
      await waitForSettle(port, settle_ms, timeout_ms);

      // 3. Query diagnostics
      const result = await query({ port, summary: false });

      // 4. Revert: send disk content back via didChange
      for (const filePath of paths) {
        try {
          const diskContent = readFileSync(filePath, "utf-8");
          await notify({ port, file: filePath, content: diskContent, workspace: false });
        } catch {
          // File may not exist on disk (new file) — the server reconciles on next didSave
        }
      }

      // 5. Filter result to only changed files
      const data = result.data;
      if (data.files) {
        data.files = data.files.filter((f: any) =>
          paths.some((p) => matchFilePath(f.path, p))
        );
        data.summary = calculateSummary(data.files);
        data.clean = data.summary.errors === 0;
      }

      return ok({ ...data, verified_files: paths, reverted: true });
    } catch (e) {
      // Best-effort revert: restore disk content for any files applied before the failure
      for (const filePath of paths) {
        try {
          const diskContent = readFileSync(filePath, "utf-8");
          await notify({ port, file: filePath, content: diskContent, workspace: false });
        } catch {
          // Ignore — daemon may not be running; the server reconciles on next didSave
        }
      }
      log("error", "tool error", { tool: "verify_changes", message: e instanceof Error ? e.message : String(e) });
      return err(e instanceof Error ? e.message : String(e));
    } finally {
      release();
    }
  }
);


// ── find_symbol ──────────────────────────────────────────────────────────

server.registerTool(
  "find_symbol",
  {
    title: "Find Symbol",
    description:
      "Search for symbols by name in a C#, TypeScript, or Rust project using the running daemon. " +
      "Returns matching classes, methods, interfaces, fields, and properties with their " +
      "file locations and line numbers. REQUIRES a running daemon (call start_daemon first). " +
      "Use this instead of grep to find type definitions and method declarations. " +
      "Exact name matches are listed first; 'Type.Member' narrows by container. Follow up with read_symbol to read one. " +
      "Default port 7850 (C#) — use 7851 for TypeScript or 7852 for Rust.",
    inputSchema: {
      query: z.string().describe("Symbol name or partial name to search for"),
      kind: z.enum(["class", "method", "interface", "field", "property", "enum", "struct", "constructor", "namespace", "all"])
        .optional().default("all")
        .describe("Filter results by symbol kind. Default: all."),
      limit: z.number().optional().default(50)
        .describe("Maximum number of results to return. Default: 50."),
      port: z.number().optional().default(DEFAULT_PORT).describe("Daemon port"),
    },
    annotations: {
      title: "Find Symbol",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async ({ query: symbolQuery, kind, limit, port }) => {
    try {
      const result = await findSymbol(port, symbolQuery, kind === "all" ? undefined : kind, limit);
      return ok({ ...result });
    } catch (e) {
      return err(enrichError(e));
    }
  }
);

// ── find_usages ──────────────────────────────────────────────────────────

server.registerTool(
  "find_usages",
  {
    title: "Find Usages",
    description:
      "Find all references/usages of a symbol in a C#, TypeScript, or Rust project. " +
      "Provide either file+line+column for a precise lookup, or symbol name for a convenience lookup " +
      "(chains through workspace/symbol to resolve the location first). " +
      "Returns the definition location and all usage locations. " +
      "REQUIRES a running daemon (call start_daemon first). " +
      "Default port 7850 (C#) — use 7851 for TypeScript or 7852 for Rust.",
    inputSchema: {
      file: z.string().optional().describe("Absolute path to the file containing the symbol"),
      line: z.number().optional().describe("1-indexed line number of the symbol"),
      column: z.number().optional().describe("1-indexed column number of the symbol"),
      symbol: z.string().optional().describe(
        "Symbol name to search for (convenience). If provided without file+line+column, " +
        "resolves location via find_symbol first. If ambiguous, uses the first match."
      ),
      port: z.number().optional().default(DEFAULT_PORT).describe("Daemon port"),
    },
    annotations: {
      title: "Find Usages",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async ({ file, line, column, symbol, port }) => {
    try {
      let resolvedFile = file;
      let resolvedLine = line;
      let resolvedColumn = column;

      // Symbol-name convenience: resolve via find_symbol
      let resolvedSymbol: { name: string; kind: string; file: string; line: number; column: number } | undefined;
      if (!resolvedFile && symbol) {
        const symbolResult = await findSymbol(port, symbol);
        if (symbolResult.count === 0) {
          return err(`No symbol found matching "${symbol}". Try a different name or use file+line+column.`);
        }
        resolvedSymbol = symbolResult.symbols[0]!;
        resolvedFile = resolvedSymbol.file;
        resolvedLine = resolvedSymbol.line;
        resolvedColumn = resolvedSymbol.column;

        if (symbolResult.count > 1) {
          // Warn about ambiguity so agent can use file+line+column for precision
          resolvedSymbol = { ...resolvedSymbol, ...{ ambiguous: true, totalMatches: symbolResult.count } } as any;
        }
      }

      if (!resolvedFile || !resolvedLine || !resolvedColumn) {
        return err("Provide either file+line+column or symbol name.");
      }

      const result = await findUsages(port, resolvedFile, resolvedLine, resolvedColumn);
      return ok({
        ...result,
        ...(resolvedSymbol ? { resolvedFrom: resolvedSymbol } : {}),
      });
    } catch (e) {
      return err(enrichError(e));
    }
  }
);


// ── read_symbol ──────────────────────────────────────────────────────────

server.registerTool(
  "read_symbol",
  {
    title: "Read Symbol Source",
    description:
      "Read the exact source of ONE declaration (method, property, class, function…) instead of a whole file. " +
      "Give a name — 'Greet', 'Greeter.Greet', 'module::Type::method' — or file + line (e.g. from find_symbol, " +
      "find_usages, get_code_structure or a diagnostic). Returns the declaration with its doc comment/attributes, " +
      "file and 1-based startLine/endLine. Ambiguous names return candidates (found:false, ambiguous:true) — " +
      "retry with file+line or a qualified name. Declarations longer than max_lines are truncated and include an " +
      "outline of their members with line ranges, so you can read just the member you need. " +
      "Reflects unsaved in-memory edits the daemon knows about. REQUIRES a running daemon. " +
      "Default port 7850 (C#) — use 7851 for TypeScript or 7852 for Rust.",
    inputSchema: {
      symbol: z.string().optional().describe("Symbol name, optionally qualified: 'Type.Member' or 'a::B::c'"),
      file: z.string().optional().describe("Absolute file path (use with line)"),
      line: z.number().optional().describe("1-indexed line inside or on the declaration"),
      column: z.number().optional().describe("1-indexed column (optional; defaults to first non-space character)"),
      max_lines: z.number().optional().default(200).describe("Truncate longer declarations and return a member outline. Default 200."),
      port: z.number().optional().default(DEFAULT_PORT).describe("Daemon port"),
    },
    annotations: {
      title: "Read Symbol Source",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async ({ symbol, file, line, column, max_lines, port }) => {
    try {
      if (!symbol && !(file && line)) return err("Provide symbol, or file + line.");
      const result = await readSymbolRemote(port, { query: symbol, file, line, column, maxLines: max_lines });
      return ok(result);
    } catch (e) {
      return err(enrichError(e));
    }
  }
);

// --- Start server ---

const transport = new StdioServerTransport();
await server.connect(transport);
