import { expect, type Locator, type Page, test } from "@playwright/test";
import { extractRoughdraftReviewIndex } from "../../rfm/src/index";
import { runCli } from "../../server/src/cli";
import {
  createMarkdownProject,
  logE2eEvent,
  openMarkdownFile,
  readProjectFile,
  removeMarkdownProject,
  richTextEditor,
  selectRichText,
  writeProjectFile,
} from "./helpers";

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

    // At the bottom edge, where the comment box could cover it.
    await heading.evaluate((element) =>
      element.scrollIntoView({ block: "end" }),
    );
    await selectRichText(page, "Section 140");
    await page.getByTestId("selection-menu-action-comment").click();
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

  for (const { place, text } of [
    { place: "mid-document", text: "Section 20" },
    { place: "on the last line", text: "The last words." },
  ]) {
    test(`keeps the comment box and its text above a phone's keyboard ${place} @smoke`, async ({
      page,
    }) => {
      // No desktop browser shows a keyboard, so stand in for what a phone reports.
      await page.addInitScript(() => {
        const viewport = Object.assign(new EventTarget(), {
          height: 844,
          offsetTop: 0,
          scale: 1,
        });
        Object.defineProperty(window, "visualViewport", { value: viewport });
      });
      const sections = Array.from(
        { length: 40 },
        (_, index) => `## Section ${index + 1}\n`,
      );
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
      const visibleHeight = 420;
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

      await target.evaluate((element) =>
        element.scrollIntoView({ block: "center" }),
      );
      await selectRichText(page, text);
      await page.getByTestId("selection-menu-action-comment").click();
      await expect(page.getByTestId("comment-banner-c1-editor")).toBeFocused();

      await page.evaluate((height) => {
        const viewport = window.visualViewport;
        if (!viewport) throw new Error("No visual viewport");
        Object.assign(viewport, { height });
        viewport.dispatchEvent(new Event("resize"));
      }, visibleHeight);
      await expectAboveBox(target);

      // Long enough that the box reaches its full height.
      for (let line = 1; line <= 15; line += 1) {
        await page.keyboard.type(`Line ${line}`);
        await page.keyboard.press("Enter");
      }
      await expectAboveBox(target);
      await expect(
        page.getByTestId("comment-banner-c1-action-save"),
      ).toBeInViewport({ ratio: 1 });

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

  // Each way in leaves the pointer or focus ready, then returns the last step.
  const comment = {
    source: "# Release plan\n\nShip it on Friday.\n",
    saved: "# {==Release plan==}{>>Whose?<<}\n\nShip it on Friday.\n",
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
  const selectHeading = async (page: Page) => {
    await selectRichText(page, "Release plan");
    const button = page.getByTestId("selection-menu-action-comment");
    await expect(button).toBeVisible();
    return button;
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
      prepare: async (page) => pointAt(page, await selectHeading(page)),
    },
    {
      name: "the Comment button in a narrow window",
      doc: comment,
      width: 390,
      prepare: async (page) => pointAt(page, await selectHeading(page)),
    },
    {
      name: "the Comment button on a suggestion",
      doc: commentOnSuggestion,
      prepare: async (page) => pointAt(page, await selectHeading(page)),
    },
    {
      name: "the comment keyboard shortcut",
      doc: comment,
      prepare: async (page) => {
        await selectHeading(page);
        const modifier = await page.evaluate(() => {
          const { userAgentData } = navigator as Navigator & {
            userAgentData?: { platform: string };
          };
          const platform = userAgentData?.platform ?? navigator.platform;
          return /mac/i.test(platform) ? "Meta" : "Control";
        });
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
        await selectHeading(page);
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
});
