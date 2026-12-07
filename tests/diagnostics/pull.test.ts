import { describe, test, expect } from "bun:test";
import type { Diagnostic } from "vscode-languageserver-protocol";
import { DiagnosticsStore } from "../../src/diagnostics/store";
import { PullDiagnosticsCoordinator, type PullClient } from "../../src/diagnostics/pull";
import type { DiagnosticRegistration, WorkspaceDiagnosticItem } from "../../src/core/lsp-client";

const A = "file:///repo/A.cs";
const B = "file:///repo/B.cs";

function diag(message: string, severity: 1 | 2 = 1, line = 0): Diagnostic {
  return {
    range: { start: { line, character: 0 }, end: { line, character: 1 } },
    severity,
    message,
    code: "CS0001",
    source: "csharp",
  };
}

class FakeClient implements PullClient {
  open = new Set<string>();
  documentReports = new Map<string, Diagnostic[]>(); // key: `${uri}|${identifier}`
  workspaceReports: WorkspaceDiagnosticItem[] = [];
  workspaceCalls: Array<{ identifier?: string; previousResultIds: Array<{ uri: string; value: string }> }> = [];
  documentCalls: Array<{ uri: string; identifier?: string }> = [];
  workspaceDelayMs = 0;
  registrations: DiagnosticRegistration[] = [
    { identifier: "syntax", workspaceDiagnostics: false },
    { identifier: "DocumentCompilerSemantic", workspaceDiagnostics: false },
    { identifier: "DocumentAnalyzerSemantic", workspaceDiagnostics: false },
    { identifier: "WorkspaceDocumentsAndProject", workspaceDiagnostics: true },
    { identifier: "enc", workspaceDiagnostics: true },
  ];

  getDiagnosticRegistrations() { return this.registrations; }
  isOpen(uri: string) { return this.open.has(uri); }
  openUris() { return Array.from(this.open); }

  async pullDocumentDiagnostics(uri: string, identifier?: string) {
    this.documentCalls.push({ uri, identifier });
    this.open.add(uri);
    return this.documentReports.get(`${uri}|${identifier}`) ?? [];
  }

  async pullWorkspaceDiagnostics(identifier: string | undefined, previousResultIds: Array<{ uri: string; value: string }>) {
    this.workspaceCalls.push({ identifier, previousResultIds });
    if (this.workspaceDelayMs) await Bun.sleep(this.workspaceDelayMs);
    return this.workspaceReports;
  }
}

function makeCoordinator(client: FakeClient, store: DiagnosticsStore) {
  return new PullDiagnosticsCoordinator(client, store, {
    documentIdentifiers: ["syntax", "DocumentCompilerSemantic"],
    workspaceIdentifiers: ["WorkspaceDocumentsAndProject"],
    workspaceTimeoutMs: 5000,
  });
}

describe("PullDiagnosticsCoordinator", () => {
  test("workspace refresh stores full reports for closed documents", async () => {
    const client = new FakeClient();
    const store = new DiagnosticsStore("/repo/X.sln");
    client.workspaceReports = [
      { uri: A, kind: "full", resultId: "1", items: [diag("broken A")] },
      { uri: B, kind: "full", resultId: "1", items: [] },
    ];

    await makeCoordinator(client, store).refreshWorkspace();

    const all = store.getAll();
    expect(all.summary.errors).toBe(1);
    expect(all.files.map((f) => f.uri)).toEqual([A]);
    expect(client.workspaceCalls.map((c) => c.identifier)).toEqual(["WorkspaceDocumentsAndProject"]);
  });

  test("only registered identifiers are pulled", async () => {
    const client = new FakeClient();
    client.registrations = client.registrations.filter((r) => r.identifier !== "DocumentCompilerSemantic");
    const store = new DiagnosticsStore("/repo/X.sln");

    await makeCoordinator(client, store).refreshDocuments([A]);

    expect(client.documentCalls.map((c) => c.identifier)).toEqual(["syntax"]);
  });

  test("document refresh merges every configured identifier for the file", async () => {
    const client = new FakeClient();
    const store = new DiagnosticsStore("/repo/X.sln");
    client.documentReports.set(`${A}|syntax`, [diag("CS1525 syntax")]);
    client.documentReports.set(`${A}|DocumentCompilerSemantic`, [diag("CS0029 semantic"), diag("warn", 2)]);

    await makeCoordinator(client, store).refreshDocuments([A]);

    const file = store.getByFile("/repo/A.cs");
    expect(file.summary.errors).toBe(2);
    expect(file.summary.warnings).toBe(1);
  });

  test("document refresh clears stale errors once fixed", async () => {
    const client = new FakeClient();
    const store = new DiagnosticsStore("/repo/X.sln");
    const coordinator = makeCoordinator(client, store);
    client.documentReports.set(`${A}|syntax`, [diag("broken")]);
    await coordinator.refreshDocuments([A]);
    expect(store.getSummary().errors).toBe(1);

    client.documentReports.delete(`${A}|syntax`);
    await coordinator.refreshDocuments([A]);
    expect(store.getSummary().errors).toBe(0);
  });

  test("workspace results never overwrite an open document's results", async () => {
    const client = new FakeClient();
    const store = new DiagnosticsStore("/repo/X.sln");
    const coordinator = makeCoordinator(client, store);
    client.documentReports.set(`${A}|syntax`, [diag("in-memory error")]);
    await coordinator.refreshDocuments([A]);

    // Roslyn excludes open docs from workspace pulls, but may report them as empty/stale
    client.workspaceReports = [{ uri: A, kind: "full", resultId: "2", items: [] }];
    await coordinator.refreshWorkspace();

    expect(store.getByFile("/repo/A.cs").summary.errors).toBe(1);
  });

  test("unchanged workspace items keep previous results and resultIds are sent back", async () => {
    const client = new FakeClient();
    const store = new DiagnosticsStore("/repo/X.sln");
    const coordinator = makeCoordinator(client, store);
    client.workspaceReports = [{ uri: B, kind: "full", resultId: "r1", items: [diag("B err")] }];
    await coordinator.refreshWorkspace();

    client.workspaceReports = [{ uri: B, kind: "unchanged", resultId: "r1", items: [] }];
    await coordinator.refreshWorkspace();

    expect(store.getSummary().errors).toBe(1);
    expect(client.workspaceCalls[1]!.previousResultIds).toEqual([{ uri: B, value: "r1" }]);
  });

  test("pending reflects in-flight work and concurrent workspace refreshes coalesce", async () => {
    const client = new FakeClient();
    client.workspaceDelayMs = 50;
    const store = new DiagnosticsStore("/repo/X.sln");
    const coordinator = makeCoordinator(client, store);

    const first = coordinator.refreshWorkspace();
    const second = coordinator.refreshWorkspace();
    const third = coordinator.refreshWorkspace();
    expect(coordinator.pending()).toBeGreaterThan(0);
    await Promise.all([first, second, third]);

    expect(coordinator.pending()).toBe(0);
    // One in flight + one coalesced re-run for the requests that arrived meanwhile
    expect(client.workspaceCalls.length).toBe(2);
  });

  test("afterChange with workspace=false only pulls the changed documents", async () => {
    const client = new FakeClient();
    const store = new DiagnosticsStore("/repo/X.sln");
    const coordinator = makeCoordinator(client, store);

    await coordinator.afterChange(["/repo/A.cs"], { workspace: false });

    expect(client.documentCalls.every((c) => c.uri === A)).toBe(true);
    expect(client.workspaceCalls.length).toBe(0);
    expect(coordinator.pending()).toBe(0);
  });

  test("afterChange with workspace=true schedules a workspace refresh tracked by pending()", async () => {
    const client = new FakeClient();
    client.workspaceDelayMs = 30;
    const store = new DiagnosticsStore("/repo/X.sln");
    const coordinator = makeCoordinator(client, store);

    await coordinator.afterChange(["/repo/A.cs"], { workspace: true });
    expect(coordinator.pending()).toBeGreaterThan(0);

    await coordinator.idle();
    expect(coordinator.pending()).toBe(0);
    expect(client.workspaceCalls.length).toBe(1);
  });

  test("a failing workspace pull does not leave pending stuck", async () => {
    const client = new FakeClient();
    client.pullWorkspaceDiagnostics = async () => { throw new Error("boom"); };
    const store = new DiagnosticsStore("/repo/X.sln");
    const coordinator = makeCoordinator(client, store);

    await coordinator.refreshWorkspace();
    expect(coordinator.pending()).toBe(0);
  });

  test("each store write bumps updateCount so legacy settle logic still observes changes", async () => {
    const client = new FakeClient();
    const store = new DiagnosticsStore("/repo/X.sln");
    const before = store.getUpdateCount();

    await makeCoordinator(client, store).refreshDocuments([A]);

    expect(store.getUpdateCount()).toBeGreaterThan(before);
  });
});
