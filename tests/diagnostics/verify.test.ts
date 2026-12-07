import { describe, test, expect } from "bun:test";
import type { Diagnostic } from "vscode-languageserver-protocol";
import { DiagnosticsStore } from "../../src/diagnostics/store";
import { PullDiagnosticsCoordinator } from "../../src/diagnostics/pull";
import { verifyChanges as verifyWith, pullAnalyzer } from "../../src/diagnostics/verify";
import { Mutex } from "../../src/core/mutex";
import type { DiagnosticRegistration, WorkspaceDiagnosticItem } from "../../src/core/lsp-client";

const A = "/repo/A.cs";
const B = "/repo/B.cs";
const uri = (p: string) => `file://${p}`;

function diag(message: string): Diagnostic {
  return { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 1, message, code: "CS0103" };
}

/**
 * Fake server: documents are open with text; diagnostics are a function of the *whole* in-memory
 * snapshot, so cross-file consistency of a multi-file dry run is observable.
 */
class FakeServer {
  docs = new Map<string, string>();
  analyze: (uri: string, docs: Map<string, string>) => Diagnostic[] = () => [];
  workspaceItems: WorkspaceDiagnosticItem[] = [];
  closeFails = false;

  // VerifyClient
  isOpen = (u: string) => this.docs.has(uri(u.replace("file://", "")));
  getOpenText = (u: string) => this.docs.get(uri(u.replace("file://", "")));
  didChange = async (p: string, content: string) => { this.docs.set(uri(p), content); };
  didClose = async (p: string) => {
    if (this.closeFails) throw new Error("close failed");
    this.docs.delete(uri(p));
  };

  // PullClient
  getDiagnosticRegistrations = (): DiagnosticRegistration[] => [
    { identifier: "DocumentCompilerSemantic", workspaceDiagnostics: false },
    { identifier: "WorkspaceDocumentsAndProject", workspaceDiagnostics: true },
  ];
  pullDocumentDiagnostics = async (u: string) => this.analyze(u, this.docs);
  pullWorkspaceDiagnostics = async () => this.workspaceItems;
  openUris = () => Array.from(this.docs.keys());
}

const lock = new Mutex();
const verifyChanges = (client: any, coordinator: PullDiagnosticsCoordinator, store: DiagnosticsStore, changes: any[]) =>
  verifyWith(lock, client, pullAnalyzer(coordinator), store, changes);

function setup() {
  const server = new FakeServer();
  const store = new DiagnosticsStore("/repo/X.sln");
  const coordinator = new PullDiagnosticsCoordinator(
    { ...server, isOpen: (u: string) => server.docs.has(u) } as any,
    store,
    { documentIdentifiers: ["DocumentCompilerSemantic"], workspaceIdentifiers: ["WorkspaceDocumentsAndProject"], workspaceTimeoutMs: 1000 },
  );
  return { server, store, coordinator };
}

describe("verifyChanges", () => {
  test("multi-file rename is analyzed against the complete proposed snapshot", async () => {
    const { server, store, coordinator } = setup();
    // A calls B.Run(); error iff A's call doesn't match B's current method name
    server.analyze = (u, docs) => {
      if (u !== uri(A)) return [];
      const a = docs.get(uri(A)) ?? "calls Run";
      const b = docs.get(uri(B)) ?? "defines Run";
      const called = a.split(" ")[1];
      return b.includes(called!) ? [] : [diag(`${called} not found`)];
    };

    // Both renamed — in either order the result must be clean
    for (const order of [[A, B], [B, A]]) {
      const changes = order.map((p) => ({ path: p, content: p === A ? "calls Execute" : "defines Execute" }));
      const result = await verifyChanges(server, coordinator, store, changes);
      expect(result.summary.errors).toBe(0);
      expect(result.reverted).toBe(true);
    }
  });

  test("reports errors in changed files only and restores closed files to closed", async () => {
    const { server, store, coordinator } = setup();
    server.analyze = (u, docs) => (docs.get(u)?.includes("broken") ? [diag("broken")] : []);

    const result = await verifyChanges(server, coordinator, store, [{ path: A, content: "broken" }]);

    expect(result.summary.errors).toBe(1);
    expect(result.verified_files).toEqual([A]);
    expect(server.docs.has(uri(A))).toBe(false); // closed again, server reverts to disk
    expect(store.getByFile(A).summary.errors).toBe(0); // store no longer shows the dry-run error
  });

  test("an open document is restored to its previous in-memory text, not disk", async () => {
    const { server, store, coordinator } = setup();
    server.docs.set(uri(A), "unsaved edit");

    await verifyChanges(server, coordinator, store, [{ path: A, content: "proposal" }]);

    expect(server.docs.get(uri(A))).toBe("unsaved edit");
  });

  test("a rollback failure is reported, not hidden behind reverted:true", async () => {
    const { server, store, coordinator } = setup();
    server.closeFails = true;

    const result = await verifyChanges(server, coordinator, store, [{ path: B, content: "new file" }]);

    expect(result.reverted).toBe(false);
    expect(result.revert_errors![0]).toContain("close failed");
  });

  test("analysis and rollback failures are both reported", async () => {
    const { server, store, coordinator } = setup();
    server.analyze = () => { throw new Error("server crashed"); };
    server.closeFails = true;

    await expect(verifyChanges(server, coordinator, store, [{ path: A, content: "x" }]))
      .rejects.toThrow(/server crashed.*rollback also failed.*close failed/);
  });

  test("an analysis failure still reverts, then rejects", async () => {
    const { server, store, coordinator } = setup();
    server.analyze = () => { throw new Error("server crashed"); };

    await expect(verifyChanges(server, coordinator, store, [{ path: A, content: "x" }])).rejects.toThrow("server crashed");
    expect(server.docs.has(uri(A))).toBe(false);
  });

  test("concurrent verifications are serialized", async () => {
    const { server, store, coordinator } = setup();
    const seen: number[] = [];
    server.analyze = (_u, docs) => { seen.push(docs.size); return []; };

    await Promise.all([
      verifyChanges(server, coordinator, store, [{ path: A, content: "1" }]),
      verifyChanges(server, coordinator, store, [{ path: B, content: "2" }]),
    ]);

    // Each dry run saw only its own document open
    expect(seen.every((n) => n === 1)).toBe(true);
  });
});
