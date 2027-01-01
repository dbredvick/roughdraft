import { createHash } from "node:crypto";
import fs from "node:fs";
import { expect, type Page, test, type WebSocketRoute } from "@playwright/test";
import {
  appendInCodeEditor,
  codeEditor,
  createMarkdownProject,
  documentSaveStatus,
  fileConflictNotice,
  logE2eEvent,
  muteLiveEvents,
  openMarkdownFile,
  overwriteDiskFile,
  readProjectFile,
  removeMarkdownProject,
  richTextEditor,
  richTextPoint,
  selectRichText,
  writeProjectFile,
} from "./helpers";

/**
 * Lets the next save reach the disk but holds its answer until released: the
 * file watcher often reports a save before the save itself answers.
 */
async function holdNextSaveAnswer(page: Page) {
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markWritten = () => {};
  const written = new Promise<void>((resolve) => {
    markWritten = resolve;
  });
  let saves = 0;
  await page.route("**/api/markdown-file?**", async (route) => {
    if (route.request().method() !== "PUT") return route.continue();
    saves += 1;
    const held = saves === 1;
    const response = await route.fetch();
    if (held) {
      markWritten();
      await released;
    }
    await route.fulfill({ response });
  });
  const changes: string[] = [];
  await page.routeWebSocket(/\/api\/markdown-file\/events/, (socket) => {
    socket.connectToServer().onMessage((message) => {
      socket.send(message);
      if (String(message).includes('"event":"change"'))
        changes.push(String(message));
    });
  });
  return {
    written,
    release,
    saveCount: () => saves,
    /** Changes the page has been told about, optionally only to this content. */
    changesReported: (content?: string) => {
      // A file version carries the hash of its content.
      const hash =
        content === undefined
          ? ""
          : createHash("sha256").update(content).digest("hex");
      return changes.filter((change) => change.includes(hash)).length;
    },
  };
}

function reviewPanel(page: Page) {
  return page
    .getByTestId(/^document-(review-rail|comment-fallback)$/)
    .filter({ visible: true });
}

const missingFeedbackTitle =
  "The updated file is missing a comment or suggestion you saved";
const movedFeedbackTitle =
  "A comment or suggestion you saved is in a different place in the updated file";
const discardMissingFeedback =
  "“Use disk version” discards that feedback and any unsaved edits.";
const leaveMovedFeedback =
  "“Use disk version” leaves it where the file has it and discards any unsaved edits.";

test.describe("stale writes", () => {
  let projectDir: string;

  test.beforeEach(() => {
    projectDir = createMarkdownProject("stale-write");
  });

  test.afterEach(() => {
    removeMarkdownProject(projectDir);
  });

  async function saveFridayComment(page: Page) {
    const original = "# Plan\n\nShip it on Friday.\n\nThen rest.\n";
    const filePath = writeProjectFile(projectDir, "plan.md", original);
    const read = () => readProjectFile(projectDir, "plan.md");
    await openMarkdownFile(page, filePath);
    await selectRichText(page, "Friday");
    await page.getByTestId("selection-menu-action-comment").click();
    const rail = page.getByTestId("document-review-rail");
    const box = rail.getByRole("textbox");
    await box.fill("Not before Monday.");
    await box.press("ControlOrMeta+Enter");
    await expect.poll(read).toContain("{==Friday==}{>>Not before Monday.<<}");
    await expect(documentSaveStatus(page)).toHaveAccessibleName("Saved");
    const saved = read();

    const comment = rail.getByText("Not before Monday.");
    return { filePath, read, original, saved, comment };
  }

  for (const interveningWrite of [false, true]) {
    const when = interveningWrite
      ? " after another writer kept the comment"
      : "";
    test(`asks before accepting missing feedback from an old copy${when}`, async ({
      page,
    }) => {
      const { filePath, read, original, saved, comment } =
        await saveFridayComment(page);
      if (interveningWrite) {
        fs.writeFileSync(filePath, saved.replace("# Plan", "# Revised plan"));
        await expect(richTextEditor(page)).toContainText("Revised plan");
        await expect(comment).toBeVisible();
      }

      const edited = original.replace("Then rest.", "Then celebrate.");
      fs.writeFileSync(filePath, edited);
      const notice = fileConflictNotice(page);
      await expect(notice).toContainText(missingFeedbackTitle);
      await expect(comment).toBeVisible();
      await expect(richTextEditor(page)).toContainText("Then celebrate.");
      await expect(notice).toContainText("Autosave is paused");
      expect(read()).toBe(edited);
      const toggle = page.getByTestId("document-editor-view-toggle");
      await expect
        .poll(async () => {
          const banner = await notice.boundingBox();
          const button = await toggle.boundingBox();
          return banner && button && button.y - (banner.y + banner.height);
        })
        .toBeGreaterThanOrEqual(0);

      await notice.getByRole("button", { name: "Restore feedback" }).click();
      await expect
        .poll(read)
        .toBe(saved.replace("Then rest.", "Then celebrate."));
      await expect(comment).toBeVisible();
      await expect(richTextEditor(page)).toContainText("Then celebrate.");
      await expect(documentSaveStatus(page)).toHaveAccessibleName("Saved");
    });
  }

  test("restores a saved Code view suggestion alongside the latest prose", async ({
    page,
  }) => {
    const original = "# Draft\n\nShip on Friday.\n\nCall the team.\n";
    const filePath = writeProjectFile(projectDir, "plan.md", original);
    const read = () => readProjectFile(projectDir, "plan.md");
    await openMarkdownFile(page, filePath, "code");
    const editor = codeEditor(page);
    await expect(editor).toContainText("Friday");
    await editor.click();
    await page.keyboard.press("ControlOrMeta+a");
    const suggestion =
      '{~~Friday~>Monday~~}{id="s1" by="user" at="2027-01-01T00:00:00.000Z"}';
    const saved = original
      .replace("Friday", suggestion)
      .replace("Draft", "Later");
    await page.keyboard.insertText(saved);
    await expect.poll(read).toBe(saved);
    await expect(documentSaveStatus(page)).toHaveAccessibleName("Saved");

    const outside = original.replace("Call", "Email");
    fs.writeFileSync(filePath, outside);
    const restore = fileConflictNotice(page).getByRole("button", {
      name: "Restore feedback",
    });
    await expect(restore).toBeVisible();
    await expect(editor).toContainText("Monday");
    await expect(editor).toContainText("Email");
    expect(read()).toBe(outside);
    await restore.click();
    await expect.poll(read).toBe(outside.replace("Friday", suggestion));
  });

  test("restores a hand-written suggestion saved in Code view", async ({
    page,
  }) => {
    const original = "# Launch plan\n\nShip on Friday.\n\nCall the team.\n";
    const filePath = writeProjectFile(projectDir, "plan.md", original);
    const read = () => readProjectFile(projectDir, "plan.md");
    await openMarkdownFile(page, filePath, "code");
    const editor = codeEditor(page);
    await expect(editor).toContainText("Ship on Friday.");
    const saved = original.replace("Friday", "Friday{++ at noon++}");
    await editor.click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.insertText(saved);
    await expect.poll(read).toBe(saved);
    await expect(documentSaveStatus(page)).toHaveAccessibleName("Saved");

    const notice = fileConflictNotice(page);
    const updatedHeading = "# This week's launch plan";
    const withUpdatedHeading = (text: string) =>
      text.replace("# Launch plan", updatedHeading);
    fs.writeFileSync(filePath, withUpdatedHeading(saved));
    await expect(editor).toContainText(updatedHeading);
    await expect(notice).toHaveCount(0);
    expect(read()).toBe(withUpdatedHeading(saved));

    const outside = withUpdatedHeading(original).replace("Call", "Email");
    fs.writeFileSync(filePath, outside);
    const restore = notice.getByRole("button", { name: "Restore feedback" });
    await expect(restore).toBeVisible();
    await expect(notice).toContainText("Autosave is paused");
    await expect(editor).toContainText("{++ at noon++}");
    await expect(editor).toContainText("Email the team.");
    expect(read()).toBe(outside);

    await restore.click();
    await expect
      .poll(read)
      .toBe(withUpdatedHeading(saved).replace("Call", "Email"));
    await expect(notice).toHaveCount(0);
    await expect(documentSaveStatus(page)).toHaveAccessibleName("Saved");
  });

  async function saveCodeReview(page: Page, original: string, saved: string) {
    const filePath = writeProjectFile(projectDir, "plan.md", original);
    const read = () => readProjectFile(projectDir, "plan.md");
    await openMarkdownFile(page, filePath, "code");
    const editor = codeEditor(page);
    await editor.click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.insertText(saved);
    await expect.poll(read).toBe(saved);
    await expect(documentSaveStatus(page)).toHaveAccessibleName("Saved");
    return { filePath, read, editor };
  }

  for (const width of [1280, 390]) {
    for (const moved of [false, true]) {
      for (const drafting of [false, true]) {
        test(`explains a ${moved ? "moved" : "lost"} suggestion ${drafting ? "with a comment draft" : "without a draft"} at ${width}px`, async ({
          page,
        }) => {
          await page.setViewportSize({
            width,
            height: width === 390 ? 844 : 720,
          });
          const plain = "Ship on Friday.";
          const marked = "Ship on Friday{++ at noon++}.";
          const plan = (first: string, second: string, outro: string) =>
            `# Launch plan\n\n## East\n\n${first}\n\n## West\n\n${second}\n\nConfirm support coverage.\n\n${outro} the team.\n`;
          const original = plan(moved ? marked : plain, plain, "Call");
          const saved = plan(plain, marked, "Call");
          const { filePath, read } = await saveCodeReview(
            page,
            original,
            saved,
          );
          await page.getByTestId("document-editor-view-toggle").click();
          await expect(richTextEditor(page)).toContainText("at noon");
          const box = reviewPanel(page).getByRole("textbox");
          if (drafting) {
            await selectRichText(page, "support coverage");
            await page.getByTestId("selection-menu-action-comment").click();
            await box.fill("Who is on call?");
          }

          const outside = original.replace("Call the team.", "Email the team.");
          fs.writeFileSync(filePath, outside);
          const notice = fileConflictNotice(page);
          const restore = notice.getByRole("button", {
            name: "Restore feedback",
          });
          await expect(restore).toBeVisible();
          logE2eEvent("stale-write.feedback-notice", {
            moved,
            drafting,
            width,
            text: await notice.innerText(),
          });
          await expect(notice).toBeInViewport({ ratio: 1 });
          await expect(notice).toContainText(
            moved ? movedFeedbackTitle : missingFeedbackTitle,
          );
          await expect(notice).toContainText(
            moved
              ? "“Restore feedback” moves it back to where you saved it and keeps the other changes."
              : "“Restore feedback” puts it back and keeps the other changes.",
          );
          if (drafting) {
            await expect(notice).toContainText(
              moved
                ? "Reloading leaves it where the file has it, and discards any unsaved edits and the comment you’re writing. Copy them first."
                : "Reloading discards that feedback, any unsaved edits and the comment you’re writing. Copy them first.",
            );
            await expect(box).toHaveValue("Who is on call?");
          } else {
            await expect(notice).toContainText(
              moved ? leaveMovedFeedback : discardMissingFeedback,
            );
          }
          expect(read()).toBe(outside);
        });
      }
    }
  }

  async function saveMovedSuggestion(page: Page, between: string) {
    const plain = "Ship on Friday.";
    const marked = "Ship on Friday{++ at noon++}.";
    const plan = (first: string, second: string) =>
      `# Launch plan\n\n${first}\n\n${between}${second}\n\nCall the team.\n`;
    const original = plan(marked, plain);
    const moved = plan(plain, marked);
    const { filePath, read, editor } = await saveCodeReview(
      page,
      original,
      moved,
    );
    const status = documentSaveStatus(page);

    const outside = original.replace("Call", "Email");
    fs.writeFileSync(filePath, outside);
    return { read, editor, status, outside, moved };
  }

  test("restores a hand-written suggestion in the section it was moved to", async ({
    page,
  }) => {
    const { read, editor, status, outside, moved } = await saveMovedSuggestion(
      page,
      "## West\n\n",
    );
    const notice = fileConflictNotice(page);
    const restore = notice.getByRole("button", { name: "Restore feedback" });
    await expect(notice).toBeVisible();
    await expect(notice).toContainText(movedFeedbackTitle);
    await expect(notice).toContainText(leaveMovedFeedback);
    logE2eEvent("stale-write.moved-suggestion-notice", { visible: true });
    await expect(restore).toBeVisible();
    await expect(editor).toContainText("Email the team.");
    expect(read()).toBe(outside);
    await restore.click();
    await expect.poll(read).toBe(moved.replace("Call", "Email"));
    await expect(status).toHaveAccessibleName("Saved");
    logE2eEvent("stale-write.moved-suggestion-restored", { saved: true });
  });

  for (const frontmatter of ["", "---\ntitle: Launch plan\n---\n\n"]) {
    test(`restores a moved suggestion in CRLF ${frontmatter ? "with" : "without"} frontmatter`, async ({
      page,
    }) => {
      const plain = "Check the weather.\nShip on Friday.\n";
      const marked = plain.replace("Friday", "Friday{++ at noon++}");
      const plan = (east: string, west: string) =>
        `${frontmatter}# Launch plan\n\n## East\n\n${east}\n## West\n\n${west}`.replaceAll(
          "\n",
          "\r\n",
        );
      const original = plan(marked, plain);
      const moved = plan(plain, marked);
      const { filePath, read, editor } = await saveCodeReview(
        page,
        original,
        moved,
      );
      const accepted = (text: string) =>
        text.replace("# Launch plan", "# Launch notes");
      fs.writeFileSync(filePath, accepted(moved));
      await expect(editor).toContainText("# Launch notes");

      const update = (text: string) =>
        accepted(text).replace(
          "\r\n\r\n## East",
          "\r\n\r\nReview the checklist.\r\n\r\n## East",
        );
      fs.writeFileSync(filePath, update(original));
      const notice = fileConflictNotice(page);
      await expect(notice).toBeVisible();
      logE2eEvent("stale-write.crlf-notice", {
        frontmatter: Boolean(frontmatter),
        text: await notice.innerText(),
      });
      const restore = notice.getByRole("button", { name: "Restore feedback" });
      await expect(restore).toBeVisible();
      await restore.click();
      await expect.poll(read).toBe(update(moved));
      await expect(notice).toHaveCount(0);
    });
  }

  test("copies the draft when a moved suggestion could belong to either passage", async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const { read, outside, moved } = await saveMovedSuggestion(page, "");
    const notice = fileConflictNotice(page);
    const copy = notice.getByTestId("file-conflict-action-copy");
    await expect(copy).toHaveAccessibleName("Copy draft");
    await expect(notice).toContainText(
      "Roughdraft couldn’t match your saved feedback to the updated file",
    );
    await expect(
      notice.getByRole("button", { name: "Restore feedback" }),
    ).toHaveCount(0);
    await copy.click();
    await expect(copy).toHaveText("Copied");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      moved,
    );
    expect(read()).toBe(outside);
    logE2eEvent("stale-write.moved-suggestion-copied", { diskPreserved: true });
  });

  test("protects a moved suggestion when sections with repeated headings are reordered", async ({
    page,
    context,
  }) => {
    const east = "## East\n\nShip on Friday.\n\n";
    const west = east.replace("East", "West");
    const mark = (section: string) =>
      section.replace("Friday", "Friday{++ at noon++}");
    const archive =
      "# Archive\n\n## East\n\nArchived East notes.\n\n## West\n\nArchived West notes.\n\n";
    const copy = (sections: string, action = "Call") =>
      `# Launch\n\n${sections}${archive}${action} the team.\n`;
    const original = copy(mark(east) + west);
    const saved = copy(east + mark(west));
    const outside = copy(west + mark(east), "Email");
    const filePath = writeProjectFile(projectDir, "plan.md", original);
    const read = () => readProjectFile(projectDir, "plan.md");
    await openMarkdownFile(page, filePath, "code");
    const editor = codeEditor(page);
    await expect(editor).toContainText("{++ at noon++}");
    await editor.click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.insertText(saved);
    await expect.poll(read).toBe(saved);
    const status = documentSaveStatus(page);
    await expect(status).toHaveAccessibleName("Saved");

    fs.writeFileSync(filePath, outside);
    const notice = fileConflictNotice(page);
    await expect(editor).toContainText("{++ at noon++}");
    await expect(notice).toBeVisible();
    expect(read()).toBe(outside);
    const restore = notice.getByRole("button", { name: "Restore feedback" });
    if (await restore.isVisible()) {
      await expect(editor).toContainText("Email the team.");
      await restore.click();
      await expect.poll(read).toBe(copy(mark(west) + east, "Email"));
      await expect(status).toHaveAccessibleName("Saved");
    } else {
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      await notice.getByRole("button", { name: "Copy draft" }).click();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
        saved,
      );
      expect(read()).toBe(outside);
    }
    logE2eEvent("stale-write.reordered-sections-protected", { visible: true });
  });

  test("quotes the disk text when the prose around a hand-written suggestion changes", async ({
    page,
  }) => {
    const original = "# Plan\n\nShip on Friday.\n";
    const saved = original.replace("Friday", "Friday{++ at noon++}");
    const filePath = writeProjectFile(projectDir, "plan.md", original);
    const read = () => readProjectFile(projectDir, "plan.md");
    await openMarkdownFile(page, filePath, "code");
    const editor = codeEditor(page);
    await expect(editor).toContainText("Ship on Friday.");
    await editor.click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.insertText(saved);
    await expect.poll(read).toBe(saved);
    await expect(documentSaveStatus(page)).toHaveAccessibleName("Saved");

    const diskPassage = "Ship the release on Friday{++ at noon++}.";
    const outside = `# Plan\n\n${diskPassage}\n`;
    fs.writeFileSync(filePath, outside);

    const notice = fileConflictNotice(page);
    await expect(
      notice.getByRole("button", { name: "Copy draft" }),
    ).toBeVisible();
    await expect(notice).toContainText(
      "Roughdraft couldn’t match your saved feedback to the updated file",
    );
    const quote = notice.getByTestId("file-conflict-passage");
    await expect(quote).toHaveAccessibleName("New version on disk");
    const shownPassage = await quote.textContent();
    logE2eEvent("stale-write.reworded-suggestion-quote", {
      matchesDisk: shownPassage === diskPassage,
    });
    expect(shownPassage).toBe(diskPassage);
    expect(read()).toBe(outside);

    await page.reload();
    await expect(page.getByTestId("draft-recovery")).toBeVisible();
    expect(read()).toBe(outside);
    await page.getByTestId("draft-recovery-restore").click();
    await expect(documentSaveStatus(page)).toHaveAccessibleName(
      "Autosave paused",
    );
    await expect(notice).toContainText("Autosave paused");
    await expect(editor).toContainText("Ship on Friday{++ at noon++}.");
    expect(read()).toBe(outside);
    logE2eEvent("stale-write.feedback-draft-recovered", {
      autosavePaused: true,
      diskPreserved: true,
    });
  });

  test("can use the disk version when a saved suggestion was applied", async ({
    page,
  }) => {
    const original = "# Plan\n\nShip on Friday.\n";
    const filePath = writeProjectFile(projectDir, "plan.md", original);
    const read = () => readProjectFile(projectDir, "plan.md");
    await openMarkdownFile(page, filePath, "rich-text");
    await selectRichText(page, "Friday");
    await page.keyboard.type("Monday");
    await expect.poll(read).toContain("{~~Friday~>Monday~~}");
    await expect(documentSaveStatus(page)).toHaveAccessibleName("Saved");

    const applied = original.replace("Friday", "Monday");
    fs.writeFileSync(filePath, applied);
    const notice = fileConflictNotice(page);
    await expect(
      notice.getByRole("button", { name: "Copy draft" }),
    ).toBeVisible();
    await expect(notice).toContainText(
      "“Use disk version” keeps the file’s changes",
    );
    await notice.getByRole("button", { name: "Use disk version" }).click();
    await expect(notice).toHaveCount(0);
    await expect(richTextEditor(page)).toContainText("Ship on Monday.");
    expect(read()).toBe(applied);
    await page.reload();
    await expect(richTextEditor(page)).toContainText("Ship on Monday.");
    await expect(page.getByTestId("draft-recovery")).toHaveCount(0);
  });

  test("quotes just the rewritten item in a long list", async ({ page }) => {
    const item = "10. Ship on Friday.";
    const original = [
      "# Launch checklist",
      "",
      ...Array.from({ length: 9 }, (_, i) => `${i + 1}. Check item ${i + 1}.`),
      item,
      "11. Tell the team.",
      "12. Record the result.",
      "",
    ].join("\n");
    const saved = original.replace("Friday", "Friday{++ at noon++}");
    const { filePath, read } = await saveCodeReview(page, original, saved);
    const diskItem = "10. Ship the release on **Friday**{++ after approval++}.";
    const outside = original.replace(item, diskItem);
    fs.writeFileSync(filePath, outside);
    const quote = fileConflictNotice(page).getByTestId("file-conflict-passage");
    await expect(quote).toHaveAccessibleName("New version on disk");
    const passage = await quote.textContent();
    logE2eEvent("stale-write.list-quote", { passage });
    expect(passage).toBe(diskItem);
    expect(read()).toBe(outside);
  });

  test("asks before accepting missing feedback when an agent removed it and edited prose", async ({
    page,
  }) => {
    const { filePath, read, original, comment } = await saveFridayComment(page);
    // Reading the current copy and deliberately removing feedback produces
    // exactly the same file as editing the copy from before the save.
    const edited = read()
      .replace(/\{==Friday==\}\{>>Not before Monday\.<<\}\{[^}]+\}/, "Friday")
      .replace("Then rest.", "Then celebrate.");
    expect(edited).toBe(original.replace("Then rest.", "Then celebrate."));
    fs.writeFileSync(filePath, edited);

    const notice = fileConflictNotice(page);
    await expect(notice).toContainText(discardMissingFeedback);
    await expect(comment).toBeVisible();
    expect(read()).toBe(edited);
    await notice.getByTestId("file-conflict-action-reload").click();
    await expect(comment).toHaveCount(0);
    await expect(richTextEditor(page)).toContainText("Then celebrate.");
    await expect(documentSaveStatus(page)).toHaveAccessibleName("Saved");
    expect(read()).toBe(edited);

    fs.writeFileSync(
      filePath,
      edited.replace("Then celebrate.", "Then sleep."),
    );
    await expect(richTextEditor(page)).toContainText("Then sleep.");
    await expect(notice).toHaveCount(0);
    await expect(comment).toHaveCount(0);
  });

  test("accepts a removal from a writer who read the saved revision", async ({
    page,
    request,
  }) => {
    const { read, original, comment } = await saveFridayComment(page);
    const url = `/api/markdown-file?${new URLSearchParams({ projectPath: projectDir, path: "plan.md" })}`;
    const { version } = await (await request.get(url)).json();
    const edited = original.replace("Then rest.", "Then celebrate.");
    const response = await request.put(url, {
      data: { content: edited, expectedVersion: version },
    });
    expect(response.status()).toBe(200);
    await expect(richTextEditor(page)).toContainText("Then celebrate.");
    await expect(comment).toHaveCount(0);
    await expect(fileConflictNotice(page)).toHaveCount(0);
    expect(read()).toBe(edited);
  });

  test("reports an unsaved draft when autosave first detects missing feedback", async ({
    page,
  }) => {
    await muteLiveEvents(page);
    const { filePath, original } = await saveFridayComment(page);
    fs.writeFileSync(filePath, original);
    await richTextEditor(page).getByRole("heading").click();
    await page.keyboard.press("End");
    await page.keyboard.type("ning");

    const notice = fileConflictNotice(page);
    await expect(notice).toContainText("Your draft hasn’t been saved.");
    await expect(notice).not.toContainText("Try restoring again");
  });

  test("checks the preview revision again before restoring feedback", async ({
    page,
  }) => {
    const { filePath, original, saved, read } = await saveFridayComment(page);
    const edited = original.replace("Then rest.", "Then celebrate.");
    fs.writeFileSync(filePath, edited);
    const restore = fileConflictNotice(page).getByTestId(
      "file-conflict-action-restore",
    );
    await expect(restore).toBeVisible();

    // A further edit lands after the click but before the save reaches disk.
    const latest = edited.replace("Then celebrate.", "Call the team.");
    await page.route(
      "**/api/markdown-file?**",
      async (route) => {
        if (route.request().method() !== "PUT") return route.continue();
        fs.writeFileSync(filePath, latest);
        await route.continue();
      },
      { times: 1 },
    );
    await restore.click();
    await expect(richTextEditor(page)).toContainText("Call the team.");
    expect(read()).toBe(latest);
    await restore.click();
    await expect.poll(read).toBe(saved.replace("Then rest.", "Call the team."));
    await expect(fileConflictNotice(page)).toHaveCount(0);
  });

  test("saves edits made while feedback is being restored", async ({
    page,
  }) => {
    const { filePath, original, read } = await saveFridayComment(page);
    fs.writeFileSync(filePath, original);
    const restore = fileConflictNotice(page).getByTestId(
      "file-conflict-action-restore",
    );
    await expect(restore).toBeVisible();
    const save = await holdNextSaveAnswer(page);
    await restore.click();
    await save.written;
    await richTextEditor(page).getByRole("heading").click();
    await page.keyboard.press("End");
    await page.keyboard.type("ning");
    save.release();
    await expect.poll(read).toContain("{++ning++}");
    expect(read()).toContain("Not before Monday.");
    await expect(documentSaveStatus(page)).toHaveAccessibleName("Saved");
  });

  test("keeps feedback available for copying when its passage is gone", async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const { filePath, saved, comment, read } = await saveFridayComment(page);
    const edited = "# Plan\n\nThen rest.\n";
    fs.writeFileSync(filePath, edited);
    const notice = fileConflictNotice(page);
    await expect(notice).toContainText("Your draft is still here");
    await expect(notice).toContainText(
      "discards feedback and edits that are only in your draft",
    );
    await expect(comment).toBeVisible();
    await expect(
      notice.getByTestId("file-conflict-action-restore"),
    ).toHaveCount(0);
    await notice.getByTestId("file-conflict-action-copy").click();
    await expect(notice).toContainText("Copied");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      saved,
    );
    expect(read()).toBe(edited);
  });

  test("surfaces a save conflict when the file changed externally @smoke", async ({
    page,
  }) => {
    await muteLiveEvents(page);

    const filePath = writeProjectFile(
      projectDir,
      "conflict.md",
      "# Conflict\n\nOriginal body.\n",
    );

    await openMarkdownFile(page, filePath, "code");
    await expect(codeEditor(page)).toContainText("Original body.");

    fs.writeFileSync(filePath, "# Conflict\n\nExternal body.\n");
    await appendInCodeEditor(page, "Local body.\n");

    await expect(documentSaveStatus(page)).toHaveAttribute(
      "aria-label",
      "Save conflict",
    );
    await expect(fileConflictNotice(page)).toContainText("External body.");
    await expect(page.getByTestId("file-conflict-action-reload")).toBeVisible();
    await expect(
      page.getByTestId("file-conflict-action-keep-editing"),
    ).toBeVisible();
    expect(readProjectFile(projectDir, "conflict.md")).toBe(
      "# Conflict\n\nExternal body.\n",
    );

    await page.getByTestId("file-conflict-action-keep-editing").click();
    await expect(documentSaveStatus(page)).toHaveAttribute(
      "aria-label",
      "Autosave paused",
    );
    await appendInCodeEditor(page, "\nStill local.\n");
    await expect(codeEditor(page)).toContainText("Local body.");
    await expect(codeEditor(page)).toContainText("Still local.");
    await expect
      .poll(() => readProjectFile(projectDir, "conflict.md"))
      .toBe("# Conflict\n\nExternal body.\n");

    logE2eEvent("stale-write.conflict-surfaced", {
      file: "conflict.md",
    });
  });

  test("keeps an agent's edit that arrives as the reviewer starts typing @smoke", async ({
    page,
  }) => {
    const filePath = writeProjectFile(projectDir, "race.md", "# Plan\n");
    await openMarkdownFile(page, filePath, "rich-text");
    await expect(richTextEditor(page)).toContainText("Plan");

    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let saves = 0;
    await page.route("**/api/markdown-file?**", async (route) => {
      if (route.request().method() === "PUT") saves += 1;
      const response = await route.fetch();
      await released;
      await route.fulfill({ response });
    });
    const reloading = page.waitForRequest("**/api/markdown-file?**");
    fs.writeFileSync(filePath, "# Plan\n\nThe agent's edit.\n");
    await reloading;
    await richTextEditor(page).getByRole("heading").click();
    await page.keyboard.press("End");
    await page.keyboard.type("ning");
    release();

    await expect
      .poll(() => readProjectFile(projectDir, "race.md"))
      .toMatch(/^# Plan\{\+\+ning\+\+\}.*\n\nThe agent's edit\.\n$/);
    expect(saves).toBe(1);
    await expect(richTextEditor(page)).toContainText("Planning");
    await expect(richTextEditor(page)).toContainText("The agent's edit.");
    await expect(fileConflictNotice(page)).toHaveCount(0);
  });

  for (const width of [1280, 390]) {
    test(`keeps a half-written comment and the agent's edit to another paragraph at ${width}px @smoke`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 844 });
      const paragraphs = (first: string, third: string) =>
        `# Plan\n\n${first}\n\nTell the team.\n\n${third}\n`;
      const filePath = writeProjectFile(
        projectDir,
        "both.md",
        paragraphs("Ship it on Friday.", "Then rest."),
      );
      await openMarkdownFile(page, filePath);
      await selectRichText(page, "Friday");
      await page.getByTestId("selection-menu-action-comment").click();
      const box = reviewPanel(page).getByRole("textbox");
      await box.pressSequentially("Not before");

      // The agent's comment has the id the page gave to the one being written.
      const third =
        'Then {==celebrate==}{>>Or rest?<<}{id="c1" by="AI" at="2027-01-01T00:00:00.000Z"}.';
      fs.writeFileSync(
        filePath,
        paragraphs("Ship it on Friday.", third).replace(
          "# Plan\n",
          "# Plan\n\nA new summary.\n",
        ),
      );
      await expect(richTextEditor(page)).toContainText("Then celebrate.");
      await expect(box).toBeFocused();
      await page.keyboard.type(" Monday.");
      await expect(box).toHaveValue("Not before Monday.");
      await box.press("ControlOrMeta+Enter");

      await expect
        .poll(() => readProjectFile(projectDir, "both.md"))
        .toContain('{==Friday==}{>>Not before Monday.<<}{id="c2"');
      const saved = readProjectFile(projectDir, "both.md");
      expect(saved).toContain("A new summary.");
      expect(saved).toContain(third);
      await expect(fileConflictNotice(page)).toHaveCount(0);
      await expect(documentSaveStatus(page)).toHaveAccessibleName("Saved");
    });
  }

  test("holds the page still when the agent adds text above a comment being written", async ({
    page,
  }) => {
    const body = Array.from(
      { length: 60 },
      (_, index) => `Paragraph ${index + 1} of the plan.`,
    ).join("\n\n");
    const filePath = writeProjectFile(
      projectDir,
      "above.md",
      `# Plan\n\n${body}\n`,
    );
    await openMarkdownFile(page, filePath);
    const paragraph = richTextEditor(page).getByText("Paragraph 40 ");
    // Focusing the editor any other way goes back to the top of the page.
    await paragraph.click();
    await richTextPoint(page, "Paragraph 40", { select: true });
    await page.getByTestId("selection-menu-action-comment").click();
    const box = reviewPanel(page).getByRole("textbox");
    await box.fill("Not yet");
    // Opening the rail moves the page for a moment.
    await page.waitForTimeout(500);
    const before = await paragraph.boundingBox();

    fs.writeFileSync(filePath, `# Plan\n\n${"Added.\n\n".repeat(8)}${body}\n`);
    await expect(richTextEditor(page)).toContainText("Added.");
    await page.waitForTimeout(500);
    const after = await paragraph.boundingBox();
    expect(Math.abs((after?.y ?? 0) - (before?.y ?? 0))).toBeLessThan(3);
    await expect(box).toBeFocused();
  });

  test("merges a change the page only hears about when its save is turned away @smoke", async ({
    page,
  }) => {
    await muteLiveEvents(page);
    const filePath = writeProjectFile(
      projectDir,
      "late.md",
      "# Plan\n\nShip it on Friday.\n\nThen rest.\n",
    );
    await openMarkdownFile(page, filePath);
    await expect(richTextEditor(page)).toContainText("Friday");
    fs.writeFileSync(
      filePath,
      "# Plan\n\nShip it on Friday.\n\nThen celebrate.\n",
    );
    await richTextEditor(page).getByRole("heading").click();
    await page.keyboard.press("End");
    await page.keyboard.type("ning");

    await expect
      .poll(() => readProjectFile(projectDir, "late.md"))
      .toMatch(
        /^# Plan\{\+\+ning\+\+\}.*\n\nShip it on Friday\.\n\nThen celebrate\.\n$/,
      );
    await expect(richTextEditor(page)).toContainText("Then celebrate.");
    await expect(fileConflictNotice(page)).toHaveCount(0);
    await expect(documentSaveStatus(page)).toHaveAccessibleName("Saved");

    // What came from the file isn't the reviewer's to undo.
    await page.keyboard.press("ControlOrMeta+z");
    await expect(richTextEditor(page)).not.toContainText("Planning");
    await expect(richTextEditor(page)).toContainText("Then celebrate.");
  });

  test("keeps an edit only the code view shows after switching back", async ({
    page,
  }) => {
    await muteLiveEvents(page);
    const original = "# Plan\n\n- One\n- Two\n\nRest.\n";
    const filePath = writeProjectFile(projectDir, "source.md", original);
    await openMarkdownFile(page, filePath, "code");
    await codeEditor(page).getByText("- One").click();
    for (const key of ["Home", "Delete", "*", "ArrowDown"])
      await page.keyboard.press(key);
    for (const key of ["Home", "Delete", "*"]) await page.keyboard.press(key);
    await page.getByTestId("document-editor-view-toggle").click();
    await expect(richTextEditor(page)).toContainText("Two");
    await expect(documentSaveStatus(page)).toHaveAccessibleName("Saved");
    expect(readProjectFile(projectDir, "source.md")).toBe(
      original.replaceAll("- ", "* "),
    );
  });

  const inPlan = (passage: string) => `# Plan\n\n${passage}\n\nThen rest.\n`;
  const codeBlock = (gap: string) =>
    `\`\`\`text\nheading field${gap}value field\n\`\`\``;
  const repeated = "# Plan\n\nRepeat.\n\n\nRepeat.\n\nLast.\n";
  const comment = 'Ship {==Friday==}{>>Please confirm.<<}{id="c1" by="Drew"}.';
  const dated = comment.replace(
    'by="Drew"',
    'by="Drew" at="2027-01-01T00:00:00.000Z"',
  );
  const codeChanges = [
    {
      edit: "an empty line removed inside a code block",
      start: inPlan(codeBlock("\n\n\n")),
      draft: inPlan(codeBlock("\n\n")),
      copied: `After\n${codeBlock("\n\n")}`,
    },
    {
      edit: "two trailing spaces removed inside a code block",
      start: inPlan(codeBlock("  \n")),
      draft: inPlan(codeBlock("\n")),
      copied: `After\n${codeBlock("\n")}`,
    },
    {
      edit: "an extra blank line removed between paragraphs",
      start: inPlan("Ship Friday.\n"),
      draft: inPlan("Ship Friday."),
      copied: 'Deleted (original line 5)\n"\\n"',
    },
    {
      edit: "a removed final newline",
      start: inPlan("Ship Friday."),
      draft: inPlan("Ship Friday.").trimEnd(),
      copied: 'Deleted (original line 5)\n"\\n"',
    },
    {
      edit: "a deletion when each side deletes a different Repeat paragraph",
      start: repeated,
      draft: repeated.replace("Repeat.\n\n\n", ""),
      disk: repeated.replace("Repeat.\n\nLast", "Last"),
      copied: /Deleted [^\n]+\n\nRepeat\.\n\n/,
    },
    {
      edit: "a changed list marker after switching views",
      start: inPlan("- One"),
      draft: inPlan("* One"),
      copied: "After\n* One",
      switchViews: true,
    },
    {
      edit: "a comment's new author after switching views",
      start: inPlan(dated),
      draft: inPlan(dated.replace("Drew", "Reviewer")),
      copied: 'by="Reviewer"',
      switchViews: true,
    },
    {
      edit: "an added timestamp after switching views",
      start: inPlan(comment),
      draft: inPlan(dated),
      copied: 'at="2027-01-01T00:00:00.000Z"',
      switchViews: true,
    },
  ];
  for (const { path, isMuted } of [
    { path: "when the file changes", isMuted: false },
    { path: "when a save is turned away", isMuted: true },
  ]) {
    for (const {
      edit,
      start,
      draft,
      disk = start.replace("rest", "celebrate"),
      copied,
      switchViews,
    } of codeChanges) {
      test(`keeps ${edit} in a Code view conflict ${path}`, async ({
        page,
        context,
      }) => {
        await context.grantPermissions(["clipboard-read", "clipboard-write"]);
        if (isMuted) await muteLiveEvents(page);
        const filePath = writeProjectFile(projectDir, "source.md", start);
        // Stop autosave so the watcher case cannot pass via a rejected save.
        await page.clock.install();
        await openMarkdownFile(page, filePath, "code");
        const editor = codeEditor(page);
        await expect(editor).toContainText("Plan");
        await editor.click();
        await page.clock.pauseAt(new Date(Date.now() + 60_000));
        await page.keyboard.press("ControlOrMeta+a");
        await page.keyboard.insertText(draft);
        const toggle = page.getByTestId("document-editor-view-toggle");
        if (switchViews) {
          await toggle.click();
          await expect(richTextEditor(page)).toContainText("Then rest.");
        }

        fs.writeFileSync(filePath, disk);
        if (isMuted) await page.clock.fastForward(1000);
        const notice = fileConflictNotice(page);
        await expect(notice).toBeVisible();
        await expect(documentSaveStatus(page)).toHaveAccessibleName(
          isMuted ? "Save conflict" : "File changed on disk",
        );
        await page.clock.resume();
        await notice.getByTestId("file-conflict-action-copy").click();
        await expect(notice).toContainText("Copied");
        expect(
          await page.evaluate(() => navigator.clipboard.readText()),
        ).toMatch(copied);
        if (switchViews) await toggle.click();
        // Preserve every line break and space, including the empty final line.
        expect(
          await editor.evaluate((field) =>
            Array.from(field.children, (line) => line.textContent).join("\n"),
          ),
        ).toBe(draft);
        expect(readProjectFile(projectDir, "source.md")).toBe(disk);
      });
    }
  }

  test("copies an edit only the code view shows along with a half-written comment", async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await muteLiveEvents(page);
    const name = "copy-source.md";
    const filePath = writeProjectFile(
      projectDir,
      name,
      "# Plan\n\n- One\n\nShip it on Friday.\n",
    );
    await openMarkdownFile(page, filePath, "code");
    await expect(codeEditor(page)).toContainText("Friday");
    fs.writeFileSync(filePath, "# Plan\n\n- Uno\n\nShip it on Friday.\n");
    await codeEditor(page).getByText("- One").click();
    for (const key of ["Home", "Delete", "*"]) await page.keyboard.press(key);
    await page.getByTestId("document-editor-view-toggle").click();
    await selectRichText(page, "Friday");
    await page.getByTestId("selection-menu-action-comment").click();
    const box = reviewPanel(page).getByRole("textbox");
    await box.fill("Not before Monday.");

    const notice = fileConflictNotice(page);
    await expect(notice).toContainText(
      "your edits and the comment you’re writing",
    );
    await notice.getByTestId("file-conflict-action-copy").click();
    await expect(notice).toContainText("Copied");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      "Before (original line 3)\n- One\n\nAfter\n* One\n\nDraft comment\nNot before Monday.",
    );

    // The file gets the edit, and the comment stays in its box.
    await notice.getByTestId("file-conflict-action-overwrite").click();
    await expect(page.getByTestId("overwrite-confirm")).toContainText(
      "The comment you’re writing isn’t included.",
    );
    await page.getByTestId("overwrite-confirm-overwrite").click();
    await expect(notice).toHaveCount(0);
    expect(readProjectFile(projectDir, name)).toBe(
      "# Plan\n\n* One\n\nShip it on Friday.\n",
    );
    await expect(box).toHaveValue("Not before Monday.");
  });

  for (const width of [1280, 390]) {
    test(`copies a deleted paragraph and a replacement from code view at ${width}px`, async ({
      page,
      context,
    }) => {
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      await muteLiveEvents(page);
      await page.setViewportSize({ width, height: 844 });
      const original =
        "# Plan\n\nBook a room.\n\nTell the team.\n\nShip Friday.\n";
      const filePath = writeProjectFile(projectDir, "delete.md", original);
      await openMarkdownFile(page, filePath, "code");
      await expect(codeEditor(page)).toContainText("Ship Friday.");
      fs.writeFileSync(filePath, original.replace("Friday", "Tuesday"));
      await codeEditor(page).click();
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.insertText(
        "# Plan\n\nTell the team.\n\nShip Monday.\n",
      );

      const notice = fileConflictNotice(page);
      await expect(notice).toContainText("Save conflict");
      await notice.getByTestId("file-conflict-action-copy").click();
      await expect(notice).toContainText("Copied");
      const copied = await page.evaluate(() => navigator.clipboard.readText());
      expect(copied).toContain("Book a room.");
      expect(copied).toMatch(/deleted/i);
      expect(copied).toContain("Ship Friday.");
      expect(copied).toContain("Ship Monday.");
      expect(copied).not.toContain("Ship Tuesday.");
    });

    test(`copies edits that leave the words alone along with other edits at ${width}px`, async ({
      page,
      context,
    }) => {
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      await muteLiveEvents(page);
      await page.setViewportSize({ width, height: 844 });
      const name = `copy-format-${width}.md`;
      const plan = (title: string) =>
        `# ${title}\n\nRead [the notes](https://example.com/old).\n\nShip it on Friday.\n\nTell the team.\n\nThen rest.\n`;
      const filePath = writeProjectFile(projectDir, name, plan("Plan"));
      await openMarkdownFile(page, filePath);
      const editor = richTextEditor(page);
      await expect(editor).toContainText("Friday");
      await page.getByTestId("document-mode-trigger").click();
      await page.getByTestId("document-mode-option-editing").click();
      fs.writeFileSync(filePath, plan("New plan"));

      // The first save that fails is what reports the change, so this has to
      // conflict with it.
      await selectRichText(page, "Plan");
      await page.keyboard.type("My plan");
      const notice = fileConflictNotice(page);
      await expect(notice).toContainText("Save conflict");
      await editor.getByRole("link", { name: "the notes" }).click();
      const address = page.getByTestId("link-url-input");
      await expect(address).toHaveValue("https://example.com/old");
      await address.fill("https://example.com/new");
      await address.press("Enter");
      await selectRichText(page, "Friday");
      await page.keyboard.press("ControlOrMeta+b");
      await selectRichText(page, "the team");
      await page.keyboard.type("everyone");
      await selectRichText(page, "rest");
      await page.getByTestId("selection-menu-action-comment").click();
      await reviewPanel(page).getByRole("textbox").fill("For how long?");

      await expect(notice).toContainText(
        "your edits and the comment you’re writing",
      );
      await notice.getByTestId("file-conflict-action-copy").click();
      await expect(notice).toContainText("Copied");
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
        [
          "Before (original line 1)\n# Plan",
          "After\n# My plan",
          "Before (original line 3)\nRead [the notes](https://example.com/old).",
          "After\nRead [the notes](https://example.com/new).",
          "Before (original line 5)\nShip it on Friday.",
          "After\nShip it on **Friday**.",
          "Before (original line 7)\nTell the team.",
          "After\nTell everyone.",
          "Draft comment\nFor how long?",
        ].join("\n\n"),
      );
    });
  }

  test("offers only copying while the file is gone, and saves once it's back", async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const name = "moved.md";
    const filePath = writeProjectFile(
      projectDir,
      name,
      "# Plan\n\nShip it on Friday.\n",
    );
    await openMarkdownFile(page, filePath);
    await expect(richTextEditor(page)).toContainText("Friday");
    fs.renameSync(filePath, `${filePath}.away`);

    const notice = fileConflictNotice(page);
    await expect(notice).toContainText("File moved or deleted");
    await expect(notice.getByRole("button")).toHaveCount(0);

    await selectRichText(page, "Friday");
    await page.getByTestId("selection-menu-action-comment").click();
    const box = reviewPanel(page).getByRole("textbox");
    await box.fill("Not before Monday.");
    await expect(notice.getByRole("button")).toHaveText([
      "Back to your comment",
      "Copy your comment",
    ]);
    await box.press("ControlOrMeta+Enter");
    await expect(notice).toContainText(
      "Copy your edits so you don’t lose them.",
    );
    await expect(notice.getByRole("button")).toHaveText(["Copy your changes"]);
    await notice.getByTestId("file-conflict-action-copy").click();
    await expect(notice).toContainText("Copied");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      "Not before Monday.",
    );

    // Moved back unchanged, it has the version this page already knows.
    fs.renameSync(`${filePath}.away`, filePath);
    await expect(notice).toHaveCount(0);
    await expect
      .poll(() => readProjectFile(projectDir, name))
      .toContain("Not before Monday.");
  });

  test("copies a submitted comment that conflicts with the agent's edit", async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await muteLiveEvents(page);
    const filePath = writeProjectFile(
      projectDir,
      "copy.md",
      "# Plan\n\nShip it on Friday.\n",
    );
    await openMarkdownFile(page, filePath);
    await selectRichText(page, "Friday");
    await page.getByTestId("selection-menu-action-comment").click();
    const box = reviewPanel(page).getByRole("textbox");
    await box.fill("Not before Monday.");
    fs.writeFileSync(filePath, "# Plan\n\nShip it on Tuesday.\n");
    await box.press("ControlOrMeta+Enter");

    const notice = fileConflictNotice(page);
    await expect(notice).toContainText("couldn’t combine your unsaved edits");
    const copy = notice.getByTestId("file-conflict-action-copy");
    await expect(copy).toHaveText("Copy your changes");
    await copy.click();
    await expect(copy).toHaveText("Copied");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      "Not before Monday.",
    );
  });

  for (const action of ["reply", "edit"]) {
    test(`keeps a half-written comment ${action} when the agent changes the file @smoke`, async ({
      page,
    }) => {
      const name = `writing-${action}.md`;
      const plan = (day: string) =>
        `# Plan\n\n{==Ship it==}{>>Too soon?<<}{#c1} on ${day}.\n`;
      const filePath = writeProjectFile(projectDir, name, plan("Friday"));
      await openMarkdownFile(page, filePath);
      const rail = reviewPanel(page);
      await richTextEditor(page).getByText("Ship it").click();
      await rail
        .getByTestId(new RegExp(`^comment-(rail|banner)-c1-action-${action}$`))
        .click();
      const box = rail.getByRole("textbox");
      await box.fill("Not before Monday.");

      fs.writeFileSync(filePath, plan("Tuesday"));
      await expect(fileConflictNotice(page)).toContainText(
        "Ship it on Tuesday.",
      );
      await expect(
        page.getByTestId("file-conflict-action-reattach"),
      ).toHaveCount(0);
      await expect(box).toHaveValue("Not before Monday.");

      // The file's version can go without taking the comment with it.
      await overwriteDiskFile(page);
      await expect(fileConflictNotice(page)).toHaveCount(0);
      await expect(box).toHaveValue("Not before Monday.");
      await box.press("ControlOrMeta+Enter");
      await expect
        .poll(() => readProjectFile(projectDir, name))
        .toContain("Not before Monday.");
    });
  }

  for (const change of ["rewritten", "deleted"]) {
    test(`Keep comment leaves the draft in place when the file was ${change} before the watcher caught up`, async ({
      page,
    }) => {
      let holdEvents = false;
      await page.routeWebSocket(/\/api\/markdown-file\/events/, (socket) => {
        socket.connectToServer().onMessage((message) => {
          if (!holdEvents) socket.send(message);
        });
      });
      const plan = (day: string) => `# Plan\n\nShip it on ${day}.\n`;
      const path = writeProjectFile(projectDir, "keep.md", plan("Friday"));
      await openMarkdownFile(page, path);
      await selectRichText(page, "Friday");
      await page.getByTestId("selection-menu-action-comment").click();
      const box = page.getByTestId("document-review-rail").getByRole("textbox");
      await box.fill("Will support be ready?");
      fs.writeFileSync(path, plan("Tuesday"));
      const notice = fileConflictNotice(page);
      await expect(notice).toContainText("Ship it on Tuesday.");

      holdEvents = true;
      if (change === "deleted") fs.unlinkSync(path);
      else fs.writeFileSync(path, plan("Monday"));
      const keep = notice.getByTestId("file-conflict-action-reattach");
      await keep.click();

      if (change === "deleted") {
        await expect(notice).toContainText("File moved or deleted");
        await expect(keep).toHaveCount(0);
        await expect(
          notice.getByTestId("file-conflict-action-copy"),
        ).toBeVisible();
      } else {
        await expect(notice).toContainText("Ship it on Monday.");
        await expect(keep).toBeVisible();
      }
      await expect(richTextEditor(page)).toContainText("Ship it on Friday.");
      await expect(box).toHaveValue("Will support be ready?");
      if (change === "rewritten") {
        await keep.click();
        await expect(notice).toHaveCount(0);
        await expect(richTextEditor(page)).toContainText("Ship it on Monday.");
        await expect(box).toHaveValue("Will support be ready?");
        expect(fs.readFileSync(path, "utf8")).toBe(plan("Monday"));
      }
    });
  }

  test("moves an unfinished comment onto the latest paragraph and waits for Save", async ({
    page,
  }) => {
    const plan = (day: string) =>
      `# Plan\n\nShip it on ${day}.\n\nTell the team.\n`;
    const path = writeProjectFile(projectDir, "move.md", plan("Friday"));
    await openMarkdownFile(page, path);
    await selectRichText(page, "Friday");
    await page.getByTestId("selection-menu-action-comment").click();
    const box = page.getByTestId("document-review-rail").getByRole("textbox");
    await box.fill("Will support");

    fs.writeFileSync(path, plan("Tuesday"));
    const notice = fileConflictNotice(page);
    await expect(notice).toContainText("Ship it on Tuesday.");
    await box.pressSequentially(" be ready?");
    const latest = "# Plan\n\nPricing starts at $10.\n\nShip it on Monday.\n";
    fs.writeFileSync(path, latest);
    await expect(notice).toContainText("Ship it on Monday.");
    await notice.getByTestId("file-conflict-action-reattach").click();

    await expect(notice).toHaveCount(0);
    await expect(box).toBeFocused();
    await expect(box).toHaveValue("Will support be ready?");
    await expect(richTextEditor(page)).toContainText("Pricing starts at $10.");
    expect(fs.readFileSync(path, "utf8")).toBe(latest);
    await box.press("ControlOrMeta+Enter");
    await expect
      .poll(() => fs.readFileSync(path, "utf8"))
      .toContain("{==Ship it on Monday.==}{>>Will support be ready?<<}");
  });

  for (const width of [1280, 390]) {
    test(`leads with keeping a draft and offers copy and overwrite in More options at ${width}px`, async ({
      page,
      context,
    }) => {
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      await page.setViewportSize({ width, height: 844 });
      const name = `reload-${width}.md`;
      const plan = (day: string) => `# Plan\n\nShip it on ${day}.\n`;
      const filePath = writeProjectFile(projectDir, name, plan("Friday"));
      await openMarkdownFile(page, filePath);
      await selectRichText(page, "Friday");
      await page.getByTestId("selection-menu-action-comment").click();
      const box = reviewPanel(page).getByRole("textbox");
      await box.fill("Not before Monday.");

      fs.writeFileSync(filePath, plan("Tuesday"));
      const notice = fileConflictNotice(page);
      await expect(notice).toContainText(
        "Move your comment to the whole paragraph above",
      );
      const passage = notice.getByTestId("file-conflict-passage");
      await expect(passage).toHaveText("Ship it on Tuesday.");
      await expect(passage).toBeInViewport({ ratio: 1 });
      await expect(box).toHaveValue("Not before Monday.");
      const heading = richTextEditor(page).getByRole("heading");
      const bottom = await notice.evaluate(
        (el) => el.getBoundingClientRect().bottom,
      );
      const top = await heading.evaluate(
        (el) => el.getBoundingClientRect().top,
      );
      expect(
        top,
        "The notice should clear the first heading",
      ).toBeGreaterThanOrEqual(bottom);
      await expect(notice).toContainText("New version on disk");
      await expect(notice.getByRole("button").first()).toHaveText(
        "Keep comment on new text",
      );
      const options = notice.getByTestId("file-conflict-action-options");
      const reload = notice.getByTestId("file-conflict-action-reload");
      // The secondary actions should fit on one line, even on a phone.
      const bounds = await Promise.all(
        [notice.getByTestId("file-conflict-action-back"), reload, options].map(
          (button) =>
            button.evaluate((el) => el.getBoundingClientRect().toJSON()),
        ),
      );
      expect(Math.max(...bounds.map((b) => b.top))).toBeLessThan(
        Math.min(...bounds.map((b) => b.bottom)),
      );
      const copy = page.getByTestId("file-conflict-action-copy");
      await expect(copy).toBeHidden();
      await options.click();
      await expect(copy).toHaveText("Copy your comment");
      await copy.click();
      await expect(copy).toHaveText("Copied");
      await page.keyboard.press("Escape");
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
        "Not before Monday.",
      );
      await notice.getByTestId("file-conflict-action-back").click();
      await expect(box).toBeFocused();
      await expect(box).toBeInViewport({ ratio: 1 });
      await expect(box).toHaveValue("Not before Monday.");

      // Overwriting asks first, and changing one's mind loses nothing.
      await options.click();
      await page.getByTestId("file-conflict-action-overwrite").click();
      await expect(page.getByTestId("overwrite-confirm")).toContainText(name);
      await expect(page.getByTestId("overwrite-confirm-cancel")).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("overwrite-confirm")).toHaveCount(0);
      expect(readProjectFile(projectDir, name)).toBe(plan("Tuesday"));
      await expect(box).toHaveValue("Not before Monday.");

      await expect(reload).toHaveText("Discard and reload");
      await reload.click();
      await expect(notice).toHaveCount(0);
      await expect(box).toHaveCount(0);
      await expect(richTextEditor(page)).toContainText("Tuesday");
    });
  }

  test("says a reload also discards edits that couldn't be saved", async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await muteLiveEvents(page);
    await page.setViewportSize({ width: 768, height: 844 });
    const filePath = writeProjectFile(
      projectDir,
      "edits.md",
      "# Plan\n\nShip it on Friday.\n",
    );
    await openMarkdownFile(page, filePath);
    await expect(richTextEditor(page)).toContainText("Friday");
    fs.writeFileSync(filePath, "# Plan\n\nShip it on Tuesday.\n");
    await richTextEditor(page).getByText("Ship it").click();
    await page.keyboard.type("soon");
    await expect(documentSaveStatus(page)).toHaveAccessibleName(
      "Save conflict",
    );

    const { x, y } = await selectRichText(page, "Plan");
    await page.mouse.click(x, y, { button: "right" });
    await page
      .getByTestId("editor-context-menu-action-suggest-replacement")
      .click();
    await page
      .getByTestId("document-comment-fallback")
      .getByRole("textbox")
      .fill("Launch plan");
    const notice = fileConflictNotice(page);
    await expect(notice).toContainText(
      "discards your edits and the suggestion you’re writing, so copy them first.",
    );
    const copy = notice.getByTestId("file-conflict-action-copy");
    await expect(copy).toHaveText("Copy your changes");
    await copy.click();
    await expect(copy).toHaveText("Copied");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(
      "\n\nDraft suggestion\nLaunch plan",
    );
  });

  test("leaves the reviewer's choice alone when the event stream reconnects", async ({
    page,
  }) => {
    const connections: WebSocketRoute[] = [];
    const reportVersion = (version: string) =>
      connections.at(-1)?.send(
        JSON.stringify({
          event: "change",
          data: JSON.stringify({ path: "choice.md", exists: true, version }),
        }),
      );
    await page.routeWebSocket(/\/api\/markdown-file\/events/, (socket) => {
      connections.push(socket);
    });
    const filePath = writeProjectFile(projectDir, "choice.md", "# Plan\n");
    await openMarkdownFile(page, filePath, "code");
    await expect(codeEditor(page)).toContainText("Plan");
    fs.writeFileSync(filePath, "# New plan\n");
    await appendInCodeEditor(page, "Local.\n");
    const status = documentSaveStatus(page);
    await expect(status).toHaveAccessibleName("Save conflict");

    reportVersion("newer");
    await page.waitForTimeout(200);
    await expect(status).toHaveAccessibleName("Save conflict");

    await page.getByTestId("file-conflict-action-keep-editing").click();
    await expect(status).toHaveAccessibleName("Autosave paused");
    expect(connections).toHaveLength(1);
    await connections[0].close();
    await expect.poll(() => connections.length).toBe(2);
    reportVersion("newer");
    await page.waitForTimeout(200);
    await expect(status).toHaveAccessibleName("Autosave paused");
    await expect(codeEditor(page)).toContainText("Local.");
  });

  test("resets Copied when the document changes", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await muteLiveEvents(page);
    const filePath = writeProjectFile(projectDir, "copied.md", "# Plan\n");
    await openMarkdownFile(page, filePath, "code");
    await expect(codeEditor(page)).toContainText("Plan");
    fs.writeFileSync(filePath, "# Updated plan\n");
    await appendInCodeEditor(page, "One.");
    const copy = page.getByTestId("file-conflict-action-copy");
    await copy.click();
    await expect(copy).toHaveText("Copied");
    await appendInCodeEditor(page, "Two.");
    await expect(copy).toHaveText("Copy your changes", { timeout: 1000 });
  });

  test("overwrite after conflict marks the current draft saved", async ({
    page,
  }) => {
    await muteLiveEvents(page);

    const filePath = writeProjectFile(
      projectDir,
      "overwrite-conflict.md",
      "# Conflict\n\nOriginal body.\n",
    );

    await openMarkdownFile(page, filePath, "code");
    await expect(codeEditor(page)).toContainText("Original body.");

    fs.writeFileSync(filePath, "# Conflict\n\nExternal body.\n");
    await appendInCodeEditor(page, "Local overwrite body.\n");

    await expect(documentSaveStatus(page)).toHaveAttribute(
      "aria-label",
      "Save conflict",
    );
    // A rich-text edit made while autosave is paused has no timer to flush it.
    await page.getByTestId("document-editor-view-toggle").click();
    await richTextEditor(page).getByRole("heading").click();
    await page.keyboard.press("End");
    await page.keyboard.type("revised");
    await overwriteDiskFile(page);

    await expect
      .poll(() => readProjectFile(projectDir, "overwrite-conflict.md"))
      .toContain("{++revised++}");
    expect(readProjectFile(projectDir, "overwrite-conflict.md")).toContain(
      "Local overwrite body.",
    );
    await expect(documentSaveStatus(page)).toHaveAttribute(
      "aria-label",
      "Saved",
    );
    await expect(documentSaveStatus(page)).not.toHaveAttribute(
      "aria-label",
      "Save failed",
    );
    await expect(documentSaveStatus(page)).not.toHaveAttribute(
      "aria-label",
      "Unsaved changes",
    );

    logE2eEvent("stale-write.overwrite-saved", {
      file: "overwrite-conflict.md",
      size: fs.statSync(filePath).size,
    });
  });

  test("manual save preserves expected-version conflict behavior", async ({
    page,
  }) => {
    await muteLiveEvents(page);

    const filePath = writeProjectFile(
      projectDir,
      "manual-conflict.md",
      "# Manual Conflict\n\nOriginal body.\n",
    );

    await openMarkdownFile(page, filePath, "code");
    await expect(codeEditor(page)).toContainText("Original body.");

    fs.writeFileSync(filePath, "# Manual Conflict\n\nExternal body.\n");
    await appendInCodeEditor(page, "Local body.\n");
    await page.keyboard.press(
      process.platform === "darwin" ? "Meta+S" : "Control+S",
    );

    await expect(documentSaveStatus(page)).toHaveAttribute(
      "aria-label",
      "Save conflict",
    );
    await expect(fileConflictNotice(page)).toContainText(
      "Roughdraft couldn’t combine your unsaved edits",
    );
    expect(readProjectFile(projectDir, "manual-conflict.md")).toBe(
      "# Manual Conflict\n\nExternal body.\n",
    );

    logE2eEvent("stale-write.manual-conflict", {
      file: "manual-conflict.md",
    });
  });

  test("rejects autosave after external content changes with stable metadata", async ({
    page,
  }) => {
    await muteLiveEvents(page);

    const fixedTimestamp = new Date("2026-01-01T00:00:00.000Z");
    const filePath = writeProjectFile(
      projectDir,
      "metadata-conflict.md",
      "# Original\n",
    );
    fs.utimesSync(filePath, fixedTimestamp, fixedTimestamp);

    await openMarkdownFile(page, filePath, "code");
    await expect(codeEditor(page)).toContainText("Original");

    fs.writeFileSync(filePath, "# External\n");
    fs.utimesSync(filePath, fixedTimestamp, fixedTimestamp);
    await appendInCodeEditor(page, "Local body.\n");

    await expect(documentSaveStatus(page)).toHaveAttribute(
      "aria-label",
      "Save conflict",
    );
    expect(readProjectFile(projectDir, "metadata-conflict.md")).toBe(
      "# External\n",
    );

    logE2eEvent("stale-write.metadata-conflict-surfaced", {
      file: "metadata-conflict.md",
    });
  });

  test("keeps explanatory conflict choices visible while scrolled in a long document", async ({
    page,
  }) => {
    await muteLiveEvents(page);

    const longBody = Array.from(
      { length: 120 },
      (_, index) => `Paragraph ${index + 1}: local review text.`,
    ).join("\n\n");
    const filePath = writeProjectFile(
      projectDir,
      "long-conflict.md",
      `# Long conflict\n\n${longBody}\n`,
    );

    await openMarkdownFile(page, filePath, "code");
    await expect(codeEditor(page)).toContainText("Paragraph 1");

    await codeEditor(page).click();
    await page.keyboard.press(
      process.platform === "darwin" ? "Meta+End" : "Control+End",
    );
    fs.writeFileSync(
      filePath,
      "# Long conflict\n\nExternal body from another editor.\n",
    );
    await page.keyboard.type("Local draft at the bottom.\n");

    const conflictNotice = fileConflictNotice(page);
    await expect(conflictNotice).toBeVisible();
    await codeEditor(page)
      .getByText("Local draft at the bottom.")
      .scrollIntoViewIfNeeded();
    await expect(conflictNotice).toBeInViewport({ ratio: 1 });
    await expect(conflictNotice).toContainText(
      "Roughdraft couldn’t combine your unsaved edits",
    );
    await expect(conflictNotice).toContainText(
      "Reloading discards them, so copy them first.",
    );
    await expect(page.getByTestId("file-conflict-action-reload")).toHaveText(
      "Discard and reload",
    );
    await expect(
      page.getByTestId("file-conflict-action-keep-editing"),
    ).toBeVisible();
    await expect(
      page.getByTestId("file-conflict-action-overwrite"),
    ).toBeVisible();
  });

  test("keeps conflict banner and save status from overlapping", async ({
    page,
  }) => {
    await muteLiveEvents(page);

    const filePath = writeProjectFile(
      projectDir,
      "layout-conflict.md",
      "# Layout conflict\n\nOriginal body.\n",
    );

    for (const viewport of [
      { width: 1280, height: 720 },
      { width: 768, height: 900 },
      { width: 390, height: 844 },
    ]) {
      fs.writeFileSync(filePath, "# Layout conflict\n\nOriginal body.\n");
      await page.setViewportSize(viewport);
      await openMarkdownFile(page, filePath, "code");
      await expect(codeEditor(page)).toContainText("Original body.");

      fs.writeFileSync(filePath, "# Layout conflict\n\nExternal body.\n");
      await appendInCodeEditor(page, `Local body ${viewport.width}.\n`);

      const conflictNotice = fileConflictNotice(page);
      const saveStatus = documentSaveStatus(page);
      await expect(conflictNotice).toBeVisible();
      await expect(saveStatus).toBeVisible();
      await expect(saveStatus).toHaveAccessibleName("Save conflict");
      await page.evaluate(() => document.fonts.ready.then(() => undefined));

      const conflictBox = await conflictNotice.boundingBox();
      const statusBox = await saveStatus.boundingBox();

      if (!conflictBox || !statusBox) {
        throw new Error("Expected conflict banner and save status bounds");
      }

      const intersects =
        conflictBox.x < statusBox.x + statusBox.width &&
        conflictBox.x + conflictBox.width > statusBox.x &&
        conflictBox.y < statusBox.y + statusBox.height &&
        conflictBox.y + conflictBox.height > statusBox.y;

      logE2eEvent("stale-write.conflict-layout", {
        viewport,
        conflictBox,
        statusBox,
        intersects,
      });
      expect(
        intersects,
        `Save status overlaps the banner at ${viewport.width}px`,
      ).toBe(false);
      await page.getByTestId("file-conflict-action-reload").click();
      await expect(conflictNotice).toBeHidden();
      await expect(saveStatus).toHaveAccessibleName("Saved");
    }
  });

  test("saves an edit made while the page waits to hear about its last save @smoke", async ({
    page,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "slow-save.md",
      "# Slow save\n",
    );
    const save = await holdNextSaveAnswer(page);

    await openMarkdownFile(page, filePath, "code");
    await appendInCodeEditor(page, "First.\n");
    await save.written;
    await appendInCodeEditor(page, "Second.\n");
    await expect.poll(() => save.changesReported()).toBeGreaterThan(0);
    // Outlast the autosave delay: the second save has to wait for the first.
    await page.waitForTimeout(1_000);
    expect(save.saveCount()).toBe(1);
    await expect(fileConflictNotice(page)).toBeHidden();
    save.release();

    await expect
      .poll(() => readProjectFile(projectDir, "slow-save.md"))
      .toBe("# Slow save\nFirst.\nSecond.\n");
    await expect(documentSaveStatus(page)).toHaveAttribute(
      "aria-label",
      "Saved",
    );
    await expect(fileConflictNotice(page)).toBeHidden();
  });

  test("reports an outside edit made while the page waits to hear about its own save @smoke", async ({
    page,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "outside-edit.md",
      "# Outside edit\n",
    );
    const outsideContent = "# Outside edit\nFrom another editor.\n";
    const save = await holdNextSaveAnswer(page);

    await openMarkdownFile(page, filePath, "code");
    await appendInCodeEditor(page, "First.\n");
    await save.written;
    fs.writeFileSync(filePath, outsideContent);
    await appendInCodeEditor(page, "Second.\n");
    await expect
      .poll(() => save.changesReported(outsideContent))
      .toBeGreaterThan(0);
    save.release();

    await expect(fileConflictNotice(page)).toBeVisible();
    await expect(codeEditor(page)).toContainText("First.");
    await expect(codeEditor(page)).toContainText("Second.");
    expect(readProjectFile(projectDir, "outside-edit.md")).toBe(outsideContent);
  });

  test("saves an edit made while Done Reviewing waits to hear about its save @smoke", async ({
    page,
    request,
  }) => {
    const filePath = writeProjectFile(
      projectDir,
      "slow-handoff.md",
      "# Slow handoff\n",
    );
    // Done Reviewing only shows while an agent waits for the review.
    const agent = request.post("/api/review-events/watch", {
      data: {
        projectPath: projectDir,
        path: "slow-handoff.md",
        timeoutSeconds: 20,
      },
    });
    agent.catch(() => {});
    const save = await holdNextSaveAnswer(page);

    await openMarkdownFile(page, filePath, "code");
    await page.getByTestId("review-handoff-button").click();
    await save.written;
    await appendInCodeEditor(page, "One more thing.\n");
    await expect.poll(() => save.changesReported()).toBeGreaterThan(0);
    // Outlast the autosave delay, so the edit is due while the save is held.
    await page.waitForTimeout(1_000);
    await expect(fileConflictNotice(page)).toBeHidden();
    save.release();

    await expect
      .poll(() => readProjectFile(projectDir, "slow-handoff.md"))
      .toBe("# Slow handoff\nOne more thing.\n");
    await expect(documentSaveStatus(page)).toHaveAttribute(
      "aria-label",
      "Saved",
    );
    await expect(fileConflictNotice(page)).toBeHidden();
  });
});
