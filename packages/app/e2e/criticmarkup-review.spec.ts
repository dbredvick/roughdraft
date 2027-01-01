import {
  devices,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import { extractRoughdraftReviewIndex } from "../../rfm/src/index";
import { runCli } from "../../server/src/cli";
import { callTool } from "../../server/src/mcp";
import {
  createMarkdownProject,
  logE2eEvent,
  openMarkdownFile,
  readProjectFile,
  removeMarkdownProject,
  richTextEditor,
  selectRichText,
  richTextPoint,
  writeProjectFile,
} from "./helpers";

const apiPort = Number(process.env.API_PORT ?? 4317);

/** The whole of `text` can be read above the box docked in a narrow window. */
function expectAboveBox(text: Locator, box: Locator) {
  return expect(async () => {
    const textBox = await text.boundingBox();
    const dockBox = await box.boundingBox();
    if (!textBox || !dockBox) throw new Error("Not on the page");
    expect(textBox.y, "text top").toBeGreaterThanOrEqual(0);
    expect(textBox.y + textBox.height, "text bottom").toBeLessThanOrEqual(
      dockBox.y,
    );
  }).toPass({ timeout: 5_000 });
}

test.describe("CriticMarkup review flows", () => {
  let projectDir: string;

  test.beforeEach(() => {
    projectDir = createMarkdownProject("criticmarkup");
  });

  test.afterEach(() => {
    removeMarkdownProject(projectDir);
  });

  const by = 'by="user" at="2026-04-23T18:00:00.000Z"';
  const read = () => readProjectFile(projectDir, "commented.md");
  /** The file with each item's details cut down to its id. */
  const text = () =>
    read().replace(/\{id="(\w+)" by="user" at="[^"]+"[^}]*\}/g, "{$1}");
  const open = async (page: Page, markdown: string) => {
    const filePath = writeProjectFile(projectDir, "commented.md", markdown);
    await openMarkdownFile(page, filePath, "rich-text");
    return filePath;
  };
  // The browser reports a new selection a moment after a key moves it, and
  // the editor can undo a move it hasn't heard about. The menu follows the
  // editor's own selection, so wait for it before pressing the next key.
  const select = async (page: Page, words: string, lastWords?: string) => {
    await selectRichText(page, words, lastWords);
    const comment = page.getByTestId("selection-menu-action-comment");
    await expect(comment).toBeVisible();
    // The menu slides along as the page makes room for the comments. A click
    // that gives up waiting for it scrolls the page, and misses.
    let left: number | undefined;
    await expect
      .poll(async () => {
        const before = left;
        left = (await comment.boundingBox())?.x;
        return left !== undefined && left === before;
      })
      .toBe(true);
  };
  const placeCaretAfter = async (page: Page, words: string) => {
    await select(page, words);
    await page.keyboard.press("ArrowRight");
    await expect(
      page.getByTestId("selection-menu-action-comment"),
    ).toBeHidden();
  };
  const addComment = async (page: Page, words: string, body: string) => {
    await select(page, words);
    await page.getByTestId("selection-menu-action-comment").click();
    await page.getByTestId("comment-rail-c2-editor").fill(body);
    await page.getByTestId("comment-rail-c2-action-save").click();
    await expect.poll(read).toContain(`{>>${body}<<}`);
  };
  /** Every id is in the file once, `expectedIds` among them. */
  const expectHealthy = async (
    filePath: string,
    expectedIds: string[] = [],
  ) => {
    const ids = [...read().matchAll(/\{id="(\w+)"/g)].map(([, id]) => id);
    expect(ids).toEqual([...new Set(ids)]);
    expect(ids).toEqual(expect.arrayContaining(expectedIds));
    expect(await runCli(["doctor", filePath])).toBe(0);
  };

  test.describe("right-click Paste", () => {
    const source = "Ask before changing it.\n\n```js\nconst value = 1;\n```\n";

    test.beforeEach(async ({ page }) => {
      const path = writeProjectFile(projectDir, "paste.md", source);
      await openMarkdownFile(page, path);
      // Keep the clipboard local to this page, even with parallel workers.
      await page.evaluate(() => {
        navigator.clipboard.readText = async () => "PASTED";
      });
    });

    async function rightClickWord(page: Page, word: string) {
      const { x, y } = await selectRichText(page, word);
      await page.mouse.click(x, y, { button: "right" });
    }

    test("saves a replacement suggestion @smoke", async ({ page }) => {
      await rightClickWord(page, "changing");
      await expect(
        page.getByTestId("editor-context-menu-action-paste-markdown"),
      ).toBeDisabled();
      await page.getByTestId("editor-context-menu-action-paste").click();
      const read = () => readProjectFile(projectDir, "paste.md");
      await expect.poll(read).toContain("PASTED");
      logE2eEvent("paste.saved", {
        replacement: read().includes("{~~changing~>PASTED~~}"),
      });
      expect(read()).toContain("Ask before {~~changing~>PASTED~~}");
    });

    test("explains why code cannot be suggested and keeps the fence intact @smoke", async ({
      page,
    }) => {
      await rightClickWord(page, "value");
      await page.getByTestId("editor-context-menu-action-paste").click();
      await expect(page.getByTestId("code-suggestion-hint")).toBeVisible();
      await expect(richTextEditor(page)).toContainText("const value = 1;");
      expect(readProjectFile(projectDir, "paste.md")).toBe(source);
    });

    test("replaces the word directly in Editing mode @smoke", async ({
      page,
    }) => {
      await page.getByTestId("document-mode-trigger").click();
      await page.getByTestId("document-mode-option-editing").click();
      await rightClickWord(page, "changing");
      await expect(
        page.getByTestId("editor-context-menu-action-paste-markdown"),
      ).toBeEnabled();
      await page.getByTestId("editor-context-menu-action-paste").click();
      await expect
        .poll(() => readProjectFile(projectDir, "paste.md"))
        .toBe(source.replace("changing", "PASTED"));
    });

    test("pastes formatted Markdown inline in Editing mode", async ({
      page,
    }) => {
      await page.getByTestId("document-mode-trigger").click();
      await page.getByTestId("document-mode-option-editing").click();
      await page.evaluate(() => {
        navigator.clipboard.readText = async () => "**editing**";
      });
      await rightClickWord(page, "changing");
      await page
        .getByTestId("editor-context-menu-action-paste-markdown")
        .click();
      await expect
        .poll(() => readProjectFile(projectDir, "paste.md"))
        .toBe(source.replace("changing", "**editing**"));
    });

    test("keeps the selection ready for keyboard paste if clipboard access is denied", async ({
      page,
    }) => {
      await page.evaluate(() => {
        navigator.clipboard.readText = async () => {
          throw new DOMException("Clipboard access denied", "NotAllowedError");
        };
      });
      await rightClickWord(page, "changing");
      await page.getByTestId("editor-context-menu-action-paste").click();
      await expect(
        page.getByTestId("editor-context-menu-paste-error"),
      ).toBeVisible();
      await expect(richTextEditor(page)).toBeFocused();
      expect(await page.evaluate(() => getSelection()?.toString())).toBe(
        "changing",
      );
      expect(readProjectFile(projectDir, "paste.md")).toBe(source);
    });

    test("disables both paste actions in Viewing mode @smoke", async ({
      page,
    }) => {
      await page.getByTestId("document-mode-trigger").click();
      await page.getByTestId("document-mode-option-viewing").click();
      await richTextEditor(page).click({ button: "right" });
      await expect(
        page.getByTestId("editor-context-menu-action-paste"),
      ).toBeDisabled();
      await expect(
        page.getByTestId("editor-context-menu-action-paste-markdown"),
      ).toBeDisabled();
    });
  });

  test("suggests links instead of changing them in Suggesting mode @smoke", async ({
    page,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "links.md",
      "Read the notes.\n\nThen [`the docs`](https://old.example) again.\n\n[![Map](./map.png)](https://map.example)\n",
    );
    await openMarkdownFile(page, filePath);
    const url = page.getByTestId("link-url-input");
    const source = () =>
      readProjectFile(projectDir, "links.md").replace(/\{id="s\d"[^}]*\}/g, "");

    await selectRichText(page, "the notes");
    await page.getByTestId("selection-menu-action-link").click();
    await url.fill("https://notes.example");
    await url.press("Enter");
    await expect(page.getByTestId("link-popover")).toBeHidden();
    await expect
      .poll(source)
      .toContain("Read {~~the notes~>[the notes](https://notes.example)~~}.");

    // Opening a link and clicking away changes nothing.
    await richTextEditor(page).getByText("the docs").click();
    await expect(url).toHaveValue("https://old.example");
    await richTextEditor(page).getByText("again.").click();
    await richTextEditor(page).getByText("the docs").click();
    await url.fill("https://new.example");
    await richTextEditor(page).getByText("again.").click();
    await expect
      .poll(source)
      .toContain(
        "Then {~~[`the docs`](https://old.example)~>[`the docs`](https://new.example)~~} again.",
      );

    await richTextEditor(page)
      .locator('img[alt="Map"]')
      .first()
      .click({ force: true });
    await page.getByTestId("link-action-delete").click();
    await expect
      .poll(source)
      .toContain(
        "{~~[![Map](./map.png)](https://map.example)~>![Map](./map.png)~~}",
      );
  });

  for (const gesture of ["paste", "drop"] as const) {
    test(`blocks attachment ${gesture} before upload in Suggesting @smoke`, async ({
      page,
    }) => {
      const source = "Ask before changing it.\n";
      const path = writeProjectFile(projectDir, "attachment.md", source);
      await openMarkdownFile(page, path);
      const point = await selectRichText(page, "changing");
      const uploads: string[] = [];
      page.on("request", (request) => {
        if (new URL(request.url()).pathname === "/api/assets")
          uploads.push(request.method());
      });
      await richTextEditor(page).evaluate(
        (editor, { gesture, point }) => {
          const data = new DataTransfer();
          const options = { bubbles: true, cancelable: true };
          data.items.add(
            new File(["image"], "shot.png", { type: "image/png" }),
          );
          editor.dispatchEvent(
            gesture === "paste"
              ? new ClipboardEvent("paste", { ...options, clipboardData: data })
              : new DragEvent("drop", {
                  ...options,
                  dataTransfer: data,
                  clientX: point.x,
                  clientY: point.y,
                }),
          );
        },
        { gesture, point },
      );
      const hint = page.getByTestId("attachment-suggestion-hint");
      await expect(hint).toBeVisible();
      await expect(hint).toContainText(/switch to editing/i);
      expect(uploads).toEqual([]);
      expect(await page.evaluate(() => getSelection()?.toString())).toBe(
        "changing",
      );
      expect(readProjectFile(projectDir, "attachment.md")).toBe(source);
    });
  }

  async function dragWord(page: Page, to: { x: number; y: number }) {
    const from = await selectRichText(page, "word");
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    // Chromium on macOS needs a hold to drag the selection.
    await page.waitForTimeout(300);
    await page.mouse.move(to.x, to.y, { steps: 5 });
    await page.mouse.up();
  }

  test("dragging selected text suggests both ends of the move @smoke", async ({
    page,
  }) => {
    const source = "Move this word.\n\nPut it here.\n";
    const path = writeProjectFile(projectDir, "move.md", source);
    await openMarkdownFile(page, path, "rich-text");
    await dragWord(page, await richTextPoint(page, "here"));
    const read = () => readProjectFile(projectDir, "move.md");
    await expect.poll(read).not.toBe(source);
    logE2eEvent("drag.saved", {
      deletion: read().includes("{--word--}"),
      addition: read().includes("{++word++}"),
    });
    expect(read()).toContain("Move this {--word--}");
    expect(read()).toContain("Put it he{++word++}");
    const suggestions = extractRoughdraftReviewIndex(read()).items;
    expect(suggestions).toHaveLength(2);
    expect(suggestions[0].id).not.toBe(suggestions[1].id);
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(read).toBe(source);
  });

  test("dragging beside an addition keeps it independently reviewable @smoke", async ({
    page,
  }) => {
    // Opening the review rail normally slides the drop target sideways.
    await page.emulateMedia({ reducedMotion: "reduce" });
    const original = '{++key++}{id="s1" by="AI" at="2026-04-23T18:00:00.000Z"}';
    const source = `Move this word.\n\nA ${original}\n`;
    const path = writeProjectFile(projectDir, "move.md", source);
    await openMarkdownFile(page, path, "rich-text");
    await expect(
      page.getByTestId("comment-rail-s1-action-reject"),
    ).toBeVisible();
    const to = await richTextEditor(page)
      .locator('[data-critic-change-id="s1"]')
      .evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return { x: rect.right + 10, y: rect.top + rect.height / 2 };
      });
    await dragWord(page, to);
    const read = () => readProjectFile(projectDir, "move.md");
    await expect.poll(read).not.toBe(source);
    expect(read()).toContain(`${original}{++word++}`);
    const changes = extractRoughdraftReviewIndex(read()).items;
    expect(changes).toHaveLength(3);
    await page
      .getByTestId(`comment-rail-${changes[2].id}-action-reject`)
      .click();
    await expect.poll(read).toContain(`A ${original}\n`);
  });

  test("answers, resolves and reopens a whole-document comment in a narrow window @smoke", async ({
    page,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "whole-document.md",
      [
        "# Team lunch",
        "",
        "Order by {==ten==}{>>Is that early enough?<<}{#c1}.",
        "",
        "---",
        "comments:",
        "  c1:",
        "    by: user",
        '    at: "2026-12-28T10:00:00.000Z"',
        "  c2:",
        "    body: Say who pays.",
        "    by: user",
        '    at: "2026-12-28T10:01:00.000Z"',
        "",
      ].join("\n"),
    );

    await page.setViewportSize({ width: 390, height: 844 });
    await openMarkdownFile(page, filePath);

    const threads = page.getByTestId("document-threads");
    await expect(page.getByTestId("document-review-rail")).toBeHidden();
    await expect(threads).toContainText("Whole document");
    await expect(threads).toContainText("Say who pays.");
    await expect(threads).not.toContainText("Is that early enough?");

    // One line until it's opened.
    const toggle = page.getByTestId("document-thread-c2-toggle");
    const reply = page.getByTestId("comment-banner-c2-action-reply");
    const replyEditor = page.getByTestId("comment-banner-c3-editor");
    await expect(reply).toBeHidden();
    await toggle.click();
    await reply.click();
    await expect(replyEditor).toBeFocused();
    await replyEditor.fill("The team budget.");

    // Going back to the document keeps what was typed.
    await toggle.click();
    await expect(replyEditor).toBeHidden();
    await expect(toggle).toContainText("Unsaved reply");
    await toggle.click();
    await expect(replyEditor).toHaveValue("The team budget.");
    await page.getByTestId("comment-banner-c3-action-save").click();
    await expect
      .poll(() => readProjectFile(projectDir, "whole-document.md"))
      .toContain("The team budget.");

    await page.getByTestId("comment-banner-c2-action-resolve").click();
    await richTextEditor(page)
      .getByRole("heading", { name: "Team lunch" })
      .click();
    await expect(reply).toBeHidden();
    await expect(toggle).toContainText("Say who pays.");
    await expect(toggle).toContainText("Resolved · 1 reply");

    await toggle.click();
    await page.getByTestId("comment-banner-c2-action-reopen").click();

    await expect
      .poll(
        () =>
          extractRoughdraftReviewIndex(
            readProjectFile(projectDir, "whole-document.md"),
          ).items,
      )
      .toMatchObject([
        { id: "c1", status: null },
        { id: "c2", status: null, text: "Say who pays." },
        { id: "c3", status: null, parentId: "c2", text: "The team budget." },
      ]);
    expect(readProjectFile(projectDir, "whole-document.md")).toContain(
      "Order by {==ten==}{>>Is that early enough?<<}{#c1}.\n\n---",
    );
  });

  test("keeps your place in a narrow window when a long whole-document thread closes @smoke", async ({
    page,
  }) => {
    const longReply = "This is a long agent response. ".repeat(40).trim();
    const filePath = writeProjectFile(
      projectDir,
      "long-thread.md",
      [
        "# Team lunch",
        "",
        ...Array.from({ length: 30 }, (_, index) => `Paragraph ${index}.\n`),
        "---",
        "comments:",
        "  c1:",
        "    body: Good shape overall.",
        "    by: user",
        '    at: "2026-12-28T10:00:00.000Z"',
        "  c2:",
        `    body: ${longReply}`,
        "    by: AI",
        '    at: "2026-12-28T10:01:00.000Z"',
        "    re: c1",
        "  c3:",
        "    body: Say who pays.",
        "    by: user",
        '    at: "2026-12-28T10:02:00.000Z"',
        "    status: resolved",
        "",
      ].join("\n"),
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await openMarkdownFile(page, filePath);

    const longThread = page.getByTestId("document-thread-c1-toggle");
    const nextThread = page.getByTestId("document-thread-c3-toggle");
    const heading = richTextEditor(page).getByRole("heading", {
      name: "Team lunch",
    });
    const reopen = page.getByTestId("comment-banner-c3-action-reopen");
    const top = async (locator: Locator) =>
      (await locator.boundingBox())?.y ?? Number.NaN;
    const scrollTo = (locator: Locator, block: ScrollLogicalPosition) =>
      locator.evaluate(
        (element, position) => element.scrollIntoView({ block: position }),
        block,
      );

    // Opening the next thread leaves its line under the finger.
    await longThread.click();
    await scrollTo(nextThread, "start");
    const tappedAt = await top(nextThread);
    await nextThread.click();
    await expect(reopen).toBeInViewport({ ratio: 1 });
    expect(Math.abs((await top(nextThread)) - tappedAt)).toBeLessThan(2);

    // At the bottom of the screen, the page moves enough to show the thread.
    await nextThread.click();
    await page.setViewportSize({ width: 390, height: 240 });
    await scrollTo(nextThread, "end");
    await nextThread.click();
    await expect(reopen).toBeInViewport({ ratio: 1 });
    await expect(nextThread).toBeInViewport({ ratio: 1 });
    await page.setViewportSize({ width: 390, height: 844 });

    // Going back to the document doesn't move what was tapped.
    // Not every browser corrects the scroll by itself, as Chromium does.
    await page.addStyleTag({ content: "* { overflow-anchor: none; }" });
    await longThread.click();
    await scrollTo(heading, "start");
    const headingAt = await top(heading);
    await heading.click();
    await expect(longThread).toHaveAttribute("aria-expanded", "false");
    expect(Math.abs((await top(heading)) - headingAt)).toBeLessThan(2);
  });

  test("keeps the text you comment on in view in a narrow window @smoke", async ({
    page,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "long-plan.md",
      Array.from(
        { length: 150 },
        (_, index) => `## Section ${index + 1}\n\nParagraph ${index + 1}.\n`,
      ).join("\n"),
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await openMarkdownFile(page, filePath);

    const heading = richTextEditor(page).getByRole("heading", {
      name: "Section 140",
    });
    const box = page.getByTestId("document-comment-fallback");
    const commentEditor = page.getByTestId("comment-banner-c1-editor");
    const expectHeadingAboveBox = () => expectAboveBox(heading, box);

    // Focusing the editor can scroll back to the start of a long file.
    await richTextEditor(page).focus();
    // At the bottom edge, where the comment box could cover it.
    await heading.evaluate((element) =>
      element.scrollIntoView({ block: "end" }),
    );
    await selectRichText(page, "Section 140");
    // A click retry during the menu animation can scroll the heading
    // away from the bottom edge before the box even opens.
    const menu = await settledSelectionMenu(page);
    await menu.getByTestId("selection-menu-action-comment").click();
    await expect(commentEditor).toBeFocused();
    await expectHeadingAboveBox();
    await expect(commentEditor).toBeInViewport({ ratio: 1 });

    // Still there once the box has grown.
    for (const line of ["Who owns this?", "By when?", "And then?", "Why?"]) {
      await page.keyboard.type(line);
      await page.keyboard.press("Enter");
    }
    await page.keyboard.type("Say so here.");
    await expectHeadingAboveBox();
    await expect(commentEditor).toBeInViewport({ ratio: 1 });

    await page.getByTestId("comment-banner-c1-action-save").click();
    await expect
      .poll(() => readProjectFile(projectDir, "long-plan.md"))
      .toMatch(/## \{==Section 140==\}\{>>Who owns this\?/);
    await expect(box.getByText("Who owns this?")).toBeInViewport();
    await expectHeadingAboveBox();
  });

  test("brings a selection back into view when commenting after scrolling up @smoke", async ({
    page,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "plan.md",
      `## Budget\n\n${"A line of the budget.\n\n".repeat(30)}## Timeline\n`,
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await openMarkdownFile(page, filePath);

    const editor = richTextEditor(page);
    const heading = editor.getByRole("heading", { name: "Timeline" });
    await editor.focus();
    await heading.evaluate((element) =>
      element.scrollIntoView({ block: "end" }),
    );
    await selectRichText(page, "Timeline");
    await settledSelectionMenu(page);

    // Read back over the budget before commenting on the selected heading.
    await editor
      .getByRole("heading", { name: "Budget" })
      .evaluate((element) => element.scrollIntoView({ block: "start" }));
    await expect(heading).not.toBeInViewport();
    const modifier = await commentShortcutModifier(page);
    await page.keyboard.press(`${modifier}+Alt+KeyM`);
    await expect(page.getByTestId("comment-banner-c1-editor")).toBeFocused();
    await expectAboveBox(
      heading,
      page.getByTestId("document-comment-fallback"),
    );
  });

  test("keeps the text you suggest replacing in view in a narrow window @smoke", async ({
    page,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "long-plan.md",
      Array.from(
        { length: 150 },
        (_, index) => `## Section ${index + 1}\n\nParagraph ${index + 1}.\n`,
      ).join("\n"),
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await openMarkdownFile(page, filePath);

    const heading = richTextEditor(page).getByRole("heading", {
      name: "Section 140",
    });
    // The hidden rail may hold a copy, so only look in the box.
    const box = page.getByTestId("document-comment-fallback");
    const suggestionEditor = box.getByTestId("draft-suggestion-editor");
    const expectHeadingAboveBox = () => expectAboveBox(heading, box);

    // At the bottom edge, where the box could cover it.
    await heading.evaluate((element) =>
      element.scrollIntoView({ block: "end" }),
    );
    await selectRichText(page, "Section 140");
    // On the words themselves, so the right click keeps them selected.
    await heading.click({ button: "right", position: { x: 20, y: 15 } });
    // The menu has to fit above the bottom edge too.
    const menu = page.getByTestId("editor-context-menu");
    await expect(menu).toBeInViewport({ ratio: 1 });
    await menu
      .getByTestId("editor-context-menu-action-suggest-replacement")
      .click();
    await expect(menu).toBeHidden();
    await expect(suggestionEditor).toBeFocused();
    await expectHeadingAboveBox();
    await expect(suggestionEditor).toBeInViewport({ ratio: 1 });

    // Still there while typing something long enough to wrap.
    const replacement =
      "Who brings lunch, who pays for it, and what happens when nobody remembers to order before ten";
    await page.keyboard.type(replacement);
    await expect(suggestionEditor).toHaveValue(replacement);
    await expectHeadingAboveBox();
    await expect(suggestionEditor).toBeInViewport({ ratio: 1 });

    await box.getByTestId("draft-suggestion-action-apply").click();
    await expect
      .poll(() => readProjectFile(projectDir, "long-plan.md"))
      .toContain(`## {~~Section 140~>${replacement}~~}`);
    await expect(box.getByText("Replace:")).toBeInViewport();
    await expectHeadingAboveBox();
  });

  for (const width of [1300, 1100]) {
    test(`makes room beside the document for its first suggestion at ${width} px @smoke`, async ({
      page,
    }) => {
      const filePath = writeProjectFile(
        projectDir,
        "plan.md",
        "## Section 140\n\nParagraph 140.\n",
      );
      await page.setViewportSize({ width, height: 844 });
      await openMarkdownFile(page, filePath);

      const heading = richTextEditor(page).getByRole("heading");
      const content = page.getByTestId("document-content-card");
      const rail = page.getByTestId("document-review-rail");
      const suggestionEditor = rail.getByTestId("draft-suggestion-editor");
      const contentLeft = async () =>
        (await content.boundingBox())?.x ?? Number.NaN;
      const centeredAt = await contentLeft();
      const startReplacement = async () => {
        await selectRichText(page, "Section 140");
        await heading.click({ button: "right", position: { x: 20, y: 15 } });
        await page
          .getByTestId("editor-context-menu-action-suggest-replacement")
          .click();
        await expect(suggestionEditor).toBeFocused();
      };

      await startReplacement();
      const replacement = "Who brings lunch and who pays for it?";
      await page.keyboard.type(replacement);
      await expect
        .poll(async () => (await suggestionEditor.boundingBox())?.width)
        .toBeGreaterThan(200);
      await expect(heading).toBeInViewport({ ratio: 1 });
      await expect(
        rail.getByTestId("draft-suggestion-action-apply"),
      ).toBeInViewport({ ratio: 1 });

      // With nothing left beside it, the document goes back to the middle.
      await rail.getByTestId("draft-suggestion-action-cancel").click();
      await expect.poll(contentLeft).toBe(centeredAt);

      await startReplacement();
      await page.keyboard.type(replacement);
      await rail.getByTestId("draft-suggestion-action-apply").click();
      await expect
        .poll(() => readProjectFile(projectDir, "plan.md"))
        .toContain(`## {~~Section 140~>${replacement}~~}`);
    });
  }

  test("keeps the words being replaced in view inside a longer comment in a narrow window", async ({
    page,
  }) => {
    const passage = Array.from(
      { length: 200 },
      (_, index) => `word${index + 1}`,
    ).join(" ");
    const filePath = writeProjectFile(
      projectDir,
      "long-comment.md",
      `# Plan\n\n{==${passage}==}{>>Too long<<}{id="c1" ${by}} end.\n\n${"After it.\n\n".repeat(30)}`,
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await openMarkdownFile(page, filePath);
    const editor = richTextEditor(page);
    await selectRichText(page, "word199");
    const box = page.getByTestId("document-comment-fallback");
    // Just above the box the comment opened, with the comment's start off the top.
    const { y } = await richTextPoint(page, "word199");
    const top = (await box.boundingBox())?.y ?? 0;
    await editor.evaluate(
      (element, distance) => {
        for (
          let node = element.parentElement;
          node;
          node = node.parentElement
        ) {
          node.scrollTop += distance;
        }
      },
      y - top + 20,
    );
    await page.mouse.click((await richTextPoint(page, "word199")).x, top - 20, {
      button: "right",
    });
    // By keyboard, because pressing the menu item closes the comment first.
    await page
      .getByTestId("editor-context-menu-action-suggest-replacement")
      .press("Enter");
    await expect(box.getByTestId("draft-suggestion-editor")).toBeFocused();
    await expect(async () => {
      const { y } = await richTextPoint(page, "word199");
      expect(y).toBeGreaterThan(0);
      expect(y).toBeLessThan((await box.boundingBox())?.y ?? 0);
    }).toPass({ timeout: 3_000 });
  });

  test("puts a suggestion where it was started when the text before it changes @smoke", async ({
    page,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "lunch.md",
      "# Lunch\n\nOrder by ten.\n",
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await openMarkdownFile(page, filePath);

    const box = page.getByTestId("document-comment-fallback");
    await selectRichText(page, "Order by");
    await richTextEditor(page)
      .getByText("Order by ten.")
      .click({ button: "right", position: { x: 20, y: 10 } });
    await page
      .getByTestId("editor-context-menu-action-suggest-replacement")
      .click();
    await page.keyboard.type("Eat at");

    // The document is still in reach while the box is open.
    await selectRichText(page, "Lunch");
    await page.keyboard.type("Team lunch on Friday");
    await box.getByTestId("draft-suggestion-action-apply").click();

    await expect
      .poll(() => readProjectFile(projectDir, "lunch.md"))
      .toContain("\n{~~Order by~>Eat at~~}");
    expect(readProjectFile(projectDir, "lunch.md")).toContain(
      "{~~Lunch~>Team lunch on Friday~~}",
    );
  });

  test("shows what a suggestion will replace as that text is edited and deleted @smoke", async ({
    page,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "lunch.md",
      "# Lunch\n\nOrder by ten.\n",
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await openMarkdownFile(page, filePath);
    await page.getByTestId("document-mode-trigger").click();
    await page.getByTestId("document-mode-option-editing").click();

    const box = page.getByTestId("document-comment-fallback");
    await selectRichText(page, "Order by");
    await richTextEditor(page)
      .getByText("Order by ten.")
      .click({ button: "right", position: { x: 20, y: 10 } });
    await page
      .getByTestId("editor-context-menu-action-suggest-replacement")
      .click();
    await page.keyboard.type("Eat");
    await expect(box).toContainText("Order by");

    await selectRichText(page, "der");
    await page.keyboard.type("ders");
    await expect(box).toContainText("ReplacementOrders by");

    // With nothing left to replace, it says where the words will go instead.
    await selectRichText(page, "Orders by");
    await page.keyboard.press("Backspace");
    await expect(box).toContainText("InsertionLunch ▮ ten.");
    await expect(box.getByTestId("draft-suggestion-editor")).toHaveValue("Eat");
    await box.getByTestId("draft-suggestion-action-apply").click();
    await expect
      .poll(() => readProjectFile(projectDir, "lunch.md"))
      .toContain("\n{++Eat++}");
  });

  test("moves a suggestion clear of a card that's already open in a narrow window @smoke", async ({
    page,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "long-plan.md",
      Array.from(
        { length: 40 },
        (_, index) => `Order {++lunch ${index + 1}.++}{#s${index + 1}}\n`,
      ).join("\n"),
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await openMarkdownFile(page, filePath);

    const box = page.getByTestId("document-comment-fallback");
    const first = richTextEditor(page).getByText("lunch 11.");
    const second = richTextEditor(page).getByText("lunch 21.");
    await first.click();
    await expect(box).toContainText("lunch 11.");
    await expectAboveBox(first, box);
    const boxTop = async () => (await box.boundingBox())?.y ?? Number.NaN;
    const secondTop = async () => (await second.boundingBox())?.y ?? Number.NaN;
    const openedAt = await boxTop();

    // Only the tops of its letters show above the box.
    const showing = 8;
    await page.mouse.move(200, 100);
    await page.mouse.wheel(0, (await secondTop()) - openedAt + showing);
    await expect
      .poll(async () => Math.abs((await secondTop()) + showing - openedAt))
      .toBeLessThan(2);

    // A tap can open the next card before the editor sees the selection
    // change. Keep the caret on the first suggestion to exercise that order.
    await second.evaluate((el) =>
      el.addEventListener("mousedown", (event) => event.preventDefault(), {
        once: true,
      }),
    );
    await second.click({ position: { x: 20, y: 3 } });
    await expect(box).toContainText("lunch 21.");
    expect(await boxTop(), "both cards are as tall").toBe(openedAt);
    await expectAboveBox(second, box);
  });

  test("opens a suggestion typed in a narrow window only when you tap it @smoke", async ({
    page,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "lunch.md",
      "# Lunch\n\nOrder by ten.\n",
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await openMarkdownFile(page, filePath);
    await page.getByTestId("document-mode-trigger").click();
    await page.getByTestId("document-mode-option-suggesting").click();

    // Its card would cover the page while you're still typing.
    await selectRichText(page, "ten");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.type("noon or ");
    await expect
      .poll(() => readProjectFile(projectDir, "lunch.md"))
      .toContain("Order by {++noon or++}");
    const box = page.getByTestId("document-comment-fallback");
    await expect(box).toBeHidden();

    const suggested = richTextEditor(page).getByText("noon or");
    await suggested.click();
    await expect(box).toContainText("noon or");
    await page.getByTestId("document-comment-close").click();
    await expect(box).toBeHidden();

    // The cursor is still in it, so only the tap can reopen it.
    await suggested.click();
    await expect(box).toContainText("noon or");

    // A phone puts the cursor at whichever end of the word is nearest the tap.
    const width = (await suggested.boundingBox())?.width ?? Number.NaN;
    for (const x of [1, width - 1]) {
      await richTextEditor(page).getByRole("heading").click();
      await expect(box).toBeHidden();
      await suggested.click({ position: { x, y: 8 } });
      await expect(box).toContainText("noon or");
    }
  });

  test("replies to and accepts a suggestion you tap in a narrow window @smoke", async ({
    page,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "lunch.md",
      [
        "Order by {~~ten~>noon~~}{#s1}.",
        "",
        "---",
        "suggestions:",
        '  s1: { by: AI, at: "2026-12-28T10:00:00.000Z" }',
        "",
      ].join("\n"),
    );
    const read = () => readProjectFile(projectDir, "lunch.md");
    await page.setViewportSize({ width: 390, height: 844 });
    await openMarkdownFile(page, filePath);

    const box = page.getByTestId("document-comment-fallback");
    await richTextEditor(page).getByText("noon").click();
    await expect(box).toBeInViewport({ ratio: 1 });
    await expect(box).toContainText("noon");

    await box.getByTestId("comment-banner-s1-action-reply").click();
    const replyEditor = box.getByTestId("comment-banner-c1-editor");
    await expect(replyEditor).toBeFocused();
    await page.keyboard.type("Is the kitchen open?");
    await box.getByTestId("comment-banner-c1-action-save").click();
    await expect.poll(read).toContain("Is the kitchen open?");
    expect(read()).toContain("re: s1");
    expect(read()).toContain("Order by {~~ten~>noon~~}{#s1}.");

    await box.getByTestId("comment-banner-s1-action-accept").click();
    await expect
      .poll(() => read().split("\n---\n")[0].trim())
      .toBe("Order by noon.");
  });

  test("keeps a half-written comment when you tap away in a narrow window @smoke", async ({
    page,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "lunch.md",
      "# Team lunch\n\nOrder by ten.\n",
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await openMarkdownFile(page, filePath);

    const heading = richTextEditor(page).getByRole("heading");
    const box = page.getByTestId("document-comment-fallback");
    const commentEditor = page.getByTestId("comment-banner-c1-editor");
    await selectRichText(page, "Team lunch");
    await page.getByTestId("selection-menu-action-comment").click();
    await commentEditor.fill("Who pays?");

    // Playwright presses and releases at once, as a touch tap does.
    await richTextEditor(page).getByText("Order by ten.").click();
    await expect(box).toBeHidden();
    await heading.click();
    await expect(commentEditor).toHaveValue("Who pays?");
    await page.getByTestId("comment-banner-c1-action-save").click();
    await expect
      .poll(() => readProjectFile(projectDir, "lunch.md"))
      .toContain("# {==Team lunch==}{>>Who pays?<<}");

    // The cursor is still in the heading, so only the tap can reopen it.
    await page.getByTestId("document-comment-close").click();
    await expect(box).toBeHidden();
    await heading.click();
    await expect(box).toContainText("Who pays?");
  });

  for (const { place, text, resizeOnFocus, passage } of [
    { place: "mid-document", text: "Section 20" },
    { place: "on the last line", text: "The last words." },
    {
      place: "as the box takes focus",
      text: "The last words.",
      resizeOnFocus: true,
    },
    {
      place: "at the end of a longer highlight",
      text: "by noon",
      passage: `{==${"Please confirm the order. ".repeat(30)}Deliver **by noon**==}{>>Who owns this?<<}{#passage}\n`,
    },
  ]) {
    test(`keeps the comment box and its text above a phone's keyboard ${place} @smoke`, async ({
      page,
    }) => {
      // No desktop browser shows a keyboard, so stand in for what a phone reports.
      const visibleHeight = 420;
      await page.addInitScript(
        (heightOnFocus) => {
          const viewport = Object.assign(new EventTarget(), {
            height: 844,
            offsetTop: 0,
            scale: 1,
          });
          Object.defineProperty(window, "visualViewport", { value: viewport });
          if (heightOnFocus) {
            document.addEventListener("focusin", (event) => {
              if (!(event.target instanceof HTMLTextAreaElement)) return;
              viewport.height = heightOnFocus;
              viewport.dispatchEvent(new Event("resize"));
            });
          }
        },
        resizeOnFocus ? visibleHeight : null,
      );
      const sections = Array.from(
        { length: 40 },
        (_, index) => `## Section ${index + 1}\n`,
      );
      if (passage) sections.push(passage);
      const filePath = writeProjectFile(
        projectDir,
        "long-plan.md",
        [...sections, "The last words.\n"].join("\n"),
      );
      await page.setViewportSize({ width: 390, height: 844 });
      await openMarkdownFile(page, filePath);

      const target = richTextEditor(page).getByText(text, { exact: true });
      const lastLine = richTextEditor(page).getByText("The last words.");
      const box = page.getByTestId("document-comment-fallback");
      const expectAboveBox = (locator: Locator) =>
        expect(async () => {
          const textBox = await locator.boundingBox();
          const commentBox = await box.boundingBox();
          if (!textBox || !commentBox) throw new Error("Not on the page");
          expect(textBox.y, "text top").toBeGreaterThanOrEqual(0);
          expect(textBox.y + textBox.height, "text bottom").toBeLessThanOrEqual(
            commentBox.y,
          );
          expect(
            commentBox.y + commentBox.height,
            "comment box bottom",
          ).toBeLessThanOrEqual(visibleHeight);
        }).toPass({ timeout: 5_000 });

      await richTextEditor(page).focus();
      await target.evaluate((element) =>
        element.scrollIntoView({ block: "center" }),
      );
      await selectRichText(page, text);
      const menu = await settledSelectionMenu(page);
      await menu.getByTestId("selection-menu-action-comment").click();
      await expect(page.getByTestId("comment-banner-c1-editor")).toBeFocused();

      if (!resizeOnFocus) {
        await page.evaluate((height) => {
          const viewport = window.visualViewport;
          if (!viewport) throw new Error("No visual viewport");
          Object.assign(viewport, { height });
          viewport.dispatchEvent(new Event("resize"));
        }, visibleHeight);
      }
      await expectAboveBox(target);

      // Long enough that the box reaches its full height.
      for (let line = 1; line <= 15; line += 1) {
        await page.keyboard.type(`Line ${line}`);
        await page.keyboard.press("Enter");
      }
      await expectAboveBox(target);
      const save = box.getByTestId("comment-banner-c1-action-save");
      await expect(save).toBeInViewport({ ratio: 1 });

      if (passage) {
        // Both threads are available again after saving the new comment.
        await save.click();
        await expect(box).toContainText("Who owns this?");
        await expect(box).toContainText("Line 15");
        await expectAboveBox(target);
        return;
      }

      // The rest of the document can still be read while writing.
      await page.mouse.move(200, 60);
      await page.mouse.wheel(0, 100_000);
      await expectAboveBox(lastLine);
    });
  }

  test("renders a comment thread and saves a reply @smoke", async ({
    page,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "comment.md",
      [
        "# Comment Review",
        "",
        'This paragraph has {==target text==}{>>Needs detail<<}{id="c1" by="user" at="2026-04-23T18:00:00.000Z"}.',
        "",
      ].join("\n"),
    );

    await openMarkdownFile(page, filePath);
    await expect(page.getByTestId("document-review-rail")).toContainText(
      "Needs detail",
    );

    await page
      .getByTestId("comment-rail-c1-action-reply")
      .evaluate((element) => {
        (element as HTMLButtonElement).click();
      });
    await page
      .getByTestId("comment-rail-c2-editor")
      .fill("Added context looks good.");
    await page
      .getByTestId("comment-rail-c2-action-save")
      .evaluate((element) => {
        (element as HTMLButtonElement).click();
      });

    await expect
      .poll(() => readProjectFile(projectDir, "comment.md"))
      .toContain("Added context looks good.");
    expect(readProjectFile(projectDir, "comment.md")).toContain('re="c1"');

    logE2eEvent("criticmarkup.reply-saved", {
      file: "comment.md",
    });
  });

  const at = "2026-12-28T10:00:00.000Z";
  const resolvedDocuments = {
    inline: [
      `Cap at {==five==}{>>Why five?<<}{id="done" by="user" at="${at}" status="resolved" resolved="Now eight."} people.`,
      "",
      `Close at {==six==}{>>Why six?<<}{id="open" by="user" at="${at}"} daily.`,
      "",
      `Send {++calendar++}{id="s1" by="AI" at="${at}" status="resolved" resolved="Kept."} invites.`,
      "",
    ],
    YAML: [
      "Cap at {==five==}{>>Why five?<<}{#done} people.",
      "",
      "Close at {==six==}{>>Why six?<<}{#open} daily.",
      "",
      "Send {++calendar++}{#s1} invites.",
      "",
      "---",
      "comments:",
      `  done: { by: user, at: "${at}", status: resolved, resolved: Now eight. }`,
      `  open: { by: user, at: "${at}" }`,
      "suggestions:",
      `  s1: { by: AI, at: "${at}", status: resolved, resolved: Kept. }`,
      "",
    ],
  };

  for (const [format, lines] of Object.entries(resolvedDocuments)) {
    test(`folds resolved feedback with ${format} details and reopens it on disk @smoke`, async ({
      page,
    }) => {
      const filePath = writeProjectFile(
        projectDir,
        "resolved.md",
        lines.join("\n"),
      );
      const openIds = () =>
        extractRoughdraftReviewIndex(readProjectFile(projectDir, "resolved.md"))
          .items.filter((item) => item.status !== "resolved")
          .map((item) => item.id)
          .sort();
      expect(openIds()).toEqual(["open"]);

      await openMarkdownFile(page, filePath, "rich-text");

      const done = page.getByTestId("comment-rail-done-resolved");
      await expect(done).toContainText("Why five?");
      await expect(done).toContainText("Resolved: Now eight.");
      await expect(page.getByTestId("comment-rail-s1-resolved")).toContainText(
        "Resolved: Kept.",
      );
      await expect(
        page.getByTestId("comment-rail-open-action-reply"),
      ).toBeVisible();
      await expect(page.getByTestId("comment-rail-open-resolved")).toBeHidden();

      await page.getByTestId("comment-thread-done").click();
      await page.getByTestId("comment-rail-done-action-reopen").click();
      await expect(
        page.getByTestId("comment-rail-done-action-reply"),
      ).toBeVisible();
      await expect.poll(openIds).toEqual(["done", "open"]);

      await page.getByTestId("suggestion-thread-s1").click();
      await page.getByTestId("comment-rail-s1-action-reopen").click();
      await expect.poll(openIds).toEqual(["done", "open", "s1"]);

      await page.reload();
      await expect(
        page.getByTestId("comment-rail-done-action-reply"),
      ).toBeVisible();
      await expect(page.getByTestId("comment-rail-done-resolved")).toBeHidden();
    });
  }

  for (const [kind, id] of [
    ["a comment tied to text", "c1"],
    ["a whole-document comment", "c2"],
  ]) {
    test(`shows an agent's CLI reply to and resolution of ${kind} without a reload @smoke`, async ({
      page,
    }) => {
      const text = `# Plan\n\nShip on {==Friday==}{>>Why Friday?<<}{#c1}.\n`;
      const filePath = writeProjectFile(
        projectDir,
        "plan.md",
        `${text}\n---\ncomments:\n  c1: { by: user, at: "${at}" }\n  c2: { body: Too long., by: user, at: "${at}" }\n`,
      );
      await openMarkdownFile(page, filePath, "rich-text");
      const thread = page.getByTestId(`comment-thread-${id}`);
      await expect(thread).toBeVisible();

      expect(
        await runCli(["reply", filePath, id, "Reworked it.", "--by", "Claude"]),
      ).toBe(0);
      await expect(thread).toContainText("Claude");
      await expect(thread).toContainText("Reworked it.");

      expect(
        await runCli(["resolve", filePath, id, "--summary", "Now shorter"]),
      ).toBe(0);
      await expect(
        page.getByTestId(`comment-rail-${id}-resolved`),
      ).toContainText("Resolved: Now shorter");
      expect(readProjectFile(projectDir, "plan.md").split("\n---\n")[0]).toBe(
        text,
      );
    });
  }

  test("keeps a table whole when the CLI's answer has pipes in it @smoke", async ({
    page,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "table.md",
      `| Phase | Date |\n| --- | --- |\n| Launch | {==Friday==}{>>Why?<<}{id="c1" by="user" at="${at}"} |\n`,
    );
    await openMarkdownFile(page, filePath, "rich-text");
    const cell = richTextEditor(page).getByRole("cell").last();
    await expect(cell).toHaveText("Friday");

    await runCli(["reply", filePath, "c1", "Either works."]);
    await runCli(["resolve", filePath, "c1", "--summary", "Friday | Monday"]);

    await expect(page.getByTestId("comment-rail-c1-resolved")).toContainText(
      "Resolved: Friday | Monday",
    );
    await expect(cell).toHaveText("Friday");

    // The next save from the page keeps it all.
    await cell.click();
    await page.keyboard.press("End");
    await page.keyboard.type("!");
    await expect
      .poll(() => readProjectFile(projectDir, "table.md"))
      .toContain("!");
    const saved = readProjectFile(projectDir, "table.md");
    const { items } = extractRoughdraftReviewIndex(saved);
    expect(items.filter((item) => item.kind !== "suggestion")).toMatchObject([
      { id: "c1", status: "resolved" },
      { id: "c2", parentId: "c1", text: "Either works." },
    ]);
    expect(saved).toContain("resolved: Friday | Monday");
  });

  test("keeps a table and its new comment after a reload when the comment has a pipe @smoke", async ({
    page,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "table-comment.md",
      "Before.\n\n| Phase | Date |\n| --- | --- |\n| Launch | Friday |\n\nAfter.\n",
    );

    await openMarkdownFile(page, filePath, "rich-text");
    const table = richTextEditor(page).getByRole("table");
    await expect(table).toBeVisible();
    await selectRichText(page, "Friday");
    await page.getByTestId("selection-menu-action-comment").click();
    await page.getByTestId("comment-rail-c1-editor").fill("Friday | Monday?");
    await page.getByTestId("comment-rail-c1-action-save").click();

    await expect
      .poll(() => readProjectFile(projectDir, "table-comment.md"))
      .toContain("Friday \\| Monday?");

    await page.reload();
    await expect(richTextEditor(page).getByText("After.")).toBeVisible();
    await expect(table).toBeVisible();
    await expect(page.getByTestId("document-review-rail")).toContainText(
      "Friday | Monday?",
    );

    logE2eEvent("criticmarkup.pipe-comment-reloaded", {
      file: "table-comment.md",
    });
  });

  test("creates a new root comment and saves it to disk @smoke", async ({
    page,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "new-comment.md",
      [
        "# New Comment",
        "",
        "This paragraph has target text to review.",
        "",
      ].join("\n"),
    );

    await openMarkdownFile(page, filePath);
    await selectRichText(page, "target text");
    await page.getByTestId("selection-menu-action-comment").click();
    await page
      .getByTestId("comment-rail-c1-editor")
      .fill("Clarify this phrase.");
    await page.getByTestId("comment-rail-c1-action-save").click();

    await expect
      .poll(() => readProjectFile(projectDir, "new-comment.md"))
      .toMatch(
        /\{==target text==\}\{>>Clarify this phrase\.<<\}\{id="c1" by="user" at="[^"]+"\}/,
      );

    logE2eEvent("criticmarkup.root-comment-saved", {
      file: "new-comment.md",
    });
  });

  test("keeps a comment with a blank line after a reload @smoke", async ({
    page,
  }) => {
    const filePath = writeProjectFile(projectDir, "blank-line.md", "Ship it");
    const editor = richTextEditor(page);
    const thread = page.getByTestId("comment-thread-c1");

    await openMarkdownFile(page, filePath);
    await selectRichText(page, "Ship");
    await page.getByTestId("selection-menu-action-comment").click();
    const commentBox = page.getByTestId("comment-rail-c1-editor");
    await commentBox.click();
    await page.keyboard.type("one");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await page.keyboard.type("two");
    await expect(commentBox).toHaveValue("one\n\ntwo");
    await page.getByTestId("comment-rail-c1-action-save").click();

    await expect
      .poll(() => readProjectFile(projectDir, "blank-line.md"))
      .toContain("{==Ship==}{>>one");
    logE2eEvent("criticmarkup.blank-line-comment-saved", {
      file: "blank-line.md",
      saved: readProjectFile(projectDir, "blank-line.md"),
    });

    await page.reload();
    await expect(editor).toContainText("Ship");
    // Both paragraphs, still apart, and none of the markup in the document.
    await expect(thread).toBeVisible();
    await expect.poll(() => thread.innerText()).toMatch(/^one\n\ntwo$/m);
    await expect(editor).toHaveText("Ship it");
  });

  test("tells the agent about a comment on a word in a code block and leaves the code alone @smoke", async ({
    page,
  }) => {
    const codeFence = [
      "```ts",
      "const retries = 3;",
      "const delay = 500;",
      "run(retries, delay);",
      "```",
    ].join("\n");
    const literalExample = [
      "```text",
      "{==example==}{>>comment<<}{#c1}",
      "```",
    ].join("\n");
    const filePath = writeProjectFile(
      projectDir,
      "code-comment.md",
      [
        "# Retry Policy",
        "",
        codeFence,
        "",
        literalExample,
        "",
        "That is the whole policy.",
        "",
      ].join("\n"),
    );

    await openMarkdownFile(page, filePath);
    await selectRichText(page, "const");
    await page.getByTestId("selection-menu-action-comment").click();
    await page.getByTestId("comment-rail-c1-editor").fill("Why const?");
    await page.getByTestId("comment-rail-c1-action-save").click();

    await expect
      .poll(() => readProjectFile(projectDir, "code-comment.md"))
      .toContain("Why const?");

    const saved = readProjectFile(projectDir, "code-comment.md");
    expect.soft(saved).toContain(codeFence);
    expect.soft(saved).toContain(literalExample);
    expect
      .soft(
        await callTool(
          "roughdraft_get_pending_feedback",
          { documentPath: filePath },
          process.env,
          fetch,
        ),
      )
      .toMatchObject({
        items: [
          {
            id: "c1",
            kind: "comment",
            text: "Why const?",
            anchorText: "const",
            anchorLine: 4,
          },
        ],
      });

    // The command an agent waits on prints it when the review is sent.
    const stateFile = writeProjectFile(
      projectDir,
      "server.json",
      JSON.stringify({
        port: apiPort,
        pid: process.pid,
        startedAt: at,
        url: `http://127.0.0.1:${apiPort}`,
      }),
    );
    const printed: string[] = [];
    const waiting = runCli(["watch", filePath, "--timeout", "15"], {
      env: { ...process.env, ROUGHDRAFT_STATE_FILE: stateFile },
      log: (message) => printed.push(message),
      spawnServerProcess: () => Promise.reject(new Error("No server to reuse")),
    });
    await expect(page.getByTestId("review-handoff-button")).toBeVisible();
    await page.getByTestId("review-handoff-button").click();
    expect(await waiting).toBe(0);
    expect(printed.join("\n")).toContain(
      'Open feedback:\nc1  "const" (line 4)\n    user: Why const?',
    );
    expect(printed.join("\n")).not.toContain("example");
    expect(readProjectFile(projectDir, "code-comment.md")).toBe(saved);

    // The agent's answer shows up on the code without a reload.
    await runCli(["reply", filePath, "c1", "It never changes."]);
    const thread = page.getByTestId("comment-thread-c1");
    await expect(thread).toContainText("It never changes.");
    expect(readProjectFile(projectDir, "code-comment.md")).toContain(codeFence);

    await page.reload();

    await expect(page.getByTestId("document-review-rail")).toContainText(
      "Why const?",
    );
    const anchors = richTextEditor(page).locator(
      ".comment-anchor[data-comment-ids]",
    );
    await expect(anchors).toHaveCount(1);
    await expect(anchors).toHaveText("const");
  });

  test("leaves a code block alone when a reviewer tries to suggest a change in it @smoke", async ({
    page,
  }) => {
    const code = [
      "const retries = 3;",
      "const delay = 500;",
      "run(retries, delay);",
    ].join("\n");
    const source = `# Retry Policy\n\n\`\`\`ts\n${code}\n\`\`\`\n\nAsk before changing the limit.\n`;
    const filePath = writeProjectFile(projectDir, "code-change.md", source);
    const read = () => readProjectFile(projectDir, "code-change.md");

    await openMarkdownFile(page, filePath, "rich-text");
    const selectionMenu = page.getByTestId("selection-menu");

    // Documents open in suggesting mode.
    const hint = page.getByTestId("code-suggestion-hint");
    await selectRichText(page, "limit");
    await expect(selectionMenu).toBeVisible();
    await page.keyboard.press("ControlOrMeta+C");
    for (const [word, edit] of [
      ["500", () => page.keyboard.type("900")],
      ["run", () => page.keyboard.press("Backspace")],
      ["delay", () => page.keyboard.press("ControlOrMeta+X")],
      ["3", () => page.keyboard.press("ControlOrMeta+V")],
    ] as const) {
      await selectRichText(page, word);
      await expect(hint).toBeHidden();
      await edit();
      await expect(hint).toBeVisible();
    }

    // At the end of the code, Enter could start a second block.
    await selectRichText(page, "delay);");
    await expect(hint).toBeHidden();
    await expect(selectionMenu).toBeVisible();
    await page.keyboard.press("ArrowRight");
    await expect(selectionMenu).toBeHidden();
    await page.keyboard.press("Enter");
    await expect(hint).toBeVisible();

    // On the word itself: a right click elsewhere would drop the selection,
    // and deletion and replacement are always disabled without one.
    const word = await selectRichText(page, "retries");
    await page.mouse.click(word.x, word.y, { button: "right" });
    await expect(page.getByTestId("editor-context-menu")).toBeVisible();
    for (const change of ["insertion", "deletion", "replacement"]) {
      // The menu is already open, so a short wait lets one failing run get
      // past all three and still show what reached the file.
      await expect
        .soft(page.getByTestId(`editor-context-menu-action-suggest-${change}`))
        .toBeDisabled({ timeout: 1_000 });
    }
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("editor-context-menu")).toBeHidden();

    // Suggesting still works in prose, and once this is on disk so is
    // anything the code block edits would have written.
    await selectRichText(page, "limit");
    await page.keyboard.type("cap");
    await expect.poll(read).toContain("{~~limit~>cap~~}");

    const saved = read();
    // Apart from the prose suggestion, the file is what it was.
    expect
      .soft(saved.replace(/\{~~limit~>cap~~\}\{[^}]*\}/, "limit"))
      .toBe(source);
    expect
      .soft(extractRoughdraftReviewIndex(saved).items)
      .toMatchObject([
        { kind: "suggestion", originalText: "limit", replacementText: "cap" },
      ]);

    await page.reload();
    await expect(richTextEditor(page)).toContainText(code, {
      useInnerText: true,
    });

    // The reader can do what the hint says without dismissing it first.
    await selectRichText(page, "500");
    await expect(selectionMenu).toBeVisible();
    await page.keyboard.type("900");
    await expect(hint).toBeVisible();
    await page.getByTestId("selection-menu-action-comment").click();
    await expect(page.getByTestId("comment-rail-c1-editor")).toBeFocused();
    await expect(hint).toBeHidden();
  });

  test("doesn't let text be dragged into or out of a code block while suggesting @smoke", async ({
    page,
  }) => {
    const source =
      "Ask before changing the limit.\n\n```ts\nconst delay = 500;\n```\n\nThat is all.\n";
    const filePath = writeProjectFile(projectDir, "code-drag.md", source);
    const read = () => readProjectFile(projectDir, "code-drag.md");

    await openMarkdownFile(page, filePath, "rich-text");
    const editor = richTextEditor(page);
    const hint = page.getByTestId("code-suggestion-hint");
    // Downwards, since the selection menu covers what is above the word.
    for (const [word, target] of [
      ["changing", "delay"],
      ["500", "That"],
    ] as const) {
      const from = await selectRichText(page, word);
      const to = await richTextPoint(page, target);
      await expect(hint).toBeHidden();
      await page.mouse.move(from.x, from.y);
      // Chrome on a Mac only drags text once the button has been held.
      await page.mouse.down();
      await page.waitForTimeout(300);
      await page.mouse.move(to.x, to.y, { steps: 5 });
      await page.mouse.up();
      await expect.soft(hint).toBeVisible();
      await expect
        .soft(editor)
        .toHaveText(
          /^Ask before changing the limit\.const delay = 500;That is all\.$/,
        );
    }

    // Once this is on disk, so is anything the drags would have written.
    await selectRichText(page, "limit");
    await page.keyboard.type("cap");
    await expect.poll(read).toContain("{~~limit~>cap~~}");
    expect(read().replace(/\{~~limit~>cap~~\}\{[^}]*\}/, "limit")).toBe(source);
  });

  test("moves an old comment out of a code block only when the reader says it is one @smoke", async ({
    page,
  }) => {
    const oldComment = `{==const==}{>>Why const?<<}{id="c1" by="user" at="${at}"}`;
    const example = `\`\`\`text\n{==word==}{>>Your comment<<}{id="c2" by="user" at="${at}"}\n\`\`\``;
    // Markdown examples are never offered, even one that shares an id.
    const sameId = `\`\`\`markdown\n{==example==}{>>Example only<<}{id="c1" by="user" at="${at}"}\n\`\`\``;
    const source = `# Guide\n\n${sameId}\n\n\`\`\`ts\n${oldComment} limit = 5;\n\`\`\`\n\nWrite comments like this:\n\n${example}\n`;
    const filePath = writeProjectFile(projectDir, "guide.md", source);
    const read = () => readProjectFile(projectDir, "guide.md");

    await openMarkdownFile(page, filePath, "rich-text");
    const notice = page.getByTestId("comments-in-code");
    await expect(notice).toContainText("Why const?");
    await expect(notice).toContainText("Your comment");
    await expect(notice).not.toContainText("Example only");
    await expect(page.getByTestId("document-review-rail")).toBeHidden();

    // Moving reloads the document, so it waits for a comment being written.
    const move = page.getByTestId("comment-in-code-c1-move");
    await selectRichText(page, "Write comments");
    await page.getByTestId("selection-menu-action-comment").click();
    await expect(move).toBeDisabled();
    await expect(page.getByTestId("comments-in-code-draft-hint")).toBeVisible();
    await page.getByTestId("comment-rail-c3-editor").fill("Shorten this.");
    await page.getByTestId("comment-rail-c3-action-save").click();
    await expect.poll(read).toContain("Shorten this.");
    expect(read()).toContain(oldComment);
    expect(read()).toContain(example);

    // Typing just before the move isn't saved yet, and has to survive it.
    await richTextEditor(page).getByRole("heading", { name: "Guide" }).click();
    await page.keyboard.press("End");
    await page.keyboard.type(" to comments");
    await move.click();

    await expect(page.getByTestId("comment-thread-c1")).toContainText(
      "Why const?",
    );
    await expect.poll(read).toContain("```ts\nconst limit = 5;\n```");
    expect(read()).toContain(example);
    expect(read()).toContain(sameId);
    expect(read()).toContain("# Guide {++to comments++}");
    expect(extractRoughdraftReviewIndex(read()).items).toMatchObject([
      { id: "s1", kind: "suggestion" },
      { id: "c1", text: "Why const?", anchorText: "const" },
      { id: "c3", text: "Shorten this." },
    ]);

    await page.getByTestId("comments-in-code-dismiss").click();
    await expect(notice).toBeHidden();
    expect(read()).toContain(example);
  });

  // Each way in leaves the pointer or focus ready, then returns the last step.
  const comment = {
    source: "# Release plan\n\nShip it on Friday.\n",
    saved: "# {==Release plan==}{>>Whose?<<}\n\nShip it on Friday.\n",
  };
  const commentOnCode = {
    source: "```text\nRelease plan\n```\n\nShip it on Friday.\n",
    saved: "```text\nRelease plan\n```\n\n{>>Whose?<<}\n\nShip it on Friday.\n",
  };
  const reply = {
    source: `# Release plan\n\n{==Ship it==}{>>When?<<}{id="c1" by="AI" at="2026-12-28T10:00:00.000Z"} on Friday.\n`,
    saved:
      "# Release plan\n\n{==Ship it==}{>>When?<<}{>>Whose?<<} on Friday.\n",
  };
  const commentOnSuggestion = {
    source: `# {++Release plan++}{id="s1" by="AI" at="2026-12-28T10:00:00.000Z"}\n\nShip it on Friday.\n`,
    saved: "# {++Release plan++}{>>Whose?<<}\n\nShip it on Friday.\n",
  };
  const suggestionReply = {
    source: `# Release plan\n\nShip it {++early++}{id="s1" by="AI" at="2026-12-28T10:00:00.000Z"} on Friday.\n`,
    saved: "# Release plan\n\nShip it {++early++}{>>Whose?<<} on Friday.\n",
  };
  const pointAt = async (page: Page, target: Locator) => {
    // Hovering waits for the target to stop moving.
    await target.hover();
    return () => [page.mouse.down(), page.mouse.up()];
  };
  // Playwright can scroll a moving button under the pointer while trying to
  // hover it. Measure and point at the menu once it has zoomed to full size.
  async function settledSelectionMenu(page: Page) {
    const menu = page.getByTestId("selection-menu");
    await expect(menu).toBeVisible();
    await menu.evaluate(async (element) => {
      await Promise.allSettled(element.getAnimations().map((a) => a.finished));
    });
    return menu;
  }

  function commentShortcutModifier(page: Page) {
    return page.evaluate(() => {
      const { userAgentData } = navigator as Navigator & {
        userAgentData?: { platform: string };
      };
      const platform = userAgentData?.platform ?? navigator.platform;
      return /mac/i.test(platform) ? "Meta" : "Control";
    });
  }

  const selectPlan = async (page: Page) => {
    await selectRichText(page, "Release plan");
    const menu = await settledSelectionMenu(page);
    return menu.getByTestId("selection-menu-action-comment");
  };
  const waysToComment: {
    name: string;
    doc: { source: string; saved: string };
    width?: number;
    prepare: (page: Page) => Promise<() => Promise<void>[]>;
  }[] = [
    {
      name: "the Comment button",
      doc: comment,
      prepare: async (page) => pointAt(page, await selectPlan(page)),
    },
    {
      name: "the Comment button in a narrow window",
      doc: comment,
      width: 390,
      prepare: async (page) => pointAt(page, await selectPlan(page)),
    },
    {
      name: "the Comment button on a suggestion",
      doc: commentOnSuggestion,
      prepare: async (page) => pointAt(page, await selectPlan(page)),
    },
    {
      name: "the Comment button on code",
      doc: commentOnCode,
      prepare: async (page) => pointAt(page, await selectPlan(page)),
    },
    {
      name: "the comment keyboard shortcut",
      doc: comment,
      prepare: async (page) => {
        await selectPlan(page);
        const modifier = await commentShortcutModifier(page);
        // Held down already, so each step below is a single event.
        await page.keyboard.down(modifier);
        await page.keyboard.down("Alt");
        return () => [
          page.keyboard.down("KeyM"),
          page.keyboard.up("KeyM"),
          page.keyboard.up("Alt"),
          page.keyboard.up(modifier),
        ];
      },
    },
    {
      name: "the right-click menu",
      doc: comment,
      prepare: async (page) => {
        await selectPlan(page);
        await richTextEditor(page)
          .getByRole("heading")
          .click({ button: "right", position: { x: 20, y: 15 } });
        return pointAt(
          page,
          page.getByTestId("editor-context-menu-action-add-comment"),
        );
      },
    },
    {
      name: "Reply",
      doc: reply,
      prepare: async (page) => {
        await richTextEditor(page).getByText("Ship it").click();
        return pointAt(page, page.getByTestId("comment-rail-c1-action-reply"));
      },
    },
    {
      name: "the reply keyboard shortcut",
      doc: reply,
      prepare: async (page) => {
        await richTextEditor(page).getByText("Ship it").click();
        const thread = page.getByTestId("comment-rail-c1");
        await thread.getByText("When?").click();
        await expect(thread).toBeFocused();
        return () => [page.keyboard.press("r")];
      },
    },
    {
      name: "Reply on a suggestion",
      doc: suggestionReply,
      prepare: async (page) => {
        await richTextEditor(page).getByText("early").click();
        return pointAt(page, page.getByTestId("comment-rail-s1-action-reply"));
      },
    },
  ];

  for (const { name, doc, width, prepare } of waysToComment) {
    test(`puts words typed straight after ${name} in the comment @smoke`, async ({
      page,
    }) => {
      if (width) await page.setViewportSize({ width, height: 844 });
      const file = writeProjectFile(projectDir, "plan.md", doc.source);
      await openMarkdownFile(page, file, "rich-text");
      const choose = await prepare(page);

      const devtools = await page.context().newCDPSession(page);
      await devtools.send("Emulation.setCPUThrottlingRate", { rate: 6 });
      // Queued together, so the keys arrive while the click is still being handled.
      await Promise.all([
        ...choose(),
        ...[..."Whose?"].map((key) => page.keyboard.press(key)),
      ]);
      await devtools.send("Emulation.setCPUThrottlingRate", { rate: 1 });

      const commentBox = page
        .getByTestId(/^comment-(rail|banner)-c\d+-editor$/)
        .filter({ visible: true });
      await expect(commentBox).toHaveValue("Whose?");
      await commentBox.press("ControlOrMeta+Enter");
      await expect
        .poll(() =>
          readProjectFile(projectDir, "plan.md").replace(/\{id="[^}]*\}/g, ""),
        )
        .toBe(doc.saved);
    });
  }

  test("keeps the whole sentence when a comment covers it and a suggestion in it @smoke", async ({
    page,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "comment-over-suggestion.md",
      "Use one three.\n",
    );
    const read = () =>
      readProjectFile(projectDir, "comment-over-suggestion.md");

    await openMarkdownFile(page, filePath, "rich-text");
    const editor = richTextEditor(page);
    const commentButton = page.getByTestId("selection-menu-action-comment");
    // The menu shows once the editor has the selection, so the caret that
    // follows it is in the right place.
    await selectRichText(page, "one ");
    await expect(commentButton).toBeVisible();
    await page.keyboard.press("ArrowRight");
    await expect(commentButton).toBeHidden();
    // Documents open in suggesting mode, so typing lands as an insertion.
    await page.keyboard.type("two ");
    await expect.poll(read).toContain("{++two++}");

    await page.keyboard.press("Home");
    await page.keyboard.press("Shift+End");
    await commentButton.click();
    await page.getByTestId("comment-rail-c1-editor").fill("Why these?");
    await page.getByTestId("comment-rail-c1-action-save").click();
    await expect.poll(read).toContain("{>>Why these?<<}");

    const metadata = /\{id="(?:s1|c1)" by="user" at="[^"]+"\}/g;
    expect(read().replace(metadata, "")).toBe(
      "{==Use one {++two++} three.==}{>>Why these?<<}\n",
    );

    await page.reload();
    await expect(editor).toHaveText("Use one two three.");
    await expect(page.getByTestId("document-review-rail")).toContainText(
      "Why these?",
    );
  });

  test.describe("feedback inside text a comment covers", () => {
    test("writes the comment once when text is inserted @smoke", async ({
      page,
    }) => {
      const filePath = await open(
        page,
        `{==Use one two three.==}{>>Why?<<}{id="c1" ${by}}\n`,
      );
      await placeCaretAfter(page, "one");
      await page.keyboard.type("s");

      await expect.poll(read).toContain("{++s++}");
      expect(text()).toBe(
        "{==Use one{++s++}{s1} two three.==}{>>Why?<<}{c1}\n",
      );
      await expectHealthy(filePath, ["c1"]);

      // The comment is about the sentence, so it stays out of the suggestion.
      await expect(page.getByTestId("document-review-rail")).toContainText(
        "Why?",
      );
      await expect(page.getByTestId("suggestion-thread-s1")).not.toContainText(
        "Why?",
      );
    });

    test("keeps a replacement a replacement after a reload @smoke", async ({
      page,
    }) => {
      const filePath = await open(
        page,
        `{==Use one two three.==}{>>Why?<<}{id="c1" ${by}}\n`,
      );
      await select(page, "two");
      await page.keyboard.type("2");

      await expect.poll(read).toContain("s1");
      expect(text()).toBe(
        "{==Use one {~~two~>2~~}{s1} three.==}{>>Why?<<}{c1}\n",
      );
      await expectHealthy(filePath, ["c1"]);

      await page.reload();
      const suggestion = page.getByTestId("suggestion-thread-s1");
      await expect(suggestion).toContainText("Replace:");
      await expect(suggestion).toContainText("two");
      await expect(suggestion).toContainText("2");
    });

    test("writes the comment once when text is pasted or suggested from the menu @smoke", async ({
      page,
    }) => {
      const filePath = await open(
        page,
        `{==Use one two three.==}{>>Why?<<}{id="c1" ${by}}\n`,
      );
      const editor = richTextEditor(page);
      await select(page, "one");
      await editor.evaluate((element) => {
        const clipboardData = new DataTransfer();
        clipboardData.setData("text/plain", "1");
        element.dispatchEvent(
          new ClipboardEvent("paste", { clipboardData, bubbles: true }),
        );
      });
      await expect.poll(read).toContain("{~~one~>1~~}");

      await selectRichText(page, "three");
      await editor.getByText("three.").click({ button: "right" });
      await page
        .getByTestId("editor-context-menu-action-suggest-replacement")
        .click();
      const rail = page.getByTestId("document-review-rail");
      await rail.getByTestId("draft-suggestion-editor").fill("3");
      await rail.getByTestId("draft-suggestion-action-apply").click();

      await expect.poll(read).toContain("s2");
      expect(text()).toBe(
        "{==Use {~~one~>1~~}{s1} two {~~three~>3~~}{s2}.==}{>>Why?<<}{c1}\n",
      );
      await expectHealthy(filePath, ["c1"]);
    });

    test("keeps two comments on their own words when a replacement crosses them @smoke", async ({
      page,
    }) => {
      const filePath = await open(
        page,
        `{==Use one two==}{>>Why?<<}{id="c1" ${by}} {==three four.==}{>>How?<<}{id="c2" ${by}}\n`,
      );
      await select(page, "two", "three");
      await page.keyboard.type("23");

      await expect.poll(read).toContain("~>23~~}");
      expect(text()).toBe(
        "{==Use one {--two--}{s1}==}{>>Why?<<}{c1} {=={~~three~>23~~}{s2} four.==}{>>How?<<}{c2}\n",
      );
      await expectHealthy(filePath, ["c1"]);

      await page.reload();
      const suggestion = page.getByTestId(/^suggestion-thread-/);
      await expect(suggestion).toHaveCount(1);
      await expect(suggestion).toContainText('Replace: "two three" with "23"');
      const rail = page.getByTestId("document-review-rail");
      await expect(rail.getByText("Why?")).toHaveCount(1);
      await expect(rail.getByText("How?")).toHaveCount(1);
    });

    test("puts two comments back on their own words when a replacement through both is rejected @smoke", async ({
      page,
    }) => {
      const original =
        "{==Use one two==}{>>Why?<<}{c1} {==three four.==}{>>How?<<}{c2}\n";
      const filePath = await open(
        page,
        original.replace(/\{(c\d)\}/g, `{id="$1" ${by}}`),
      );
      await select(page, "two", "four.");
      await page.keyboard.type("X");

      await expect.poll(read).toContain("~>X~~}");
      expect(text()).toBe(
        "{==Use one {--two--}{s1}==}{>>Why?<<}{c1} {~~three four.~>X~~}{s2}{>>How?<<}{c2}\n",
      );
      await expectHealthy(filePath, ["c1"]);

      await page.reload();
      await page.getByTestId("comment-rail-s1-action-reject").click();
      await expect.poll(text).toBe(original);
      await expectHealthy(filePath, ["c1"]);
    });

    for (const { way, target, part } of [
      { way: "within it", target: "here", part: 0 },
      { way: "out of it", target: "there", part: 1 },
    ]) {
      test(`writes the comment once when a word is dragged ${way} @smoke`, async ({
        page,
      }) => {
        const filePath = await open(
          page,
          `{==Use this word right here.==}{>>Why?<<}{id="c1" ${by}}\n\nPut it there.\n`,
        );
        await dragWord(page, await richTextPoint(page, target));
        await expect.poll(read).toContain("{++word++}");

        // Which letters it lands between depends on the font.
        const dropped = /(?<=\w){\+\+word\+\+}{s2}(?=\w)/;
        expect(text().split("==}")[part]).toMatch(dropped);
        expect(text().replace(dropped, "")).toBe(
          "{==Use this {--word--}{s1} right here.==}{>>Why?<<}{c1}\n\nPut it there.\n",
        );
        await expectHealthy(filePath, ["c1"]);
      });
    }

    for (const { way, markdown, words, body, saved, covered } of [
      {
        way: "inside it",
        markdown: "{==Use one two three.==}{>>Why?<<}{c1}\n",
        words: "two",
        body: "Which two?",
        saved:
          "{==Use one ==}{>>Why?<<}{c1}{==two==}{#c1}{>>Which two?<<}{c2}{== three.==}{#c1}\n",
        covered: "Use one two three.",
      },
      {
        way: "across its end",
        markdown: "{==Use one two==}{>>Why?<<}{c1} three.\n",
        words: "two three",
        body: "How?",
        saved:
          "{==Use one ==}{>>Why?<<}{c1}{==two==}{#c1}{>>How?<<}{c2}{== three==}{#c2}.\n",
        covered: "Use one two",
      },
    ]) {
      test(`writes the comment once when another is made ${way} @smoke`, async ({
        page,
      }) => {
        const filePath = await open(
          page,
          markdown.replace("{c1}", `{id="c1" ${by}}`),
        );
        await addComment(page, words, body);
        expect(text()).toBe(saved);
        await expectHealthy(filePath, ["c1", "c2"]);

        await page.reload();
        const wordsUnder = (id: string) => async () => {
          const anchors = richTextEditor(page).locator(
            `[data-comment-ids*='"${id}"']`,
          );
          return (await anchors.allTextContents()).join("");
        };
        await expect.poll(wordsUnder("c1")).toBe(covered);
        await expect.poll(wordsUnder("c2")).toBe(words);
        const rail = page.getByTestId("document-review-rail");
        await expect(rail.getByText("Why?")).toHaveCount(1);
        await expect(rail.getByText(body)).toHaveCount(1);
      });
    }

    for (const { across, markdown, saved, edited } of [
      {
        across: "paragraphs",
        markdown: "Use one two.\n\nThree four.\n",
        saved: "Use one {==two.==}{>>Why?<<}{c1}\n\n{==Three==}{#c1} four.\n",
        edited:
          "Use one {==two.==}{>>Why?<<}{c1}\n\n{==Three==}{#c1} four{++X++}{s1}.\n",
      },
      {
        across: "list items",
        markdown: "- Use one two.\n- Three four.\n",
        saved: "- Use one {==two.==}{>>Why?<<}{c1}\n- {==Three==}{#c1} four.\n",
        edited:
          "- Use one {==two.==}{>>Why?<<}{c1}\n- {==Three==}{#c1} four{++X++}{s1}.\n",
      },
    ]) {
      test(`writes a comment once when it covers two ${across} @smoke`, async ({
        page,
      }) => {
        const filePath = await open(page, markdown);
        await select(page, "two.", "Three");
        await page.getByTestId("selection-menu-action-comment").click();
        await page.getByTestId("comment-rail-c1-editor").fill("Why?");
        await page.getByTestId("comment-rail-c1-action-save").click();
        await expect.poll(read).toContain("{>>Why?<<}");
        expect(text()).toBe(saved);
        await expectHealthy(filePath, ["c1"]);

        await page.reload();
        const anchors = richTextEditor(page).locator(
          ".comment-anchor[data-comment-ids]",
        );
        await expect(anchors).toHaveText(["two.", "Three"]);
        const rail = page.getByTestId("document-review-rail");
        await expect(rail.getByText("Why?")).toHaveCount(1);

        // The first block is untouched, and still holds the comment itself.
        await placeCaretAfter(page, "four");
        await page.keyboard.type("X");
        await expect.poll(read).toContain("{++X++}");
        expect(text()).toBe(edited);
        await expectHealthy(filePath, ["c1"]);
      });
    }

    test("resolves only the outer comment when another was made inside it @smoke", async ({
      page,
    }) => {
      const filePath = await open(
        page,
        `{==Use one two three.==}{>>Why?<<}{id="c1" ${by}}\n`,
      );
      await addComment(page, "two", "Which two?");
      expect(await runCli(["resolve", filePath, "c1"])).toBe(0);

      const { items } = extractRoughdraftReviewIndex(read());
      expect(items.map(({ id, status }) => ({ id, status }))).toEqual([
        { id: "c1", status: "resolved" },
        { id: "c2", status: null },
      ]);
    });

    test("keeps the comment apart from a suggestion in it in a narrow window @smoke", async ({
      page,
    }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      const filePath = await open(
        page,
        `{==Use one {~~two~>twelve~~}{id="s1" ${by}} three.==}{>>Why?<<}{id="c1" ${by}}\n`,
      );
      const box = page.getByTestId("document-comment-fallback");
      const tap = async (word: string) => {
        const { x, y } = await richTextPoint(page, word);
        await page.mouse.click(x, y);
      };

      await tap("one");
      await expect(box).toContainText("Why?");
      await expect(box).not.toContainText("Replace:");

      await tap("twelve");
      await expect(box).toContainText("Replace:");
      await box.getByTestId("comment-banner-s1-action-reply").click();
      await expect(box.getByTestId("comment-banner-c2-editor")).toBeFocused();
      await page.keyboard.type("Agreed.");
      await box.getByTestId("comment-banner-c2-action-save").click();

      await expect.poll(read).toContain("Agreed.");
      expect(text()).toBe(
        "{==Use one {~~two~>twelve~~}{s1}{>>Agreed.<<}{c2} three.==}{>>Why?<<}{c1}\n",
      );
      await expectHealthy(filePath, ["c1"]);
    });

    test("writes the comment once when a suggestion in it gets a reply @smoke", async ({
      page,
    }) => {
      const filePath = await open(
        page,
        `{==Use one {++two++}{id="s1" ${by}} three.==}{>>Why?<<}{id="c1" ${by}}\n`,
      );
      await page.getByTestId("comment-rail-s1-action-reply").click();
      await page.getByTestId("comment-rail-c2-editor").fill("Agreed.");
      await page.getByTestId("comment-rail-c2-action-save").click();

      await expect.poll(read).toContain("Agreed.");
      expect(text()).toBe(
        "{==Use one {++two++}{s1}{>>Agreed.<<}{c2} three.==}{>>Why?<<}{c1}\n",
      );
      expect(read()).toMatch(/id="c2"[^}]* re="s1"/);
      await expectHealthy(filePath, ["c1"]);

      await page.reload();
      const rail = page.getByTestId("document-review-rail");
      await expect(rail.getByText("Why?")).toHaveCount(1);
      await expect(rail.getByText("Agreed.")).toHaveCount(1);

      await placeCaretAfter(page, "Use");
      await page.keyboard.type("!");
      await expect.poll(read).toContain("{++!++}");
      expect(text()).toBe(
        "{==Use{++!++}{s2} one {++two++}{s1}{>>Agreed.<<}{c2} three.==}{>>Why?<<}{c1}\n",
      );
      await expectHealthy(filePath, ["c1"]);
    });
  });

  test.describe("suggestions stay in one piece", () => {
    const answer = async (page: Page, id: string, action: string) => {
      await page.getByTestId(`comment-rail-${id}-action-${action}`).click();
      await expect.poll(read).not.toContain(`id="${id}"`);
    };

    for (const { action, expected } of [
      { action: "accept", expected: "Use {++X++}{s2} two.\n" },
      { action: "reject", expected: "Use one{++X++}{s2} two.\n" },
    ]) {
      test(`when typing inside struck-out text, then ${action}ing the deletion @smoke`, async ({
        page,
      }) => {
        const filePath = await open(
          page,
          `Use {--one--}{id="s1" ${by}} two.\n`,
        );
        await placeCaretAfter(page, "o");
        await page.keyboard.type("X");

        await expect.poll(read).toContain("{++X++}");
        expect(text()).toBe("Use {--one--}{s1}{++X++}{s2} two.\n");
        await expectHealthy(filePath);

        await page.reload();
        await answer(page, "s1", action);
        expect(text()).toBe(expected);
        await expectHealthy(filePath);
      });
    }

    for (const { id, action, expected } of [
      { id: "s1", action: "reject", expected: "Use one {~~two~>X~~}{s2}.\n" },
      { id: "s2", action: "reject", expected: "Use {--one--}{s1} two.\n" },
      { id: "s1", action: "accept", expected: "Use {~~two~>X~~}{s2}.\n" },
      { id: "s2", action: "accept", expected: "Use {--one--}{s1} X.\n" },
    ]) {
      test(`when replacing from struck-out text into the words after it, then ${action}ing ${id} @smoke`, async ({
        page,
      }) => {
        const filePath = await open(
          page,
          `Use {--one--}{id="s1" ${by}} two.\n`,
        );
        await select(page, "ne two");
        await page.keyboard.type("X");

        await expect.poll(read).toContain("~>X~~}");
        expect(text()).toBe("Use {--one--}{s1} {~~two~>X~~}{s2}.\n");
        await expectHealthy(filePath);

        await page.reload();
        await answer(page, id, action);
        expect(text()).toBe(expected);
        await expectHealthy(filePath);
      });
    }

    for (const { name, lineBreak } of [
      { name: "two spaces", lineBreak: "  \n" },
      { name: "a backslash", lineBreak: "\\\n" },
    ]) {
      const original = `Use one two${lineBreak}three four.\n`;
      for (const { action, expected } of [
        { action: "accept", expected: "Use one X four.\n" },
        { action: "reject", expected: original },
      ]) {
        test(`when replacing text across a line break made with ${name}, then ${action}ing it @smoke`, async ({
          page,
        }) => {
          const filePath = await open(page, original);
          await select(page, "two", "three");
          await page.keyboard.type("X");

          await expect.poll(read).toContain("X");
          expect(text()).toBe(
            `Use one {~~two${lineBreak}three~>X~~}{s1} four.\n`,
          );
          await expectHealthy(filePath);

          await page.reload();
          await answer(page, "s1", action);
          expect(text()).toBe(expected);
          await expectHealthy(filePath);
        });
      }
    }

    for (const { change, saved, accepted } of [
      {
        change: "deletion",
        saved: "Use one {--two  \nthree--}{s1} four.\n",
        accepted: "Use one four.\n",
      },
      {
        change: "replacement",
        saved: "Use one {~~two  \nthree~>X~~}{s1} four.\n",
        accepted: "Use one X four.\n",
      },
    ]) {
      test(`when accepting a ${change} suggested from the menu across a line break @smoke`, async ({
        page,
      }) => {
        await open(page, "Use one two  \nthree four.\n");
        await select(page, "two", "three");
        await richTextEditor(page)
          .getByText("three four.")
          .click({ button: "right", position: { x: 10, y: 34 } });
        await page
          .getByTestId(`editor-context-menu-action-suggest-${change}`)
          .click();
        if (change === "replacement") {
          const rail = page.getByTestId("document-review-rail");
          await rail.getByTestId("draft-suggestion-editor").fill("X");
          await rail.getByTestId("draft-suggestion-action-apply").click();
        }
        await expect.poll(read).toContain("s1");
        expect(text()).toBe(saved);

        await answer(page, "s1", "accept");
        expect(text()).toBe(accepted);
      });
    }

    test("when Backspace at the start of a line removes only the break @smoke", async ({
      page,
    }) => {
      const original = "Use one  \ntwo.\n";
      const filePath = await open(page, original);
      await select(page, "two");
      await page.keyboard.press("ArrowLeft");
      await expect(
        page.getByTestId("selection-menu-action-comment"),
      ).toBeHidden();
      await page.keyboard.press("Backspace");

      await expect.poll(read).toContain("s1");
      expect(text()).toBe("Use one{--  \n--}{s1}two.\n");
      await expectHealthy(filePath);

      await page.reload();
      await expect(page.getByTestId("suggestion-thread-s1")).toContainText(
        "Line break",
      );
      await answer(page, "s1", "reject");
      expect(text()).toBe(original);
    });

    test("when a word is dropped inside struck-out text @smoke", async ({
      page,
    }) => {
      const filePath = await open(
        page,
        `Use this word right {--there--}{id="s1" ${by}} now.\n`,
      );
      // The document moves over as the rail opens.
      let target = await richTextPoint(page, "there");
      await expect(async () => {
        const last = target;
        await page.waitForTimeout(100);
        target = await richTextPoint(page, "there");
        expect(target).toEqual(last);
        await expect(page.getByTestId("suggestion-thread-s1")).toBeVisible();
      }).toPass();
      await dragWord(page, target);

      await expect.poll(read).toContain("{++word++}");
      expect(text()).toBe(
        "Use this {--word--}{s2} right {--there--}{s1}{++word++}{s3} now.\n",
      );
      await expectHealthy(filePath);
    });
  });

  test("animates the document layout when the review rail appears and disappears @smoke", async ({
    page,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "layout-animation.md",
      [
        "# Layout Animation",
        "",
        "This paragraph has target text to review.",
        "",
      ].join("\n"),
    );

    await page.emulateMedia({ reducedMotion: "no-preference" });
    await openMarkdownFile(page, filePath);
    await selectRichText(page, "target text");
    const rail = page.getByTestId("document-review-rail");
    await expect(rail).toBeHidden();
    const editorLeft = () =>
      richTextEditor(page).evaluate(
        (element) => element.getBoundingClientRect().left,
      );
    const centeredLeft = await editorLeft();

    // Register before clicking so an entire transition can finish between Playwright calls.
    const transitions = await page.evaluateHandle(() => {
      const completed = { header: 0, shell: 0 };
      for (const part of ["header", "shell"] as const) {
        const element = document.querySelector(
          `[data-testid="document-page-${part}"]`,
        );
        if (!element) throw new Error(`Missing document page ${part}`);
        element.addEventListener("transitionend", (event) => {
          if (
            event instanceof TransitionEvent &&
            event.target === element &&
            event.propertyName === "transform"
          ) {
            completed[part] += 1;
          }
        });
      }
      return completed;
    });

    await page.getByTestId("selection-menu-action-comment").click();
    await expect(rail).toBeVisible();
    await expect
      .poll(() => transitions.jsonValue(), {
        message: "Document shifts left as the rail opens",
      })
      .toEqual({ header: 1, shell: 1 });
    const openLeft = await editorLeft();
    expect(openLeft).toBeLessThan(centeredLeft);

    await page
      .getByTestId("comment-rail-c1-editor")
      .fill("Clarify this phrase.");
    await page.getByTestId("comment-rail-c1-action-save").click();

    await page.getByTestId("comment-rail-c1-action-delete-thread").click();
    await expect(rail).toBeHidden();
    await expect
      .poll(() => transitions.jsonValue(), {
        message: "Document recenters as the rail closes",
      })
      .toEqual({ header: 2, shell: 2 });
    const closedLeft = await editorLeft();
    expect(closedLeft).toBe(centeredLeft);

    logE2eEvent("criticmarkup.layout-animation", {
      transitions: await transitions.jsonValue(),
      centeredLeft,
      openLeft,
      closedLeft,
    });
  });

  test.describe("phone editor menus", () => {
    test.use({
      hasTouch: true,
      isMobile: true,
      userAgent: devices["iPhone 13"].userAgent,
      viewport: { width: 390, height: 844 },
    });

    test("keeps the link popover usable while scrolling @smoke", async ({
      page,
    }) => {
      const paragraphs = "Project notes.\n\n".repeat(30);
      const filePath = writeProjectFile(
        projectDir,
        "links.md",
        `${paragraphs}[Docs](https://example.com)\n\n${paragraphs}`,
      );
      await openMarkdownFile(page, filePath);
      await page.getByTestId("document-mode-trigger").click();
      await page.getByTestId("document-mode-option-editing").click();
      const link = richTextEditor(page).getByRole("link", { name: "Docs" });
      await link.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await link.tap();

      const popover = page.getByTestId("link-popover");
      const url = page.getByTestId("link-url-input");
      const open = page.getByTestId("link-action-open");
      const remove = page.getByTestId("link-action-delete");
      await expect(url).toHaveValue("https://example.com");
      await expect(popover).toBeInViewport({ ratio: 1 });
      await url.tap();
      writeProjectFile(projectDir, "updated.md", "Updated docs.\n");
      await url.fill("updated.md");

      const top = () =>
        popover.evaluate((el) => el.getBoundingClientRect().top);
      const before = await top();
      await link.evaluate((el) => el.scrollIntoView({ block: "end" }));
      await expect.poll(top).toBeGreaterThan(before);
      for (const control of [popover, url, open, remove]) {
        await expect(control).toBeInViewport({ ratio: 1 });
      }
      await expect(url).toHaveValue("updated.md");

      const opened = page.context().waitForEvent("page");
      await open.tap();
      const tab = await opened;
      await expect(richTextEditor(tab)).toContainText("Updated docs.");
      await tab.close();

      await link.tap();
      await expect(url).toHaveValue("updated.md");
      await remove.tap();
      await expect(popover).toBeHidden();
      await expect(link).toHaveCount(0);
    });

    test("stays on screen and saves a replacement for a short heading @smoke", async ({
      page,
    }) => {
      const filePath = writeProjectFile(
        projectDir,
        "plan.md",
        "# Plan\n\n## Section 20\n",
      );
      await openMarkdownFile(page, filePath);
      await selectRichText(page, "Section 20");

      const menu = await settledSelectionMenu(page);
      logE2eEvent("selection-menu.phone", {
        bounds: await menu.boundingBox(),
        viewport: page.viewportSize(),
      });
      await expect(menu).toBeInViewport({ ratio: 1 });
      await menu.getByTestId("selection-menu-action-suggest-replacement").tap();
      const dock = page.getByTestId("document-comment-fallback");
      await expect(dock.getByTestId("draft-suggestion-editor")).toBeFocused();
      await page.keyboard.type("Next steps");
      await dock.getByTestId("draft-suggestion-action-apply").tap();
      await expect
        .poll(() => readProjectFile(projectDir, "plan.md"))
        .toContain("## {~~Section 20~>Next steps~~}");
    });
  });

  test("shows tooltips for selection menu formatting actions", async ({
    page,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "selection-tooltips.md",
      [
        "# Selection Tooltips",
        "",
        "This paragraph has target text to review.",
        "",
      ].join("\n"),
    );

    await openMarkdownFile(page, filePath);
    await selectRichText(page, "target text");

    await page.getByTestId("selection-menu-action-bold").hover();
    await expect(page.getByTestId("selection-menu-action-tooltip")).toHaveText(
      "Bold",
    );

    await expect(
      page.getByTestId("selection-menu-action-suggest-insertion"),
    ).toHaveCount(0);
    await expect(
      page.getByTestId("selection-menu-action-suggest-deletion"),
    ).toHaveCount(0);
    await expect(
      page.getByTestId("selection-menu-action-suggest-replacement"),
    ).toHaveCount(0);

    await page.getByTestId("selection-menu-action-comment").hover();
    await expect(page.getByTestId("selection-menu-action-tooltip")).toHaveCount(
      0,
    );
  });

  test("deleting a suggestion without replies restores the original text on disk @smoke", async ({
    page,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "delete-suggestion.md",
      [
        "Order by {~~ten~>noon~~}{#s1}.",
        "",
        "---",
        "suggestions:",
        `  s1: { by: AI, at: "${at}" }`,
        "",
      ].join("\n"),
    );

    await openMarkdownFile(page, filePath);
    await page.getByTestId("comment-rail-s1-action-delete-thread").click();

    await expect
      .poll(() => readProjectFile(projectDir, "delete-suggestion.md").trim())
      .toBe("Order by ten.");
    await expect(page.getByTestId("suggestion-thread-s1")).toBeHidden();
  });

  test("deleting a reply keeps the suggestion and its other replies until the thread is deleted @smoke", async ({
    page,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "suggestion-replies.md",
      [
        "Order by {~~ten~>noon~~}{#s1}.",
        "",
        "---",
        "comments:",
        `  c1: { body: Too late., re: s1, by: user, at: "${at}" }`,
        `  c2: { body: Check with Sam., re: s1, by: user, at: "${at}" }`,
        "suggestions:",
        `  s1: { by: AI, at: "${at}" }`,
        "",
      ].join("\n"),
    );
    const read = () => readProjectFile(projectDir, "suggestion-replies.md");

    await openMarkdownFile(page, filePath);
    await page.getByTestId("comment-rail-c1-action-delete").click();
    await expect.poll(read).not.toContain("Too late.");
    expect(read()).toContain("{~~ten~>noon~~}{#s1}");
    expect(read()).toContain("Check with Sam.");

    await page.getByTestId("comment-rail-s1-action-delete-thread").click();
    await expect.poll(() => read().trim()).toBe("Order by ten.");
  });

  test("accepts and rejects suggested changes on disk @smoke", async ({
    page,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "suggestions.md",
      [
        "# Suggestion Review",
        "",
        'Keep {++clear wording++}{id="s1" by="user" at="2026-04-23T18:00:00.000Z"} here.',
        "",
        'Remove {--drafty --}{id="s2" by="user" at="2026-04-23T18:01:00.000Z"}there.',
        "",
      ].join("\n"),
    );

    await openMarkdownFile(page, filePath);
    await expect(page.locator('[data-critic-change-id="s1"]')).toBeVisible();

    await page.getByTestId("comment-rail-s1-action-accept").click();
    await expect
      .poll(() => readProjectFile(projectDir, "suggestions.md"))
      .toContain("Keep clear wording here.");

    await page.getByTestId("comment-rail-s2-action-reject").click();
    await expect
      .poll(() => readProjectFile(projectDir, "suggestions.md"))
      .toContain("Remove drafty there.");
    expect(readProjectFile(projectDir, "suggestions.md")).not.toContain("{++");
    expect(readProjectFile(projectDir, "suggestions.md")).not.toContain("{--");

    logE2eEvent("criticmarkup.suggestions-applied", {
      file: "suggestions.md",
    });
  });

  test.describe("details blocks", () => {
    const source = [
      "# Offsite",
      "",
      "Before.",
      "",
      "<details><summary><b>Budget notes</b></summary>",
      "",
      "Lunch costs **forty** dollars.",
      "",
      "* Room",
      "* Van",
      "",
      "</details>",
      "",
      "After.",
      "",
    ].join("\n");

    test("takes a comment on a word inside, and keeps it after a reload @smoke", async ({
      page,
    }) => {
      const filePath = writeProjectFile(projectDir, "details.md", source);
      const read = () => readProjectFile(projectDir, "details.md");
      const rail = page.getByTestId("document-review-rail");

      await openMarkdownFile(page, filePath);
      const editor = richTextEditor(page);
      await expect(editor.getByText("Budget notes")).toBeVisible();
      await expect(editor.getByRole("listitem")).toHaveCount(2);
      await expect(editor).not.toContainText("<");
      await expect(editor).not.toContainText("*");

      await selectRichText(page, "dollars");
      await page.getByTestId("selection-menu-action-comment").click();
      await page.getByTestId("comment-rail-c1-editor").fill("Per person?");
      await page.getByTestId("comment-rail-c1-action-save").click();

      await expect
        .poll(read)
        .toMatch(/\{==dollars==\}\{>>Per person\?<<\}\{id="c1"[^}]*\}/);
      // Taking the comment out again gives back the file as it was.
      expect(read().replace(/\{==(.*?)==\}\{>>.*?<<\}\{[^}]*\}/, "$1")).toBe(
        source,
      );

      await page.reload();
      await expect(rail).toContainText("Per person?");
      await expect(
        editor.locator(".comment-anchor[data-comment-ids]"),
      ).toHaveText("dollars");
      logE2eEvent("criticmarkup-review.details-comment", {
        file: "details.md",
      });
    });

    test("folds without changing the file, and opens for a comment picked in the rail @smoke", async ({
      page,
    }) => {
      const commented = source.replace(
        "Van",
        '{==Van==}{>>Whose?<<}{id="c1" by="user" at="2026-04-23T18:00:00.000Z"}',
      );
      const filePath = writeProjectFile(projectDir, "fold.md", commented);

      await openMarkdownFile(page, filePath);
      const editor = richTextEditor(page);
      const van = editor.getByText("Van");
      const thread = page.getByTestId("comment-thread-c1");
      const toggle = page.getByTestId("details-toggle");
      await expect(van).toBeVisible();
      await expect(thread).toBeVisible();
      const heading = editor.getByText("Budget notes");
      const gapTo = async (text: Locator) =>
        Math.round(
          ((await thread.boundingBox())?.y ?? 0) -
            ((await text.boundingBox())?.y ?? 0),
        );
      // Cards slide into place.
      await page.waitForTimeout(500);
      const gapWhenOpen = await gapTo(van);

      await toggle.click();
      await expect(van).toBeHidden();
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      // The comment waits beside the closed block, not at the top of the page.
      await page.waitForTimeout(500);
      await expect
        .poll(async () => Math.abs((await gapTo(heading)) - gapWhenOpen))
        .toBeLessThan(20);

      await thread.click();
      await expect(van).toBeVisible();
      await page.waitForTimeout(1_500);
      expect(readProjectFile(projectDir, "fold.md")).toBe(commented);
    });

    test("takes comments and replies around a badge in the heading @smoke", async ({
      page,
    }) => {
      const badge = '<img src="https://a.test/ci.svg" alt="CI">';
      const badged = source.replace(
        "<b>Budget notes</b>",
        `Budget ${badge} notes`,
      );
      const filePath = writeProjectFile(projectDir, "badge.md", badged);
      const read = () => readProjectFile(projectDir, "badge.md");
      const withoutComments = () =>
        read().replace(/\{==(.*?)==\}(?:\{>>.*?<<\}\{[^}]*\})+/g, "$1");
      const rail = page.getByTestId("document-review-rail");
      const write = async (id: string, text: string) => {
        await page.getByTestId(`comment-rail-${id}-editor`).fill(text);
        await page.getByTestId(`comment-rail-${id}-action-save`).click();
        await expect.poll(read).toContain(`{>>${text}<<}`);
      };

      await openMarkdownFile(page, filePath);
      const editor = richTextEditor(page);
      await expect(editor.getByRole("img", { name: "CI" })).toBeVisible();
      await expect(editor.getByRole("listitem")).toHaveCount(2);

      await selectRichText(page, "dollars");
      await page.getByTestId("selection-menu-action-comment").click();
      await write("c1", "Per person?");
      await editor
        .getByText("Budget")
        .click({ clickCount: 3, position: { x: 20, y: 8 } });
      await page.getByTestId("selection-menu-action-comment").click();
      await write("c2", "Whose?");
      await page.getByTestId("comment-rail-c2-action-reply").click();
      await write("c3", "Ours.");

      // One anchor around the badge, not one on each side of it.
      expect(read()).toContain(`<summary>{==Budget ${badge} notes==}{>>Whose?`);
      expect(read().match(/>>Whose\?</g)).toHaveLength(1);
      expect(withoutComments()).toBe(badged);

      await page.reload();
      await expect(rail).toContainText("Per person?");
      await expect(rail).toContainText("Ours.");
      await page.getByTestId("comment-thread-c2").click();
      await page.getByTestId("comment-rail-c2-action-delete-thread").click();
      await expect.poll(read).not.toContain("Whose?");
      expect(withoutComments()).toBe(badged);
    });

    test("takes suggestions in the heading and the body @smoke", async ({
      page,
    }) => {
      const filePath = writeProjectFile(projectDir, "suggest.md", source);
      const read = () => readProjectFile(projectDir, "suggest.md");

      await openMarkdownFile(page, filePath);
      const editor = richTextEditor(page);
      await editor.getByText("Budget notes").click();
      await page.keyboard.press("End");
      await page.keyboard.type(" (draft)");
      await expect
        .poll(read)
        .toMatch(
          /<b>Budget notes \{\+\+\(draft\)\+\+\}\{[^}]*\}<\/b><\/summary>\n\nLunch/,
        );

      await page.keyboard.press("Enter");
      await page.keyboard.type("Ask Sam.");
      await expect
        .poll(read)
        .toMatch(
          /<\/summary>\n\n\{\+\+\W*Ask Sam\.\+\+\}\{[^}]*\}\n\nLunch costs/,
        );
    });
  });
});
