import { type DiagnosticsResult } from "../core/types";
import { existsSync } from "fs";
import { resolve } from "path";
import { getLanguageConfig } from "../core/language";
import { DiagnosticsStore } from "./store";
import { startLanguageSession } from "./session";

/** Options for one-shot C# diagnostics collection. */
export interface CollectorOptions {
  solutionPath: string;
  /** Max wait in ms for the solution to load and the first full diagnostics pass. */
  timeout: number;
}

/** Start the C# language server, collect full-solution diagnostics once, and shut down. */
export class DiagnosticsCollector {
  constructor(private options: CollectorOptions) {}

  async collect(): Promise<DiagnosticsResult> {
    const solutionPath = resolve(this.options.solutionPath);
    if (!existsSync(solutionPath)) {
      throw new Error(`Solution file not found: ${solutionPath}`);
    }

    const config = getLanguageConfig("csharp");
    config.manifestValidator(solutionPath);

    const store = new DiagnosticsStore(solutionPath);
    const { client } = await startLanguageSession(config, solutionPath, store, {
      readyTimeoutMs: this.options.timeout,
    });
    await client.stop();
    return store.getAll();
  }
}
