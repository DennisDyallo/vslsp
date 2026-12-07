import type { DiagnosticsResult } from "../core/types";
import { calculateSummary, matchFilePath } from "../core/types";
import type { Mutex } from "../core/mutex";
import type { DiagnosticsStore } from "./store";
import type { PullDiagnosticsCoordinator } from "./pull";

/** The slice of LSPClient a verify transaction needs. */
export interface VerifyClient {
  isOpen(uri: string): boolean;
  getOpenText(uri: string): string | undefined;
  didChange(uri: string, content: string): Promise<void>;
  didClose(uri: string): Promise<void>;
}

/** How diagnostics are brought up to date inside a dry run — differs for pull vs push servers. */
export interface VerifyAnalyzer {
  /** Called before any edit; returns whether background analysis overlapped the dry run. */
  begin(): () => boolean;
  /** Diagnostics for `paths` are current for the applied edits when this resolves. */
  analyze(paths: string[], timeoutMs: number): Promise<void>;
  /** Documents are back in their prior state; reconcile the store. */
  restored(reopened: string[], closed: string[], overlapped: boolean): Promise<void>;
}

export interface VerifyChange {
  path: string;
  content: string;
}

export interface VerifyResult extends DiagnosticsResult {
  verified_files: string[];
  reverted: boolean;
  revert_errors?: string[];
}

/** Pull servers: exact per-file analysis; workspace cache stays valid unless a pass overlapped. */
export function pullAnalyzer(coordinator: PullDiagnosticsCoordinator): VerifyAnalyzer {
  return {
    begin() {
      const busyAtStart = coordinator.workspaceBusy();
      const epoch = coordinator.workspaceEpoch();
      return () => busyAtStart || coordinator.workspaceEpoch() !== epoch;
    },
    analyze: (paths) => coordinator.afterChange(paths, { workspace: false }),
    async restored(reopened, closed, overlapped) {
      for (const path of closed) coordinator.documentClosed(path, { refresh: false });
      if (reopened.length > 0) await coordinator.afterChange(reopened, { workspace: false });
      // A workspace pass that ran during the dry run saw the proposed edits in other files.
      if (overlapped) coordinator.refreshWorkspace().catch(() => {});
    },
  };
}

/** Push servers publish asynchronously: wait until the store stops changing. */
export function pushAnalyzer(store: DiagnosticsStore, settleMs: number): VerifyAnalyzer {
  const settle = async (timeoutMs: number) => {
    const start = store.getUpdateCount();
    const deadline = Date.now() + timeoutMs;
    let last = start;
    let lastChange = Date.now();
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      const count = store.getUpdateCount();
      if (count !== last) { last = count; lastChange = Date.now(); }
      if (last !== start && Date.now() - lastChange >= settleMs) return;
    }
  };
  return {
    begin: () => () => false,
    analyze: (_paths, timeoutMs) => settle(timeoutMs),
    restored: () => settle(Math.max(settleMs * 2, 1000)),
  };
}

/**
 * Dry-run compile: apply every change in memory, analyze the complete proposed snapshot, then
 * restore each document to exactly its prior state (open with its previous text, or closed).
 * Runs under the daemon-wide lock so no other edit, file-watcher event or fresh read interleaves.
 */
export function verifyChanges(
  lock: Mutex,
  client: VerifyClient,
  analyzer: VerifyAnalyzer,
  store: DiagnosticsStore,
  changes: VerifyChange[],
  timeoutMs: number = 30_000,
): Promise<VerifyResult> {
  return lock.run(() => runVerify(client, analyzer, store, changes, timeoutMs));
}

async function runVerify(
  client: VerifyClient,
  analyzer: VerifyAnalyzer,
  store: DiagnosticsStore,
  changes: VerifyChange[],
  timeoutMs: number,
): Promise<VerifyResult> {
  // Last change wins for duplicate paths
  const byPath = new Map(changes.map((c) => [c.path, c.content]));
  const paths = Array.from(byPath.keys());
  const originals = paths.map((path) => ({
    path,
    wasOpen: client.isOpen(path),
    text: client.getOpenText(path),
  }));
  const overlapped = analyzer.begin();

  let result: DiagnosticsResult | undefined;
  let failure: unknown;
  try {
    for (const [path, content] of byPath) await client.didChange(path, content);
    await analyzer.analyze(paths, timeoutMs);
    result = snapshot(store, paths);
  } catch (e) {
    failure = e;
  }

  const revertErrors: string[] = [];
  const reopened: string[] = [];
  const closed: string[] = [];
  for (const original of originals) {
    try {
      if (original.wasOpen && original.text !== undefined) {
        await client.didChange(original.path, original.text);
        reopened.push(original.path);
      } else {
        await client.didClose(original.path);
        closed.push(original.path);
      }
    } catch (e) {
      revertErrors.push(`${original.path}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  try {
    await analyzer.restored(reopened, closed, overlapped());
  } catch (e) {
    revertErrors.push(`re-analysis after revert: ${e instanceof Error ? e.message : String(e)}`);
  }

  if (failure) {
    const message = failure instanceof Error ? failure.message : String(failure);
    throw new Error(
      revertErrors.length > 0 ? `${message}; rollback also failed: ${revertErrors.join("; ")}` : message
    );
  }
  return {
    ...result!,
    verified_files: paths,
    reverted: revertErrors.length === 0,
    ...(revertErrors.length > 0 ? { revert_errors: revertErrors } : {}),
  };
}

function snapshot(store: DiagnosticsStore, paths: string[]): DiagnosticsResult {
  const all = store.getAll();
  const files = all.files.filter((f) => paths.some((p) => matchFilePath(f.path, p)));
  const summary = calculateSummary(files);
  return { ...all, files, summary, clean: summary.errors === 0 };
}
