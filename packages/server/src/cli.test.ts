import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  extractRoughdraftReviewIndex,
  validateRoughdraftMarkdown,
} from "@roughdraft/rfm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createCliDependencies,
  createDefaultOpenUrl,
  ensureServerRunning,
  getServerStateFilePath,
  runCli,
} from "./cli";
import {
  addHtmlReviewThread,
  htmlReviewPathFor,
  readHtmlReview,
  recordHtmlReviewRound,
  updateHtmlReview,
} from "./html-review";
import { createApp } from "./index";
import { ROUGHDRAFT_DEFAULT_PORT } from "./network";

interface StartedServer {
  close: () => Promise<void>;
}

async function listenOnLoopbackServers(
  port: number,
  app: ReturnType<typeof createApp>["app"],
): Promise<StartedServer> {
  const servers: Server[] = [];

  for (const host of ["127.0.0.1", "::1"]) {
    const server = createHttpServer(app);
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", (error: NodeJS.ErrnoException) => {
          if (error.code === "EAFNOSUPPORT" || error.code === "EADDRNOTAVAIL") {
            resolve();
            return;
          }

          reject(error);
        });

        server.listen(port, host, () => resolve());
      });
      if (server.listening) {
        servers.push(server);
      }
    } catch (error) {
      await new Promise((resolve) => server.close(() => resolve(undefined)));
      throw error;
    }
  }

  return {
    close: async () => {
      await Promise.all(
        servers.map(
          (server) =>
            new Promise<void>((resolve, reject) => {
              server.closeAllConnections?.();
              server.close((error) => {
                if (error) {
                  reject(error);
                  return;
                }
                resolve();
              });
            }),
        ),
      );
    },
  };
}

describe("cli", () => {
  let tempDir: string;
  let stateDir: string;
  let projectDir: string;
  let devFrontendStateFile: string;
  let nextPid: number;
  let runningPids: Set<number>;
  let serverByPid: Map<number, StartedServer>;
  let portByPid: Map<number, number>;
  const serverRoot = path.resolve(
    fileURLToPath(new URL("../../..", import.meta.url)),
  );

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "roughdraft-cli-"));
    stateDir = path.join(tempDir, "state");
    projectDir = path.join(tempDir, "project");
    devFrontendStateFile = path.join(tempDir, "dev-frontend.json");
    fs.mkdirSync(projectDir, { recursive: true });
    nextPid = 1000;
    runningPids = new Set<number>();
    serverByPid = new Map<number, StartedServer>();
    portByPid = new Map<number, number>();
  });

  function expectedOpenUrl(baseUrl: string, documentPath: string): string {
    const url = new URL(baseUrl);
    url.pathname = "/";
    url.searchParams.set("path", documentPath);
    return url.toString();
  }

  function parseOnlyJsonLog<T>(logs: string[]): T {
    expect(logs).toHaveLength(1);
    return JSON.parse(logs[0] ?? "{}") as T;
  }

  function extractHelpExample(
    logs: string[],
    startLine: string,
    stopLine: string,
  ): string {
    const startIndex = logs.indexOf(startLine);
    const stopIndex = logs.indexOf(stopLine);
    expect(startIndex).toBeGreaterThanOrEqual(0);
    expect(stopIndex).toBeGreaterThan(startIndex);

    return `${logs
      .slice(startIndex + 1, stopIndex)
      .filter((line) => line.length > 0)
      .map((line) => line.replace(/^ {2}/, ""))
      .join("\n")}\n`;
  }

  async function noUpdateStatus() {
    return {
      currentVersion: "0.1.0",
      latestVersion: "0.1.0",
      updateAvailable: false,
      updateCommand: "npm i -g roughdraft@latest",
    };
  }

  afterEach(async () => {
    await Promise.all(
      Array.from(serverByPid.values(), (server) => server.close()),
    );
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function createTestDependencies() {
    const logs: string[] = [];
    const errors: string[] = [];
    let lastOpenedUrl: string | null = null;
    let spawnCount = 0;

    const deps = createCliDependencies({
      env: {
        ...process.env,
        ROUGHDRAFT_STATE_DIR: stateDir,
        ROUGHDRAFT_DEV_FRONTEND_STATE_FILE: devFrontendStateFile,
      },
      cwd: projectDir,
      fetchImpl: async (input, init) => {
        const url =
          input instanceof URL
            ? input
            : new URL(
                typeof input === "string" ? input : input.url,
                "http://localhost",
              );
        const port = Number.parseInt(url.port || "80", 10);
        const hasActiveServer = Array.from(portByPid.entries()).some(
          ([pid, activePort]) => runningPids.has(pid) && activePort === port,
        );

        if (url.pathname === "/api/status" && !hasActiveServer) {
          throw new Error("connect ECONNREFUSED");
        }

        const response = await fetch(input, init);
        if (url.pathname !== "/api/status") return response;
        // These servers share the test's process, so give each its own pid.
        const pid = Array.from(portByPid.entries()).find(
          ([, activePort]) => activePort === port,
        )?.[0];
        return Response.json({ ...(await response.json()), pid });
      },
      log: (message) => logs.push(message),
      error: (message) => errors.push(message),
      openUrl: (url) => {
        lastOpenedUrl = url;
        return "disabled";
      },
      resolveUpdateStatus: noUpdateStatus,
      spawnServerProcess: async ({ port, projectDir: nextProjectDir }) => {
        spawnCount += 1;
        const pid = nextPid;
        nextPid += 1;
        const { app } = createApp({
          port,
          projectDir: nextProjectDir,
          serverRoot,
          staticDirPath: nextProjectDir,
        });
        const started = await listenOnLoopbackServers(port, app);
        runningPids.add(pid);
        serverByPid.set(pid, started);
        portByPid.set(pid, port);
        return { pid };
      },
      isProcessRunning: (pid) => runningPids.has(pid),
      stopProcess: async (pid) => {
        const server = serverByPid.get(pid);
        if (server) {
          await server.close();
        }
        serverByPid.delete(pid);
        portByPid.delete(pid);
        runningPids.delete(pid);
      },
    });

    return {
      deps,
      logs,
      errors,
      getLastOpenedUrl: () => lastOpenedUrl,
      getSpawnCount: () => spawnCount,
    };
  }

  it("writes server state and reuses a running background server", async () => {
    const test = createTestDependencies();

    const first = await ensureServerRunning(test.deps, { projectDir });
    const second = await ensureServerRunning(test.deps, { projectDir });

    expect(first.reused).toBe(false);
    expect(second.reused).toBe(true);
    expect(first.server.url).toBe(`http://localhost:${first.server.port}`);
    expect(test.getSpawnCount()).toBe(1);

    const stateFilePath = getServerStateFilePath(test.deps.env);
    const persisted = JSON.parse(fs.readFileSync(stateFilePath, "utf8")) as {
      port: number;
      pid: number;
      startedAt: string;
      url: string;
    };

    expect(persisted).toMatchObject({
      port: first.server.port,
      pid: first.server.pid,
      url: first.server.url,
    });
    expect(typeof persisted.startedAt).toBe("string");
  });

  it("auto-starts from open and opens the requested markdown file URL", async () => {
    const test = createTestDependencies();
    const documentPath = path.join(projectDir, "draft.md");
    fs.writeFileSync(documentPath, "# Draft\n");

    const exitCode = await runCli(
      ["open", documentPath, "--no-watch"],
      test.deps,
    );
    const persisted = JSON.parse(
      fs.readFileSync(getServerStateFilePath(test.deps.env), "utf8"),
    ) as { port: number };

    expect(exitCode).toBe(0);
    expect(test.getSpawnCount()).toBe(1);
    expect(test.getLastOpenedUrl()).toBe(
      expectedOpenUrl(`http://localhost:${persisted.port}`, documentPath),
    );
    expect(fs.existsSync(getServerStateFilePath(test.deps.env))).toBeTruthy();
  });

  it("prints an update notice after a successful human-readable command", async () => {
    const test = createTestDependencies();
    const documentPath = path.join(projectDir, "draft.md");
    fs.writeFileSync(documentPath, "# Draft\n");

    const exitCode = await runCli(["open", documentPath, "--no-watch"], {
      ...test.deps,
      resolveUpdateStatus: async () => ({
        currentVersion: "0.1.1",
        latestVersion: "0.1.3",
        updateAvailable: true,
        updateCommand: "npm i -g roughdraft@latest",
      }),
    });

    expect(exitCode).toBe(0);
    expect(test.logs.at(-1)).toBe(
      "Roughdraft update available: 0.1.1 -> 0.1.3. Run `npm i -g roughdraft@latest` to update.",
    );
  });

  it("does not add an update notice to JSON command output", async () => {
    const test = createTestDependencies();
    const documentPath = path.join(projectDir, "draft.md");
    fs.writeFileSync(documentPath, "# Draft\n");

    const exitCode = await runCli(
      ["open", documentPath, "--no-watch", "--json"],
      {
        ...test.deps,
        resolveUpdateStatus: async () => ({
          currentVersion: "0.1.1",
          latestVersion: "0.1.3",
          updateAvailable: true,
          updateCommand: "npm i -g roughdraft@latest",
        }),
      },
    );
    const payload = parseOnlyJsonLog<{ opened: boolean }>(test.logs);

    expect(exitCode).toBe(0);
    expect(payload.opened).toBe(true);
  });

  it("keeps the original command result when the update check fails", async () => {
    const test = createTestDependencies();
    const documentPath = path.join(projectDir, "draft.md");
    fs.writeFileSync(documentPath, "# Draft\n");

    const exitCode = await runCli(["open", documentPath, "--no-watch"], {
      ...test.deps,
      resolveUpdateStatus: async () => {
        throw new Error("registry unavailable");
      },
    });

    expect(exitCode).toBe(0);
    expect(test.logs).not.toContain("registry unavailable");
  });

  it("reuses a connected document window before opening another browser window", async () => {
    const documentPath = path.join(projectDir, "draft.md");
    fs.writeFileSync(documentPath, "# Draft\n");

    let postedOpenRequest: { path?: string; url?: string } | null = null;
    let lastOpenedUrl: string | null = null;
    const deps = createCliDependencies({
      env: {
        ...process.env,
        ROUGHDRAFT_STATE_DIR: stateDir,
      },
      cwd: projectDir,
      fetchImpl: async (input, init) => {
        const url =
          input instanceof URL
            ? input
            : new URL(
                typeof input === "string" ? input : input.url,
                "http://localhost",
              );

        if (
          url.pathname === "/api/status" &&
          url.port === String(ROUGHDRAFT_DEFAULT_PORT)
        ) {
          return new Response(
            JSON.stringify({
              backend: "local-files",
              port: ROUGHDRAFT_DEFAULT_PORT,
              projectDir,
              serverRoot,
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }

        if (url.pathname === "/api/open-request" && init?.method === "POST") {
          postedOpenRequest = JSON.parse(String(init.body));
          return new Response(JSON.stringify({ delivered: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }

        throw new Error("connect ECONNREFUSED");
      },
      isProcessRunning: () => false,
      stopProcess: async () => {},
      spawnServerProcess: async () => {
        throw new Error("should not spawn");
      },
      openUrl: (url) => {
        lastOpenedUrl = url;
        return "browser";
      },
      log: () => {},
      error: () => {},
    });

    const exitCode = await runCli(["open", documentPath, "--no-watch"], deps);

    expect(exitCode).toBe(0);
    expect(postedOpenRequest).toEqual({
      path: documentPath,
      url: expectedOpenUrl(
        `http://localhost:${ROUGHDRAFT_DEFAULT_PORT}`,
        documentPath,
      ),
    });
    expect(lastOpenedUrl).toBeNull();
  });

  it("opens the default browser on macOS when Chrome is installed but not the default browser", () => {
    const opened: Array<{ command: string; args: string[] }> = [];
    const openUrl = createDefaultOpenUrl({
      env: {},
      platform: "darwin",
      spawnSyncCommand: (command, args) => {
        if (command === "plutil") {
          expect(args?.join(" ")).toContain(
            "com.apple.launchservices.secure.plist",
          );
          return {
            status: 0,
            stdout: JSON.stringify([
              {
                LSHandlerURLScheme: "http",
                LSHandlerRoleAll: "com.apple.Safari",
              },
            ]),
          } as ReturnType<typeof import("node:child_process").spawnSync>;
        }

        if (command === "open" && args?.[0] === "-Ra") {
          return {
            status: 0,
            stdout: "",
          } as ReturnType<typeof import("node:child_process").spawnSync>;
        }

        throw new Error(`unexpected spawnSync command ${command}`);
      },
      openDetachedCommand: (command, args) => {
        opened.push({ command, args });
      },
    });

    const mode = openUrl("http://localhost:4020/?file=draft.md");

    expect(mode).toBe("browser");
    expect(opened).toEqual([
      { command: "open", args: ["http://localhost:4020/?file=draft.md"] },
    ]);
  });

  it("opens a Chrome app window on macOS when Chrome is the default browser", () => {
    const opened: Array<{ command: string; args: string[] }> = [];
    const openUrl = createDefaultOpenUrl({
      env: {},
      platform: "darwin",
      spawnSyncCommand: (command, args) => {
        if (command === "plutil") {
          return {
            status: 0,
            stdout: JSON.stringify([
              {
                LSHandlerURLScheme: "http",
                LSHandlerRoleAll: "com.google.Chrome",
              },
            ]),
          } as ReturnType<typeof import("node:child_process").spawnSync>;
        }

        if (command === "open" && args?.[0] === "-Ra") {
          return {
            status: 0,
            stdout: "",
          } as ReturnType<typeof import("node:child_process").spawnSync>;
        }

        throw new Error(`unexpected spawnSync command ${command}`);
      },
      openDetachedCommand: (command, args) => {
        opened.push({ command, args });
      },
    });

    const mode = openUrl("http://localhost:4020/?file=draft.md");

    expect(mode).toBe("chrome-app");
    expect(opened).toEqual([
      {
        command: "open",
        args: [
          "-na",
          "Google Chrome",
          "--args",
          "--app=http://localhost:4020/?file=draft.md",
        ],
      },
    ]);
  });

  it("opens the default browser on Windows without macOS browser detection", () => {
    const opened: Array<{ command: string; args: string[] }> = [];
    const openUrl = createDefaultOpenUrl({
      env: {},
      platform: "win32",
      spawnSyncCommand: () => {
        throw new Error("macOS browser detection should not run on Windows");
      },
      openDetachedCommand: (command, args) => {
        opened.push({ command, args });
      },
    });

    const mode = openUrl("http://localhost:4020/?file=draft.md");

    expect(mode).toBe("browser");
    expect(opened).toEqual([
      {
        command: "cmd",
        args: ["/c", "start", "", "http://localhost:4020/?file=draft.md"],
      },
    ]);
  });

  it("opens the default browser on Linux without macOS browser detection", () => {
    const opened: Array<{ command: string; args: string[] }> = [];
    const openUrl = createDefaultOpenUrl({
      env: {},
      platform: "linux",
      spawnSyncCommand: () => {
        throw new Error("macOS browser detection should not run on Linux");
      },
      openDetachedCommand: (command, args) => {
        opened.push({ command, args });
      },
    });

    const mode = openUrl("http://localhost:4020/?file=draft.md");

    expect(mode).toBe("browser");
    expect(opened).toEqual([
      {
        command: "xdg-open",
        args: ["http://localhost:4020/?file=draft.md"],
      },
    ]);
  });

  it("prints only the document URL from open --print-url", async () => {
    const test = createTestDependencies();
    const documentPath = path.join(projectDir, "draft.md");
    fs.writeFileSync(documentPath, "# Draft\n");

    const exitCode = await runCli(
      ["open", documentPath, "--print-url"],
      test.deps,
    );
    const persisted = JSON.parse(
      fs.readFileSync(getServerStateFilePath(test.deps.env), "utf8"),
    ) as { port: number };

    expect(exitCode).toBe(0);
    expect(test.logs).toEqual([
      expectedOpenUrl(`http://localhost:${persisted.port}`, documentPath),
    ]);
    expect(test.getLastOpenedUrl()).toBeNull();
  });

  it("emits JSON from open --no-watch --json without scraping human prose", async () => {
    const test = createTestDependencies();
    const documentPath = path.join(projectDir, "draft.md");
    fs.writeFileSync(documentPath, "# Draft\n");

    const exitCode = await runCli(
      ["open", documentPath, "--no-watch", "--json"],
      test.deps,
    );
    const persisted = JSON.parse(
      fs.readFileSync(getServerStateFilePath(test.deps.env), "utf8"),
    ) as { port: number };
    const payload = parseOnlyJsonLog<{
      opened: boolean;
      url: string;
      serverUrl: string;
      path: string;
      openMode: string;
    }>(test.logs);

    expect(exitCode).toBe(0);
    expect(payload).toEqual({
      opened: true,
      url: expectedOpenUrl(`http://localhost:${persisted.port}`, documentPath),
      serverUrl: `http://localhost:${persisted.port}`,
      path: documentPath,
      openMode: "disabled",
    });
  });

  it("prefers the live dev frontend URL when it matches this checkout", async () => {
    const documentPath = path.join(projectDir, "draft.md");
    fs.writeFileSync(documentPath, "# Draft\n");
    fs.writeFileSync(
      devFrontendStateFile,
      `${JSON.stringify(
        {
          apiPort: 3000,
          appPort: 5173,
          mode: "full-dev",
          repoRoot: serverRoot,
          startedAt: new Date().toISOString(),
          url: "http://localhost:5173",
        },
        null,
        2,
      )}\n`,
    );

    let lastOpenedUrl: string | null = null;
    let spawnCount = 0;

    const deps = createCliDependencies({
      env: {
        ...process.env,
        ROUGHDRAFT_STATE_DIR: stateDir,
        ROUGHDRAFT_DEV_FRONTEND_STATE_FILE: devFrontendStateFile,
      },
      cwd: projectDir,
      fetchImpl: async (input, init) => {
        const url =
          input instanceof URL
            ? input
            : new URL(
                typeof input === "string" ? input : input.url,
                "http://localhost",
              );

        if (url.pathname === "/api/status" && url.port === "5173") {
          return new Response(
            JSON.stringify({
              backend: "local-files",
              projectDir,
              serverRoot,
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }

        return fetch(input, init);
      },
      spawnServerProcess: async () => {
        spawnCount += 1;
        throw new Error("should not spawn");
      },
      isProcessRunning: (pid) => runningPids.has(pid),
      stopProcess: async (pid) => {
        const server = serverByPid.get(pid);
        if (server) {
          await server.close();
        }
        serverByPid.delete(pid);
        portByPid.delete(pid);
        runningPids.delete(pid);
      },
      openUrl: (url) => {
        lastOpenedUrl = url;
        return "disabled";
      },
      log: () => {},
      error: () => {},
    });

    const exitCode = await runCli(["open", documentPath, "--no-watch"], deps);

    expect(exitCode).toBe(0);
    expect(spawnCount).toBe(0);
    expect(lastOpenedUrl).toBe(
      expectedOpenUrl("http://localhost:5173", documentPath),
    );
  });

  it("posts the default open watcher to the dev API behind the live frontend", async () => {
    const documentPath = path.join(projectDir, "draft.md");
    fs.writeFileSync(documentPath, "# Draft\n");
    fs.writeFileSync(
      devFrontendStateFile,
      `${JSON.stringify(
        {
          apiPort: 3000,
          appPort: 5173,
          mode: "full-dev",
          repoRoot: serverRoot,
          startedAt: new Date().toISOString(),
          url: "http://localhost:5173",
        },
        null,
        2,
      )}\n`,
    );

    let lastOpenedUrl: string | null = null;
    let watchUrl: string | null = null;
    let spawnCount = 0;

    const deps = createCliDependencies({
      env: {
        ...process.env,
        ROUGHDRAFT_STATE_DIR: stateDir,
        ROUGHDRAFT_DEV_FRONTEND_STATE_FILE: devFrontendStateFile,
      },
      cwd: projectDir,
      fetchImpl: async (input, _init) => {
        const url =
          input instanceof URL
            ? input
            : new URL(
                typeof input === "string" ? input : input.url,
                "http://localhost",
              );

        if (url.pathname === "/api/status" && url.port === "5173") {
          return new Response(
            JSON.stringify({
              backend: "local-files",
              port: 3000,
              projectDir,
              serverRoot,
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }

        if (url.pathname === "/api/review-events/watch") {
          watchUrl = url.toString();
          return new Response(
            JSON.stringify({
              events: [{ documentPath, type: "review.completed" }],
              timedOut: false,
              nextSequence: 2,
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }

        throw new Error(`Unexpected request: ${url.toString()}`);
      },
      spawnServerProcess: async () => {
        spawnCount += 1;
        throw new Error("should not spawn");
      },
      isProcessRunning: () => false,
      stopProcess: async () => {},
      openUrl: (url) => {
        lastOpenedUrl = url;
        return "disabled";
      },
      log: () => {},
      error: () => {},
      resolveUpdateStatus: noUpdateStatus,
    });

    const exitCode = await runCli(
      ["open", documentPath, "--json", "--batch-window", "0"],
      deps,
    );

    expect(exitCode).toBe(0);
    expect(spawnCount).toBe(0);
    expect(lastOpenedUrl).toBe(
      expectedOpenUrl("http://localhost:5173", documentPath),
    );
    expect(watchUrl).toBe("http://localhost:3000/api/review-events/watch");
  });

  it("falls back to the api server URL when the dev frontend hint is stale", async () => {
    const documentPath = path.join(projectDir, "draft.md");
    fs.writeFileSync(documentPath, "# Draft\n");
    fs.writeFileSync(
      devFrontendStateFile,
      `${JSON.stringify(
        {
          apiPort: 3000,
          appPort: 5173,
          mode: "full-dev",
          repoRoot: serverRoot,
          startedAt: new Date().toISOString(),
          url: "http://localhost:5173",
        },
        null,
        2,
      )}\n`,
    );

    const test = createTestDependencies();
    const exitCode = await runCli(
      ["open", documentPath, "--no-watch"],
      test.deps,
    );
    const persisted = JSON.parse(
      fs.readFileSync(getServerStateFilePath(test.deps.env), "utf8"),
    ) as { port: number };

    expect(exitCode).toBe(0);
    expect(test.getSpawnCount()).toBe(1);
    expect(test.getLastOpenedUrl()).toBe(
      expectedOpenUrl(`http://localhost:${persisted.port}`, documentPath),
    );
  });

  it("uses the preview-web frontend URL when that workflow is active", async () => {
    const documentPath = path.join(projectDir, "draft.md");
    fs.writeFileSync(documentPath, "# Draft\n");
    fs.writeFileSync(
      devFrontendStateFile,
      `${JSON.stringify(
        {
          apiPort: null,
          appPort: 5174,
          mode: "preview-web",
          repoRoot: serverRoot,
          startedAt: new Date().toISOString(),
          url: "http://localhost:5174",
        },
        null,
        2,
      )}\n`,
    );

    let lastOpenedUrl: string | null = null;
    let spawnCount = 0;

    const deps = createCliDependencies({
      env: {
        ...process.env,
        ROUGHDRAFT_STATE_DIR: stateDir,
        ROUGHDRAFT_DEV_FRONTEND_STATE_FILE: devFrontendStateFile,
      },
      cwd: projectDir,
      fetchImpl: async (input) => {
        const url =
          input instanceof URL
            ? input
            : new URL(
                typeof input === "string" ? input : input.url,
                "http://localhost",
              );

        if (url.href === "http://localhost:5174/") {
          return new Response("<!doctype html><html></html>", {
            status: 200,
            headers: { "Content-Type": "text/html" },
          });
        }

        throw new Error("connect ECONNREFUSED");
      },
      spawnServerProcess: async () => {
        spawnCount += 1;
        throw new Error("should not spawn");
      },
      isProcessRunning: () => false,
      stopProcess: async () => {},
      openUrl: (url) => {
        lastOpenedUrl = url;
        return "disabled";
      },
      log: () => {},
      error: () => {},
    });

    const exitCode = await runCli(["open", documentPath, "--no-watch"], deps);

    expect(exitCode).toBe(0);
    expect(spawnCount).toBe(0);
    expect(lastOpenedUrl).toBe(
      expectedOpenUrl("http://localhost:5174", documentPath),
    );
  });

  it("rejects missing markdown files before opening", async () => {
    const test = createTestDependencies();
    const missingPath = path.join(projectDir, "missing.md");

    const exitCode = await runCli(["open", missingPath], test.deps);

    expect(exitCode).toBe(1);
    expect(test.getSpawnCount()).toBe(0);
    expect(test.errors).toContain(`Path not found: ${missingPath}`);
    expect(test.getLastOpenedUrl()).toBeNull();
  });

  it("keeps the record of a server an agent starts while the old one stops", async () => {
    const test = createTestDependencies();
    await runCli(["start"], test.deps);
    const stateFile = path.join(stateDir, "server.json");
    const oldState = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    const { stopProcess } = test.deps;
    const newState = { ...oldState, pid: oldState.pid + 1 };

    await runCli(["stop"], {
      ...test.deps,
      stopProcess: async (pid) => {
        await stopProcess(pid);
        fs.writeFileSync(stateFile, JSON.stringify(newState));
      },
    });

    expect(JSON.parse(fs.readFileSync(stateFile, "utf8"))).toEqual(newState);
  });

  it.each([
    ["nothing answers on its port", false, "Roughdraft is not running."],
    ["another server answers on its port", true, "had already stopped"],
  ])("leaves a process alone that took a stopped server's pid, when %s", async (_when, answers, message) => {
    const test = createTestDependencies();
    await runCli(["start"], test.deps);
    const stateFile = path.join(stateDir, "server.json");
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    if (answers) {
      fs.writeFileSync(stateFile, JSON.stringify({ ...state, pid: 999_999 }));
    } else {
      await test.deps.stopProcess(state.pid);
    }
    const stopped: number[] = [];

    await runCli(["stop"], {
      ...test.deps,
      isProcessRunning: () => true,
      stopProcess: async (pid) => {
        stopped.push(pid);
      },
    });

    expect(stopped).toEqual([]);
    expect([...test.logs, ...test.errors].join("\n")).toContain(message);
    expect(fs.existsSync(stateFile)).toBe(false);
  });

  it("records the server that is running when two commands start one at once", async () => {
    const test = createTestDependencies();
    const { spawnServerProcess } = test.deps;
    let winner: number | undefined;

    const { server } = await ensureServerRunning(
      {
        ...test.deps,
        // The other command's server takes the port first; ours exits.
        spawnServerProcess: async (options) => {
          winner = (await spawnServerProcess(options)).pid;
          return { pid: 999_999 };
        },
      },
      { projectDir },
    );

    expect(server.pid).toBe(winner);
    expect(await runCli(["stop"], test.deps)).toBe(0);
    expect(runningPids.size).toBe(0);
  });

  it("starts one server when two commands need one at the same moment", async () => {
    const test = createTestDependencies();

    const [one, other] = await Promise.all([
      ensureServerRunning(test.deps, { projectDir }),
      ensureServerRunning(test.deps, { projectDir }),
    ]);

    expect(test.getSpawnCount()).toBe(1);
    expect(other.server.url).toBe(one.server.url);
  });

  it("starts a server after a command was killed while starting one", async () => {
    const test = createTestDependencies();
    const { pid } = spawnSync(process.execPath, ["--version"]);
    const lock = `${getServerStateFilePath(test.deps.env)}.lock`;
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, String(pid));

    await ensureServerRunning(test.deps, { projectDir });

    expect(test.getSpawnCount()).toBe(1);
    expect(fs.existsSync(lock)).toBe(false);
  });

  it("stops the running server and removes persisted state", async () => {
    const test = createTestDependencies();

    await ensureServerRunning(test.deps, { projectDir });
    const stopExitCode = await runCli(["stop"], test.deps);
    const statusExitCode = await runCli(["status"], test.deps);

    expect(stopExitCode).toBe(0);
    expect(statusExitCode).toBe(1);
    expect(fs.existsSync(getServerStateFilePath(test.deps.env))).toBeFalsy();
    expect(test.logs).toContain(
      "Roughdraft is not running. Start it with `roughdraft start`.",
    );
  });

  it("returns successful JSON status when Roughdraft is not running", async () => {
    const test = createTestDependencies();

    const exitCode = await runCli(["status", "--json"], test.deps);
    const payload = parseOnlyJsonLog<{
      running: boolean;
      stateFile: string;
    }>(test.logs);

    expect(exitCode).toBe(0);
    expect(payload).toEqual({
      running: false,
      stateFile: getServerStateFilePath(test.deps.env),
    });
  });

  it("emits JSON from status when Roughdraft is running", async () => {
    const test = createTestDependencies();
    const result = await ensureServerRunning(test.deps, { projectDir });

    const exitCode = await runCli(["status", "--json"], test.deps);
    const payload = parseOnlyJsonLog<{
      running: boolean;
      url: string;
      port: number;
      pid: number;
      startedAt: string;
      stateFile: string;
      managed: boolean;
    }>(test.logs);

    expect(exitCode).toBe(0);
    expect(payload).toEqual({
      running: true,
      url: result.server.url,
      port: result.server.port,
      pid: result.server.pid,
      startedAt: result.server.startedAt,
      stateFile: getServerStateFilePath(test.deps.env),
      managed: true,
    });
  });

  it("prints watch and mcp in top-level help", async () => {
    const test = createTestDependencies();

    const exitCode = await runCli(["--help"], test.deps);

    expect(exitCode).toBe(0);
    expect(test.logs.join("\n")).toContain("watch <path>");
    expect(test.logs.join("\n")).toContain("mcp");
  });

  it("tells an agent that polls the command to keep waiting", async () => {
    const test = createTestDependencies();
    const documentPath = path.join(projectDir, "plan.md");
    fs.writeFileSync(documentPath, "# Plan\n");
    await ensureServerRunning(test.deps, { projectDir });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });

    try {
      await runCli(["watch", documentPath], {
        ...test.deps,
        fetchImpl: async (input, init) => {
          if (!String(input).endsWith("/api/review-events/watch")) {
            return test.deps.fetchImpl(input, init);
          }
          vi.advanceTimersByTime(2 * 60_000);
          return Response.json({ events: [] });
        },
      });
    } finally {
      vi.useRealTimers();
    }

    expect(test.logs.filter((line) => line.includes("keep waiting"))).toEqual([
      "No review yet after 1 min. They're still reading, so keep waiting on this command.",
      "No review yet after 2 min. They're still reading, so keep waiting on this command.",
    ]);
  });

  it("waits for a review completed event from watch --json", async () => {
    const test = createTestDependencies();
    const documentPath = path.join(projectDir, "draft.md");
    fs.writeFileSync(documentPath, "# Draft\n");

    const watchPromise = runCli(
      [
        "watch",
        documentPath,
        "--json",
        "--timeout",
        "2",
        "--batch-window",
        "0",
      ],
      test.deps,
    );

    let persisted: { port: number } | null = null;
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const stateFile = getServerStateFilePath(test.deps.env);
      if (fs.existsSync(stateFile)) {
        persisted = JSON.parse(fs.readFileSync(stateFile, "utf8")) as {
          port: number;
        };
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(persisted).not.toBeNull();
    await fetch(`http://localhost:${persisted?.port}/api/review-events`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        projectPath: projectDir,
        path: "draft.md",
        overallComment: "Please prioritize the CLI contract.",
      }),
    });

    const exitCode = await watchPromise;
    const payload = parseOnlyJsonLog<{
      timedOut: boolean;
      events: Array<{
        documentPath: string;
        overallComment?: string;
        type: string;
      }>;
    }>(test.logs);

    expect(exitCode).toBe(0);
    expect(payload.timedOut).toBe(false);
    expect(payload.events).toHaveLength(1);
    expect(payload.events[0]).toMatchObject({
      documentPath,
      overallComment: "Please prioritize the CLI contract.",
      type: "review.completed",
    });
  });

  it("prints the open feedback in a Markdown file once the review is done", async () => {
    const test = createTestDependencies();
    const documentPath = path.join(projectDir, "draft.md");
    const details = (id: string, by = "user", extra = "") =>
      `{id="${id}" by="${by}" at="2026-04-28T12:00:00.000Z"${extra}}`;
    fs.writeFileSync(
      documentPath,
      [
        `Run {==this\ncommand==}{>>Where?<<}${details("c1")}{>>In the repo.<<}${details("c2", "AI", ' re="c1"')}.`,
        "",
        "```ts",
        "const retries = 3;",
        "const delay = 500;",
        "```",
        "",
        `{>>Why this delay?&NewLine;&NewLine;Is it tested?<<}${details("c3", "user", ' quote="const" occurrence="2"')}`,
        "",
        "```text",
        `{==example==}{>>Not feedback<<}${details("c9")}`,
        "```",
        "",
        `Then {~~wait~>stop~~}${details("s1")}{++ now++}${details("s2")}{-- please--}${details("s3", "user", ' with="s1"')}.`,
        "",
        "```sh",
        "make build",
        "```",
        "",
        `{>>Which target?<<}${details("c5", "user", ' quote="make all"')}`,
        "",
        `{==Settled==}{>>Done?<<}${details("c4", "user", ' status="resolved"')}.`,
        "",
      ].join("\n"),
    );
    const { server } = await ensureServerRunning(test.deps, { projectDir });
    await fetch(`${server.url}/api/review-events`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        projectPath: projectDir,
        path: "draft.md",
        overallComment: "Nearly there.",
      }),
    });

    const exitCode = await runCli(
      ["watch", documentPath, "--replay", "--timeout", "2"],
      test.deps,
    );

    expect(exitCode).toBe(0);
    expect(test.logs.slice(test.logs.indexOf("Open feedback:"))).toEqual([
      "Open feedback:",
      'c1  "this command" (line 1)',
      "    user: Where?",
      "    AI: In the repo.",
      'c3  "const" (line 6)',
      "    user: Why this delay?\n\n    Is it tested?",
      "s1  line 15",
      '    user: replace "wait" with "stop"',
      "s2  line 15",
      '    user: add " now"',
      "s3  line 15, with s1",
      '    user: delete " please"',
      'c5  "make all" (no longer in the code; comment on line 21)',
      "    user: Which target?",
      "c10  whole document",
      "    user: Nearly there.",
    ]);
  });

  it("opens an HTML artifact and prints its pinned comments after Done Reviewing", async () => {
    const test = createTestDependencies();
    const artifactPath = path.join(projectDir, "report.html");
    fs.writeFileSync(
      artifactPath,
      '<!doctype html><title>Report</title><button id="export">Export CSV</button>',
    );

    const openPromise = runCli(
      ["open", artifactPath, "--timeout", "5", "--batch-window", "0"],
      test.deps,
    );

    const query = new URLSearchParams({
      projectPath: projectDir,
      path: "report.html",
    });
    let baseUrl: string | null = null;
    for (let attempt = 0; attempt < 100 && !baseUrl; attempt += 1) {
      const stateFile = getServerStateFilePath(test.deps.env);
      if (fs.existsSync(stateFile)) {
        const { port } = JSON.parse(fs.readFileSync(stateFile, "utf8")) as {
          port: number;
        };
        const status = await fetch(
          `http://localhost:${port}/api/review-events/status?${query}`,
        ).then((response) => response.json());
        if (status.watching) baseUrl = `http://localhost:${port}`;
      }
      if (!baseUrl) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(baseUrl).not.toBeNull();
    expect(test.getLastOpenedUrl()).toBe(
      expectedOpenUrl(baseUrl as string, artifactPath),
    );

    await fetch(`${baseUrl}/api/html-artifact/threads?${query}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        body: "Make this the primary action",
        anchor: {
          selector: "#export",
          tag: "button",
          text: "Export CSV",
          html: '<button id="export">Export CSV</button>',
          rect: { x: 8, y: 8, width: 90, height: 20 },
          viewport: { width: 1280, height: 800 },
          point: { x: 0.5, y: 0.5 },
        },
      }),
    });
    await fetch(`${baseUrl}/api/review-events`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectPath: projectDir, path: "report.html" }),
    });

    expect(await openPromise).toBe(0);
    expect(test.logs).toEqual(
      expect.arrayContaining([
        `Review completed for ${artifactPath}.`,
        "Open comments (1):",
        'c1  <button> "Export CSV"',
        "    selector: #export",
        "    seen at: 1280px wide",
        "    user: Make this the primary action",
        `Full review, including element details: ${artifactPath}.roughdraft.json`,
      ]),
    );
  });

  it.each([
    { mode: "browser", flags: [] },
    { mode: "--no-open", flags: ["--no-open"] },
  ])("stops before opening or watching when the HTML review cannot be published ($mode)", async ({
    flags,
  }) => {
    const test = createTestDependencies();
    const artifactPath = path.join(projectDir, "plan.html");
    fs.writeFileSync(artifactPath, "<!doctype html><p>Next round</p>");
    fs.writeFileSync(htmlReviewPathFor(artifactPath), "invalid JSON");

    const exitCode = await runCli(
      ["open", artifactPath, "--timeout", "0.05", ...flags],
      test.deps,
    );

    expect(exitCode).toBe(1);
    expect(test.errors.join("\n")).toContain("is not valid JSON");
    expect(test.getLastOpenedUrl()).toBeNull();
    expect(test.logs.join("\n")).not.toContain("Waiting");
  });

  it("explains HTML artifact feedback in help html", async () => {
    const test = createTestDependencies();

    expect(await runCli(["help", "html"], test.deps)).toBe(0);
    const help = test.logs.join("\n");
    expect(help).toContain("report.html.roughdraft.json");
    expect(help).toContain(
      "id, selector, tag, text, html, rect, viewport, point",
    );
    // Comments on selected words lead with the words.
    expect(help).toContain('c2  "stream it as rows come back"');
    expect(help).toContain(
      "`quote` is present when the reviewer selected words",
    );
  });

  it("teaches an agent to write a plan as an HTML artifact, with an example", async () => {
    const test = createTestDependencies();

    expect(await runCli(["help", "plan"], test.deps)).toBe(0);
    const help = test.logs.join("\n");
    expect(help).toContain("A stable id on everything you may revise");
    expect(help).toContain("If they ask for Markdown");
    // The example ships with the app and is printed whole, ids and all.
    expect(help).toContain('<section id="risks">');
    expect(help).toContain("</html>");
  });

  it("replies to and resolves HTML artifact threads from the shell", async () => {
    const test = createTestDependencies();
    const artifactPath = path.join(projectDir, "plan.html");
    fs.writeFileSync(artifactPath, "<!doctype html><p id=goal>Goal</p>");
    updateHtmlReview(artifactPath, (review) =>
      addHtmlReviewThread(review, { body: "Why this goal?", anchor: null }),
    );
    updateHtmlReview(artifactPath, (review) =>
      recordHtmlReviewRound(review, {
        submission: {
          html: "<!doctype html><p id=goal>Goal</p>",
          status: "sent",
        },
      }),
    );

    expect(
      await runCli(
        [
          "reply",
          artifactPath,
          "c1",
          "Because of the outage.",
          "--by",
          "Claude",
        ],
        test.deps,
      ),
    ).toBe(0);
    expect(
      await runCli(
        ["resolve", artifactPath, "c1", "--summary", "Explained", "--json"],
        test.deps,
      ),
    ).toBe(0);

    const review = readHtmlReview(artifactPath);
    expect(review.submission?.threads[0]).toMatchObject({
      status: "open",
      replies: [],
    });
    const [thread] = review.threads;
    expect(thread).toMatchObject({
      status: "resolved",
      resolvedBy: "AI",
      resolution: "Explained",
      replies: [{ id: "r1", body: "Because of the outage.", by: "Claude" }],
    });
    expect(test.logs[0]).toBe("Replied to c1 (r1).");
  });

  describe("reply and resolve on a Markdown file", () => {
    const at = "2026-12-28T10:00:00.000Z";
    const text = "# Plan\n\nShip on {==Friday==}{>>Why Friday?<<}{#c1}.\n";
    const writePlan = () => {
      const documentPath = path.join(projectDir, "plan.md");
      fs.writeFileSync(
        documentPath,
        `${text}\n---\ncomments:\n  c1: { by: user, at: "${at}" }\n  c2: { body: Too long., by: user, at: "${at}" }\n`,
      );
      return documentPath;
    };

    it.each([
      ["a comment tied to text", "c1"],
      ["an overall comment", "c2"],
    ])("answers %s without touching the document's text", async (_, id) => {
      const test = createTestDependencies();
      const documentPath = writePlan();

      expect(
        await runCli(
          ["reply", documentPath, id, "Done", "--by", "Claude"],
          test.deps,
        ),
      ).toBe(0);
      expect(
        await runCli(
          ["resolve", documentPath, id, "--summary", "Reworked"],
          test.deps,
        ),
      ).toBe(0);

      expect(test.logs).toEqual([`Replied to ${id} (c3).`, `Resolved ${id}.`]);
      const markdown = fs.readFileSync(documentPath, "utf8");
      expect(markdown.split("\n---\n")[0]).toBe(text);
      expect(markdown).toContain("resolved: Reworked");
      const { items } = extractRoughdraftReviewIndex(markdown);
      expect(items.find((item) => item.id === "c3")).toMatchObject({
        parentId: id,
        author: "Claude",
        text: "Done",
      });
      expect(
        items
          .filter((item) => item.status !== "resolved")
          .map((item) => item.id),
      ).toEqual([id === "c1" ? "c2" : "c1"]);
    });

    it("resolves the whole thread when given the id of a reply in it", async () => {
      const test = createTestDependencies();
      const documentPath = writePlan();
      await runCli(["reply", documentPath, "c1", "Done", "--json"], test.deps);

      expect(
        await runCli(["resolve", documentPath, "c3", "--json"], test.deps),
      ).toBe(0);

      expect(test.logs.map((line) => JSON.parse(line))).toEqual([
        { ok: true, documentPath, id: "c3", thread: "c1" },
        { ok: true, documentPath, id: "c1", status: "resolved" },
      ]);
    });

    it("explains why a resolved thread takes no reply and leaves the file alone", async () => {
      const test = createTestDependencies();
      const documentPath = writePlan();
      await runCli(["resolve", documentPath, "c2"], test.deps);
      const before = fs.readFileSync(documentPath, "utf8");

      expect(
        await runCli(["reply", documentPath, "c2", "One more"], test.deps),
      ).toBe(1);

      expect(test.errors.join("\n")).toContain("Thread c2 is resolved");
      expect(fs.readFileSync(documentPath, "utf8")).toBe(before);
    });
  });

  it("refuses to answer a comment that doesn't exist or a file it can't review", async () => {
    const test = createTestDependencies();
    const artifactPath = path.join(projectDir, "plan.html");
    const markdownPath = path.join(projectDir, "plan.md");
    fs.writeFileSync(artifactPath, "<!doctype html>");
    fs.writeFileSync(markdownPath, "# Plan\n");

    expect(await runCli(["resolve", artifactPath, "c9"], test.deps)).toBe(1);
    expect(await runCli(["reply", markdownPath, "c8", "Hi"], test.deps)).toBe(
      1,
    );
    expect(
      await runCli(
        ["reply", path.join(projectDir, "notes.txt"), "c1", "Hi"],
        test.deps,
      ),
    ).toBe(2);
    expect(test.errors.join("\n")).toContain('No comment with id "c9"');
    expect(test.errors.join("\n")).toContain("Review item not found: c8");
    expect(test.errors.join("\n")).toContain(
      "works on Markdown (.md) and HTML",
    );
  });

  it("opens a document and waits for the next review event by default from open --json", async () => {
    const test = createTestDependencies();
    const documentPath = path.join(projectDir, "draft.md");
    fs.writeFileSync(documentPath, "# Draft\n");
    let watchRequestBody: {
      timeoutSeconds?: number;
      batchWindowSeconds?: number;
    } | null = null;
    const deps = {
      ...test.deps,
      fetchImpl: async (input: Parameters<typeof fetch>[0], init) => {
        const url =
          input instanceof URL
            ? input
            : new URL(
                typeof input === "string" ? input : input.url,
                "http://localhost",
              );
        if (
          url.pathname === "/api/review-events/watch" &&
          typeof init?.body === "string"
        ) {
          watchRequestBody = JSON.parse(init.body) as {
            timeoutSeconds?: number;
            batchWindowSeconds?: number;
          };
        }
        return test.deps.fetchImpl(input, init);
      },
    };

    const watchPromise = runCli(
      ["open", documentPath, "--json", "--batch-window", "0"],
      deps,
    );

    let persisted: { port: number } | null = null;
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const stateFile = getServerStateFilePath(test.deps.env);
      if (fs.existsSync(stateFile)) {
        persisted = JSON.parse(fs.readFileSync(stateFile, "utf8")) as {
          port: number;
        };
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(persisted).not.toBeNull();
    for (let attempt = 0; attempt < 400; attempt += 1) {
      if (watchRequestBody) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(watchRequestBody).toMatchObject({
      batchWindowSeconds: 0,
    });
    expect(watchRequestBody).not.toHaveProperty("timeoutSeconds");
    await fetch(`http://localhost:${persisted?.port}/api/review-events`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectPath: projectDir, path: "draft.md" }),
    });

    const exitCode = await watchPromise;
    const payload = parseOnlyJsonLog<{
      timedOut: boolean;
      events: Array<{ documentPath: string; type: string }>;
    }>(test.logs);

    expect(exitCode).toBe(0);
    expect(test.getLastOpenedUrl()).toContain(encodeURIComponent(documentPath));
    expect(payload).toMatchObject({
      timedOut: false,
      events: [
        {
          documentPath,
          type: "review.completed",
        },
      ],
    });
  });

  it("cleans stale state during status checks", async () => {
    const test = createTestDependencies();
    const stateFilePath = getServerStateFilePath(test.deps.env);

    fs.mkdirSync(path.dirname(stateFilePath), { recursive: true });
    fs.writeFileSync(
      stateFilePath,
      JSON.stringify({
        port: 3999,
        pid: 999999,
        startedAt: new Date().toISOString(),
        url: "http://localhost:3999",
      }),
    );

    const exitCode = await runCli(["status"], test.deps);

    expect(exitCode).toBe(1);
    expect(fs.existsSync(stateFilePath)).toBeFalsy();
  });

  it("reports and reuses an unmanaged server when the tracked pid is stale", async () => {
    const logs: string[] = [];
    const stateFilePath = path.join(stateDir, "server.json");

    fs.mkdirSync(path.dirname(stateFilePath), { recursive: true });
    fs.writeFileSync(
      stateFilePath,
      JSON.stringify({
        port: ROUGHDRAFT_DEFAULT_PORT,
        pid: 424242,
        startedAt: new Date().toISOString(),
        url: `http://localhost:${ROUGHDRAFT_DEFAULT_PORT}`,
      }),
    );

    const deps = createCliDependencies({
      env: {
        ...process.env,
        ROUGHDRAFT_STATE_DIR: stateDir,
      },
      cwd: projectDir,
      fetchImpl: async (input) => {
        const url =
          input instanceof URL
            ? input
            : new URL(
                typeof input === "string" ? input : input.url,
                "http://localhost",
              );

        if (
          url.pathname === "/api/status" &&
          url.port === String(ROUGHDRAFT_DEFAULT_PORT)
        ) {
          return new Response(
            JSON.stringify({
              backend: "local-files",
              port: ROUGHDRAFT_DEFAULT_PORT,
              projectDir,
              serverRoot,
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }

        throw new Error("connect ECONNREFUSED");
      },
      isProcessRunning: () => false,
      stopProcess: async () => {},
      spawnServerProcess: async () => {
        throw new Error("should not spawn");
      },
      openUrl: () => "disabled",
      log: (message) => logs.push(message),
      error: () => {},
    });

    const documentPath = path.join(projectDir, "draft.md");
    fs.writeFileSync(documentPath, "# Draft\n");

    const statusExitCode = await runCli(["status"], deps);
    const openExitCode = await runCli(
      ["open", documentPath, "--no-watch"],
      deps,
    );

    expect(statusExitCode).toBe(0);
    expect(openExitCode).toBe(0);
    expect(logs).toContain(
      `Roughdraft is running at http://localhost:${ROUGHDRAFT_DEFAULT_PORT}`,
    );
    expect(logs).toContain(
      `This server is not managed by ${getServerStateFilePath(deps.env)}.`,
    );
    expect(fs.existsSync(stateFilePath)).toBeFalsy();
  });

  it("rejects directories before opening", async () => {
    const test = createTestDependencies();

    const exitCode = await runCli(["open", projectDir], test.deps);

    expect(exitCode).toBe(1);
    expect(test.getSpawnCount()).toBe(0);
    expect(test.errors).toContain(
      `Roughdraft can only open Markdown (.md) or HTML (.html, .htm) files: ${projectDir}`,
    );
    expect(test.getLastOpenedUrl()).toBeNull();
  });

  it("cleans stale state and warns when another Roughdraft instance owns the port during stop", async () => {
    const errors: string[] = [];
    const stateFilePath = path.join(stateDir, "server.json");

    fs.mkdirSync(path.dirname(stateFilePath), { recursive: true });
    fs.writeFileSync(
      stateFilePath,
      JSON.stringify({
        port: ROUGHDRAFT_DEFAULT_PORT,
        pid: 424242,
        startedAt: new Date().toISOString(),
        url: `http://localhost:${ROUGHDRAFT_DEFAULT_PORT}`,
      }),
    );

    const deps = createCliDependencies({
      env: {
        ...process.env,
        ROUGHDRAFT_STATE_DIR: stateDir,
      },
      cwd: projectDir,
      fetchImpl: async (input) => {
        const url =
          input instanceof URL
            ? input
            : new URL(
                typeof input === "string" ? input : input.url,
                "http://localhost",
              );

        if (
          url.pathname === "/api/status" &&
          url.port === String(ROUGHDRAFT_DEFAULT_PORT)
        ) {
          return new Response(
            JSON.stringify({
              backend: "local-files",
              port: ROUGHDRAFT_DEFAULT_PORT,
              projectDir,
              serverRoot,
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }

        throw new Error("connect ECONNREFUSED");
      },
      isProcessRunning: () => false,
      stopProcess: async () => {},
      spawnServerProcess: async () => {
        throw new Error("should not spawn");
      },
      openUrl: () => "disabled",
      log: () => {},
      error: (message) => errors.push(message),
    });

    const stopExitCode = await runCli(["stop"], deps);

    expect(stopExitCode).toBe(1);
    expect(errors).toContain(
      `Roughdraft had already stopped as process 424242, but another Roughdraft instance is still running at http://localhost:${ROUGHDRAFT_DEFAULT_PORT}.`,
    );
    expect(fs.existsSync(stateFilePath)).toBeFalsy();
  });

  it("stops a confidently identified unmanaged server with stop --all", async () => {
    const logs: string[] = [];
    let unmanagedRunning = true;
    let stoppedPid: number | null = null;

    const deps = createCliDependencies({
      env: {
        ...process.env,
        ROUGHDRAFT_STATE_DIR: stateDir,
      },
      cwd: projectDir,
      fetchImpl: async (input) => {
        const url =
          input instanceof URL
            ? input
            : new URL(
                typeof input === "string" ? input : input.url,
                "http://localhost",
              );

        if (
          unmanagedRunning &&
          url.pathname === "/api/status" &&
          url.port === String(ROUGHDRAFT_DEFAULT_PORT)
        ) {
          return new Response(
            JSON.stringify({
              backend: "local-files",
              pid: 4242,
              port: ROUGHDRAFT_DEFAULT_PORT,
              projectDir,
              serverRoot,
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }

        throw new Error("connect ECONNREFUSED");
      },
      isProcessRunning: (pid) => unmanagedRunning && pid === 4242,
      stopProcess: async (pid) => {
        stoppedPid = pid;
        unmanagedRunning = false;
      },
      spawnServerProcess: async () => {
        throw new Error("should not spawn");
      },
      openUrl: () => "disabled",
      log: (message) => logs.push(message),
      error: () => {},
    });

    const exitCode = await runCli(["stop", "--all"], deps);

    expect(exitCode).toBe(0);
    expect(stoppedPid).toBe(4242);
    expect(logs).toContain(
      `Stopped unmanaged Roughdraft at http://localhost:${ROUGHDRAFT_DEFAULT_PORT}.`,
    );
  });

  it("documents extended review syntax in criticmarkup help", async () => {
    const test = createTestDependencies();

    const exitCode = await runCli(["help", "criticmarkup"], test.deps);

    expect(exitCode).toBe(0);
    expect(test.logs).toContain("When adding new review feedback:");
    expect(test.logs).toContain(
      "  Prefer compact references like {>>Comment<<}{#c1} with metadata in final YAML endmatter.",
    );
    expect(test.logs).toContain(
      "  Use `c1`, `c2`, etc. for comment ids and `s1`, `s2`, etc. for suggested-change ids.",
    );
    expect(test.logs).toContain("Suggested changes with ids:");
    expect(test.logs).toContain("  Add {++one concrete example++}{#s1}.");
    expect(test.logs).toContain(
      "  Replace {~~vague phrasing~>specific wording~~}{#s2}.",
    );
    expect(test.logs).toContain("Reply to an existing comment:");
    expect(test.logs).toContain(
      "  Existing inline attribute metadata is still accepted for compatibility.",
    );
    expect(test.logs).toContain(
      "  Comment ids are document-local and usually look like `c1`, `c2`, `c3`.",
    );
    expect(test.logs).toContain(
      "  Treat CriticMarkup inside fenced code blocks as literal example text.",
    );
    expect(test.logs).toContain(
      "  https://roughdraft.md/spec/roughdraft-flavored-markdown.md",
    );
  });

  it("prints copyable criticmarkup suggestion examples with required YAML metadata", async () => {
    const test = createTestDependencies();

    const exitCode = await runCli(["help", "criticmarkup"], test.deps);
    const example = extractHelpExample(
      test.logs,
      "Suggested changes with ids:",
      "Reply to an existing comment:",
    );
    const validation = validateRoughdraftMarkdown(example);

    expect(exitCode).toBe(0);
    expect(example).toContain("suggestions:");
    expect(example).toContain("  s1:");
    expect(example).toContain("  s2:");
    expect(validation.diagnostics).toEqual([]);
    expect(validation.summary.suggestions).toBe(2);
  });

  it("points general help to agent setup", async () => {
    const test = createTestDependencies();

    const exitCode = await runCli(["help"], test.deps);

    expect(exitCode).toBe(0);
    expect(test.logs).toContain(
      "  help agent         Print the agent setup prompt",
    );
    expect(test.logs.join("\n")).toContain("roughdraft agent-setup --install");
  });

  it("prints a copyable agent setup prompt", async () => {
    const test = createTestDependencies();

    const exitCode = await runCli(["help", "agent"], test.deps);

    expect(exitCode).toBe(0);
    expect(test.logs).toContain(
      "To set up your coding agent, paste this into it:",
    );
    expect(test.logs).toContain(
      "Install Roughdraft for me by running `curl -fsSL https://raw.githubusercontent.com/dbredvick/roughdraft/main/install.sh | bash`, then read the plans-and-options-in-roughdraft skill it adds and use it when I ask for a plan.",
    );
  });

  it("keeps CLAUDE.md as a short compatibility shim to AGENTS.md", () => {
    const claudePath = path.join(serverRoot, "CLAUDE.md");
    const claude = fs.readFileSync(claudePath, "utf8");

    expect(claude.length).toBeLessThan(200);
    expect(claude).toContain("@AGENTS.md");
    expect(claude).toContain("compatibility shim");
    expect(fs.lstatSync(claudePath).isSymbolicLink()).toBe(false);
  });

  it("treats removed install command as an unknown command", async () => {
    const test = createTestDependencies();

    const exitCode = await runCli(["install"], test.deps);

    expect(exitCode).toBe(2);
    expect(test.errors).toContain("Unknown command: install.");
    expect(test.logs).toEqual([]);
  });

  it("names the fork in --version, after the bare version", async () => {
    const test = createTestDependencies();

    const exitCode = await runCli(["--version"], test.deps);

    expect(exitCode).toBe(0);
    expect(test.logs).toHaveLength(1);
    expect(test.logs[0]).toMatch(
      /^\d+\.\d+\.\d+\S* \(HTML review fork, github\.com\/dbredvick\/roughdraft, /,
    );
  });

  it("shows per-command help", async () => {
    const test = createTestDependencies();

    const exitCode = await runCli(["open", "--help"], test.deps);

    expect(exitCode).toBe(0);
    expect(test.logs).toContain(
      "  roughdraft open <path> [--no-open] [--no-watch] [--print-url] [--port <port>]",
    );
    expect(test.logs).toContain(
      "  --no-watch           Open the file without waiting",
    );
    expect(test.logs).toContain(
      "  --timeout <seconds>  Maximum watch time; omitted means no timeout",
    );
  });

  it("shows doctor help with the optional markdown path", async () => {
    const test = createTestDependencies();

    const exitCode = await runCli(["doctor", "--help"], test.deps);

    expect(exitCode).toBe(0);
    expect(test.logs).toContain("  roughdraft doctor [path] [--json]");
  });

  it("rejects unknown command typos with suggestions", async () => {
    const test = createTestDependencies();

    const exitCode = await runCli(["stats"], test.deps);

    expect(exitCode).toBe(2);
    expect(test.errors).toContain(
      "Unknown command: stats. Did you mean status?",
    );
  });

  it("supports agent-setup as a direct setup helper", async () => {
    const test = createTestDependencies();

    const exitCode = await runCli(["agent-setup"], test.deps);

    expect(exitCode).toBe(0);
    expect(test.logs.join("\n")).toContain("roughdraft agent-setup --install");
  });

  it("installs the planning skill for Claude Code and Codex, and updates it", async () => {
    const test = createTestDependencies();
    const home = path.join(tempDir, "agent-home");
    const deps = { ...test.deps, env: { ...test.deps.env, HOME: home } };
    const claudeSkill = path.join(
      home,
      ".claude/skills/plans-and-options-in-roughdraft/SKILL.md",
    );
    const codexSkill = path.join(
      home,
      ".agents/skills/plans-and-options-in-roughdraft/SKILL.md",
    );

    expect(await runCli(["agent-setup", "--install"], deps)).toBe(0);
    const installed = fs.readFileSync(claudeSkill, "utf8");
    expect(installed).toMatch(/^---\nname: plans-and-options-in-roughdraft\n/);
    expect(fs.readFileSync(codexSkill, "utf8")).toBe(installed);

    fs.writeFileSync(claudeSkill, `${installed}\nAn older version.\n`);
    expect(await runCli(["agent-setup", "--install"], deps)).toBe(0);
    expect(fs.readFileSync(claudeSkill, "utf8")).toBe(installed);
  });

  it("leaves a roughdraft skill the user wrote alone", async () => {
    const test = createTestDependencies();
    const home = path.join(tempDir, "agent-home");
    const deps = { ...test.deps, env: { ...test.deps.env, HOME: home } };
    const claudeSkill = path.join(
      home,
      ".claude/skills/plans-and-options-in-roughdraft/SKILL.md",
    );
    fs.mkdirSync(path.dirname(claudeSkill), { recursive: true });
    fs.writeFileSync(
      claudeSkill,
      "---\nname: plans-and-options-in-roughdraft\n---\nMine.\n",
    );

    expect(await runCli(["agent-setup", "--install"], deps)).toBe(0);

    expect(fs.readFileSync(claudeSkill, "utf8")).toContain("Mine.");
    expect(test.logs.join("\n")).toContain(
      "left ~/.claude/skills/plans-and-options-in-roughdraft/SKILL.md alone",
    );
  });

  it.each([
    [
      "only mentions Roughdraft's",
      (file: string) =>
        fs.writeFileSync(
          file,
          "---\nname: plans-and-options-in-roughdraft\n---\nAdapted from\nsource: https://github.com/dbredvick/roughdraft\n",
        ),
    ],
    [
      "is a link to a file that isn't there",
      (file: string) =>
        fs.symlinkSync(path.join(tempDir, "dotfiles-skill.md"), file),
    ],
  ])("leaves a skill alone that %s", async (_what, create) => {
    const test = createTestDependencies();
    const home = path.join(tempDir, "agent-home");
    const deps = { ...test.deps, env: { ...test.deps.env, HOME: home } };
    const claudeSkill = path.join(
      home,
      ".claude/skills/plans-and-options-in-roughdraft/SKILL.md",
    );
    fs.mkdirSync(path.dirname(claudeSkill), { recursive: true });
    create(claudeSkill);

    expect(await runCli(["agent-setup", "--install"], deps)).toBe(0);

    expect(test.logs.join("\n")).toContain(
      "left ~/.claude/skills/plans-and-options-in-roughdraft/SKILL.md alone",
    );
    expect(fs.existsSync(path.join(tempDir, "dotfiles-skill.md"))).toBe(false);
  });

  it("reports dev wrapper metadata from doctor --json", async () => {
    const logs: string[] = [];
    const wrapperPath = path.join(tempDir, "bin", "roughdraft-dev-lyon-v2");
    const devStateDir = path.join(
      tempDir,
      ".roughdraft",
      "dev",
      "roughdraft-dev-lyon-v2",
    );
    const deps = createCliDependencies({
      env: {
        ...process.env,
        ROUGHDRAFT_DEV_WRAPPER_NAME: "roughdraft-dev-lyon-v2",
        ROUGHDRAFT_DEV_WRAPPER_PATH: wrapperPath,
        ROUGHDRAFT_DEV_WRAPPER_REPO_ROOT: serverRoot,
        ROUGHDRAFT_STATE_DIR: devStateDir,
      },
      cwd: projectDir,
      fetchImpl: async () => {
        throw new Error("connect ECONNREFUSED");
      },
      log: (message) => logs.push(message),
      error: () => {},
    });

    const exitCode = await runCli(["doctor", "--json"], deps);
    const payload = parseOnlyJsonLog<{
      devWrapper: {
        commandName: string;
        path: string;
        repoRoot: string;
        repoRootMatches: boolean;
        stateDir: string;
      };
    }>(logs);

    expect(exitCode).toBe(0);
    expect(payload.devWrapper).toEqual({
      commandName: "roughdraft-dev-lyon-v2",
      path: wrapperPath,
      repoRoot: serverRoot,
      repoRootMatches: true,
      stateDir: devStateDir,
    });
  });

  it("validates a conforming markdown file from doctor path", async () => {
    const test = createTestDependencies();
    const documentPath = path.join(projectDir, "draft.md");
    fs.writeFileSync(
      documentPath,
      'Please revisit {==this sentence==}{>>Needs a source.<<}{id="c1" by="user" at="2026-04-28T12:00:00.000Z"}.\n',
    );

    const exitCode = await runCli(["doctor", documentPath], test.deps);

    expect(exitCode).toBe(0);
    expect(test.logs).toContain("Roughdraft Markdown doctor: draft.md");
    expect(test.logs).toContain("Status: passed");
    expect(test.logs).toContain("Found 1 comment(s) and 0 suggestion(s).");
  });

  it("returns validation errors from doctor path", async () => {
    const test = createTestDependencies();
    const documentPath = path.join(projectDir, "draft.md");
    fs.writeFileSync(documentPath, "{>>Needs metadata<<}\n");

    const exitCode = await runCli(["doctor", documentPath], test.deps);

    expect(exitCode).toBe(1);
    expect(test.logs).toContain("Status: failed");
    expect(test.logs).toContain("Errors:");
    expect(test.logs).toContain(
      "  1:1  Missing required metadata attribute `id`.",
    );
  });

  it("emits JSON validation output from doctor path --json", async () => {
    const test = createTestDependencies();
    const documentPath = path.join(projectDir, "draft.md");
    fs.writeFileSync(
      documentPath,
      [
        '{>>First<<}{id="c1" by="user" at="2026-04-28T12:00:00.000Z"}',
        '{++Second++}{id="c1" by="user" at="2026-04-28T12:01:00.000Z"}',
      ].join("\n"),
    );

    const exitCode = await runCli(
      ["doctor", documentPath, "--json"],
      test.deps,
    );
    const payload = parseOnlyJsonLog<{
      kind: string;
      path: string;
      ok: boolean;
      errors: Array<{ code: string }>;
      summary: { comments: number; suggestions: number };
    }>(test.logs);

    expect(exitCode).toBe(1);
    expect(payload).toMatchObject({
      kind: "markdown",
      path: documentPath,
      ok: false,
      summary: {
        comments: 1,
        suggestions: 1,
      },
    });
    expect(payload.errors.map((error) => error.code)).toContain("duplicate-id");
  });

  it("rejects missing markdown files from doctor path before validation", async () => {
    const test = createTestDependencies();
    const documentPath = path.join(projectDir, "missing.md");

    const exitCode = await runCli(["doctor", documentPath], test.deps);

    expect(exitCode).toBe(2);
    expect(test.errors).toContain(`Path not found: ${documentPath}`);
  });

  it("rejects non-markdown doctor paths as usage errors", async () => {
    const test = createTestDependencies();
    const documentPath = path.join(projectDir, "draft.txt");
    fs.writeFileSync(documentPath, "# Draft\n");

    const exitCode = await runCli(["doctor", documentPath], test.deps);

    expect(exitCode).toBe(2);
    expect(test.errors).toContain(
      `Roughdraft doctor can only validate .md files: ${documentPath}`,
    );
  });

  it("starts a new server when the preferred port belongs to another checkout", async () => {
    const stateFilePath = path.join(stateDir, "server.json");
    const otherServerRoot = path.join(tempDir, "other-checkout");
    let spawnedPort: number | null = null;
    let spawnedProjectDir: string | null = null;
    let spawned = false;

    fs.mkdirSync(path.dirname(stateFilePath), { recursive: true });
    fs.writeFileSync(
      stateFilePath,
      JSON.stringify({
        port: ROUGHDRAFT_DEFAULT_PORT,
        pid: 424242,
        startedAt: new Date().toISOString(),
        url: `http://localhost:${ROUGHDRAFT_DEFAULT_PORT}`,
      }),
    );

    const deps = createCliDependencies({
      env: {
        ...process.env,
        ROUGHDRAFT_STATE_DIR: stateDir,
      },
      cwd: projectDir,
      fetchImpl: async (input) => {
        const url =
          input instanceof URL
            ? input
            : new URL(
                typeof input === "string" ? input : input.url,
                "http://localhost",
              );

        if (url.pathname !== "/api/status") {
          throw new Error("Unexpected request");
        }

        if (url.port === String(ROUGHDRAFT_DEFAULT_PORT)) {
          return new Response(
            JSON.stringify({
              backend: "local-files",
              port: ROUGHDRAFT_DEFAULT_PORT,
              projectDir: path.join(tempDir, "other-project"),
              serverRoot: otherServerRoot,
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }

        if (url.port === String(ROUGHDRAFT_DEFAULT_PORT + 1) && spawned) {
          return new Response(
            JSON.stringify({
              backend: "local-files",
              port: ROUGHDRAFT_DEFAULT_PORT + 1,
              projectDir,
              serverRoot,
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }

        throw new Error("connect ECONNREFUSED");
      },
      findAvailablePortImpl: async () => ROUGHDRAFT_DEFAULT_PORT + 1,
      spawnServerProcess: async ({ port, projectDir: nextProjectDir }) => {
        spawned = true;
        spawnedPort = port;
        spawnedProjectDir = nextProjectDir;
        return { pid: 1001 };
      },
      isProcessRunning: (pid) => pid === 424242,
      stopProcess: async () => {},
      openUrl: () => "disabled",
      log: () => {},
      error: () => {},
    });

    const result = await ensureServerRunning(deps, { projectDir });

    expect(result.reused).toBe(false);
    expect(spawnedPort).toBe(ROUGHDRAFT_DEFAULT_PORT + 1);
    expect(spawnedProjectDir).toBe(projectDir);
    expect(result.server.port).toBe(ROUGHDRAFT_DEFAULT_PORT + 1);
  });
});

describe("runCli open in remote mode", () => {
  let tempDir: string;
  let projectDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "roughdraft-cli-remote-"));
    projectDir = path.join(tempDir, "project");
    fs.mkdirSync(projectDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  async function startRemoteHost(remoteDocumentToken?: string): Promise<{
    url: string;
    close: () => Promise<void>;
  }> {
    const { app } = createApp({
      homeDir: tempDir,
      remoteDocumentToken,
      staticDirPath: tempDir,
    });
    const server = createHttpServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve()),
    );
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Failed to bind remote host");
    }
    return {
      url: `http://127.0.0.1:${address.port}`,
      close: () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        }),
    };
  }

  it("prints register failure and exits 1 when the remote host is unreachable", async () => {
    const filePath = path.join(projectDir, "draft.md");
    fs.writeFileSync(filePath, "# hello\n");

    const logs: string[] = [];
    const errors: string[] = [];

    const exitCode = await runCli(["open", filePath], {
      env: { ROUGHDRAFT_HOST: "http://127.0.0.1:1" },
      cwd: projectDir,
      log: (m) => logs.push(m),
      error: (m) => errors.push(m),
      openUrl: () => "disabled",
      resolveUpdateStatus: async () => ({
        currentVersion: "0.1.0",
        latestVersion: "0.1.0",
        updateAvailable: false,
        updateCommand: "",
      }),
    });

    expect(exitCode).toBe(1);
    expect(errors.join("\n")).toContain("Could not register remote session");
  });

  it("rejects non-.md targets in remote mode without contacting the host", async () => {
    const filePath = path.join(projectDir, "notes.txt");
    fs.writeFileSync(filePath, "hello");

    const errors: string[] = [];
    let fetchCalls = 0;

    const exitCode = await runCli(["open", filePath], {
      env: { ROUGHDRAFT_HOST: "http://127.0.0.1:1" },
      cwd: projectDir,
      log: () => {},
      error: (m) => errors.push(m),
      openUrl: () => "disabled",
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response("", { status: 200 });
      },
      resolveUpdateStatus: async () => ({
        currentVersion: "0.1.0",
        latestVersion: "0.1.0",
        updateAvailable: false,
        updateCommand: "",
      }),
    });

    expect(exitCode).toBe(1);
    expect(fetchCalls).toBe(0);
    expect(errors.join("\n")).toContain(
      "Roughdraft can only open Markdown (.md) or HTML (.html, .htm) files",
    );
  });

  it("registers a session, opens the viewer URL, and writes save events to disk", {
    timeout: 15_000,
  }, async () => {
    const remote = await startRemoteHost();
    try {
      const filePath = path.join(projectDir, "draft.md");
      fs.writeFileSync(filePath, "before\n");

      const logs: string[] = [];
      const errors: string[] = [];
      let openedUrl: string | null = null;

      const cliPromise = runCli(["open", filePath], {
        env: { ROUGHDRAFT_HOST: remote.url },
        cwd: projectDir,
        log: (m) => logs.push(m),
        error: (m) => errors.push(m),
        openUrl: (url) => {
          openedUrl = url;
          return "disabled";
        },
        resolveUpdateStatus: async () => ({
          currentVersion: "0.1.0",
          latestVersion: "0.1.0",
          updateAvailable: false,
          updateCommand: "",
        }),
      });

      // Wait for the CLI to register and open the SSE channel.
      const deadline = Date.now() + 4000;
      while (openedUrl === null && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(openedUrl).not.toBeNull();
      const sessionId = new URL(
        openedUrl as unknown as string,
      ).searchParams.get("session");
      expect(sessionId).toBeTruthy();

      // Wait until the server actually has the SSE client connected before PUTting.
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Trigger a save event by PUTting new content.
      const putResponse = await fetch(
        `${remote.url}/api/remote-document/${sessionId}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: "after\n" }),
        },
      );
      expect(putResponse.status).toBe(200);

      // Wait until the file on disk reflects the save.
      const writeDeadline = Date.now() + 4000;
      while (
        fs.readFileSync(filePath, "utf-8") !== "after\n" &&
        Date.now() < writeDeadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(fs.readFileSync(filePath, "utf-8")).toBe("after\n");

      // The host going away mid-review is not a finished review.
      await remote.close();
      const exitCode = await cliPromise;
      expect(exitCode).toBe(1);
      expect(
        logs.some((m) => m.includes("Opened remote Roughdraft session")),
      ).toBe(true);
    } finally {
      await remote.close();
    }
  });

  it.each([
    ["ends", 0, "Remote session disconnected."],
    ["breaks", 1, "Lost connection to remote host"],
  ])("saves for as long as the review takes, until the connection %s", async (how, exitCode, message) => {
    const filePath = path.join(projectDir, "draft.md");
    fs.writeFileSync(filePath, "before\n");
    const output: string[] = [];
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    vi.useFakeTimers();
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error("Timed out")), ms);
      return controller.signal;
    });
    try {
      const cli = runCli(["open", filePath], {
        env: { ROUGHDRAFT_HOST: "http://review.example" },
        cwd: projectDir,
        log: (line) => output.push(line),
        error: (line) => output.push(line),
        openUrl: () => "disabled",
        resolveUpdateStatus: async () => ({
          currentVersion: "0.1.0",
          latestVersion: "0.1.0",
          updateAvailable: false,
          updateCommand: "",
        }),
        // Like fetch, the signal stays attached to the body.
        fetchImpl: async (input, init) => {
          if (!String(input).includes("/events")) return Response.json({});
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                stream = controller;
                init?.signal?.addEventListener("abort", () =>
                  controller.error(init.signal?.reason),
                );
              },
            }),
          );
        },
      });
      await vi.waitFor(() => expect(stream).toBeDefined());
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);

      stream?.enqueue(
        new TextEncoder().encode(
          'event: save\ndata: {"content":"after\\n"}\n\n',
        ),
      );
      await vi.waitFor(() =>
        expect(fs.readFileSync(filePath, "utf8")).toBe("after\n"),
      );
      if (how === "ends") stream?.close();
      else stream?.error(new Error("socket hang up"));

      expect(await cli).toBe(exitCode);
      expect(output.join("\n")).toContain(message);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("authenticates remote registration and the CLI save-back stream with ROUGHDRAFT_TOKEN", {
    timeout: 15_000,
  }, async () => {
    const remote = await startRemoteHost("secret-token");
    try {
      const filePath = path.join(projectDir, "draft.md");
      fs.writeFileSync(filePath, "before\n");

      const logs: string[] = [];
      const errors: string[] = [];
      let openedUrl: string | null = null;

      const cliPromise = runCli(["open", filePath], {
        env: {
          ROUGHDRAFT_HOST: remote.url,
          ROUGHDRAFT_TOKEN: "secret-token",
        },
        cwd: projectDir,
        log: (m) => logs.push(m),
        error: (m) => errors.push(m),
        openUrl: (url) => {
          openedUrl = url;
          return "disabled";
        },
        resolveUpdateStatus: async () => ({
          currentVersion: "0.1.0",
          latestVersion: "0.1.0",
          updateAvailable: false,
          updateCommand: "",
        }),
      });

      const openDeadline = Date.now() + 4000;
      while (openedUrl === null && Date.now() < openDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(openedUrl).not.toBeNull();

      const parsedOpenedUrl = new URL(openedUrl as unknown as string);
      const sessionId = parsedOpenedUrl.searchParams.get("session");
      expect(sessionId).toBeTruthy();
      expect(parsedOpenedUrl.searchParams.get("token")).toBe("secret-token");

      await new Promise((resolve) => setTimeout(resolve, 100));

      const putResponse = await fetch(
        `${remote.url}/api/remote-document/${sessionId}`,
        {
          method: "PUT",
          headers: {
            Authorization: "Bearer secret-token",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ content: "after-token\n" }),
        },
      );
      expect(putResponse.status).toBe(200);

      const writeDeadline = Date.now() + 4000;
      while (
        fs.readFileSync(filePath, "utf-8") !== "after-token\n" &&
        Date.now() < writeDeadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(fs.readFileSync(filePath, "utf-8")).toBe("after-token\n");

      await remote.close();
      expect(await cliPromise).toBe(1);
      expect(errors).toEqual([
        expect.stringContaining("Lost connection to remote host"),
      ]);
      expect(
        logs.some((m) => m.includes("Opened remote Roughdraft session")),
      ).toBe(true);
    } finally {
      await remote.close();
    }
  });

  it("writes remote saves to disk without altering markdown constructs", {
    timeout: 15_000,
  }, async () => {
    const remote = await startRemoteHost();
    try {
      const filePath = path.join(projectDir, "roundtrip.md");
      const originalContent = [
        "---",
        "title: Remote Roundtrip",
        "---",
        "",
        "# Remote Roundtrip",
        "",
        "{>>Keep this comment<<}",
        "{++new text++}",
        "{--old text--}",
        "{~~old~>new~~}",
        "{==highlight==}",
        "",
        "| A | B |",
        "| - | - |",
        "| 1 | 2 |",
        "",
        "- [ ] task",
        "",
        "```md",
        "{>>literal example<<}",
        "```",
        "",
        "Inline `{>>literal<<}` and [local](./neighbor.md).",
        "",
        "<aside>supported html</aside>",
        "",
      ].join("\n");
      const savedContent = originalContent.replace(
        "# Remote Roundtrip",
        "# Remote Roundtrip Edited",
      );
      fs.writeFileSync(filePath, originalContent);

      const logs: string[] = [];
      const errors: string[] = [];
      let openedUrl: string | null = null;

      const cliPromise = runCli(["open", filePath], {
        env: { ROUGHDRAFT_HOST: remote.url },
        cwd: projectDir,
        log: (m) => logs.push(m),
        error: (m) => errors.push(m),
        openUrl: (url) => {
          openedUrl = url;
          return "disabled";
        },
        resolveUpdateStatus: async () => ({
          currentVersion: "0.1.0",
          latestVersion: "0.1.0",
          updateAvailable: false,
          updateCommand: "",
        }),
      });

      const openDeadline = Date.now() + 4000;
      while (openedUrl === null && Date.now() < openDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(openedUrl).not.toBeNull();

      const sessionId = new URL(
        openedUrl as unknown as string,
      ).searchParams.get("session");
      expect(sessionId).toBeTruthy();

      await new Promise((resolve) => setTimeout(resolve, 100));

      const loaded = await fetch(
        `${remote.url}/api/remote-document/${sessionId}`,
      );
      expect(loaded.status).toBe(200);
      const payload = (await loaded.json()) as { version: string };

      const putResponse = await fetch(
        `${remote.url}/api/remote-document/${sessionId}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            content: savedContent,
            expectedVersion: payload.version,
          }),
        },
      );
      expect(putResponse.status).toBe(200);

      const writeDeadline = Date.now() + 4000;
      while (
        fs.readFileSync(filePath, "utf-8") !== savedContent &&
        Date.now() < writeDeadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(fs.readFileSync(filePath, "utf-8")).toBe(savedContent);

      await remote.close();
      expect(await cliPromise).toBe(1);
      expect(errors).toEqual([
        expect.stringContaining("Lost connection to remote host"),
      ]);
      expect(
        logs.some((m) => m.includes("Saved") && m.includes("roundtrip.md")),
      ).toBe(true);
    } finally {
      await remote.close();
    }
  });

  it("keeps the CLI save-back stream when a browser also watches the remote session", {
    timeout: 15_000,
  }, async () => {
    const remote = await startRemoteHost();
    let browserEventsReader: ReadableStreamDefaultReader<Uint8Array> | null =
      null;

    try {
      const filePath = path.join(projectDir, "draft.md");
      fs.writeFileSync(filePath, "before\n");

      const logs: string[] = [];
      const errors: string[] = [];
      let openedUrl: string | null = null;
      let cliSettled = false;

      const cliPromise = runCli(["open", filePath], {
        env: { ROUGHDRAFT_HOST: remote.url },
        cwd: projectDir,
        log: (m) => logs.push(m),
        error: (m) => errors.push(m),
        openUrl: (url) => {
          openedUrl = url;
          return "disabled";
        },
        resolveUpdateStatus: async () => ({
          currentVersion: "0.1.0",
          latestVersion: "0.1.0",
          updateAvailable: false,
          updateCommand: "",
        }),
      }).finally(() => {
        cliSettled = true;
      });

      const openDeadline = Date.now() + 4000;
      while (openedUrl === null && Date.now() < openDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(openedUrl).not.toBeNull();

      const sessionId = new URL(
        openedUrl as unknown as string,
      ).searchParams.get("session");
      expect(sessionId).toBeTruthy();

      await new Promise((resolve) => setTimeout(resolve, 100));

      const browserEvents = await fetch(
        `${remote.url}/api/remote-document/${sessionId}/events?role=viewer`,
      );
      expect(browserEvents.status).toBe(200);
      browserEventsReader = browserEvents.body?.getReader() ?? null;
      expect(browserEventsReader).not.toBeNull();

      const decoder = new TextDecoder();
      let connectedChunk = "";
      const browserConnectDeadline = Date.now() + 4000;
      while (
        !connectedChunk.includes("event: connected") &&
        Date.now() < browserConnectDeadline
      ) {
        const chunk = await browserEventsReader?.read();
        if (!chunk || chunk.done) break;
        connectedChunk += decoder.decode(chunk.value);
      }
      expect(connectedChunk).toContain("event: connected");

      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(cliSettled).toBe(false);

      const putResponse = await fetch(
        `${remote.url}/api/remote-document/${sessionId}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: "after-browser-watch\n" }),
        },
      );
      expect(putResponse.status).toBe(200);

      const writeDeadline = Date.now() + 4000;
      while (
        fs.readFileSync(filePath, "utf-8") !== "after-browser-watch\n" &&
        Date.now() < writeDeadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(fs.readFileSync(filePath, "utf-8")).toBe("after-browser-watch\n");

      await browserEventsReader?.cancel();
      await remote.close();
      expect(await cliPromise).toBe(1);
      expect(errors).toEqual([
        expect.stringContaining("Lost connection to remote host"),
      ]);
      expect(
        logs.some((m) => m.includes("Opened remote Roughdraft session")),
      ).toBe(true);
    } finally {
      await browserEventsReader?.cancel().catch(() => undefined);
      await remote.close();
    }
  });
});
