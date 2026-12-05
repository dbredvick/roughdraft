import { describe, expect, it } from "vitest";
import { parseFrameMessage, pinPoint } from "./artifact-protocol";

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

describe("pinPoint", () => {
  it("places the pin where the reviewer clicked inside the element", () => {
    expect(pinPoint(anchor.rect, anchor.point)).toEqual({ x: 35, y: 40 });
  });
});
