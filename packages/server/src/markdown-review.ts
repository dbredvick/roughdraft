import fs from "node:fs";
import {
  appendRoughdraftReply,
  findRoughdraftThreadId,
  markRoughdraftResolved,
  nextRoughdraftCommentId,
} from "@roughdraft/rfm";

/** Adds a reply to a comment or suggestion in a Markdown file. */
export function replyInMarkdownFile(
  filePath: string,
  input: { parentId: string; message: string; author: string },
): { id: string } {
  const markdown = fs.readFileSync(filePath, "utf8");
  const id = nextRoughdraftCommentId(markdown);
  fs.writeFileSync(filePath, appendRoughdraftReply(markdown, { ...input, id }));
  return { id };
}

/**
 * Resolves the thread an item belongs to. Marking only a reply would leave the
 * thread open, so the comment it starts from is the one that's resolved.
 */
export function resolveInMarkdownFile(
  filePath: string,
  input: { targetId: string; summary?: string },
): { id: string } {
  const markdown = fs.readFileSync(filePath, "utf8");
  const id = findRoughdraftThreadId(markdown, input.targetId);
  fs.writeFileSync(
    filePath,
    markRoughdraftResolved(markdown, { targetId: id, summary: input.summary }),
  );
  return { id };
}
