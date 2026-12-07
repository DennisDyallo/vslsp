import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { createHttpServer } from "../src/diagnostics/http";
import { tmpdir } from "os";
import { join } from "path";
import { writeFileSync, mkdirSync, rmSync } from "fs";
import type { Server } from "bun";

const TEST_PORT = 7860;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;

/** Fetch JSON response body with proper typing for tests. */
async function jsonBody(res: Response): Promise<any> {
  return res.json();
}

// Mock store — implements the methods http.ts actually calls
const mockStore = {
  getAll: () => ({
    files: [],
    summary: { errors: 0, warnings: 0, info: 0, hints: 0 },
    clean: true,
    solution: "/test/Solution.sln",
    timestamp: new Date().toISOString(),
  }),
  getByFile: (_file: string) => ({
    files: [],
    summary: { errors: 0, warnings: 0, info: 0, hints: 0 },
    clean: true,
    solution: "/test/Solution.sln",
    timestamp: new Date().toISOString(),
  }),
  getSummary: () => ({ errors: 0, warnings: 0, info: 0, hints: 0 }),
  getUpdateCount: () => 5,
  getLastUpdate: () => Date.now(),
};

// Mock client — implements LSP client methods used by http.ts
let lastDidSave: string | null = null;
let lastDidChange: { path: string; content: string } | null = null;
let lastDidClose: string | null = null;
const mockClient = {
  isReady: true,
  isOpen: (_p: string) => false,
  getOpenText: (_p: string) => undefined,
  didClose: async (p: string) => { lastDidClose = p; },
  didSave: async (path: string) => {
    lastDidSave = path;
  },
  didChange: async (path: string, content: string) => {
    lastDidChange = { path, content };
  },
};

// Mock driver — records afterChange calls
let lastAfterChange: { paths: string[]; workspace: boolean } | null = null;
const mockDriver = {
  mode: "pull" as const,
  afterChange: async (paths: string[], opts: { workspace: boolean }) => {
    lastAfterChange = { paths, workspace: opts.workspace };
  },
  pending: () => 0,
  idleCalls: [] as Array<number | undefined>,
  idle: async (timeoutMs?: number) => { mockDriver.idleCalls.push(timeoutMs); },
  lastErrorValue: null as string | null,
  lastError: () => mockDriver.lastErrorValue,
};

const state = {
  phase: "ready" as "loading" | "ready" | "failed",
  client: mockClient as any,
  driver: mockDriver as any,
  error: undefined as string | undefined,
  startedAt: Date.now(),
};
let stopCalls = 0;

let server: Server<unknown>;
let tempDir: string;
let originalExit: typeof process.exit;

beforeAll(() => {
  tempDir = join(tmpdir(), "vslsp-http-test-" + Date.now());
  mkdirSync(tempDir, { recursive: true });

  // Belt and braces: nothing in this file should exit the runner
  originalExit = process.exit;
  process.exit = (() => {}) as any;

  server = createHttpServer({
    port: TEST_PORT,
    state,
    store: mockStore as any,
    solutionPath: "/test/Solution.sln",
    onStop: () => { stopCalls++; },
  });
});

afterAll(() => {
  process.exit = originalExit;
  server.stop(true);
  rmSync(tempDir, { recursive: true, force: true });
});

describe("HTTP server — real behavior", () => {
  describe("GET /health", () => {
    test("returns 200 with status=ok and numeric pid", async () => {
      const res = await fetch(`${BASE_URL}/health`);
      expect(res.status).toBe(200);
      const body = await jsonBody(res);
      expect(body.status).toBe("ok");
      expect(typeof body.pid).toBe("number");
      expect(body.pid).toBeGreaterThan(0);
    });
  });

  describe("GET /status", () => {
    test("returns 200 with solution, ready, updateCount, and lastUpdate", async () => {
      const res = await fetch(`${BASE_URL}/status`);
      expect(res.status).toBe(200);
      const body = await jsonBody(res);
      expect(body.solution).toBe("/test/Solution.sln");
      expect(body.ready).toBe(true);
      expect(typeof body.updateCount).toBe("number");
      expect(typeof body.lastUpdate).toBe("string");
      // lastUpdate should be ISO 8601
      expect(body.lastUpdate).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });
  });

  describe("GET /diagnostics", () => {
    test("returns 200 with files array and summary", async () => {
      const res = await fetch(`${BASE_URL}/diagnostics`);
      expect(res.status).toBe(200);
      const body = await jsonBody(res);
      expect(Array.isArray(body.files)).toBe(true);
      expect(body.clean).toBe(true);
      expect(body.summary.errors).toBe(0);
    });

    test("?file= query param filters by file", async () => {
      const res = await fetch(`${BASE_URL}/diagnostics?file=/some/File.cs`);
      expect(res.status).toBe(200);
      const body = await jsonBody(res);
      expect(Array.isArray(body.files)).toBe(true);
    });
  });

  describe("GET /diagnostics/summary", () => {
    test("returns 200 with error/warning/info/hint counts", async () => {
      const res = await fetch(`${BASE_URL}/diagnostics/summary`);
      expect(res.status).toBe(200);
      const body = await jsonBody(res);
      expect(typeof body.errors).toBe("number");
      expect(typeof body.warnings).toBe("number");
      expect(typeof body.info).toBe("number");
      expect(typeof body.hints).toBe("number");
    });
  });

  describe("POST /file-changed", () => {
    test("returns 200 with ok:true and didSave action for a real file", async () => {
      const tempFile = join(tempDir, "test.cs");
      writeFileSync(tempFile, "class Foo {}");

      const res = await fetch(`${BASE_URL}/file-changed`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: tempFile }),
      });
      expect(res.status).toBe(200);
      const body = await jsonBody(res);
      expect(body.ok).toBe(true);
      expect(body.action).toBe("didSave");
      expect(body.path).toBe(tempFile);
      // Verify the mock client received the didSave call
      expect(lastDidSave).not.toBeNull();
      expect(lastDidSave!).toBe(tempFile);
    });

    test("accepts file:// URI and normalizes path", async () => {
      const tempFile = join(tempDir, "test-uri.cs");
      writeFileSync(tempFile, "class Bar {}");
      const uri = `file://${tempFile}`;

      const res = await fetch(`${BASE_URL}/file-changed`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uri }),
      });
      expect(res.status).toBe(200);
      const body = await jsonBody(res);
      expect(body.path).toBe(tempFile);
    });

    test("missing path and uri returns 400", async () => {
      const res = await fetch(`${BASE_URL}/file-changed`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(400);
      const body = await jsonBody(res);
      expect(body.error).toContain("Missing");
    });

    test("nonexistent file returns 404", async () => {
      const res = await fetch(`${BASE_URL}/file-changed`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: "/nonexistent/file.cs" }),
      });
      expect(res.status).toBe(404);
      const body = await jsonBody(res);
      expect(body.error).toContain("not found");
    });
  });

  describe("POST /file-content", () => {
    test("returns 200 with ok:true and didChange action", async () => {
      const content = "const x = 42;";
      lastDidChange = null;

      const res = await fetch(`${BASE_URL}/file-content`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: "/virtual/file.ts", content }),
      });
      expect(res.status).toBe(200);
      const body = await jsonBody(res);
      expect(body.ok).toBe(true);
      expect(body.action).toBe("didChange");
      expect(body.path).toBe("/virtual/file.ts");
      expect(lastDidChange!.content).toBe(content);
    });

    test("missing content returns 400", async () => {
      const res = await fetch(`${BASE_URL}/file-content`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: "/virtual/file.ts" }),
      });
      expect(res.status).toBe(400);
      const body = await jsonBody(res);
      expect(body.error).toContain("Missing");
    });

    test("missing path returns 400", async () => {
      const res = await fetch(`${BASE_URL}/file-content`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "hello" }),
      });
      expect(res.status).toBe(400);
      const body = await jsonBody(res);
      expect(body.error).toContain("Missing");
    });
  });

  describe("unknown routes", () => {
    test("returns 404 with error field", async () => {
      const res = await fetch(`${BASE_URL}/unknown-route`);
      expect(res.status).toBe(404);
      const body = await jsonBody(res);
      expect(body.error).toBeTruthy();
    });
  });

  describe("security", () => {
    test("server binds to localhost only", async () => {
      expect(server.hostname).toBe("127.0.0.1");
    });

    test("response headers do not include CORS Access-Control-Allow-Origin", async () => {
      const res = await fetch(`${BASE_URL}/health`);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    });
  });

  describe("POST /stop", () => {
    test("returns 200 with ok:true and stopping message, then invokes onStop", async () => {
      const res = await fetch(`${BASE_URL}/stop`, { method: "POST" });
      expect(res.status).toBe(200);
      const body = await jsonBody(res);
      expect(body.ok).toBe(true);
      expect(body.message).toContain("stopping");
      await Bun.sleep(150);
      expect(stopCalls).toBe(1);
    });
  });

  describe("pull-diagnostics driver", () => {
    test("/file-content re-analyzes the changed file, honoring workspace:false", async () => {
      lastAfterChange = null;
      const res = await fetch(`${BASE_URL}/file-content`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: "/virtual/A.cs", content: "class A {}", workspace: false }),
      });
      expect(res.status).toBe(200);
      expect(lastAfterChange as unknown).toEqual({ paths: ["/virtual/A.cs"], workspace: false });
    });

    test("/file-content defaults to workspace:true", async () => {
      lastAfterChange = null;
      await fetch(`${BASE_URL}/file-content`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: "/virtual/A.cs", content: "class A {}" }),
      });
      expect(lastAfterChange!.workspace).toBe(true);
    });

    test("/status exposes phase, diagnosticsMode and pending", async () => {
      const body = await jsonBody(await fetch(`${BASE_URL}/status`));
      expect(body.phase).toBe("ready");
      expect(body.diagnosticsMode).toBe("pull");
      expect(body.pending).toBe(0);
      expect(typeof body.elapsedMs).toBe("number");
    });
  });

  describe("fresh reads and analysis failures", () => {
    test("?fresh=1 waits for in-flight analysis in the same request", async () => {
      mockDriver.idleCalls = [];
      const res = await fetch(`${BASE_URL}/diagnostics/summary?fresh=1&timeout_ms=5000`);
      expect(res.status).toBe(200);
      expect(mockDriver.idleCalls).toEqual([5000]);
    });

    test("without fresh, reads do not wait", async () => {
      mockDriver.idleCalls = [];
      await fetch(`${BASE_URL}/diagnostics`);
      expect(mockDriver.idleCalls).toEqual([]);
    });

    test("analysis still running past the timeout returns 504", async () => {
      const original = mockDriver.idle;
      mockDriver.idle = async () => { throw new Error("Analysis still running after 10ms"); };
      try {
        const res = await fetch(`${BASE_URL}/diagnostics?fresh=1&timeout_ms=10`);
        expect(res.status).toBe(504);
      } finally {
        mockDriver.idle = original;
      }
    });

    test("a failed background pass surfaces as a warning on reads and in /status", async () => {
      mockDriver.lastErrorValue = "workspace/diagnostic timed out";
      try {
        const diag = await jsonBody(await fetch(`${BASE_URL}/diagnostics`));
        expect(diag.warning).toContain("timed out");
        const status = await jsonBody(await fetch(`${BASE_URL}/status`));
        expect(status.lastAnalysisError).toContain("timed out");
      } finally {
        mockDriver.lastErrorValue = null;
      }
    });

    test("/verify runs a dry run for push-mode drivers and restores prior state", async () => {
      lastDidChange = null;
      const res = await fetch(`${BASE_URL}/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ changes: [{ path: "/x.ts", content: "proposal" }], timeout_ms: 50, settle_ms: 10 }),
      });
      expect(res.status).toBe(200);
      const body = await jsonBody(res);
      expect(body.verified_files).toEqual(["/x.ts"]);
      expect(body.reverted).toBe(true);
      expect(lastDidClose).toBe("/x.ts"); // was not open before → closed again
    });

    test("/verify rejects a malformed body", async () => {
      const res = await fetch(`${BASE_URL}/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ changes: [] }),
      });
      expect(res.status).toBe(400);
    });
  });

  describe("daemon phases", () => {
    test("while loading: /status answers ready=false and data endpoints return 503", async () => {
      state.phase = "loading";
      try {
        const status = await jsonBody(await fetch(`${BASE_URL}/status`));
        expect(status.ready).toBe(false);
        expect(status.phase).toBe("loading");

        const diag = await fetch(`${BASE_URL}/diagnostics`);
        expect(diag.status).toBe(503);
        expect((await jsonBody(diag)).error).toContain("still loading");
      } finally {
        state.phase = "ready";
      }
    });

    test("after a failed start: /status carries the error", async () => {
      state.phase = "failed";
      state.error = "roslyn-language-server not found";
      try {
        const status = await jsonBody(await fetch(`${BASE_URL}/status`));
        expect(status.phase).toBe("failed");
        expect(status.error).toContain("roslyn-language-server");
        const diag = await fetch(`${BASE_URL}/diagnostics/summary`);
        expect(diag.status).toBe(503);
      } finally {
        state.phase = "ready";
        state.error = undefined;
      }
    });
  });
});
