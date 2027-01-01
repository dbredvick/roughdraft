import type { Editor } from "@tiptap/core";
import { useCallback, useEffect } from "react";
import { Popover, PopoverContent } from "./components/ui/popover";

export interface SuggestionHintTarget {
  kind: "code" | "attachment" | "upload";
  position?: number;
  /** The files that couldn't be uploaded. */
  failed?: string[];
}

const labels = {
  code: "Suggestions in code",
  attachment: "Attachments in Suggesting mode",
  upload: "Files that weren’t added",
};
const fileList = new Intl.ListFormat("en");

interface SuggestionHintProps extends SuggestionHintTarget {
  editor: Editor;
  onClose: () => void;
}

export function SuggestionHint({
  editor,
  kind,
  position,
  failed = [],
  onClose,
}: SuggestionHintProps) {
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
          position ?? editor.state.selection.to,
        );
        return new DOMRect(left, top, 0, bottom - top);
      },
    }),
    [editor, position],
  );

  return (
    <Popover open onOpenChange={(open) => !open && onClose()}>
      <PopoverContent
        anchor={cursor}
        align="center"
        initialFocus={false}
        finalFocus={false}
        aria-label={labels[kind]}
        data-testid={`${kind}-suggestion-hint`}
        className="px-4 py-3 text-[13px] leading-5 wrap-anywhere"
      >
        <p role="status">
          {kind === "upload"
            ? `Couldn’t add ${fileList.format(failed)}. Try adding ${failed.length === 1 ? "it" : "them"} again.`
            : kind === "attachment"
              ? "Attachments can’t be suggested. Switch to Editing to add a file or image."
              : "Suggestions don't work inside code. Select the part you mean and comment on it, or switch to Editing to change it yourself."}
        </p>
      </PopoverContent>
    </Popover>
  );
}
