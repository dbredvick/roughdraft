import { expect, type Locator, test } from "@playwright/test";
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
  writeProjectFile,
} from "./helpers";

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

    await selectRichText(page, "retries");
    // On the word itself: a right click elsewhere would drop the selection,
    // and deletion and replacement are always disabled without one.
    const word = await page.evaluate(() => {
      const box = getSelection()?.getRangeAt(0).getBoundingClientRect();
      if (!box) throw new Error("Nothing is selected");
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    });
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
    const middleOf = async (word: string) => {
      await selectRichText(page, word);
      return page.evaluate(() => {
        const box = getSelection()?.getRangeAt(0).getBoundingClientRect();
        if (!box) throw new Error("Nothing is selected");
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      });
    };

    // Downwards, since the selection menu covers what is above the word.
    for (const [word, target] of [
      ["changing", "delay"],
      ["500", "That"],
    ] as const) {
      const to = await middleOf(target);
      const from = await middleOf(word);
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
    const source = `# Guide\n\n\`\`\`ts\n${oldComment} limit = 5;\n\`\`\`\n\nWrite comments like this:\n\n${example}\n`;
    const filePath = writeProjectFile(projectDir, "guide.md", source);
    const read = () => readProjectFile(projectDir, "guide.md");

    await openMarkdownFile(page, filePath, "rich-text");
    const notice = page.getByTestId("comments-in-code");
    await expect(notice).toContainText("Why const?");
    await expect(notice).toContainText("Your comment");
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
