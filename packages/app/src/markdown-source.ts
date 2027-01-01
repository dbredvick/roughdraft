import type { JSONContent } from "@tiptap/core";
import type { Token, Tokens } from "marked";

/** Map an LF-normalized body offset back to the original Markdown string. */
export function markdownSourceOffset(
  markdown: string,
  bodyStart: number,
  offset: number,
) {
  let position = bodyStart + offset;
  for (
    let index = markdown.indexOf("\r\n", bodyStart);
    index !== -1 && index < position;
    index = markdown.indexOf("\r\n", index + 2)
  ) {
    position++;
  }
  return position;
}

function matchesNode(token: Token, node: JSONContent) {
  if (token.type === "list")
    return ["bulletList", "orderedList", "taskList"].includes(node.type ?? "");
  if (token.type === "list_item")
    return node.type === "listItem" || node.type === "taskItem";
  if (token.type === "text") return node.type === "paragraph";
  if (token.type === "code") return node.type === "codeBlock";
  if (token.type === "hr") return node.type === "horizontalRule";
  return token.type === node.type;
}

const countLineBreaks = (text: string) => text.split("\n").length - 1;

/** Marked strips list indentation and quote prefixes before parsing children.
 * Follow the editor's child path using those tokens, then quote original lines. */
function nestedLines(
  token: Token,
  node: JSONContent,
  path: number[],
): { first: number; last: number } | undefined {
  if (!path.length)
    return { first: 0, last: countLineBreaks(token.raw.replace(/\n+$/, "")) };

  const [index, ...rest] = path;
  const nodes = node.content ?? [];
  if (token.type === "table") {
    const table = token as Tokens.Table;
    if (nodes.length !== table.rows.length + 1 || index >= nodes.length) return;
    const row = index === 0 ? 0 : index + 1; // The header separator is not a node.
    return { first: row, last: row };
  }

  let text: string;
  let children: Token[];
  if (token.type === "list") {
    text = token.raw;
    children = (token as Tokens.List).items;
  } else if (token.type === "list_item" || token.type === "blockquote") {
    const container = token as Tokens.ListItem | Tokens.Blockquote;
    text = container.text;
    children = container.tokens;
    const rawLines = token.raw.split("\n");
    // Descend only while the stripped text maps to the same source lines.
    if (
      text
        .split("\n")
        .some((line, at) => !rawLines[at]?.trimEnd().endsWith(line.trimEnd()))
    )
      return;
  } else {
    return;
  }

  let offset = 0;
  let line = 0;
  let childIndex = 0;
  let target: { token: Token; line: number } | undefined;
  for (const child of children) {
    if (!text.startsWith(child.raw, offset)) return;
    if (
      child.type !== "space" &&
      child.type !== "def" &&
      child.type !== "checkbox"
    ) {
      if (!nodes[childIndex] || !matchesNode(child, nodes[childIndex])) return;
      if (childIndex === index) target = { token: child, line };
      childIndex++;
    }
    offset += child.raw.length;
    line += countLineBreaks(child.raw);
  }
  if (childIndex !== nodes.length || !target) return;
  const range = nestedLines(target.token, nodes[index], rest);
  if (range)
    return {
      first: target.line + range.first,
      last: target.line + range.last,
    };
}

export function nestedMarkdownSourceRange(
  token: Token,
  node: JSONContent,
  path: number[],
  offset: number,
) {
  const range = nestedLines(token, node, path);
  if (!range) return;
  const lines = token.raw.split("\n");
  if (range.last >= lines.length) return;
  const start =
    offset +
    lines
      .slice(0, range.first)
      .reduce((size, line) => size + line.length + 1, 0);
  const end =
    start + lines.slice(range.first, range.last + 1).join("\n").length;
  return { start, end };
}
