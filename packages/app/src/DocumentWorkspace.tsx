import {
  AlertTriangle,
  Check,
  ChevronDown,
  CodeXml,
  Copy,
  Ellipsis,
  Eye,
  Loader2,
  MessageSquarePlus,
  PencilLine,
  RefreshCcw,
  Upload,
} from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type { DocumentEditorViewMode } from "./app-navigation";
import { RemoteSessionBanner } from "./components/RemoteSessionBanner";
import { Button } from "./components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./components/ui/dialog";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "./components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectItemText,
  SelectTrigger,
} from "./components/ui/select";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "./components/ui/tooltip";
import {
  criticMarkdownHasReviewRail,
  markdownToCleanRichHtml,
} from "./critic-markup";
import { cn } from "./lib/utils";
import {
  type DocumentInteractionMode,
  type DocumentSaveController,
  type DocumentSaveState,
  PageCard,
} from "./PageCard";
import {
  type DiskChangeState,
  ReviewHandoffControl,
  ReviewNotReadyError,
  unfinishedTextError,
  writePlainTextToClipboard,
} from "./ReviewHandoffControl";
import type { CompleteReviewOptions, Page, StorageBackend } from "./storage";
import type { UnsavedText } from "./unsaved-text";
import { useReviewLayoutShiftAnimation } from "./useReviewLayoutShiftAnimation";

type FileCopyAction = "path" | "filename" | "markdown" | "rich-text";
const FILE_COPY_PREVIEW_MAX_LENGTH = 34;

const documentInteractionModeOptions = [
  { value: "editing", label: "Editing", Icon: PencilLine },
  { value: "suggesting", label: "Suggesting", Icon: MessageSquarePlus },
  { value: "viewing", label: "Viewing", Icon: Eye },
] satisfies {
  value: DocumentInteractionMode;
  label: string;
  Icon: typeof Eye;
}[];

const conflictNoticeCopy: Record<
  Exclude<DiskChangeState, "clean">,
  {
    title: string;
    body: string;
  }
> = {
  changed: {
    title: "File changed on disk",
    body: "Roughdraft found a newer version of this file on disk. Reload to use that version, or overwrite it with your current draft.",
  },
  conflict: {
    title: "Save conflict",
    body: "Roughdraft couldn’t combine your unsaved edits with the newer version on disk. Reloading discards them, so copy them first.",
  },
  "missing-feedback": {
    title: "The updated file is missing a comment or suggestion you saved",
    body: "Someone may have saved an older copy or removed it on purpose. Autosave is paused. “Restore feedback” puts it back and keeps the other changes.",
  },
  "moved-feedback": {
    title:
      "A comment or suggestion you saved is in a different place in the updated file",
    body: "Someone may have saved an older copy or moved it on purpose. Autosave is paused. “Restore feedback” moves it back to where you saved it and keeps the other changes.",
  },
  "feedback-conflict": {
    title: "Roughdraft couldn’t match your saved feedback to the updated file",
    body: "Autosave is paused. Your draft is still here.",
  },
  paused: {
    title: "Autosave paused",
    body: "Keep editing locally, then reload from disk to discard your draft or overwrite the disk file when you are ready.",
  },
  deleted: {
    title: "File moved or deleted",
    body: "Roughdraft can’t save until the file is back.",
  },
};

const conflictActionClass =
  "h-8 rounded-[7px] bg-white/55 dark:bg-white/10 px-2 text-xs text-amber-950 dark:text-amber-100 hover:bg-white dark:hover:bg-white/20";

/** The choice to start with, which is never one that loses something. */
const conflictLeadActionClass =
  "h-8 rounded-[7px] bg-amber-900 dark:bg-amber-600 px-2 text-xs text-white hover:bg-amber-800 hover:text-white dark:hover:bg-amber-500";

/** Overwriting loses what someone else wrote, so it takes a second step. */
function FileConflictOptions({
  filename,
  unsavedKind,
  onOverwrite,
  copyAction,
}: {
  copyAction?: ReactNode;
  filename: string;
  unsavedKind?: UnsavedText["kind"];
  onOverwrite: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const overwrite = (
    <Button
      type="button"
      data-testid="file-conflict-action-overwrite"
      variant="ghost"
      size="sm"
      className={copyAction ? "h-9 justify-start" : conflictActionClass}
      onClick={() => {
        setOptionsOpen(false);
        setOpen(true);
      }}
    >
      <Upload className="size-3.5" />
      Overwrite disk file…
    </Button>
  );
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      {copyAction ? (
        <Popover open={optionsOpen} onOpenChange={setOptionsOpen}>
          <PopoverTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-lg"
                aria-label="More options"
                data-testid="file-conflict-action-options"
                className={cn(conflictActionClass, "max-sm:size-9")}
              />
            }
          >
            <Ellipsis />
          </PopoverTrigger>
          <PopoverContent
            aria-label="File conflict options"
            className="grid w-auto min-w-44 p-1"
          >
            {copyAction}
            {overwrite}
          </PopoverContent>
        </Popover>
      ) : (
        overwrite
      )}
      <DialogContent
        data-testid="overwrite-confirm"
        initialFocus={cancelButton}
        showCloseButton={false}
        className="max-w-md"
      >
        <DialogHeader>
          <DialogTitle>Overwrite the newer file?</DialogTitle>
          <DialogDescription className="break-words">
            <strong>{filename}</strong> has changes that aren’t in your version.
            Overwriting replaces the whole file with yours, and those changes
            are lost.
            {unsavedKind
              ? ` The ${unsavedKind} you’re writing isn’t included. It stays open, so you can finish it afterwards.`
              : null}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            variant="ghost"
            size="lg"
            data-testid="overwrite-confirm-overwrite"
            onClick={() => {
              setOpen(false);
              onOverwrite();
            }}
          >
            Overwrite file
          </Button>
          <Button
            size="lg"
            ref={cancelButton}
            data-testid="overwrite-confirm-cancel"
            onClick={() => setOpen(false)}
          >
            Cancel
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const fileCopyMenuOptions = [
  { action: "path", label: "Path" },
  { action: "filename", label: "Filename" },
  { action: "markdown", label: "Markdown" },
  { action: "rich-text", label: "Rich text" },
] satisfies {
  action: FileCopyAction;
  label: string;
}[];

function formatFileCopyPreview(value: string) {
  const normalized = value.replace(/\s+/g, " ").trim();
  if (normalized.length <= FILE_COPY_PREVIEW_MAX_LENGTH) return normalized;
  return `${normalized.slice(0, FILE_COPY_PREVIEW_MAX_LENGTH - 1)}...`;
}

function markdownToPlainText(markdown: string) {
  const template = document.createElement("template");
  template.innerHTML = markdownToCleanRichHtml(markdown);
  for (const lineBreak of template.content.querySelectorAll("br")) {
    // The HTML can have a new line of its own after the tag.
    const next = lineBreak.nextSibling?.textContent;
    lineBreak.replaceWith(next?.startsWith("\n") ? "" : "\n");
  }
  return (template.content.textContent ?? "").trimEnd();
}

async function writeRichTextToClipboard(markdown: string) {
  const clipboardWithRichText = navigator.clipboard as Clipboard & {
    write?: Clipboard["write"];
  };
  const html = markdownToCleanRichHtml(markdown);
  const plainText = markdownToPlainText(markdown);

  if (clipboardWithRichText.write && typeof ClipboardItem !== "undefined") {
    await clipboardWithRichText.write([
      new ClipboardItem({
        "text/html": new Blob([html], { type: "text/html" }),
        "text/plain": new Blob([plainText], { type: "text/plain" }),
      }),
    ]);
    return;
  }

  await writePlainTextToClipboard(plainText);
}

function getSaveStatusViewModel(
  saveState: DocumentSaveState,
  diskChangeState: DiskChangeState,
) {
  if (
    diskChangeState === "conflict" ||
    diskChangeState === "feedback-conflict" ||
    diskChangeState === "missing-feedback" ||
    diskChangeState === "moved-feedback"
  ) {
    return {
      label: "Save conflict",
      ariaLabel: "Save conflict",
      tone: "warning" as const,
      Icon: AlertTriangle,
    };
  }

  if (diskChangeState === "changed") {
    return {
      label: "File changed on disk",
      ariaLabel: "File changed on disk",
      tone: "warning" as const,
      Icon: AlertTriangle,
    };
  }

  if (diskChangeState === "deleted") {
    return {
      label: "File moved or deleted",
      ariaLabel: "File moved or deleted",
      tone: "warning" as const,
      Icon: AlertTriangle,
    };
  }

  if (diskChangeState === "paused") {
    return {
      label: "Autosave paused",
      ariaLabel: "Autosave paused",
      tone: "warning" as const,
      Icon: AlertTriangle,
    };
  }

  if (saveState === "saving") {
    return {
      label: "Saving",
      ariaLabel: "Saving",
      tone: "neutral" as const,
      Icon: Loader2,
    };
  }

  if (saveState === "error") {
    return {
      label: "Save failed",
      ariaLabel: "Save failed",
      tone: "danger" as const,
      Icon: AlertTriangle,
    };
  }

  if (saveState === "unsaved") {
    return {
      label: "Unsaved changes",
      ariaLabel: "Unsaved changes",
      tone: "neutral" as const,
      Icon: Loader2,
    };
  }

  return {
    label: "Saved",
    ariaLabel: "Saved",
    tone: "success" as const,
    Icon: Check,
  };
}

export function DocumentSaveStatusIndicator({
  saveState,
  diskChangeState,
}: {
  saveState: DocumentSaveState;
  diskChangeState: DiskChangeState;
}) {
  const saveStatus = getSaveStatusViewModel(saveState, diskChangeState);
  const SaveStatusIcon = saveStatus.Icon;

  return (
    <span
      data-testid="document-save-status"
      role="status"
      aria-label={saveStatus.ariaLabel}
      className={cn(
        "inline-flex size-7 shrink-0 items-center justify-center text-stone-400 dark:text-stone-500",
        saveStatus.tone === "warning" && "text-amber-600 dark:text-amber-400",
        saveStatus.tone === "danger" && "text-red-600 dark:text-red-400",
      )}
    >
      <SaveStatusIcon
        data-testid="document-save-status-icon"
        className={cn(
          "size-3.5 shrink-0",
          (saveStatus.label === "Saving" ||
            saveStatus.label === "Unsaved changes") &&
            "animate-spin",
          saveStatus.label === "Saved" && "document-save-status-saved",
        )}
        aria-hidden="true"
      />
    </span>
  );
}

export {
  getReviewHandoffButtonLabel,
  isReviewHandoffDisabled,
} from "./ReviewHandoffControl";

export function shouldLatchDocumentChangedSinceOpen({
  isDirty,
  documentChangeTrackingReady,
}: {
  isDirty: boolean;
  documentChangeTrackingReady: boolean;
}) {
  return isDirty && documentChangeTrackingReady;
}

interface DocumentWorkspaceProps {
  documentPage: Page | null;
  activeDocumentPath: string | null;
  documentCopyPath: string | null;
  documentFilenameLabel: string;
  documentEditorViewMode: DocumentEditorViewMode;
  onDocumentEditorViewModeChange: (mode: DocumentEditorViewMode) => void;
  onSaveDocument: (id: string, content: string) => Promise<string | undefined>;
  onSaveControllerChange?: (controller: DocumentSaveController | null) => void;
  onDocumentSaveStateChange: (state: DocumentSaveState) => void;
  onDocumentDirtyStateChange: (isDirty: boolean) => void;
  onUnsavedTextChange?: (unsavedText: UnsavedText | null) => void;
  onDocumentLocalContentChange: (markdown: string) => void;
  documentDiskChangeState: DiskChangeState;
  conflictPassage?: string | null;
  onReattachComment?: () => Promise<boolean>;
  documentForceResetKey: string | null;
  onReloadDocumentFromDisk: () => void | Promise<void>;
  onKeepEditingWithoutAutosave: () => void;
  onOverwriteDocumentOnDisk: () => void | Promise<void>;
  onCompleteReview: (
    options?: CompleteReviewOptions,
  ) => Promise<{ delivered: boolean }>;
  backend: StorageBackend | null;
}

export function DocumentWorkspace({
  documentPage,
  activeDocumentPath,
  documentCopyPath,
  documentFilenameLabel,
  documentEditorViewMode,
  onDocumentEditorViewModeChange,
  onSaveDocument,
  onSaveControllerChange,
  onDocumentSaveStateChange,
  onDocumentDirtyStateChange,
  onUnsavedTextChange,
  onDocumentLocalContentChange,
  documentDiskChangeState,
  conflictPassage,
  onReattachComment,
  documentForceResetKey,
  onReloadDocumentFromDisk,
  onKeepEditingWithoutAutosave,
  onOverwriteDocumentOnDisk,
  onCompleteReview,
  backend,
}: DocumentWorkspaceProps) {
  const [documentInteractionMode, setDocumentInteractionMode] =
    useState<DocumentInteractionMode>("suggesting");
  const [saveState, setSaveState] = useState<DocumentSaveState>("saved");
  const [fileCopyMarkdown, setFileCopyMarkdown] = useState<string | null>(null);
  const [copiedFileAction, setCopiedFileAction] =
    useState<FileCopyAction | null>(null);
  const [documentChangedSinceOpen, setDocumentChangedSinceOpen] =
    useState(false);
  const copiedFileActionTimeoutRef = useRef<number | null>(null);
  const saveControllerRef = useRef<DocumentSaveController | null>(null);
  const handleSaveControllerChange = useCallback(
    (controller: DocumentSaveController | null) => {
      saveControllerRef.current = controller;
      onSaveControllerChange?.(controller);
    },
    [onSaveControllerChange],
  );
  const documentChangeTrackingReadyRef = useRef(false);
  const [unsavedText, setUnsavedText] = useState<UnsavedText | null>(null);
  const [unsavedTextCopied, setUnsavedTextCopied] = useState(false);
  const copyRevisionRef = useRef(0);
  const invalidateCopy = useCallback(() => {
    copyRevisionRef.current++;
    setUnsavedTextCopied(false);
  }, []);
  const [viewSwitchBlocked, setViewSwitchBlocked] = useState(false);
  const handleUnsavedTextChange = useCallback(
    (next: UnsavedText | null) => {
      setUnsavedText(next);
      invalidateCopy();
      if (!next) setViewSwitchBlocked(false);
      onUnsavedTextChange?.(next);
    },
    [invalidateCopy, onUnsavedTextChange],
  );
  // Only for a moment, because what's typed next isn't on the clipboard.
  useEffect(() => {
    if (!unsavedTextCopied) return;
    const timer = window.setTimeout(() => setUnsavedTextCopied(false), 3000);
    return () => window.clearTimeout(timer);
  }, [unsavedTextCopied]);
  const viewToggleRef = useRef<HTMLButtonElement>(null);
  const wentToTextRef = useRef(false);

  const handleSaveStateChange = useCallback(
    (state: DocumentSaveState) => {
      setSaveState(state);
      onDocumentSaveStateChange(state);
    },
    [onDocumentSaveStateChange],
  );

  // Both editors report rail presence after mount. Re-parsing the parent's
  // saved copy on every acknowledgement is expensive and can lag live edits.
  const [documentHasComments, setDocumentHasComments] = useState(
    () =>
      !!documentPage?.content &&
      criticMarkdownHasReviewRail(documentPage.content),
  );
  const documentHeaderRef =
    useReviewLayoutShiftAnimation<HTMLDivElement>(documentHasComments);

  useEffect(() => {
    const documentIdentity = `${activeDocumentPath ?? ""}:${documentPage?.id ?? ""}`;
    if (!documentIdentity) return;
    documentChangeTrackingReadyRef.current = false;
    setDocumentChangedSinceOpen(false);
    const readyTimer = window.setTimeout(() => {
      documentChangeTrackingReadyRef.current = true;
    }, 0);
    return () => window.clearTimeout(readyTimer);
  }, [activeDocumentPath, documentPage?.id]);

  useEffect(() => {
    return () => {
      if (copiedFileActionTimeoutRef.current !== null) {
        window.clearTimeout(copiedFileActionTimeoutRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!documentPage) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      const isSaveShortcut =
        event.key.toLowerCase() === "s" &&
        (event.metaKey || event.ctrlKey) &&
        !event.altKey;

      if (!isSaveShortcut) return;

      event.preventDefault();
      event.stopPropagation();

      if (documentDiskChangeState !== "clean") return;

      void saveControllerRef.current?.flushSave();
    };

    window.addEventListener("keydown", handleKeyDown, { capture: true });
    return () => {
      window.removeEventListener("keydown", handleKeyDown, { capture: true });
    };
  }, [documentDiskChangeState, documentPage]);

  const handleCompleteReview = useCallback(
    async (options?: CompleteReviewOptions) => {
      if (unsavedText) throw unfinishedTextError(unsavedText);
      // The button stays enabled while autosave is still pending, so make
      // sure any debounced edits are persisted before handing off.
      const flushResult = await saveControllerRef.current?.flushSave();
      if (flushResult && flushResult.status === "error") {
        throw flushResult.error;
      }
      if (flushResult?.status === "blocked") {
        throw new ReviewNotReadyError(
          "Resolve the file conflict before sending your review.",
        );
      }
      return onCompleteReview(options);
    },
    [onCompleteReview, unsavedText],
  );

  const handleDocumentDirtyStateChange = useCallback(
    (isDirty: boolean) => {
      if (
        shouldLatchDocumentChangedSinceOpen({
          isDirty,
          documentChangeTrackingReady: documentChangeTrackingReadyRef.current,
        })
      ) {
        setDocumentChangedSinceOpen(true);
      }
      onDocumentDirtyStateChange(isDirty);
    },
    [onDocumentDirtyStateChange],
  );

  const handleCopyFileMenuAction = useCallback(
    async (action: FileCopyAction) => {
      if (fileCopyMarkdown === null) return;

      const copyTextByAction: Record<
        Exclude<FileCopyAction, "rich-text">,
        string
      > = {
        path: documentCopyPath ?? activeDocumentPath ?? documentFilenameLabel,
        filename: documentFilenameLabel,
        markdown: fileCopyMarkdown,
      };

      try {
        if (action === "rich-text") {
          await writeRichTextToClipboard(fileCopyMarkdown);
        } else {
          await writePlainTextToClipboard(copyTextByAction[action]);
        }

        setCopiedFileAction(action);
        if (copiedFileActionTimeoutRef.current !== null) {
          window.clearTimeout(copiedFileActionTimeoutRef.current);
        }
        copiedFileActionTimeoutRef.current = window.setTimeout(() => {
          setCopiedFileAction(null);
          copiedFileActionTimeoutRef.current = null;
        }, 3000);
      } catch (error) {
        console.error("Failed to copy document data:", error);
      }
    },
    [
      activeDocumentPath,
      documentCopyPath,
      documentFilenameLabel,
      fileCopyMarkdown,
    ],
  );

  const editorViewModeToggleLabel =
    documentEditorViewMode === "rich-text"
      ? "Switch to code view"
      : "Switch to rich text view";
  const fileCopyPreviewByAction: Record<FileCopyAction, string> = {
    path: formatFileCopyPreview(
      documentCopyPath ?? activeDocumentPath ?? documentFilenameLabel,
    ),
    filename: formatFileCopyPreview(documentFilenameLabel),
    markdown: formatFileCopyPreview(fileCopyMarkdown ?? ""),
    "rich-text": formatFileCopyPreview(
      fileCopyMarkdown ? markdownToPlainText(fileCopyMarkdown) : "",
    ),
  };
  const activeDocumentInteractionMode = documentInteractionModeOptions.find(
    (option) => option.value === documentInteractionMode,
  );
  const ActiveDocumentInteractionModeIcon =
    activeDocumentInteractionMode?.Icon ?? PencilLine;
  // A save the conflict turned away leaves "error", not "unsaved".
  const hasUnsavedEdits = saveState !== "saved";
  const unsavedLabel = hasUnsavedEdits
    ? "changes"
    : (unsavedText?.kind ?? "changes");
  const feedbackMoved = documentDiskChangeState === "moved-feedback";
  const preview =
    documentDiskChangeState === "missing-feedback" || feedbackMoved;
  const copyDraft = documentDiskChangeState === "feedback-conflict";
  const savedFeedbackConflict = preview || copyDraft;
  const restoring = preview && saveState === "saving";
  const isFileGone = documentDiskChangeState === "deleted";
  const unsavedWork = [
    hasUnsavedEdits && "your edits",
    unsavedText && `the ${unsavedText.kind} you’re writing`,
  ]
    .filter(Boolean)
    .join(" and ");
  const unsavedPronoun = hasUnsavedEdits ? "them" : "it";
  const conflictNotice =
    documentDiskChangeState === "clean"
      ? null
      : conflictNoticeCopy[
          // A comment saved since the file changed is an edit reloading loses.
          documentDiskChangeState === "changed" && hasUnsavedEdits
            ? "conflict"
            : documentDiskChangeState
        ];
  const [keepState, setKeepState] = useState<
    "idle" | "checking" | "updated" | "error"
  >("idle");
  const canReattach =
    !savedFeedbackConflict &&
    onReattachComment &&
    unsavedText?.kind === "comment" &&
    !hasUnsavedEdits;
  useEffect(() => {
    if (!canReattach) setKeepState("idle");
  }, [canReattach]);

  const copyAction =
    unsavedText || hasUnsavedEdits || copyDraft ? (
      <Button
        type="button"
        data-testid="file-conflict-action-copy"
        variant="ghost"
        size="sm"
        className={
          canReattach
            ? "h-9 justify-start"
            : unsavedText || preview
              ? conflictActionClass
              : conflictLeadActionClass
        }
        onClick={async () => {
          const controller = saveControllerRef.current;
          const text = copyDraft
            ? [controller?.getMarkdown(), unsavedText?.getText()]
                .filter(Boolean)
                .join("\n\n")
            : hasUnsavedEdits
              ? controller?.getUnsavedEdits()
              : unsavedText?.getText();
          if (!text) return;
          try {
            const revision = copyRevisionRef.current;
            await writePlainTextToClipboard(text);
            if (revision === copyRevisionRef.current)
              setUnsavedTextCopied(true);
          } catch (error) {
            console.error("Failed to copy unsaved text:", error);
          }
        }}
      >
        {unsavedTextCopied ? (
          <Check className="size-3.5" />
        ) : (
          <Copy className="size-3.5" />
        )}
        {unsavedTextCopied
          ? "Copied"
          : copyDraft
            ? "Copy draft"
            : `Copy your ${unsavedLabel}`}
      </Button>
    ) : null;

  const saveStatus = (
    <DocumentSaveStatusIndicator
      saveState={saveState}
      diskChangeState={documentDiskChangeState}
    />
  );

  // Keep the notice outside the scroll area. Its actions can wrap to several
  // lines on phones and the view switch must stay reachable below them.
  const statusAndActions = (
    <>
      {documentPage && !savedFeedbackConflict ? (
        <div
          className={cn(
            "fixed top-3 left-3 z-[60]",
            conflictNotice && "max-[58rem]:top-auto max-[58rem]:bottom-3",
          )}
          data-testid="document-save-status-corner"
        >
          {saveStatus}
        </div>
      ) : null}
      {conflictNotice ? (
        <div
          data-testid="file-conflict-notice"
          role="status"
          aria-label="File conflict"
          className="z-50 mx-auto mt-3 flex max-h-[50dvh] w-[min(calc(100vw-1rem),54rem)] shrink-0 flex-col gap-2 overflow-y-auto overscroll-contain rounded-[8px] border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950 px-3 py-3 text-amber-950 dark:text-amber-100 shadow-[0_10px_30px_rgba(120,53,15,0.12)] dark:shadow-[0_14px_40px_rgba(0,0,0,0.4)] sm:px-4"
        >
          <div className="flex min-w-0 items-start gap-2.5">
            {savedFeedbackConflict ? (
              <span className="-m-1 flex">{saveStatus}</span>
            ) : (
              <AlertTriangle
                className="mt-0.5 size-4 shrink-0 text-amber-700 dark:text-amber-400"
                aria-hidden="true"
              />
            )}
            <div className="min-w-0 flex-1">
              <div className="text-sm font-semibold leading-5">
                {conflictPassage &&
                conflictNotice === conflictNoticeCopy.changed
                  ? "New version on disk"
                  : conflictNotice.title}
                {conflictPassage &&
                conflictNotice !== conflictNoticeCopy.changed ? (
                  <span className="ml-2 text-xs font-medium text-amber-800 dark:text-amber-300">
                    New version on disk
                  </span>
                ) : null}
              </div>
              {conflictPassage === null ? (
                <p className="mt-1 text-sm">
                  The text you were working on may have moved or been deleted.
                </p>
              ) : conflictPassage ? (
                <blockquote
                  data-testid="file-conflict-passage"
                  aria-label="New version on disk"
                  className="my-2 max-h-[min(8rem,16dvh)] overflow-y-auto overscroll-contain border-l-2 border-amber-400 pl-2.5 text-sm leading-5 whitespace-pre-wrap [overflow-wrap:anywhere] text-stone-900 dark:text-stone-50"
                >
                  {conflictPassage}
                </blockquote>
              ) : null}
              <div className="mt-0.5 text-xs leading-5 text-amber-900 dark:text-amber-200">
                {canReattach
                  ? keepState === "error"
                    ? "Couldn’t check the file. Your draft is still here. Try again or open the three-dot menu to copy your comment."
                    : keepState === "updated"
                      ? "The file changed again. Check the new text before moving your comment."
                      : "Move your comment to the whole paragraph above. Reloading discards your draft."
                  : unsavedText && !isFileGone && !savedFeedbackConflict
                    ? `Reloading uses the newer version and discards ${unsavedWork}, so copy ${unsavedPronoun} first.`
                    : conflictNotice.body}
                {preview ? (
                  <>
                    {" "}
                    {unsavedText ? (
                      <>
                        {feedbackMoved
                          ? "Reloading leaves it where the file has it, and discards any unsaved edits"
                          : "Reloading discards that feedback, any unsaved edits"}
                        {" and the "}
                        {unsavedText.kind} you’re writing. Copy them first.
                      </>
                    ) : feedbackMoved ? (
                      "“Use disk version” leaves it where the file has it and discards any unsaved edits."
                    ) : (
                      "“Use disk version” discards that feedback and any unsaved edits."
                    )}
                  </>
                ) : null}
                {copyDraft ? (
                  <>
                    {" "}
                    {unsavedText ? "Reloading" : "“Use disk version”"} keeps the
                    file’s changes but discards feedback and edits that are only
                    in your draft
                    {unsavedText
                      ? `, including the ${unsavedText.kind} you’re writing`
                      : null}
                    . Copy your draft first.
                  </>
                ) : null}
                {preview && saveState === "error"
                  ? " Your draft hasn’t been saved."
                  : null}
                {unsavedWork && isFileGone
                  ? ` Copy ${unsavedWork} so you don’t lose ${unsavedPronoun}.`
                  : null}
              </div>
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5 empty:hidden sm:justify-end">
            {canReattach ? (
              <Button
                type="button"
                data-testid="file-conflict-action-reattach"
                variant="ghost"
                size="sm"
                className={cn(
                  conflictLeadActionClass,
                  "max-sm:h-9 max-sm:basis-full",
                )}
                disabled={keepState === "checking"}
                onClick={async () => {
                  setKeepState("checking");
                  try {
                    if (await onReattachComment()) {
                      setKeepState("idle");
                      unsavedText.reveal();
                    } else {
                      setKeepState("updated");
                    }
                  } catch {
                    setKeepState("error");
                  }
                }}
              >
                {keepState === "checking" ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <MessageSquarePlus className="size-3.5" />
                )}
                Keep comment on new text
              </Button>
            ) : null}
            {unsavedText ? (
              <Button
                type="button"
                data-testid="file-conflict-action-back"
                variant="ghost"
                size="sm"
                className={cn(
                  conflictActionClass,
                  canReattach && "bg-transparent max-sm:h-9 max-sm:grow",
                )}
                onClick={unsavedText.reveal}
              >
                {!canReattach && <PencilLine className="size-3.5" />}
                Back to your {unsavedText.kind}
              </Button>
            ) : null}
            {preview && hasUnsavedEdits ? (
              <Button
                type="button"
                data-testid="file-conflict-action-restore"
                variant="ghost"
                size="sm"
                className={conflictLeadActionClass}
                disabled={restoring}
                onClick={() =>
                  void saveControllerRef.current?.flushSave("restore")
                }
              >
                <Check className="size-3.5" />
                {restoring ? "Saving…" : "Restore feedback"}
              </Button>
            ) : null}
            {!canReattach && copyAction}
            {isFileGone ? null : (
              <>
                <Button
                  type="button"
                  data-testid="file-conflict-action-reload"
                  variant="ghost"
                  size="sm"
                  className={cn(
                    conflictActionClass,
                    canReattach && "max-sm:h-9 max-sm:grow",
                  )}
                  disabled={restoring}
                  onClick={() => void onReloadDocumentFromDisk()}
                >
                  {!canReattach && <RefreshCcw className="size-3.5" />}
                  {savedFeedbackConflict && !unsavedText
                    ? "Use disk version"
                    : unsavedWork
                      ? "Discard and reload"
                      : "Reload from disk"}
                </Button>
                {documentDiskChangeState !== "paused" &&
                !unsavedText &&
                !savedFeedbackConflict ? (
                  <Button
                    type="button"
                    data-testid="file-conflict-action-keep-editing"
                    variant="ghost"
                    size="sm"
                    className={conflictActionClass}
                    onClick={onKeepEditingWithoutAutosave}
                  >
                    <PencilLine className="size-3.5" />
                    Keep editing with autosave paused
                  </Button>
                ) : null}
                {preview ? null : (
                  <FileConflictOptions
                    copyAction={canReattach ? copyAction : null}
                    filename={documentFilenameLabel}
                    unsavedKind={unsavedText?.kind}
                    onOverwrite={() => {
                      saveControllerRef.current?.getMarkdown();
                      void onOverwriteDocumentOnDisk();
                    }}
                  />
                )}
              </>
            )}
          </div>
        </div>
      ) : null}
      <div className="relative h-0">
        <div
          className={cn(
            "absolute right-3 z-[60] flex max-w-[min(16rem,calc(100vw-1rem))] flex-col items-end gap-1.5",
            conflictNotice ? "top-16 sm:top-3" : "top-3",
          )}
          data-testid="document-status-stack"
          data-document-status-stack="true"
        >
          <div className="flex max-w-full items-center justify-end gap-1.5">
            <ReviewHandoffControl
              documentPath={activeDocumentPath}
              backend={backend}
              resetKey={`${activeDocumentPath ?? ""}:${documentPage?.id ?? ""}`}
              saveState={saveState}
              documentDiskChangeState={documentDiskChangeState}
              documentChangedSinceOpen={documentChangedSinceOpen}
              onCompleteReview={handleCompleteReview}
            />
          </div>
        </div>
      </div>
    </>
  );

  const documentPane = (
    <div
      className={cn(
        "min-h-0 flex-1 overflow-y-auto px-8 pb-8 sm:px-12",
        conflictNotice ? "pt-4" : "pt-10",
      )}
    >
      <RemoteSessionBanner backend={backend} />
      <div className="mx-auto min-h-full max-w-[1080px]">
        {documentPage ? (
          <div
            ref={documentHeaderRef}
            data-testid="document-page-header"
            className={cn(
              "review-layout-grid document-page-shell mb-2 text-[0.62rem] font-medium tracking-[0.01em] text-stone-400",
              savedFeedbackConflict &&
                "sticky top-0 z-20 bg-[#FCFCFC] py-2 dark:bg-background",
              !documentHasComments &&
                "review-layout-grid--centered document-page-shell-no-comments",
            )}
          >
            <div className="review-layout-main document-page-main w-full max-w-[46.5rem] min-w-0">
              <div className="flex w-full flex-wrap items-center gap-1.5 px-1">
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        ref={viewToggleRef}
                        type="button"
                        data-testid="document-editor-view-toggle"
                        className="grid shrink-0 grid-cols-2 rounded-[999px] bg-[#E8E3DB] dark:bg-slate-800 px-[2px] pt-[3px] pb-[2px] shadow-[inset_0_1px_0_rgba(255,251,245,0.72)] dark:border-b dark:border-b-slate-800 dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]"
                      >
                        <span
                          className={`flex w-[1.375rem] items-center justify-center rounded-full py-[2px] transition ${
                            documentEditorViewMode === "rich-text"
                              ? "bg-[#FFFDFC] dark:bg-slate-600 text-stone-700 dark:text-white shadow-[0_1px_2px_rgba(41,37,36,0.12)]"
                              : "text-stone-500 dark:text-slate-400"
                          }`}
                        >
                          <Eye className="size-[0.75rem]" />
                        </span>
                        <span
                          className={`flex w-[1.375rem] items-center justify-center rounded-full py-[2px] transition ${
                            documentEditorViewMode === "code"
                              ? "bg-[#FFFDFC] dark:bg-slate-600 text-stone-700 dark:text-white shadow-[0_1px_2px_rgba(41,37,36,0.12)]"
                              : "text-stone-500 dark:text-slate-400"
                          }`}
                        >
                          <CodeXml className="size-[0.75rem]" />
                        </span>
                      </button>
                    }
                    aria-label={editorViewModeToggleLabel}
                    onClick={() => {
                      // The source has nowhere to show a half-written comment.
                      if (unsavedText) {
                        wentToTextRef.current = false;
                        setViewSwitchBlocked(true);
                        return;
                      }
                      saveControllerRef.current?.getMarkdown();
                      onDocumentEditorViewModeChange(
                        documentEditorViewMode === "rich-text"
                          ? "code"
                          : "rich-text",
                      );
                    }}
                  />
                  <TooltipContent>{editorViewModeToggleLabel}</TooltipContent>
                </Tooltip>
                <Popover
                  open={viewSwitchBlocked}
                  onOpenChange={setViewSwitchBlocked}
                >
                  <PopoverContent
                    anchor={viewToggleRef}
                    align="start"
                    aria-label="Unfinished text"
                    data-testid="view-switch-blocked"
                    finalFocus={() =>
                      wentToTextRef.current ? false : viewToggleRef.current
                    }
                  >
                    <div className="font-semibold text-stone-950 dark:text-slate-50">
                      Finish your {unsavedText?.kind} first
                    </div>
                    <p className="mt-1 leading-5 text-stone-600 dark:text-slate-300">
                      The Markdown source can’t show text you haven’t saved.
                      Save or discard it, then switch.
                    </p>
                    <Button
                      type="button"
                      data-testid="view-switch-blocked-back"
                      variant="outline"
                      className="mt-3"
                      onClick={() => {
                        wentToTextRef.current = true;
                        setViewSwitchBlocked(false);
                        unsavedText?.reveal();
                      }}
                    >
                      Back to your {unsavedText?.kind}
                    </Button>
                  </PopoverContent>
                </Popover>
                <Popover
                  open={fileCopyMarkdown !== null}
                  onOpenChange={(open) =>
                    setFileCopyMarkdown(
                      open
                        ? (saveControllerRef.current?.getMarkdown() ??
                            documentPage.content)
                        : null,
                    )
                  }
                >
                  <PopoverTrigger
                    render={
                      <button
                        type="button"
                        data-testid="document-file-menu-trigger"
                        className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-full px-1 py-0.5 text-[0.8rem] font-medium tracking-[0.01em] text-stone-400 outline-none transition hover:text-stone-500 focus-visible:ring-2 focus-visible:ring-stone-300/70 dark:text-slate-400 dark:hover:text-slate-300 dark:focus-visible:ring-slate-600/70"
                        title={documentFilenameLabel}
                        aria-label="Document file actions"
                      >
                        <span className="min-w-0 truncate">
                          {documentFilenameLabel}
                        </span>
                        <ChevronDown
                          className="size-[0.62rem] shrink-0"
                          aria-hidden="true"
                        />
                      </button>
                    }
                  />
                  <PopoverContent
                    aria-label="Document file actions"
                    data-testid="document-file-menu"
                    className="w-56 p-1"
                    align="start"
                    sideOffset={4}
                  >
                    <div className="flex flex-col">
                      {fileCopyMenuOptions.map(({ action, label }) => (
                        <button
                          key={action}
                          type="button"
                          data-testid={`document-file-menu-${action}`}
                          className="flex items-start gap-2 rounded-md px-2 py-1.5 text-left text-[0.72rem] leading-none text-stone-700 outline-none transition hover:bg-[#EEE9E1] focus-visible:bg-[#EEE9E1] dark:text-stone-300 dark:hover:bg-slate-700 dark:focus-visible:bg-slate-700"
                          onClick={() => void handleCopyFileMenuAction(action)}
                        >
                          <Copy
                            className="mt-[0.06rem] size-4 shrink-0 text-stone-500 dark:text-slate-400"
                            aria-hidden="true"
                          />
                          <span className="grid min-w-0 flex-1 gap-1">
                            <span className="truncate font-medium">
                              {copiedFileAction === action ? "Copied!" : label}
                            </span>
                            <span className="truncate text-[0.66rem] leading-none text-stone-400 dark:text-slate-500">
                              {fileCopyPreviewByAction[action]}
                            </span>
                          </span>
                          {copiedFileAction === action ? (
                            <Check className="mt-[0.06rem] ml-auto size-3 shrink-0 text-stone-500 dark:text-stone-400" />
                          ) : null}
                        </button>
                      ))}
                    </div>
                  </PopoverContent>
                </Popover>
                <div className="ml-auto inline-flex h-[1.25rem] shrink-0 items-center">
                  <Select<DocumentInteractionMode>
                    value={documentInteractionMode}
                    onValueChange={(value) => {
                      if (value) setDocumentInteractionMode(value);
                    }}
                  >
                    <SelectTrigger
                      data-testid="document-mode-trigger"
                      aria-label="Document mode"
                      className="h-[1.5rem] gap-1.5 px-1 text-[0.8rem] leading-[1.25rem] font-medium tracking-[0.01em] text-stone-400 dark:text-slate-400 hover:text-stone-500 dark:hover:text-slate-300"
                    >
                      <ActiveDocumentInteractionModeIcon className="size-[0.8rem]" />
                      <span className="truncate">
                        {activeDocumentInteractionMode?.label}
                      </span>
                    </SelectTrigger>
                    <SelectContent>
                      {documentInteractionModeOptions.map(
                        ({ value, label, Icon }) => (
                          <SelectItem
                            key={value}
                            value={value}
                            label={label}
                            data-testid={`document-mode-option-${value}`}
                            className="text-[0.8rem]"
                          >
                            <Icon className="size-3 text-stone-500 dark:text-slate-400" />
                            <SelectItemText className="font-medium">
                              {label}
                            </SelectItemText>
                          </SelectItem>
                        ),
                      )}
                    </SelectContent>
                  </Select>
                </div>
              </div>
            </div>
          </div>
        ) : null}
        {documentPage ? (
          backend ? (
            <PageCard
              key={`${documentPage.id}:${activeDocumentPath ?? ""}`}
              page={documentPage}
              activeDocumentPath={activeDocumentPath}
              selected
              onSave={onSaveDocument}
              onSaveStateChange={handleSaveStateChange}
              editorViewMode={documentEditorViewMode}
              interactionMode={documentInteractionMode}
              backend={backend}
              onCommentRailPresenceChange={setDocumentHasComments}
              onDirtyStateChange={handleDocumentDirtyStateChange}
              onUnsavedTextChange={handleUnsavedTextChange}
              onPendingEdit={invalidateCopy}
              onLocalContentChange={onDocumentLocalContentChange}
              onSaveControllerChange={handleSaveControllerChange}
              onPauseAutosave={onKeepEditingWithoutAutosave}
              saveBlocked={documentDiskChangeState !== "clean"}
              forceResetKey={documentForceResetKey}
            />
          ) : null
        ) : (
          <div className="flex min-h-[50vh] items-center justify-center text-sm text-slate-500 dark:text-slate-400">
            Open a markdown file to begin.
          </div>
        )}
      </div>
    </div>
  );

  return (
    <>
      {statusAndActions}
      {documentPane}
    </>
  );
}
