import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, type Transaction } from "@tiptap/pm/state";
import { nextId } from "../../rfm/src/ids";
import type { CriticChangeAttrs } from "./editor-extensions";

/**
 * One edit can reach several paragraphs, list items or table cells, but
 * CriticMarkup is read within one of them. So each part of the edit is written
 * as a suggestion with its own id, and every part after the first names the
 * first in `with`. The reader sees, accepts and rejects them as one.
 */
type SuggestionPart = Pick<CriticChangeAttrs, "changeId" | "extraMetadata">;

/** The id of the whole suggestion that this part belongs to. */
export function getSuggestionId(part: SuggestionPart): string {
  return part.extraMetadata?.with || part.changeId;
}

export function asPartOf<T extends SuggestionPart>(
  suggestionId: string,
  part: T,
): T {
  return {
    ...part,
    extraMetadata: { ...part.extraMetadata, with: suggestionId },
  };
}

/** The id of the whole suggestion that a highlighted element belongs to. */
export function getElementSuggestionId(
  element: HTMLElement | null | undefined,
): string | null {
  return (
    element?.dataset.criticChangeWith || element?.dataset.criticChangeId || null
  );
}

export function createNextChangeId(usedIds: Iterable<string>): string {
  return nextId("s", usedIds);
}

function getChangeMark(node: ProseMirrorNode) {
  return node.marks.find(
    ({ type, attrs }) =>
      type.name === "criticChange" && typeof attrs.changeId === "string",
  );
}

/** Every part of every suggestion, in document order. */
export function getDocumentCriticChanges(
  doc: ProseMirrorNode,
): CriticChangeAttrs[] {
  const changes = new Map<string, CriticChangeAttrs>();
  doc.descendants((node) => {
    const attrs = getChangeMark(node)?.attrs as CriticChangeAttrs | undefined;
    if (attrs && !changes.has(attrs.changeId)) {
      changes.set(attrs.changeId, attrs);
    }
  });
  return [...changes.values()];
}

/** The ids in a document that a new suggestion or comment can't take. */
export function getUsedIds(doc: ProseMirrorNode): string[] {
  const ids = new Set<string>();
  doc.descendants((node) => {
    for (const { type, attrs } of node.marks) {
      if (type.name === "commentRef") {
        for (const id of attrs.commentIds as string[]) ids.add(id);
      }
    }
    const change = getChangeMark(node)?.attrs as CriticChangeAttrs | undefined;
    if (!change) return;
    // The first part can be gone from the file while others still name it.
    ids.add(change.changeId).add(getSuggestionId(change));
  });
  return [...ids];
}

/** The ids of the parts that make up a suggestion, in document order. */
export function getSuggestionPartIds(
  doc: ProseMirrorNode,
  suggestionId: string,
): string[] {
  return getDocumentCriticChanges(doc)
    .filter((part) => getSuggestionId(part) === suggestionId)
    .map((part) => part.changeId);
}

/** Gives each part of a suggestion that would be written apart its own id. */
function separateParts(tr: Transaction): Transaction | null {
  const { doc } = tr;
  const written = new Set<string>();
  const usedIds: string[] = [];

  doc.descendants((block, blockPos) => {
    if (!block.inlineContent) return;

    let currentId: string | undefined;
    let part: SuggestionPart | null = null;
    block.forEach((node, offset) => {
      const mark = getChangeMark(node);
      if (mark?.attrs.changeId !== currentId) {
        currentId = mark?.attrs.changeId;
        part = null;
        if (mark && currentId && written.has(currentId)) {
          if (usedIds.length === 0) usedIds.push(...getUsedIds(doc));
          part = asPartOf(getSuggestionId(mark.attrs as CriticChangeAttrs), {
            changeId: createNextChangeId(usedIds),
            extraMetadata: mark.attrs.extraMetadata,
          });
          usedIds.push(part.changeId);
        }
        if (currentId) written.add(currentId);
      }
      if (!mark || !part) return;

      const from = blockPos + 1 + offset;
      tr.addMark(
        from,
        from + node.nodeSize,
        mark.type.create({ ...mark.attrs, ...part }),
      );
    });
    return false;
  });

  return tr.docChanged ? tr : null;
}

/** Keeps every id in the document on one part, whichever edit made them. */
export function createSuggestionPartsPlugin() {
  return new Plugin({
    appendTransaction: (transactions, _oldState, newState) =>
      transactions.some((transaction) => transaction.docChanged)
        ? separateParts(newState.tr)
        : null,
  });
}
