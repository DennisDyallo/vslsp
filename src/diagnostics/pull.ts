import type { Diagnostic } from "vscode-languageserver-protocol";
import type { DiagnosticRegistration, WorkspaceDiagnosticItem } from "../core/lsp-client";
import type { DiagnosticsStore } from "./store";
import { log } from "../core/logger";

/** The slice of LSPClient the coordinator needs — kept narrow so it can be faked in tests. */
export interface PullClient {
  getDiagnosticRegistrations(): DiagnosticRegistration[];
  pullDocumentDiagnostics(uri: string, identifier?: string): Promise<Diagnostic[]>;
  pullWorkspaceDiagnostics(
    identifier: string | undefined,
    previousResultIds: Array<{ uri: string; value: string }>,
    timeoutMs: number,
  ): Promise<WorkspaceDiagnosticItem[]>;
  isOpen(uri: string): boolean;
}

export interface PullOptions {
  /** Per-document providers to query for open files (e.g. Roslyn "syntax", "DocumentCompilerSemantic"). */
  documentIdentifiers: string[];
  /** Workspace providers to query for closed files (e.g. Roslyn "WorkspaceDocumentsAndProject"). */
  workspaceIdentifiers: string[];
  workspaceTimeoutMs: number;
}

export interface DiagnosticsDriver {
  readonly mode: "push" | "pull";
  /** Re-analyze after files changed; resolves once the changed files' diagnostics are current. */
  afterChange(paths: string[], opts: { workspace: boolean }): Promise<void>;
  /** Number of diagnostic refreshes still in flight (0 = store is current). */
  pending(): number;
}

/** Push servers (tsserver, rust-analyzer) publish on their own; nothing to drive. */
export const pushDriver: DiagnosticsDriver = {
  mode: "push",
  afterChange: async () => {},
  pending: () => 0,
};

function toUri(pathOrUri: string): string {
  return pathOrUri.startsWith("file://") ? pathOrUri : `file://${pathOrUri}`;
}

/**
 * Drives LSP 3.17 pull diagnostics into the push-shaped DiagnosticsStore.
 *
 * Ownership rule: open documents are reported by per-document pulls, closed documents by
 * workspace pulls (Roslyn excludes open documents from workspace reports). Results are cached
 * per (uri, identifier) and the merged set for a uri is written to the store.
 */
export class PullDiagnosticsCoordinator implements DiagnosticsDriver {
  readonly mode = "pull" as const;
  private documentResults = new Map<string, Map<string, Diagnostic[]>>();
  private workspaceResults = new Map<string, Map<string, Diagnostic[]>>();
  private workspaceResultIds = new Map<string, Map<string, string>>(); // identifier -> uri -> resultId
  private inFlight = 0;
  private workspaceRun: Promise<void> | null = null;
  private workspaceRerun: Promise<void> | null = null;
  private idleWaiters: Array<() => void> = [];

  constructor(
    private client: PullClient,
    private store: DiagnosticsStore,
    private options: PullOptions,
  ) {}

  pending(): number {
    return this.inFlight;
  }

  idle(): Promise<void> {
    if (this.inFlight === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  async afterChange(paths: string[], opts: { workspace: boolean }): Promise<void> {
    await this.refreshDocuments(paths.map(toUri));
    if (opts.workspace) {
      this.refreshWorkspace().catch(() => {});
    }
  }

  async refreshDocuments(uris: string[]): Promise<void> {
    const identifiers = this.registered(false, this.options.documentIdentifiers);
    await this.track(async () => {
      await Promise.all(uris.map(async (uri) => {
        const perIdentifier = new Map<string, Diagnostic[]>();
        await Promise.all(identifiers.map(async (identifier) => {
          try {
            perIdentifier.set(identifier, await this.client.pullDocumentDiagnostics(uri, identifier));
          } catch (e) {
            log("warn", "document diagnostic pull failed", { uri, identifier, message: String(e) });
          }
        }));
        this.documentResults.set(uri, perIdentifier);
        this.publish(uri);
      }));
    });
  }

  /**
   * Re-pull workspace diagnostics. If a pull is already running, a single follow-up run is
   * queued (all callers arriving meanwhile share it), so the result reflects their changes.
   */
  refreshWorkspace(): Promise<void> {
    if (!this.workspaceRun) {
      this.workspaceRun = this.track(() => this.pullWorkspace()).finally(() => {
        this.workspaceRun = null;
      });
      return this.workspaceRun;
    }
    if (!this.workspaceRerun) {
      const current = this.workspaceRun;
      this.inFlight++; // count the queued run as pending immediately
      this.workspaceRerun = current
        .catch(() => {})
        .then(() => {
          this.workspaceRerun = null;
          this.inFlight--;
          return this.refreshWorkspace();
        });
    }
    return this.workspaceRerun;
  }

  private async pullWorkspace(): Promise<void> {
    for (const identifier of this.registered(true, this.options.workspaceIdentifiers)) {
      const resultIds = this.workspaceResultIds.get(identifier) ?? new Map<string, string>();
      this.workspaceResultIds.set(identifier, resultIds);
      const previous = Array.from(resultIds, ([uri, value]) => ({ uri, value }));
      let items: WorkspaceDiagnosticItem[];
      try {
        items = await this.client.pullWorkspaceDiagnostics(identifier, previous, this.options.workspaceTimeoutMs);
      } catch (e) {
        log("warn", "workspace diagnostic pull failed", { identifier, message: String(e) });
        continue;
      }
      for (const item of items) {
        if (item.resultId) resultIds.set(item.uri, item.resultId);
        if (item.kind === "unchanged") continue;
        const perIdentifier = this.workspaceResults.get(item.uri) ?? new Map<string, Diagnostic[]>();
        perIdentifier.set(identifier, item.items);
        this.workspaceResults.set(item.uri, perIdentifier);
        this.publish(item.uri);
      }
    }
  }

  /** Configured identifiers the server actually registered (all configured ones if it registered none). */
  private registered(workspace: boolean, wanted: string[]): string[] {
    const available = new Set(
      this.client.getDiagnosticRegistrations()
        .filter((r) => !workspace || r.workspaceDiagnostics)
        .map((r) => r.identifier)
        .filter((id): id is string => !!id),
    );
    return available.size === 0 ? wanted : wanted.filter((id) => available.has(id));
  }

  private publish(uri: string): void {
    const source = this.client.isOpen(uri) ? this.documentResults : this.workspaceResults;
    const diagnostics = Array.from(source.get(uri)?.values() ?? []).flat();
    this.store.handleDiagnostics({ uri, diagnostics });
  }

  private async track<T>(work: () => Promise<T>): Promise<T> {
    this.inFlight++;
    try {
      return await work();
    } finally {
      this.inFlight--;
      if (this.inFlight === 0) {
        const waiters = this.idleWaiters;
        this.idleWaiters = [];
        for (const resolve of waiters) resolve();
      }
    }
  }
}
