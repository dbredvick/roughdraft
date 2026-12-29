import { expect, type Locator, type Page, test } from "@playwright/test";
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

const apiPort = Number(process.env.API_PORT ?? 4317);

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
    const expectHeadingAboveBox = () =>
      expect(async () => {
        const headingBox = await heading.boundingBox();
        const commentBox = await box.boundingBox();
        if (!headingBox || !commentBox) throw new Error("Not on the page");
        const headingBottom = headingBox.y + headingBox.height;
        expect(headingBox.y, "heading top").toBeGreaterThanOrEqual(0);
        expect(headingBottom, "heading bottom").toBeLessThanOrEqual(
          commentBox.y,
        );
      }).toPass({ timeout: 5_000 });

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
  const selectPlan = async (page: Page) => {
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
