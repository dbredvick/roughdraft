import type { Editor } from "@tiptap/react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  getCommentAnchorMeasurements,
  getVisibleAnchorRect,
  groupCommentAnchorMeasurements,
  type CommentGroupAnchor,
} from "./document-comments";

interface CommentAnchorLayoutState {
  commentGroups: CommentGroupAnchor[];
  contentHeight: number;
}

export function useCommentAnchorLayout(editor: Editor | null, enabled = true) {
  const frameRef = useRef<number | null>(null);
  const [layoutState, setLayoutState] = useState<CommentAnchorLayoutState>({
    commentGroups: [],
    contentHeight: 0,
  });

  const cancelScheduledMeasure = useCallback(() => {
    if (frameRef.current == null) return;
    cancelAnimationFrame(frameRef.current);
    frameRef.current = null;
  }, []);

  /**
   * Measures in the current step. For a comment that was just added, whose box
   * has to be on screen before the next key press.
   */
  const measureLayoutNow = useCallback(() => {
    cancelScheduledMeasure();
    let editorElement: HTMLElement | undefined;

    try {
      editorElement = editor?.view.dom as HTMLElement | undefined;
    } catch {
      editorElement = undefined;
    }

    if (!editorElement) {
      setLayoutState({
        commentGroups: [],
        contentHeight: 0,
      });
      return;
    }

    const editorRect = editorElement.getBoundingClientRect();
    const anchorElements = editorElement.querySelectorAll<HTMLElement>(
      ".comment-anchor[data-comment-ids]",
    );
    const measurements = getCommentAnchorMeasurements(
      [...anchorElements].map((anchor) => ({
        dataset: anchor.dataset,
        getBoundingClientRect: () => getVisibleAnchorRect(anchor),
      })),
      editorRect.top,
      1,
    );

    setLayoutState({
      commentGroups: groupCommentAnchorMeasurements(measurements),
      contentHeight: editorRect.height,
    });
  }, [cancelScheduledMeasure, editor]);

  const measureLayout = useCallback(() => {
    cancelScheduledMeasure();
    if (!enabled) {
      setLayoutState({
        commentGroups: [],
        contentHeight: 0,
      });
      return;
    }

    frameRef.current = requestAnimationFrame(measureLayoutNow);
  }, [cancelScheduledMeasure, enabled, measureLayoutNow]);

  useEffect(() => {
    measureLayout();

    return cancelScheduledMeasure;
  }, [cancelScheduledMeasure, measureLayout]);

  useEffect(() => {
    if (!enabled || !editor) return;

    const handleEditorUpdate = () => {
      measureLayout();
    };

    const editorElement = editor.view.dom as HTMLElement;
    const resizeObserver = new ResizeObserver(() => {
      measureLayout();
    });

    resizeObserver.observe(editorElement);
    if (editorElement.parentElement) {
      resizeObserver.observe(editorElement.parentElement);
    }

    editor.on("update", handleEditorUpdate);
    editor.on("selectionUpdate", handleEditorUpdate);
    editor.on("detailsToggle", handleEditorUpdate);
    window.addEventListener("resize", handleEditorUpdate);

    if (document.fonts) {
      void document.fonts.ready.then(handleEditorUpdate);
    }

    return () => {
      resizeObserver.disconnect();
      editor.off("update", handleEditorUpdate);
      editor.off("selectionUpdate", handleEditorUpdate);
      editor.off("detailsToggle", handleEditorUpdate);
      window.removeEventListener("resize", handleEditorUpdate);
    };
  }, [editor, enabled, measureLayout]);

  return {
    ...layoutState,
    measureLayout,
    measureLayoutNow,
  };
}
