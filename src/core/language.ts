import { execSync } from "child_process";
import { existsSync } from "fs";
import { tmpdir } from "os";
import { basename, dirname, join } from "path";
import { resolveCSharpLanguageServer, DEFAULT_PORT, DEFAULT_TS_PORT, DEFAULT_RUST_PORT } from "./defaults";

export type DaemonLanguage = "csharp" | "typescript" | "rust";

export interface LanguageConfig {
  language: DaemonLanguage;
  languageId: DaemonLanguage;
  resolveServerBinary: () => string;
  serverArgs: (manifestPath: string) => string[];
  rootUri: (manifestPath: string) => string;
  watchExtensions: string[];
  manifestValidator: (path: string) => void;
  defaultPort: number;
  /** Push mode only: minimum wait, then quiet period without new diagnostics, before ready. */
  minWaitMs: number;
  quietPeriodMs: number;
  initializationOptions?: (manifestPath: string) => object;
  /** "pull" = LSP 3.17 pull diagnostics driven by vslsp; "push" = server publishes on its own. */
  diagnosticsMode: "push" | "pull";
  pull?: { documentIdentifiers: string[]; workspaceIdentifiers: string[] };
  /** Server notification that signals the workspace finished loading (replaces quiet-period guessing). */
  readyNotification?: string;
  /** Notification sent after `initialized` to tell the server what to load. */
  openNotification?: (manifestPath: string) => { method: string; params: unknown };
  /** Answers workspace/configuration requests by section name. */
  configuration?: (section: string) => unknown;
  /** Environment for the server process. */
  serverEnv?: () => Record<string, string | undefined>;
}

/**
 * Roslyn loads projects through the .NET SDK found via `dotnet` on PATH. MCP hosts often start
 * with a minimal PATH; without dotnet the server loads zero projects yet reports success.
 */
export function csharpServerEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  const pathDirs = (env.PATH ?? "").split(":").filter(Boolean);
  const hasDotnet = pathDirs.some((dir) => existsSync(join(dir, "dotnet")));
  const extra: string[] = [];
  if (!hasDotnet && env.DOTNET_ROOT && existsSync(join(env.DOTNET_ROOT, "dotnet"))) extra.push(env.DOTNET_ROOT);
  return extra.length > 0 ? { ...env, PATH: [...extra, ...pathDirs].join(":") } : { ...env };
}

/** Solution files Roslyn can open. */
export function isSolutionFile(path: string): boolean {
  return path.endsWith(".sln") || path.endsWith(".slnx");
}

const CSHARP_CONFIG: LanguageConfig = {
  language: "csharp",
  languageId: "csharp",
  resolveServerBinary: resolveCSharpLanguageServer,
  serverArgs: () => [
    "--stdio",
    "--logLevel", "Warning",
    "--extensionLogDirectory", join(tmpdir(), "vslsp-roslyn-logs"),
    // Server exits when this process does — no orphaned language servers.
    "--clientProcessId", String(process.pid),
  ],
  rootUri: (manifestPath) => `file://${dirname(manifestPath)}`,
  watchExtensions: [".cs"],
  manifestValidator: (path) => {
    if (!isSolutionFile(path)) {
      throw new Error(`C# daemon requires a .sln or .slnx file, got: ${path}`);
    }
  },
  defaultPort: DEFAULT_PORT,
  minWaitMs: 0,
  quietPeriodMs: 0,
  diagnosticsMode: "pull",
  pull: {
    // Compiler diagnostics only; analyzer (IDE/style) providers are slow and noisy.
    documentIdentifiers: ["syntax", "DocumentCompilerSemantic"],
    workspaceIdentifiers: ["WorkspaceDocumentsAndProject"],
  },
  readyNotification: "workspace/projectInitializationComplete",
  serverEnv: () => csharpServerEnv(),
  openNotification: (manifestPath) => ({
    method: "solution/open",
    params: { solution: `file://${manifestPath}` },
  }),
  configuration: (section) => {
    if (section.endsWith("dotnet_compiler_diagnostics_scope")) return "fullSolution";
    if (section.endsWith("dotnet_analyzer_diagnostics_scope")) return "none";
    return null;
  },
};

const TYPESCRIPT_CONFIG: LanguageConfig = {
  language: "typescript",
  languageId: "typescript",
  resolveServerBinary: () => {
    try {
      return execSync("which typescript-language-server", { encoding: "utf-8" }).trim();
    } catch {
      // Fall back to local node_modules
      const localBin = join(__dirname, "..", "..", "node_modules", ".bin", "typescript-language-server");
      return localBin;
    }
  },
  serverArgs: () => ["--stdio"],
  rootUri: (manifestPath) => `file://${dirname(manifestPath)}`,
  watchExtensions: [".ts", ".tsx", ".js", ".jsx"],
  manifestValidator: (path) => {
    if (basename(path) !== "tsconfig.json") {
      throw new Error(`TypeScript daemon requires a tsconfig.json file, got: ${path}`);
    }
  },
  defaultPort: DEFAULT_TS_PORT,
  minWaitMs: 5000,
  quietPeriodMs: 2000,
  initializationOptions: () => ({ tsserver: {} }),
  diagnosticsMode: "push",
};

const RUST_CONFIG: LanguageConfig = {
  language: "rust",
  languageId: "rust",
  resolveServerBinary: () => {
    try {
      return execSync("rustup which rust-analyzer", { encoding: "utf-8" }).trim();
    } catch {
      throw new Error(
        "rust-analyzer not found. Run `rustup component add rust-analyzer` to install it."
      );
    }
  },
  serverArgs: () => [],
  rootUri: (manifestPath) => `file://${dirname(manifestPath)}`,
  watchExtensions: [".rs"],
  manifestValidator: (path) => {
    if (basename(path) !== "Cargo.toml") {
      throw new Error(`Rust daemon requires a Cargo.toml file, got: ${path}`);
    }
  },
  defaultPort: DEFAULT_RUST_PORT,
  minWaitMs: 8000,
  quietPeriodMs: 3000,
  diagnosticsMode: "push",
};

const LANGUAGE_CONFIGS: Record<DaemonLanguage, LanguageConfig> = {
  csharp: CSHARP_CONFIG,
  typescript: TYPESCRIPT_CONFIG,
  rust: RUST_CONFIG,
};

/** Detect language from manifest file path. */
export function detectLanguage(manifestPath: string): DaemonLanguage {
  const name = basename(manifestPath);
  if (isSolutionFile(name)) return "csharp";
  if (name === "tsconfig.json") return "typescript";
  if (name === "Cargo.toml") return "rust";
  throw new Error(
    `Cannot detect language from manifest path: ${manifestPath}. ` +
    `Expected a .sln/.slnx, tsconfig.json, or Cargo.toml file.`
  );
}

/** Get the full language configuration for a given language. */
export function getLanguageConfig(lang: DaemonLanguage): LanguageConfig {
  return LANGUAGE_CONFIGS[lang];
}

/**
 * Resolve the LSP languageId for a specific file.
 * TypeScript/JavaScript files need per-extension disambiguation.
 */
export function resolveLanguageId(lang: DaemonLanguage, filePath: string): string {
  if (lang === "typescript") {
    if (filePath.endsWith(".tsx")) return "typescriptreact";
    if (filePath.endsWith(".jsx")) return "javascriptreact";
    if (filePath.endsWith(".js")) return "javascript";
    return "typescript";
  }
  return LANGUAGE_CONFIGS[lang].languageId;
}
