import { existsSync } from "fs";
import { dirname } from "path";
import { Glob } from "bun";
import { LSPClient } from "../core/lsp-client";
import type { LanguageConfig } from "../core/language";
import type { DiagnosticsStore } from "./store";
import { PullDiagnosticsCoordinator, pushDriver, type DiagnosticsDriver } from "./pull";

export interface LanguageSession {
  client: LSPClient;
  driver: DiagnosticsDriver;
}

export interface SessionOptions {
  /** Max wait for the workspace to load and the first full diagnostics pass. */
  readyTimeoutMs: number;
}

const PUSH_MAX_INITIAL_WAIT_MS = 60_000;
const MAX_BOOTSTRAP_FILES = 50;
const BOOTSTRAP_EXCLUDED_SEGMENTS = new Set(["node_modules", "target", ".git", "dist"]);

/**
 * Start a language server for `manifestPath`, load the workspace, and populate `store`
 * with the initial diagnostics. Resolves when diagnostics are trustworthy; the caller
 * decides when to markReady() and stop().
 */
export async function startLanguageSession(
  config: LanguageConfig,
  manifestPath: string,
  store: DiagnosticsStore,
  options: SessionOptions,
): Promise<LanguageSession> {
  const serverBinary = config.resolveServerBinary();
  if (!existsSync(serverBinary) && !existsSync(serverBinary + ".exe")) {
    throw new Error(`LSP server binary not found at: ${serverBinary}\nLanguage: ${config.language}`);
  }
  console.error(`[vslsp] LSP server: ${serverBinary}`);

  const client = new LSPClient({
    manifestPath,
    serverBinary,
    serverArgs: config.serverArgs(manifestPath),
    languageId: config.languageId,
    rootUri: config.rootUri(manifestPath),
    timeout: 0,
    quietPeriod: 0,
    diagnosticsMode: config.diagnosticsMode,
    ...(config.serverEnv ? { serverEnv: config.serverEnv() } : {}),
    ...(config.configuration ? { configuration: config.configuration } : {}),
    ...(config.initializationOptions
      ? { initializationOptions: config.initializationOptions(manifestPath) }
      : {}),
  });

  if (config.diagnosticsMode === "pull") {
    return startPullSession(client, config, manifestPath, store, options);
  }

  client.onDiagnostics((params) => store.handleDiagnostics(params));
  const crashed = new Promise<never>((_, reject) => client.onExit((reason) => reject(new Error(reason))));
  crashed.catch(() => {});
  await client.start();
  try {
    await Promise.race([
      (async () => {
        await bootstrapPushWorkspace(client, config, manifestPath);
        await waitForPushQuiet(config, store);
      })(),
      crashed,
    ]);
  } catch (e) {
    await client.stop();
    throw e;
  }
  return { client, driver: pushDriver };
}

async function startPullSession(
  client: LSPClient,
  config: LanguageConfig,
  manifestPath: string,
  store: DiagnosticsStore,
  options: SessionOptions,
): Promise<LanguageSession> {
  const coordinator = new PullDiagnosticsCoordinator(client, store, {
    documentIdentifiers: config.pull?.documentIdentifiers ?? [],
    workspaceIdentifiers: config.pull?.workspaceIdentifiers ?? [],
    workspaceTimeoutMs: options.readyTimeoutMs,
  });

  let loaded: Promise<void> = Promise.resolve();
  if (config.readyNotification) {
    const notification = config.readyNotification;
    loaded = new Promise<void>((resolve) => client.onServerNotification(notification, () => resolve()));
  }
  // Keep the server's own error reports: they explain an empty or failed workspace load.
  const serverErrors: string[] = [];
  client.onServerNotification("window/logMessage", (p: any) => {
    if (p?.type === 1) serverErrors.push(String(p.message).split("\n")[0]!.slice(0, 300));
  });
  client.onServerNotification("window/_roslyn_showToast", (p: any) => {
    if (p?.message) serverErrors.push(String(p.message).slice(0, 300));
  });

  // A crash while loading must fail startup, not wait for a notification that never comes.
  const crashed = new Promise<never>((_, reject) => client.onExit((reason) => reject(new Error(reason))));
  crashed.catch(() => {});
  client.onDiagnosticRefresh(() => {
    coordinator.refreshDocuments(client.openUris()).catch(() => {});
    coordinator.refreshWorkspace().catch(() => {});
  });

  await client.start();
  if (config.openNotification) {
    const { method, params } = config.openNotification(manifestPath);
    await client.sendNotification(method, params);
  }

  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timedOut = await Promise.race([
      loaded.then(() => false),
      crashed,
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), options.readyTimeoutMs); }),
    ]);
    if (timedOut) {
      throw new Error(
        `Timed out after ${options.readyTimeoutMs}ms waiting for ${config.language} workspace to load ` +
        `(${config.readyNotification}). Increase the timeout for very large solutions.`
      );
    }
    console.error(`[vslsp] Workspace loaded in ${Date.now() - started}ms; collecting diagnostics...`);

    await Promise.race([coordinator.refreshWorkspace(), crashed]);
    if (coordinator.workspaceDocumentCount() === 0) {
      // "Loaded" with nothing in it: reporting clean here would be a lie.
      const details = serverErrors.length > 0 ? ` Server reported: ${serverErrors.slice(-5).join(" | ")}` : "";
      throw new Error(
        `The ${config.language} language server loaded no source files from ${manifestPath}. ` +
        `Check that the .NET SDK it needs is installed and on PATH (or DOTNET_ROOT is set) and that ` +
        `\`dotnet build\` works for this solution.${details}`
      );
    }
  } catch (e) {
    await client.stop();
    throw e;
  } finally {
    clearTimeout(timer);
  }
  console.error(`[vslsp] Initial diagnostics collected in ${Date.now() - started}ms`);
  return { client, driver: coordinator };
}

/** tsserver and rust-analyzer only analyze opened files; open a sample so workspace/symbol works. */
async function bootstrapPushWorkspace(client: LSPClient, config: LanguageConfig, manifestPath: string): Promise<void> {
  if (config.language !== "typescript" && config.language !== "rust") return;
  const rootDir = dirname(manifestPath);
  const patterns = config.language === "typescript" ? ["**/*.ts", "**/*.tsx"] : ["**/*.rs"];

  let opened = 0;
  for (const pattern of patterns) {
    const glob = new Glob(pattern);
    for (const match of glob.scanSync({ cwd: rootDir, absolute: true })) {
      if (match.split("/").some((seg) => BOOTSTRAP_EXCLUDED_SEGMENTS.has(seg))) continue;
      if (opened >= MAX_BOOTSTRAP_FILES) break;
      try {
        await client.didOpen(match);
        opened++;
      } catch (e) {
        console.error(`[vslsp] Bootstrap didOpen error for ${match}: ${e}`);
      }
    }
    if (opened >= MAX_BOOTSTRAP_FILES) break;
  }
  console.error(`[vslsp] Bootstrapped ${opened} files for ${config.language} workspace`);
}

/** Push servers give no completion signal: wait for a quiet period after a minimum wait. */
function waitForPushQuiet(config: LanguageConfig, store: DiagnosticsStore): Promise<void> {
  const startTime = Date.now();
  return new Promise<void>((resolve) => {
    const check = setInterval(() => {
      const elapsed = Date.now() - startTime;
      const sinceUpdate = Date.now() - store.getLastUpdate();
      if ((elapsed >= config.minWaitMs && sinceUpdate >= config.quietPeriodMs) || elapsed >= PUSH_MAX_INITIAL_WAIT_MS) {
        clearInterval(check);
        resolve();
      }
    }, 500);
  });
}
