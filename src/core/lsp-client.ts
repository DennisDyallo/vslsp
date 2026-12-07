import { spawn, type ChildProcess } from "child_process";
import {
  CancellationTokenSource,
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
  type MessageConnection,
} from "vscode-jsonrpc/node";
import {
  type Diagnostic,
  type InitializeParams,
  type PublishDiagnosticsParams,
} from "vscode-languageserver-protocol";
import type { LSPClientOptions } from "./types";
import { resolveLanguageId } from "./language";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";

/** A dynamically registered pull-diagnostics provider (LSP 3.17 textDocument/diagnostic). */
export interface DiagnosticRegistration {
  identifier?: string;
  workspaceDiagnostics: boolean;
}

/** One entry of a workspace/diagnostic response. */
export interface WorkspaceDiagnosticItem {
  uri: string;
  kind: "full" | "unchanged";
  resultId?: string;
  items: Diagnostic[];
}

interface OpenDocument {
  version: number;
  text: string;
}

const TEXT_DOCUMENT_SYNC_FULL = 1;

function toFileUri(uriOrPath: string): string {
  return uriOrPath.startsWith("file://") ? uriOrPath : `file://${uriOrPath}`;
}

function toPath(uriOrPath: string): string {
  return uriOrPath.startsWith("file://") ? fileURLToPath(uriOrPath) : uriOrPath;
}

/** Range covering the whole of `text`, in LSP (UTF-16) coordinates. LSP line breaks: \r\n, \r, \n. */
export function fullDocumentRange(text: string) {
  const lines = text.split(/\r\n|\r|\n/);
  const last = lines[lines.length - 1] ?? "";
  return {
    start: { line: 0, character: 0 },
    end: { line: lines.length - 1, character: last.length },
  };
}

export class LSPClient {
  private process: ChildProcess | null = null;
  private connection: MessageConnection | null = null;
  private diagnosticsHandler: ((params: PublishDiagnosticsParams) => void) | null = null;
  private documents: Map<string, OpenDocument> = new Map();
  private registrations: Map<string, { method: string; registerOptions: any }> = new Map();
  private notificationHandlers: Map<string, Array<(params: any) => void>> = new Map();
  private refreshHandler: (() => void) | null = null;
  private exitHandlers: Array<(reason: string) => void> = [];
  private exited: string | null = null;
  private changeSyncKind: number = TEXT_DOCUMENT_SYNC_FULL;
  private _isReady: boolean = false;
  private readyPromise: Promise<void> | null = null;
  private readyResolve: (() => void) | null = null;
  private readyReject: ((err: Error) => void) | null = null;

  constructor(private options: LSPClientOptions) {}

  get isReady(): boolean {
    return this._isReady;
  }

  async waitUntilReady(): Promise<void> {
    if (this._isReady) return;
    if (this.readyPromise) return this.readyPromise;
    return Promise.resolve();
  }

  async start(): Promise<void> {
    const args = this.options.serverArgs;

    this.readyPromise = new Promise((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });

    // Explicitly pass process.env — Bun compiled binaries do not always propagate
    // the full environment to grandchild processes via child_process.spawn without it.
    this.process = spawn(this.options.serverBinary, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: this.options.serverEnv ?? process.env,
    });

    if (!this.process.stdin || !this.process.stdout) {
      throw new Error("Failed to create LSP server process streams");
    }

    this.process.stderr?.on("data", (data) => {
      const text = data.toString().trim();
      if (text) console.error(`[LSP/stderr] ${text}`);
    });

    let spawnReject!: (err: Error) => void;
    const spawnFailed = new Promise<never>((_, reject) => {
      spawnReject = reject;
    });

    this.process.on("error", (err) => {
      console.error(`[LSP] LSP server process error: ${err.message}`);
      this._isReady = false;
      const error = new Error(`LSP server process error: ${err.message}`);
      this.readyReject?.(error);
      spawnReject(error);
    });

    this.process.on("exit", (code, signal) => {
      console.error(`[LSP] LSP server process exited (code=${code}, signal=${signal})`);
      this._isReady = false;
      this.connection?.dispose();
      this.connection = null;
      this.process = null;
      this.exited = `language server exited (code=${code}, signal=${signal})`;
      for (const handler of this.exitHandlers) handler(this.exited);
    });

    this.connection = createMessageConnection(
      new StreamMessageReader(this.process.stdout),
      new StreamMessageWriter(this.process.stdin)
    );

    this.registerServerHandlers(this.connection);
    this.connection.listen();

    // Race initialize() against spawn error — if the LSP server fails to start,
    // spawnFailed rejects immediately and we propagate the error instead of
    // sending requests on dead streams (which would crash the MCP server).
    const initPromise = this.initialize();
    await Promise.race([initPromise, spawnFailed]);
    // Suppress the eventual rejection of initPromise if spawnFailed won the race
    initPromise.catch(() => {});
    // Suppress the rejection of spawnFailed if initPromise won the race
    spawnFailed.catch(() => {});
  }

  /** Handlers for server→client traffic. Unanswered server requests stall some servers (Roslyn). */
  private registerServerHandlers(connection: MessageConnection): void {
    connection.onNotification("textDocument/publishDiagnostics", (params: PublishDiagnosticsParams) => {
      this.diagnosticsHandler?.(params);
    });

    connection.onRequest("client/registerCapability", (params: any) => {
      for (const r of params?.registrations ?? []) {
        this.registrations.set(r.id, { method: r.method, registerOptions: r.registerOptions ?? {} });
      }
      return null;
    });
    connection.onRequest("client/unregisterCapability", (params: any) => {
      for (const r of params?.unregisterations ?? params?.unregistrations ?? []) {
        this.registrations.delete(r.id);
      }
      return null;
    });
    connection.onRequest("workspace/configuration", (params: any) =>
      (params?.items ?? []).map((item: any) => this.options.configuration?.(item.section ?? "") ?? null)
    );
    connection.onRequest("workspace/diagnostic/refresh", () => {
      this.refreshHandler?.();
      return null;
    });
    connection.onRequest("window/workDoneProgress/create", () => null);
    // Anything else (custom server requests, e.g. Roslyn's razor/* or _roslyn_*) gets a null reply.
    connection.onRequest((_method: string) => null);

    connection.onNotification((method: string, params: any) => {
      for (const handler of this.notificationHandlers.get(method) ?? []) handler(params);
    });
  }

  markReady(): void {
    this._isReady = true;
    this.readyResolve?.();
  }

  private async initialize(): Promise<void> {
    if (!this.connection) throw new Error("Connection not established");

    const pull = this.options.diagnosticsMode === "pull";
    const initParams: InitializeParams = {
      processId: process.pid,
      rootUri: this.options.rootUri,
      capabilities: {
        textDocument: {
          publishDiagnostics: {
            relatedInformation: true,
            versionSupport: false,
            tagSupport: { valueSet: [1, 2] },
            codeDescriptionSupport: true,
            dataSupport: true,
          },
          synchronization: { didSave: true, dynamicRegistration: false },
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          ...(pull ? { diagnostic: { dynamicRegistration: true, relatedDocumentSupport: false } } : {}),
        },
        workspace: {
          workspaceFolders: true,
          ...(pull ? { configuration: true, diagnostic: { refreshSupport: true } } : {}),
        },
        ...(pull ? { window: { workDoneProgress: true } } : {}),
      },
      workspaceFolders: pull ? [{ uri: this.options.rootUri, name: "root" }] : null,
      ...(this.options.initializationOptions
        ? { initializationOptions: this.options.initializationOptions }
        : {}),
    };

    const result: any = await this.connection.sendRequest("initialize", initParams);
    const sync = result?.capabilities?.textDocumentSync;
    this.changeSyncKind = typeof sync === "number" ? sync : (sync?.change ?? TEXT_DOCUMENT_SYNC_FULL);
    await this.connection.sendNotification("initialized", {});
  }

  onDiagnostics(handler: (params: PublishDiagnosticsParams) => void): void {
    this.diagnosticsHandler = handler;
  }

  /** Subscribe to an arbitrary server notification (e.g. workspace/projectInitializationComplete). */
  onServerNotification(method: string, handler: (params: any) => void): void {
    const handlers = this.notificationHandlers.get(method) ?? [];
    handlers.push(handler);
    this.notificationHandlers.set(method, handlers);
  }

  /** Called once if the server process exits (crash or after stop()). */
  onExit(handler: (reason: string) => void): void {
    if (this.exited) handler(this.exited);
    else this.exitHandlers.push(handler);
  }

  /** Called when the server asks the client to re-pull diagnostics. */
  onDiagnosticRefresh(handler: () => void): void {
    this.refreshHandler = handler;
  }

  async sendNotification(method: string, params: unknown): Promise<void> {
    if (!this.connection) throw new Error("Connection not established");
    await this.connection.sendNotification(method, params);
  }

  getDiagnosticRegistrations(): DiagnosticRegistration[] {
    return Array.from(this.registrations.values())
      .filter((r) => r.method === "textDocument/diagnostic")
      .map((r) => ({
        identifier: r.registerOptions.identifier,
        workspaceDiagnostics: r.registerOptions.workspaceDiagnostics === true,
      }));
  }

  isOpen(uri: string): boolean {
    return this.documents.has(toFileUri(uri));
  }

  /** In-memory text of an open document, or undefined if it isn't open. */
  getOpenText(uri: string): string | undefined {
    return this.documents.get(toFileUri(uri))?.text;
  }

  openUris(): string[] {
    return Array.from(this.documents.keys());
  }

  // Text document sync methods for daemon mode
  async didOpen(uri: string, content?: string): Promise<void> {
    if (!this.connection) throw new Error("Connection not established");

    const fileUri = toFileUri(uri);
    if (this.documents.has(fileUri)) return; // Already open

    const text = content ?? readFileSync(toPath(uri), "utf-8");

    console.error(`[LSP] didOpen: ${fileUri} (${text.length} chars)`);
    this.documents.set(fileUri, { version: 1, text });
    await this.connection.sendNotification("textDocument/didOpen", {
      textDocument: {
        uri: fileUri,
        languageId: resolveLanguageId(this.options.languageId, fileUri),
        version: 1,
        text,
      },
    });
  }

  async didChange(uri: string, content: string): Promise<void> {
    if (!this.connection) throw new Error("Connection not established");

    const fileUri = toFileUri(uri);

    // Auto-open if not already open, then send the change on top
    if (!this.documents.has(fileUri)) {
      await this.didOpen(uri, content);
    }

    const doc = this.documents.get(fileUri)!;
    const version = doc.version + 1;
    // Servers that only accept incremental sync (Roslyn) reject range-less changes,
    // so replace the whole document via an explicit range when the server is incremental.
    const change = this.changeSyncKind === TEXT_DOCUMENT_SYNC_FULL
      ? { text: content }
      : { range: fullDocumentRange(doc.text), text: content };
    this.documents.set(fileUri, { version, text: content });

    console.error(`[LSP] didChange: ${fileUri} v${version} (${content.length} chars)`);
    await this.connection.sendNotification("textDocument/didChange", {
      textDocument: { uri: fileUri, version },
      contentChanges: [change],
    });
  }

  async didSave(uri: string): Promise<void> {
    if (!this.connection) throw new Error("Connection not established");

    const fileUri = toFileUri(uri);
    const text = readFileSync(toPath(uri), "utf-8");

    // Delegate to didChange — handles didOpen if needed + sends content update
    await this.didChange(uri, text);

    await this.connection.sendNotification("textDocument/didSave", {
      textDocument: { uri: fileUri },
      text,
    });
  }

  async didClose(uri: string): Promise<void> {
    if (!this.connection) throw new Error("Connection not established");

    const fileUri = toFileUri(uri);
    if (!this.documents.has(fileUri)) return;

    this.documents.delete(fileUri);
    await this.connection.sendNotification("textDocument/didClose", {
      textDocument: { uri: fileUri },
    });
  }

  /** Pull diagnostics for one document (LSP 3.17). Opens the document from disk if needed. */
  async pullDocumentDiagnostics(uri: string, identifier?: string, timeoutMs: number = 60_000): Promise<Diagnostic[]> {
    if (!this.connection) throw new Error("Connection not established");
    const fileUri = toFileUri(uri);
    await this.didOpen(fileUri);
    const report: any = await this.requestWithDeadline("textDocument/diagnostic", {
      textDocument: { uri: fileUri },
      ...(identifier ? { identifier } : {}),
    }, timeoutMs);
    return report?.kind === "full" ? (report.items ?? []) : [];
  }

  /** sendRequest with cancellation + a hard local deadline (servers may ignore cancellation). */
  private async requestWithDeadline(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    if (!this.connection) throw new Error("Connection not established");
    const cts = new CancellationTokenSource();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        cts.cancel();
        reject(new Error(`${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    try {
      return await Promise.race([this.connection.sendRequest(method, params, cts.token), deadline]);
    } finally {
      clearTimeout(timer);
      cts.dispose();
    }
  }

  /**
   * Run `fn` with the document open. Pull mode: if it wasn't open before, close it afterwards so
   * navigation doesn't change which diagnostics pass owns the file. Push mode keeps it open —
   * push servers clear a file's published diagnostics when it closes.
   */
  private async withDocument<T>(uri: string, fn: (fileUri: string) => Promise<T>): Promise<T> {
    const fileUri = toFileUri(uri);
    const transient = !this.documents.has(fileUri) && this.options.diagnosticsMode === "pull";
    await this.didOpen(fileUri);
    try {
      return await fn(fileUri);
    } finally {
      if (transient) await this.didClose(fileUri).catch(() => {});
    }
  }

  /** Pull diagnostics for the whole workspace (LSP 3.17). */
  async pullWorkspaceDiagnostics(
    identifier: string | undefined,
    previousResultIds: Array<{ uri: string; value: string }>,
    timeoutMs: number,
  ): Promise<WorkspaceDiagnosticItem[]> {
    if (!this.connection) throw new Error("Connection not established");
    const report: any = await this.requestWithDeadline(
      "workspace/diagnostic",
      { ...(identifier ? { identifier } : {}), previousResultIds },
      timeoutMs,
    );
    return (report?.items ?? []).map((item: any) => ({
      uri: item.uri,
      kind: item.kind === "unchanged" ? "unchanged" : "full",
      resultId: item.resultId,
      items: item.items ?? [],
    }));
  }

  /**
   * Hierarchical document symbols (full declaration ranges) plus the exact text they refer to.
   * Opens the document only for the duration of the request.
   */
  async documentSymbols(uri: string): Promise<{ symbols: any[]; text: string }> {
    return this.withDocument(uri, async (fileUri) => {
      const text = this.documents.get(fileUri)!.text;
      const result = await this.requestWithDeadline("textDocument/documentSymbol", {
        textDocument: { uri: fileUri },
      }, 30_000);
      return { symbols: (result as any[]) ?? [], text };
    });
  }

  async workspaceSymbol(query: string): Promise<any[]> {
    if (!this.connection) throw new Error("Connection not established");
    const result = await this.connection.sendRequest("workspace/symbol", { query });
    return (result as any[]) ?? [];
  }

  async references(uri: string, line: number, column: number): Promise<any[]> {
    // Servers require the document to be open for references
    return this.withDocument(uri, async (fileUri) => {
      const result = await this.requestWithDeadline("textDocument/references", {
        textDocument: { uri: fileUri },
        position: { line: line - 1, character: column - 1 }, // LSP is 0-indexed
        context: { includeDeclaration: true },
      }, 60_000);
      return (result as any[]) ?? [];
    });
  }

  async stop(): Promise<void> {
    if (this.connection) {
      try {
        await this.connection.sendRequest("shutdown");
        await this.connection.sendNotification("exit");
      } catch {
        // Ignore errors during shutdown
      }
      this.connection.dispose();
      this.connection = null;
    }

    if (this.process) {
      this.process.kill("SIGTERM");
      this.process = null;
    }
  }
}
