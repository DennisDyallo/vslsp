import { expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

(process.platform === "darwin" ? test : test.skip)("install-mapper signs the downloaded binary on macOS", () => {
  const home = mkdtempSync(join(tmpdir(), "vslsp-install-mapper-"));
  try {
    const fixture = join(home, "unsigned-mapper");
    copyFileSync("/bin/echo", fixture);
    expect(spawnSync("codesign", ["--remove-signature", fixture]).status).toBe(0);
    expect(spawnSync("codesign", ["-v", fixture]).status).toBe(1);

    const runner = join(home, "install.ts");
    const entry = resolve(import.meta.dir, "../../vslsp.ts");
    writeFileSync(runner, `
      globalThis.fetch = async () => new Response(Bun.file(${JSON.stringify(fixture)}));
      await import(${JSON.stringify(entry)});
    `);
    const install = spawnSync(process.execPath, ["run", runner, "install-mapper", "typescript"], {
      env: { ...process.env, HOME: home },
    });
    expect(install.status).toBe(0);

    const binary = join(home, ".local", "share", "vslsp", "ts-mapper", "TSMapper");
    expect(spawnSync("codesign", ["-v", binary]).status).toBe(0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
