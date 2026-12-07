import type { DiagnosticsResult } from "../core/types";
import { calculateSummary, matchFilePath } from "../core/types";
import type { DiagnosticsStore } from "./store";
import type { PullDiagnosticsCoordinator } from "./pull";

/** The slice of LSPClient a verify transaction needs. */
export interface VerifyClient {
  isOpen(uri: string): boolean;
  getOpenText(uri: string): string | undefined;
  didChange(uri: string, content: string): Promise<void>;
  didClose(uri: string): Promise<void>;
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

let queue: Promise<unknown> = Promise.resolve();

/**
 * Dry-run compile: apply every change in memory, pull diagnostics for all changed files against
 * that complete snapshot, then restore each document to exactly its prior state (open with its
 * previous text, or closed). Serialized: concurrent verifications would see each other's edits.
 */
export function verifyChanges(
  client: VerifyClient,
  coordinator: PullDiagnosticsCoordinator,
  store: DiagnosticsStore,
  changes: VerifyChange[],
): Promise<VerifyResult> {
  const run = queue.then(() => runVerify(client, coordinator, store, changes));
  queue = run.catch(() => {});
  return run;
}

async function runVerify(
  client: VerifyClient,
  coordinator: PullDiagnosticsCoordinator,
  store: DiagnosticsStore,
  changes: VerifyChange[],
): Promise<VerifyResult> {
  // Last change wins for duplicate paths
  const byPath = new Map(changes.map((c) => [c.path, c.content]));
  const paths = Array.from(byPath.keys());
  const originals = paths.map((path) => ({
    path,
    wasOpen: client.isOpen(path),
    text: client.getOpenText(path),
  }));
  const epochBefore = coordinator.workspaceEpoch();

  let result: DiagnosticsResult | undefined;
  let failure: unknown;
  try {
    for (const [path, content] of byPath) await client.didChange(path, content);
    await coordinator.afterChange(paths, { workspace: false });
    result = snapshot(store, paths);
  } catch (e) {
    failure = e;
  }

  const revertErrors: string[] = [];
  const reopened: string[] = [];
  for (const original of originals) {
    try {
      if (original.wasOpen && original.text !== undefined) {
        await client.didChange(original.path, original.text);
        reopened.push(original.path);
      } else {
        await client.didClose(original.path);
        coordinator.documentClosed(original.path);
      }
    } catch (e) {
      revertErrors.push(`${original.path}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (reopened.length > 0) {
    await coordinator.afterChange(reopened, { workspace: false }).catch((e) => {
      revertErrors.push(`re-analysis after revert: ${e instanceof Error ? e.message : String(e)}`);
    });
  }
  // A workspace pass that ran during the dry run saw the proposed edits in other files' results.
  if (coordinator.workspaceEpoch() !== epochBefore) {
    coordinator.refreshWorkspace().catch(() => {});
  }

  if (failure) throw failure;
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
