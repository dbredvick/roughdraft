import { flushSync } from "react-dom";

export function getScrollParent(element: Element): Element | null {
  let parent = element.parentElement;
  while (parent) {
    if (/auto|scroll/.test(getComputedStyle(parent).overflowY)) return parent;
    parent = parent.parentElement;
  }
  return document.scrollingElement;
}

/**
 * Applies a state change that resizes something above `element`, and scrolls by
 * the difference so that what the reader just tapped doesn't move.
 */
export function keepInPlace(element: Element, update: () => void) {
  const scrollParent = getScrollParent(element);
  const top = element.getBoundingClientRect().top;
  flushSync(update);
  if (!scrollParent || !element.isConnected) return;
  scrollParent.scrollTop += element.getBoundingClientRect().top - top;
}
