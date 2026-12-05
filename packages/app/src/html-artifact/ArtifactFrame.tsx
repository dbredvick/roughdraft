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
export const ARTIFACT_FRAME_SANDBOX =
  "allow-scripts allow-forms allow-modals allow-popups allow-downloads";

const COMPOSER_WIDTH = 288;

export interface CommentDraft {
  anchor: ElementAnchor;
}

interface ArtifactFrameProps {
  frameUrl: string;
  frameKey: number;
  title: string;
  frameRef: React.RefObject<HTMLIFrameElement | null>;
  commenting: boolean;
  hoverRect: FrameRect | null;
  positions: Map<string, AnchorPosition>;
  openThreads: HtmlReviewThread[];
  selectedThreadId: string | null;
  highlightedThreadId: string | null;
  draft: CommentDraft | null;
  draftPosition: AnchorPosition | undefined;
  onSelectThread: (threadId: string) => void;
  onHoverThread: (threadId: string | null) => void;
  onSubmitDraft: (body: string) => Promise<void>;
  onCancelDraft: () => void;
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
  commenting,
  hoverRect,
  positions,
  openThreads,
  selectedThreadId,
  highlightedThreadId,
  draft,
  draftPosition,
  onSelectThread,
  onHoverThread,
  onSubmitDraft,
  onCancelDraft,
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

  const highlightedPosition = highlightedThreadId
    ? positions.get(highlightedThreadId)
    : undefined;
  const draftPoint =
    draft && draftPosition?.status === "anchored"
      ? pinPoint(draftPosition.rect, draft.anchor.point)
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
        className="block h-full w-full border-0 bg-white"
      />
      <div
        ref={overlayRef}
        data-testid="html-artifact-overlay"
        className="pointer-events-none absolute inset-0 overflow-hidden"
      >
        {commenting && hoverRect ? (
          <div
            data-testid="html-artifact-hover-highlight"
            className={highlightStyle}
            style={{
              left: hoverRect.x,
              top: hoverRect.y,
              width: hoverRect.width,
              height: hoverRect.height,
            }}
          />
        ) : null}
        {highlightedPosition?.status === "anchored" ? (
          <div
            data-testid="html-artifact-thread-highlight"
            className={highlightStyle}
            style={{
              left: highlightedPosition.rect.x,
              top: highlightedPosition.rect.y,
              width: highlightedPosition.rect.width,
              height: highlightedPosition.rect.height,
            }}
          />
        ) : null}
        {openThreads.map((thread) => {
          const position = positions.get(thread.id);
          if (!thread.anchor || position?.status !== "anchored") return null;
          const point = pinPoint(position.rect, thread.anchor.point);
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
          <>
            <div
              aria-hidden="true"
              className="absolute size-6 -translate-y-full rounded-full rounded-bl-[3px] border-2 border-white bg-[#2B2420] shadow-[0_6px_16px_rgba(0,0,0,0.28)]"
              style={{ left: draftPoint.x, top: draftPoint.y }}
            />
            <CommentComposer
              anchor={draft.anchor}
              left={Math.max(
                8,
                draftPoint.x + COMPOSER_WIDTH + 40 > overlaySize.width
                  ? draftPoint.x - COMPOSER_WIDTH - 8
                  : draftPoint.x + 32,
              )}
              top={Math.min(
                Math.max(8, draftPoint.y - 24),
                Math.max(8, overlaySize.height - 180),
              )}
              onSubmit={onSubmitDraft}
              onCancel={onCancelDraft}
            />
          </>
        ) : null}
      </div>
    </div>
  );
}

function CommentComposer({
  anchor,
  left,
  top,
  onSubmit,
  onCancel,
}: {
  anchor: ElementAnchor;
  left: number;
  top: number;
  onSubmit: (body: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [body, setBody] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const trimmed = body.trim();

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
      className="pointer-events-auto absolute rounded-xl border border-[#DFDFDC] bg-white p-2.5 shadow-[0_20px_48px_rgba(57,47,38,0.22)] dark:border-slate-600 dark:bg-slate-800 dark:shadow-[0_20px_48px_rgba(0,0,0,0.5)]"
      style={{ left, top, width: COMPOSER_WIDTH }}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <ElementChip anchor={anchor} className="mb-2" />
      <Textarea
        data-testid="html-artifact-composer-input"
        autoFocus
        value={body}
        rows={3}
        maxLength={4000}
        placeholder="Leave a comment"
        className="min-h-16 resize-none px-2.5 py-2 text-[13px] leading-5 md:text-[13px]"
        onChange={(event) => setBody(event.currentTarget.value)}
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
