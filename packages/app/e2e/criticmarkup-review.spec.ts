import { expect, test } from "@playwright/test";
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

test.describe("CriticMarkup review flows", () => {
  let projectDir: string;

  test.beforeEach(() => {
    projectDir = createMarkdownProject("criticmarkup");
  });

  test.afterEach(() => {
    removeMarkdownProject(projectDir);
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

  test("shows an agent's reply and resolution from the CLI without a reload @smoke", async ({
    page,
  }) => {
    const text = `# Plan\n\nShip on {==Friday==}{>>Why Friday?<<}{#c1}.\n`;
    const filePath = writeProjectFile(
      projectDir,
      "plan.md",
      `${text}\n---\ncomments:\n  c1: { by: user, at: "${at}" }\n  c2: { body: Too long., by: user, at: "${at}" }\n`,
    );
    await openMarkdownFile(page, filePath, "rich-text");
    const thread = page.getByTestId("comment-thread-c1");
    await expect(thread).toBeVisible();

    expect(
      await runCli(["reply", filePath, "c1", "Reworked it.", "--by", "Claude"]),
    ).toBe(0);
    await expect(thread).toContainText("Claude");
    await expect(thread).toContainText("Reworked it.");

    expect(
      await runCli(["resolve", filePath, "c1", "--summary", "Now shorter"]),
    ).toBe(0);
    await expect(page.getByTestId("comment-rail-c1-resolved")).toContainText(
      "Resolved: Now shorter",
    );
    expect(readProjectFile(projectDir, "plan.md").split("\n---\n")[0]).toBe(
      text,
    );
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
