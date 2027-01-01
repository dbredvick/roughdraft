import { isUtf8 } from "node:buffer";
import fs from "node:fs";
import {
  appendRoughdraftReply,
  findRoughdraftThreadId,
  findThreadRoot,
  markRoughdraftResolved,
  nextRoughdraftCommentId,
  type RfmReviewIndex,
  type RfmReviewItem,
} from "@roughdraft/rfm";
import { withFileLock } from "./file-lock.js";
import { escapeTerminalControls } from "./terminal-text.js";

/**
 * Holds other Roughdraft processes off a Markdown file. Anything that writes
 * one takes this first, and reads or checks the file inside it.
 */
export function withMarkdownFileLock<T>(filePath: string, run: () => T): T {
  // One lock per file, whichever link to it was opened.
  const realPath = fs.existsSync(filePath)
    ? fs.realpathSync(filePath)
    : filePath;
  return withFileLock(realPath, `${realPath}.roughdraft.lock`, run);
}

export class NotUtf8Error extends Error {}

/**
 * Throws if writing the file back as UTF-8 would damage it. Every byte that
 * didn't decode would be replaced, all through the file.
 */
export function assertUtf8(filePath: string, content: Buffer): void {
  if (isUtf8(content)) return;
  throw new NotUtf8Error(
    `${filePath} isn't UTF-8, so saving it would damage its text. Convert it to UTF-8 first.`,
  );
}

/** Reads, changes and writes a Markdown file as one step. */
export function updateMarkdownFile<T>(
  filePath: string,
  update: (markdown: string) => { markdown: string; result: T },
): T {
  return withMarkdownFileLock(filePath, () => {
    const content = fs.readFileSync(filePath);
    assertUtf8(filePath, content);
    const current = content.toString("utf8");
    const { markdown, result } = update(current);
    if (markdown !== current) fs.writeFileSync(filePath, markdown);
    return result;
  });
}

/** Adds a reply to a comment or suggestion in a Markdown file. */
export function replyInMarkdownFile(
  filePath: string,
  input: { parentId: string; message: string; author: string },
): { id: string } {
  return updateMarkdownFile(filePath, (markdown) => {
    const id = nextRoughdraftCommentId(markdown);
    return {
      markdown: appendRoughdraftReply(markdown, { ...input, id }),
      result: { id },
    };
  });
}

/**
 * Resolves the thread an item belongs to. Marking only a reply would leave the
 * thread open, so the comment it starts from is the one that's resolved.
 */
export function resolveInMarkdownFile(
  filePath: string,
  input: { targetId: string; summary?: string },
): { id: string } {
  return updateMarkdownFile(filePath, (markdown) => {
    const id = findRoughdraftThreadId(markdown, input.targetId);
    return {
      markdown: markRoughdraftResolved(markdown, {
        targetId: id,
        summary: input.summary,
      }),
      result: { id },
    };
  });
}

/** The feedback an agent still has to act on, in document order. */
export function openMarkdownFeedback(index: RfmReviewIndex): RfmReviewItem[] {
  return index.items.filter((item) => item.status !== "resolved");
}

/** Plain-text rendering of open feedback for terminal output. */
export function formatMarkdownFeedbackForTerminal(
  items: RfmReviewItem[],
): string[] {
  // Further lines of a comment line up under its first.
  const says = (item: RfmReviewItem, text = item.text) =>
    escapeTerminalControls(`    ${item.author ?? "unknown"}: ${text}`).replace(
      /\n(?=.)/g,
      "\n    ",
    );
  return items.flatMap((root) => {
    if (findThreadRoot(root, items) !== root) return [];

    const replies = items.filter(
      (item) => item !== root && findThreadRoot(item, items) === root,
    );
    return [
      escapeTerminalControls(
        `${root.id}  ${describePlace(root)}${root.with ? `, with ${root.with}` : ""}`,
      ),
      says(root, describeSuggestion(root) ?? root.text),
      ...replies.map((reply) => says(reply)),
    ];
  });
}

const MAX_QUOTE_LENGTH = 80;

function describePlace(item: RfmReviewItem): string {
  // An overall comment is only in the YAML and takes up no room in the text.
  if (item.offset === item.endOffset) return "whole document";

  if (!item.anchorText) return `line ${item.line}`;

  const text = item.anchorText.trim().replace(/\s+/g, " ");
  const quote =
    text.length > MAX_QUOTE_LENGTH
      ? `${text.slice(0, MAX_QUOTE_LENGTH - 1)}…`
      : text;
  // Point at the comment only when the code it was on can't be found.
  const place =
    item.anchorLine === null
      ? `no longer in the code; comment on line ${item.line}`
      : `line ${item.anchorLine}`;
  return `"${quote}" (${place})`;
}

function describeSuggestion(item: RfmReviewItem): string | null {
  switch (item.suggestionKind) {
    case "addition":
      return `add "${item.text}"`;
    case "deletion":
      return `delete "${item.text}"`;
    case "substitution":
      return `replace "${item.originalText}" with "${item.replacementText}"`;
    default:
      return null;
  }
}
