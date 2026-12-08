import { EyeOff, MessageSquarePlus } from "lucide-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { Button } from "../components/ui/button";
import { Textarea } from "../components/ui/textarea";
import { cn } from "../lib/utils";
import {
  type AnchorPosition,
  type ElementAnchor,
  type FrameRect,
  type FrameSelection,
  pinPoint,
  quotePinPoint,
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

/**
 * For quoted words: just below their last line, so the words and the text
 * before them stay readable while the comment is written. Above the first
 * line instead when there is no room below.
 */
function quoteComposerPlacement(
  lines: FrameRect[],
  frame: { width: number; height: number },
) {
  const width = Math.min(COMPOSER_MAX_WIDTH, Math.max(0, frame.width - 16));
  const first = lines[0] as FrameRect;
  const last = lines[lines.length - 1] as FrameRect;
  const end = last.x + last.width;
  const left = Math.min(
    Math.max(8, end - 24),
    Math.max(8, frame.width - width - 8),
  );
  const below = last.y + last.height + 8;
  const top =
    below + COMPOSER_HEIGHT <= frame.height
      ? below
      : Math.max(8, first.y - 8 - COMPOSER_HEIGHT);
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

// How long a selection sits before its Comment button fades in, so select
// then copy never sees it.
const SELECTION_BUTTON_DELAY_MS = 450;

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
  /** Words selected outside comment mode, offered a Comment button. */
  selection: FrameSelection | null;
  onCommentOnSelection: () => void;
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

const PIN_SIZE = 24;

/**
 * Pins whose boxes would mostly overlap, in reading order. Margin pins for
 * two quotes on one line land on the same spot; without grouping, the later
 * one hides the earlier.
 */
function groupPins<T extends { point: { x: number; y: number } }>(
  pins: T[],
): T[][] {
  const sorted = [...pins].sort(
    (left, right) =>
      left.point.y - right.point.y || left.point.x - right.point.x,
  );
  const groups: T[][] = [];
  for (const pin of sorted) {
    const group = groups.find((candidate) => {
      const anchor = candidate[0];
      return (
        !!anchor &&
        Math.abs(anchor.point.x - pin.point.x) < PIN_SIZE * 0.8 &&
        Math.abs(anchor.point.y - pin.point.y) < PIN_SIZE * 0.8
      );
    });
    if (group) group.push(pin);
    else groups.push([pin]);
  }
  return groups;
}

/** Where a comment's pin sits: in the margin for a quote, else where clicked. */
function threadPinPoint(
  position: Extract<AnchorPosition, { status: "anchored" }>,
  anchor: ElementAnchor,
  toScreen: (rect: FrameRect) => FrameRect,
  scale: number,
) {
  const firstLine = position.quoteRects?.[0];
  if (firstLine) {
    return quotePinPoint(
      toScreen(firstLine),
      position.gutterX === undefined ? undefined : position.gutterX * scale,
    );
  }
  return pinPoint(toScreen(position.rect), anchor.point);
}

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
  selection,
  onCommentOnSelection,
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
      ? threadPinPoint(draftPosition, draft.anchor, toScreen, scale)
      : null;
  const draftQuoteRects =
    draft?.anchor.quote && draftPosition?.status === "anchored"
      ? (draftPosition.quoteRects ?? [])
      : [];
  // Once open, the composer stays where it opened. When a double-click
  // narrows the draft to a word, or the frame first reports where the words
  // are, the pin moves (to the margin) but the composer does not; only
  // scrolling moves it, with the page.
  const draftLines =
    draftPosition?.status === "anchored" && draftPosition.quoteRects
      ? draftPosition.quoteRects.map(toScreen)
      : null;
  const basePlacement = !draftPoint
    ? null
    : draftLines
      ? quoteComposerPlacement(draftLines, overlaySize)
      : composerPlacement(draftPoint, overlaySize);
  const composerShift = useRef({ x: 0, y: 0 });
  const lastDraft = useRef<{
    anchor: ElementAnchor;
    quote: boolean;
    left: number;
    top: number;
  } | null>(null);
  let composerAt = basePlacement;
  if (!draft) {
    composerShift.current = { x: 0, y: 0 };
    lastDraft.current = null;
  } else if (basePlacement) {
    const quote = !!draftLines;
    const last = lastDraft.current;
    if (last && (last.anchor !== draft.anchor || last.quote !== quote)) {
      composerShift.current = {
        x: last.left - basePlacement.left,
        y: last.top - basePlacement.top,
      };
    }
    composerAt = {
      ...basePlacement,
      left: basePlacement.left + composerShift.current.x,
      top: basePlacement.top + composerShift.current.y,
    };
    lastDraft.current = {
      anchor: draft.anchor,
      quote,
      left: composerAt.left,
      top: composerAt.top,
    };
  }
  const pins = openThreads.flatMap((thread) => {
    const position = positions.get(thread.id);
    if (!thread.anchor || position?.status !== "anchored") return [];
    const point = threadPinPoint(position, thread.anchor, toScreen, scale);
    return insideFrame(point.x, point.y) ? [{ thread, point }] : [];
  });
  const revisionRects =
    highlightedPosition?.status === "anchored"
      ? highlightedPosition.revision?.quoteRects
      : undefined;
  // While words are being quoted, they are the only thing marked.
  const showHoverBox = commenting && hoverBox && !draft?.anchor.quote;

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
        {revisionRects?.map((line, index) => (
          <QuoteMark
            // biome-ignore lint/suspicious/noArrayIndexKey: line boxes have no identity
            key={index}
            testId="html-artifact-revision-mark"
            box={toScreen(line)}
            strong
            revision
          />
        ))}
        {openThreads.map((thread) => {
          // A quote keeps a faint wash over its words, stronger while its
          // card or pin is hovered or selected.
          const position = positions.get(thread.id);
          if (position?.status !== "anchored" || !position.quoteRects) {
            return null;
          }
          const strong = thread.id === highlightedThreadId;
          return position.quoteRects.map((line, index) => (
            <QuoteMark
              // biome-ignore lint/suspicious/noArrayIndexKey: line boxes have no identity
              key={`${thread.id}-${index}`}
              testId={`html-artifact-quote-${thread.id}`}
              box={toScreen(line)}
              strong={strong}
            />
          ));
        })}
        {draftQuoteRects.map((line, index) => (
          <QuoteMark
            // biome-ignore lint/suspicious/noArrayIndexKey: line boxes have no identity
            key={`draft-${index}`}
            testId="html-artifact-quote-draft"
            box={toScreen(line)}
            strong
          />
        ))}
        {showHoverBox && hoverBox ? (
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
        {highlightedPosition?.status === "anchored" &&
        !highlightedPosition.quoteRects &&
        !revisionRects ? (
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
        {groupPins(pins).map((group) => {
          const [first] = group;
          if (!first) return null;
          if (group.length === 1) {
            const { thread, point } = first;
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
          }
          // Pins that would sit on top of each other (two quotes on one
          // line) share one control: a pill with a number per comment,
          // growing left into the margin. In a narrow gutter, the numbers
          // wrap down instead of running off the side of the frame.
          const numbers = group.map(({ thread }) => threadNumber(thread));
          const right = first.point.x + PIN_SIZE;
          const centerY = first.point.y - PIN_SIZE / 2;
          return (
            <div
              key={group.map(({ thread }) => thread.id).join(" ")}
              role="group"
              data-testid="html-artifact-pin-group"
              aria-label={`Comments ${numbers.join(", ")}`}
              className="pointer-events-auto absolute flex w-max flex-wrap items-center justify-center gap-px rounded-full border-2 border-white bg-[#ffd000] shadow-[0_0_0_1px_rgba(43,36,32,0.35),0_6px_16px_rgba(0,0,0,0.28)]"
              style={{
                left: right,
                top: centerY,
                maxWidth: right - 2,
                transform: `translate(-100%, max(-50%, ${2 - centerY}px))`,
              }}
              onMouseLeave={() => onHoverThread(null)}
            >
              {group.map(({ thread }) => {
                const isSelected = thread.id === selectedThreadId;
                return (
                  <button
                    key={thread.id}
                    type="button"
                    data-testid={`html-artifact-pin-${thread.id}`}
                    aria-label={`Comment ${threadNumber(thread)}`}
                    className={cn(
                      "flex h-5 min-w-5 items-center justify-center rounded-full px-1 text-[11px] font-bold text-[#2B2420] transition-colors duration-150 hover:bg-[#2B2420]/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2B2420]",
                      isSelected &&
                        "bg-[#2B2420] text-[#ffd000] hover:bg-[#2B2420]",
                    )}
                    onClick={() => onSelectThread(thread.id)}
                    onMouseEnter={() => onHoverThread(thread.id)}
                    onFocus={() => onHoverThread(thread.id)}
                    onBlur={() => onHoverThread(null)}
                  >
                    {threadNumber(thread)}
                  </button>
                );
              })}
            </div>
          );
        })}
        {draft && draftPoint ? (
          <div
            aria-hidden="true"
            className="absolute size-6 -translate-y-full rounded-full rounded-bl-[3px] border-2 border-white bg-[#2B2420] shadow-[0_6px_16px_rgba(0,0,0,0.28)]"
            style={{ left: draftPoint.x, top: draftPoint.y }}
          />
        ) : null}
        {selection && !draft ? (
          <SelectionCommentButton
            selection={selection}
            toScreen={toScreen}
            frame={overlaySize}
            onComment={onCommentOnSelection}
          />
        ) : null}
        {draft ? (
          <CommentComposer
            anchor={draft.anchor}
            // The element can drop out of the layout (a width change hid it);
            // keep the composer up at the top so the comment can still be
            // finished or cancelled.
            placement={composerAt ?? topCenterPlacement(overlaySize)}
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

function QuoteMark({
  testId,
  box,
  strong,
  revision = false,
}: {
  testId: string;
  box: FrameRect;
  strong: boolean;
  revision?: boolean;
}) {
  return (
    <div
      data-testid={testId}
      data-strong={strong || undefined}
      className={cn(
        "pointer-events-none absolute rounded-[2px] transition-colors duration-150",
        revision
          ? "bg-sky-400/25 shadow-[inset_0_-2px_0_var(--color-sky-500)]"
          : strong
            ? "bg-[#ffd000]/45 shadow-[inset_0_-2px_0_#e0b800]"
            : "bg-[#ffd000]/20 shadow-[inset_0_-1px_0_rgba(224,184,0,0.7)]",
      )}
      style={{
        left: box.x - 1,
        top: box.y,
        width: box.width + 2,
        height: box.height,
      }}
    />
  );
}

/**
 * A small Comment button at the end of a selection, after a short pause.
 * It takes no focus, so selecting to copy is never interrupted.
 */
function SelectionCommentButton({
  selection,
  toScreen,
  frame,
  onComment,
}: {
  selection: FrameSelection;
  toScreen: (rect: FrameRect) => FrameRect;
  frame: { width: number; height: number };
  onComment: () => void;
}) {
  const touch = selection.touch === true;
  const [mouseVisible, setMouseVisible] = useState(false);
  const key = `${selection.anchor.selector}\n${selection.anchor.quote.start}\n${selection.anchor.quote.exact}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new selection restarts the pause
  useEffect(() => {
    if (touch) return;
    setMouseVisible(false);
    const timer = window.setTimeout(
      () => setMouseVisible(true),
      SELECTION_BUTTON_DELAY_MS,
    );
    return () => window.clearTimeout(timer);
  }, [key, touch]);
  const visible = touch || mouseVisible;
  const figurePin = selection.anchor.quote.figurePin;
  const lines = selection.quoteRects?.map(toScreen);
  const lastLine = touch
    ? lines
        ?.filter((line) => line.y < frame.height && line.y + line.height > 0)
        .at(-1)
    : lines?.at(-1);
  const end = lastLine ?? toScreen(selection.rect);
  const height = touch ? 44 : 28;
  const gap = touch ? 12 : 6;
  const width = figurePin ? 168 : 104;
  const left = Math.min(
    Math.max(4, end.x + end.width - 8),
    Math.max(4, frame.width - width - 4),
  );
  const below =
    figurePin && !touch ? Math.max(4, end.y + gap) : end.y + end.height + gap;
  const above = end.y - height - gap;
  const top =
    below + height <= frame.height
      ? below
      : figurePin && above < 0
        ? Math.max(4, end.y + gap)
        : above;
  if (top < 0 || top + height > frame.height) return null;
  return (
    <Button
      type="button"
      size="sm"
      data-testid="html-artifact-selection-comment"
      data-visible={visible || undefined}
      aria-keyshortcuts="C"
      tabIndex={-1}
      // Keep the press from clearing the selection it is about.
      onPointerDown={(event) => event.preventDefault()}
      onClick={onComment}
      className={cn(
        "pointer-events-auto absolute gap-1.5 rounded-[7px] bg-[#2B2420] px-2.5 text-xs font-semibold text-white shadow-[0_8px_20px_rgba(0,0,0,0.25)] transition-opacity duration-150 hover:bg-[#3a322b] dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white",
        visible ? "opacity-100" : "pointer-events-none opacity-0",
      )}
      style={{ left, top, height }}
    >
      <MessageSquarePlus className="size-3.5" />
      {figurePin ? "Pin quote to figure" : "Comment"}
      {touch ? null : (
        <kbd className="rounded-[4px] border border-current/25 px-1 font-sans text-[10px] font-medium opacity-70">
          C
        </kbd>
      )}
    </Button>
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
        "pointer-events-auto absolute animate-in fade-in-0 rounded-xl border border-[#DFDFDC] bg-white p-2.5 shadow-[0_20px_48px_rgba(57,47,38,0.22)] transition-shadow duration-200 dark:border-slate-600 dark:bg-slate-800 dark:shadow-[0_20px_48px_rgba(0,0,0,0.5)]",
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

/**
 * `<button> Export CSV` — which element a comment is about, or for a
 * comment on selected words, the words themselves.
 */
export function ElementChip({
  anchor,
  className,
}: {
  anchor: Pick<ElementAnchor, "tag" | "text" | "quote"> | null;
  className?: string;
}) {
  if (anchor?.quote) {
    return (
      <div
        data-testid="html-artifact-quote-chip"
        title={anchor.quote.exact}
        className={cn(
          "min-w-0 border-l-2 border-[#ffd000] pl-2 text-[12px] leading-[1.35rem] text-stone-700 dark:text-slate-200",
          className,
        )}
      >
        <span className="line-clamp-2">
          “{anchor.quote.exact}
          {anchor.quote.truncated ? "…" : ""}”
        </span>
        {anchor.quote.figurePin ? (
          <span className="block text-[11px] text-muted-foreground">
            Pinned to figure
          </span>
        ) : null}
      </div>
    );
  }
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
