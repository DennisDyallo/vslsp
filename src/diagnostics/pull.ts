import type { Diagnostic } from "vscode-languageserver-protocol";
import type { DiagnosticRegistration, WorkspaceDiagnosticItem } from "../core/lsp-client";
import type { DiagnosticsStore } from "./store";
import { log } from "../core/logger";

/** The slice of LSPClient the coordinator needs — kept narrow so it can be faked in tests. */
export interface PullClient {
  getDiagnosticRegistrations(): DiagnosticRegistration[];
  pullDocumentDiagnostics(uri: string, identifier?: string, timeoutMs?: number): Promise<Diagnostic[]>;
  pullWorkspaceDiagnostics(
    identifier: string | undefined,
    previousResultIds: Array<{ uri: string; value: string }>,
    timeoutMs: number,
  ): Promise<WorkspaceDiagnosticItem[]>;
  isOpen(uri: string): boolean;
  openUris(): string[];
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
  /**
   * Re-analyze after files changed; resolves once the changed files' diagnostics are current.
   * Rejects if they could not be analyzed (the store keeps the last good results).
   */
  afterChange(paths: string[], opts: { workspace: boolean }): Promise<void>;
  /** Number of diagnostic refreshes still in flight (0 = store is current). */
  pending(): number;
  /** Resolves when no refresh is in flight; rejects after timeoutMs. */
  idle(timeoutMs?: number): Promise<void>;
  /** Most recent background analysis failure, cleared by the next successful pass. */
  lastError(): string | null;
}

/** Push servers (tsserver, rust-analyzer) publish on their own; nothing to drive. */
export const pushDriver: DiagnosticsDriver = {
  mode: "push",
  afterChange: async () => {},
  pending: () => 0,
  idle: async () => {},
  lastError: () => null,
};

export function toUri(pathOrUri: string): string {
  return pathOrUri.startsWith("file://") ? pathOrUri : `file://${pathOrUri}`;
}

export class PullFailedError extends Error {}

/**
 * Drives LSP 3.17 pull diagnostics into the push-shaped DiagnosticsStore.
 *
 * Ownership rule: open documents are reported by per-document pulls, closed documents by
 * workspace pulls (Roslyn excludes open documents from workspace reports). Results are cached
 * per (uri, identifier) and the merged set for a uri is written to the store.
 *
 * Consistency: each document pull carries a per-uri generation; results from a superseded pull
 * are dropped. A failed provider keeps its previous results and the failure is reported.
 */
export class PullDiagnosticsCoordinator implements DiagnosticsDriver {
  readonly mode = "pull" as const;
  private documentResults = new Map<string, Map<string, Diagnostic[]>>();
  private workspaceResults = new Map<string, Map<string, Diagnostic[]>>();
  private workspaceResultIds = new Map<string, Map<string, string>>(); // identifier -> uri -> resultId
  private documentGeneration = new Map<string, number>();
  private latestDocumentPull = new Map<string, Promise<void>>();
  private failedDocuments = new Map<string, string>(); // uri -> unresolved failure
  private inFlight = 0;
  private workspaceRun: Promise<void> | null = null;
  private workspaceRerun: Promise<void> | null = null;
  private idleWaiters: Array<() => void> = [];
  private _lastError: string | null = null;
  private workspacePasses = 0;

  constructor(
    private client: PullClient,
    private store: DiagnosticsStore,
    private options: PullOptions,
  ) {}

  pending(): number {
    return this.inFlight;
  }

  lastError(): string | null {
    if (this._lastError) return this._lastError;
    const [first] = this.failedDocuments.values();
    return first ?? null;
  }

  /** Documents seen in workspace reports so far (0 after the first pass = nothing loaded). */
  workspaceDocumentCount(): number {
    const uris = new Set<string>();
    for (const ids of this.workspaceResultIds.values()) for (const uri of ids.keys()) uris.add(uri);
    for (const uri of this.workspaceResults.keys()) uris.add(uri);
    return uris.size;
  }

  /** True while a workspace pass is running or queued. */
  workspaceBusy(): boolean {
    return this.workspaceRun !== null || this.workspaceRerun !== null;
  }

  /** Increments each time a workspace pass starts. */
  workspaceEpoch(): number {
    return this.workspacePasses;
  }

  idle(timeoutMs?: number): Promise<void> {
    if (this.inFlight === 0) return Promise.resolve();
    const drained = new Promise<void>((resolve) => this.idleWaiters.push(resolve));
    if (timeoutMs === undefined) return drained;
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      drained,
      new Promise<void>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Analysis still running after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]).finally(() => clearTimeout(timer));
  }

  afterChange(paths: string[], opts: { workspace: boolean }): Promise<void> {
    // Tracked as one unit so idle() can't resolve between the document pass and the
    // workspace pass it schedules.
    return this.track(async () => {
      try {
        await this.refreshDocuments(paths.map(toUri));
      } finally {
        if (opts.workspace) this.refreshWorkspace().catch(() => {});
      }
    });
  }

  /** Re-pull the given documents. Rejects if any could not be fully analyzed. */
  async refreshDocuments(uris: string[]): Promise<void> {
    const results = await this.track(() => Promise.allSettled(uris.map((uri) => this.refreshDocument(uri))));
    const failures = results
      .filter((r): r is PromiseRejectedResult => r.status === "rejected")
      .map((r) => (r.reason instanceof Error ? r.reason.message : String(r.reason)));
    if (failures.length > 0) {
      const message = `Diagnostics pull failed: ${failures.slice(0, 3).join("; ")}`;
      log("warn", "document diagnostic pull failed", { message });
      throw new PullFailedError(message);
    }
  }

  /**
   * One document. The outcome a caller sees is the outcome of the generation that publishes:
   * a superseded pull waits for (and reports) its replacement instead of its own discarded result.
   */
  private refreshDocument(uri: string): Promise<void> {
    const generation = (this.documentGeneration.get(uri) ?? 0) + 1;
    this.documentGeneration.set(uri, generation);
    const run = (async () => {
      const identifiers = this.registered(false, this.options.documentIdentifiers);
      const next = new Map<string, Diagnostic[]>();
      const failures: string[] = [];
      await Promise.all(identifiers.map(async (identifier) => {
        try {
          next.set(identifier, await this.client.pullDocumentDiagnostics(uri, identifier, this.options.workspaceTimeoutMs));
        } catch (e) {
          failures.push(`${uri} [${identifier}]: ${e instanceof Error ? e.message : String(e)}`);
        }
      }));

      if (this.documentGeneration.get(uri) !== generation) {
        // Superseded: adopt the newer pull's outcome (it may already have settled)
        const newer = this.latestDocumentPull.get(uri);
        if (newer) return newer;
        const failure = this.failedDocuments.get(uri);
        if (failure) throw new PullFailedError(failure);
        return;
      }

      if (failures.length > 0) {
        const previous = this.documentResults.get(uri);
        if (previous) {
          // Keep last good results for the failed providers; ownership was already transferred.
          for (const [identifier, items] of previous) if (!next.has(identifier)) next.set(identifier, items);
          this.documentResults.set(uri, next);
          this.publish(uri);
        }
        // No previous document results: ownership stays with the workspace results.
        this.failedDocuments.set(uri, failures.join("; "));
        throw new PullFailedError(failures.join("; "));
      }

      this.failedDocuments.delete(uri);
      this.documentResults.set(uri, next);
      this.publish(uri);
    })();
    this.latestDocumentPull.set(uri, run);
    run.catch(() => {}).finally(() => {
      if (this.latestDocumentPull.get(uri) === run) this.latestDocumentPull.delete(uri);
    });
    return run;
  }

  /**
   * Re-pull workspace diagnostics, then re-pull open documents (they are excluded from workspace
   * reports but may depend on what changed). If a pull is already running, a single follow-up run
   * is queued and shared by all callers arriving meanwhile. Rejects if the pass failed.
   */
  refreshWorkspace(): Promise<void> {
    if (!this.workspaceRun) {
      this.workspaceRun = this.track(() => this.runWorkspacePass()).finally(() => {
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
          const run = this.refreshWorkspace();
          this.inFlight--; // hand-off done: the new run is already counted
          return run;
        });
    }
    return this.workspaceRerun;
  }

  /**
   * A document stopped being open: its diagnostics come from the workspace cache again. That cache
   * predates the open period; pass refresh when other files may have changed meanwhile.
   */
  documentClosed(uri: string, opts: { refresh: boolean } = { refresh: true }): void {
    const fileUri = toUri(uri);
    this.documentResults.delete(fileUri);
    this.failedDocuments.delete(fileUri);
    this.documentGeneration.set(fileUri, (this.documentGeneration.get(fileUri) ?? 0) + 1);
    this.publish(fileUri);
    if (opts.refresh) this.refreshWorkspace().catch(() => {});
  }

  private async runWorkspacePass(): Promise<void> {
    this.workspacePasses++;
    try {
      await this.pullWorkspace();
      await this.refreshDocuments(this.client.openUris());
      this._lastError = null;
    } catch (e) {
      this._lastError = e instanceof Error ? e.message : String(e);
      throw e;
    }
  }

  private async pullWorkspace(): Promise<void> {
    const failures: string[] = [];
    for (const identifier of this.registered(true, this.options.workspaceIdentifiers)) {
      const resultIds = this.workspaceResultIds.get(identifier) ?? new Map<string, string>();
      this.workspaceResultIds.set(identifier, resultIds);
      const previous = Array.from(resultIds, ([uri, value]) => ({ uri, value }));
      let items: WorkspaceDiagnosticItem[];
      try {
        items = await this.client.pullWorkspaceDiagnostics(identifier, previous, this.options.workspaceTimeoutMs);
      } catch (e) {
        failures.push(`[${identifier}]: ${e instanceof Error ? e.message : String(e)}`);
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
    if (failures.length > 0) {
      const message = `Workspace diagnostics pull failed: ${failures.join("; ")}`;
      log("warn", "workspace diagnostic pull failed", { message });
      throw new PullFailedError(message);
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
    // Open documents are owned by document pulls once they have been pulled at least once;
    // until then the workspace results remain the best available answer.
    const useDocument = this.client.isOpen(uri) && this.documentResults.has(uri);
    const source = useDocument ? this.documentResults : this.workspaceResults;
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
