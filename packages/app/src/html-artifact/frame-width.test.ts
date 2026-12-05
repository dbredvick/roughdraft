import { describe, expect, it } from "vitest";
import { madeAtDifferentWidth } from "./frame-width";

describe("madeAtDifferentWidth", () => {
  it("flags a comment made on another layout", () => {
    expect(madeAtDifferentWidth(390, 1280)).toBe(true);
    expect(madeAtDifferentWidth(1070, 820)).toBe(true);
  });

  it("ignores small differences within the same layout", () => {
    expect(madeAtDifferentWidth(1070, 1280)).toBe(false);
    expect(madeAtDifferentWidth(375, 390)).toBe(false);
  });

  it("stays quiet when either width is unknown", () => {
    expect(madeAtDifferentWidth(0, 390)).toBe(false);
    expect(madeAtDifferentWidth(390, null)).toBe(false);
  });
});
