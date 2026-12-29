// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type LiveEvents, openLiveEvents } from "../src/live-events";

class FakeWebSocket {
  static opened: FakeWebSocket[] = [];
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (message: { data: string }) => void;
  constructor(readonly url: URL) {
    FakeWebSocket.opened.push(this);
  }
  close() {
    this.onclose?.();
  }
  say(event: string, data: string) {
    this.onmessage?.({ data: JSON.stringify({ event, data }) });
  }
}

class FakeEventSource {
  static opened: string[] = [];
  constructor(url: string) {
    FakeEventSource.opened.push(url);
  }
  addEventListener() {}
  close() {}
}

describe("openLiveEvents", () => {
  let events: LiveEvents;
  let heard: string[];

  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.opened = [];
    FakeEventSource.opened = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.stubGlobal("EventSource", FakeEventSource);
    heard = [];
    events = openLiveEvents("/api/markdown-file/events?path=a.md");
    events.addEventListener("change", ({ data }) => heard.push(data));
  });

  afterEach(() => {
    events.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("keeps listening after the server restarts", () => {
    const [first] = FakeWebSocket.opened;
    first.onopen?.();
    first.say("change", "before");
    first.close();
    vi.runOnlyPendingTimers();
    FakeWebSocket.opened[1].say("change", "after");

    expect(heard).toEqual(["before", "after"]);
  });

  it("falls back to EventSource when WebSockets can't get through", () => {
    FakeWebSocket.opened[0].close();

    expect(FakeEventSource.opened).toEqual([
      "/api/markdown-file/events?path=a.md",
    ]);
  });

  it("stays closed once the document is closed", () => {
    FakeWebSocket.opened[0].onopen?.();
    events.close();
    vi.runAllTimers();

    expect(FakeWebSocket.opened).toHaveLength(1);
    expect(FakeEventSource.opened).toEqual([]);
  });
});
