import fs from "node:fs";
import { expect, type Page, type Route, test } from "@playwright/test";
import {
  appendInCodeEditor,
  codeEditor,
  createMarkdownProject,
  documentSaveStatus,
  logE2eEvent,
  muteLiveEvents,
  openMarkdownFile,
  overwriteDiskFile,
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

  for (const kind of ["comment", "reply", "suggestion"]) {
    test(`asks for a half-written ${kind} to be finished before showing the source @smoke`, async ({
      page,
    }) => {
      const filePath = writeProjectFile(
        projectDir,
        `switch-${kind}.md`,
        "# Plan\n\n{==Ship it==}{>>Too soon?<<}{#c1} on Friday.\n",
      );
      await openMarkdownFile(page, filePath);
      const rail = page.getByTestId("document-review-rail");
      if (kind === "reply") {
        await richTextEditor(page).getByText("Ship it").click();
        await rail.getByTestId("comment-rail-c1-action-reply").click();
      } else {
        const { x, y } = await selectRichText(page, "Friday");
        await page.mouse.click(x, y, { button: "right" });
        await page
          .getByTestId(
            `editor-context-menu-action-${kind === "comment" ? "add-comment" : "suggest-replacement"}`,
          )
          .click();
      }
      const box = rail.getByRole("textbox");
      await box.fill("Monday");

      const toggle = page.getByTestId("document-editor-view-toggle");
      await toggle.click();
      const notice = page.getByTestId("view-switch-blocked");
      await expect(notice).toContainText(`Finish your ${kind} first`);
      await expect(codeEditor(page)).toHaveCount(0);
      await page.getByTestId("view-switch-blocked-back").click();
      await expect(notice).toHaveCount(0);
      await expect(box).toBeFocused();
      await expect(box).toHaveValue("Monday");

      await page.keyboard.press("ControlOrMeta+Enter");
      await expect(box).toHaveCount(0);
      await toggle.click();
      await expect(codeEditor(page)).toContainText("Monday");
    });
  }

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

  test("keeps literal tags, stars and encoded spaces through a rich-text edit and reopen", async ({
    page,
  }) => {
    const source = "Ship \\<kbd> &lt;b&gt; &#32; \\*now\\*&#x20;\n";
    const filePath = writeProjectFile(projectDir, "escapes.md", source);
    const editor = richTextEditor(page);
    await openMarkdownFile(page, filePath, "rich-text");
    // toHaveText normalizes the spaces we want to check.
    await expect(editor).toHaveJSProperty(
      "textContent",
      "Ship <kbd> <b>   *now* ",
    );
    await selectRichText(page, "Ship");
    await page.keyboard.type("Send");
    await page.getByTestId("comment-rail-s1-action-accept").click();

    await expect
      .poll(() => readProjectFile(projectDir, "escapes.md"))
      .toBe(source.replace("Ship", "Send"));
    await page.reload();
    await expect(editor).toHaveJSProperty(
      "textContent",
      "Send <kbd> <b>   *now* ",
    );

    logE2eEvent("markdown-roundtrip.escapes-preserved");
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

  test("switching straight to code view includes the pending suggestion", async ({
    page,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "switch.md",
      "# Plan\n\n* Keep this bullet\n",
    );
    await openMarkdownFile(page, filePath, "rich-text");
    await richTextEditor(page).getByRole("heading").click();
    await page.keyboard.press("End");
    await page.keyboard.type("draft");
    await page.getByTestId("document-editor-view-toggle").click();

    await expect(codeEditor(page)).toContainText("{++draft++}");
    await expect(codeEditor(page)).toContainText("* Keep this bullet");
    await expect
      .poll(() => readProjectFile(projectDir, "switch.md"))
      .toContain("{++draft++}");
  });

  test("leaving the page flushes a pending rich-text edit", async ({
    page,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "leave.md",
      "# Plan\n\nKeep this paragraph.\n",
    );
    await openMarkdownFile(page, filePath, "rich-text");
    await richTextEditor(page).getByRole("heading").click();
    await page.keyboard.press("End");
    await page.keyboard.type("draft");
    page.once("dialog", (dialog) => dialog.accept());
    await page.goto("about:blank");

    await expect
      .poll(() => readProjectFile(projectDir, "leave.md"))
      .toContain("{++draft++}");
  });

  async function queueSuggestionBehindSave(page: Page) {
    const filePath = writeProjectFile(projectDir, "queued.md", "# Plan\n");
    await muteLiveEvents(page);
    await page.clock.install();
    await openMarkdownFile(page, filePath, "rich-text");
    await richTextEditor(page).getByRole("heading").click();
    await page.keyboard.press("End");

    const writes = recordFileWrites(page);
    let holdSave!: (route: Route) => void;
    const firstSave = new Promise<Route>((resolve) => {
      holdSave = resolve;
    });
    let held = false;
    await page.route("**/api/markdown-file?**", (route) => {
      if (held) return route.continue();
      held = true;
      holdSave(route);
    });
    await page.keyboard.type("first");
    await page.clock.fastForward(autosaveSettledMs);
    const route = await firstSave;
    expect(route.request().method()).toBe("PUT");
    // Let the second autosave fire while the first PUT is still outstanding.
    await page.keyboard.type("last");
    await page.clock.fastForward(autosaveSettledMs);
    logE2eEvent("markdown-roundtrip.queued-suggestion", {
      writes: writes.length,
      firstWriteHasLast: writes[0]?.includes("last"),
    });
    return { route, filePath, writes };
  }

  test("autosaves a queued suggestion after a transient write failure", async ({
    page,
  }) => {
    const { route } = await queueSuggestionBehindSave(page);
    await route.fulfill({ status: 503 });

    await expect
      .poll(() => readProjectFile(projectDir, "queued.md"))
      .toContain("{++firstlast++}");
    await expect(documentSaveStatus(page)).toHaveAccessibleName("Saved");
  });

  test("keeps the queued suggestion for explicit overwrite on conflict", async ({
    page,
  }) => {
    const { route, writes } = await queueSuggestionBehindSave(page);
    writeProjectFile(projectDir, "queued.md", "# External\n");
    await route.continue();
    await expect(documentSaveStatus(page)).toHaveAccessibleName(
      "Save conflict",
    );
    await page.clock.fastForward(autosaveSettledMs);
    expect(writes).toHaveLength(1);
    expect(readProjectFile(projectDir, "queued.md")).toBe("# External\n");

    await overwriteDiskFile(page);
    await expect
      .poll(() => readProjectFile(projectDir, "queued.md"))
      .toContain("{++firstlast++}");
  });

  test("offers the queued suggestion after closing during a write", async ({
    page,
    context,
  }) => {
    const { filePath } = await queueSuggestionBehindSave(page);
    // Navigate away before closing the tab. This cancels the intercepted
    // PUT instead of letting Chromium release it to the API on teardown.
    page.once("dialog", (dialog) => dialog.accept());
    await page.goto("about:blank");
    await page.close();

    const reopened = await context.newPage();
    await openMarkdownFile(reopened, filePath, "rich-text");
    const restore = reopened.getByTestId("draft-recovery-restore");
    await expect(restore).toBeFocused();
    expect(readProjectFile(projectDir, "queued.md")).toBe("# Plan\n");
    await restore.click();
    await expect
      .poll(() => readProjectFile(projectDir, "queued.md"))
      .toContain("{++firstlast++}");
    await expect(documentSaveStatus(reopened)).toHaveAccessibleName("Saved");
    // A later disk change must not bring back the acknowledged draft.
    writeProjectFile(projectDir, "queued.md", "# Later version\n");
    await reopened.reload();
    await expect(richTextEditor(reopened)).toContainText("Later version");
    await expect(restore).toBeHidden();
  });

  test("keeps a recovered draft when the file changes just before restore", async ({
    page,
    context,
  }) => {
    const original = "# Plan\n\nShip Friday.\n\nThen rest.\n";
    const filePath = writeProjectFile(projectDir, "draft.md", original);
    await openMarkdownFile(page, filePath, "code");
    await expect(codeEditor(page)).toContainText("Friday");
    await page.route("**/api/markdown-file?**", (route) => route.abort());
    await codeEditor(page).click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.insertText(original.replace("Friday", "Monday"));
    await expect(documentSaveStatus(page)).toHaveAccessibleName("Save failed");
    page.once("dialog", (dialog) => dialog.accept());
    await page.goto("about:blank");
    await page.close();

    const reopened = await context.newPage();
    await muteLiveEvents(reopened);
    await openMarkdownFile(reopened, filePath, "rich-text");
    const restore = reopened.getByTestId("draft-recovery-restore");
    await expect(restore).toBeVisible();
    const disk = original.replace("rest", "celebrate");
    fs.writeFileSync(filePath, disk);
    await restore.click();

    await expect(documentSaveStatus(reopened)).toHaveAccessibleName(
      "Save conflict",
    );
    await expect(richTextEditor(reopened)).toContainText("Ship Monday.");
    expect(readProjectFile(projectDir, "draft.md")).toBe(disk);
  });

  test("an older acknowledgement leaves the queued suggestion recoverable without replacing the changed file", async ({
    page,
    context,
  }) => {
    const { route, filePath } = await queueSuggestionBehindSave(page);
    // Allow the first PUT to finish after the exit snapshot, then lose the second.
    await page.evaluate(() =>
      window.dispatchEvent(new PageTransitionEvent("pagehide")),
    );
    await page.route("**/api/markdown-file?**", (next) => next.abort());
    await route.continue();
    await expect(documentSaveStatus(page)).toHaveAccessibleName("Save failed");
    expect(readProjectFile(projectDir, "queued.md")).toContain("{++first++}");
    // Read the snapshot before another exit event can refresh it.
    writeProjectFile(projectDir, "queued.md", "# External\n");
    const reopened = await context.newPage();
    await openMarkdownFile(reopened, filePath, "rich-text");
    await reopened.getByTestId("draft-recovery-restore").click();
    await expect(richTextEditor(reopened)).toContainText("firstlast");
    await expect(documentSaveStatus(reopened)).toHaveAccessibleName(
      "Autosave paused",
    );
    expect(readProjectFile(projectDir, "queued.md")).toBe("# External\n");
    await reopened.getByTestId("file-conflict-action-reload").click();
    await expect(documentSaveStatus(reopened)).toHaveAccessibleName("Saved");
    await reopened.reload();
    await expect(richTextEditor(reopened)).toContainText("External");
    await expect(reopened.getByTestId("draft-recovery-restore")).toBeHidden();
  });

  test("offers the unsaved edits of each closed tab, and not one that was undone", async ({
    page,
    context,
  }) => {
    const filePath = writeProjectFile(projectDir, "tabs.md", "# Plan\n");
    const tabs: Page[] = [];
    for (const _ of ["first", "second", "undone"]) {
      const tab = await context.newPage();
      await openMarkdownFile(tab, filePath, "code");
      await expect(codeEditor(tab)).toContainText("Plan");
      await tab.route("**/api/markdown-file?**", (route) => route.abort());
      tabs.push(tab);
    }
    for (const [index, words] of ["first", "second", "undone"].entries()) {
      const tab = tabs[index];
      await tab.bringToFront();
      await appendInCodeEditor(tab, words);
      await expect(documentSaveStatus(tab)).toHaveAccessibleName("Save failed");
      if (words === "undone") {
        await tab.evaluate(() =>
          window.dispatchEvent(new PageTransitionEvent("pagehide")),
        );
        await tab.keyboard.press("ControlOrMeta+z");
        await expect(codeEditor(tab)).not.toContainText("undone");
        await expect(documentSaveStatus(tab)).toHaveAccessibleName("Saved");
      }
      tab.on("dialog", (dialog) => dialog.accept());
      await tab.goto("about:blank");
      await tab.close();
    }

    await openMarkdownFile(page, filePath, "code");
    const dialog = page.getByTestId("draft-recovery");
    await expect(dialog).toContainText("the newest of 2 drafts");
    await page.getByTestId("draft-recovery-discard").click();
    await expect(dialog).not.toContainText("the newest of");
    await page.getByTestId("draft-recovery-restore").click();
    await expect
      .poll(() => readProjectFile(projectDir, "tabs.md"))
      .toContain("first");
    await page.reload();
    await expect(codeEditor(page)).toContainText("first");
    await expect(page.getByTestId("draft-recovery-restore")).toBeHidden();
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

  test("shows HTML comments and indented text after a list without writing them @smoke", async ({
    page,
  }) => {
    const content = [
      "Before.",
      "",
      "<!-- Ask Sam about parking -->",
      "",
      "Between.",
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
      "Ask Sam about parking",
      "Book the room",
      "Bring the projector.",
      "Bring the cables.",
    ]) {
      await expect
        .soft(editor.getByText(text), text)
        .toBeVisible({ timeout: 2_000 });
    }
    const htmlComment = editor.getByText("Ask Sam about parking");
    expect(await htmlComment.innerText()).toBe(
      "<!-- Ask Sam about parking -->",
    );

    // Comments attach to text, so a selected block must not offer one.
    await selectRichText(page, "Between.");
    const commentAction = page.getByTestId("selection-menu-action-comment");
    await expect(commentAction).toBeVisible();
    await htmlComment.click();
    await expect(commentAction).toBeHidden();
    await page.waitForTimeout(autosaveSettledMs);

    expect(writes, "PUT /api/markdown-file requests").toEqual([]);
    expect(readProjectFile(projectDir, "raw-blocks.md")).toBe(content);

    logE2eEvent("markdown-roundtrip.raw-blocks-shown", {
      file: "raw-blocks.md",
    });
  });

  test("changes nothing around a new paragraph and a comment @smoke", async ({
    page,
  }) => {
    const original = [
      "# Release",
      "",
      "Read the [runbook](runbook.md) first, it is wrapped",
      "by hand.",
      "",
      "#### Owners",
      "",
      "| Step  | Owner |",
      "|-------|-------|",
      "| Build | Drew  |",
      "",
      "* Ship on Friday",
      "* Tell __everyone__",
      "",
    ].join("\n");
    const filePath = writeProjectFile(projectDir, "release.md", original);
    const read = () => readProjectFile(projectDir, "release.md");

    await openMarkdownFile(page, filePath, "rich-text");
    const editor = richTextEditor(page);
    await expect(
      editor.getByRole("heading", { name: "Owners", level: 4 }),
    ).toBeVisible();
    await page.getByTestId("document-mode-trigger").click();
    await page.getByTestId("document-mode-option-editing").click();

    await selectRichText(page, "hand.");
    await page.keyboard.type("hand.");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Then tag it.");
    const edited = original.replace("by hand.\n", "by hand.\n\nThen tag it.\n");
    await expect.poll(read).toBe(edited);

    await selectRichText(page, "Friday");
    await page.getByTestId("selection-menu-action-comment").click();
    await page.getByTestId("comment-rail-c1-editor").fill("Why Friday?");
    await page.getByTestId("comment-rail-c1-action-save").click();
    await expect.poll(read).toContain("{==Friday==}{>>Why Friday?<<}");
    logE2eEvent("markdown-roundtrip.new-paragraph", { saved: read() });
    expect(
      read().replace(
        /\{==(Friday)==\}\{>>Why Friday\?<<\}\{id="c1"[^}]*\}/,
        "$1",
      ),
    ).toBe(edited);
  });

  test("keeps an HTML comment and tags in the middle of a line when another word is edited @smoke", async ({
    page,
  }) => {
    const content =
      'Before.\n\nShip it <!-- ask Sam --> on <kbd>Friday</kbd> <b class="keep">**noon**</b>.\n\nAfter.\n';
    const filePath = writeProjectFile(projectDir, "inline-html.md", content);

    await openMarkdownFile(page, filePath, "rich-text");
    const editor = richTextEditor(page);
    await expect(editor.getByText("Ship it")).toBeVisible();
    // Soft, so a hidden comment does not mask what the save does to the file.
    await expect
      .soft(editor.getByText("<!-- ask Sam -->"), "comment in the editor")
      .toBeVisible({ timeout: 2_000 });

    // Editing mode saves the plain word, so the whole file can be compared.
    await page.getByTestId("document-mode-trigger").click();
    await page.getByTestId("document-mode-option-editing").click();
    await selectRichText(page, "Ship");
    await page.keyboard.type("Send");

    await expect
      .poll(() => readProjectFile(projectDir, "inline-html.md"))
      .toContain("Send it");
    expect(readProjectFile(projectDir, "inline-html.md"), "file on disk").toBe(
      content.replace("Ship it", "Send it"),
    );

    logE2eEvent("markdown-roundtrip.inline-html-preserved", {
      file: "inline-html.md",
    });
  });

  test("takes a comment and a suggested deletion on an HTML comment in a line @smoke", async ({
    page,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "inline-feedback.md",
      "Ship it <!-- ask Sam --> on Friday.\n\nLast line <!-- remove me -->\n",
    );

    await openMarkdownFile(page, filePath, "rich-text");
    const editor = richTextEditor(page);
    await editor.getByText("<!-- ask Sam -->").click();
    await page.getByTestId("selection-menu-action-comment").click();
    await page.getByTestId("comment-rail-c1-editor").fill("Did Sam answer?");
    await page.getByTestId("comment-rail-c1-action-save").click();
    await expect
      .poll(() => readProjectFile(projectDir, "inline-feedback.md"))
      .toContain("Ship it {==<!-- ask Sam -->==}{>>Did Sam answer?<<}");

    await editor.getByText("<!-- remove me -->").click();
    await page.keyboard.press("Backspace");
    await expect
      .poll(() => readProjectFile(projectDir, "inline-feedback.md"))
      .toContain("Last line {--<!-- remove me -->--}");
    await expect(page.getByTestId("document-review-rail")).toContainText(
      "<!-- remove me -->",
    );

    logE2eEvent("markdown-roundtrip.inline-html-feedback", {
      file: "inline-feedback.md",
    });
  });

  for (const element of [
    '<b id="tag">one <!-- ask Sam --> two</b>',
    '<a href="my file.md">one <!-- ask Sam --> two</a>',
  ]) {
    test(`keeps one element when reviewing part of ${element} @smoke`, async ({
      page,
    }) => {
      const original = `Ship ${element}.\n`;
      const file = writeProjectFile(projectDir, "review.md", original);
      const read = () => readProjectFile(projectDir, "review.md");
      const editor = richTextEditor(page);
      const html = "<!-- ask Sam -->";

      await openMarkdownFile(page, file, "rich-text");
      await editor.getByText(html).click();
      await page.keyboard.press("Backspace");
      await expect.poll(read).toContain("{--");
      logE2eEvent("markdown-roundtrip.html-deletion", { saved: read() });
      expect(read().replace(/\{id="s1"[^}]*\}/, "")).toBe(
        original.replace(html, `{--${html}--}`),
      );

      await page.reload();
      await expect(editor).toHaveText(`Ship one ${html} two.`);
      await page.getByTestId("comment-rail-s1-action-reject").click();
      await expect.poll(read).toBe(original);

      await selectRichText(page, "one");
      await page.getByTestId("selection-menu-action-comment").click();
      await page.getByTestId("comment-rail-c1-editor").fill("Why?");
      await page.getByTestId("comment-rail-c1-action-save").click();
      await expect.poll(read).toContain("{>>Why?<<}");
      expect(read().replace(/\{id="c1"[^}]*\}/, "")).toBe(
        original.replace("one", "{==one==}{>>Why?<<}"),
      );

      await page.reload();
      await page.getByTestId("comment-thread-c1").click();
      await page.getByTestId("comment-rail-c1-action-delete").click();
      await expect.poll(read).toBe(original);
      logE2eEvent("markdown-roundtrip.html-restored", { element });
    });
  }

  test("keeps one thread across the end of an HTML tag @smoke", async ({
    page,
  }) => {
    const original =
      'Ship <b id="tag">one two</b> now. <code>x ~&gt; y</code>\n';
    const file = writeProjectFile(projectDir, "review.md", original);
    const read = () => readProjectFile(projectDir, "review.md");
    const editor = richTextEditor(page);
    await openMarkdownFile(page, file, "rich-text");
    await expect(editor).toHaveText("Ship one two now. x ~> y");
    await selectRichText(page, "two now");
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(
      "two now",
    );
    await page.getByTestId("selection-menu-action-comment").click();
    await page.getByTestId("comment-rail-c1-editor").fill("Why?");
    await page.getByTestId("comment-rail-c1-action-save").click();
    await expect.poll(read).toContain("{>>Why?<<}");
    logE2eEvent("markdown-roundtrip.crossing-saved", { saved: read() });
    expect(read().replace(/\{id="c1"[^}]*\}/, "")).toBe(
      original.replace("two</b> now", "{==two==}{>>Why?<<}</b>{== now==}{#c1}"),
    );
    await page.reload();
    await expect(editor).toHaveText("Ship one two now. x ~> y");
    await expect(page.getByTestId("comment-thread-c1")).toHaveCount(1);
    await page.getByTestId("comment-thread-c1").click();
    await page.getByTestId("comment-rail-c1-action-delete").click();
    await expect.poll(read).not.toContain("{>>Why?<<}");
    logE2eEvent("markdown-roundtrip.crossing-deleted", { saved: read() });
    expect(read()).toBe(original);
  });

  for (const method of ["typed", "pasted", "right-click Paste"]) {
    test(`keeps a ${method} replacement inside its HTML link`, async ({
      page,
    }) => {
      const original = 'Ship <a href="my file.md">one more day</a>.\n';
      const file = writeProjectFile(projectDir, "replace.md", original);
      const read = () => readProjectFile(projectDir, "replace.md");
      await openMarkdownFile(page, file, "rich-text");
      await expect(richTextEditor(page)).toContainText("one more day");
      const { x, y } = await selectRichText(page, "day");
      if (method === "typed") {
        await page.keyboard.type("week");
      } else if (method === "right-click Paste") {
        await page.evaluate(() => {
          navigator.clipboard.readText = async () => "week";
        });
        await page.mouse.click(x, y, { button: "right" });
        await page.getByTestId("editor-context-menu-action-paste").click();
      } else {
        await richTextEditor(page).evaluate((editor) => {
          const clipboardData = new DataTransfer();
          clipboardData.setData("text/plain", "week");
          editor.dispatchEvent(
            new ClipboardEvent("paste", {
              clipboardData,
              bubbles: true,
              cancelable: true,
            }),
          );
        });
      }
      await expect.poll(read).toContain("week");
      expect(read().replace(/\{id="s1"[^}]*\}/, "")).toBe(
        original.replace("day", "{~~day~>week~~}"),
      );
      await page.reload();
      await page.getByTestId("comment-rail-s1-action-accept").click();
      await expect.poll(read).toBe(original.replace("day", "week"));
    });
  }

  for (const [name, link] of [
    ["an HTML link", '<a href="my file.md">one <!-- ask Sam --> two</a>'],
    ["a Markdown link", "[one <!-- ask Sam --> two](my.md)"],
  ]) {
    test(`selects an HTML comment inside ${name} with either mouse button`, async ({
      page,
    }) => {
      const content = `Before.\n\nShip ${link}.\n\nAfter.\n`;
      const filePath = writeProjectFile(projectDir, "linked.md", content);

      await openMarkdownFile(page, filePath, "rich-text");
      const editor = richTextEditor(page);
      const comment = editor.getByText("<!-- ask Sam -->");
      const linkInput = page.getByTestId("link-url-input");

      await comment.click({ button: "right" });
      const addComment = page.getByTestId(
        "editor-context-menu-action-add-comment",
      );
      await expect(addComment).toBeEnabled();
      await expect(linkInput).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(addComment).toHaveCount(0);

      // The link's own text still opens it, and the comment then takes over.
      await editor.getByText("one").click({ position: { x: 4, y: 8 } });
      await expect(linkInput).toBeVisible();
      await comment.click();
      await expect(linkInput).toHaveCount(0);
      await expect(
        page.getByTestId("selection-menu-action-comment"),
      ).toBeVisible();

      await page.keyboard.press("Backspace");
      await expect
        .poll(() => readProjectFile(projectDir, "linked.md"))
        .toMatch(/\{--(?:<a [^>]*>|\[)?<!-- ask Sam -->[^}]*--\}/);
      await expect(page.getByTestId("document-review-rail")).toContainText(
        'Delete: "<!-- ask Sam -->"',
      );

      logE2eEvent("markdown-roundtrip.linked-html-comment", { link });
    });
  }

  test("keeps an HTML table intact when a cell is reviewed and reopened", async ({
    page,
  }) => {
    const content =
      '<table>\n  <tr><td align="left">Ship</td><td>b</td></tr>\n</table>\n';
    const filePath = writeProjectFile(projectDir, "table.md", content);

    await openMarkdownFile(page, filePath, "rich-text");
    const cell = richTextEditor(page).getByRole("cell", { name: "Ship" });
    await expect(cell).toBeVisible();
    await selectRichText(page, "Ship");
    await page.getByTestId("selection-menu-action-comment").click();
    await page.getByTestId("comment-rail-c1-editor").fill("Ready?");
    await page.getByTestId("comment-rail-c1-action-save").click();
    const read = () => readProjectFile(projectDir, "table.md");
    await expect.poll(read).toContain("Ready?");
    const saved = read();
    logE2eEvent("markdown-roundtrip.html-table-save", {
      table: saved.includes("<table>"),
      anchored: saved.includes("{==Ship==}{>>Ready?<<}"),
    });
    expect(saved.replace(/\{==Ship==\}\{>>Ready\?<<\}\{[^}]*\}/, "Ship")).toBe(
      content,
    );

    await page.reload();
    await expect(cell).toBeVisible();
    await expect(page.getByTestId("document-review-rail")).toContainText(
      "Ready?",
    );
    logE2eEvent("markdown-roundtrip.html-table-reloaded");
  });

  test("suggests in an HTML list and edits a definition after reload", async ({
    page,
  }) => {
    const content =
      '<ol start="4">\n  <!-- keep -->\n  <li>Build</li><li class="next"><a href="notes.md">Ship it</a></li></ol>\n\n<dl><dt id="Publish">Publish</dt><dd>Go live</dd></dl>\n';
    const filePath = writeProjectFile(projectDir, "lists.md", content);
    const read = () => readProjectFile(projectDir, "lists.md");

    await openMarkdownFile(page, filePath, "rich-text");
    const list = richTextEditor(page).getByRole("list");
    await expect(list).toHaveAttribute("start", "4");
    await expect(list.getByRole("listitem")).toHaveText(["Build", "Ship it"]);
    await selectRichText(page, "Ship");
    await page.keyboard.type("Send");
    await expect.poll(read).toContain("{~~Ship~>Send~~}");
    const suggested = read();
    expect(suggested.replace(/\{~~Ship~>Send~~\}\{[^}]*\}/, "Ship")).toBe(
      content,
    );

    await page.reload();
    await expect(page.getByTestId("document-review-rail")).toBeVisible();
    await expect(list).toHaveAttribute("start", "4");
    await expect(list.getByRole("listitem")).toHaveCount(2);
    await page.getByTestId("document-mode-trigger").click();
    await page.getByTestId("document-mode-option-editing").click();
    await selectRichText(page, "Publish");
    await page.keyboard.type("Release");
    await expect.poll(read).toBe(suggested.replace(">Publish<", ">Release<"));
    logE2eEvent("markdown-roundtrip.html-list-suggestion-and-edit");
  });

  test("comments on and edits a centered README header without losing its HTML @smoke", async ({
    page,
  }) => {
    const content = `<div align="center">
  <h1>Rocket</h1>
  <p>Ship it on <a href="friday.md">Friday</a></p>
</div>

After.
`;
    const filePath = writeProjectFile(projectDir, "header.md", content);

    await openMarkdownFile(page, filePath, "rich-text");
    await selectRichText(page, "Rocket");
    await page.getByTestId("selection-menu-action-comment").click();
    await page.getByTestId("comment-rail-c1-editor").fill("Is this the name?");
    await page.getByTestId("comment-rail-c1-action-save").click();
    await expect
      .poll(() => readProjectFile(projectDir, "header.md"))
      .toContain("<h1>{==Rocket==}{>>Is this the name?<<}");

    await page.reload();
    await expect(page.getByTestId("document-review-rail")).toContainText(
      "Is this the name?",
    );
    await expect(
      richTextEditor(page).getByRole("heading", {
        name: "Rocket",
        exact: true,
      }),
    ).toBeVisible();

    await page.getByTestId("document-mode-trigger").click();
    await page.getByTestId("document-mode-option-editing").click();
    await selectRichText(page, "Ship");
    await page.keyboard.type("Send");
    await expect
      .poll(() => readProjectFile(projectDir, "header.md"))
      .toContain("Send it");
    const saved = readProjectFile(projectDir, "header.md");
    expect(
      saved.replace(/\{==(.*?)==\}\{>>.*?<<\}\{[^}]*\}/, "$1"),
      "file on disk without the comment",
    ).toBe(content.replace("Ship it", "Send it"));

    logE2eEvent("markdown-roundtrip.html-header-review", { file: "header.md" });
  });

  test("keeps an escaped tag on screen after its line is edited @smoke", async ({
    page,
  }) => {
    const content =
      "# Escapes\n\nUse &lt;Button&gt; here, first.\n\n* Then \\<Card>\n";
    const filePath = writeProjectFile(projectDir, "escaped-tag.md", content);

    await openMarkdownFile(page, filePath, "rich-text");
    await selectRichText(page, "first");
    await page.keyboard.type("last");
    await expect
      .poll(() => readProjectFile(projectDir, "escaped-tag.md"))
      .toMatch(/\{~~first~>last~~\}/);
    expect(
      readProjectFile(projectDir, "escaped-tag.md").replace(
        /\{~~first~>last~~\}\{[^}]*\}/,
        "first",
      ),
    ).toBe(content);

    await page.reload();
    await expect(richTextEditor(page)).toContainText(
      "Use <Button> here, first",
    );

    logE2eEvent("markdown-roundtrip.escaped-tag-kept", {
      file: "escaped-tag.md",
    });
  });

  test("shows bold after a bare < and comments on a later word without touching the line @smoke", async ({
    page,
  }) => {
    const content = "# Limits\n\nKeep a < b __x__ and \\*\\*y\\*\\* word\n";
    const filePath = writeProjectFile(projectDir, "bare-less-than.md", content);
    const editor = richTextEditor(page);

    await openMarkdownFile(page, filePath, "rich-text");
    await expect(editor.getByRole("strong")).toHaveText("x");
    await expect(editor).toContainText("Keep a < b x and **y** word");

    await selectRichText(page, "word");
    await page.getByTestId("selection-menu-action-comment").click();
    await page.getByTestId("comment-rail-c1-editor").fill("Which one?");
    await page.getByTestId("comment-rail-c1-action-save").click();
    await expect
      .poll(() =>
        readProjectFile(projectDir, "bare-less-than.md").replace(
          /\{==word==\}\{>>Which one\?<<\}\{[^}]*\}/,
          "[commented]",
        ),
      )
      .toBe(content.replace("word", "[commented]"));

    await page.reload();
    await expect(editor.getByRole("strong")).toHaveText("x");
    await expect(editor).toContainText("Keep a < b x and **y** word");

    logE2eEvent("markdown-roundtrip.bare-less-than", {
      file: "bare-less-than.md",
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

    // The browser reports the click's new cursor position a moment later. The
    // badge's link popover closes once the editor has it.
    const popover = page.getByTestId("link-popover");
    await expect(popover).toBeVisible();
    await editor.getByText("Moved:").click();
    await expect(popover).toBeHidden();
    await page.keyboard.press("ControlOrMeta+v");
    await expect
      .poll(saved)
      .toBe(`See {--${badge}--} today.\n\nMoved:{++${badge}++} \n`);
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
