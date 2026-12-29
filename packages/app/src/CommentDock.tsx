import type { Editor } from "@tiptap/react";
import { ChevronDown } from "lucide-react";
import { type ReactNode, useEffect, useRef } from "react";
import { getScrollParent } from "./lib/keep-in-place";
import { cn } from "./lib/utils";

/** Room left between the text being discussed and the box. */
const TEXT_GAP = 12;

interface CommentDockProps {
  editor: Editor | null;
  open: boolean;
  /** Resolves the current thread's range against the latest document. */
  getThreadRange: (editor: Editor) => { from: number; to: number } | null;
  /** Left out while a new comment is written, which has its own way out. */
  onClose?: () => void;
  className?: string;
  /** Stays mounted while closed, so a half-written comment is kept. */
  children: ReactNode;
}

/**
 * Comments on the selected text, for windows too narrow for the rail. Sits at
 * the bottom of the window so opening it never moves the reader's place. Goes
 * after the document in its column.
 */
export function CommentDock({
  editor,
  open,
  getThreadRange,
  onClose,
  className,
  children,
}: CommentDockProps) {
  const dockRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);

  // The box covers the bottom of the page as it opens, as it grows with what's
  // typed, and as a phone's keyboard pushes it up. Scroll the selected text
  // clear of it, but leave a reader who has scrolled away where they are.
  // Starts over for each thread, whose text may be partly behind an open box.
  useEffect(() => {
    const dock = dockRef.current;
    const box = boxRef.current;
    const scrollParent = dock && getScrollParent(dock);
    if (!editor || !dock || !box || !scrollParent) return;
    const viewport = window.visualViewport;
    let previousTop: number | null = null;

    const keepTextClear = () => {
      if (box.offsetHeight === 0) {
        previousTop = null;
        return;
      }
      const { top: boxTop } = box.getBoundingClientRect();
      // On opening, the keyboard may already cover the text. Only later
      // resizes should ignore text the reader has scrolled out of view.
      const uncoveredTo = previousTop ?? Number.POSITIVE_INFINITY;
      previousTop = boxTop;
      if (boxTop >= uncoveredTo) return;

      // A tap can open a card before the caret moves. Only a new draft
      // without a marked range needs to rely on the selection.
      const { from, to } = getThreadRange(editor) ?? editor.state.selection;
      const textTop = editor.view.coordsAtPos(from).top;
      const textBottom = editor.view.coordsAtPos(to, -1).bottom + TEXT_GAP;
      if (textTop >= uncoveredTo || textBottom <= boxTop) return;

      // A passage too long to fit keeps its beginning in view.
      const roomAbove = textTop - scrollParent.getBoundingClientRect().top;
      scrollParent.scrollTop += Math.max(
        0,
        Math.min(textBottom - boxTop, roomAbove - TEXT_GAP),
      );
    };

    const updateKeyboardInset = () => {
      // Zooming in also shrinks the visible area, without a keyboard.
      const hidden =
        viewport && viewport.scale === 1
          ? window.innerHeight - viewport.height - viewport.offsetTop
          : 0;
      dock.style.setProperty("--keyboard", `${Math.max(0, hidden)}px`);
    };
    const stayAboveKeyboard = () => {
      updateKeyboardInset();
      keepTextClear();
    };

    // A touch selection can open the keyboard before the dock mounts.
    updateKeyboardInset();
    const observer = new ResizeObserver(keepTextClear);
    observer.observe(box);
    viewport?.addEventListener("resize", stayAboveKeyboard);
    viewport?.addEventListener("scroll", stayAboveKeyboard);
    return () => {
      observer.disconnect();
      viewport?.removeEventListener("resize", stayAboveKeyboard);
      viewport?.removeEventListener("scroll", stayAboveKeyboard);
    };
  }, [editor, getThreadRange]);

  return (
    // As tall as the box can get plus any keyboard below it, so the end of the
    // document can always scroll clear and nothing shifts when the box closes.
    // The box gets at most half of what the keyboard leaves visible, and a long
    // draft scrolls in its own field so Save stays in reach.
    <div
      ref={dockRef}
      className={cn(
        "pointer-events-none sticky -bottom-5 pointer-coarse:bottom-3 z-40 -mx-5 -mt-24 -mb-5 flex h-[calc(var(--box)+var(--keyboard))] items-end pb-(--keyboard) [--box:min(24rem,50svh-var(--keyboard)/2)] [--keyboard:0px] sm:mx-0",
        className,
      )}
    >
      <div
        ref={boxRef}
        hidden={!open}
        data-testid="document-comment-fallback"
        data-comment-thread-container="true"
        className="pointer-events-auto max-h-full [&_textarea]:max-h-[calc(var(--box)-6rem)] w-full cursor-auto overflow-y-auto overscroll-contain rounded-xl border border-[#DFDFDC] bg-white shadow-[0_20px_48px_rgba(57,47,38,0.14)] dark:border-slate-600 dark:bg-card dark:shadow-[0_20px_48px_rgba(0,0,0,0.4)]"
      >
        {onClose ? (
          <button
            type="button"
            data-testid="document-comment-close"
            className="flex min-h-10 w-full cursor-pointer items-center justify-between rounded-xl px-3 text-[13px] leading-5 text-stone-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-stone-300 focus-visible:ring-inset dark:text-slate-400 dark:focus-visible:ring-slate-600"
            onClick={onClose}
          >
            Close
            <ChevronDown aria-hidden="true" className="size-3.5" />
          </button>
        ) : null}
        {children}
      </div>
    </div>
  );
}
