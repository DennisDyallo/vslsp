import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { getLanguageConfig, csharpServerEnv } from "../../src/core/language";
import { resolveCSharpLanguageServer } from "../../src/core/defaults";
import { DiagnosticsStore } from "../../src/diagnostics/store";
import { startLanguageSession, type LanguageSession } from "../../src/diagnostics/session";
import type { PullDiagnosticsCoordinator } from "../../src/diagnostics/pull";
import { readSymbol } from "../../src/diagnostics/read-symbol";
import { verifyChanges, pullAnalyzer } from "../../src/diagnostics/verify";
import { Mutex } from "../../src/core/mutex";

// Real Roslyn language server against a tiny net10.0 / C# 14 solution.
// Skipped when roslyn-language-server isn't installed.

const FIXTURE = join(import.meta.dir, "../fixtures/csharp-sample");
const SLN = join(FIXTURE, "Sample.sln");
const GREETER = join(FIXTURE, "Sample/Greeter.cs");
const USAGE = join(FIXTURE, "Sample/Usage.cs");
const EXTENSIONS = join(FIXTURE, "Sample/StringExtensions.cs");

let available = true;
try {
  resolveCSharpLanguageServer();
} catch {
  available = false;
}

describe.skipIf(!available)("Roslyn language server session (integration)", () => {
  let store: DiagnosticsStore;
  let session: LanguageSession;

  beforeAll(async () => {
    store = new DiagnosticsStore(SLN);
    session = await startLanguageSession(getLanguageConfig("csharp"), SLN, store, { readyTimeoutMs: 180_000 });
  }, 200_000);

  afterAll(async () => {
    await session?.client.stop();
  });

  test("loads the solution and reports it clean — C# 14 extension blocks included", () => {
    const summary = store.getSummary();
    expect(summary.errors).toBe(0);
    expect(store.getByFile(EXTENSIONS).summary.errors).toBe(0);
  });

  test("in-memory edit: changed file's errors are current when afterChange resolves", async () => {
    const original = readFileSync(GREETER, "utf-8");
    const broken = original.replace('=> $"Hello, {name}";', '=> 42;');
    try {
      await session.client.didChange(GREETER, broken);
      await session.driver.afterChange([GREETER], { workspace: false });

      const result = store.getByFile(GREETER);
      expect(result.summary.errors).toBeGreaterThan(0);
      expect(result.files[0]!.diagnostics.some((d) => d.code === "CS0029")).toBe(true);
    } finally {
      await session.client.didChange(GREETER, original);
      await session.driver.afterChange([GREETER], { workspace: false });
    }
    expect(store.getByFile(GREETER).summary.errors).toBe(0);
  }, 60_000);

  test("cross-file: breaking a signature surfaces errors in a closed dependent file", async () => {
    const original = readFileSync(GREETER, "utf-8");
    const renamed = original.replace("Greet(string name)", "Welcome(string name)");
    const coordinator = session.driver as PullDiagnosticsCoordinator;
    try {
      await session.client.didChange(GREETER, renamed);
      await session.driver.afterChange([GREETER], { workspace: true });
      await coordinator.idle();

      const usage = store.getByFile(USAGE);
      expect(usage.summary.errors).toBeGreaterThan(0);
      expect(usage.files[0]!.diagnostics.some((d) => d.code === "CS0117")).toBe(true);
    } finally {
      await session.client.didChange(GREETER, original);
      await session.driver.afterChange([GREETER], { workspace: true });
      await coordinator.idle();
    }
    expect(store.getByFile(USAGE).summary.errors).toBe(0);
  }, 120_000);

  test("an OPEN dependent file is re-checked by the workspace pass, and closing it hands back to workspace results", async () => {
    const original = readFileSync(GREETER, "utf-8");
    const renamed = original.replace("Greet(string name)", "Welcome(string name)");
    const coordinator = session.driver as PullDiagnosticsCoordinator;
    await session.client.didOpen(USAGE); // dependent is open (e.g. after find_usages)
    try {
      await session.client.didChange(GREETER, renamed);
      await session.driver.afterChange([GREETER], { workspace: true });
      await coordinator.idle();
      expect(store.getByFile(USAGE).summary.errors).toBeGreaterThan(0);
    } finally {
      await session.client.didChange(GREETER, original);
      await session.driver.afterChange([GREETER], { workspace: true });
      await coordinator.idle();
    }
    expect(store.getByFile(USAGE).summary.errors).toBe(0);

    await session.client.didClose(USAGE);
    coordinator.documentClosed(USAGE);
    expect(store.getByFile(USAGE).summary.errors).toBe(0);
  }, 120_000);

  test("verify transaction: a two-file rename is clean in either order and state is restored", async () => {
    const coordinator = session.driver as PullDiagnosticsCoordinator;
    const greeter = readFileSync(GREETER, "utf-8");
    const usage = readFileSync(USAGE, "utf-8");
    const changes = [
      { path: GREETER, content: greeter.replace("Greet(string name)", "Welcome(string name)") },
      { path: USAGE, content: usage.replace("Greeter.Greet(", "Greeter.Welcome(") },
    ];
    for (const ordered of [changes, [...changes].reverse()]) {
      const result = await verifyChanges(new Mutex(), session.client, pullAnalyzer(coordinator), store, ordered);
      expect(result.summary.errors).toBe(0);
      expect(result.reverted).toBe(true);
    }

    // Only one side renamed: the dependent breaks
    const half = await verifyChanges(new Mutex(), session.client, pullAnalyzer(coordinator), store, [changes[0]!]);
    expect(half.summary.errors).toBe(0); // Greeter itself is fine; Usage isn't part of this dry run
    expect(session.client.isOpen(GREETER)).toBe(true); // was open before (earlier tests)
    expect(session.client.getOpenText(GREETER)).toBe(greeter);
  }, 120_000);

  test("read_symbol: Type.Member returns exactly that declaration", async () => {
    const result = await readSymbol(session.client, { query: "Greeter.Greet", maxLines: 200 });
    expect(result.found).toBe(true);
    if (!result.found) return;
    expect(result.kind).toBe("Method");
    expect(result.file).toBe(GREETER);
    expect(result.source.trim()).toBe('public static string Greet(string name) => $"Hello, {name}";');
    expect(result.startLine).toBe(5);
  }, 30_000);

  test("read_symbol: C# 14 extension member by file + line", async () => {
    const lines = readFileSync(EXTENSIONS, "utf-8").split("\n");
    const line = lines.findIndex((l) => l.includes("Shout()")) + 1;
    const result = await readSymbol(session.client, { file: EXTENSIONS, line, maxLines: 200 });
    expect(result.found).toBe(true);
    if (!result.found) return;
    expect(result.source).toContain("ToUpperInvariant");
    expect(result.source).not.toContain("IsBlank");
  }, 30_000);

  test("read_symbol: oversized declarations are truncated with a member outline", async () => {
    const result = await readSymbol(session.client, { query: "StringExtensions", maxLines: 3 });
    expect(result.found).toBe(true);
    if (!result.found) return;
    expect(result.truncated).toBe(true);
    expect(result.source.split("\n").length).toBe(3);
    expect((result.outline ?? []).length).toBeGreaterThan(0);
  }, 30_000);

  test("read_symbol: unknown names return suggestions, not an exception", async () => {
    const result = await readSymbol(session.client, { query: "DefinitelyNotASymbol", maxLines: 200 });
    expect(result.found).toBe(false);
  }, 30_000);

  test("workspace/symbol finds C# types", async () => {
    const symbols = await session.client.workspaceSymbol("Greeter");
    expect(symbols.some((s: any) => s.name === "Greeter")).toBe(true);
  }, 30_000);
});

describe.skipIf(!available)("Roslyn session failure modes", () => {
  test("a workspace that loads zero projects fails startup instead of reporting clean", async () => {
    // No dotnet on PATH and no DOTNET_ROOT to fall back on: the server starts but loads nothing
    const env = { ...process.env, PATH: "/usr/bin:/bin", DOTNET_ROOT: process.env.DOTNET_ROOT };
    const config = { ...getLanguageConfig("csharp"), serverEnv: () => ({ ...env, PATH: "/usr/bin:/bin" }) };
    await expect(
      startLanguageSession(config, SLN, new DiagnosticsStore(SLN), { readyTimeoutMs: 120_000 })
    ).rejects.toThrow("loaded no source files");
  }, 150_000);

  test("csharpServerEnv puts DOTNET_ROOT on PATH when dotnet is missing from it", () => {
    const root = process.env.DOTNET_ROOT;
    if (!root) return;
    const env = csharpServerEnv({ PATH: "/usr/bin:/bin", DOTNET_ROOT: root });
    expect(env.PATH!.split(":")[0]).toBe(root);
    expect(csharpServerEnv({ PATH: `${root}:/usr/bin`, DOTNET_ROOT: root }).PATH).toBe(`${root}:/usr/bin`);
  });

  test("a server that dies during startup fails the session instead of hanging", async () => {
    const config = { ...getLanguageConfig("csharp"), resolveServerBinary: () => "/usr/bin/false" };
    const started = Date.now();
    await expect(
      startLanguageSession(config, SLN, new DiagnosticsStore(SLN), { readyTimeoutMs: 60_000 })
    ).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 20_000);
});
