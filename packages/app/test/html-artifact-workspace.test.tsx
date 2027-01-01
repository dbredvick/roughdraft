import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HtmlArtifactWorkspace } from "../src/html-artifact/HtmlArtifactWorkspace";
import type { StorageBackend } from "../src/storage";

const ARTIFACT_READY = {
  type: "ready",
  title: "Pricing",
  path: "/api/html-artifact/frame/x/pricing.html",
};

// What the page says it is showing, which needn't be what the API last said.
const SHOWN_VERSION = "a".repeat(64);
const ARTIFACT_PARTS = {
  type: "parts",
  parts: [],
  outsidePartsHash: "b".repeat(64),
  version: SHOWN_VERSION,
};

const anchor = {
  selector: "#cta",
  tag: "button",
  text: "Choose Pro",
  html: '<button id="cta">Choose Pro</button>',
  rect: { x: 40, y: 60, width: 120, height: 36 },
  viewport: { width: 1280, height: 800 },
  point: { x: 0.5, y: 0.5 },
};

function review(threads: unknown[] = []) {
  return {
    format: "roughdraft-html-review",
    version: 1,
    artifact: "pricing.html",
    threads,
  };
}

const backend = {
  info: { kind: "local-files", label: "", detail: "", projectPath: "/p" },
  canManageProjects: true,
} as unknown as StorageBackend;

class FakeEventSource {
  static listeners = new Map<string, () => void>();
  addEventListener(type: string, listener: () => void) {
    FakeEventSource.listeners.set(type, listener);
  }
  close() {
    FakeEventSource.listeners.clear();
  }
}

function byTestId(container: HTMLElement, id: string) {
  return container.querySelector(`[data-testid="${id}"]`);
}

describe("HtmlArtifactWorkspace", () => {
  let container: HTMLDivElement;
  let root: Root;
  let fetchMock: ReturnType<typeof vi.fn>;
  let currentReview: ReturnType<typeof review>;

  beforeEach(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    // jsdom has no layout; give the frame overlay a desktop-sized box so pins
    // inside the visible area render.
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1000);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(700);
    currentReview = review();
    fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (
        init?.method === "POST" &&
        url.startsWith("/api/html-artifact/threads")
      ) {
        const body = JSON.parse(String(init.body));
        const thread = {
          id: "c1",
          body: body.body,
          by: "user",
          at: "2026-12-05T12:00:00.000Z",
          status: "open",
          anchor: body.anchor,
          replies: [],
        };
        currentReview = review([thread]);
        return Response.json(
          { thread, review: currentReview },
          { status: 201 },
        );
      }
      return Response.json({
        path: "pricing.html",
        title: "Pricing",
        version: "v1",
        frameUrl: "/api/html-artifact/frame/x/pricing.html",
        reviewPath: "/p/pricing.html.roughdraft.json",
        review: currentReview,
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", undefined);
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function render(storage = backend) {
    await act(async () => {
      root.render(
        <HtmlArtifactWorkspace
          backend={storage}
          projectPath="/p"
          relativePath="pricing.html"
          filenameLabel="pricing.html"
        />,
      );
    });
    await act(async () => {});
    const frame = byTestId(
      container,
      "html-artifact-frame",
    ) as HTMLIFrameElement;
    expect(frame).not.toBeNull();
    return frame;
  }

  async function fromFrame(
    frame: HTMLIFrameElement,
    data: Record<string, unknown>,
    source: MessageEventSource | null = frame.contentWindow,
  ) {
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { source: "roughdraft-artifact", ...data },
          source,
        }),
      );
    });
  }

  /** The page finishes loading, and describes itself whenever it is asked. */
  async function finishLoading(frame: HTMLIFrameElement) {
    const artifactWindow = frame.contentWindow as Window;
    vi.spyOn(artifactWindow, "postMessage").mockImplementation(
      (message: { type?: string; request?: string }) => {
        if (message.type !== "describe-parts") return;
        void fromFrame(frame, { ...ARTIFACT_PARTS, request: message.request });
      },
    );
    await fromFrame(frame, ARTIFACT_READY);
    await fromFrame(frame, ARTIFACT_PARTS);
  }

  const openThread = {
    id: "c1",
    body: "Make this the primary action",
    by: "user",
    at: "2026-12-05T12:00:00.000Z",
    status: "open",
    anchor,
    replies: [],
  };

  it("finishes a review only for the draft the page says it is showing", async () => {
    currentReview = review([openThread]);
    const completeReview = vi.fn(async () => ({ delivered: true }));
    const frame = await render({ ...backend, completeReview });
    const button = () =>
      byTestId(container, "review-handoff-button") as HTMLButtonElement;
    expect(button().disabled).toBe(true);

    await finishLoading(frame);
    expect(button().disabled).toBe(false);
    await act(async () => button().click());
    await vi.waitFor(() =>
      expect(completeReview).toHaveBeenCalledWith(
        "pricing.html",
        expect.objectContaining({ artifactVersion: SHOWN_VERSION }),
      ),
    );
  });

  it("doesn't send a review when the page reloads before it is sent", async () => {
    currentReview = review([openThread]);
    const completeReview = vi.fn(async () => ({ delivered: true }));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const frame = await render({ ...backend, completeReview });
    await finishLoading(frame);
    vi.spyOn(frame.contentWindow as Window, "postMessage").mockImplementation(
      (message: { type?: string; request?: string }) => {
        if (message.type !== "describe-parts") return;
        void fromFrame(frame, { type: "leaving" });
        void fromFrame(frame, ARTIFACT_READY);
        void fromFrame(frame, {
          ...ARTIFACT_PARTS,
          version: "c".repeat(64),
          request: message.request,
        });
      },
    );

    await act(async () =>
      (
        byTestId(container, "review-handoff-button") as HTMLButtonElement
      ).click(),
    );
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(
        "The draft reloaded before your review was sent.",
      ),
    );
    expect(completeReview).not.toHaveBeenCalled();
  });

  it("renders the artifact in a sandbox without same-origin access", async () => {
    const frame = await render();
    const sandbox = frame.getAttribute("sandbox") ?? "";
    expect(sandbox).toContain("allow-scripts");
    expect(sandbox).not.toContain("allow-same-origin");
    expect(frame.getAttribute("src")).toBe(
      "/api/html-artifact/frame/x/pricing.html",
    );
  });

  it("ignores bridge-shaped messages from anything but its own frame", async () => {
    const frame = await render();
    await fromFrame(frame, { type: "pick", anchor, rect: anchor.rect }, window);
    expect(byTestId(container, "html-artifact-composer")).toBeNull();
  });

  it("offers to finish the review when reopened with saved feedback and a waiting agent", async () => {
    currentReview = review([openThread]);
    await render({
      ...backend,
      getReviewWatchStatus: async () => ({ watching: true, watcherCount: 1 }),
    });

    expect(byTestId(container, "review-handoff-button")?.textContent).toBe(
      "Send review",
    );
  });

  it("can still send comments after the agent's command was cut off", async () => {
    currentReview = review([openThread]);
    await render({
      ...backend,
      getReviewWatchStatus: async () => ({ watching: false, watcherCount: 0 }),
    });

    expect(byTestId(container, "review-handoff-button")?.textContent).toBe(
      "Send review",
    );
  });

  it("says only that the review is saved when it is sent with no agent listening", async () => {
    currentReview = review([openThread]);
    const frame = await render({
      ...backend,
      getReviewWatchStatus: async () => ({ watching: false, watcherCount: 0 }),
      completeReview: async () => {
        currentReview = Object.assign(review(currentReview.threads), {
          submissionStatus: "saved",
          lastReview: { round: 1, at: "2026-12-05T12:01:00.000Z" },
        });
        // The server announces the saved review; the page reads it again.
        FakeEventSource.listeners.get("connected")?.();
        return { delivered: false };
      },
    } as unknown as StorageBackend);
    await finishLoading(frame);

    await act(async () => {
      (
        byTestId(container, "review-handoff-button") as HTMLButtonElement
      ).click();
    });

    await vi.waitFor(() =>
      act(async () => {
        const banner = byTestId(container, "html-artifact-waiting");
        expect(banner?.textContent ?? "").toContain("Review saved");
      }),
    );
    expect(
      byTestId(container, "review-handoff-button")?.textContent ?? "hidden",
    ).toBe("hidden");
  });

  it("doesn't call the review saved while it is still on its way to the agent", async () => {
    const submitted = (submissionStatus: string) =>
      Object.assign(review([openThread]), {
        submissionStatus,
        lastReview: { round: 1, at: "2026-12-05T12:01:00.000Z" },
      });
    currentReview = review([openThread]);
    let agentReceives = () => {};
    const frame = await render({
      ...backend,
      getReviewWatchStatus: async () => ({ watching: true, watcherCount: 1 }),
      completeReview: async () => {
        currentReview = submitted("saved");
        FakeEventSource.listeners.get("connected")?.();
        await new Promise<void>((resolve) => {
          agentReceives = resolve;
        });
        currentReview = submitted("sent");
        return { delivered: true };
      },
    } as unknown as StorageBackend);
    await finishLoading(frame);

    const button = () => byTestId(container, "review-handoff-button");
    const banner = () => byTestId(container, "html-artifact-waiting");
    await act(async () => (button() as HTMLButtonElement).click());
    await vi.waitFor(() =>
      act(async () =>
        expect(byTestId(container, "html-artifact-comment-toggle")).toBeNull(),
      ),
    );
    expect(button()?.textContent).toBe("Sending");
    expect(banner()).toBeNull();

    await act(async () => agentReceives());
    expect(button()?.textContent).toBe("Sent");
    expect(banner()?.textContent).toContain("Waiting for an update");
  });

  it("gives the reviewer a message to paste when no agent received the review", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    currentReview = { ...review(), submissionStatus: "saved" };
    await render();

    await act(async () => {
      (
        byTestId(container, "html-artifact-copy-handoff") as HTMLButtonElement
      ).click();
    });

    expect(writeText).toHaveBeenCalledWith(
      "I am done reviewing this file: /p/pricing.html",
    );
  });

  it("turns a pick into a saved, pinned comment", async () => {
    const frame = await render();
    await fromFrame(frame, ARTIFACT_READY);
    await fromFrame(frame, { type: "pick", anchor, rect: anchor.rect });

    const input = byTestId(
      container,
      "html-artifact-composer-input",
    ) as HTMLTextAreaElement;
    expect(input).not.toBeNull();
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )?.set;
      setValue?.call(input, "Make this the primary action");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      (
        byTestId(
          container,
          "html-artifact-composer-submit",
        ) as HTMLButtonElement
      ).click();
    });

    const post = fetchMock.mock.calls.find(
      ([, init]) => init?.method === "POST",
    );
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({
      body: "Make this the primary action",
      anchor,
    });
    expect(
      byTestId(container, "html-artifact-thread-c1")?.textContent,
    ).toContain("Make this the primary action");

    await fromFrame(frame, {
      type: "anchors",
      positions: [{ id: "c1", status: "anchored", rect: anchor.rect }],
    });
    expect(byTestId(container, "html-artifact-pin-c1")).not.toBeNull();
  });

  describe("comments on selected words", () => {
    const quote = {
      exact: "Choose Pro",
      prefix: "",
      suffix: "",
      start: 0,
    };
    const line = { x: 44, y: 66, width: 80, height: 20 };
    const quoted = { ...anchor, quote };
    const selection = {
      anchor: quoted,
      rect: line,
      quoteRects: [line],
      gutterX: 40,
    };

    async function type(text: string) {
      const input = byTestId(
        container,
        "html-artifact-composer-input",
      ) as HTMLTextAreaElement;
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          "value",
        )?.set?.call(input, text);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }

    it("offers a Comment button for a selection, and posts the quote", async () => {
      vi.useFakeTimers();
      try {
        const frame = await render();
        await fromFrame(frame, ARTIFACT_READY);
        await fromFrame(frame, { type: "selection", selection });
        const button = () =>
          byTestId(container, "html-artifact-selection-comment");
        expect(button()?.getAttribute("data-visible")).toBeNull();
        // A pause first, so selecting to copy never sees it.
        await act(async () => {
          vi.advanceTimersByTime(500);
        });
        expect(button()?.getAttribute("data-visible")).toBe("true");

        await act(async () => {
          (button() as HTMLButtonElement).click();
        });
        expect(button()).toBeNull();
        expect(
          byTestId(container, "html-artifact-quote-chip")?.textContent,
        ).toBe("“Choose Pro”");

        await type("Call it Studio");
        vi.useRealTimers();
        await act(async () => {
          (
            byTestId(
              container,
              "html-artifact-composer-submit",
            ) as HTMLButtonElement
          ).click();
        });
        const post = fetchMock.mock.calls.find(
          ([, init]) => init?.method === "POST",
        );
        expect(JSON.parse(String(post?.[1]?.body)).anchor.quote).toEqual(quote);
      } finally {
        vi.useRealTimers();
      }
    });

    it("hides the button when the selection clears or the frame leaves the artifact", async () => {
      const frame = await render();
      await fromFrame(frame, ARTIFACT_READY);
      await fromFrame(frame, { type: "selection", selection });
      expect(
        byTestId(container, "html-artifact-selection-comment"),
      ).not.toBeNull();
      await fromFrame(frame, { type: "selection", selection: null });
      expect(byTestId(container, "html-artifact-selection-comment")).toBeNull();

      await fromFrame(frame, { type: "selection", selection });
      await fromFrame(frame, { type: "leaving" });
      expect(byTestId(container, "html-artifact-selection-comment")).toBeNull();
      // Nothing from a page other than the artifact is offered.
      await fromFrame(frame, { type: "selection", selection });
      expect(byTestId(container, "html-artifact-selection-comment")).toBeNull();
    });

    it("opens the composer at once for a quoted pick or a C pressed in the frame", async () => {
      const frame = await render();
      await fromFrame(frame, ARTIFACT_READY);
      await fromFrame(frame, { type: "comment-selection", selection });
      expect(byTestId(container, "html-artifact-quote-chip")?.textContent).toBe(
        "“Choose Pro”",
      );
    });

    it("lets a double-click narrow an empty draft to the word, but only nudges once typed", async () => {
      const frame = await render();
      await fromFrame(frame, ARTIFACT_READY);
      await fromFrame(frame, { type: "pick", anchor, rect: anchor.rect });
      expect(byTestId(container, "html-artifact-quote-chip")).toBeNull();

      const word = { ...anchor, quote: { ...quote, exact: "Pro", start: 7 } };
      await fromFrame(frame, {
        type: "pick",
        anchor: word,
        rect: line,
        quoteRects: [line],
        refine: true,
      });
      expect(byTestId(container, "html-artifact-quote-chip")?.textContent).toBe(
        "“Pro”",
      );

      await type("Rename");
      await fromFrame(frame, {
        type: "pick",
        anchor: quoted,
        rect: line,
        quoteRects: [line],
        refine: true,
      });
      expect(byTestId(container, "html-artifact-quote-chip")?.textContent).toBe(
        "“Pro”",
      );
      expect(
        byTestId(container, "html-artifact-composer")?.getAttribute(
          "data-nudged",
        ),
      ).toBe("true");
    });

    it("says when the quoted words were rewritten, and keeps the quote on the card", async () => {
      currentReview = review([
        {
          id: "c1",
          body: "Overpromises",
          by: "user",
          at: "2026-12-05T12:00:00.000Z",
          status: "open",
          anchor: quoted,
          replies: [],
        },
      ]);
      const frame = await render();
      await fromFrame(frame, ARTIFACT_READY);
      await fromFrame(frame, {
        type: "anchors",
        positions: [
          { id: "c1", status: "anchored", rect: line, quoteRects: [line] },
        ],
      });
      expect(byTestId(container, "html-artifact-quote-c1")).not.toBeNull();
      expect(
        byTestId(container, "html-artifact-thread-c1-quote-lost"),
      ).toBeNull();

      await fromFrame(frame, {
        type: "anchors",
        positions: [
          { id: "c1", status: "anchored", rect: anchor.rect, quoteLost: true },
        ],
      });
      expect(byTestId(container, "html-artifact-quote-c1")).toBeNull();
      expect(
        byTestId(container, "html-artifact-thread-c1-quote-lost"),
      ).not.toBeNull();
      expect(byTestId(container, "html-artifact-pin-c1")).not.toBeNull();
      expect(
        byTestId(container, "html-artifact-thread-c1")?.textContent,
      ).toContain("“Choose Pro”");
    });
  });

  it("tells the reviewer when a comment's element is gone, and keeps the comment", async () => {
    currentReview = review([
      {
        id: "c1",
        body: "Too wordy",
        by: "user",
        at: "2026-12-05T12:00:00.000Z",
        status: "open",
        anchor,
        replies: [],
      },
    ]);
    const frame = await render();
    expect(byTestId(container, "html-artifact-thread-c1-detached")).toBeNull();

    await fromFrame(frame, ARTIFACT_READY);
    await fromFrame(frame, {
      type: "anchors",
      positions: [{ id: "c1", status: "detached" }],
    });

    expect(
      byTestId(container, "html-artifact-thread-c1-detached"),
    ).not.toBeNull();
    expect(
      byTestId(container, "html-artifact-thread-c1")?.textContent,
    ).toContain("Too wordy");
    expect(byTestId(container, "html-artifact-pin-c1")).toBeNull();
  });

  it("says when a comment was made at another width and restores that exact width", async () => {
    // The stage is 1000px wide in these tests, so the frame shows 998px.
    currentReview = review([
      {
        id: "c1",
        body: "The menu button overlaps the logo",
        by: "user",
        at: "2026-12-05T12:00:00.000Z",
        status: "open",
        anchor: { ...anchor, viewport: { width: 500, height: 844 } },
        replies: [],
      },
      {
        id: "c2",
        body: "Too much whitespace",
        by: "user",
        at: "2026-12-05T12:00:00.000Z",
        status: "open",
        anchor: { ...anchor, viewport: { width: 1280, height: 800 } },
        replies: [],
      },
    ]);
    const frame = await render();
    await fromFrame(frame, ARTIFACT_READY);
    // The phone-only element is still in the DOM, just not laid out here.
    await fromFrame(frame, {
      type: "anchors",
      positions: [{ id: "c1", status: "hidden" }],
    });

    const madeAt = byTestId(container, "html-artifact-thread-c1-made-at");
    expect(madeAt?.textContent).toBe("Made at 500px wide");
    // Desktop is laid out at 1280px even on this 998px stage (scaled down to
    // fit), so a comment made at 1280px needs no note.
    expect(byTestId(container, "html-artifact-thread-c2-made-at")).toBeNull();
    expect(
      byTestId(container, "html-artifact-thread-c1-hidden"),
    ).not.toBeNull();
    expect(byTestId(container, "html-artifact-thread-c1-detached")).toBeNull();
    expect(byTestId(container, "html-artifact-pin-c1")).toBeNull();

    await act(async () => {
      (madeAt as HTMLButtonElement).click();
    });
    const box = byTestId(container, "html-artifact-frame-box") as HTMLElement;
    expect(box.getAttribute("data-frame-width")).toBe("500");
    expect(box.style.maxWidth).toBe("502px");
    expect(byTestId(container, "html-artifact-width-custom")?.textContent).toBe(
      "500px",
    );
    expect(byTestId(container, "html-artifact-thread-c1-made-at")).toBeNull();
  });

  it("lays Desktop out at its full width and scales it, pins and all, to fit the stage", async () => {
    // The stage is 1000px wide in these tests: 998px inside its border.
    const scale = 998 / 1280;
    currentReview = review([
      {
        id: "c1",
        body: "Too much whitespace",
        by: "user",
        at: "2026-12-05T12:00:00.000Z",
        status: "open",
        anchor: { ...anchor, viewport: { width: 1280, height: 800 } },
        replies: [],
      },
    ]);
    const frame = await render();
    expect(frame.style.width).toBe("1280px");
    expect(frame.style.transform).toBe(`scale(${scale})`);
    const box = byTestId(container, "html-artifact-frame-box") as HTMLElement;
    expect(box.style.maxWidth).toBe("1000px");
    expect(byTestId(container, "html-artifact-frame-scale")?.textContent).toBe(
      "78%",
    );

    await fromFrame(frame, ARTIFACT_READY);
    const rect = { x: 400, y: 200, width: 100, height: 40 };
    await fromFrame(frame, {
      type: "anchors",
      positions: [{ id: "c1", status: "anchored", rect }],
    });
    // The bridge reports artifact pixels; the pin is drawn in screen pixels.
    const pin = byTestId(container, "html-artifact-pin-c1") as HTMLElement;
    const point = {
      x: (rect.x + rect.width * anchor.point.x) * scale,
      y: (rect.y + rect.height * anchor.point.y) * scale,
    };
    expect(Number.parseFloat(pin.style.left)).toBeCloseTo(point.x, 3);
    expect(Number.parseFloat(pin.style.top)).toBeCloseTo(point.y, 3);

    // Mobile fits as is: actual size, no scale.
    await act(async () => {
      (
        byTestId(container, "html-artifact-width-mobile") as HTMLButtonElement
      ).click();
    });
    expect(frame.style.width).toBe("390px");
    expect(frame.style.transform).toBe("");
    expect(byTestId(container, "html-artifact-frame-scale")).toBeNull();
  });

  it("keeps a half-written comment when a width change hides its element", async () => {
    const frame = await render();
    await fromFrame(frame, ARTIFACT_READY);
    await fromFrame(frame, { type: "pick", anchor, rect: anchor.rect });
    const typeInto = async (text: string) => {
      const input = byTestId(
        container,
        "html-artifact-composer-input",
      ) as HTMLTextAreaElement;
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          "value",
        )?.set?.call(input, text);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    await typeInto("Menu crowds the logo");

    await fromFrame(frame, {
      type: "anchors",
      positions: [{ id: "__draft", status: "hidden" }],
    });
    expect(byTestId(container, "html-artifact-composer-hidden")).not.toBeNull();
    expect(
      (
        byTestId(
          container,
          "html-artifact-composer-input",
        ) as HTMLTextAreaElement
      ).value,
    ).toBe("Menu crowds the logo");

    await fromFrame(frame, {
      type: "anchors",
      positions: [{ id: "__draft", status: "anchored", rect: anchor.rect }],
    });
    expect(byTestId(container, "html-artifact-composer-hidden")).toBeNull();
    expect(
      (
        byTestId(
          container,
          "html-artifact-composer-input",
        ) as HTMLTextAreaElement
      ).value,
    ).toBe("Menu crowds the logo");
  });

  it("keeps the draft's target when the reviewer clicks another element", async () => {
    const frame = await render();
    await fromFrame(frame, ARTIFACT_READY);
    await fromFrame(frame, { type: "pick", anchor, rect: anchor.rect });
    await fromFrame(frame, {
      type: "pick",
      anchor: { ...anchor, selector: "#delete", text: "Delete" },
      rect: anchor.rect,
    });

    const composer = byTestId(container, "html-artifact-composer");
    expect(composer?.textContent).toContain("Choose Pro");
    expect(composer?.textContent).not.toContain("Delete");
    expect(composer?.getAttribute("data-nudged")).toBe("true");
  });

  it("pauses review when the frame shows a page other than the artifact", async () => {
    currentReview = review([
      {
        id: "c1",
        body: "Too wordy",
        by: "user",
        at: "2026-12-05T12:00:00.000Z",
        status: "open",
        anchor,
        replies: [],
      },
    ]);
    const frame = await render();
    await fromFrame(frame, ARTIFACT_READY);
    await fromFrame(frame, {
      type: "anchors",
      positions: [{ id: "c1", status: "anchored", rect: anchor.rect }],
    });
    expect(byTestId(container, "html-artifact-pin-c1")).not.toBeNull();

    // The artifact followed a link to a sibling page.
    await fromFrame(frame, { type: "leaving" });
    await fromFrame(frame, {
      ...ARTIFACT_READY,
      path: "/api/html-artifact/frame/x/other.html",
    });
    await fromFrame(frame, { type: "pick", anchor, rect: anchor.rect });

    expect(byTestId(container, "html-artifact-away")).not.toBeNull();
    expect(byTestId(container, "html-artifact-pin-c1")).toBeNull();
    expect(byTestId(container, "html-artifact-composer")).toBeNull();
    expect(
      (byTestId(container, "html-artifact-comment-toggle") as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    // Not called detached: the element is on the artifact, which isn't shown.
    expect(byTestId(container, "html-artifact-thread-c1-detached")).toBeNull();
  });

  it("gives a narrow window's width to the artifact and puts comments in a sheet", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: false,
      media: query,
      addEventListener() {},
      removeEventListener() {},
    }));
    currentReview = review([
      {
        id: "c1",
        body: "Too wordy",
        by: "user",
        at: "2026-12-05T12:00:00.000Z",
        status: "open",
        anchor,
        replies: [],
      },
    ]);
    await render();

    expect(byTestId(container, "html-artifact-rail")).toBeNull();
    const open = byTestId(container, "html-artifact-rail-open");
    expect(open?.textContent).toContain("1");
    await act(async () => {
      (open as HTMLButtonElement).click();
    });
    await act(async () => {});
    expect(
      document.querySelector('[data-testid="html-artifact-thread-c1"]'),
    ).not.toBeNull();
  });
});
