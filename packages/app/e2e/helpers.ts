import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";
import { expect } from "@playwright/test";

export function createMarkdownProject(label: string) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `roughdraft-${label}-`));
}

export function removeMarkdownProject(projectDir: string) {
  fs.rmSync(projectDir, { recursive: true, force: true });
}

export function writeProjectFile(
  projectDir: string,
  relativePath: string,
  content: string | Buffer,
) {
  const absolutePath = path.join(projectDir, relativePath);
  fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
  fs.writeFileSync(absolutePath, content);
  return absolutePath;
}

export function readProjectFile(projectDir: string, relativePath: string) {
  return fs.readFileSync(path.join(projectDir, relativePath), "utf8");
}

export async function openMarkdownFile(
  page: Page,
  absolutePath: string,
  editor?: "rich-text" | "code",
) {
  const params = new URLSearchParams({ path: absolutePath });
  if (editor) params.set("editor", editor);

  await page.goto(`/?${params.toString()}`);
}

export function codeEditor(page: Page) {
  return page.getByTestId("markdown-code-editor").locator(".cm-content");
}

export function richTextEditor(page: Page) {
  return page.getByTestId("rich-text-editor").locator(".ProseMirror");
}

export function documentSaveStatus(page: Page) {
  return page.getByTestId("document-save-status");
}

export function fileConflictNotice(page: Page) {
  return page.getByTestId("file-conflict-notice");
}

export async function overwriteDiskFile(page: Page) {
  await page.getByTestId("file-conflict-action-overwrite").click();
  await page.getByTestId("overwrite-confirm-overwrite").click();
}

export async function appendInCodeEditor(page: Page, text: string) {
  const editor = codeEditor(page);
  await expect(editor).toBeVisible();
  await editor.click();
  await page.keyboard.press(
    process.platform === "darwin" ? "Meta+End" : "Control+End",
  );
  await page.keyboard.type(text);
}

/** Selects `text`, or everything from it through `endText` further on. */
export async function selectRichText(page: Page, text: string, endText = text) {
  await richTextEditor(page).focus();
  return richTextPoint(page, text, { endText, select: true });
}

// Measuring a drop target must not move the selection or its floating menu.
export function richTextPoint(
  page: Page,
  text: string,
  { endText = text, select = false } = {},
) {
  return richTextEditor(page).evaluate(
    (editor, { startText, endText, select }) => {
      const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      // A word can run through several text nodes, such as `<b>o</b>ne`.
      const start = editor.textContent.indexOf(startText);
      const end = editor.textContent.indexOf(endText, start) + endText.length;
      if (start < 0 || end < endText.length) {
        throw new Error(
          `Could not find text "${start < 0 ? startText : endText}"`,
        );
      }
      let offset = 0;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const next = offset + (node.textContent?.length ?? 0);
        if (offset <= start && start < next)
          range.setStart(node, start - offset);
        if (end <= next) {
          range.setEnd(node, end - offset);
          if (select) {
            const selection = window.getSelection();
            selection?.removeAllRanges();
            selection?.addRange(range);
            document.dispatchEvent(
              new Event("selectionchange", { bubbles: true }),
            );
          }
          const rect = range.getBoundingClientRect();
          return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
        }
        offset = next;
      }
      throw new Error("The editor has no text");
    },
    { startText: text, endText, select },
  );
}

export function logE2eEvent(event: string, data: Record<string, unknown> = {}) {
  const file = process.env.THOUGHTFUL_SLOG_FILE;
  if (!file) return;

  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(
    file,
    `${JSON.stringify({
      ts: new Date().toISOString(),
      runId: process.env.THOUGHTFUL_SLOG_RUN_ID ?? "manual",
      source: "packages/app/e2e",
      event,
      data,
    })}\n`,
  );
}

/** Leaves the page unaware of changes made elsewhere, like a tab that lost its connection. */
export async function muteLiveEvents(page: Page) {
  await page.routeWebSocket(
    /\/api\/(markdown-file|html-artifact)\/events/,
    () => {
      // Connected as far as the page can tell, but nothing ever arrives.
    },
  );
}
