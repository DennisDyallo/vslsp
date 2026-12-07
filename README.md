# vslsp

AI agents working on C#, Rust, and TypeScript codebases are flying blind: they see three errors at a time from `dotnet build`, can't check whether a refactoring compiles without writing to disk, and read whole files to find the ten lines they need.

vslsp fixes that. It's an MCP server that gives agents full compilation diagnostics, dry-run compile checks, symbol navigation, and precise code reading — for C#, Rust, and TypeScript — through tools they call directly.

## What's new in 2.0

- **C# runs on Microsoft's Roslyn language server** (`roslyn-language-server`, the server behind C# Dev Kit) instead of OmniSharp. Full C# 14 / .NET 10 support — no more false errors on modern syntax such as extension blocks.
- **Exact C# diagnostics, no settle timers.** Diagnostics are pulled from Roslyn on demand: a changed file is re-checked before `notify_file_changed` returns, and daemon reads wait for the solution-wide pass, so errors a change causes in *other* files show up too.
- **`read_symbol`** returns the source of one declaration (by name, `Type.Member`, or file + line) instead of a whole file. On a real SDK: 407 bytes for a property vs 3.5 KB for its file.
- **`find_symbol` ranks exact matches first**; all mappers report `lineNumber..endLineNumber`; `get_code_structure` text output is ~4.5x smaller than JSON.
- **Safer dry runs**: `verify_changes` applies all files together, checks the complete snapshot, and restores every document's exact prior state — or tells you if it couldn't.
- **No silent "clean"**: if the language server loads nothing (for example no `dotnet` on PATH) or crashes, the daemon reports an error instead of zero diagnostics.

Upgrading from 1.x: OmniSharp, `--omnisharp` and `quiet_period` are gone. Install the language server with `dotnet tool install --global roslyn-language-server --prerelease` (the installer does this), then restart your MCP client.

## Install

> **C# users:** needs the .NET SDK your solution targets — verify with `dotnet --version` ([Install .NET](https://dotnet.microsoft.com/download)). The installer adds `roslyn-language-server` as a dotnet global tool.
> **Rust / TypeScript users:** no .NET required — you can skip C# entirely.

```bash
curl -fsSL https://raw.githubusercontent.com/DennisDyallo/vslsp/main/install.sh | bash
```

Installs the CLI and MCP server. **roslyn-language-server and CSharpMapper are only installed if you select C#.** RustMapper and TSMapper are opt-in. You'll be prompted interactively, or pass `--mappers`:

```bash
# Install with specific mappers
curl -fsSL https://raw.githubusercontent.com/DennisDyallo/vslsp/main/install.sh | bash -s -- --mappers csharp,rust

# Install all mappers non-interactively (CI)
curl -fsSL https://raw.githubusercontent.com/DennisDyallo/vslsp/main/install.sh | bash -s -- --mappers all --yes

# TypeScript-only (no C# or Rust, non-interactive)
curl -fsSL https://raw.githubusercontent.com/DennisDyallo/vslsp/main/install.sh | bash -s -- --mappers typescript
```

Add mappers later without reinstalling:

```bash
vslsp install-mapper rust        # adds RustMapper
vslsp install-mapper typescript  # adds TSMapper
vslsp install-mapper csharp      # re-installs CSharpMapper
```

### Registering the MCP server

**Claude Code** — done by the installer: the server is registered in `~/.claude.json` and the `/vslsp` workflow guide is installed to `~/.claude/commands/vslsp.md`.

**OpenCode** — the installer prints the entry; add it under `"mcp"` in `opencode.json(c)`:

```jsonc
"vslsp": {
  "type": "local",
  "command": ["/Users/<you>/.local/bin/vslsp-mcp"],
  "enabled": true,
  // only needed if your MCP host starts with a PATH that lacks dotnet
  "environment": { "DOTNET_ROOT": "/path/to/dotnet" }
}
```

**Other MCP clients** (Cursor, Windsurf, …):

```json
{
  "mcpServers": {
    "vslsp": {
      "command": "/Users/<you>/.local/bin/vslsp-mcp",
      "args": []
    }
  }
}
```

Restart the client after installing or upgrading — it keeps the old server process otherwise.

## What agents get

| Capability | C# | Rust | TypeScript |
|---|---|---|---|
| All compilation diagnostics at once | ✅ | ✅ | ✅ |
| Structured code map with line ranges | ✅ | ✅ | ✅ |
| Persistent daemon with file watching | ✅ | ✅ | ✅ |
| Find declarations / usages | ✅ | ✅ | ✅ |
| Read one declaration instead of a file (`read_symbol`) | ✅ | ✅ | ✅ |
| Dry-run compile check before writing to disk | ✅ exact | ✅ settle-based | ✅ settle-based |
| Cross-file errors after a change, without guessing when analysis is done | ✅ | ❌ | ❌ |

C# uses Roslyn's pull diagnostics, so vslsp knows exactly when analysis is finished. rust-analyzer and the TypeScript language server publish diagnostics on their own schedule, so their daemons wait for a quiet period (`settle_ms`). One-shot `get_diagnostics` for Rust and TypeScript runs `cargo check` / `tsc --noEmit` and needs no daemon.

## Instructing your agent

Paste this into your system prompt, `AGENTS.md` or `CLAUDE.md`:

```
You have access to the vslsp MCP server. All paths must be absolute.

Finding and reading code (start a daemon first — see below):
- find_symbol({ query: "Name" }) — exact matches first; "Type.Member" narrows
- read_symbol({ symbol: "Type.Member" }) or read_symbol({ file, line }) — read ONE declaration
  instead of the whole file; long types come back truncated with a member outline
- get_code_structure({ path, language, depth: "signatures", format: "text", file_filter: "src/Area/**" })
  for orientation; members carry :startLine-endLine. Always pass language and a filter.

C# projects:
- start_daemon({ solution }), poll get_daemon_status until ready (status "error" = stop and report)
- get_diagnostics_summary({ solution, use_daemon: true }) — quick error count
- Before writing: verify_changes({ changes: [{ file, content }] }) — dry run, disk untouched
- After writing: notify_file_changed({ file }), then
  get_diagnostics({ solution, use_daemon: true, severity: "error", limit: 20 }) — includes
  errors your change caused in other files

Rust projects:
- After editing: get_diagnostics({ manifest: "/path/to/Cargo.toml", severity: "error" })

TypeScript projects:
- After editing: get_diagnostics({ project: "/path/to/tsconfig.json", severity: "error", limit: 20 })
```

## How it works

### C# workflow

```
start_daemon(solution.sln)         ← start the Roslyn language server
         ↓
get_daemon_status()                ← poll until ready: true (~5–30s)
         ↓
find_symbol / read_symbol          ← locate and read just the code you need
         ↓
verify_changes([{file, content}])  ← check proposed edits compile (no disk write)
         ↓
write files to disk
         ↓
notify_file_changed(file)          ← returns once the file is re-analyzed
         ↓
get_diagnostics(solution)          ← waits for the solution-wide pass: cross-file errors included
```

> **Important:** daemon tools need `ready: true`. Poll `get_daemon_status` after `start_daemon`; it reports `status: "loading"` with `elapsedMs` while the solution loads and `status: "error"` with the reason if startup fails. The daemon persists across calls — start it once per session.

What each step guarantees:

- `verify_changes` applies every proposed file at once, so multi-file refactorings are checked as a whole. It reports diagnostics for the files you sent (~0.1–0.5s) and restores each document exactly (`reverted: false` + `revert_errors` if it couldn't). Errors the change would cause in *other* files aren't included — write, notify, then `get_diagnostics` for those.
- `get_diagnostics` / `get_diagnostics_summary` with `use_daemon: true` wait for any in-flight re-analysis before answering. If a background pass failed, the result carries a `warning`.
- `.sln` and `.slnx` are both supported. Diagnostics are compiler diagnostics (syntax and semantic); Roslyn analyzer/style rules are not reported yet ([#4](https://github.com/DennisDyallo/vslsp/issues/4)).

### Reading code without reading files

```
find_symbol({ query: "ApduCommand" })              → [{ name, kind, file, line, column, containerName }]
read_symbol({ symbol: "ApduCommand.Le" })          → { source, file, startLine, endLine, container, … }
read_symbol({ file: "/abs/File.cs", line: 120 })   → the declaration enclosing that line
```

- Names can be plain (`Greet`), qualified (`Greeter.Greet`) or Rust paths (`parser::Parser::parse`).
- Several matches → `found: false, ambiguous: true` with candidates; retry with file + line or a qualified name.
- The source includes doc comments and attributes, and reflects unsaved edits the daemon knows about.
- Declarations longer than `max_lines` (default 200) are truncated and include an `outline` of their members with line ranges, so the next call can read just one member.

Without a daemon, `get_code_structure` gives every member a `lineNumber..endLineNumber` range — enough for a precise ranged file read.

### Rust workflow

```
get_code_structure(dir)               ← understand crate structure
         ↓
edit files on disk
         ↓
get_diagnostics(Cargo.toml)           ← run cargo check, get structured results
```

Start a daemon (`start_daemon({ manifest })`, port 7852) when you want `find_symbol`, `find_usages`, `read_symbol` or `verify_changes`; it runs rust-analyzer (`rustup component add rust-analyzer`).

> **First-time Rust setup:** Run `vslsp install-mapper rust` before first use. Without it, `get_code_structure` will report "binary not found".

### TypeScript workflow

```
get_code_structure(dir)                ← understand project structure
         ↓
edit files on disk
         ↓
get_diagnostics(tsconfig.json)         ← run tsc --noEmit, get structured results
```

Pass the path to `tsconfig.json` directly, or the directory containing it. If your project has multiple tsconfig files (e.g. `tsconfig.build.json`), pass the specific one you want checked. Start a daemon (`start_daemon({ project })`, port 7851) for `find_symbol`, `find_usages`, `read_symbol` and `verify_changes`.

## MCP tools

| Tool | Language | Purpose |
|------|----------|---------|
| `get_diagnostics` | All | Compilation errors and warnings — pass `solution` (C#), `manifest` (Rust), or `project` (TypeScript) |
| `get_diagnostics_summary` | All (one-shot: C#) | Error/warning/info/hint counts only |
| `start_daemon` | All | Start a persistent language server (ports: C# 7850, TypeScript 7851, Rust 7852) |
| `get_daemon_status` | All | `loading` / `running` / `error` — poll after `start_daemon` |
| `stop_daemon` | All | Stop it |
| `notify_file_changed` | All | Tell the daemon a file changed (from disk, or in-memory `content`) |
| `verify_changes` | All (daemon) | Dry-run compile check for proposed edits; disk untouched |
| `get_code_structure` | All | Structured AST code map — types, methods, fields, signatures, line ranges |
| `find_symbol` | All (daemon) | Find declarations by name — exact matches first, `Type.Member` narrows |
| `find_usages` | All (daemon) | All references to a symbol |
| `read_symbol` | All (daemon) | Source of one declaration (by name or file + line) instead of a whole file |

## Requirements

### C# features

- The .NET SDK your solution targets — verify with `dotnet --version`
- `roslyn-language-server` — `dotnet tool install --global roslyn-language-server --prerelease` (the installer does this). Override its location with `VSLSP_CSHARP_LS`
- `DOTNET_ROOT` may need to be set if the language server fails to start (see Troubleshooting)

### Rust features

- Rust toolchain with `cargo` in PATH — verify with `cargo --version`
- RustMapper installed: `vslsp install-mapper rust`

### TypeScript features

- TypeScript compiler accessible as `tsc` or via `bunx`/`npx` — verify with `tsc --version`
- A `tsconfig.json` in your project (or pass its directory path to `get_diagnostics`)
- TSMapper installed: `vslsp install-mapper typescript`

## Verify your install

After installation, confirm everything is working:

```bash
# 1. CLI works
vslsp --help

# 2. MCP server registered (Claude Code)
cat ~/.claude.json | python3 -c "import sys,json; d=json.load(sys.stdin); print('✓ MCP registered' if 'vslsp' in d.get('mcpServers',{}) else '✗ MCP not registered')"

# 3. /vslsp skill installed (Claude Code)
ls ~/.claude/commands/vslsp.md && echo "✓ Skill installed" || echo "✗ Skill not found (Claude Code may not be installed)"

# 4. C# language server (C# only)
(command -v roslyn-language-server || ls ~/.dotnet/tools/roslyn-language-server) >/dev/null 2>&1 && echo "✓ roslyn-language-server" || echo "  roslyn-language-server not installed (dotnet tool install --global roslyn-language-server --prerelease)"

# 5. Check which mappers are installed
ls ~/.local/share/vslsp/csharp-mapper/CSharpMapper 2>/dev/null && echo "✓ CSharpMapper" || echo "  CSharpMapper not installed"
ls ~/.local/share/vslsp/rust-mapper/RustMapper     2>/dev/null && echo "✓ RustMapper"   || echo "  RustMapper not installed (run: vslsp install-mapper rust)"
ls ~/.local/share/vslsp/ts-mapper/TSMapper         2>/dev/null && echo "✓ TSMapper"     || echo "  TSMapper not installed (run: vslsp install-mapper typescript)"
```

## Troubleshooting

**C# language server not found**

`get_daemon_status` returns `status: "error"` with the reason. Install the server, then restart the daemon:

```bash
dotnet tool install --global roslyn-language-server --prerelease
```

If it's installed somewhere unusual, point vslsp at it: `export VSLSP_CSHARP_LS=/path/to/roslyn-language-server`.

**"The csharp language server loaded no source files"**

Roslyn started but loaded no projects — almost always because it couldn't find the .NET SDK. MCP hosts often start with a minimal `PATH`. vslsp adds `$DOTNET_ROOT` to the server's `PATH` when `dotnet` is missing, so set `DOTNET_ROOT` in the MCP server's environment (see the OpenCode example above), or make sure `dotnet build Your.sln` works from the same environment. The error includes the messages Roslyn reported.

**Language server fails to start / "libhostfxr.dylib could not be found"**

`roslyn-language-server` is a dotnet tool and needs to locate the .NET host. Set `DOTNET_ROOT` to your .NET installation:

```bash
# Find your .NET root
dirname $(dirname $(which dotnet))

# Add to your shell profile
export DOTNET_ROOT=/usr/local/share/dotnet   # adjust to your path
```

Restart your shell (and your MCP client) after setting it.

**Daemon stays in `loading`**

The Roslyn server restores and loads every project in the solution — usually 5–30 seconds, longer on a cold NuGet cache. `get_daemon_status` reports `elapsedMs` while loading and `status: "error"` if startup fails. If it never finishes:

1. **Verify the `.sln`/`.slnx` path is absolute and correct** — `ls /absolute/path/to/Your.sln` must return the file
2. **Confirm the solution builds** — `dotnet build Your.sln`; missing SDKs or packages also break loading
3. **Check if port 7850 is in use** — `lsof -i :7850`; if occupied, pass a different port: `start_daemon({ solution: "...", port: 7851 })`
4. **Run the daemon in a terminal** — `vslsp serve --solution /abs/path/to/Your.sln`; language server errors appear on stderr

**Custom daemon port / port 7850 already in use**

The daemon binds to port `7850` by default. All daemon tools accept an optional `port` parameter — pass the same value to every call in a session:

```bash
# Check what's using 7850
lsof -i :7850
```

Then use a free port across all daemon calls:

```
start_daemon({ solution: "...", port: 7851 })
get_daemon_status({ port: 7851 })
verify_changes({ changes: [...], port: 7851 })
notify_file_changed({ file: "...", port: 7851 })
get_diagnostics({ solution: "...", use_daemon: true, port: 7851 })
stop_daemon({ port: 7851 })
```

**get_code_structure / get_diagnostics: "binary not found"**

The mapper for that language isn't installed. Run:

```bash
vslsp install-mapper rust        # for Rust
vslsp install-mapper typescript  # for TypeScript
vslsp install-mapper csharp      # for C#
```

This downloads the correct binary for your platform and version in seconds.

**tsc not found**

Install TypeScript globally or ensure it's available in PATH:

```bash
npm install -g typescript   # or: bun add -g typescript
```

## License

MIT
