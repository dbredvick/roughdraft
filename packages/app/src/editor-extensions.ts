import { Extension, Mark, Node, mergeAttributes } from "@tiptap/core";
import Code from "@tiptap/extension-code";
import CodeBlock from "@tiptap/extension-code-block";
import Image from "@tiptap/extension-image";
import Link from "@tiptap/extension-link";
import { ListItem, TaskItem, TaskList } from "@tiptap/extension-list";
import Placeholder from "@tiptap/extension-placeholder";
import { Table } from "@tiptap/extension-table";
import { TableCell } from "@tiptap/extension-table-cell";
import { TableHeader } from "@tiptap/extension-table-header";
import { TableRow } from "@tiptap/extension-table-row";
import type {
  Mark as ProseMirrorMark,
  Node as ProseMirrorNode,
} from "@tiptap/pm/model";
import {
  NodeSelection,
  Plugin,
  PluginKey,
  type Selection,
  type Transaction,
} from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import StarterKit from "@tiptap/starter-kit";
import { MarkdownEscape } from "./markdown-escapes";
import {
  decodeRawMarkdownBlock,
  detailsAttribute,
  detailsSourceAttribute,
  rawInlineHtmlAttribute,
  rawMarkdownBlockAttribute,
  readSourceSection,
  sourceElementAttribute,
  sourceSectionAttribute,
  sourceTagAttribute,
} from "./markdown";
import {
  createSuggestionPartsPlugin,
  getSuggestionId,
} from "./suggestion-parts";

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    commentRef: {
      addCommentId: (commentId: string) => ReturnType;
      removeCommentId: (commentId: string) => ReturnType;
      unsetCommentRef: () => ReturnType;
    };
    criticChange: {
      setCriticChange: (attributes: CriticChangeAttrs) => ReturnType;
      unsetCriticChange: () => ReturnType;
      acceptCriticChange: (suggestionId: string) => ReturnType;
      rejectCriticChange: (suggestionId: string) => ReturnType;
    };
  }

  interface EditorEvents {
    /** A details block opened or closed, which moves the text below it. */
    detailsToggle: undefined;
  }
}

export type CriticChangeKind =
  | "addition"
  | "deletion"
  | "substitution-old"
  | "substitution-new";

export interface CriticChangeAttrs {
  kind: CriticChangeKind;
  changeId: string;
  authorType?: "user" | "ai";
  authorId?: string | null;
  createdAt: string;
  /** Inline details the editor doesn't interpret, such as `status`. */
  extraMetadata?: Record<string, string> | null;
}

export const SUGGESTED_PARAGRAPH_SENTINEL = "\u2060";

/**
 * What a comment or suggestion can cover: text, and the images, HTML and line
 * breaks in it.
 */
export function isReviewable(node: ProseMirrorNode): boolean {
  return (
    node.isText ||
    ["image", "rawInlineHtml", "hardBreak"].includes(node.type.name)
  );
}

function readCommentIds(element: Element): string[] {
  try {
    const ids = JSON.parse(element.getAttribute("data-comment-ids") ?? "[]");
    return Array.isArray(ids) ? ids : [];
  } catch {
    return [];
  }
}

const CommentRef = Mark.create({
  name: "commentRef",
  priority: 1100,
  inclusive: false,
  spanning: true,

  addAttributes() {
    return {
      commentIds: {
        default: [],
        // Text has one mark for all of its comments, so a comment on part of
        // a commented text also names the ones around it.
        parseHTML: (element) => {
          const commentIds = new Set<string>();
          for (
            let anchor: Element | null | undefined = element;
            anchor;
            anchor = anchor.parentElement?.closest("[data-comment-ids]")
          ) {
            for (const id of readCommentIds(anchor)) commentIds.add(id);
          }
          return [...commentIds];
        },
        renderHTML: (attributes) =>
          attributes.commentIds?.length
            ? { "data-comment-ids": JSON.stringify(attributes.commentIds) }
            : {},
      },
    };
  },

  parseHTML() {
    return [{ tag: "span[data-comment-ids]" }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "span",
      mergeAttributes(HTMLAttributes, {
        class: "comment-anchor",
      }),
      0,
    ];
  },

  addCommands() {
    return {
      addCommentId:
        (commentId) =>
        ({ tr, state, dispatch }) => {
          const markType = state.schema.marks.commentRef;
          if (!dispatch) return true;

          // Selected table cells are a range each.
          for (const { $from, $to } of state.selection.ranges) {
            state.doc.nodesBetween($from.pos, $to.pos, (node, pos) => {
              if (!node.isInline) return;

              // Another comment may cover only part of the selection, so each
              // piece of text keeps its own.
              const commentIds: string[] =
                markType.isInSet(node.marks)?.attrs.commentIds ?? [];
              tr.addMark(
                Math.max($from.pos, pos),
                Math.min($to.pos, pos + node.nodeSize),
                markType.create({ commentIds: [...commentIds, commentId] }),
              );
            });
          }
          return true;
        },
      removeCommentId:
        (commentId) =>
        ({ tr, state, dispatch }) => {
          const markType = state.schema.marks.commentRef;

          if (!markType) return false;

          let found = false;

          state.doc.descendants((node, pos) => {
            if (!isReviewable(node)) return;

            const mark = node.marks.find(
              (candidate) =>
                candidate.type === markType &&
                Array.isArray(candidate.attrs.commentIds) &&
                candidate.attrs.commentIds.includes(commentId),
            );

            if (!mark) return;

            found = true;

            const from = pos;
            const to = pos + node.nodeSize;
            const nextIds = (mark.attrs.commentIds as string[]).filter(
              (id) => id !== commentId,
            );

            tr.removeMark(from, to, markType);

            if (nextIds.length > 0) {
              tr.addMark(from, to, markType.create({ commentIds: nextIds }));
            }
          });

          if (found && dispatch) {
            dispatch(tr);
          }

          return found;
        },
      unsetCommentRef:
        () =>
        ({ commands }) =>
          commands.unsetMark(this.name),
    };
  },
});

function isCriticChangeKind(value: unknown): value is CriticChangeKind {
  return (
    value === "addition" ||
    value === "deletion" ||
    value === "substitution-old" ||
    value === "substitution-new"
  );
}

export function readExtraMetadata(
  element: HTMLElement,
): Record<string, string> | null {
  const text = element.getAttribute("data-critic-change-extra");
  if (!text) return null;

  // Pasted HTML can carry anything here, so keep only string values.
  try {
    const entries = Object.entries(JSON.parse(text) ?? {}).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    );
    return entries.length > 0 ? Object.fromEntries(entries) : null;
  } catch {
    return null;
  }
}

function readCriticChangeAttrs(element: HTMLElement): CriticChangeAttrs | null {
  const kind = element.getAttribute("data-critic-change-kind");
  const changeId = element.getAttribute("data-critic-change-id");
  const createdAt = element.getAttribute("data-critic-change-at");

  if (!isCriticChangeKind(kind) || !changeId || !createdAt) {
    return null;
  }

  const rawBy = element.getAttribute("data-critic-change-by") || "user";
  const authorType = rawBy.toUpperCase() === "AI" ? "ai" : "user";

  return {
    kind,
    changeId,
    authorType,
    authorId: authorType === "ai" ? null : rawBy,
    createdAt,
  };
}

function collectCriticChangeRanges(doc: ProseMirrorNode, suggestionId: string) {
  const markType = doc.type.schema.marks.criticChange;
  const ranges: Array<{
    from: number;
    to: number;
    kind: CriticChangeKind;
    mark: ProseMirrorMark;
  }> = [];

  if (!markType) return ranges;

  doc.descendants((node, pos) => {
    if (!node.isInline) return;

    const mark = node.marks.find(
      (candidate) =>
        candidate.type === markType &&
        getSuggestionId(candidate.attrs as CriticChangeAttrs) ===
          suggestionId &&
        isCriticChangeKind(candidate.attrs.kind),
    );

    if (!mark) return;

    const kind = mark.attrs.kind as CriticChangeKind;
    const previous = ranges[ranges.length - 1];

    if (
      previous &&
      previous.to === pos &&
      previous.kind === kind &&
      previous.mark.eq(mark)
    ) {
      previous.to = pos + node.nodeSize;
      return;
    }

    ranges.push({
      from: pos,
      to: pos + node.nodeSize,
      kind,
      mark,
    });
  });

  return ranges;
}

/**
 * Where paragraphs made in Suggesting mode are marked as new. The mark is only
 * ever first in its paragraph, where a word joiner from the author does nothing.
 */
function findSuggestedParagraphSentinels(
  doc: ProseMirrorNode,
  from: number,
  to: number,
) {
  const positions: number[] = [];

  doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isTextblock) return;
    const isNew = node.firstChild?.text?.startsWith(
      SUGGESTED_PARAGRAPH_SENTINEL,
    );
    if (isNew && pos + 1 >= from) positions.push(pos + 1);
  });

  return positions;
}

/**
 * Deletes a range of text, along with the paragraph, list item or other block
 * that leaves empty. Markdown can't hold most empty blocks, so one kept here
 * would only disappear when the file is reopened. Table cells, the heading and
 * body of a details block, and the document's only block stay.
 */
function deleteTextAndEmptiedBlock(tr: Transaction, from: number, to: number) {
  tr.delete(from, to);

  const $from = tr.doc.resolve(from);
  // Spaces alone don't make a paragraph in Markdown, unless they're written as
  // entities or belong to another suggestion.
  const isBlank = (node: ProseMirrorNode) =>
    /^[ \t\r\n]*$/.test(node.text ?? "\ufffc") &&
    !node.marks.some(({ type }) =>
      ["markdownEscape", "criticChange"].includes(type.name),
    );
  if (!$from.parent.content.content.every(isBlank)) return;

  for (let depth = $from.depth; depth > 0; depth--) {
    const parent = $from.node(depth - 1);
    const index = $from.index(depth - 1);
    const isRequired = !parent.canReplace(index, index + 1);

    if (isRequired && depth > 1) {
      if (parent.type.spec.isolating) return;
      // The parent holds nothing else, so it goes too.
      continue;
    }

    // Deleting the document's only block leaves an empty paragraph.
    const position = $from.before(depth);
    tr.delete(position, $from.after(depth));
    joinListsAt(tr, position);
    return;
  }
}

/**
 * Markdown reads two lists with nothing between them as one. Numbered lists
 * join only where the count carries on, so a number the author chose stays.
 */
function joinListsAt(tr: Transaction, position: number) {
  const { nodeBefore, nodeAfter } = tr.doc.resolve(position);
  if (
    !nodeBefore ||
    nodeBefore.type !== nodeAfter?.type ||
    !["bulletList", "orderedList", "taskList"].includes(nodeBefore.type.name) ||
    nodeBefore.attrs.sourceTag ||
    nodeAfter.attrs.sourceTag
  ) {
    return;
  }

  const continues =
    nodeBefore.type.name !== "orderedList" ||
    nodeBefore.attrs.start + nodeBefore.childCount === nodeAfter.attrs.start;
  if (continues) tr.join(position);
}

const CriticChange = Mark.create({
  name: "criticChange",
  priority: 1090,
  inclusive: false,
  spanning: true,

  addAttributes() {
    return {
      kind: {
        default: "addition",
        parseHTML: (element) =>
          readCriticChangeAttrs(element as HTMLElement)?.kind ?? "addition",
        renderHTML: (attributes) => ({
          "data-critic-change-kind": attributes.kind,
        }),
      },
      changeId: {
        default: null,
        parseHTML: (element) =>
          readCriticChangeAttrs(element as HTMLElement)?.changeId ?? null,
        renderHTML: (attributes) =>
          attributes.changeId
            ? { "data-critic-change-id": attributes.changeId }
            : {},
      },
      authorType: {
        default: "user",
        parseHTML: (element) =>
          readCriticChangeAttrs(element as HTMLElement)?.authorType ?? "user",
        renderHTML: () => ({}),
      },
      authorId: {
        default: "user",
        parseHTML: (element) =>
          readCriticChangeAttrs(element as HTMLElement)?.authorId ?? "user",
        renderHTML: (attributes) => ({
          "data-critic-change-by":
            attributes.authorType === "ai"
              ? "AI"
              : attributes.authorId || "user",
        }),
      },
      createdAt: {
        default: null,
        parseHTML: (element) =>
          readCriticChangeAttrs(element as HTMLElement)?.createdAt ?? null,
        renderHTML: (attributes) =>
          attributes.createdAt
            ? { "data-critic-change-at": attributes.createdAt }
            : {},
      },
      extraMetadata: {
        default: null,
        parseHTML: (element) => readExtraMetadata(element as HTMLElement),
        renderHTML: (attributes) =>
          attributes.extraMetadata
            ? {
                "data-critic-change-extra": JSON.stringify(
                  attributes.extraMetadata,
                ),
                ...(attributes.extraMetadata.with && {
                  "data-critic-change-with": attributes.extraMetadata.with,
                }),
              }
            : {},
      },
    };
  },

  parseHTML() {
    return [{ tag: "span[data-critic-change-kind]" }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "span",
      mergeAttributes(HTMLAttributes, {
        class: `critic-change critic-change-${HTMLAttributes["data-critic-change-kind"]}`,
      }),
      0,
    ];
  },

  addProseMirrorPlugins() {
    return [createSuggestionPartsPlugin()];
  },

  addCommands() {
    return {
      setCriticChange:
        (attributes) =>
        ({ commands }) =>
          commands.setMark(this.name, attributes),
      unsetCriticChange:
        () =>
        ({ commands }) =>
          commands.unsetMark(this.name),
      acceptCriticChange:
        (suggestionId) =>
        ({ state, dispatch }) => {
          const markType = state.schema.marks.criticChange;
          if (!markType) return false;

          const ranges = collectCriticChangeRanges(state.doc, suggestionId);
          if (ranges.length === 0) return false;

          const tr = state.tr;

          for (const range of [...ranges].reverse()) {
            if (
              range.kind === "deletion" ||
              range.kind === "substitution-old"
            ) {
              deleteTextAndEmptiedBlock(tr, range.from, range.to);
            } else {
              const sentinelPositions = findSuggestedParagraphSentinels(
                state.doc,
                range.from,
                range.to,
              );

              for (const position of [...sentinelPositions].reverse()) {
                tr.delete(
                  position,
                  position + SUGGESTED_PARAGRAPH_SENTINEL.length,
                );
              }

              const from = tr.mapping.map(range.from, -1);
              const to = tr.mapping.map(range.to, -1);
              tr.removeMark(from, to, markType);
            }
          }

          if (dispatch) dispatch(tr);
          return true;
        },
      rejectCriticChange:
        (suggestionId) =>
        ({ state, dispatch }) => {
          const markType = state.schema.marks.criticChange;
          if (!markType) return false;

          const ranges = collectCriticChangeRanges(state.doc, suggestionId);
          if (ranges.length === 0) return false;

          const tr = state.tr;

          for (const range of [...ranges].reverse()) {
            if (
              range.kind === "addition" ||
              range.kind === "substitution-new"
            ) {
              deleteTextAndEmptiedBlock(tr, range.from, range.to);
            } else {
              tr.removeMark(range.from, range.to, markType);
            }
          }

          if (dispatch) dispatch(tr);
          return true;
        },
    };
  },
});

interface CommentHighlightMeta {
  selectedCommentId: string | null;
  hoveredCommentId: string | null;
  /** Comments whose thread is done, so their text no longer asks for attention. */
  resolvedCommentIds: string[];
}

interface CommentHighlightPluginState extends CommentHighlightMeta {
  decorations: DecorationSet;
}

interface CriticChangeHighlightMeta {
  selectedChangeId: string | null;
  hoveredChangeId: string | null;
}

interface CriticChangeHighlightPluginState extends CriticChangeHighlightMeta {
  decorations: DecorationSet;
}

export const commentHighlightPluginKey =
  new PluginKey<CommentHighlightPluginState>("commentHighlight");
export const criticChangeHighlightPluginKey =
  new PluginKey<CriticChangeHighlightPluginState>("criticChangeHighlight");

function createCommentHighlightDecorations(
  doc: ProseMirrorNode,
  selectedCommentId: string | null,
  hoveredCommentId: string | null,
  resolvedCommentIds: string[],
) {
  const commentMarkType = doc.type.schema.marks.commentRef;
  const changeMarkType = doc.type.schema.marks.criticChange;
  const decorations: Decoration[] = [];

  if (!commentMarkType) {
    return DecorationSet.create(doc, decorations);
  }

  doc.descendants((node: ProseMirrorNode, pos: number) => {
    if (!isReviewable(node) || !node.marks.length) return;

    const commentIds = [
      ...new Set(
        node.marks.flatMap((mark: ProseMirrorMark) =>
          mark.type === commentMarkType && Array.isArray(mark.attrs.commentIds)
            ? mark.attrs.commentIds
            : [],
        ),
      ),
    ];

    if (commentIds.length === 0) return;

    const isSelected =
      !!selectedCommentId && commentIds.includes(selectedCommentId);
    const isHovered =
      !!hoveredCommentId && commentIds.includes(hoveredCommentId);
    const classNames = ["comment-decoration"];

    if (isSelected) {
      classNames.push("comment-decoration-active");
    } else if (isHovered) {
      classNames.push("comment-decoration-hovered");
    } else if (commentIds.every((id) => resolvedCommentIds.includes(id))) {
      classNames.push("comment-decoration-resolved");
    }

    if (
      changeMarkType &&
      node.marks.some((mark) => mark.type === changeMarkType)
    ) {
      classNames.push("comment-decoration-on-critic-change");
    }

    decorations.push(
      Decoration.inline(pos, pos + node.nodeSize, {
        class: classNames.join(" "),
        "data-testid": classNames.includes(
          "comment-decoration-on-critic-change",
        )
          ? "comment-decoration-on-critic-change"
          : "comment-decoration",
      }),
    );
  });

  return DecorationSet.create(doc, decorations);
}

const CommentHighlight = Extension.create({
  name: "commentHighlight",

  addProseMirrorPlugins() {
    return [
      new Plugin<CommentHighlightPluginState>({
        key: commentHighlightPluginKey,
        state: {
          init: (_, state) => ({
            selectedCommentId: null,
            hoveredCommentId: null,
            resolvedCommentIds: [],
            decorations: createCommentHighlightDecorations(
              state.doc,
              null,
              null,
              [],
            ),
          }),
          apply: (tr, pluginState) => {
            const meta = tr.getMeta(commentHighlightPluginKey) as
              | CommentHighlightMeta
              | undefined;

            if (!meta && !tr.docChanged) {
              return pluginState;
            }

            const selectedCommentId =
              meta !== undefined
                ? meta.selectedCommentId
                : pluginState.selectedCommentId;
            const hoveredCommentId =
              meta !== undefined
                ? meta.hoveredCommentId
                : pluginState.hoveredCommentId;
            const resolvedCommentIds =
              meta !== undefined
                ? meta.resolvedCommentIds
                : pluginState.resolvedCommentIds;

            return {
              selectedCommentId,
              hoveredCommentId,
              resolvedCommentIds,
              decorations: createCommentHighlightDecorations(
                tr.doc,
                selectedCommentId,
                hoveredCommentId,
                resolvedCommentIds,
              ),
            };
          },
        },
        props: {
          decorations: (state) =>
            commentHighlightPluginKey.getState(state)?.decorations ?? null,
        },
      }),
    ];
  },
});

function createCriticChangeHighlightDecorations(
  doc: ProseMirrorNode,
  selectedChangeId: string | null,
  hoveredChangeId: string | null,
) {
  const changeMarkType = doc.type.schema.marks.criticChange;
  const decorations: Decoration[] = [];

  if (!changeMarkType || (!selectedChangeId && !hoveredChangeId)) {
    return DecorationSet.empty;
  }

  doc.descendants((node: ProseMirrorNode, pos: number) => {
    if (!isReviewable(node) || !node.marks.length) return;

    const changeIds = [
      ...new Set(
        node.marks.flatMap((mark: ProseMirrorMark) =>
          mark.type === changeMarkType &&
          typeof mark.attrs.changeId === "string"
            ? [getSuggestionId(mark.attrs as CriticChangeAttrs)]
            : [],
        ),
      ),
    ];

    if (changeIds.length === 0) return;

    const isSelected =
      !!selectedChangeId && changeIds.includes(selectedChangeId);
    const isHovered = !!hoveredChangeId && changeIds.includes(hoveredChangeId);

    if (!isSelected && !isHovered) return;

    const changeKind = node.marks.find(
      (mark) =>
        mark.type === changeMarkType && isCriticChangeKind(mark.attrs.kind),
    )?.attrs.kind as CriticChangeKind | undefined;
    decorations.push(
      Decoration.inline(pos, pos + node.nodeSize, {
        "data-testid": isSelected
          ? "critic-change-decoration-active"
          : "critic-change-decoration-hovered",
        class: [
          isSelected
            ? "critic-change-decoration-active"
            : "critic-change-decoration-hovered",
          changeKind ? `critic-change-decoration-${changeKind}` : null,
        ]
          .filter(Boolean)
          .join(" "),
      }),
    );
  });

  return DecorationSet.create(doc, decorations);
}

const CriticChangeHighlight = Extension.create({
  name: "criticChangeHighlight",

  addProseMirrorPlugins() {
    return [
      new Plugin<CriticChangeHighlightPluginState>({
        key: criticChangeHighlightPluginKey,
        state: {
          init: (_, state) => ({
            selectedChangeId: null,
            hoveredChangeId: null,
            decorations: createCriticChangeHighlightDecorations(
              state.doc,
              null,
              null,
            ),
          }),
          apply: (tr, pluginState) => {
            const meta = tr.getMeta(criticChangeHighlightPluginKey) as
              | CriticChangeHighlightMeta
              | undefined;

            if (!meta && !tr.docChanged) {
              return pluginState;
            }

            const selectedChangeId =
              meta !== undefined
                ? meta.selectedChangeId
                : pluginState.selectedChangeId;
            const hoveredChangeId =
              meta !== undefined
                ? meta.hoveredChangeId
                : pluginState.hoveredChangeId;

            return {
              selectedChangeId,
              hoveredChangeId,
              decorations: createCriticChangeHighlightDecorations(
                tr.doc,
                selectedChangeId,
                hoveredChangeId,
              ),
            };
          },
        },
        props: {
          decorations: (state) =>
            criticChangeHighlightPluginKey.getState(state)?.decorations ?? null,
        },
      }),
    ];
  },
});

const MarkdownLink = Link.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      title: {
        default: null,
        parseHTML: (element) => element.getAttribute("title"),
        renderHTML: (attributes) =>
          attributes.title ? { title: attributes.title } : {},
      },
      dataMarkdownSrc: {
        default: null,
        parseHTML: (element) => element.getAttribute("data-markdown-src"),
        renderHTML: (attributes) =>
          attributes.dataMarkdownSrc
            ? { "data-markdown-src": attributes.dataMarkdownSrc }
            : {},
      },
      dataMarkdownAutolink: {
        default: null,
        parseHTML: (element) => element.getAttribute("data-markdown-autolink"),
        renderHTML: (attributes) =>
          attributes.dataMarkdownAutolink
            ? { "data-markdown-autolink": attributes.dataMarkdownAutolink }
            : {},
      },
    };
  },
});

/** Code can be linked, bold and commented on, as it can in Markdown. */
const MarkdownCode = Code.extend({
  excludes: "",
});

const MarkdownCodeBlock = CodeBlock.extend({
  // Markup in a fence is literal, so a suggestion in code could not be saved
  // where agents read it. A comment is saved below the code instead.
  marks: "commentRef",

  addKeyboardShortcuts() {
    const shortcuts = this.parent?.();
    return {
      ...shortcuts,
      // Keep triple Enter to exit, but insert a newline before the list
      // shortcut gets a chance to split the item.
      Enter: (props) =>
        shortcuts?.Enter?.(props) || props.editor.commands.newlineInCode(),
    };
  },
});

// Markdown items can start with a fence. Requiring a paragraph first makes
// ProseMirror lift the code (and the following items) out of their list.
const MarkdownListItem = ListItem.extend({ content: "block+" });
const MarkdownTaskItem = TaskItem.extend({ content: "block+" });

const MarkdownImage = Image.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      title: {
        default: null,
        parseHTML: (element) => element.getAttribute("title"),
        renderHTML: (attributes) =>
          attributes.title ? { title: attributes.title } : {},
      },
      dataMarkdownSrc: {
        default: null,
        parseHTML: (element) => element.getAttribute("data-markdown-src"),
        renderHTML: (attributes) =>
          attributes.dataMarkdownSrc
            ? { "data-markdown-src": attributes.dataMarkdownSrc }
            : {},
      },
    };
  },
});

const RawMarkdownBlock = Node.create({
  name: "rawMarkdownBlock",
  group: "block",
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      rawMarkdown: {
        default: "",
        parseHTML: (element) =>
          element.getAttribute(rawMarkdownBlockAttribute) ?? "",
        renderHTML: (attributes) => ({
          [rawMarkdownBlockAttribute]: attributes.rawMarkdown ?? "",
        }),
      },
    };
  },

  parseHTML() {
    return [{ tag: `div[${rawMarkdownBlockAttribute}]`, priority: 1000 }];
  },

  renderHTML({ node, HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(HTMLAttributes),
      decodeRawMarkdownBlock(node.attrs.rawMarkdown).trim(),
    ];
  },

  renderText({ node }) {
    return decodeRawMarkdownBlock(node.attrs.rawMarkdown).trim();
  },
});

/** HTML in the middle of a line, such as a comment or `<kbd>`, as written. */
const RawInlineHtml = Node.create({
  name: "rawInlineHtml",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      rawHtml: {
        default: "",
        parseHTML: (element) =>
          element.getAttribute(rawInlineHtmlAttribute) ?? "",
        renderHTML: (attributes) => ({
          [rawInlineHtmlAttribute]: attributes.rawHtml ?? "",
        }),
      },
    };
  },

  parseHTML() {
    return [{ tag: `span[${rawInlineHtmlAttribute}]`, priority: 1000 }];
  },

  renderHTML({ node, HTMLAttributes }) {
    return ["span", HTMLAttributes, decodeRawMarkdownBlock(node.attrs.rawHtml)];
  },

  renderText({ node }) {
    return decodeRawMarkdownBlock(node.attrs.rawHtml);
  },

  extendNodeSchema(extension) {
    if (extension.name !== "rawInlineHtml") return {};
    return {
      leafText: (node: ProseMirrorNode) =>
        decodeRawMarkdownBlock(node.attrs.rawHtml),
    };
  },
});

/** Remembers the tags the author wrote behind formatting and text in HTML. */
const SourceTag = Extension.create({
  name: "sourceTag",

  addGlobalAttributes() {
    return [
      {
        types: [
          "bold",
          "italic",
          "strike",
          "underline",
          "code",
          "link",
          "hardBreak",
          "image",
          "table",
          "tableRow",
          "tableHeader",
          "tableCell",
          "bulletList",
          "orderedList",
          "listItem",
        ],
        attributes: {
          sourceTag: {
            default: null,
            parseHTML: (element) => element.getAttribute(sourceTagAttribute),
            renderHTML: (attributes) =>
              attributes.sourceTag
                ? { [sourceTagAttribute]: attributes.sourceTag }
                : {},
          },
        },
      },
      {
        types: ["tableRow"],
        attributes: {
          sourceSection: {
            default: null,
            parseHTML: readSourceSection,
            renderHTML: (attributes) =>
              attributes.sourceSection
                ? { [sourceSectionAttribute]: attributes.sourceSection }
                : {},
          },
        },
      },
      {
        types: ["paragraph", "heading"],
        attributes: {
          sourceElement: {
            default: null,
            parseHTML: (element) =>
              element.getAttribute(sourceElementAttribute),
            renderHTML: (attributes) =>
              attributes.sourceElement
                ? { [sourceElementAttribute]: attributes.sourceElement }
                : {},
          },
        },
      },
    ];
  },
});

const detailsRevealEvent = "details-reveal";

/** Opens every closed details block around an element in the editor. */
export function revealInDetails(element: Element) {
  element.dispatchEvent(new Event(detailsRevealEvent, { bubbles: true }));
}

/** The heading of a details block, always its first child. */
const DetailsSummary = Node.create({
  name: "detailsSummary",
  content: "inline*",
  defining: true,

  addAttributes() {
    return {
      source: {
        default: null,
        parseHTML: (element) => element.getAttribute(detailsSourceAttribute),
        renderHTML: (attributes) => ({
          [detailsSourceAttribute]: attributes.source ?? "",
        }),
      },
    };
  },

  parseHTML() {
    return [{ tag: `[${detailsSourceAttribute}]`, priority: 1000 }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["div", HTMLAttributes, 0];
  },
});

const chevronIcon =
  '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>';

/**
 * A disclosure that starts open. Whether it is open belongs to the page and not
 * the document, so closing one never changes the file. It opens again when the
 * selection moves inside or something in it is picked in the rail.
 */
const Details = Node.create({
  name: "details",
  group: "block",
  content: "detailsSummary block+",
  defining: true,
  isolating: true,

  parseHTML() {
    return [{ tag: `[${detailsAttribute}]`, priority: 1000 }];
  },

  renderHTML() {
    return ["div", { [detailsAttribute]: "" }, 0];
  },

  addNodeView() {
    return ({ editor, getPos }) => {
      const dom = document.createElement("div");
      dom.setAttribute(detailsAttribute, "");
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.contentEditable = "false";
      toggle.dataset.testid = "details-toggle";
      toggle.innerHTML = chevronIcon;
      const contentDOM = document.createElement("div");
      dom.append(toggle, contentDOM);

      const setOpen = (open: boolean) => {
        dom.dataset.open = String(open);
        toggle.setAttribute("aria-expanded", String(open));
        toggle.setAttribute(
          "aria-label",
          open ? "Collapse section" : "Expand section",
        );
        // Sent while the editor is still being created too, when no one listens.
        editor.emit("detailsToggle", undefined);
      };
      setOpen(true);

      /** The end of the heading, if the selection reaches into the body. */
      const headingEndBeforeSelection = () => {
        const pos = getPos();
        const node = pos === undefined ? null : editor.state.doc.nodeAt(pos);
        if (pos === undefined || !node?.firstChild) return null;

        const headingEnd = pos + 1 + node.firstChild.nodeSize - 1;
        const { from, to } = editor.state.selection;
        return to > headingEnd && from < pos + node.nodeSize
          ? headingEnd
          : null;
      };

      const handleClick = () => {
        const open = dom.dataset.open !== "true";
        // Typing into text that can't be seen would be a surprise.
        const headingEnd = open ? null : headingEndBeforeSelection();
        if (headingEnd !== null) editor.commands.setTextSelection(headingEnd);
        setOpen(open);
      };
      const reveal = () => {
        if (dom.dataset.open === "false") setOpen(true);
      };
      const handleSelectionUpdate = () => {
        if (headingEndBeforeSelection() !== null) reveal();
      };

      toggle.addEventListener("mousedown", (event) => event.preventDefault());
      toggle.addEventListener("click", handleClick);
      contentDOM.addEventListener(detailsRevealEvent, reveal);
      editor.on("selectionUpdate", handleSelectionUpdate);

      return {
        dom,
        contentDOM,
        stopEvent: (event) => toggle.contains(event.target as globalThis.Node),
        ignoreMutation: (mutation) =>
          mutation.type !== "selection" &&
          !contentDOM.contains(mutation.target),
        destroy: () => editor.off("selectionUpdate", handleSelectionUpdate),
      };
    };
  },
});

/**
 * Comments and suggestions attach to text, not to a selected image or block, or
 * to a selection holding only the break between two lines or paragraphs.
 */
export function selectsText(selection: Selection): boolean {
  if (selection.empty) return false;
  // HTML in a line is part of its text, so it can be clicked and reviewed.
  if (selection instanceof NodeSelection)
    return selection.node.type.name === "rawInlineHtml";

  // Selected table cells are one range each.
  return selection.ranges.some(({ $from, $to }) => {
    let found = false;
    $from.doc.nodesBetween($from.pos, $to.pos, (node) => {
      found ||= isReviewable(node) && node.type.name !== "hardBreak";
      return !found;
    });
    return found;
  });
}

/** Whether any of this range is in a code block, which can't hold suggestions. */
export function touchesCode(
  doc: ProseMirrorNode,
  { from, to }: { from: number; to: number },
): boolean {
  let found = false;
  doc.nodesBetween(from, to, (node) => {
    found ||= node.type.name === "codeBlock";
    return !found;
  });
  return found;
}

export function createEditorExtensions(placeholder: string) {
  return [
    StarterKit.configure({
      heading: {
        levels: [1, 2, 3, 4, 5, 6],
      },
      code: false,
      codeBlock: false,
      link: false,
      listItem: false,
    }),
    MarkdownListItem,
    Placeholder.configure({
      placeholder,
    }),
    MarkdownLink.configure({
      autolink: true,
      openOnClick: false,
      linkOnPaste: true,
    }),
    MarkdownCode,
    MarkdownEscape,
    Table.configure({
      resizable: true,
    }),
    TableRow,
    TableHeader,
    TableCell,
    TaskList,
    MarkdownTaskItem.configure({
      nested: true,
    }),
    CommentRef,
    CriticChange,
    RawMarkdownBlock,
    Details,
    DetailsSummary,
    RawInlineHtml,
    SourceTag,
    MarkdownCodeBlock,
    CommentHighlight,
    CriticChangeHighlight,
    MarkdownImage.configure({
      allowBase64: true,
      inline: true,
    }),
  ];
}
