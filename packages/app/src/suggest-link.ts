import { getMarkRange } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { isStruckOut, type Range, suggestContent } from "./suggesting-mode";

/**
 * Suggests a new address for the link the cursor is in, or for the selected
 * text. Without an address, suggests the same text with no link.
 */
export function suggestLink(
  tr: Transaction,
  address: { href: string; dataMarkdownSrc: string } | null,
) {
  const { doc, selection } = tr;
  const linkType = doc.type.schema.marks.link;
  const { from, to } =
    getMarkRange(selection.$from, linkType) ?? (selection as Range);

  const lines: { range: Range; content: ProseMirrorNode[] }[] = [];
  doc.nodesBetween(from, to, (line, pos) => {
    if (!line.isTextblock) return true;
    const range = {
      from: Math.max(from, pos + 1),
      to: Math.min(to, pos + 1 + line.content.size),
    };
    const content: ProseMirrorNode[] = [];
    line
      .slice(range.from - pos - 1, range.to - pos - 1)
      .content.forEach((node) => {
        if (node.marks.some(isStruckOut)) return;
        const link = linkType.isInSet(node.marks);
        // The suggestion marks these on its own text.
        const marks = node.marks.filter(
          ({ type }) =>
            type !== linkType &&
            type.name !== "commentRef" &&
            type.name !== "criticChange",
        );
        content.push(
          node.mark(
            address
              ? linkType
                  .create({ ...link?.attrs, ...address, sourceTag: null })
                  .addToSet(marks)
              : marks,
          ),
        );
      });
    if (content.length > 0) lines.push({ range, content });
    return false;
  });

  // From the end, so each range still fits the document.
  for (const { range, content } of lines.reverse()) {
    suggestContent(tr, [range], content);
  }
}
