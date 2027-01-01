import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useReviewLayoutShiftAnimation } from "../src/useReviewLayoutShiftAnimation";

let left: number;
let root: Root;
let container: HTMLElement;

function Shell({ rail }: { rail: boolean }) {
  const ref = useReviewLayoutShiftAnimation<HTMLDivElement>(rail);
  return (
    <div ref={ref} data-testid="shell">
      <div className="review-layout-main" />
    </div>
  );
}

const render = (rail: boolean) => act(() => root.render(<Shell rail={rail} />));
const isSliding = () =>
  container.firstElementChild?.classList.contains(
    "review-layout-grid--animating",
  );

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () => new DOMRect(left, 0, 100, 100),
  );
  container = document.createElement("div");
  root = createRoot(container);
  left = 300;
  render(false);
});

afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("slides the document over when the rail opens", () => {
  left = 100;
  render(true);
  expect(isSliding()).toBe(true);
});

it("doesn't slide for a move the window's new size made", () => {
  vi.stubGlobal("innerWidth", window.innerWidth - 400);
  left = 20;
  render(true);
  expect(isSliding()).toBe(false);
});
