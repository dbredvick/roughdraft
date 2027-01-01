import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";

/**
 * Event streams a browser tab keeps open for as long as it shows a document.
 *
 * Browsers allow six HTTP/1.1 connections per site across all their tabs, so
 * a few open documents used them all up and the next one never loaded.
 * WebSockets are counted separately, so the app reads these streams through
 * one. The HTTP endpoints stay as they are and do the work.
 */
const LIVE_EVENT_PATHS = new Set([
  "/api/open-requests",
  "/api/markdown-file/events",
  "/api/html-artifact/events",
]);

/** Splits a `text/event-stream` body into its events, skipping comments. */
export function createEventStreamReader(
  onEvent: (event: { event: string; data: string }) => void,
) {
  let buffered = "";
  return (chunk: string) => {
    buffered += chunk;
    const blocks = buffered.split("\n\n");
    buffered = blocks.pop() ?? "";
    for (const block of blocks) {
      let event = "message";
      const data: string[] = [];
      for (const line of block.split("\n")) {
        if (line.startsWith("event: ")) event = line.slice(7);
        if (line.startsWith("data: ")) data.push(line.slice(6));
      }
      if (data.length > 0) onEvent({ event, data: data.join("\n") });
    }
  };
}

/**
 * Unlike fetch, a WebSocket can be opened by any page the user visits, and by
 * a sandboxed artifact. Only Roughdraft's own pages may listen.
 */
function isSameOrigin(request: http.IncomingMessage) {
  try {
    return new URL(request.headers.origin ?? "").host === request.headers.host;
  } catch {
    return false;
  }
}

function refuse(socket: Duplex, status: number) {
  socket.end(
    `HTTP/1.1 ${status} ${http.STATUS_CODES[status] ?? ""}\r\nConnection: close\r\n\r\n`,
  );
}

export function serveLiveEvents(server: http.Server) {
  const sockets = new WebSocketServer({ noServer: true });

  server.on("upgrade", (request, socket, head) => {
    socket.on("error", () => socket.destroy());

    // Any page can send this request, and an error here ends the server.
    if (!isSameOrigin(request)) return refuse(socket, 403);
    if (!URL.canParse(request.url ?? "", "http://localhost")) {
      return refuse(socket, 400);
    }
    const { pathname } = new URL(request.url ?? "", "http://localhost");
    if (!LIVE_EVENT_PATHS.has(pathname)) return refuse(socket, 404);

    const { address, port } = server.address() as AddressInfo;
    const stream = http.get({
      host: address,
      port,
      path: request.url,
      headers: { host: request.headers.host },
      agent: false,
    });
    const abandon = () => stream.destroy();
    socket.once("close", abandon);
    stream.once("error", () => refuse(socket, 502));
    stream.once("response", (response) => {
      if (response.statusCode !== 200) {
        stream.destroy();
        refuse(socket, response.statusCode ?? 502);
        return;
      }

      sockets.handleUpgrade(request, socket, head, (webSocket) => {
        webSocket.on("error", abandon);
        response.setEncoding("utf8");
        response.on(
          "data",
          createEventStreamReader((event) =>
            webSocket.send(JSON.stringify(event)),
          ),
        );
        response.on("error", () => webSocket.close());
        response.on("close", () => webSocket.close());
      });
    });
  });
}
