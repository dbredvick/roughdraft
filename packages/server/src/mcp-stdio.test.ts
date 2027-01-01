import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./index";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

/** The transport, met the way an MCP client meets it: a process and its pipes. */
describe("roughdraft mcp over stdio", () => {
  let tempDir: string;
  let server: http.Server;
  let origin: string;
  let child: ReturnType<typeof startMcp>;

  function startMcp() {
    const mcp = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `const { runCli } = await import(${JSON.stringify(new URL("./cli.ts", import.meta.url).href)});
        process.exit(await runCli(["mcp"]));`,
      ],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          ROUGHDRAFT_STATE_DIR: tempDir,
          TSX_TSCONFIG_PATH: fileURLToPath(
            new URL("../tsconfig.source.json", import.meta.url),
          ),
        },
        stdio: ["pipe", "pipe", "inherit"],
      },
    );
    const lines = createInterface({ input: mcp.stdout })[
      Symbol.asyncIterator
    ]();
    return {
      process: mcp,
      send: (message: unknown) =>
        mcp.stdin.write(
          `${typeof message === "string" ? message : JSON.stringify(message)}\n`,
        ),
      receive: async () => JSON.parse((await lines.next()).value),
    };
  }

  beforeEach(async () => {
    tempDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "roughdraft-mcp-stdio-")),
    );
    fs.writeFileSync(path.join(tempDir, "plan.md"), "# Plan\n");
    server = http.createServer(createApp().app);
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const { port } = server.address() as AddressInfo;
    origin = `http://127.0.0.1:${port}`;
    fs.writeFileSync(
      path.join(tempDir, "server.json"),
      JSON.stringify({ url: origin, port }),
    );
    child = startMcp();
  });

  afterEach(async () => {
    child.process.kill();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  async function watcherCount() {
    const query = new URLSearchParams({
      projectPath: tempDir,
      path: "plan.md",
    });
    const response = await fetch(`${origin}/api/review-events/status?${query}`);
    return (await response.json()).watcherCount;
  }

  const watch = (id: number) => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: {
      name: "roughdraft_watch_review_events",
      arguments: { documentPath: path.join(tempDir, "plan.md") },
    },
  });

  it("answers one line of JSON with one line of JSON, and survives a bad line", async () => {
    child.send({ jsonrpc: "2.0", id: 0, method: "initialize", params: {} });
    expect(await child.receive()).toMatchObject({
      id: 0,
      result: { serverInfo: { name: "roughdraft" } },
    });

    child.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    child.send("not json");
    expect(await child.receive()).toMatchObject({
      id: null,
      error: { code: -32700 },
    });

    child.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const { result } = await child.receive();
    expect(result.tools).toHaveLength(6);
  }, 15_000);

  it("stops listening for a review when the client cancels or goes away", async () => {
    child.send(watch(1));
    child.send(watch(2));
    await vi.waitFor(async () => expect(await watcherCount()).toBe(2), 10_000);

    child.send({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 1 },
    });
    await vi.waitFor(async () => expect(await watcherCount()).toBe(1), 5_000);
    // A cancelled request gets no answer, so the next line is this one's.
    child.send({ jsonrpc: "2.0", id: 3, method: "ping" });
    expect(await child.receive()).toEqual({
      jsonrpc: "2.0",
      id: 3,
      result: {},
    });

    child.process.stdin.end();
    const [code] = await once(child.process, "exit");
    expect(code).toBe(0);
    await vi.waitFor(async () => expect(await watcherCount()).toBe(0), 5_000);
  }, 25_000);
});
