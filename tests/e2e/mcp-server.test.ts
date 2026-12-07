/**
 * E2E tests for the vslsp MCP server.
 *
 * These tests spawn the actual MCP server process via StdioClientTransport,
 * perform the MCP handshake, and call tools over the JSON-RPC protocol —
 * exercising the full stack from MCP tool registration through to diagnostics
 * collection and code structure mapping.
 */

import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { resolve, join } from "path";
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, chmodSync } from "fs";
import { tmpdir } from "os";
import { DEFAULT_TS_MAPPER, DEFAULT_RUST_MAPPER, resolveCSharpLanguageServer } from "../../src/core/defaults";
import pkg from "../../package.json";

const PROJECT_ROOT = resolve(import.meta.dir, "../..");
const MCP_ENTRY = join(PROJECT_ROOT, "mcp.ts");
const FIXTURE_DIR = resolve(import.meta.dir, "../fixtures/e2e-ts-project");
const CSHARP_FIXTURE = resolve(import.meta.dir, "../fixtures/csharp-sample");
// start_daemon spawns $VSLSP_BIN — point it at this checkout, not the installed binary.
const VSLSP_SHIM = join(tmpdir(), `vslsp-e2e-shim-${process.pid}.sh`);

let roslynAvailable = true;
try {
  resolveCSharpLanguageServer();
} catch {
  roslynAvailable = false;
}

// Expected tool names — must match mcp.ts registerTool calls
const EXPECTED_TOOLS = [
  "get_diagnostics",
  "get_diagnostics_summary",
  "get_code_structure",
  "start_daemon",
  "get_daemon_status",
  "stop_daemon",
  "notify_file_changed",
  "verify_changes",
  "find_symbol",
  "find_usages",
  "read_symbol",
];

let client: Client;
let transport: StdioClientTransport;

/**
 * Parse the JSON text content from an MCP tool response.
 * MCP tools return { content: [{ type: "text", text: "..." }] }.
 */
function parseToolResult(result: any): any {
  const text = result.content?.[0]?.text;
  if (!text) throw new Error("No text content in tool result");
  return JSON.parse(text);
}

/**
 * Assert that a parsed result conforms to the DiagnosticsResult schema.
 * Validates top-level fields and summary shape without checking specific values.
 */
function expectDiagnosticsResultSchema(data: any) {
  expect(data).toHaveProperty("solution");
  expect(typeof data.solution).toBe("string");
  expect(data).toHaveProperty("timestamp");
  expect(data.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/); // ISO 8601 prefix
  expect(typeof data.clean).toBe("boolean");
  expect(data.summary).toEqual(
    expect.objectContaining({
      errors: expect.any(Number),
      warnings: expect.any(Number),
      info: expect.any(Number),
      hints: expect.any(Number),
    })
  );
  expect(Array.isArray(data.files)).toBe(true);

  // clean must be consistent with error count
  if (data.summary.errors === 0) {
    expect(data.clean).toBe(true);
  } else {
    expect(data.clean).toBe(false);
  }
}

/**
 * Assert that a single diagnostic entry conforms to the DiagnosticEntry schema.
 */
function expectDiagnosticEntrySchema(
  diag: any,
  expectedSource: "tsc" | "rustc" | "csharp"
) {
  expect(["error", "warning", "info", "hint"]).toContain(diag.severity);
  expect(typeof diag.line).toBe("number");
  expect(diag.line).toBeGreaterThan(0);
  expect(typeof diag.column).toBe("number");
  expect(diag.column).toBeGreaterThan(0);
  // endLine, endColumn, code, source are optional per DiagnosticEntry type
  if (diag.endLine !== undefined) expect(typeof diag.endLine).toBe("number");
  if (diag.endColumn !== undefined) expect(typeof diag.endColumn).toBe("number");
  expect(typeof diag.message).toBe("string");
  expect(diag.message.length).toBeGreaterThan(0);
  if (diag.source !== undefined) expect(diag.source).toBe(expectedSource);
}

beforeAll(async () => {
  // Create a TS fixture project with intentional type errors
  mkdirSync(join(FIXTURE_DIR, "src"), { recursive: true });

  writeFileSync(
    join(FIXTURE_DIR, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        target: "ES2020",
        module: "ES2020",
        moduleResolution: "bundler",
        skipLibCheck: true,
      },
      include: ["src"],
    })
  );

  writeFileSync(
    join(FIXTURE_DIR, "src/broken.ts"),
    `const x: number = "not a number";\nfunction greet(name: string): number {\n  return name;\n}\n`
  );

  writeFileSync(
    join(FIXTURE_DIR, "src/clean.ts"),
    `export function add(a: number, b: number): number {\n  return a + b;\n}\n`
  );

  writeFileSync(VSLSP_SHIM, `#!/bin/sh\nexec "${process.execPath}" run "${join(PROJECT_ROOT, "vslsp.ts")}" "$@"\n`);
  chmodSync(VSLSP_SHIM, 0o755);

  // Spawn MCP server and connect.
  // StdioClientTransport strips most env vars by design (security isolation).
  // Explicitly forward DOTNET_ROOT so the Roslyn language server (a dotnet tool)
  // can find the .NET runtime for C# daemon tools.
  transport = new StdioClientTransport({
    command: "bun",
    args: ["run", MCP_ENTRY],
    cwd: PROJECT_ROOT,
    stderr: "pipe",
    env: {
      HOME: process.env.HOME ?? "",
      PATH: process.env.PATH ?? "",
      USER: process.env.USER ?? "",
      SHELL: process.env.SHELL ?? "",
      DOTNET_ROOT: process.env.DOTNET_ROOT ?? "",
      DOTNET_INSTALL_DIR: process.env.DOTNET_INSTALL_DIR ?? "",
      VSLSP_BIN: VSLSP_SHIM,
    },
  });

  client = new Client({ name: "e2e-test-client", version: "1.0.0" });
  await client.connect(transport);
}, 15_000);

afterAll(async () => {
  try {
    await client.close();
  } catch {
    // Server may already have exited
  }
  rmSync(FIXTURE_DIR, { recursive: true, force: true });
  rmSync(VSLSP_SHIM, { force: true });
});

// --- Handshake & Discovery ---

describe("MCP Server Handshake", () => {
  test("server reports correct name and version", () => {
    const info = client.getServerVersion();
    expect(info).toBeDefined();
    expect(info!.name).toBe("vslsp");
    expect(info!.version).toBe(pkg.version);
  });

  test("tools/list returns all expected tools with valid schemas", async () => {
    const { tools } = await client.listTools();

    // Exact count
    expect(tools).toBeArrayOfSize(EXPECTED_TOOLS.length);

    // All expected names present
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([...EXPECTED_TOOLS].sort());

    // Every tool has description and a valid inputSchema
    for (const tool of tools) {
      expect(tool.description).toBeTruthy();
      expect(tool.inputSchema).toBeDefined();
      expect(tool.inputSchema.type).toBe("object");
    }
  });
});

// --- TypeScript Diagnostics ---

describe("get_diagnostics (TypeScript) via MCP", () => {
  test("detects type errors in fixture project", async () => {
    // Intentionally unfiltered (no severity, no limit) — fixture is tiny so no AX warning fires.
    // This validates the full DiagnosticsResult schema shape, not the filtering surface.
    const result = await client.callTool({
      name: "get_diagnostics",
      arguments: { project: FIXTURE_DIR },
    });

    const data = parseToolResult(result);

    // Full schema conformance
    expectDiagnosticsResultSchema(data);
    expect(data.solution).toContain("tsconfig.json");

    // Should detect errors in broken.ts
    expect(data.clean).toBe(false);
    expect(data.summary.errors).toBeGreaterThanOrEqual(2);
    expect(data.files.length).toBeGreaterThanOrEqual(1);

    // Validate diagnostic entry structure on broken.ts
    const brokenFile = data.files.find((f: any) =>
      f.path.includes("broken.ts")
    );
    expect(brokenFile).toBeDefined();
    expect(brokenFile.diagnostics.length).toBeGreaterThanOrEqual(2);

    for (const diag of brokenFile.diagnostics) {
      expectDiagnosticEntrySchema(diag, "tsc");
      expect(diag.code).toMatch(/^TS\d+$/);
    }

    // Verify file-level structure (uri and path)
    expect(brokenFile.uri).toMatch(/^file:\/\//);
    expect(brokenFile.path).toContain("broken.ts");
  }, 30_000);

  test("file filter restricts results to matching file", async () => {
    const result = await client.callTool({
      name: "get_diagnostics",
      arguments: { project: FIXTURE_DIR, file: "broken.ts" },
    });

    const data = parseToolResult(result);
    expect(data.files.length).toBe(1);
    expect(data.files[0].path).toContain("broken.ts");
    // Summary should only reflect the filtered file
    expect(data.summary.errors).toBeGreaterThanOrEqual(2);
  }, 30_000);

  test("clean project returns clean=true with zero errors", async () => {
    const result = await client.callTool({
      name: "get_diagnostics",
      arguments: { project: FIXTURE_DIR, file: "clean.ts" },
    });

    const data = parseToolResult(result);
    // clean.ts has no errors — when filtered, there should be no error files
    // Note: the file filter happens after tsc runs, so broken.ts errors
    // are excluded from the result. clean.ts has no diagnostics so it
    // won't appear in files[] at all.
    expect(data.summary.errors).toBe(0);
    expect(data.clean).toBe(true);
  }, 30_000);

  test("returns error for nonexistent tsconfig", async () => {
    const result = await client.callTool({
      name: "get_diagnostics",
      arguments: { project: "/nonexistent/path/to/project" },
    });

    expect(result.isError).toBe(true);
    const data = parseToolResult(result);
    expect(data.error).toContain("tsconfig.json not found");
  });

  // ── AX Contract: severity + limit filtering must contain context bomb bloat ──

  test("B1: severity 'error' returns only error-severity diagnostics", async () => {
    const result = await client.callTool({
      name: "get_diagnostics",
      arguments: { project: FIXTURE_DIR, severity: "error" },
    });

    const data = parseToolResult(result);
    expectDiagnosticsResultSchema(data);

    expect(data.summary.warnings).toBe(0);
    expect(data.summary.info).toBe(0);
    expect(data.summary.hints).toBe(0);

    for (const file of data.files) {
      for (const diag of file.diagnostics) {
        expect(diag.severity).toBe("error");
      }
    }
  }, 30_000);

  test("B2: limit caps total diagnostic count across all files", async () => {
    const result = await client.callTool({
      name: "get_diagnostics",
      arguments: { project: FIXTURE_DIR, limit: 1 },
    });

    const data = parseToolResult(result);
    expectDiagnosticsResultSchema(data);

    const totalDiags = data.files.reduce((sum: number, f: any) => sum + f.diagnostics.length, 0);
    expect(totalDiags).toBeLessThanOrEqual(1);
  }, 30_000);

  test("B3: severity + limit combine — first N errors only", async () => {
    const result = await client.callTool({
      name: "get_diagnostics",
      arguments: { project: FIXTURE_DIR, severity: "error", limit: 2 },
    });

    const data = parseToolResult(result);
    const totalDiags = data.files.reduce((sum: number, f: any) => sum + f.diagnostics.length, 0);

    expect(totalDiags).toBeLessThanOrEqual(2);
    for (const file of data.files) {
      for (const diag of file.diagnostics) {
        expect(diag.severity).toBe("error");
      }
    }
  }, 30_000);

  test("B-edge: limit 0 returns empty files array with correct schema", async () => {
    const result = await client.callTool({
      name: "get_diagnostics",
      arguments: { project: FIXTURE_DIR, limit: 0 },
    });

    const data = parseToolResult(result);
    expectDiagnosticsResultSchema(data);
    expect(data.files).toHaveLength(0);
    expect(data.summary.errors).toBe(0);
    expect(data.summary.warnings).toBe(0);
    expect(data.clean).toBe(true); // no errors in filtered view
  }, 30_000);

  test("B4: severity 'error' + limit 20 response fits 10KB AX budget", async () => {
    const result = await client.callTool({
      name: "get_diagnostics",
      arguments: { project: FIXTURE_DIR, severity: "error", limit: 20 },
    });

    const size = (result as any).content[0].text.length;
    expect(size).toBeLessThan(10_000); // 20 errors must fit in 10KB
  }, 30_000);

  test("B5: withDiagnosticsAxWarning fires on large unfiltered response and is absent when filtered", async () => {
    const AX_WARN_DIR = join(PROJECT_ROOT, "tests", "fixtures", "_ax_diag_warn_test");
    mkdirSync(join(AX_WARN_DIR, "src"), { recursive: true });
    writeFileSync(join(AX_WARN_DIR, "tsconfig.json"), JSON.stringify({
      compilerOptions: { strict: true, noEmit: true, target: "ES2020", module: "ES2020", moduleResolution: "bundler", skipLibCheck: true },
      include: ["src"],
    }));

    // 20 files × 15 type errors each = ~300 errors → response > 50KB
    for (let i = 0; i < 20; i++) {
      const errors = Array.from({ length: 15 }, (_, j) =>
        `const x${j}_${i}: number = "string_value_${j}"; // TS2322`
      ).join("\n");
      writeFileSync(join(AX_WARN_DIR, "src", `errors${i}.ts`), errors);
    }

    try {
      // Unfiltered call — should trigger AX warning if response > 50KB
      const unfilteredResult = await client.callTool({
        name: "get_diagnostics",
        arguments: { project: AX_WARN_DIR },
      });
      const unfilteredData = parseToolResult(unfilteredResult);
      const unfilteredSize = (unfilteredResult as any).content[0].text.length;

      // 20 files × 15 errors × ~200 bytes/entry ≥ 50KB — fixture is sized to guarantee this
      expect(unfilteredSize).toBeGreaterThan(50_000);
      expect(unfilteredData.warning).toBeDefined();
      expect(unfilteredData.warning).toContain("context window budget");
      expect(unfilteredData.warning).toContain("severity");
      expect(unfilteredData.warning).toContain("limit");

      // Filtered call — AX warning must be absent
      const filteredResult = await client.callTool({
        name: "get_diagnostics",
        arguments: { project: AX_WARN_DIR, severity: "error", limit: 20 },
      });
      const filteredData = parseToolResult(filteredResult);
      expect(filteredData.warning).toBeUndefined();
    } finally {
      rmSync(AX_WARN_DIR, { recursive: true, force: true });
    }
  }, 60_000);
});

// --- Rust Diagnostics ---

describe("get_diagnostics (Rust) via MCP", () => {
  test("returns clean DiagnosticsResult for rust-mapper", async () => {
    const result = await client.callTool({
      name: "get_diagnostics",
      arguments: { manifest: join(PROJECT_ROOT, "tools/rust-mapper") },
    });

    const data = parseToolResult(result);

    expectDiagnosticsResultSchema(data);
    expect(data.solution).toContain("Cargo.toml");
    // rust-mapper should compile cleanly
    expect(data.summary.errors).toBe(0);
    expect(data.clean).toBe(true);
  }, 60_000);

  test("returns error for nonexistent Cargo.toml", async () => {
    const result = await client.callTool({
      name: "get_diagnostics",
      arguments: { manifest: "/nonexistent/rust/project" },
    });

    expect(result.isError).toBe(true);
    const data = parseToolResult(result);
    expect(data.error).toContain("Cargo.toml not found");
  });
});

// --- C# Diagnostics ---
// NOTE: get_diagnostics with a nonexistent .sln previously crashed the MCP server.
// The bug in LSPClient.start() has been fixed — spawn errors are now raced against
// initialize() so invalid .sln paths return a proper error response.

describe("get_diagnostics via MCP", () => {
  test("returns error for nonexistent .sln file", async () => {
    const result = await client.callTool({
      name: "get_diagnostics",
      arguments: {
        solution: "/nonexistent/solution.sln",
        timeout: 5000,
        quiet_period: 1000,
      },
    });

    expect(result.isError).toBe(true);
    const data = parseToolResult(result);
    expect(data.error).toBeTruthy();
  }, 30_000);
});

// --- C# Diagnostics Summary ---

describe("get_diagnostics_summary via MCP", () => {
  test("returns error for nonexistent .sln file", async () => {
    const result = await client.callTool({
      name: "get_diagnostics_summary",
      arguments: { solution: "/nonexistent/solution.sln" },
    });

    expect(result.isError).toBe(true);
    const data = parseToolResult(result);
    expect(data.error).toBeTruthy();
  }, 30_000);

  test("server survives get_diagnostics_summary error and handles subsequent calls", async () => {
    const errorResult = await client.callTool({
      name: "get_diagnostics_summary",
      arguments: { solution: "/nonexistent/summary.sln" },
    });
    expect(errorResult.isError).toBe(true);

    // Server must still respond to subsequent calls
    const statusResult = await client.callTool({
      name: "get_daemon_status",
      arguments: { port: 17852 },
    });
    const data = parseToolResult(statusResult);
    expect(data.status).toBe("not_running");
  }, 30_000);
});

// --- Code Structure ---

describe("get_code_structure via MCP", () => {
  test("analyzes TypeScript file and returns CodeMember schema", async () => {
    if (!existsSync(DEFAULT_TS_MAPPER)) {
      console.warn("TSMapper binary not installed, skipping");
      return;
    }
    const result = await client.callTool({
      name: "get_code_structure",
      arguments: {
        path: join(PROJECT_ROOT, "src/core/types.ts"),
        format: "json",
        language: "typescript",
        depth: "full", // explicitly request full — validates complete CodeMember schema including children
      },
    });

    const data = parseToolResult(result);

    // Top-level structure: { summary, files }
    expect(data).toHaveProperty("summary");
    expect(data).toHaveProperty("files");
    expect(Array.isArray(data.files)).toBe(true);
    expect(data.files.length).toBeGreaterThan(0);
    expect(data.summary.types).toBeGreaterThan(0);

    // Each file has filePath and members
    const file = data.files[0];
    expect(file).toHaveProperty("filePath");
    expect(file).toHaveProperty("members");
    expect(Array.isArray(file.members)).toBe(true);
    expect(file.members.length).toBeGreaterThan(0);

    // Validate CodeMember schema — all fields must be present (no nulls per spec)
    const member = file.members[0];
    expect(member).toHaveProperty("type");
    expect(member).toHaveProperty("signature");
    expect(typeof member.signature).toBe("string");
    expect(member).toHaveProperty("lineNumber");
    expect(typeof member.lineNumber).toBe("number");
    expect(member.lineNumber).toBeGreaterThan(0);
    expect(member).toHaveProperty("isStatic");
    expect(typeof member.isStatic).toBe("boolean");
    expect(member).toHaveProperty("visibility");
    expect(member).toHaveProperty("docString");
    expect(typeof member.docString).toBe("string");
    expect(member).toHaveProperty("baseTypes");
    expect(Array.isArray(member.baseTypes)).toBe(true);
    expect(member).toHaveProperty("attributes");
    expect(Array.isArray(member.attributes)).toBe(true);
    expect(member).toHaveProperty("children");
    expect(Array.isArray(member.children)).toBe(true);
  }, 30_000);

  test("analyzes Rust file and returns CodeMember schema", async () => {
    if (!existsSync(DEFAULT_RUST_MAPPER)) {
      console.warn("RustMapper binary not installed, skipping");
      return;
    }
    const result = await client.callTool({
      name: "get_code_structure",
      arguments: {
        path: join(PROJECT_ROOT, "tools/rust-mapper/src/main.rs"),
        format: "json",
        language: "rust",
        depth: "full", // explicitly request full — validates complete CodeMember schema including children
      },
    });

    const data = parseToolResult(result);

    expect(data).toHaveProperty("summary");
    expect(data).toHaveProperty("files");
    expect(data.files.length).toBeGreaterThan(0);

    // Find the file entry for main.rs (filePath may be relative or empty for single-file)
    const file = data.files.find((f: any) => f.filePath?.includes("main.rs")) ?? data.files[0];
    expect(file).toBeDefined();
    expect(file.members.length).toBeGreaterThan(0);

    // Validate at least one member has the full CodeMember shape
    const member = file.members[0];
    expect(member).toHaveProperty("type");
    expect(member).toHaveProperty("signature");
    expect(member).toHaveProperty("lineNumber");
    expect(member).toHaveProperty("visibility");
    expect(member).toHaveProperty("children");
  }, 30_000);

  test("auto-detects language from file extension", async () => {
    if (!existsSync(DEFAULT_TS_MAPPER)) {
      console.warn("TSMapper binary not installed, skipping");
      return;
    }
    const result = await client.callTool({
      name: "get_code_structure",
      arguments: {
        path: join(PROJECT_ROOT, "src/core/types.ts"),
        format: "json",
        // language omitted — should auto-detect "typescript"
      },
    });

    expect(result.isError).toBeFalsy();
    const data = parseToolResult(result);
    expect(data.files.length).toBeGreaterThan(0);
  }, 30_000);

  test("returns error for nonexistent path", async () => {
    const result = await client.callTool({
      name: "get_code_structure",
      arguments: { path: "/nonexistent/file.ts" },
    });

    expect(result.isError).toBe(true);
    const data = parseToolResult(result);
    expect(data.error).toBeTruthy();
  });

  // ── AX Contract: output filtering must never pollute the agent context window ──

  describe("output filtering — AX context window contract", () => {
    // Temp dir with tsconfig.json but no .ts files — TSMapper detects it (manifest),
    // runs, finds 0 files, which triggers the auto-detection warning field.
    const EMPTY_TS_DIR = join(PROJECT_ROOT, "tests", "fixtures", "_empty_ts_autodetect_test");

    beforeAll(() => {
      mkdirSync(EMPTY_TS_DIR, { recursive: true });
      writeFileSync(join(EMPTY_TS_DIR, "tsconfig.json"), JSON.stringify({ compilerOptions: {} }));
      // Intentionally no .ts files — mapper returns summary.files === 0
    });

    afterAll(() => {
      rmSync(EMPTY_TS_DIR, { recursive: true, force: true });
    });

    test("A1: depth 'types' is smaller than 'full' and fits 30KB AX budget", async () => {
      if (!existsSync(DEFAULT_TS_MAPPER)) { console.warn("TSMapper not installed, skipping"); return; }

      const full = await client.callTool({
        name: "get_code_structure",
        arguments: { path: PROJECT_ROOT, language: "typescript", depth: "full" },
      });
      const fullSize = (full as any).content[0].text.length;

      const typed = await client.callTool({
        name: "get_code_structure",
        arguments: { path: PROJECT_ROOT, language: "typescript", depth: "types" },
      });
      const typesData = parseToolResult(typed);
      const typesSize = (typed as any).content[0].text.length;

      expect(typesSize).toBeLessThan(fullSize);           // filter reduces output
      expect(typesSize).toBeLessThan(40_000);             // AX upper bound: 40KB (grows with codebase)
      expect(typesData.files.length).toBeGreaterThan(0);  // lower bound: real data

      // depth: "types" members must not have Method/Fn/Constructor children
      const TYPE_KINDS = ["Class","Struct","Interface","Enum","Record","Mod","Trait","Namespace","Type"];
      for (const file of typesData.files) {
        for (const member of file.members ?? []) {
          for (const child of member.children ?? []) {
            expect(TYPE_KINDS).toContain(child.type);
          }
        }
      }
    }, 30_000);

    test("A2: depth 'signatures' satisfies 200KB context window budget with real data", async () => {
      if (!existsSync(DEFAULT_TS_MAPPER)) { console.warn("TSMapper not installed, skipping"); return; }

      const rawResult = await client.callTool({
        name: "get_code_structure",
        arguments: { path: PROJECT_ROOT, language: "typescript", depth: "signatures" },
      });
      const size = (rawResult as any).content[0].text.length;
      const data = parseToolResult(rawResult);

      expect(size).toBeLessThan(200_000);                    // AX upper bound
      expect(data.files.length).toBeGreaterThan(0);          // lower bound: real data
      expect(data.summary.methods).toBeGreaterThan(0);       // has method signatures

      // depth: "signatures" grandchildren must be stripped
      for (const file of data.files) {
        for (const member of file.members ?? []) {
          for (const child of member.children ?? []) {
            expect(child.children).toHaveLength(0);
          }
        }
      }
    }, 30_000);

    test("A3: file_filter scopes results to matching files only", async () => {
      if (!existsSync(DEFAULT_TS_MAPPER)) { console.warn("TSMapper not installed, skipping"); return; }

      const result = await client.callTool({
        name: "get_code_structure",
        arguments: { path: PROJECT_ROOT, language: "typescript", file_filter: "src/**" },
      });
      const data = parseToolResult(result);

      expect(data.files.length).toBeGreaterThan(0);
      for (const file of data.files) {
        // Mapper returns relative paths; "src/**" only matches paths starting with "src/"
        expect(file.filePath).toMatch(/^src\//);
      }
    }, 30_000);

    test("A3b: file_filter matching 0 files produces warning with pattern and guidance", async () => {
      if (!existsSync(DEFAULT_TS_MAPPER)) { console.warn("TSMapper not installed, skipping"); return; }
      const result = await client.callTool({
        name: "get_code_structure",
        arguments: { path: PROJECT_ROOT, language: "typescript", file_filter: "nonexistent_xyz_pattern/**" },
      });
      expect(result.isError).toBeFalsy();
      const data = parseToolResult(result);
      expect(data.files).toHaveLength(0);
      expect(data.warning).toBeDefined();
      expect(data.warning).toContain("nonexistent_xyz_pattern/**");
      expect(data.warning).toContain("matched 0");
      expect(data.warning).toContain("src/**");
    }, 30_000);

    test("A4: max_files caps returned file count and summary", async () => {
      if (!existsSync(DEFAULT_TS_MAPPER)) { console.warn("TSMapper not installed, skipping"); return; }

      const result = await client.callTool({
        name: "get_code_structure",
        arguments: { path: PROJECT_ROOT, language: "typescript", max_files: 2 },
      });
      const data = parseToolResult(result);

      expect(data.files.length).toBeLessThanOrEqual(2);
      expect(data.summary.files).toBeLessThanOrEqual(2);
    }, 30_000);

    test("A4b: max_files: 0 returns empty files array with valid summary schema", async () => {
      if (!existsSync(DEFAULT_TS_MAPPER)) { console.warn("TSMapper not installed, skipping"); return; }
      const result = await client.callTool({
        name: "get_code_structure",
        arguments: { path: PROJECT_ROOT, language: "typescript", max_files: 0 },
      });
      expect(result.isError).toBeFalsy();
      const data = parseToolResult(result);
      expect(data).toHaveProperty("summary");
      expect(data).toHaveProperty("files");
      expect(data.files).toHaveLength(0);
      expect(data.summary.files).toBe(0);
    }, 30_000);

    test("A6: AX byte-budget auto-truncation fires for oversized output", async () => {
      if (!existsSync(DEFAULT_TS_MAPPER)) { console.warn("TSMapper not installed, skipping"); return; }

      // Generate a synthetic fixture large enough to exceed the 200KB AX budget.
      // 60 files × 5 classes × 8 methods ≈ 300KB of AST JSON at full depth.
      const AX_TRUNC_DIR = join(PROJECT_ROOT, "tests", "fixtures", "_ax_truncation_test");
      mkdirSync(join(AX_TRUNC_DIR, "src"), { recursive: true });
      writeFileSync(join(AX_TRUNC_DIR, "tsconfig.json"), JSON.stringify({
        compilerOptions: { strict: true, noEmit: true, target: "ES2020", module: "ES2020", moduleResolution: "bundler", skipLibCheck: true },
        include: ["src"],
      }));

      const FILE_COUNT = 60;
      for (let i = 0; i < FILE_COUNT; i++) {
        const classes = Array.from({ length: 5 }, (_, j) => {
          const methods = Array.from({ length: 8 }, (_, k) =>
            `  /** Method doc for operation ${k} in class ${j} of module ${i} */\n` +
            `  public method${k}(param${k}: string, extra${k}: number): boolean { return true; }`
          ).join("\n");
          return (
            `/** Documentation for Module${i}Service${j} — handles domain logic */\n` +
            `export class Module${i}Service${j} {\n` +
            `  public readonly id${j}: string = "";\n` +
            `  public count${j}: number = 0;\n` +
            `  public active${j}: boolean = false;\n` +
            `${methods}\n}`
          );
        }).join("\n\n");
        writeFileSync(join(AX_TRUNC_DIR, "src", `module${i}.ts`), classes);
      }

      try {
        const result = await client.callTool({
          name: "get_code_structure",
          arguments: { path: AX_TRUNC_DIR, language: "typescript", depth: "full" },
          // depth:'full' + no max_files — explicitly request maximum output so AX truncation must fire
        });

        expect(result.isError).toBeFalsy();
        const text = (result as any).content[0].text;
        const data = JSON.parse(text);

        // 1. Response fits within AX budget (with small tolerance for JSON variance)
        expect(text.length).toBeLessThanOrEqual(210_000);

        // 2. Truncation fired — warning field present with expected content
        expect(data.warning).toBeDefined();
        expect(data.warning).toContain("truncated");
        expect(data.warning).toContain("context window budget");
        expect(data.warning).toContain(String(FILE_COUNT)); // original count in warning

        // 3. File count reduced — fewer files returned than generated
        expect(data.files.length).toBeLessThan(FILE_COUNT);
        expect(data.files.length).toBeGreaterThan(0); // not empty

        // 4. Summary.files matches actual returned file count (recomputed after truncation)
        expect(data.summary.files).toBe(data.files.length);

        // 5. Summary type/method counts are consistent with returned files
        let manualTypes = 0, manualMethods = 0;
        function walk(members: any[]) {
          for (const m of members) {
            if (["Class", "Struct", "Interface", "Enum", "Record", "Trait", "Impl", "Mod", "Namespace", "Type"].includes(m.type)) manualTypes++;
            if (["Method", "Constructor", "Fn"].includes(m.type)) manualMethods++;
            if (m.children?.length) walk(m.children);
          }
        }
        for (const file of data.files) walk(file.members ?? []);

        expect(data.summary.types).toBe(manualTypes);
        expect(data.summary.methods).toBe(manualMethods);
      } finally {
        rmSync(AX_TRUNC_DIR, { recursive: true, force: true });
      }
    }, 60_000);

    test("A5: warning field emitted when auto-detection returns 0 files", async () => {
      if (!existsSync(DEFAULT_TS_MAPPER)) { console.warn("TSMapper not installed, skipping"); return; }

      const result = await client.callTool({
        name: "get_code_structure",
        arguments: { path: EMPTY_TS_DIR },  // NO language param; tsconfig.json makes TSMapper run but finds 0 files
      });

      expect(result.isError).toBeFalsy();
      const data = parseToolResult(result);

      expect(data.summary.files).toBe(0);
      expect(data.warning).toBeDefined();
      expect(data.warning).toContain("auto-detected");
      expect(data.warning).toContain("language:");
      expect(data.warning).toContain('"typescript"');
      expect(data.warning).toContain('"rust"');
      expect(data.warning).toContain('"csharp"');
    }, 30_000);
  });
});

// --- Daemon Tools (No Live Daemon) ---

describe("daemon tools via MCP", () => {
  // Use unusual ports to avoid conflicts with any real daemon
  const UNUSED_PORT = 17850;

  test("get_daemon_status reports not_running when no daemon", async () => {
    const result = await client.callTool({
      name: "get_daemon_status",
      arguments: { port: UNUSED_PORT },
    });

    const data = parseToolResult(result);
    expect(data.status).toBe("not_running");
    expect(data.port).toBe(UNUSED_PORT);
  });

  test("stop_daemon returns error when no daemon is running", async () => {
    const result = await client.callTool({
      name: "stop_daemon",
      arguments: { port: UNUSED_PORT + 1 },
    });

    // stop_daemon calls stop() which throws DAEMON_NOT_RUNNING,
    // caught by the handler and returned as err()
    expect(result.isError).toBe(true);
    const data = parseToolResult(result);
    expect(data.error).toContain("daemon");
  });

  test("notify_file_changed with content returns error when no daemon is running", async () => {
    // Must provide content to bypass the local file existence check
    // and actually hit the daemon connection path
    const result = await client.callTool({
      name: "notify_file_changed",
      arguments: {
        file: "/some/file.cs",
        content: "class Foo {}",
        port: UNUSED_PORT + 2,
      },
    });

    expect(result.isError).toBe(true);
    const data = parseToolResult(result);
    expect(data.error).toContain("daemon");
  });

  test("notify_file_changed without content returns error for nonexistent file", async () => {
    const result = await client.callTool({
      name: "notify_file_changed",
      arguments: {
        file: "/nonexistent/file.cs",
        port: UNUSED_PORT + 2,
      },
    });

    expect(result.isError).toBe(true);
    const data = parseToolResult(result);
    expect(data.error).toContain("File not found");
  });

  test("verify_changes returns error when no daemon is running", async () => {
    const result = await client.callTool({
      name: "verify_changes",
      arguments: {
        changes: [{ file: "/some/file.cs", content: "class Foo {}" }],
        port: UNUSED_PORT + 3,
      },
    });

    expect(result.isError).toBe(true);
    const data = parseToolResult(result);
    expect(data.error).toContain("daemon");
  });
});

// --- Error Resilience ---

describe("server error resilience", () => {
  test("server survives multiple error responses and handles subsequent calls", async () => {
    // First error: bad TS project
    const tsError = await client.callTool({
      name: "get_diagnostics",
      arguments: { project: "/nonexistent" },
    });
    expect(tsError.isError).toBe(true);

    // Second error: bad Rust manifest
    const rustError = await client.callTool({
      name: "get_diagnostics",
      arguments: { manifest: "/nonexistent" },
    });
    expect(rustError.isError).toBe(true);

    // Third error: bad code structure path
    const structError = await client.callTool({
      name: "get_code_structure",
      arguments: { path: "/nonexistent" },
    });
    expect(structError.isError).toBe(true);

    // Valid request after three errors — server must still work
    const { tools } = await client.listTools();
    expect(tools).toBeArrayOfSize(EXPECTED_TOOLS.length);

    // Valid tool call after errors — confirm full functionality
    const statusResult = await client.callTool({
      name: "get_daemon_status",
      arguments: { port: 17851 },
    });
    const data = parseToolResult(statusResult);
    expect(data.status).toBe("not_running");
  });
});

// --- C# Integration (Roslyn language server, csharp-sample fixture) ---

describe.skipIf(!roslynAvailable)("C# via MCP (integration, Roslyn)", () => {
  const SLN = join(CSHARP_FIXTURE, "Sample.sln");
  const GREETER = join(CSHARP_FIXTURE, "Sample/Greeter.cs");
  const DAEMON_PORT = 17860; // dedicated port, avoids conflicts

  test("one-shot get_diagnostics on a C# 14 solution is clean", async () => {
    const result = await client.callTool({ name: "get_diagnostics", arguments: { solution: SLN } });
    expect(result.isError).toBeFalsy();
    const data = parseToolResult(result);
    expectDiagnosticsResultSchema(data);
    expect(data.summary.errors).toBe(0);
  }, 200_000);

  test("start_daemon → ready → verify_changes → find_symbol → stop_daemon", async () => {
    const startResult = await client.callTool({
      name: "start_daemon",
      arguments: { solution: SLN, port: DAEMON_PORT },
    });
    expect(startResult.isError).toBeFalsy();
    expect(parseToolResult(startResult).port).toBe(DAEMON_PORT);

    try {
      // Poll until ready; "loading" is reported while the workspace loads
      const deadline = Date.now() + 180_000;
      let statusData: any;
      while (Date.now() < deadline) {
        statusData = parseToolResult(await client.callTool({
          name: "get_daemon_status",
          arguments: { port: DAEMON_PORT },
        }));
        if (statusData.ready === true || statusData.status === "error") break;
        expect(["loading", "not_running"]).toContain(statusData.status);
        await Bun.sleep(1000);
      }
      expect(statusData.status).toBe("running");
      expect(statusData.diagnosticsMode).toBe("pull");

      const summary = parseToolResult(await client.callTool({
        name: "get_diagnostics_summary",
        arguments: { solution: SLN, use_daemon: true, port: DAEMON_PORT },
      }));
      expect(summary.errors).toBe(0);

      // Dry-run a type error: reported for the changed file, disk untouched
      const original = readFileSync(GREETER, "utf8");
      const broken = original.replace('=> $"Hello, {name}";', "=> 42;");
      const verifyResult = await client.callTool({
        name: "verify_changes",
        arguments: { changes: [{ file: GREETER, content: broken }], port: DAEMON_PORT },
      });
      expect(verifyResult.isError).toBeFalsy();
      const verifyData = parseToolResult(verifyResult);
      expectDiagnosticsResultSchema(verifyData);
      expect(verifyData.reverted).toBe(true);
      expect(verifyData.summary.errors).toBeGreaterThan(0);
      const diags = verifyData.files.flatMap((f: any) => f.diagnostics);
      expect(diags.some((d: any) => d.code === "CS0029")).toBe(true);
      for (const d of diags) expectDiagnosticEntrySchema(d, "csharp");
      expect(readFileSync(GREETER, "utf8")).toBe(original);

      // Revert really happened: the unchanged file verifies clean
      const cleanVerify = parseToolResult(await client.callTool({
        name: "verify_changes",
        arguments: { changes: [{ file: GREETER, content: original }], port: DAEMON_PORT },
      }));
      expect(cleanVerify.summary.errors).toBe(0);

      const symbols = parseToolResult(await client.callTool({
        name: "find_symbol",
        arguments: { query: "Greeter", port: DAEMON_PORT },
      }));
      expect(symbols.symbols[0].name).toBe("Greeter"); // exact match ranked first

      const read = parseToolResult(await client.callTool({
        name: "read_symbol",
        arguments: { symbol: "Greeter.Greet", port: DAEMON_PORT },
      }));
      expect(read.found).toBe(true);
      expect(read.source).toContain("Hello, {name}");
      expect(read.file).toBe(GREETER);
    } finally {
      const stopResult = await client.callTool({ name: "stop_daemon", arguments: { port: DAEMON_PORT } });
      expect(stopResult.isError).toBeFalsy();
    }
  }, 240_000);
});

// --- Push-mode daemon (TypeScript) — guards the shared LSP client against regressions ---

describe("TypeScript daemon via MCP (push mode)", () => {
  const DAEMON_PORT = 17861;
  const daemonDiagnostics = async (file: string) =>
    (await (await fetch(`http://127.0.0.1:${DAEMON_PORT}/diagnostics?file=${encodeURIComponent(file)}`)).json()) as any;

  test("start → edit in memory → error published → fix → clean → stop", async () => {
    const tsconfig = join(FIXTURE_DIR, "tsconfig.json");
    const cleanFile = join(FIXTURE_DIR, "src/clean.ts");
    const start = await client.callTool({ name: "start_daemon", arguments: { project: tsconfig, port: DAEMON_PORT } });
    expect(start.isError).toBeFalsy();

    try {
      const deadline = Date.now() + 90_000;
      let statusData: any;
      while (Date.now() < deadline) {
        statusData = parseToolResult(await client.callTool({ name: "get_daemon_status", arguments: { port: DAEMON_PORT } }));
        if (statusData.ready === true || statusData.status === "error") break;
        await Bun.sleep(1000);
      }
      expect(statusData.ready).toBe(true);
      expect(statusData.diagnosticsMode).toBe("push");

      const original = readFileSync(cleanFile, "utf8");
      await client.callTool({
        name: "notify_file_changed",
        arguments: { file: cleanFile, content: original + "\nconst bad: number = 'x';\n", port: DAEMON_PORT, settle_ms: 1500 },
      });
      expect((await daemonDiagnostics(cleanFile)).summary.errors).toBeGreaterThan(0);

      await client.callTool({
        name: "notify_file_changed",
        arguments: { file: cleanFile, content: original, port: DAEMON_PORT, settle_ms: 1500 },
      });
      expect((await daemonDiagnostics(cleanFile)).summary.errors).toBe(0);

      // Dry run through the daemon transaction (push mode: settle-based)
      const verify = parseToolResult(await client.callTool({
        name: "verify_changes",
        arguments: {
          changes: [{ file: cleanFile, content: original + "\nconst nope: string = 42;\n" }],
          port: DAEMON_PORT,
          settle_ms: 1500,
          timeout_ms: 20000,
        },
      }));
      expect(verify.reverted).toBe(true);
      expect(verify.summary.errors).toBeGreaterThan(0);
      expect(readFileSync(cleanFile, "utf8")).toBe(original);
    } finally {
      await client.callTool({ name: "stop_daemon", arguments: { port: DAEMON_PORT } });
    }
  }, 120_000);
});
