import { join } from "path";
import { existsSync } from "fs";

export const DEFAULT_PORT = 7850;
export const DEFAULT_TS_PORT = 7851;
export const DEFAULT_RUST_PORT = 7852;

export const CSHARP_LS_INSTALL_HINT =
  "Install it with: dotnet tool install --global roslyn-language-server --prerelease";

/**
 * Locate Microsoft's Roslyn language server (the server behind C# Dev Kit).
 * Order: $VSLSP_CSHARP_LS, PATH (roslyn-language-server, Microsoft.CodeAnalysis.LanguageServer),
 * then the default dotnet global-tool location (often missing from PATH in MCP hosts).
 */
export function resolveCSharpLanguageServer(): string {
  const override = process.env.VSLSP_CSHARP_LS;
  if (override) {
    if (existsSync(override)) return override;
    throw new Error(`VSLSP_CSHARP_LS points to a missing file: ${override}`);
  }
  for (const name of ["roslyn-language-server", "Microsoft.CodeAnalysis.LanguageServer"]) {
    const found = Bun.which(name);
    if (found) return found;
  }
  const toolPath = join(process.env.HOME || "~", ".dotnet", "tools", "roslyn-language-server");
  if (existsSync(toolPath)) return toolPath;
  throw new Error(`C# language server (roslyn-language-server) not found. ${CSHARP_LS_INSTALL_HINT}`);
}

// Current install path. Falls back to legacy code-mapper/CodeMapper for pre-1.2 installs.
const _CSHARP_CURRENT = join(process.env.HOME || "~", ".local", "share", "vslsp", "csharp-mapper", "CSharpMapper");
const _CSHARP_LEGACY  = join(process.env.HOME || "~", ".local", "share", "vslsp", "code-mapper", "CodeMapper");
export const DEFAULT_CSHARP_MAPPER =
  existsSync(_CSHARP_CURRENT) ? _CSHARP_CURRENT :
  existsSync(_CSHARP_LEGACY)  ? _CSHARP_LEGACY  :
  _CSHARP_CURRENT; // neither found — produce correct install path in error message

// VSLSP_BIN lets tests (and dev setups) point start_daemon at a source checkout.
export const DEFAULT_VSLSP = process.env.VSLSP_BIN || join(
  process.env.HOME || "~",
  ".local",
  "share",
  "vslsp",
  "vslsp"
);

export const DEFAULT_RUST_MAPPER = join(
  process.env.HOME || "~",
  ".local",
  "share",
  "vslsp",
  "rust-mapper",
  "RustMapper"
);

export const DEFAULT_TS_MAPPER = join(
  process.env.HOME || "~",
  ".local",
  "share",
  "vslsp",
  "ts-mapper",
  "TSMapper"
);
