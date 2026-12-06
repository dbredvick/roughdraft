import { EyeOff } from "lucide-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { Button } from "../components/ui/button";
import { Textarea } from "../components/ui/textarea";
import { cn } from "../lib/utils";
import {
  type AnchorPosition,
  type ElementAnchor,
  type FrameRect,
  pinPoint,
} from "./artifact-protocol";
import { type HtmlReviewThread, threadNumber } from "./html-artifact-api";

/**
 * The sandbox for the artifact iframe. It must never include
 * `allow-same-origin`: without it the artifact runs with an opaque origin and
 * cannot touch Roughdraft's DOM, storage or API. The server sends the same
 * sandbox as a CSP header (packages/server/src/html-artifact.ts), so the
 * artifact stays isolated even if it is opened outside this frame.
 */
const ARTIFACT_FRAME_SANDBOX =
  "allow-scripts allow-forms allow-modals allow-popups allow-downloads";

const COMPOSER_MAX_WIDTH = 288;
const COMPOSER_HEIGHT = 176;

/**
 * Beside the pin when the frame has room, otherwise (narrow windows) a full
 * width card just below the pin, or above it near the bottom of the frame.
 */
function composerPlacement(
  point: { x: number; y: number },
  frame: { width: number; height: number },
) {
  const width = Math.min(COMPOSER_MAX_WIDTH, Math.max(0, frame.width - 16));
  const fitsRight = point.x + 32 + width + 8 <= frame.width;
  const fitsLeft = point.x - width - 8 >= 8;
  let left: number;
  let top: number;
  if (fitsRight || fitsLeft) {
    left = fitsRight ? point.x + 32 : point.x - width - 8;
    top = point.y - 24;
  } else {
    left = (frame.width - width) / 2;
    top =
      point.y + 12 + COMPOSER_HEIGHT <= frame.height
        ? point.y + 12
        : point.y - 30 - COMPOSER_HEIGHT;
  }
  top = Math.min(
    Math.max(8, top),
    Math.max(8, frame.height - COMPOSER_HEIGHT - 8),
  );
  return { left, top, width };
}

/** Where the composer waits when its element isn't laid out at this width. */
function topCenterPlacement(frame: { width: number }) {
  const width = Math.min(COMPOSER_MAX_WIDTH, Math.max(0, frame.width - 16));
  return { left: (frame.width - width) / 2, top: 16, width };
}

export interface CommentDraft {
  anchor: ElementAnchor;
}

const PART_MARK_LABELS = { changed: "Changed", added: "New", moved: "Moved" };
// Matches the round summary in the rail: sky for the agent's edits, emerald
// for new parts like Markdown insertions, a quiet stone for a move.
const PART_MARK_COLORS = {
  changed: "bg-sky-500",
  added: "bg-emerald-500",
  moved: "bg-stone-400",
};

/** A part of the page the agent changed, added or moved since the last round. */
interface PartMark {
  /** The tracking id its position is reported under. */
  trackingId: string;
  kind: "changed" | "added" | "moved";
  label: string;
}

interface ArtifactFrameProps {
  frameUrl: string;
  frameKey: number;
  title: string;
  frameRef: React.RefObject<HTMLIFrameElement | null>;
  /** The width the artifact is laid out at, once the stage is measured. */
  layoutWidth: number | null;
  /**
   * Screen pixels per artifact pixel. Below 1 the frame is drawn smaller than
   * its layout width; rects from the bridge are in artifact pixels and are
   * multiplied by this before anything is drawn over the frame.
   */
  scale: number;
  commenting: boolean;
  hoverRect: FrameRect | null;
  positions: Map<string, AnchorPosition>;
  openThreads: HtmlReviewThread[];
  selectedThreadId: string | null;
  highlightedThreadId: string | null;
  draft: CommentDraft | null;
  draftBody: string;
  onDraftBodyChange: (body: string) => void;
  draftPosition: AnchorPosition | undefined;
  /** Bumped when the reviewer clicks elsewhere while a draft is open. */
  draftNudge: number;
  onFrameLoad: () => void;
  onSelectThread: (threadId: string) => void;
  onHoverThread: (threadId: string | null) => void;
  onSubmitDraft: (body: string) => Promise<void>;
  onCancelDraft: () => void;
  partMarks: PartMark[];
}

// Two-tone edges so the overlay reads on any artifact theme: Roughdraft's
// comment yellow, with a dark hairline inside and out.
const highlightStyle =
  "pointer-events-none absolute rounded-[3px] border-2 border-[#ffd000] bg-[#ffd000]/10 shadow-[0_0_0_1px_rgba(43,36,32,0.85),inset_0_0_0_1px_rgba(43,36,32,0.85)]";

export function ArtifactFrame({
  frameUrl,
  frameKey,
  title,
  frameRef,
  layoutWidth,
  scale,
  commenting,
  hoverRect,
  positions,
  openThreads,
  selectedThreadId,
  highlightedThreadId,
  draft,
  draftBody,
  onDraftBodyChange,
  draftPosition,
  draftNudge,
  onFrameLoad,
  onSelectThread,
  onHoverThread,
  onSubmitDraft,
  onCancelDraft,
  partMarks,
}: ArtifactFrameProps) {
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const [overlaySize, setOverlaySize] = useState({ width: 0, height: 0 });

  useEffect(() => {
    const overlay = overlayRef.current;
    if (!overlay) return;
    const update = () =>
      setOverlaySize({
        width: overlay.clientWidth,
        height: overlay.clientHeight,
      });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(overlay);
    return () => observer.disconnect();
  }, []);

  const insideFrame = (x: number, y: number) =>
    x >= 0 && y >= 0 && x <= overlaySize.width && y <= overlaySize.height;

  const toScreen = (rect: FrameRect): FrameRect => ({
    x: rect.x * scale,
    y: rect.y * scale,
    width: rect.width * scale,
    height: rect.height * scale,
  });
  const hoverBox = hoverRect ? toScreen(hoverRect) : null;
  const highlightedPosition = highlightedThreadId
    ? positions.get(highlightedThreadId)
    : undefined;
  const draftPoint =
    draft && draftPosition?.status === "anchored"
      ? pinPoint(toScreen(draftPosition.rect), draft.anchor.point)
      : null;

  return (
    <div
      data-testid="html-artifact-stage"
      className={cn(
        "relative h-full w-full overflow-hidden rounded-[10px] border bg-white shadow-[0_18px_50px_rgba(57,47,38,0.10)] transition-colors dark:bg-slate-900 dark:shadow-[0_18px_50px_rgba(0,0,0,0.35)]",
        commenting
          ? "border-[#2B2420] dark:border-slate-300"
          : "border-[#E4E0DA] dark:border-slate-700",
      )}
    >
      <iframe
        key={frameKey}
        ref={frameRef}
        data-testid="html-artifact-frame"
        title={title}
        src={frameUrl}
        sandbox={ARTIFACT_FRAME_SANDBOX}
        referrerPolicy="no-referrer"
        onLoad={onFrameLoad}
        className="block h-full w-full origin-top-left border-0 bg-white"
        style={
          layoutWidth === null
            ? undefined
            : {
                width: layoutWidth,
                // Tall enough that, once scaled, it still fills the stage.
                height: `${100 / scale}%`,
                transform: scale === 1 ? undefined : `scale(${scale})`,
              }
        }
      />
      <div
        ref={overlayRef}
        data-testid="html-artifact-overlay"
        className="pointer-events-none absolute inset-0 overflow-hidden"
      >
        {partMarks.map((mark) => {
          // A diff-gutter bar beside each part the agent changed or added,
          // drawn by Roughdraft above the frame like the pins.
          const position = positions.get(mark.trackingId);
          if (position?.status !== "anchored") return null;
          const box = toScreen(position.rect);
          if (box.y + box.height < 0 || box.y > overlaySize.height) return null;
          return (
            <div
              key={mark.trackingId}
              data-testid={`html-artifact-change-${mark.trackingId.slice(5)}`}
              data-change={mark.kind}
              title={`${PART_MARK_LABELS[mark.kind]} since your last review`}
              className={cn(
                "absolute w-[3px] rounded-full opacity-80",
                PART_MARK_COLORS[mark.kind],
              )}
              style={{
                left: Math.max(2, box.x - 7),
                top: box.y,
                height: Math.max(box.height, 6),
              }}
            />
          );
        })}
        {commenting && hoverBox ? (
          <div
            data-testid="html-artifact-hover-highlight"
            className={highlightStyle}
            style={{
              left: hoverBox.x,
              top: hoverBox.y,
              width: hoverBox.width,
              height: hoverBox.height,
            }}
          />
        ) : null}
        {highlightedPosition?.status === "anchored" ? (
          <div
            data-testid="html-artifact-thread-highlight"
            className={highlightStyle}
            style={{
              left: highlightedPosition.rect.x * scale,
              top: highlightedPosition.rect.y * scale,
              width: highlightedPosition.rect.width * scale,
              height: highlightedPosition.rect.height * scale,
            }}
          />
        ) : null}
        {openThreads.map((thread) => {
          const position = positions.get(thread.id);
          if (!thread.anchor || position?.status !== "anchored") return null;
          const point = pinPoint(toScreen(position.rect), thread.anchor.point);
          if (!insideFrame(point.x, point.y)) return null;
          const isSelected = thread.id === selectedThreadId;
          return (
            <button
              key={thread.id}
              type="button"
              data-testid={`html-artifact-pin-${thread.id}`}
              aria-label={`Comment ${threadNumber(thread)}`}
              className={cn(
                "pointer-events-auto absolute flex size-6 -translate-y-full items-center justify-center rounded-full rounded-bl-[3px] border-2 border-white bg-[#ffd000] text-[11px] font-bold text-[#2B2420] shadow-[0_0_0_1px_rgba(43,36,32,0.35),0_6px_16px_rgba(0,0,0,0.28)] transition-transform duration-150 hover:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2B2420]",
                isSelected &&
                  "scale-110 shadow-[0_0_0_2px_#2B2420,0_6px_16px_rgba(0,0,0,0.3)]",
              )}
              style={{ left: point.x, top: point.y }}
              onClick={() => onSelectThread(thread.id)}
              onMouseEnter={() => onHoverThread(thread.id)}
              onMouseLeave={() => onHoverThread(null)}
            >
              {threadNumber(thread)}
            </button>
          );
        })}
        {draft && draftPoint ? (
          <div
            aria-hidden="true"
            className="absolute size-6 -translate-y-full rounded-full rounded-bl-[3px] border-2 border-white bg-[#2B2420] shadow-[0_6px_16px_rgba(0,0,0,0.28)]"
            style={{ left: draftPoint.x, top: draftPoint.y }}
          />
        ) : null}
        {draft ? (
          <CommentComposer
            anchor={draft.anchor}
            // The element can drop out of the layout (a width change hid it);
            // keep the composer up at the top so the comment can still be
            // finished or cancelled.
            placement={
              draftPoint
                ? composerPlacement(draftPoint, overlaySize)
                : topCenterPlacement(overlaySize)
            }
            elementShown={!!draftPoint}
            body={draftBody}
            onBodyChange={onDraftBodyChange}
            nudge={draftNudge}
            onSubmit={onSubmitDraft}
            onCancel={onCancelDraft}
          />
        ) : null}
      </div>
    </div>
  );
}

function CommentComposer({
  anchor,
  placement,
  elementShown,
  body,
  onBodyChange,
  nudge,
  onSubmit,
  onCancel,
}: {
  anchor: ElementAnchor;
  placement: { left: number; top: number; width: number };
  elementShown: boolean;
  body: string;
  onBodyChange: (body: string) => void;
  nudge: number;
  onSubmit: (body: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [submitting, setSubmitting] = useState(false);
  const [nudged, setNudged] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const trimmed = body.trim();

  // The target stays fixed while a comment is being written. A click on
  // another element brings the reviewer back here to finish or cancel.
  useEffect(() => {
    if (nudge === 0) return;
    inputRef.current?.focus();
    setNudged(true);
    const timer = window.setTimeout(() => setNudged(false), 700);
    return () => window.clearTimeout(timer);
  }, [nudge]);

  const submit = async () => {
    if (!trimmed || submitting) return;
    setSubmitting(true);
    try {
      await onSubmit(trimmed);
    } catch {
      // The workspace shows the error; keep the text so nothing is lost.
    } finally {
      setSubmitting(false);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      void submit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    }
  };

  return (
    <form
      data-testid="html-artifact-composer"
      data-nudged={nudged || undefined}
      className={cn(
        "pointer-events-auto absolute rounded-xl border border-[#DFDFDC] bg-white p-2.5 shadow-[0_20px_48px_rgba(57,47,38,0.22)] transition-shadow duration-200 dark:border-slate-600 dark:bg-slate-800 dark:shadow-[0_20px_48px_rgba(0,0,0,0.5)]",
        nudged &&
          "shadow-[0_0_0_3px_#ffd000,0_20px_48px_rgba(57,47,38,0.22)] dark:shadow-[0_0_0_3px_#ffd000,0_20px_48px_rgba(0,0,0,0.5)]",
      )}
      style={placement}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <ElementChip anchor={anchor} className="mb-2" />
      {elementShown ? null : (
        <div
          data-testid="html-artifact-composer-hidden"
          className="mb-2 flex items-center gap-1.5 text-[11px] leading-4 text-stone-500 dark:text-slate-400"
        >
          <EyeOff className="size-3.5 shrink-0" />
          The pin isn’t visible. You can still post your comment.
        </div>
      )}
      <Textarea
        data-testid="html-artifact-composer-input"
        ref={inputRef}
        autoFocus
        value={body}
        rows={3}
        maxLength={4000}
        placeholder="Leave a comment"
        className="min-h-16 resize-none px-2.5 py-2 text-[13px] leading-5 md:text-[13px]"
        onChange={(event) => onBodyChange(event.currentTarget.value)}
        onKeyDown={handleKeyDown}
      />
      <div className="mt-2 flex justify-end gap-1.5">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="html-artifact-composer-cancel"
          onClick={onCancel}
        >
          Cancel
        </Button>
        <Button
          type="submit"
          size="sm"
          data-testid="html-artifact-composer-submit"
          disabled={!trimmed || submitting}
          className="bg-[#2B2420] text-white hover:bg-[#3a322b] dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white"
        >
          Comment
        </Button>
      </div>
    </form>
  );
}

/** `<button> Export CSV` — which element a comment is about. */
export function ElementChip({
  anchor,
  className,
}: {
  anchor: Pick<ElementAnchor, "tag" | "text"> | null;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex min-w-0 items-center gap-1.5 text-[11px] leading-4 text-stone-500 dark:text-slate-400",
        className,
      )}
    >
      <code className="shrink-0 rounded-[4px] bg-[#EEE9E1] px-1 py-px font-mono text-[10.5px] text-stone-700 dark:bg-slate-700 dark:text-slate-200">
        {anchor ? `<${anchor.tag}>` : "page"}
      </code>
      <span className="min-w-0 truncate">
        {anchor ? anchor.text || "No text" : "Whole page"}
      </span>
    </div>
  );
}
