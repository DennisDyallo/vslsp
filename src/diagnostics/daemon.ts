import { existsSync, watch, statSync, readdirSync } from "fs";
import { resolve, dirname, join, basename } from "path";
import { DiagnosticsStore } from "./store";
import { createHttpServer, type DaemonState } from "./http";
import { startLanguageSession, type LanguageSession } from "./session";
import { Mutex } from "../core/mutex";
import { type DaemonLanguage, getLanguageConfig } from "../core/language";

// Large solutions (restore + design-time build) can take minutes on a cold start.
const DAEMON_READY_TIMEOUT_MS = 10 * 60_000;
const FAILED_LINGER_MS = 60_000;
const WATCH_IGNORED_SEGMENTS = new Set(["obj", "bin", "node_modules", "target", ".git"]);

interface ServeOptions {
  manifestPath: string;
  port: number;
  language: DaemonLanguage;
}

export async function serve(options: ServeOptions): Promise<void> {
  const manifestPath = resolve(options.manifestPath);
  const config = getLanguageConfig(options.language);

  if (!existsSync(manifestPath)) {
    throw new Error(`Manifest file not found: ${manifestPath}`);
  }

  config.manifestValidator(manifestPath);

  console.error(`[vslsp] Starting ${options.language} daemon for ${manifestPath}`);

  const store = new DiagnosticsStore(manifestPath);
  const state: DaemonState = { phase: "loading", client: null, driver: null, startedAt: Date.now() };

  // HTTP comes up first so callers can observe loading progress and startup failures.
  const lock = new Mutex();
  const server = createHttpServer({ port: options.port, state, store, solutionPath: manifestPath, lock });
  console.error(`[vslsp] HTTP server listening on http://127.0.0.1:${options.port}`);

  let session: LanguageSession;
  try {
    session = await startLanguageSession(config, manifestPath, store, {
      readyTimeoutMs: DAEMON_READY_TIMEOUT_MS,
    });
  } catch (e) {
    state.phase = "failed";
    state.error = e instanceof Error ? e.message : String(e);
    console.error(`[vslsp] Startup failed: ${state.error}`);
    // Linger so get_daemon_status can report the failure, then exit.
    setTimeout(() => process.exit(1), FAILED_LINGER_MS);
    return;
  }
  const { client, driver } = session;
  state.client = client;
  state.driver = driver;
  state.phase = "ready";
  client.onExit((reason) => {
    if (state.phase === "failed") return;
    state.phase = "failed";
    state.error = reason;
    console.error(`[vslsp] ${reason}; diagnostics are no longer live`);
    setTimeout(() => process.exit(1), FAILED_LINGER_MS);
  });
  client.markReady();
  console.error(`[vslsp] Initial analysis complete. Files with diagnostics: ${store.getSummary().fileCount}`);

  const onSourceChanged = (path: string) => {
    lock.run(async () => {
      await client.didSave(path);
      await driver.afterChange([path], { workspace: true });
    }).catch((err) => console.error(`[vslsp] Error notifying change: ${err}`));
  };

  // Start recursive file watcher for source files in project directory
  const rootDir = dirname(manifestPath);
  const recentlyChanged = new Map<string, number>(); // Debounce with timestamps

  // Periodically prune stale debounce entries to prevent unbounded growth
  const DEBOUNCE_CLEANUP_MS = 60_000;
  const DEBOUNCE_STALE_MS = 5_000;
  const debounceCleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, ts] of recentlyChanged) {
      if (now - ts > DEBOUNCE_STALE_MS) recentlyChanged.delete(key);
    }
  }, DEBOUNCE_CLEANUP_MS);

  // Build output (obj/, bin/, target/) contains generated sources that churn on every build.
  const matchesWatchExtension = (path: string) =>
    config.watchExtensions.some(ext => path.endsWith(ext)) &&
    !path.split(/[\\/]/).some(seg => WATCH_IGNORED_SEGMENTS.has(seg));

  // Use fs.watch with recursive: true - works on Linux with Bun

  console.error(`[vslsp] Setting up watcher on: ${rootDir}`);

  const watcher = watch(rootDir, { recursive: true }, (event: string, relativePath: string | null) => {
    if (!relativePath) return;

    const fullPath = join(rootDir, relativePath);

    // For source files matching watch extensions, handle directly
    if (matchesWatchExtension(relativePath)) {
      // Debounce - ignore changes within 500ms for same file
      const now = Date.now();
      const lastChange = recentlyChanged.get(fullPath) || 0;
      if (now - lastChange < 500) return;
      recentlyChanged.set(fullPath, now);

      // Check if file exists (events fire for deletes too)
      if (!existsSync(fullPath)) return;

      console.error(`[vslsp] File changed: ${fullPath}`);
      onSourceChanged(fullPath);
      return;
    }

    // For rename events on non-source files (like sed temp files), check if any
    // source file in that directory was just modified (atomic write detection)
    if (event === "rename") {
      const dir = join(rootDir, dirname(relativePath));
      const tempBasename = basename(relativePath);

      // Only check if it looks like a temp file (sed uses sedXXXXXX pattern)
      if (tempBasename.startsWith("sed") || tempBasename.startsWith(".") || tempBasename.includes("~")) {
        // Find source files in this directory modified in last 2 seconds
        try {
          const files = readdirSync(dir);
          const now = Date.now();

          for (const file of files) {
            if (!matchesWatchExtension(file)) continue;
            const sourcePath = join(dir, file);
            try {
              const stat = statSync(sourcePath);
              const mtime = stat.mtimeMs;
              // If file was modified in last 2 seconds
              if (now - mtime < 2000) {
                const lastChange = recentlyChanged.get(sourcePath) || 0;
                if (now - lastChange < 500) continue;
                recentlyChanged.set(sourcePath, now);

                console.error(`[vslsp] File changed (atomic write): ${sourcePath}`);
                onSourceChanged(sourcePath);
              }
            } catch (e) {
              console.error(`[vslsp] stat error during atomic write detection: ${e}`);
            }
          }
        } catch (e) {
          console.error(`[vslsp] readdir error during atomic write detection: ${e}`);
        }
      }
    }
  });

  watcher.on('error', (err: Error) => {
    console.error(`[vslsp] Watcher error: ${err.message}`);
  });

  const extList = config.watchExtensions.join(", ");
  console.error(`[vslsp] Watching ${rootDir} recursively for ${extList} file changes`);

  console.error(`[vslsp] Endpoints:`);
  console.error(`  GET  /health           - Health check`);
  console.error(`  GET  /status           - LSP server status`);
  console.error(`  GET  /diagnostics      - All diagnostics`);
  console.error(`  GET  /diagnostics?file=X - Diagnostics for file`);
  console.error(`  GET  /diagnostics/summary - Counts only`);
  console.error(`  POST /file-changed     - Notify file saved`);
  console.error(`  POST /file-content     - Send file content`);

  // Handle graceful shutdown
  const shutdown = async () => {
    console.error(`\n[vslsp] Shutting down...`);
    clearInterval(debounceCleanup);
    watcher.close();
    server.stop();
    await client.stop();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // Keep process alive
  await new Promise(() => {});
}
