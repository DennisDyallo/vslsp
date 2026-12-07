import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { getLanguageConfig } from "../../src/core/language";
import { resolveCSharpLanguageServer } from "../../src/core/defaults";
import { DiagnosticsStore } from "../../src/diagnostics/store";
import { startLanguageSession, type LanguageSession } from "../../src/diagnostics/session";
import type { PullDiagnosticsCoordinator } from "../../src/diagnostics/pull";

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

  test("workspace/symbol finds C# types", async () => {
    const symbols = await session.client.workspaceSymbol("Greeter");
    expect(symbols.some((s: any) => s.name === "Greeter")).toBe(true);
  }, 30_000);
});
