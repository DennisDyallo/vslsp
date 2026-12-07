import { existsSync } from "fs";
import { resolve } from "path";
import type { SymbolResult, UsageLocation } from "../core/types";

export interface QueryOptions {
  port: number;
  file?: string;
  summary: boolean;
  /** Pull-mode daemons: wait for in-flight analysis before snapshotting (server-side). */
  fresh?: boolean;
  timeoutMs?: number;
}

export interface QueryResult {
  data: any;
  clean: boolean;
}

export interface NotifyOptions {
  port: number;
  file: string;
  content?: string;
  /** Pull-mode daemons: also re-analyze the whole workspace in the background (default true). */
  workspace?: boolean;
}

export interface NotifyResult {
  ok: boolean;
  action: string;
  path: string;
}

export interface StatusResult {
  solution: string;
  ready: boolean;
  phase?: "loading" | "ready" | "failed";
  error?: string;
  elapsedMs?: number;
  /** "pull" daemons report in-flight analysis via `pending`; "push" daemons only via updateCount. */
  diagnosticsMode?: "push" | "pull" | null;
  pending?: number;
  lastAnalysisError?: string;
  updateCount: number;
  lastUpdate: string;
}

function connectionError(port: number): never {
  const err = new Error(
    `Cannot connect to vslsp daemon at 127.0.0.1:${port}. ` +
    "Is the daemon running? Start it with: vslsp serve --solution <path.sln>"
  );
  (err as any).code = "DAEMON_NOT_RUNNING";
  throw err;
}

function isConnectionError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.message.includes("ECONNREFUSED") ||
    err.message.includes("ConnectionRefused") ||
    (err as any).code === "ConnectionRefused";
}

export async function query(options: QueryOptions): Promise<QueryResult> {
  const baseUrl = `http://127.0.0.1:${options.port}`;

  try {
    const params = new URLSearchParams();
    if (!options.summary && options.file) params.set("file", options.file);
    if (options.fresh) {
      params.set("fresh", "1");
      if (options.timeoutMs) params.set("timeout_ms", String(options.timeoutMs));
    }
    const endpoint = options.summary ? "/diagnostics/summary" : "/diagnostics";
    const qs = params.toString();

    const response = await fetch(`${baseUrl}${endpoint}${qs ? `?${qs}` : ""}`);

    if (!response.ok) {
      const error = await response.json() as { error: string };
      throw new Error(error.error || `HTTP ${response.status}`);
    }

    const data = await response.json() as { clean?: boolean };
    const clean = options.summary || !("clean" in data) || data.clean === true;

    return { data, clean };
  } catch (err) {
    if (isConnectionError(err)) connectionError(options.port);
    throw err;
  }
}

export async function status(port: number): Promise<StatusResult> {
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const response = await fetch(`${baseUrl}/status`);

    if (!response.ok) {
      const error = await response.json() as { error: string };
      throw new Error(error.error || `HTTP ${response.status}`);
    }

    return await response.json() as StatusResult;
  } catch (err) {
    if (isConnectionError(err)) connectionError(port);
    throw err;
  }
}

export async function stop(port: number): Promise<void> {
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fetch(`${baseUrl}/stop`, { method: "POST" });
  } catch (err) {
    if (isConnectionError(err)) connectionError(port);
    // Ignore other errors — process may exit before response arrives
  }
}

export async function notify(options: NotifyOptions): Promise<NotifyResult> {
  const baseUrl = `http://127.0.0.1:${options.port}`;
  const filePath = resolve(options.file);

  try {
    let endpoint: string;
    let body: object;

    if (options.content !== undefined) {
      // Send content change (didChange)
      endpoint = "/file-content";
      body = { path: filePath, content: options.content, workspace: options.workspace };
    } else {
      // File saved on disk (didSave)
      if (!existsSync(filePath)) {
        throw new Error(`File not found: ${filePath}`);
      }
      endpoint = "/file-changed";
      body = { path: filePath, workspace: options.workspace };
    }

    const response = await fetch(`${baseUrl}${endpoint}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const error = await response.json() as { error: string };
      throw new Error(error.error || `HTTP ${response.status}`);
    }

    return await response.json() as NotifyResult;
  } catch (err) {
    if (isConnectionError(err)) connectionError(options.port);
    throw err;
  }
}

/** Transactional dry run on the daemon (push or pull mode). */
export async function verifyRemote(
  port: number,
  changes: Array<{ file: string; content: string }>,
  opts: { timeoutMs?: number; settleMs?: number } = {},
): Promise<any> {
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const response = await fetch(`${baseUrl}/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        changes: changes.map((c) => ({ path: resolve(c.file), content: c.content })),
        timeout_ms: opts.timeoutMs,
        settle_ms: opts.settleMs,
      }),
    });
    const data = await response.json() as any;
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    return data;
  } catch (err) {
    if (isConnectionError(err)) connectionError(port);
    throw err;
  }
}

// ── Symbol search & references ───────────────────────────────────────────

export interface FindSymbolResult {
  symbols: SymbolResult[];
  count: number;
}

export async function findSymbol(port: number, query: string, kind?: string, limit?: number): Promise<FindSymbolResult> {
  const baseUrl = `http://127.0.0.1:${port}`;
  const params = new URLSearchParams({ query });
  if (kind) params.set("kind", kind);
  if (limit) params.set("limit", String(limit));

  try {
    const response = await fetch(`${baseUrl}/symbol?${params}`);
    if (!response.ok) {
      const error = await response.json() as { error: string };
      throw new Error(error.error || `HTTP ${response.status}`);
    }
    return await response.json() as FindSymbolResult;
  } catch (err) {
    if (isConnectionError(err)) connectionError(port);
    throw err;
  }
}

export interface FindUsagesResult {
  definition?: UsageLocation;
  usages: UsageLocation[];
  count: number;
}

export async function findUsages(port: number, file: string, line: number, column: number): Promise<FindUsagesResult> {
  const baseUrl = `http://127.0.0.1:${port}`;
  const params = new URLSearchParams({
    file,
    line: String(line),
    column: String(column),
  });

  try {
    const response = await fetch(`${baseUrl}/references?${params}`);
    if (!response.ok) {
      const error = await response.json() as { error: string };
      throw new Error(error.error || `HTTP ${response.status}`);
    }
    return await response.json() as FindUsagesResult;
  } catch (err) {
    if (isConnectionError(err)) connectionError(port);
    throw err;
  }
}

export interface ReadSymbolOptions {
  query?: string;
  file?: string;
  line?: number;
  column?: number;
  maxLines?: number;
}

export async function readSymbolRemote(port: number, options: ReadSymbolOptions): Promise<any> {
  const baseUrl = `http://127.0.0.1:${port}`;
  const params = new URLSearchParams();
  if (options.query) params.set("query", options.query);
  if (options.file) params.set("file", resolve(options.file));
  if (options.line) params.set("line", String(options.line));
  if (options.column) params.set("column", String(options.column));
  if (options.maxLines) params.set("max_lines", String(options.maxLines));

  try {
    const response = await fetch(`${baseUrl}/symbol-source?${params}`);
    const data = await response.json() as any;
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    return data;
  } catch (err) {
    if (isConnectionError(err)) connectionError(port);
    throw err;
  }
}
