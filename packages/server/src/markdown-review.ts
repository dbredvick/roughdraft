import fs from "node:fs";
import {
  appendRoughdraftReply,
  findRoughdraftThreadId,
  markRoughdraftResolved,
  nextRoughdraftCommentId,
} from "@roughdraft/rfm";
import { withFileLock } from "./file-lock.js";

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

/** Reads, changes and writes a Markdown file as one step. */
export function updateMarkdownFile<T>(
  filePath: string,
  update: (markdown: string) => { markdown: string; result: T },
): T {
  return withMarkdownFileLock(filePath, () => {
    const current = fs.readFileSync(filePath, "utf8");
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
