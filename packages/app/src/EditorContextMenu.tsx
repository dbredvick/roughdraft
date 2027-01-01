import { NodeSelection } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/react";
import { useEditorState } from "@tiptap/react";
import type { ReactNode } from "react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  Bold,
  Code2,
  Check,
  ExternalLink,
  Italic,
  Link2,
  List,
  ListOrdered,
  MessageSquarePlus,
  PencilLine,
  Quote,
  Trash2,
  X,
} from "lucide-react";
import {
  getAddCommentShortcutLabel,
  matchesAddCommentShortcut,
} from "./comment-shortcuts";
import { Button } from "./components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "./components/ui/tooltip";
import {
  type CriticChangeAttrs,
  selectsText,
  touchesCode,
} from "./editor-extensions";
import { rawInlineHtmlAttribute, toHtml } from "./markdown";
import type { DocumentInteractionMode } from "./PageCard";
import type { StorageBackend } from "./storage";
import { suggestLink } from "./suggest-link";
import { getSuggestionId } from "./suggestion-parts";

/** Room left between the menu and the edge of the window. */
const MENU_MARGIN = 8;

function getActiveSuggestionId(editor: Editor | null): string | null {
  const change = editor?.getAttributes("criticChange");
  return change?.changeId ? getSuggestionId(change as CriticChangeAttrs) : null;
}

interface EditorContextMenuProps {
  editor: Editor | null;
  interactionMode: DocumentInteractionMode;
  backend: StorageBackend;
  resolveLinkUrl?: (path: string) => string | null;
  onAddComment?: () => void;
  onSuggestDeletion?: () => void;
  onSuggestReplacement?: () => void;
  onSuggestInsertion?: () => void;
  children: ReactNode;
}

interface MenuPosition {
  clipboardBlocked?: boolean;
  x: number;
  y: number;
}

interface SelectionActionPosition {
  rect: DOMRect;
  touch: boolean;
  narrow: boolean;
}

function keepInside(start: number, size: number, available: number) {
  return Math.max(MENU_MARGIN, Math.min(start, available - size - MENU_MARGIN));
}

interface LinkPopoverState {
  href: string;
  rawHref: string;
  target: HTMLAnchorElement | Range;
  existingLink: boolean;
  focusInput: boolean;
}

function getNavigatorPlatform() {
  const navigatorWithUserAgentData = navigator as Navigator & {
    userAgentData?: {
      platform?: string;
    };
  };

  return (
    navigatorWithUserAgentData.userAgentData?.platform ?? navigator.platform
  );
}

function isResolvedLinkTarget(value: string) {
  return /^(?:(?:[a-z]+:)?\/\/|data:|mailto:|tel:)/i.test(value);
}

function isLinkTarget(value: string) {
  return isResolvedLinkTarget(value) || value.startsWith("#");
}

function resolveEditableLinkTarget(
  value: string,
  backend: StorageBackend,
  resolveLinkUrl?: (path: string) => string | null,
  fallback = value,
) {
  if (!value) return fallback;
  if (isLinkTarget(value)) return value;
  const linkUrl = resolveLinkUrl?.(value);
  if (linkUrl) return linkUrl;
  return backend.resolveFileUrl(value) ?? fallback;
}

function toTestIdSegment(value: string) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function getElementFromDomNode(node: Node | null) {
  if (!node) return null;
  return node instanceof Element ? node : node.parentElement;
}

function getContainedSelectionRange(container: HTMLElement) {
  const selection = window.getSelection();

  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
    return null;
  }

  const range = selection.getRangeAt(0);
  const ancestor =
    range.commonAncestorContainer instanceof Element
      ? range.commonAncestorContainer
      : range.commonAncestorContainer.parentElement;

  if (!ancestor || !container.contains(ancestor)) {
    return null;
  }

  return range;
}

function findActiveLinkAnchor(
  editor: Editor,
  container: HTMLElement,
): HTMLAnchorElement | null {
  const candidates: Array<Element | null> = [];
  const selection = window.getSelection();

  if (selection && selection.rangeCount > 0) {
    const range = selection.getRangeAt(0);
    candidates.push(
      getElementFromDomNode(range.startContainer),
      getElementFromDomNode(range.endContainer),
      getElementFromDomNode(range.commonAncestorContainer),
    );
  }

  const { from, to } = editor.state.selection;
  if (editor.state.selection instanceof NodeSelection) {
    candidates.push(getElementFromDomNode(editor.view.nodeDOM(from)));
  }
  const startDom = editor.view.domAtPos(from);
  const endDom = editor.view.domAtPos(to);
  candidates.push(
    getElementFromDomNode(startDom.node),
    getElementFromDomNode(endDom.node),
  );

  for (const candidate of candidates) {
    const anchor = candidate?.closest("a[href]");

    if (anchor instanceof HTMLAnchorElement && container.contains(anchor)) {
      return anchor;
    }
  }

  return null;
}

function SelectionMenuButton({
  label,
  icon,
  active = false,
  disabled = false,
  onClick,
}: {
  label: string;
  icon: ReactNode;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  const button = (
    <button
      type="button"
      data-testid={`selection-menu-action-${toTestIdSegment(label)}`}
      className={`inline-flex size-9 items-center justify-center rounded-xl border text-slate-600 dark:text-slate-400 transition focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-300 dark:focus-visible:ring-slate-600 ${
        active
          ? "border-transparent bg-[#E8E3DB] text-black dark:bg-slate-700 dark:text-slate-100"
          : "border-transparent hover:bg-slate-100 dark:hover:bg-slate-700 hover:text-slate-900 dark:hover:text-slate-100"
      } disabled:cursor-not-allowed disabled:opacity-40`}
      onMouseDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      aria-pressed={active}
    >
      {icon}
    </button>
  );

  return (
    <Tooltip>
      <TooltipTrigger render={button} />
      <TooltipContent data-testid="selection-menu-action-tooltip">
        {label}
      </TooltipContent>
    </Tooltip>
  );
}

export function EditorContextMenu({
  editor,
  interactionMode,
  backend,
  resolveLinkUrl,
  onAddComment,
  onSuggestDeletion,
  onSuggestReplacement,
  onSuggestInsertion,
  children,
}: EditorContextMenuProps) {
  const [position, setPosition] = useState<MenuPosition | null>(null);
  const [selectionActionPosition, setSelectionActionPosition] =
    useState<SelectionActionPosition | null>(null);
  const [linkPopoverState, setLinkPopoverState] =
    useState<LinkPopoverState | null>(null);
  const [linkDraft, setLinkDraft] = useState("");
  // Keep the selection menu mounted through its exit animation. `renderedSelectionMenu`
  // retains the last position while closing so the popover can animate out.
  const selectionMenuVisible = Boolean(
    selectionActionPosition && !linkPopoverState,
  );
  const [renderedSelectionMenu, setRenderedSelectionMenu] =
    useState<SelectionActionPosition | null>(null);
  useEffect(() => {
    if (selectionMenuVisible && selectionActionPosition) {
      setRenderedSelectionMenu(selectionActionPosition);
      return;
    }
    if (!selectionMenuVisible && renderedSelectionMenu) {
      const timeout = setTimeout(() => setRenderedSelectionMenu(null), 150);
      return () => clearTimeout(timeout);
    }
  }, [selectionMenuVisible, selectionActionPosition, renderedSelectionMenu]);
  const menuRef = useRef<HTMLDivElement>(null);
  const selectionMenuRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const linkPopoverRef = useRef<HTMLDivElement>(null);
  const linkInputRef = useRef<HTMLInputElement>(null);
  const suggestedLinkRef = useRef<LinkPopoverState | null>(null);
  const shortcutLabel = getAddCommentShortcutLabel(getNavigatorPlatform());
  const selectionMenuState = useEditorState({
    editor,
    selector: ({ editor: currentEditor }) => ({
      isBoldActive: currentEditor?.isActive("bold") ?? false,
      isItalicActive: currentEditor?.isActive("italic") ?? false,
      isCodeActive: currentEditor?.isActive("code") ?? false,
      isBulletListActive: currentEditor?.isActive("bulletList") ?? false,
      isOrderedListActive: currentEditor?.isActive("orderedList") ?? false,
      isBlockquoteActive: currentEditor?.isActive("blockquote") ?? false,
      isLinkActive: currentEditor?.isActive("link") ?? false,
      isInCode: currentEditor
        ? touchesCode(currentEditor.state.doc, currentEditor.state.selection)
        : false,
      activeCriticChangeId: getActiveSuggestionId(currentEditor),
      canToggleBold:
        currentEditor?.can().chain().focus().toggleBold().run() ?? false,
      canToggleItalic:
        currentEditor?.can().chain().focus().toggleItalic().run() ?? false,
      canToggleCode:
        currentEditor?.can().chain().focus().toggleCode().run() ?? false,
      canToggleBulletList:
        currentEditor?.can().chain().focus().toggleBulletList().run() ?? false,
      canToggleOrderedList:
        currentEditor?.can().chain().focus().toggleOrderedList().run() ?? false,
      canToggleBlockquote:
        currentEditor?.can().chain().focus().toggleBlockquote().run() ?? false,
    }),
  }) ?? {
    isBoldActive: false,
    isItalicActive: false,
    isCodeActive: false,
    isBulletListActive: false,
    isOrderedListActive: false,
    isBlockquoteActive: false,
    isLinkActive: false,
    isInCode: false,
    activeCriticChangeId: null,
    canToggleBold: false,
    canToggleItalic: false,
    canToggleCode: false,
    canToggleBulletList: false,
    canToggleOrderedList: false,
    canToggleBlockquote: false,
  };

  const close = useCallback(() => {
    setPosition(null);
  }, []);

  // Near the edge of the window, move over so every item can be reached.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!position || !menu) return;
    menu.style.left = `${keepInside(position.x, menu.offsetWidth, window.innerWidth)}px`;
    menu.style.top = `${keepInside(position.y, menu.offsetHeight, window.innerHeight)}px`;
  }, [position]);

  const closeLinkPopover = useCallback(() => {
    setLinkPopoverState(null);
  }, []);

  const updateSelectionActionPosition = useCallback(() => {
    if (
      !editor?.isFocused ||
      (!selectsText(editor.state.selection) &&
        !(editor.state.selection.empty && onSuggestInsertion))
    ) {
      setSelectionActionPosition(null);
      return;
    }

    const container = containerRef.current;
    if (!container) {
      setSelectionActionPosition(null);
      return;
    }

    const range = getContainedSelectionRange(container);

    if (!range) {
      setSelectionActionPosition(null);
      return;
    }

    const boundingRect = range.getBoundingClientRect();
    if (boundingRect.width === 0 && boundingRect.height === 0) {
      setSelectionActionPosition(null);
      return;
    }

    const viewport = window.visualViewport;
    const top = viewport?.offsetTop ?? 0;
    if (
      boundingRect.bottom < top ||
      boundingRect.top > top + (viewport?.height ?? window.innerHeight)
    ) {
      setSelectionActionPosition(null);
      return;
    }

    setSelectionActionPosition({
      rect: boundingRect,
      touch: navigator.maxTouchPoints > 0,
      narrow: window.innerWidth < 1100,
    });
  }, [editor, onSuggestInsertion]);

  useLayoutEffect(() => {
    const menu = selectionMenuRef.current;
    const container = containerRef.current;
    if (!menu || !container || !renderedSelectionMenu) return;

    const { rect, touch } = renderedSelectionMenu;
    const viewport = window.visualViewport;
    const width = viewport?.width ?? window.innerWidth;
    const height = viewport?.height ?? window.innerHeight;
    const left = viewport?.offsetLeft ?? 0;
    const top = viewport?.offsetTop ?? 0;
    const containerRect = container.getBoundingClientRect();

    // Measure the full menu, independent of its zoom-in animation. Leave room
    // for the native cut/copy menu and selection handles on touch screens.
    menu.style.maxWidth = `${width - 2 * MENU_MARGIN}px`;
    menu.style.maxHeight = `${height - 2 * MENU_MARGIN}px`;
    const gap = touch ? 64 : 14;
    const above = rect.top - top;
    const below = top + height - rect.bottom;
    const placeAbove =
      above >= menu.offsetHeight + gap + MENU_MARGIN || above >= below;
    const x = rect.left - left + (rect.width - menu.offsetWidth) / 2;
    const y = placeAbove
      ? above - gap - menu.offsetHeight
      : rect.bottom - top + gap;
    menu.style.left = `${left + keepInside(x, menu.offsetWidth, width) - containerRect.left}px`;
    menu.style.top = `${top + keepInside(y, menu.offsetHeight, height) - containerRect.top}px`;
    menu.style.transformOrigin = placeAbove ? "bottom" : "top";
  }, [renderedSelectionMenu]);

  // Follow the link without resetting the URL draft when the page moves.
  const linkTarget = linkPopoverState?.target;
  const positionLinkPopover = useCallback(() => {
    const popover = linkPopoverRef.current;
    if (!popover || !linkTarget) return;

    const rect = linkTarget.getBoundingClientRect();
    const viewport = window.visualViewport;
    const width = viewport?.width ?? window.innerWidth;
    const height = viewport?.height ?? window.innerHeight;
    const left = viewport?.offsetLeft ?? 0;
    const top = viewport?.offsetTop ?? 0;

    popover.style.maxWidth = `${width - 2 * MENU_MARGIN}px`;
    const x = rect.left - left + (rect.width - popover.offsetWidth) / 2;
    const above = rect.top - top - 12 - popover.offsetHeight;
    const y = above >= MENU_MARGIN ? above : rect.bottom - top + 12;
    popover.style.left = `${left + keepInside(x, popover.offsetWidth, width)}px`;
    popover.style.top = `${top + keepInside(y, popover.offsetHeight, height)}px`;
  }, [linkTarget]);

  useLayoutEffect(positionLinkPopover, [positionLinkPopover]);

  const updateLinkPopover = useCallback(() => {
    setLinkPopoverState((current) => {
      if (!current?.existingLink) return current;
      if (!editor || !containerRef.current || !editor.isActive("link")) {
        return null;
      }

      const anchor = findActiveLinkAnchor(editor, containerRef.current);

      if (!anchor) {
        return null;
      }

      const rect = anchor.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        return null;
      }

      const rawHref =
        (editor.getAttributes("link").dataMarkdownSrc as string | null) ||
        anchor.getAttribute("data-markdown-src") ||
        anchor.getAttribute("href") ||
        "";
      const href = resolveEditableLinkTarget(
        rawHref,
        backend,
        resolveLinkUrl,
        (editor.getAttributes("link").href as string | null) || anchor.href,
      );
      return href === current.href &&
        rawHref === current.rawHref &&
        anchor === current.target
        ? current
        : { ...current, href, rawHref, target: anchor };
    });
  }, [backend, editor, resolveLinkUrl]);

  const openExistingLinkPopover = useCallback(
    (anchor: HTMLAnchorElement) => {
      if (!editor) return;

      const firstChild = anchor.firstChild;
      if (firstChild) {
        try {
          const position = editor.view.posAtDOM(firstChild, 0);
          if (editor.state.doc.nodeAt(position)?.isText) {
            editor.commands.setTextSelection(position + 1);
          } else {
            // A linked image has no text to put the cursor in.
            editor.commands.setNodeSelection(position);
          }
          // The click was intercepted, so keys would otherwise go nowhere.
          editor.view.focus();
        } catch {
          // Fall back to the current editor selection if the DOM mapping changed.
        }
      }

      const rect = anchor.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return;

      const linkAttrs = editor.isActive("link")
        ? editor.getAttributes("link")
        : {};
      const rawHref =
        (linkAttrs.dataMarkdownSrc as string | null) ||
        anchor.getAttribute("data-markdown-src") ||
        anchor.getAttribute("href") ||
        "";
      const href = resolveEditableLinkTarget(
        rawHref,
        backend,
        resolveLinkUrl,
        (linkAttrs.href as string | null) || anchor.href,
      );

      setLinkPopoverState({
        href,
        rawHref,
        target: anchor,
        existingLink: true,
        focusInput: false,
      });
    },
    [backend, editor, resolveLinkUrl],
  );

  const openLinkPopover = useCallback(() => {
    if (!editor || !containerRef.current) return;

    const anchor = findActiveLinkAnchor(editor, containerRef.current);

    if (anchor) {
      openExistingLinkPopover(anchor);
      return;
    }

    const range = getContainedSelectionRange(containerRef.current);
    if (!range) return;

    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return;

    const rawHref =
      (editor.getAttributes("link").dataMarkdownSrc as string | null) || "";

    setLinkPopoverState({
      href: resolveEditableLinkTarget(
        rawHref,
        backend,
        resolveLinkUrl,
        rawHref || "https://",
      ),
      rawHref,
      target: range.cloneRange(),
      existingLink: false,
      focusInput: true,
    });
  }, [backend, editor, openExistingLinkPopover, resolveLinkUrl]);

  const applyLink = useCallback(
    (nextValue: string) => {
      if (!editor || interactionMode === "viewing") return;

      const nextHref = nextValue.trim();

      if (interactionMode === "suggesting") {
        // Leaving the field applies it again after Enter or a click has.
        if (!linkPopoverState || suggestedLinkRef.current === linkPopoverState)
          return;
        if (nextHref === linkPopoverState.rawHref) {
          if (!nextHref) setLinkPopoverState(null);
          return;
        }
        suggestedLinkRef.current = linkPopoverState;
        setLinkPopoverState(null);
        const { tr } = editor.state;
        suggestLink(
          tr,
          nextHref
            ? {
                href: resolveEditableLinkTarget(
                  nextHref,
                  backend,
                  resolveLinkUrl,
                  nextHref,
                ),
                dataMarkdownSrc: nextHref,
              }
            : null,
        );
        editor.view.dispatch(tr);
        return;
      }

      if (!nextHref) {
        editor.commands.unsetLink();
        setLinkPopoverState(null);
        return;
      }
      // Opening a link must not rewrite the author's `<a>` tag as Markdown.
      if (
        linkPopoverState?.existingLink &&
        nextHref === linkPopoverState.rawHref
      ) {
        return;
      }

      // Focusing inside this transaction fires input blur synchronously on
      // mobile, which would apply the same URL again before dispatch.
      editor
        .chain()
        .extendMarkRange("link")
        .setMark("link", {
          href: resolveEditableLinkTarget(
            nextHref,
            backend,
            resolveLinkUrl,
            nextHref,
          ),
          dataMarkdownSrc: nextHref,
          sourceTag: null,
        })
        .run();
    },
    [backend, editor, interactionMode, linkPopoverState, resolveLinkUrl],
  );

  useEffect(() => {
    if (!position && !linkPopoverState) return;

    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target as Node;

      if (menuRef.current && !menuRef.current.contains(target)) {
        close();
      }

      if (
        linkPopoverRef.current &&
        !linkPopoverRef.current.contains(target) &&
        containerRef.current &&
        !containerRef.current.contains(target)
      ) {
        applyLink(linkDraft);
        closeLinkPopover();
      }
    };

    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
      if (event.key === "Escape") closeLinkPopover();
    };

    document.addEventListener("mousedown", handleMouseDown, true);
    document.addEventListener("keydown", handleEscape);

    return () => {
      document.removeEventListener("mousedown", handleMouseDown, true);
      document.removeEventListener("keydown", handleEscape);
    };
  }, [
    applyLink,
    close,
    closeLinkPopover,
    linkDraft,
    linkPopoverState,
    position,
  ]);

  useEffect(() => {
    if (!editor) return;

    const schedulePositionUpdate = () => {
      requestAnimationFrame(() => {
        updateSelectionActionPosition();
        updateLinkPopover();
        positionLinkPopover();
      });
    };

    const clearSelectionAction = () => {
      setSelectionActionPosition(null);
    };

    const handleSelectionChange = () => {
      schedulePositionUpdate();
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        !onAddComment ||
        !editor.isFocused ||
        !selectsText(editor.state.selection) ||
        !matchesAddCommentShortcut(event, getNavigatorPlatform())
      ) {
        return;
      }

      event.preventDefault();
      event.stopImmediatePropagation();
      onAddComment();
      clearSelectionAction();
    };

    editor.on("selectionUpdate", schedulePositionUpdate);
    editor.on("update", schedulePositionUpdate);
    editor.on("focus", schedulePositionUpdate);
    editor.on("blur", clearSelectionAction);
    document.addEventListener("selectionchange", handleSelectionChange);
    document.addEventListener("keydown", handleKeyDown, true);
    window.visualViewport?.addEventListener("resize", schedulePositionUpdate);
    window.visualViewport?.addEventListener("scroll", schedulePositionUpdate);
    window.addEventListener("resize", schedulePositionUpdate);
    window.addEventListener("scroll", schedulePositionUpdate, true);

    schedulePositionUpdate();

    return () => {
      editor.off("selectionUpdate", schedulePositionUpdate);
      editor.off("update", schedulePositionUpdate);
      editor.off("focus", schedulePositionUpdate);
      editor.off("blur", clearSelectionAction);
      document.removeEventListener("selectionchange", handleSelectionChange);
      document.removeEventListener("keydown", handleKeyDown, true);
      window.visualViewport?.removeEventListener(
        "resize",
        schedulePositionUpdate,
      );
      window.visualViewport?.removeEventListener(
        "scroll",
        schedulePositionUpdate,
      );
      window.removeEventListener("resize", schedulePositionUpdate);
      window.removeEventListener("scroll", schedulePositionUpdate, true);
    };
  }, [
    editor,
    onAddComment,
    positionLinkPopover,
    updateLinkPopover,
    updateSelectionActionPosition,
  ]);

  useEffect(() => {
    if (!linkPopoverState) return;
    setLinkDraft(linkPopoverState.rawHref);
  }, [linkPopoverState]);

  useEffect(() => {
    if (!linkPopoverState?.focusInput || !linkInputRef.current) {
      return;
    }

    requestAnimationFrame(() => {
      linkInputRef.current?.focus();
      linkInputRef.current?.select();
    });
  }, [linkPopoverState]);

  async function handlePaste(format: "text" | "markdown") {
    if (!editor?.isEditable) return;
    if (format === "markdown" && interactionMode !== "editing") return;

    const menu = menuRef.current;
    const { doc, selection } = editor.state;
    let text: string;
    try {
      text = await navigator.clipboard.readText();
    } catch {
      if (menuRef.current === menu && !editor.isDestroyed) {
        editor.view.focus();
        setPosition(
          (current) => current && { ...current, clipboardBlocked: true },
        );
      }
      return;
    }
    if (menuRef.current !== menu) return;
    close();
    // A permission prompt can outlive the menu or the selection.
    if (
      !text ||
      editor.isDestroyed ||
      !editor.isEditable ||
      editor.state.doc !== doc ||
      !editor.state.selection.eq(selection)
    )
      return;

    editor.view.focus();
    if (format === "text" || editor.isActive("codeBlock")) {
      // pasteText runs the same handlePaste hooks as the keyboard. Supply
      // the raw text too, since ProseMirror's default event has no data.
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", text);
      editor.view.pasteText(
        text,
        new ClipboardEvent("paste", { clipboardData }),
      );
    } else {
      editor.view.pasteHTML(
        toHtml(text, {
          resolveFileUrl: (path) => backend.resolveFileUrl(path),
          resolveLinkUrl,
        }),
      );
    }
  }

  return (
    <div
      ref={containerRef}
      onPasteCapture={close}
      className="relative"
      onMouseDownCapture={(event) => {
        if (!editor || !containerRef.current) return;

        const target = event.target as Node;
        const candidate = getElementFromDomNode(target);
        const anchor = candidate?.closest("a[href]");

        if (
          !(anchor instanceof HTMLAnchorElement) ||
          !containerRef.current.contains(anchor)
        ) {
          return;
        }

        // Opening the link moves the cursor. Keep the selection for context
        // menu actions and let clicks on literal HTML select it for review.
        if (
          event.button === 2 ||
          candidate?.closest(`[${rawInlineHtmlAttribute}]`)
        ) {
          closeLinkPopover();
          return;
        }

        event.preventDefault();
        openExistingLinkPopover(anchor);
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        setPosition({ x: event.clientX, y: event.clientY });
      }}
    >
      {children}
      {renderedSelectionMenu ? (
        <div
          ref={selectionMenuRef}
          className="absolute top-0 left-0 z-30 w-max"
        >
          <div
            data-testid="selection-menu"
            data-state={selectionMenuVisible ? "open" : "closed"}
            className="max-h-[inherit] overflow-y-auto [transform-origin:inherit] rounded-2xl border border-slate-200/90 dark:border-slate-700/90 bg-white/95 dark:bg-slate-800/95 p-2 shadow-[0_18px_48px_rgba(15,23,42,0.16)] dark:shadow-[0_18px_48px_rgba(0,0,0,0.4)] backdrop-blur-xl duration-150 ease-out data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-85 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-85"
            onMouseDown={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
          >
            <div className="flex flex-wrap items-center gap-1">
              <SelectionMenuButton
                label="Bold"
                icon={<Bold className="size-4" />}
                active={selectionMenuState.isBoldActive}
                disabled={!selectionMenuState.canToggleBold}
                onClick={() => editor?.chain().focus().toggleBold().run()}
              />
              <SelectionMenuButton
                label="Italic"
                icon={<Italic className="size-4" />}
                active={selectionMenuState.isItalicActive}
                disabled={!selectionMenuState.canToggleItalic}
                onClick={() => editor?.chain().focus().toggleItalic().run()}
              />
              <SelectionMenuButton
                label="Inline code"
                icon={<Code2 className="size-4" />}
                active={selectionMenuState.isCodeActive}
                disabled={!selectionMenuState.canToggleCode}
                onClick={() => editor?.chain().focus().toggleCode().run()}
              />
              <SelectionMenuButton
                label="Blockquote"
                icon={<Quote className="size-4" />}
                active={selectionMenuState.isBlockquoteActive}
                disabled={!selectionMenuState.canToggleBlockquote}
                onClick={() => editor?.chain().focus().toggleBlockquote().run()}
              />
              <SelectionMenuButton
                label="Bulleted list"
                icon={<List className="size-4" />}
                active={selectionMenuState.isBulletListActive}
                disabled={!selectionMenuState.canToggleBulletList}
                onClick={() => editor?.chain().focus().toggleBulletList().run()}
              />
              <SelectionMenuButton
                label="Numbered list"
                icon={<ListOrdered className="size-4" />}
                active={selectionMenuState.isOrderedListActive}
                disabled={!selectionMenuState.canToggleOrderedList}
                onClick={() =>
                  editor?.chain().focus().toggleOrderedList().run()
                }
              />
              <SelectionMenuButton
                label="Link"
                icon={<Link2 className="size-4" />}
                active={selectionMenuState.isLinkActive}
                onClick={openLinkPopover}
              />
            </div>
            {selectionMenuState.activeCriticChangeId ? (
              <div className="grid grid-cols-2 gap-1">
                <button
                  type="button"
                  data-testid="selection-menu-action-accept-suggestion"
                  className="inline-flex items-center justify-center gap-2 rounded-xl px-3 py-2 text-sm font-medium text-emerald-700 transition hover:bg-emerald-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300"
                  onMouseDown={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                  }}
                  onClick={() => {
                    if (selectionMenuState.activeCriticChangeId) {
                      editor
                        ?.chain()
                        .focus()
                        .acceptCriticChange(
                          selectionMenuState.activeCriticChangeId,
                        )
                        .run();
                    }
                    setSelectionActionPosition(null);
                  }}
                >
                  <Check className="size-4" />
                  <span>Accept</span>
                </button>
                <button
                  type="button"
                  data-testid="selection-menu-action-reject-suggestion"
                  className="inline-flex items-center justify-center gap-2 rounded-xl px-3 py-2 text-sm font-medium text-rose-700 transition hover:bg-rose-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-300"
                  onMouseDown={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                  }}
                  onClick={() => {
                    if (selectionMenuState.activeCriticChangeId) {
                      editor
                        ?.chain()
                        .focus()
                        .rejectCriticChange(
                          selectionMenuState.activeCriticChangeId,
                        )
                        .run();
                    }
                    setSelectionActionPosition(null);
                  }}
                >
                  <X className="size-4" />
                  <span>Reject</span>
                </button>
              </div>
            ) : null}
            <div className="mt-2 flex gap-1.5">
              <Button
                type="button"
                data-testid="selection-menu-action-comment"
                className="h-auto flex-1 gap-2 rounded-xl bg-[#E8E3DB] px-3 py-2 text-sm font-bold text-black shadow-[inset_0_1px_0_rgba(255,251,245,0.72)] hover:bg-[#ded8ce] dark:bg-slate-700 dark:text-slate-100 dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.08)] dark:hover:bg-slate-600"
                disabled={
                  !onAddComment ||
                  !editor ||
                  !selectsText(editor.state.selection)
                }
                onClick={() => {
                  onAddComment?.();
                  setSelectionActionPosition(null);
                }}
              >
                <MessageSquarePlus className="size-4.5" />
                Comment
              </Button>
              {(renderedSelectionMenu.narrow || renderedSelectionMenu.touch) &&
              onSuggestReplacement &&
              !selectionMenuState.activeCriticChangeId ? (
                <Button
                  type="button"
                  data-testid="selection-menu-action-suggest-replacement"
                  aria-label="Suggest replacement"
                  className="h-auto flex-1 gap-2 rounded-xl bg-emerald-600 px-3 py-2 text-sm font-bold text-white hover:bg-emerald-700 dark:bg-emerald-700 dark:hover:bg-emerald-800"
                  disabled={!editor || !selectsText(editor.state.selection)}
                  onClick={() => {
                    onSuggestReplacement();
                    setSelectionActionPosition(null);
                  }}
                >
                  <PencilLine className="size-4.5" />
                  Suggest
                </Button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
      {linkPopoverState ? (
        <div
          ref={linkPopoverRef}
          data-testid="link-popover"
          className="fixed z-[220] flex w-max items-center rounded-[18px] border border-slate-200/90 dark:border-slate-700/90 bg-white/95 dark:bg-slate-800/95 px-3 py-2 shadow-[0_18px_48px_rgba(15,23,42,0.16)] dark:shadow-[0_18px_48px_rgba(0,0,0,0.4)] backdrop-blur-xl"
          onMouseDown={(event) => {
            event.stopPropagation();
          }}
        >
          <input
            ref={linkInputRef}
            value={linkDraft}
            readOnly={interactionMode === "viewing"}
            onChange={(event) => setLinkDraft(event.target.value)}
            onBlur={(event) => {
              const nextFocused = event.relatedTarget as Node | null;

              if (
                nextFocused &&
                linkPopoverRef.current?.contains(nextFocused)
              ) {
                return;
              }

              applyLink(linkDraft);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                applyLink(linkDraft);
                editor?.commands.focus();
              }

              if (event.key === "Escape") {
                event.preventDefault();
                closeLinkPopover();
                editor?.commands.focus();
              }
            }}
            className="h-10 min-w-0 w-[22rem] border-0 bg-transparent px-2 text-[17px] text-slate-900 dark:text-slate-100 outline-none placeholder:text-slate-400 dark:placeholder:text-slate-500"
            placeholder="https://example.com"
            aria-label="Link URL"
            data-testid="link-url-input"
          />
          <div
            className="mx-2 h-8 w-px shrink-0 bg-slate-200 dark:bg-slate-700"
            aria-hidden="true"
          />
          <button
            type="button"
            className="inline-flex size-9 shrink-0 items-center justify-center rounded-lg text-slate-500 dark:text-slate-400 transition hover:bg-slate-100 dark:hover:bg-slate-700 hover:text-slate-900 dark:hover:text-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-300 dark:focus-visible:ring-slate-600"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              applyLink(linkDraft);
              const target =
                resolveEditableLinkTarget(
                  linkDraft.trim(),
                  backend,
                  resolveLinkUrl,
                ) || linkPopoverState.href;

              if (target) {
                window.open(target, "_blank", "noopener,noreferrer");
              }
            }}
            aria-label="Open link in new tab"
            data-testid="link-action-open"
            title="Open link in new tab"
          >
            <ExternalLink className="size-5" />
          </button>
          {interactionMode === "viewing" ? null : (
            <button
              type="button"
              className="inline-flex size-9 shrink-0 items-center justify-center rounded-lg text-slate-500 dark:text-slate-400 transition hover:bg-rose-50 dark:hover:bg-rose-900/40 hover:text-rose-600 dark:hover:text-rose-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-300 dark:focus-visible:ring-rose-800"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                if (interactionMode === "suggesting") applyLink("");
                else editor?.commands.unsetLink();
                closeLinkPopover();
              }}
              aria-label="Delete link"
              data-testid="link-action-delete"
              title="Delete link"
            >
              <Trash2 className="size-5" />
            </button>
          )}
        </div>
      ) : null}
      {position ? (
        <div
          ref={menuRef}
          data-testid="editor-context-menu"
          className="fixed z-[200] min-w-44 rounded-2xl border border-slate-200/90 dark:border-slate-700/90 bg-white/95 dark:bg-slate-800/95 p-1.5 shadow-[0_18px_48px_rgba(15,23,42,0.16)] dark:shadow-[0_18px_48px_rgba(0,0,0,0.4)] backdrop-blur-xl"
          style={{ left: position.x, top: position.y }}
        >
          <button
            type="button"
            data-testid="editor-context-menu-action-add-comment"
            className="flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left text-sm text-slate-700 dark:text-slate-300 transition hover:bg-slate-50 dark:hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
            disabled={!editor || !selectsText(editor.state.selection)}
            onClick={() => {
              onAddComment?.();
              close();
            }}
          >
            <span>Add comment</span>
            <span className="text-[11px] font-medium text-slate-400 dark:text-slate-500">
              {shortcutLabel}
            </span>
          </button>
          <button
            type="button"
            data-testid="editor-context-menu-action-suggest-insertion"
            className="block w-full rounded-xl px-3 py-2 text-left text-sm text-slate-700 dark:text-slate-300 transition hover:bg-slate-50 dark:hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
            disabled={
              !editor || !onSuggestInsertion || selectionMenuState.isInCode
            }
            onClick={() => {
              onSuggestInsertion?.();
              close();
            }}
          >
            Suggest insertion
          </button>
          <button
            type="button"
            data-testid="editor-context-menu-action-suggest-deletion"
            className="block w-full rounded-xl px-3 py-2 text-left text-sm text-slate-700 dark:text-slate-300 transition hover:bg-slate-50 dark:hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
            disabled={
              !editor ||
              !selectsText(editor.state.selection) ||
              selectionMenuState.isInCode
            }
            onClick={() => {
              onSuggestDeletion?.();
              close();
            }}
          >
            Suggest deletion
          </button>
          <button
            type="button"
            data-testid="editor-context-menu-action-suggest-replacement"
            className="block w-full rounded-xl px-3 py-2 text-left text-sm text-slate-700 dark:text-slate-300 transition hover:bg-slate-50 dark:hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
            disabled={
              !editor ||
              !selectsText(editor.state.selection) ||
              selectionMenuState.isInCode
            }
            onClick={() => {
              onSuggestReplacement?.();
              close();
            }}
          >
            Suggest replacement
          </button>
          {selectionMenuState.activeCriticChangeId ? (
            <>
              <div
                className="my-1 h-px bg-slate-100 dark:bg-slate-700"
                aria-hidden="true"
              />
              <button
                type="button"
                data-testid="editor-context-menu-action-accept-suggestion"
                className="block w-full rounded-xl px-3 py-2 text-left text-sm text-emerald-700 transition hover:bg-emerald-50"
                onClick={() => {
                  if (selectionMenuState.activeCriticChangeId) {
                    editor
                      ?.chain()
                      .focus()
                      .acceptCriticChange(
                        selectionMenuState.activeCriticChangeId,
                      )
                      .run();
                  }
                  close();
                }}
              >
                Accept suggestion
              </button>
              <button
                type="button"
                data-testid="editor-context-menu-action-reject-suggestion"
                className="block w-full rounded-xl px-3 py-2 text-left text-sm text-rose-700 transition hover:bg-rose-50"
                onClick={() => {
                  if (selectionMenuState.activeCriticChangeId) {
                    editor
                      ?.chain()
                      .focus()
                      .rejectCriticChange(
                        selectionMenuState.activeCriticChangeId,
                      )
                      .run();
                  }
                  close();
                }}
              >
                Reject suggestion
              </button>
            </>
          ) : null}
          <button
            type="button"
            data-testid="editor-context-menu-action-paste"
            className="block w-full rounded-xl px-3 py-2 text-left text-sm text-slate-700 dark:text-slate-300 transition hover:bg-slate-50 dark:hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
            disabled={!editor || interactionMode === "viewing"}
            onClick={() => void handlePaste("text")}
          >
            Paste
          </button>
          <button
            type="button"
            data-testid="editor-context-menu-action-paste-markdown"
            className="block w-full rounded-xl px-3 py-2 text-left text-sm text-slate-700 dark:text-slate-300 transition hover:bg-slate-50 dark:hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
            disabled={!editor || interactionMode !== "editing"}
            onClick={() => void handlePaste("markdown")}
          >
            Paste Markdown
          </button>
          {position.clipboardBlocked ? (
            <p
              role="status"
              data-testid="editor-context-menu-paste-error"
              className="w-56 px-3 py-2 text-xs text-slate-600 dark:text-slate-300"
            >
              Roughdraft couldn’t read the clipboard. Try pasting with your
              keyboard.
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
