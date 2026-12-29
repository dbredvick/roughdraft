import type { Editor } from "@tiptap/core";
import { useCallback, useEffect } from "react";
import { Popover, PopoverContent } from "./components/ui/popover";

interface CodeSuggestionHintProps {
  editor: Editor;
  onClose: () => void;
}

/** Says why an edit to code did nothing in Suggesting mode, beside the cursor. */
export function CodeSuggestionHint({
  editor,
  onClose,
}: CodeSuggestionHintProps) {
  useEffect(() => {
    editor.on("selectionUpdate", onClose);
    return () => {
      editor.off("selectionUpdate", onClose);
    };
  }, [editor, onClose]);

  const cursor = useCallback(
    () => ({
      contextElement: editor.view.dom,
      getBoundingClientRect: () => {
        const { left, top, bottom } = editor.view.coordsAtPos(
          editor.state.selection.to,
        );
        return new DOMRect(left, top, 0, bottom - top);
      },
    }),
    [editor],
  );

  return (
    <Popover open onOpenChange={(open) => !open && onClose()}>
      <PopoverContent
        anchor={cursor}
        align="center"
        initialFocus={false}
        finalFocus={false}
        aria-label="Suggestions in code"
        data-testid="code-suggestion-hint"
        className="px-4 py-3 text-[13px] leading-5"
      >
        <p role="status">
          Suggestions don't work inside code. Select the part you mean and
          comment on it, or switch to Editing to change it yourself.
        </p>
      </PopoverContent>
    </Popover>
  );
}
