type LiveEventListener = (event: { data: string }) => void;

export interface LiveEvents {
  addEventListener(type: string, listener: LiveEventListener): void;
  close(): void;
}

const RECONNECT_MS = 1000;

/**
 * Listens to one of the server's event streams for as long as a document is
 * open. It works like EventSource, but over a WebSocket: browsers give all of a
 * site's tabs six EventSource connections to share, and the document opened
 * after those run out never loads. EventSource is the fallback for when
 * something between the browser and the server doesn't pass WebSockets on.
 */
export function openLiveEvents(path: string): LiveEvents {
  const listeners = new Map<string, Set<LiveEventListener>>();
  const url = new URL(path, window.location.origin);
  let closed = false;
  let everConnected = false;
  let reconnectTimer: number | undefined;
  let socket: WebSocket | null = null;
  let source: EventSource | null = null;

  const listenWithEventSource = () => {
    source = new EventSource(`${url.pathname}${url.search}`);
    for (const [type, typeListeners] of listeners) {
      for (const listener of typeListeners) {
        source.addEventListener(type, listener);
      }
    }
  };

  const connect = () => {
    const socketUrl = new URL(url);
    socketUrl.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    socket = new WebSocket(socketUrl);
    socket.onopen = () => {
      everConnected = true;
    };
    socket.onmessage = (message: MessageEvent<string>) => {
      const { event, data } = JSON.parse(message.data) as {
        event: string;
        data: string;
      };
      for (const listener of listeners.get(event) ?? []) listener({ data });
    };
    socket.onclose = () => {
      if (closed) return;
      if (everConnected) {
        reconnectTimer = window.setTimeout(connect, RECONNECT_MS);
      } else {
        listenWithEventSource();
      }
    };
  };

  if (typeof WebSocket === "undefined") listenWithEventSource();
  else connect();

  return {
    addEventListener(type, listener) {
      const typeListeners = listeners.get(type) ?? new Set();
      typeListeners.add(listener);
      listeners.set(type, typeListeners);
      source?.addEventListener(type, listener);
    },
    close() {
      closed = true;
      window.clearTimeout(reconnectTimer);
      socket?.close();
      source?.close();
    },
  };
}
