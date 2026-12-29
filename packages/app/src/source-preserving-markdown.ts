import { diffArrays } from "diff";
import type { JSONContent } from "@tiptap/core";
import {
  type CriticComment,
  criticMarkdownToEditorState,
  editorStateToCriticMarkdown,
} from "./critic-markup";

type EditorState = ReturnType<typeof criticMarkdownToEditorState>;

/** Replaces the lines `start` up to `end` with `lines`. */
interface Hunk {
  start: number;
  end: number;
  lines: string[];
}

function diffLines(from: string[], to: string[]): Hunk[] {
  const hunks: Hunk[] = [];
  let position = 0;
  let open: Hunk | null = null;

  for (const change of diffArrays(from, to)) {
    if (!change.added && !change.removed) {
      position += change.value.length;
      open = null;
      continue;
    }
    if (!open) {
      open = { start: position, end: position, lines: [] };
      hunks.push(open);
    }
    if (change.added) {
      open.lines.push(...change.value);
    } else {
      position += change.value.length;
      open.end = position;
    }
  }

  return hunks;
}

const isBlank = (line: string | undefined) => !line?.trim();

/**
 * Applies the reader's edits and the author's formatting to the lines they
 * both started from. Where the two meet, the edit wins. `reach` widens that to
 * formatting within so many lines of an edit.
 */
function mergeLines(
  base: string[],
  formatting: Hunk[],
  edits: Hunk[],
  reach: number,
): string[] {
  const kept = formatting.filter(
    (hunk) =>
      !edits.some(
        (edit) =>
          hunk.start < edit.end + reach && hunk.end > edit.start - reach,
      ),
  );
  // A blank line the author put right beside an edit is only a separator, so
  // it is offered on both sides and used where the lines don't have one yet.
  const separators = new Map<number, string[]>();
  const hunks = [...edits];
  for (const hunk of kept) {
    const touchesEdit = edits.some(
      (edit) => hunk.start === edit.start || hunk.start === edit.end,
    );
    if (touchesEdit && hunk.start === hunk.end && hunk.lines.every(isBlank)) {
      separators.set(hunk.start, hunk.lines);
    } else {
      hunks.push(hunk);
    }
  }
  hunks.sort((a, b) => a.start - b.start || a.end - b.end);

  const merged: string[] = [];
  let pendingSeparator: string[] | undefined;
  const push = (lines: string[]) => {
    if (lines.length === 0) return;
    if (pendingSeparator && !isBlank(merged.at(-1)) && !isBlank(lines[0])) {
      merged.push(...pendingSeparator);
    }
    pendingSeparator = undefined;
    for (const line of lines) merged.push(line);
  };

  let position = 0;
  const copyBaseUntil = (end: number) => {
    for (; position < end; position += 1) {
      pendingSeparator = separators.get(position) ?? pendingSeparator;
      push(base.slice(position, position + 1));
    }
    pendingSeparator = separators.get(end) ?? pendingSeparator;
  };

  for (const hunk of hunks) {
    copyBaseUntil(hunk.start);
    push(hunk.lines);
    position = hunk.end;
  }
  copyBaseUntil(base.length);

  return merged;
}

const withoutTimestamps = (markdown: string) =>
  markdown.replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "");

/**
 * Turns the rich text editor's document back into Markdown without reformatting
 * what the reader didn't touch (ADR 0003).
 *
 * The editor knows nothing of the author's formatting, such as blank lines
 * around headings, table padding, bullet style or escapes. So this compares
 * the document with how it would have been written before any edit, and applies
 * only that difference to the original file. No difference means the original
 * file, byte for byte.
 */
export function createSourcePreservingSerializer(
  source: string,
  original: EditorState,
): (doc: JSONContent, comments: Map<string, CriticComment>) => string {
  const serializeAll = createLineSerializer(source, original);
  const { blocks, frontmatter, endmatter } = original;
  const before = original.doc.content;
  // Review YAML and mixed line endings need the whole-file merge.
  const crlf = source.includes("\r\n");
  if (
    !blocks ||
    blocks.length < 2 ||
    !before ||
    endmatter ||
    (crlf && /(^|[^\r])\n/.test(source))
  ) {
    return serializeAll;
  }

  const body = source.slice(frontmatter?.length ?? 0).replaceAll("\r\n", "\n");
  const originalKeys = blocks.map(({ fromNode, toNode }) =>
    JSON.stringify(before.slice(fromNode, toNode)),
  );
  // A long review can touch many blocks. Reuse their verified Markdown on
  // later saves, unless the inline feedback stored outside the doc changes.
  const edits = new Map<number, { key: string; markdown: string }>();
  let previousComments = original.comments;

  return (doc, comments) => {
    const after = doc.content;
    if (!after) return serializeAll(doc, comments);
    // Tiptap adds a trailing empty paragraph after a final table.
    const trailing =
      after.length === before.length + 1 &&
      after.at(-1)?.type === "paragraph" &&
      !after.at(-1)?.content;
    if (!trailing && after.length !== before.length) {
      return serializeAll(doc, comments);
    }

    if (comments !== previousComments) {
      edits.clear();
      previousComments = comments;
    }
    let result = "";
    let cursor = 0;
    for (const [index, { start, end, fromNode, toNode }] of blocks.entries()) {
      const nodes = after.slice(fromNode, toNode);
      const key = JSON.stringify(nodes);
      if (
        key === originalKeys[index] &&
        (comments === original.comments || !nodes.some(hasComment))
      ) {
        continue;
      }
      if (nodes.some((node, i) => node.type !== before[fromNode + i].type)) {
        return serializeAll(doc, comments);
      }

      let edit = edits.get(index);
      if (edit?.key !== key) {
        // Check both sides in isolation. If a block depends on surrounding
        // Markdown, leave the decision to the whole-file round trip.
        const part = body.slice(start, end);
        const state = criticMarkdownToEditorState(part);
        if (JSON.stringify(state.doc.content) !== originalKeys[index]) {
          return serializeAll(doc, comments);
        }
        const serializeBlock = createLineSerializer(part, {
          ...state,
          comments: original.comments,
        });
        const markdown = serializeBlock(
          { type: "doc", content: nodes },
          comments,
        ).replace(/\n$/, "");
        if (
          JSON.stringify(criticMarkdownToEditorState(markdown).doc.content) !==
          key
        ) {
          return serializeAll(doc, comments);
        }
        edit = { key, markdown };
        edits.set(index, edit);
      }
      result += body.slice(cursor, start) + edit.markdown;
      cursor = end;
    }

    result += body.slice(cursor);
    if (result === body) return source;
    const edited = result.replace(/\n?$/, "\n");
    return (
      (frontmatter ?? "") + (crlf ? edited.replaceAll("\n", "\r\n") : edited)
    );
  };
}

function hasComment(node: JSONContent): boolean {
  return Boolean(
    node.marks?.some((mark) => mark.type === "commentRef") ||
      node.content?.some(hasComment),
  );
}

function createLineSerializer(source: string, original: EditorState) {
  const usesCrlf = /\r\n/.test(source) && !/(^|[^\r])\n/.test(source);
  const toLf = (markdown: string) =>
    usesCrlf ? markdown.replaceAll("\r\n", "\n") : markdown;
  const serialize = (
    doc: JSONContent,
    comments: Map<string, CriticComment>,
    { frontmatter, endmatter }: EditorState,
  ) =>
    toLf(
      editorStateToCriticMarkdown(doc, comments, { frontmatter, endmatter }),
    );
  // What the editor would read back from a file, in its own formatting.
  const reread = (markdown: string) => {
    const state = criticMarkdownToEditorState(markdown);
    return withoutTimestamps(serialize(state.doc, state.comments, state));
  };

  let base: { markdown: string; lines: string[]; formatting: Hunk[] } | null =
    null;

  return (doc: JSONContent, comments: Map<string, CriticComment>) => {
    if (!base) {
      const markdown = serialize(original.doc, original.comments, original);
      const lines = markdown.split("\n");
      base = {
        markdown,
        lines,
        // An edited file always ends in a newline, even if it didn't before.
        formatting: diffLines(
          lines,
          toLf(source).replace(/\n?$/, "\n").split("\n"),
        ),
      };
    }

    const next = serialize(doc, comments, original);
    if (next === base.markdown) return source;

    const edits = diffLines(base.lines, next.split("\n"));
    const expected = withoutTimestamps(next);
    let rereadNext: string | undefined;
    let reach = 0;

    // The author's formatting beside an edit can change what the edit means: a
    // "- " item in a "* " list starts a second list. Give up formatting further
    // out until the file reads the same as the editor. At the furthest reach
    // all of it is gone and the result is `next`.
    while (true) {
      const merged = mergeLines(base.lines, base.formatting, edits, reach).join(
        "\n",
      );
      const result = usesCrlf ? merged.replaceAll("\n", "\r\n") : merged;
      if (merged === next) return result;

      const actual = reread(merged);
      if (actual === expected) return result;
      rereadNext ??= reread(next);
      if (actual === rereadNext) return result;

      reach = reach === 0 ? 4 : reach * 4;
    }
  };
}
