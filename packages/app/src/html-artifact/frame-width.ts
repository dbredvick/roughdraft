// The widths an HTML artifact can be reviewed at. Agent-written artifacts are
// usually responsive, so the reviewer needs to see (and pin comments on) the
// phone and tablet layouts as well as the desktop one.

export type FrameWidthPreset = "desktop" | "tablet" | "mobile";

export const FRAME_WIDTH_PRESETS: ReadonlyArray<{
  id: FrameWidthPreset;
  label: string;
  width: number;
}> = [
  { id: "desktop", label: "Desktop", width: 1280 },
  { id: "tablet", label: "Tablet", width: 820 },
  { id: "mobile", label: "Mobile", width: 390 },
];

export function presetWidth(preset: FrameWidthPreset): number {
  return (
    FRAME_WIDTH_PRESETS.find((item) => item.id === preset)?.width ??
    FRAME_WIDTH_PRESETS[0].width
  );
}

/**
 * Which layout a page is likely to show at a given width, using the
 * breakpoints most responsive pages switch at. Comparing classes instead of
 * exact pixels keeps a comment made at 1070px from being flagged when the
 * reviewer's window is now 1100px wide: same layout, nothing to warn about.
 */
export function layoutForWidth(width: number): FrameWidthPreset {
  if (width < 640) return "mobile";
  if (width < 1024) return "tablet";
  return "desktop";
}

/**
 * Whether a comment captured at `madeAt` was looking at a different layout
 * than the frame shows now. Unknown widths (0, from older or hand-written
 * sidecars) never count as different.
 */
export function madeAtDifferentWidth(
  madeAt: number,
  current: number | null,
): boolean {
  if (!current || !(madeAt > 0)) return false;
  return layoutForWidth(madeAt) !== layoutForWidth(current);
}
