import { describe, expect, it } from "vitest";
import {
  parseFrameMessage,
  pinPoint,
  quotePinPoint,
} from "./artifact-protocol";

const anchor = {
  selector: "#cta",
  tag: "BUTTON",
  text: "Buy",
  html: "<button id=cta>Buy</button>",
  rect: { x: 10, y: 20, width: 100, height: 40 },
  viewport: { width: 1280, height: 800 },
  point: { x: 0.25, y: 0.5 },
};

describe("parseFrameMessage", () => {
  it("ignores messages that do not come from the bridge", () => {
    expect(parseFrameMessage({ type: "ready" })).toBeNull();
    expect(parseFrameMessage({ source: "other", type: "ready" })).toBeNull();
    expect(parseFrameMessage("roughdraft-artifact")).toBeNull();
    expect(
      parseFrameMessage({ source: "roughdraft-artifact", type: "save-file" }),
    ).toBeNull();
  });

  it("accepts a pick with a well-formed element anchor", () => {
    expect(
      parseFrameMessage({
        source: "roughdraft-artifact",
        type: "pick",
        anchor,
        rect: anchor.rect,
      }),
    ).toEqual({
      type: "pick",
      anchor: { ...anchor, tag: "button" },
      rect: anchor.rect,
    });
  });

  it("drops picks whose anchor could not have come from a real element", () => {
    for (const bad of [
      { ...anchor, tag: "<img src=x onerror=alert(1)>" },
      { ...anchor, selector: "" },
      { ...anchor, selector: "x".repeat(5000) },
      { ...anchor, rect: "big" },
    ]) {
      expect(
        parseFrameMessage({
          source: "roughdraft-artifact",
          type: "pick",
          anchor: bad,
          rect: anchor.rect,
        }),
      ).toBeNull();
    }
  });

  it("clamps oversized text and out-of-range numbers", () => {
    const message = parseFrameMessage({
      source: "roughdraft-artifact",
      type: "pick",
      anchor: {
        ...anchor,
        text: "a".repeat(10_000),
        point: { x: 7, y: Number.NaN },
        rect: { x: 1, y: 2, width: -5, height: Infinity },
      },
      rect: anchor.rect,
    });
    expect(message?.type).toBe("pick");
    if (message?.type !== "pick") return;
    expect(message.anchor.text).toHaveLength(500);
    expect(message.anchor.point).toEqual({ x: 1, y: 0.5 });
    expect(message.anchor.rect).toEqual({ x: 1, y: 2, width: 0, height: 0 });
  });

  it("keeps only well-formed anchor positions", () => {
    expect(
      parseFrameMessage({
        source: "roughdraft-artifact",
        type: "anchors",
        positions: [
          { id: "c1", status: "anchored", rect: anchor.rect },
          { id: "c2", status: "detached" },
          { id: "c3", status: "teleported" },
          { status: "detached" },
          { id: "c4", status: "hidden" },
        ],
      }),
    ).toEqual({
      type: "anchors",
      positions: [
        { id: "c1", status: "anchored", rect: anchor.rect },
        { id: "c2", status: "detached" },
        { id: "c4", status: "hidden" },
      ],
    });
  });
});

describe("anchor position ids", () => {
  it("keeps the longest id Roughdraft tracks and drops anything longer", () => {
    const longestPart = `part:${"x".repeat(200)}`;
    const message = parseFrameMessage({
      source: "roughdraft-artifact",
      type: "anchors",
      positions: ["anchored", "hidden", "detached"].flatMap((status) => [
        { id: longestPart, status, rect: anchor.rect },
        { id: `${longestPart}x`, status, rect: anchor.rect },
      ]),
    });
    expect(
      message?.type === "anchors" && message.positions.map(({ id }) => id),
    ).toEqual([longestPart, longestPart, longestPart]);
  });
});

describe("pinPoint", () => {
  it("places the pin where the reviewer clicked inside the element", () => {
    expect(pinPoint(anchor.rect, anchor.point)).toEqual({ x: 35, y: 40 });
  });
});

describe("quotes", () => {
  const quote = {
    exact: "stream it as rows come back",
    prefix: "Build the file on the server and ",
    suffix: ", so large reports never stall.",
    start: 33,
  };
  const line = { x: 300, y: 412, width: 210, height: 22 };

  it("accepts a selection and a quoted pick with their line boxes", () => {
    const selection = {
      anchor: { ...anchor, quote },
      rect: line,
      quoteRects: [line],
      gutterX: 96,
    };
    expect(
      parseFrameMessage({
        source: "roughdraft-artifact",
        type: "selection",
        selection,
      }),
    ).toEqual({
      type: "selection",
      selection: {
        ...selection,
        anchor: { ...selection.anchor, tag: "button" },
      },
    });
    expect(
      parseFrameMessage({
        source: "roughdraft-artifact",
        type: "selection",
        selection: null,
      }),
    ).toEqual({ type: "selection", selection: null });
    expect(
      parseFrameMessage({
        source: "roughdraft-artifact",
        type: "pick",
        anchor: { ...anchor, quote },
        rect: line,
        quoteRects: [line],
        gutterX: 96,
        refine: true,
      }),
    ).toMatchObject({ refine: true, quoteRects: [line], gutterX: 96 });
  });

  it("drops a selection without words, and a malformed quote from a pick", () => {
    expect(
      parseFrameMessage({
        source: "roughdraft-artifact",
        type: "selection",
        selection: { anchor, rect: line, quoteRects: [line] },
      }),
    ).toBeNull();
    const pick = parseFrameMessage({
      source: "roughdraft-artifact",
      type: "pick",
      anchor: { ...anchor, quote: { exact: "  " } },
      rect: line,
    });
    expect(pick).not.toBeNull();
    expect(pick && "anchor" in pick ? pick.anchor : null).not.toHaveProperty(
      "quote",
    );
  });

  it("clamps a long quote with a plain slice, and caps line boxes", () => {
    const message = parseFrameMessage({
      source: "roughdraft-artifact",
      type: "anchors",
      positions: [
        {
          id: "c1",
          status: "anchored",
          rect: line,
          quoteRects: Array.from({ length: 500 }, () => line),
          gutterX: 96,
        },
        { id: "c2", status: "anchored", rect: line, quoteLost: true },
      ],
    });
    expect(message).toMatchObject({
      positions: [
        { id: "c1", gutterX: 96 },
        { id: "c2", quoteLost: true },
      ],
    });
    const positions =
      message && message.type === "anchors" ? message.positions : [];
    const first = positions[0];
    expect(first?.status === "anchored" && first.quoteRects?.length).toBe(40);

    const long = parseFrameMessage({
      source: "roughdraft-artifact",
      type: "pick",
      anchor: { ...anchor, quote: { ...quote, exact: "a".repeat(5000) } },
      rect: line,
    });
    const saved = long && long.type === "pick" ? long.anchor.quote : null;
    expect(saved?.exact).toBe("a".repeat(1000));
    expect(saved?.truncated).toBe(true);
  });

  it("puts a quote's pin in the margin, level with its first line", () => {
    const point = quotePinPoint(line, 96);
    // Pins hang 24px tall above their point and 24px wide to its right.
    expect(point.x + 24).toBeLessThan(96);
    expect(point.y - 12).toBe(line.y + line.height / 2);
    // No margin at all: the pin stays on screen.
    expect(quotePinPoint({ ...line, x: 4 }, 4).x).toBe(2);
  });
});
