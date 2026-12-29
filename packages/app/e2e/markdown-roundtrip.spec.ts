import fs from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import {
  appendInCodeEditor,
  codeEditor,
  createMarkdownProject,
  documentSaveStatus,
  logE2eEvent,
  openMarkdownFile,
  readProjectFile,
  removeMarkdownProject,
  richTextEditor,
  selectRichText,
  writeProjectFile,
} from "./helpers";

// Nothing visible marks "autosave decided not to run", so outlast its 500ms delay.
const autosaveSettledMs = 1_500;

function recordFileWrites(page: Page) {
  const writes: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "PUT" &&
      new URL(request.url()).pathname === "/api/markdown-file"
    ) {
      writes.push(request.postData() ?? "");
    }
  });
  return writes;
}

test.describe("markdown round-trips", () => {
  let projectDir: string;

  test.beforeEach(() => {
    projectDir = createMarkdownProject("roundtrip");
  });

  test.afterEach(() => {
    removeMarkdownProject(projectDir);
  });

  test("toggles rich text and code mode without rewriting literal CriticMarkup @smoke", async ({
    page,
  }) => {
    const original = [
      "---",
      "title: Literal CriticMarkup",
      "---",
      "",
      "# Round Trip",
      "",
      "Inline code stays literal: `{==not a comment==}`.",
      "",
      "```md",
      "{>>not review feedback<<}",
      "{++not a suggestion++}",
      "```",
      "",
    ].join("\n");
    const filePath = writeProjectFile(projectDir, "roundtrip.md", original);

    await openMarkdownFile(page, filePath);
    await expect(page.getByTestId("rich-text-editor")).toContainText(
      "Round Trip",
    );

    await page.getByTestId("document-editor-view-toggle").click();
    await expect(codeEditor(page)).toContainText("{>>not review feedback<<}");

    await page.getByTestId("document-editor-view-toggle").click();
    await expect(page.getByTestId("rich-text-editor")).toContainText(
      "Round Trip",
    );
    expect(readProjectFile(projectDir, "roundtrip.md")).toBe(original);

    logE2eEvent("markdown-roundtrip.toggle-preserved", {
      file: "roundtrip.md",
    });
  });

  test("saves code-mode edits to disk while preserving fenced CriticMarkup examples @smoke", async ({
    page,
  }) => {
    const initial = [
      "# Code Save",
      "",
      "```md",
      "{==literal==}{>>example<<}",
      "```",
      "",
    ].join("\n");
    const filePath = writeProjectFile(projectDir, "code-save.md", initial);

    await openMarkdownFile(page, filePath, "code");
    await appendInCodeEditor(page, "\nSaved from Playwright.\n");

    await expect
      .poll(() => readProjectFile(projectDir, "code-save.md"))
      .toContain("Saved from Playwright.");
    expect(readProjectFile(projectDir, "code-save.md")).toContain(
      "{==literal==}{>>example<<}",
    );

    logE2eEvent("markdown-roundtrip.code-save", {
      size: fs.statSync(filePath).size,
    });
  });

  test("initial open shows persistent saved status", async ({ page }) => {
    const filePath = writeProjectFile(
      projectDir,
      "initial-saved.md",
      "# Initial Saved\n\nBody.\n",
    );

    await openMarkdownFile(page, filePath);

    await expect(documentSaveStatus(page)).toHaveAttribute(
      "aria-label",
      "Saved",
    );

    logE2eEvent("markdown-roundtrip.initial-saved", {
      file: "initial-saved.md",
    });
  });

  test("manual save shortcut flushes code-mode edits to disk @smoke", async ({
    page,
  }) => {
    const initial = ["# Manual Save", "", "Initial body.", ""].join("\n");
    const filePath = writeProjectFile(projectDir, "manual-save.md", initial);

    await openMarkdownFile(page, filePath, "code");
    await appendInCodeEditor(page, "\nSaved by shortcut.\n");

    await page.keyboard.press(
      process.platform === "darwin" ? "Meta+S" : "Control+S",
    );

    await expect
      .poll(() => readProjectFile(projectDir, "manual-save.md"))
      .toContain("Saved by shortcut.");
    await expect(documentSaveStatus(page)).toHaveAttribute(
      "aria-label",
      "Saved",
    );

    logE2eEvent("markdown-roundtrip.manual-save-shortcut", {
      file: "manual-save.md",
      size: fs.statSync(filePath).size,
    });
  });

  test("rich-text edits leave resolved feedback resolved on disk @smoke", async ({
    page,
  }) => {
    const details =
      'by="user" at="2026-12-28T10:00:00.000Z" status="resolved" resolved="Now three."';
    const comment = `{==five==}{>>Why?<<}{id="c1" ${details}}`;
    const suggestion = `{++per room++}{id="s1" ${details}}`;
    const filePath = writeProjectFile(
      projectDir,
      "resolved.md",
      `# Limits\n\nCap at ${comment} people ${suggestion}.\n`,
    );

    await openMarkdownFile(page, filePath, "rich-text");
    const editor = richTextEditor(page);
    await editor.getByRole("heading", { name: "Limits" }).click();
    await page.keyboard.press("End");
    await page.keyboard.type(" for rooms");

    await expect
      .poll(() => readProjectFile(projectDir, "resolved.md"))
      .toContain("for rooms");
    expect(readProjectFile(projectDir, "resolved.md")).toContain(
      `Cap at ${comment} people ${suggestion}.`,
    );

    logE2eEvent("markdown-roundtrip.resolved-preserved", {
      file: "resolved.md",
    });
  });

  test("manual save shortcut flushes rich-text edits to disk", async ({
    page,
  }) => {
    const initial = ["# Rich Save", "", "Initial body.", ""].join("\n");
    const filePath = writeProjectFile(projectDir, "rich-save.md", initial);

    await openMarkdownFile(page, filePath, "rich-text");
    const editor = richTextEditor(page);
    await expect(editor).toBeVisible();
    await editor.click();
    await page.keyboard.press(
      process.platform === "darwin" ? "Meta+End" : "Control+End",
    );
    await page.keyboard.type(" Saved by shortcut.");
    await page.keyboard.press(
      process.platform === "darwin" ? "Meta+S" : "Control+S",
    );

    await expect
      .poll(() => readProjectFile(projectDir, "rich-save.md"))
      .toContain("Saved by shortcut.");
    await expect(documentSaveStatus(page)).toHaveAttribute(
      "aria-label",
      "Saved",
    );

    logE2eEvent("markdown-roundtrip.rich-manual-save", {
      file: "rich-save.md",
      size: fs.statSync(filePath).size,
    });
  });

  test("save shortcut prevents browser default in rich-text and code modes", async ({
    page,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "prevent-default.md",
      "# Prevent Default\n\nBody.\n",
    );

    for (const editorMode of ["rich-text", "code"] as const) {
      await openMarkdownFile(page, filePath, editorMode);

      if (editorMode === "code") {
        await codeEditor(page).click();
      } else {
        await richTextEditor(page).click();
      }

      const events = await page.evaluate(() =>
        [
          { metaKey: true, ctrlKey: false },
          { metaKey: false, ctrlKey: true },
        ].map((init) => {
          const event = new KeyboardEvent("keydown", {
            key: "s",
            ...init,
            bubbles: true,
            cancelable: true,
          });
          window.dispatchEvent(event);
          return {
            defaultPrevented: event.defaultPrevented,
            metaKey: event.metaKey,
            ctrlKey: event.ctrlKey,
          };
        }),
      );

      expect(events).toEqual([
        { defaultPrevented: true, metaKey: true, ctrlKey: false },
        { defaultPrevented: true, metaKey: false, ctrlKey: true },
      ]);
      await expect(documentSaveStatus(page)).toHaveAttribute(
        "aria-label",
        "Saved",
      );
    }

    logE2eEvent("markdown-roundtrip.save-default-prevented", {
      file: "prevent-default.md",
    });
  });

  const table = "| Room | Seats |\n| --- | --- |\n| Blue | 4 |\n";
  const untouchedTableFiles = [
    { name: "no comments", content: `# T\n\nHi.\n\n${table}` },
    {
      name: "an inline comment",
      content: `# T\n\n{==Hi.==}{>>Why?<<}{id="c1" by="user" at="2026-12-28T10:00:00.000Z"}\n\n${table}`,
    },
    {
      name: "a comment in YAML endmatter",
      content: `# T\n\n{==Hi.==}{>>Why?<<}{#c1}\n\n${table}\n---\ncomments:\n  c1:\n    by: user\n    at: "2026-12-28T10:00:00.000Z"\n`,
    },
    {
      name: "a whole-document comment in YAML endmatter",
      content: `# T\n\nHi.\n\n${table}\n---\ncomments:\n  c1:\n    body: Looks good.\n    by: user\n    at: "2026-12-28T10:00:00.000Z"\n`,
    },
  ];

  for (const { name, content } of untouchedTableFiles) {
    test(`reading a file with a table and ${name} never writes it @smoke`, async ({
      page,
    }) => {
      const filePath = writeProjectFile(projectDir, "table.md", content);
      const writes = recordFileWrites(page);

      await openMarkdownFile(page, filePath, "rich-text");
      await expect(richTextEditor(page).getByRole("table")).toContainText(
        "Blue",
      );
      await page.waitForTimeout(autosaveSettledMs);

      expect
        .soft(readProjectFile(projectDir, "table.md"), "file on disk")
        .toBe(content);
      expect(writes, "PUT /api/markdown-file requests").toEqual([]);

      logE2eEvent("markdown-roundtrip.table-untouched", { name });
    });
  }

  const pipeTables = [
    { name: "an escaped pipe", cell: "a \\| b", shown: "a | b" },
    { name: "a pipe in a code span", cell: "`x | y`", shown: "x | y" },
  ];

  for (const { name, cell, shown } of pipeTables) {
    test(`shows a table with ${name} and its comments without writing it @smoke`, async ({
      page,
    }) => {
      const content = `Before.\n\n| Choice | Day |\n| --- | --- |\n| ${cell} | {==Friday==}{>>Which one?<<}{id="c1" by="user" at="2026-12-28T10:00:00.000Z"} |\n\nAfter.\n`;
      const filePath = writeProjectFile(projectDir, "pipes.md", content);
      const writes = recordFileWrites(page);

      await openMarkdownFile(page, filePath, "rich-text");
      const editor = richTextEditor(page);
      await expect(editor.getByText("After.")).toBeVisible();
      await expect(editor.getByRole("table")).toBeVisible();
      await expect(
        editor.getByRole("cell", { name: shown, exact: true }),
      ).toBeVisible();
      await expect(
        editor.getByRole("cell", { name: "Friday", exact: true }),
      ).toBeVisible();
      await expect(page.getByTestId("document-review-rail")).toContainText(
        "Which one?",
      );
      await page.waitForTimeout(autosaveSettledMs);

      expect(writes, "PUT /api/markdown-file requests").toEqual([]);
      expect(readProjectFile(projectDir, "pipes.md")).toBe(content);

      logE2eEvent("markdown-roundtrip.pipe-table-shown", { name });
    });
  }

  test("shows details, HTML comments and indented text after a list without writing them @smoke", async ({
    page,
  }) => {
    const content = [
      "Before.",
      "",
      "<details>",
      "<summary>Budget notes</summary>",
      "",
      "Lunch costs forty dollars.",
      "",
      "</details>",
      "",
      "Between one.",
      "",
      "<!-- Ask Sam about parking -->",
      "",
      "Between two.",
      "",
      "- Book the room",
      "",
      "    Bring the projector.",
      "    Bring the cables.",
      "",
      "After.",
      "",
    ].join("\n");
    const filePath = writeProjectFile(projectDir, "raw-blocks.md", content);
    const writes = recordFileWrites(page);

    await openMarkdownFile(page, filePath, "rich-text");
    const editor = richTextEditor(page);
    await expect(editor.getByText("After.")).toBeVisible();
    // The whole document renders at once, so report every missing part.
    for (const text of [
      "Budget notes",
      "Lunch costs forty dollars.",
      "Ask Sam about parking",
      "Book the room",
      "Bring the projector.",
      "Bring the cables.",
    ]) {
      await expect
        .soft(editor.getByText(text), text)
        .toBeVisible({ timeout: 2_000 });
    }
    const details = editor.getByText("Budget notes");
    expect(await details.innerText()).toBe(
      "<details>\n<summary>Budget notes</summary>\n\nLunch costs forty dollars.\n\n</details>",
    );

    // Comments attach to text, so a selected block must not offer one.
    await selectRichText(page, "Between one.");
    const commentAction = page.getByTestId("selection-menu-action-comment");
    await expect(commentAction).toBeVisible();
    await details.click();
    await expect(commentAction).toBeHidden();
    await page.waitForTimeout(autosaveSettledMs);

    expect(writes, "PUT /api/markdown-file requests").toEqual([]);
    expect(readProjectFile(projectDir, "raw-blocks.md")).toBe(content);

    logE2eEvent("markdown-roundtrip.raw-blocks-shown", {
      file: "raw-blocks.md",
    });
  });

  test("clicking around in a file that ends with a list never writes it", async ({
    page,
  }) => {
    const content = "# T\n\nHi.\n\n* One\n* Two\n";
    const filePath = writeProjectFile(projectDir, "list.md", content);
    const writes = recordFileWrites(page);

    await openMarkdownFile(page, filePath, "rich-text");
    await richTextEditor(page).getByText("One").click();
    await page.waitForTimeout(autosaveSettledMs);

    expect(writes, "PUT /api/markdown-file requests").toEqual([]);
    expect(readProjectFile(projectDir, "list.md")).toBe(content);
  });

  test("links on code and images open, and survive edits beside them @smoke", async ({
    page,
  }) => {
    const code = "[`pnpm test`](https://example.com/test)";
    const badge = "[![Badge](./badge.svg)](https://example.com/badge)";
    writeProjectFile(
      projectDir,
      "badge.svg",
      '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="20"><rect width="80" height="20"/></svg>',
    );
    const filePath = writeProjectFile(
      projectDir,
      "links.md",
      `Ship ${code} and **\`x\`**.\n\nSee ${badge} today.\n`,
    );

    await openMarkdownFile(page, filePath, "rich-text");
    const editor = richTextEditor(page);
    const address = page.getByTestId("link-url-input");

    await editor.getByRole("link", { name: "pnpm test" }).click();
    await expect(address).toHaveValue("https://example.com/test");
    await editor.getByRole("img", { name: "Badge" }).click();
    await expect(address).toHaveValue("https://example.com/badge");
    // It closes a frame later if the editor loses track of the link.
    await page.waitForTimeout(300);
    await expect(address).toBeVisible();
    await page.keyboard.press("Escape");

    // Documents open in suggesting mode.
    await selectRichText(page, "Ship");
    await page.keyboard.type("Send");
    await editor.getByRole("img", { name: "Badge" }).click();
    await expect(address).toHaveValue("https://example.com/badge");
    // Deleting a word back from the image takes the image and nothing else.
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Alt+Backspace");
    await expect(page.getByTestId("document-review-rail")).toContainText(
      'Delete: "Badge"',
    );

    const details = String.raw`\{id="s\d" by="user" at="[^"]+"\}`;
    await expect
      .poll(() =>
        readProjectFile(projectDir, "links.md").replace(
          new RegExp(details, "g"),
          "",
        ),
      )
      .toBe(
        `{~~Ship~>Send~~} ${code} and **\`x\`**.\n\nSee {--${badge}--} today.\n`,
      );
  });

  test("cutting and pasting a linked badge moves it with both addresses @smoke", async ({
    page,
  }) => {
    const badge = "[![Badge](./badge.svg)](https://example.com/badge)";
    writeProjectFile(
      projectDir,
      "badge.svg",
      '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="20"><rect width="80" height="20"/></svg>',
    );
    const filePath = writeProjectFile(
      projectDir,
      "cut.md",
      `See ${badge} today.\n\nMoved: \n`,
    );
    const saved = () =>
      readProjectFile(projectDir, "cut.md").replace(
        /\{id="s\d" by="user" at="[^"]+"\}/g,
        "",
      );

    await openMarkdownFile(page, filePath, "rich-text");
    const editor = richTextEditor(page);
    await editor.getByRole("img", { name: "Badge" }).click();
    await page.keyboard.press("ControlOrMeta+x");
    await expect.poll(saved).toContain(`See {--${badge}--} today.`);

    await editor.getByText("Moved:").click();
    await page.keyboard.press("End");
    await page.keyboard.press("ControlOrMeta+v");
    await expect
      .poll(saved)
      .toBe(`See {--${badge}--} today.\n\nMoved:{++${badge}++}\n`);
  });

  for (const { name, anchor, selected } of [
    { name: "text", anchor: "the words", selected: "the words" },
    { name: "an image", anchor: "![Logo](./l.svg)", selected: "[Logo]" },
    {
      name: "an image and text",
      anchor: "![Logo](./l.svg) and words",
      selected: "[Logo] and words",
    },
  ]) {
    test(`opening a comment on ${name} selects all it covers`, async ({
      page,
    }) => {
      const filePath = writeProjectFile(
        projectDir,
        "focus.md",
        `See {==${anchor}==}{>>Which one?<<}{id="c1" by="user" at="2026-12-28T10:00:00.000Z"} here.\n`,
      );

      await openMarkdownFile(page, filePath, "rich-text");
      await page.getByTestId("comment-thread-c1").click();

      await expect
        .poll(() =>
          page.evaluate(() => {
            const range = window.getSelection()?.getRangeAt(0);
            const content = document.createElement("div");
            if (range) content.append(range.cloneContents());
            content.querySelector('img[alt="Logo"]')?.replaceWith("[Logo]");
            return content.textContent;
          }),
        )
        .toBe(selected);
    });
  }

  test("comments on linked code and removes them again @smoke", async ({
    page,
  }) => {
    const content = "Run [`pnpm test`](https://example.com/test) first.\n";
    const filePath = writeProjectFile(projectDir, "comment-code.md", content);

    await openMarkdownFile(page, filePath, "rich-text");
    await selectRichText(page, "pnpm test");
    await page.getByTestId("selection-menu-action-comment").click();
    await page.getByTestId("comment-rail-c1-editor").fill("Which suite?");
    await page.getByTestId("comment-rail-c1-action-save").click();

    await expect
      .poll(() => readProjectFile(projectDir, "comment-code.md"))
      .toMatch(
        /^Run \{==\[`pnpm test`\]\(https:\/\/example\.com\/test\)==\}\{>>Which suite\?<<\}\{id="c1"[^}]*\} first\.\n$/,
      );

    await page.getByTestId("comment-rail-c1-action-delete").click();
    await expect
      .poll(() => readProjectFile(projectDir, "comment-code.md"))
      .toBe(content);
  });

  test("editing a table cell in rich text saves to disk @smoke", async ({
    page,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "table-edit.md",
      `# T\n\nHi.\n\n${table}`,
    );

    await openMarkdownFile(page, filePath, "rich-text");
    await richTextEditor(page).getByRole("cell", { name: "Blue" }).click();
    await page.keyboard.press("End");
    await page.keyboard.type(" wing");

    // Documents open in suggesting mode, so typing lands as an insertion.
    await expect
      .poll(() => readProjectFile(projectDir, "table-edit.md"))
      .toMatch(/^\| Blue \{\+\+wing\+\+\}\{[^}]*\} \| 4 +\|$/m);
    expect(readProjectFile(projectDir, "table-edit.md")).toContain(
      "# T\n\nHi.\n\n| Room | Seats |\n| --- | --- |\n",
    );

    logE2eEvent("markdown-roundtrip.table-edit", { file: "table-edit.md" });
  });
});
