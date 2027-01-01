import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createApp } from "./index.js";
import { createEventStreamReader, serveLiveEvents } from "./live-events.js";

describe("live events over a WebSocket", () => {
  let projectDir: string;
  let server: http.Server;
  let host: string;
  let sockets: WebSocket[];

  beforeEach(async () => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "roughdraft-live-"));
    fs.writeFileSync(path.join(projectDir, "plan.html"), "<h1>Plan</h1>");
    server = http.createServer(createApp({ projectDir }).app);
    serveLiveEvents(server);
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    sockets = [];
  });

  afterEach(async () => {
    for (const socket of sockets) socket.terminate();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  function planEvents(file = "plan.html") {
    return `/api/html-artifact/events?${new URLSearchParams({ projectPath: projectDir, path: file })}`;
  }

  /** The first event the page hears, or the status it was turned away with. */
  function firstEventOrRefusal(url: string, origin?: string) {
    const socket = new WebSocket(`ws://${host}${url}`, { origin });
    sockets.push(socket);
    return new Promise((resolve, reject) => {
      socket.on("message", (data) => resolve(JSON.parse(String(data)).event));
      socket.on("unexpected-response", (_request, response) =>
        resolve(response.statusCode),
      );
      socket.on("error", reject);
    });
  }

  it("carries a document's events to Roughdraft's own page", async () => {
    await expect(
      firstEventOrRefusal(planEvents(), `http://${host}`),
    ).resolves.toBe("connected");
  });

  it.each([
    ["another site", "https://example.com"],
    ["another local server", "http://127.0.0.1:1"],
    ["a sandboxed artifact", "null"],
    ["a client that doesn't say", undefined],
  ])("turns away %s", async (_who, origin) => {
    await expect(firstEventOrRefusal(planEvents(), origin)).resolves.toBe(403);
  });

  it("passes on the endpoint's own refusal", async () => {
    await expect(
      firstEventOrRefusal(planEvents("missing.html"), `http://${host}`),
    ).resolves.toBe(404);
  });

  it("serves nothing but the event streams", async () => {
    await expect(
      firstEventOrRefusal("/api/review-events/watch", `http://${host}`),
    ).resolves.toBe(404);
  });

  it("keeps serving after a WebSocket request for an address that isn't a URL", async () => {
    await expect(
      firstEventOrRefusal("//", "https://example.com"),
    ).resolves.toBe(403);
    await expect(firstEventOrRefusal("//", `http://${host}`)).resolves.toBe(
      400,
    );
    expect((await fetch(`http://${host}/api/status`)).status).toBe(200);
  });

  it("reads events that arrive split across chunks, and skips keep-alives", () => {
    const events: unknown[] = [];
    const read = createEventStreamReader((event) => events.push(event));

    read("retry: 1000\n\n: keep-alive\n\nevent: cha");
    read('nge\ndata: {"version":"v2"}\n');
    read("\n");

    expect(events).toEqual([{ event: "change", data: '{"version":"v2"}' }]);
  });
});
