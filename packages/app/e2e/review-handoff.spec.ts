import { type APIResponse, expect, type Page, test } from "@playwright/test";
import {
  appendRoughdraftReply,
  extractRoughdraftReviewIndex,
} from "../../rfm/src/index";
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

async function leaveComment(page: Page, anchor: string, text: string) {
  await selectRichText(page, anchor);
  await page.getByTestId("selection-menu-action-comment").click();
  await page.getByTestId("comment-rail-c1-editor").fill(text);
  await page.getByTestId("comment-rail-c1-action-save").click();
}

/** Keeps the next save in flight until released, so a click overlaps it on any machine. */
async function holdNextSave(page: Page) {
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markStarted = () => {};
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let held = false;
  await page.route("**/api/markdown-file?**", async (route) => {
    if (route.request().method() === "PUT" && !held) {
      held = true;
      markStarted();
      await released;
    }
    await route.continue();
  });
  return { started, release };
}

/** Settles on whichever comes first: the waiting agent hears back, or the reviewer sees the handoff error. */
function handoffOutcome(page: Page, watch: Promise<APIResponse>) {
  const errorTitle = "Could not notify agent";
  return Promise.race([
    watch.then(async (response) => {
      const { events } = await response.json();
      return events.length > 0 ? "agent notified" : "agent timed out";
    }),
    page
      .getByText(errorTitle)
      .waitFor({ timeout: 0 })
      .then(
        () => `reviewer saw: ${errorTitle}`,
        () => "page closed",
      ),
  ]);
}

test.describe("review handoff", () => {
  let projectDir: string;
  let pendingWatch: Promise<unknown> | null = null;

  test.beforeEach(() => {
    projectDir = createMarkdownProject("review-handoff");
    pendingWatch = null;
  });

  test.afterEach(async () => {
    await pendingWatch?.catch(() => undefined);
    removeMarkdownProject(projectDir);
  });

  test("persists an overall handoff comment from the primary done button to YAML endmatter @smoke", async ({
    page,
    request,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "handoff-comment.md",
      ["# Handoff Comment", "", "Review this document.", ""].join("\n"),
    );
    const relativePath = "handoff-comment.md";
    const overallComment = "Please prioritize the CLI contract.";

    pendingWatch = request.post("/api/review-events/watch", {
      data: {
        projectPath: projectDir,
        path: relativePath,
        timeoutSeconds: 10,
      },
    });

    await openMarkdownFile(page, filePath);
    await expect(page.getByTestId("review-handoff-button")).toBeVisible();

    await page.getByTestId("review-handoff-comment-trigger").click();
    await page
      .getByTestId("review-handoff-overall-comment")
      .fill(overallComment);
    await page.getByTestId("review-handoff-button").click();

    await expect(page.getByTestId("review-handoff-status")).toContainText(
      "Roughdraft sent your review.",
    );

    await expect
      .poll(() => readProjectFile(projectDir, relativePath))
      .toMatch(
        /---\ncomments:\n {2}c1:\n {4}body: Please prioritize the CLI contract\.\n {4}by: user\n {4}at: [^\n]+\n?$/,
      );

    const watchResponse = await pendingWatch;
    const payload = await watchResponse.json();
    expect(payload.events).toHaveLength(1);
    expect(payload.events[0]).toMatchObject({
      type: "review.completed",
      overallComment,
      summary: {
        comments: 1,
      },
    });
  });

  test("shows an overall handoff comment as a whole-document thread that can be answered and resolved @smoke", async ({
    page,
    request,
  }) => {
    const relativePath = "whole-document.md";
    const filePath = writeProjectFile(
      projectDir,
      relativePath,
      ["# Whole Document", "", "Review this document.", ""].join("\n"),
    );
    const overallComment = "Please prioritize the CLI contract.";
    const agentReply = "Moved the CLI contract to the top.";

    pendingWatch = request.post("/api/review-events/watch", {
      data: {
        projectPath: projectDir,
        path: relativePath,
        timeoutSeconds: 10,
      },
    });

    await openMarkdownFile(page, filePath);
    await page.getByTestId("review-handoff-comment-trigger").click();
    await page
      .getByTestId("review-handoff-overall-comment")
      .fill(overallComment);
    await page.getByTestId("review-handoff-button").click();
    await expect
      .poll(() => readProjectFile(projectDir, relativePath))
      .toContain(`body: ${overallComment}`);

    await page.reload();

    const thread = page.getByTestId("comment-thread-c1");
    await expect(thread).toBeVisible();
    await expect(thread).toContainText("Whole document");
    await expect(thread).toContainText(overallComment);

    writeProjectFile(
      projectDir,
      relativePath,
      appendRoughdraftReply(readProjectFile(projectDir, relativePath), {
        parentId: "c1",
        message: agentReply,
      }),
    );
    await expect(thread).toContainText(agentReply);

    await thread.click();
    await page.getByTestId("comment-rail-c1-action-resolve").click();
    await richTextEditor(page)
      .getByRole("heading", { name: "Whole Document" })
      .click();
    await expect(page.getByTestId("comment-rail-c1-resolved")).toBeVisible();

    await expect
      .poll(() => readProjectFile(projectDir, relativePath))
      .toContain("status: resolved");
    expect(
      extractRoughdraftReviewIndex(readProjectFile(projectDir, relativePath))
        .items,
    ).toMatchObject([
      { id: "c1", status: "resolved" },
      { parentId: "c1", text: agentReply },
    ]);
  });

  test("reopens the sent handoff status from the muted primary button", async ({
    page,
    request,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "sent-handoff.md",
      ["# Sent Handoff", "", "Review already completed.", ""].join("\n"),
    );
    const relativePath = "sent-handoff.md";

    pendingWatch = request.post("/api/review-events/watch", {
      data: {
        projectPath: projectDir,
        path: relativePath,
        timeoutSeconds: 10,
      },
    });

    await openMarkdownFile(page, filePath);
    await page.getByTestId("review-handoff-button").click();

    await expect(page.getByTestId("review-handoff-button")).toHaveText("Sent");
    await expect(page.getByTestId("review-handoff-status")).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(page.getByTestId("review-handoff-status")).toBeHidden();

    await page.getByTestId("review-handoff-button").click();

    await expect(page.getByTestId("review-handoff-status")).toBeVisible();
    logE2eEvent("review-handoff.sent-button-reopened-status", {
      buttonLabel: await page.getByTestId("review-handoff-button").innerText(),
    });

    await pendingWatch;
  });

  test("says it is sending until the handoff is done, not that it was sent", async ({
    page,
    request,
  }) => {
    const relativePath = "pending-handoff.md";
    const filePath = writeProjectFile(projectDir, relativePath, "# Plan\n");
    pendingWatch = request.post("/api/review-events/watch", {
      data: { projectPath: projectDir, path: relativePath, timeoutSeconds: 10 },
    });
    const save = await holdNextSave(page);

    await openMarkdownFile(page, filePath);
    await page.getByTestId("review-handoff-comment-trigger").click();
    await page
      .getByTestId("review-handoff-overall-comment")
      .fill("Looks good overall.");
    await page.getByTestId("review-handoff-submit-comment").click();
    await save.started;

    const status = page.getByTestId("review-handoff-status");
    await expect(status).toContainText("Sending your review");
    await expect(page.getByTestId("review-handoff-close-window")).toHaveCount(
      0,
    );

    save.release();
    await expect(page.getByTestId("review-handoff-close-window")).toBeVisible();
  });

  for (const [width, list] of [
    [1280, "rail"],
    [390, "banner"],
  ] as const) {
    test(`doesn't send the review while a comment is half written at ${width}px`, async ({
      page,
      request,
    }) => {
      await page.setViewportSize({ width, height: 844 });
      const relativePath = `half-written-${width}.md`;
      const filePath = writeProjectFile(projectDir, relativePath, "# Plan\n");
      pendingWatch = request.post("/api/review-events/watch", {
        data: {
          projectPath: projectDir,
          path: relativePath,
          timeoutSeconds: 10,
        },
      });
      await openMarkdownFile(page, filePath);
      await selectRichText(page, "Plan");
      await page.getByTestId("selection-menu-action-comment").click();
      const box = page.getByTestId(`comment-${list}-c1-editor`);
      await box.fill("Which plan?");
      await page.getByTestId("review-handoff-button").click();
      await expect(page.getByTestId("review-handoff-status")).toContainText(
        "You’re still writing a comment",
      );

      await page.getByTestId("review-handoff-back").click();
      await expect(box).toBeFocused();
      await expect(box).toHaveValue("Which plan?");
      await page.getByTestId(`comment-${list}-c1-action-save`).click();
      await page.getByTestId("review-handoff-button").click();
      await expect(
        page.getByTestId("review-handoff-close-window"),
      ).toBeVisible();
      expect(readProjectFile(projectDir, relativePath)).toContain(
        "Which plan?",
      );
    });
  }

  for (const { kind, width, list } of [
    { kind: "reply", width: 1280, list: "rail" },
    { kind: "reply", width: 390, list: "banner" },
    { kind: "suggestion", width: 1280, list: "rail" },
    { kind: "suggestion", width: 390, list: "banner" },
  ]) {
    test(`takes the reviewer back to a half-written ${kind} at ${width}px`, async ({
      page,
      request,
    }) => {
      await page.setViewportSize({ width, height: 844 });
      const relativePath = `back-to-${kind}-${width}.md`;
      const filePath = writeProjectFile(
        projectDir,
        relativePath,
        `# Plan\n\n{==Ship it==}{>>Too soon?<<}{#c1} on Friday.\n\n${"Steps.\n\n".repeat(80)}The {==end==}{>>Really?<<}{#c2} of it.\n`,
      );
      pendingWatch = request.post("/api/review-events/watch", {
        data: {
          projectPath: projectDir,
          path: relativePath,
          timeoutSeconds: 10,
        },
      });
      await openMarkdownFile(page, filePath);
      const visible = page.locator(
        list === "rail"
          ? '[data-testid="document-review-rail"]'
          : '[data-testid="document-comment-fallback"]',
      );
      if (kind === "reply") {
        await richTextEditor(page).getByText("Ship it").click();
        await visible.getByTestId(`comment-${list}-c1-action-reply`).click();
      } else {
        const { x, y } = await selectRichText(page, "Friday");
        await page.mouse.click(x, y, { button: "right" });
        await page
          .getByTestId("editor-context-menu-action-suggest-replacement")
          .click();
      }
      const box = visible.getByRole("textbox");
      await box.fill("Not before Monday.");

      // The reader moves on to another thread at the far end.
      await richTextEditor(page).getByText("end", { exact: true }).click();
      await page.getByTestId("review-handoff-button").click();
      const back = page.getByTestId("review-handoff-back");
      await expect(back).toHaveText(`Back to your ${kind}`);
      await back.click();

      await expect(box).toBeFocused();
      await expect(box).toBeInViewport({ ratio: 1 });
      await expect(box).toHaveValue("Not before Monday.");
      await expect(richTextEditor(page).getByText("Ship it")).toBeInViewport();
      await page.keyboard.type(" Or later.");
      await page.keyboard.press("ControlOrMeta+Enter");
      await expect
        .poll(() => readProjectFile(projectDir, relativePath))
        .toContain("Not before Monday. Or later.");
    });
  }

  test("keeps one copy of an overall comment when the review has to be sent again", async ({
    page,
  }) => {
    const relativePath = "undelivered.md";
    const filePath = writeProjectFile(projectDir, relativePath, "# Plan\n");
    // An agent that has gone by the time the review is sent, then comes back.
    let watcherCount = 1;
    await page.route("**/api/review-events/status?**", (route) =>
      route.fulfill({ json: { watching: watcherCount > 0, watcherCount } }),
    );

    await openMarkdownFile(page, filePath);
    await page.getByTestId("review-handoff-comment-trigger").click();
    await page
      .getByTestId("review-handoff-overall-comment")
      .fill("Ship the CLI first.");
    watcherCount = 0;
    await page.getByTestId("review-handoff-submit-comment").click();
    await expect(page.getByTestId("review-handoff-status")).toContainText(
      "Your comment is saved in the file.",
    );
    await expect(page.getByTestId("comment-thread-c1")).toBeVisible();

    watcherCount = 1;
    await expect(
      page.getByTestId("review-handoff-overall-comment"),
    ).toHaveValue("");
    await page.keyboard.press("Escape");
    const sentAgain = page.waitForResponse(
      (response) =>
        response.url().includes("/api/review-events?") &&
        response.request().method() === "POST",
    );
    await page.getByTestId("review-handoff-button").click();
    expect((await sentAgain).status()).toBe(201);
    expect(
      readProjectFile(projectDir, relativePath).match(/Ship the CLI first\./g),
    ).toHaveLength(1);
  });

  test("delivers feedback when Done Reviewing is clicked right after commenting @smoke", async ({
    page,
    request,
  }) => {
    const relativePath = "comment-then-done.md";
    const filePath = writeProjectFile(
      projectDir,
      relativePath,
      "# Plan\n\nCap a room at five cards.\n",
    );
    const watch = request.post("/api/review-events/watch", {
      data: { projectPath: projectDir, path: relativePath, timeoutSeconds: 10 },
    });
    pendingWatch = watch;

    const save = await holdNextSave(page);

    await openMarkdownFile(page, filePath);
    await expect(page.getByTestId("review-handoff-button")).toBeVisible();
    await leaveComment(page, "five cards", "Why five?");
    await page.getByTestId("review-handoff-button").click();
    save.release();

    expect(await handoffOutcome(page, watch)).toBe("agent notified");
    expect(readProjectFile(projectDir, relativePath)).toContain(
      "{==five cards==}{>>Why five?<<}",
    );
  });

  test("delivers the latest edit when Done Reviewing is clicked while an earlier autosave is still in flight", async ({
    page,
    request,
  }) => {
    const relativePath = "slow-autosave.md";
    const filePath = writeProjectFile(
      projectDir,
      relativePath,
      "# Plan\n\nCap a room at five cards.\n",
    );
    const watch = request.post("/api/review-events/watch", {
      data: { projectPath: projectDir, path: relativePath, timeoutSeconds: 10 },
    });
    pendingWatch = watch;

    const autosave = await holdNextSave(page);

    await openMarkdownFile(page, filePath);
    await expect(page.getByTestId("review-handoff-button")).toBeVisible();
    await leaveComment(page, "five cards", "Why five?");
    await autosave.started;

    await selectRichText(page, "room");
    await page.keyboard.type("table");
    await page.getByTestId("review-handoff-button").click();
    autosave.release();

    expect(await handoffOutcome(page, watch)).toBe("agent notified");
    expect(readProjectFile(projectDir, relativePath)).toContain("table");
    await expect(page.getByTestId("file-conflict-notice")).toBeHidden();
  });
});
