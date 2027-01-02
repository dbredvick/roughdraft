import fs from "node:fs";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import {
  addHtmlReviewReply,
  updateHtmlReview,
} from "../../server/src/html-review";
import {
  createMarkdownProject,
  logE2eEvent,
  removeMarkdownProject,
  writeProjectFile,
} from "./helpers";

// Comments on the exact words a reviewer selects in an HTML artifact. The
// selection is built inside a sandboxed, scaled iframe from the caret under
// the pointer, so the geometry and the sandbox boundary are the behavior
// under test; the matching rules themselves are covered in jsdom.

const proseFixture = fs.readFileSync(
  path.join(import.meta.dirname, "fixtures", "prose-plan.html"),
  "utf8",
);
const figureFixture = proseFixture.replace(
  '<section id="options">',
  `<figure id="storage">
    <svg viewBox="0 0 180 45" width="180" style="user-select:text">
      <text x="10" y="30" data-testid="svg-label">the only copy</text>
    </svg>
    <figcaption>Storage diagram</figcaption>
  </figure><section id="options">`,
);

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

async function openArtifact(page: Page, absolutePath: string) {
  await page.goto(`/?${new URLSearchParams({ path: absolutePath })}`);
}

async function reopenArtifact(page: Page, absolutePath: string) {
  const response = await page.request.post("/api/open-request", {
    data: { path: absolutePath, url: page.url() },
  });
  expect(response.ok()).toBe(true);
}

async function omitSvgLineBoxes(page: Page) {
  // Keep the selection and remove only the SVG range geometry.
  await page.addInitScript(() => {
    const original = Range.prototype.getClientRects;
    Range.prototype.getClientRects = function () {
      if (this.startContainer.parentElement?.closest("svg")) {
        return [] as unknown as DOMRectList;
      }
      return original.call(this);
    };
  });
}

function artifactFrame(page: Page) {
  return page.frameLocator('[data-testid="html-artifact-frame"]');
}

function readReview(projectDir: string, artifact: string) {
  const reviewPath = path.join(projectDir, `${artifact}.roughdraft.json`);
  return fs.existsSync(reviewPath)
    ? JSON.parse(fs.readFileSync(reviewPath, "utf8"))
    : null;
}

/**
 * Where `words` are drawn on the page, in page pixels: the box of their
 * first occurrence inside the frame, mapped through the frame's position
 * and scale.
 */
async function wordsOnScreen(page: Page, words: string): Promise<Box> {
  const frameBox = await page.getByTestId("html-artifact-frame").boundingBox();
  if (!frameBox) throw new Error("frame not laid out");
  const inside = await artifactFrame(page)
    .getByTestId("plan")
    .evaluate((_plan, target) => {
      const walker = document.createTreeWalker(
        document.body,
        NodeFilter.SHOW_TEXT,
      );
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node as Text;
        const at = text.data.indexOf(target);
        if (at < 0) continue;
        const range = document.createRange();
        range.setStart(text, at);
        range.setEnd(text, at + target.length);
        const rect = range.getBoundingClientRect();
        return {
          rect: {
            x: rect.left,
            y: rect.top,
            width: rect.width,
            height: rect.height,
          },
          innerWidth: window.innerWidth,
        };
      }
      throw new Error(`"${target}" is not in the artifact`);
    }, words);
  const scale = frameBox.width / inside.innerWidth;
  return {
    x: frameBox.x + inside.rect.x * scale,
    y: frameBox.y + inside.rect.y * scale,
    width: inside.rect.width * scale,
    height: inside.rect.height * scale,
  };
}

/** Press just inside the first letter and release just inside the last. */
async function dragAcross(
  page: Page,
  firstWords: string,
  lastWords = firstWords,
) {
  const first = await wordsOnScreen(page, firstWords);
  const last =
    lastWords === firstWords ? first : await wordsOnScreen(page, lastWords);
  await page.mouse.move(first.x + 1, first.y + first.height / 2);
  await page.mouse.down();
  await page.mouse.move(last.x + last.width - 1, last.y + last.height / 2, {
    steps: 8,
  });
  await page.mouse.up();
}

async function saveSelectedQuote(
  page: Page,
  firstWords: string,
  lastWords: string,
  comment: string,
) {
  await dragAcross(page, firstWords, lastWords);
  const commentButton = page.getByTestId("html-artifact-selection-comment");
  await expect(commentButton).toHaveAttribute("data-visible", "true");
  await commentButton.click();
  await page.getByTestId("html-artifact-composer-input").fill(comment);
  await page.getByTestId("html-artifact-composer-submit").click();
}

async function screenBox(page: Page, testId: string): Promise<Box> {
  const box = await page.getByTestId(testId).first().boundingBox();
  if (!box) throw new Error(`${testId} is not laid out`);
  return box;
}

test.describe("HTML artifact review, comments on selected words", () => {
  let projectDir: string;

  test.beforeEach(() => {
    projectDir = createMarkdownProject("html-quotes");
  });

  test.afterEach(() => {
    removeMarkdownProject(projectDir);
  });

  test("quotes the words dragged across in comment mode, without the page seeing the press @smoke", async ({
    page,
    request,
  }) => {
    const artifact = "plan.html";
    const artifactPath = writeProjectFile(projectDir, artifact, proseFixture);
    const watch = request
      .post("/api/review-events/watch", {
        data: {
          projectPath: projectDir,
          path: artifact,
          timeoutSeconds: 25,
          batchWindowSeconds: 0,
        },
      })
      .then((response) => response.json());
    await openArtifact(page, artifactPath);
    const frame = artifactFrame(page);
    await expect(frame.getByTestId("option-server")).toBeVisible();

    await page.getByTestId("html-artifact-comment-toggle").click();
    await dragAcross(page, "stream it as rows come back");

    const composer = page.getByTestId("html-artifact-composer");
    await expect(composer).toBeVisible();
    await expect(composer.getByTestId("html-artifact-quote-chip")).toHaveText(
      "“stream it as rows come back”",
    );
    // Roughdraft's highlight replaces the native selection, on the words.
    await expect(page.getByTestId("html-artifact-quote-draft")).toHaveCount(1);
    expect(
      await frame
        .getByTestId("plan")
        .evaluate(() => String(document.getSelection())),
    ).toBe("");
    // Comment mode still swallowed every press.
    await expect(frame.getByTestId("clicks")).toHaveText("0");

    await page
      .getByTestId("html-artifact-composer-input")
      .fill("What if the stream is cut off halfway?");
    await page.getByTestId("html-artifact-composer-submit").click();
    await expect(page.getByTestId("html-artifact-pin-c1")).toBeVisible();

    const saved = readReview(projectDir, artifact);
    expect(saved.threads[0].anchor).toMatchObject({
      id: "option-server",
      tag: "p",
      quote: {
        exact: "stream it as rows come back",
        suffix: ", so large reports never stall.",
      },
    });

    // The faint wash sits on the words, and the pin in the margin beside
    // their line, not on top of them.
    const words = await wordsOnScreen(page, "stream it as rows come back");
    const mark = await screenBox(page, "html-artifact-quote-c1");
    expect(Math.abs(mark.x - words.x)).toBeLessThan(3);
    expect(Math.abs(mark.y - words.y)).toBeLessThan(3);
    expect(Math.abs(mark.width - words.width)).toBeLessThan(4);
    const paragraph = await frame.getByTestId("option-server").boundingBox();
    const pin = await screenBox(page, "html-artifact-pin-c1");
    expect(pin.x + pin.width).toBeLessThanOrEqual((paragraph?.x ?? 0) + 1);
    expect(pin.y).toBeLessThan(words.y + words.height);
    expect(pin.y + pin.height).toBeGreaterThan(words.y);

    await expect(page.getByTestId("html-artifact-thread-c1")).toContainText(
      "“stream it as rows come back”",
    );

    // A plain click still pins the element.
    await frame.getByTestId("option-client").click();
    await expect(composer).toBeVisible();
    await expect(composer).toContainText("<p>");
    await page.getByTestId("html-artifact-composer-cancel").click();

    // A native <select> never opened and the page saw no clicks.
    await expect(frame.getByTestId("clicks")).toHaveText("0");

    await page.getByTestId("review-handoff-button").click();
    const payload = await watch;
    expect(payload.events[0].feedback[0].element.quote.exact).toBe(
      "stream it as rows come back",
    );
  });

  test("a double-click narrows the element composer to the word, without moving it", async ({
    page,
  }) => {
    const artifactPath = writeProjectFile(
      projectDir,
      "plan.html",
      proseFixture,
    );
    await openArtifact(page, artifactPath);
    await expect(
      artifactFrame(page).getByTestId("option-server"),
    ).toBeVisible();
    await page.getByTestId("html-artifact-comment-toggle").click();

    const word = await wordsOnScreen(page, "stream");
    const x = word.x + word.width / 2;
    const y = word.y + word.height / 2;
    // Comment mode reaches the frame a moment after the toggle; hover
    // until the frame shows it is listening.
    await expect(async () => {
      await page.mouse.move(x, y + 2);
      await page.mouse.move(x, y);
      await expect(
        page.getByTestId("html-artifact-hover-highlight"),
      ).toBeVisible({ timeout: 300 });
    }).toPass();
    await page.mouse.click(x, y);
    const composer = page.getByTestId("html-artifact-composer");
    await expect(composer).toContainText("<p>");
    const opened = await composer.boundingBox();

    await page.mouse.dblclick(x, y);
    await expect(composer.getByTestId("html-artifact-quote-chip")).toHaveText(
      "“stream”",
    );
    // Same composer, same place: only its chip and the marking changed.
    const narrowed = await composer.boundingBox();
    expect({ x: narrowed?.x, y: narrowed?.y }).toEqual({
      x: opened?.x,
      y: opened?.y,
    });
    await expect(page.getByTestId("html-artifact-hover-highlight")).toHaveCount(
      0,
    );
    await expect(page.getByTestId("html-artifact-quote-draft")).toHaveCount(1);

    // Once text is typed, another double-click doesn't retarget it.
    await page.getByTestId("html-artifact-composer-input").fill("Why stream?");
    const other = await wordsOnScreen(page, "browser");
    await page.mouse.dblclick(
      other.x + other.width / 2,
      other.y + other.height / 2,
    );
    await expect(composer.getByTestId("html-artifact-quote-chip")).toHaveText(
      "“stream”",
    );
    await expect(composer).toHaveAttribute("data-nudged", "true");
    await expect(artifactFrame(page).getByTestId("clicks")).toHaveText("0");
  });

  test("outside comment mode, selecting words offers a Comment button", async ({
    page,
  }) => {
    const artifact = "plan.html";
    const artifactPath = writeProjectFile(projectDir, artifact, proseFixture);
    await openArtifact(page, artifactPath);
    const frame = artifactFrame(page);
    await expect(frame.getByTestId("option-client")).toBeVisible();

    // The page's own clicks still work outside comment mode.
    await frame.getByTestId("title").click();
    await expect(frame.getByTestId("clicks")).toHaveText("1");

    const words = await wordsOnScreen(page, "quick");
    await page.mouse.dblclick(
      words.x + words.width / 2,
      words.y + words.height / 2,
    );
    const button = page.getByTestId("html-artifact-selection-comment");
    await expect(button).toHaveAttribute("data-visible", "true");
    await button.click();

    const composer = page.getByTestId("html-artifact-composer");
    await expect(composer.getByTestId("html-artifact-quote-chip")).toHaveText(
      "“quick”",
    );
    await expect(button).toHaveCount(0);
    await page
      .getByTestId("html-artifact-composer-input")
      .fill("Quick for whom?");
    await page.getByTestId("html-artifact-composer-submit").click();
    await expect(page.getByTestId("html-artifact-pin-c1")).toBeVisible();
    expect(readReview(projectDir, artifact).threads[0].anchor).toMatchObject({
      id: "option-client",
      quote: { exact: "quick" },
    });

    // Select, then press C: the key reaches the app from inside the frame.
    const more = await wordsOnScreen(page, "large reports");
    await page.mouse.move(more.x + 1, more.y + more.height / 2);
    await page.mouse.down();
    await page.mouse.move(more.x + more.width - 1, more.y + more.height / 2, {
      steps: 6,
    });
    await page.mouse.up();
    // The frame has reported the selection once its button is offered.
    await expect(button).toHaveCount(1);
    await page.keyboard.press("c");
    await expect(composer.getByTestId("html-artifact-quote-chip")).toHaveText(
      "“large reports”",
    );
    // Commenting on the words takes precedence over C's other job: comment
    // mode was not toggled on as well.
    await page.waitForTimeout(100);
    await expect(
      page.getByTestId("html-artifact-comment-toggle"),
    ).toHaveAttribute("aria-pressed", "false");
    await page.getByTestId("html-artifact-composer-cancel").click();

    // Adjust a selection with the keyboard and press C at once, before the
    // adjustment has settled: the quote and its highlight are both the
    // words selected now.
    const reports = await wordsOnScreen(page, "reports");
    await page.mouse.dblclick(
      reports.x + reports.width / 2,
      reports.y + reports.height / 2,
    );
    for (let step = 0; step < " never".length; step += 1) {
      await page.keyboard.press("Shift+ArrowRight");
    }
    await page.keyboard.press("c");
    await expect(composer.getByTestId("html-artifact-quote-chip")).toHaveText(
      "“reports never”",
    );
    const extended = await wordsOnScreen(page, "reports never");
    await expect
      .poll(async () => {
        const mark = await screenBox(page, "html-artifact-quote-draft");
        return Math.round(mark.width - extended.width);
      })
      .toBeLessThan(4);
    await page.getByTestId("html-artifact-composer-cancel").click();

    // A copied selection gets no button.
    await page.mouse.dblclick(
      words.x + words.width / 2,
      words.y + words.height / 2,
    );
    await expect(button).toHaveCount(1);
    await frame
      .getByTestId("plan")
      .evaluate(() => document.execCommand("copy"));
    await page.waitForTimeout(700);
    await expect(button).toHaveCount(0);
  });

  for (const width of [1440, 390]) {
    test(`quotes a selectable SVG label at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 850 });
      const artifact = "diagram.html";
      const artifactPath = writeProjectFile(
        projectDir,
        artifact,
        proseFixture.replace(
          '<section id="options">',
          `<figure id="storage">
            <svg viewBox="0 0 240 60" style="display:block;width:100%;max-width:240px;user-select:text">
              <text x="10" y="30"><tspan data-testid="svg-label">the only copy</tspan></text>
            </svg>
            <figcaption>How the room saves its rules</figcaption>
          </figure><section id="options">`,
        ),
      );
      await openArtifact(page, artifactPath);
      await expect(artifactFrame(page).getByTestId("svg-label")).toBeVisible();
      await saveSelectedQuote(
        page,
        "the only copy",
        "the only copy",
        "Describe when this is saved.",
      );
      await expect(page.getByTestId("html-artifact-pin-c1")).toBeVisible();
      await expect(page.getByTestId("html-artifact-quote-c1")).toBeVisible();
      expect(readReview(projectDir, artifact).threads[0].anchor).toMatchObject({
        id: "storage",
        quote: { exact: "the only copy" },
      });
    });
  }

  test.describe("on a phone with touch input", () => {
    test.use({
      hasTouch: true,
      isMobile: true,
      viewport: { width: 390, height: 844 },
    });

    test("swiping a paragraph in pin mode scrolls without starting a comment", async ({
      page,
      context,
    }) => {
      const file = writeProjectFile(
        projectDir,
        "scroll.html",
        proseFixture.replace(
          "</main>",
          '<div style="height:150vh"></div></main>',
        ),
      );
      await openArtifact(page, file);
      const paragraph = artifactFrame(page).getByTestId("option-server");
      await expect(paragraph).toBeInViewport();
      await page.getByTestId("html-artifact-comment-toggle").tap();
      const box = await paragraph.boundingBox();
      if (!box) throw new Error("Expected a visible paragraph");
      const touch = await context.newCDPSession(page);
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x, y }],
      });
      for (const dy of [5, 25, 55, 90, 125]) {
        await touch.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [{ x, y: y - dy }],
        });
      }
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        touchPoints: [],
      });
      await expect
        .poll(() => paragraph.evaluate(() => window.scrollY))
        .toBeGreaterThan(0);
      await expect(page.getByTestId("html-artifact-composer")).toBeHidden();
    });

    for (const target of [
      {
        fixture: proseFixture,
        testId: "option-client",
        quote: "quick",
        action: "Comment",
        part: "option-client",
        figurePin: false,
      },
      {
        fixture: figureFixture.replace(
          '<figure id="storage">',
          '<div style="min-height:140vh">Earlier plan details</div><figure id="storage">',
        ),
        testId: "svg-label",
        quote: "the only copy",
        action: "Pin quote to figure",
        part: "storage",
        figurePin: true,
      },
    ]) {
      test(`offers ${target.action} after selecting text with touch input`, async ({
        page,
        context,
      }) => {
        if (target.figurePin) await omitSvgLineBoxes(page);
        const artifact = "plan.html";
        const artifactPath = writeProjectFile(
          projectDir,
          artifact,
          target.fixture,
        );
        await openArtifact(page, artifactPath);
        const label = artifactFrame(page).getByTestId(target.testId);
        await label.scrollIntoViewIfNeeded();
        await expect(label).toBeInViewport();
        const words = await wordsOnScreen(page, target.quote);
        const touch = await context.newCDPSession(page);
        await touch.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [
            { x: words.x + words.width / 2, y: words.y + words.height / 2 },
          ],
        });
        // Desktop Chromium emulates touch pointers. Set the native range
        // that the phone's selection handles would leave in the frame.
        await label.evaluate((element, quote) => {
          const node = element.firstChild as Text;
          const start = node.data.indexOf(quote);
          document
            .getSelection()
            ?.setBaseAndExtent(node, start, node, start + quote.length);
        }, target.quote);
        await touch.send("Input.dispatchTouchEvent", {
          type: "touchCancel",
          touchPoints: [],
        });
        const selection = await label.evaluate(() =>
          String(document.getSelection()),
        );
        expect(selection).toBe(target.quote);
        const action = page.getByTestId("html-artifact-selection-comment");
        await expect(action).toBeInViewport();
        await expect(action).toHaveText(target.action);
        await action.tap();
        await expect(
          page.getByTestId("html-artifact-quote-chip"),
        ).toContainText(`“${target.quote}”`);
        await page
          .getByTestId("html-artifact-composer-input")
          .fill("Clarify this wording.");
        await page.getByTestId("html-artifact-composer-submit").tap();
        await expect(page.getByTestId("html-artifact-pin-c1")).toBeVisible();
        expect(
          readReview(projectDir, artifact).threads[0].anchor,
        ).toMatchObject({
          id: target.part,
          quote: {
            exact: target.quote,
            ...(target.figurePin ? { figurePin: true } : {}),
          },
        });
        logE2eEvent("html-quote.touch-selection", {
          figurePin: target.figurePin,
          saved: true,
        });
      });
    }
  });

  test("shows and jumps to the revised sentence late in a long section", async ({
    page,
  }) => {
    const artifact = "long-plan.html";
    const previous = "Retry as soon as the stream closes.";
    const revised = "Back off before restarting the connection.";
    const context = (sentence: string) =>
      `When the client loses access, ${sentence} Keep the report available while reconnecting.`;
    const plan = (
      paragraph: string,
    ) => `<!doctype html><main data-testid="plan">
      <section id="recovery"><h1>Recovering a stream</h1>
        ${Array.from({ length: 30 }, (_, index) => `<p>Recovery step ${index + 1} keeps the report available in the browser.</p>`).join("")}
        <p>${paragraph}</p>
      </section></main>`;
    const artifactPath = writeProjectFile(
      projectDir,
      artifact,
      plan(context(previous)),
    );
    await openArtifact(page, artifactPath);
    const recommendation = artifactFrame(page).getByText(
      /When the client loses access/,
    );
    await recommendation.scrollIntoViewIfNeeded();
    await saveSelectedQuote(
      page,
      previous,
      previous,
      "Give the server a chance to recover.",
    );
    await expect(page.getByTestId("html-artifact-thread-c1")).toContainText(
      "Give the server a chance to recover.",
    );
    const handoff = page.request.post("/api/review-events/watch", {
      data: {
        projectPath: projectDir,
        path: artifact,
        timeoutSeconds: 20,
        batchWindowSeconds: 0,
      },
    });
    await page.getByTestId("review-handoff-button").click();
    expect((await (await handoff).json()).events).toHaveLength(1);
    expect(readReview(projectDir, artifact).threads[0].anchor.quote.exact).toBe(
      previous,
    );
    expect(
      readReview(projectDir, artifact).lastReview.parts[0].excerpt,
    ).not.toContain(previous);

    writeProjectFile(projectDir, artifact, plan(context(revised)));
    updateHtmlReview(artifactPath, (review) =>
      addHtmlReviewReply(review, {
        parentId: "c1",
        body: "Added a backoff.",
        by: "Agent",
      }),
    );
    await reopenArtifact(page, artifactPath);
    await expect(page.getByTestId("html-artifact-round")).toHaveText("Round 2");
    const excerpt = page.getByTestId("html-artifact-thread-c1-revision");
    const jump = page.getByTestId("html-artifact-thread-c1-jump");
    await expect(excerpt).toContainText(previous);
    await expect(excerpt).toContainText(revised);
    await expect(jump).toHaveText("Jump to revision");
    await expect(recommendation).not.toBeInViewport();
    await jump.click();
    await expect(recommendation).toBeInViewport();
    await expect(
      page.getByTestId("html-artifact-revision-mark").first(),
    ).toBeInViewport();
    logE2eEvent("html-quote.late-revision", {
      excerptShown: true,
      revealed: true,
    });

    // A rewrite can also remove both sides of the quote. Then only the
    // surviving section is a trustworthy destination.
    writeProjectFile(
      projectDir,
      artifact,
      plan("Send an alert to the operations channel."),
    );
    await reopenArtifact(page, artifactPath);
    await expect(
      artifactFrame(page).getByText("Send an alert to the operations channel."),
    ).toBeAttached();
    await expect(jump).toHaveText("Jump to section");
  });

  test("offers a figure pin when selected SVG words have no line boxes", async ({
    page,
  }) => {
    await omitSvgLineBoxes(page);
    const artifact = "figure.html";
    const artifactPath = writeProjectFile(projectDir, artifact, figureFixture);
    await openArtifact(page, artifactPath);
    await expect(artifactFrame(page).getByTestId("svg-label")).toBeVisible();
    await dragAcross(page, "the only copy");
    const action = page.getByTestId("html-artifact-selection-comment");
    await expect(action).toContainText("Pin quote to figure");
    await action.click();
    const composer = page.getByTestId("html-artifact-composer");
    await expect(
      composer.getByTestId("html-artifact-quote-chip"),
    ).toContainText("“the only copy”");
    await page
      .getByTestId("html-artifact-composer-input")
      .fill("Clarify this label.");
    await page.getByTestId("html-artifact-composer-submit").click();
    await expect(page.getByTestId("html-artifact-pin-c1")).toBeVisible();
    expect(readReview(projectDir, artifact).threads[0].anchor).toMatchObject({
      id: "storage",
      tag: "figure",
      quote: { exact: "the only copy", figurePin: true },
    });
  });

  test("follows the words through a rewrite, and says so when they are gone", async ({
    page,
  }) => {
    const artifact = "plan.html";
    const artifactPath = writeProjectFile(projectDir, artifact, proseFixture);
    writeProjectFile(
      projectDir,
      `${artifact}.roughdraft.json`,
      JSON.stringify({
        format: "roughdraft-html-review",
        version: 1,
        artifact,
        lastIds: { thread: 1, reply: 0 },
        threads: [
          {
            id: "c1",
            body: "What if the stream is cut off halfway?",
            by: "user",
            at: "2026-12-05T14:00:00Z",
            status: "open",
            replies: [],
            anchor: {
              id: "option-server",
              selector: "#option-server",
              tag: "p",
              text: "Build the file on the server and stream it as rows come back, so large reports never stall.",
              html: '<p id="option-server">Build the file on the server and stream it as rows come back, so large reports never stall.</p>',
              rect: { x: 300, y: 200, width: 600, height: 54 },
              viewport: { width: 1280, height: 720 },
              point: { x: 0.4, y: 0.2 },
              quote: {
                exact: "stream it as rows come back",
                prefix: "Build the file on the server and ",
                suffix: ", so large reports never stall.",
                start: 33,
              },
            },
          },
        ],
      }),
    );
    await openArtifact(page, artifactPath);
    const frame = artifactFrame(page);
    await expect(page.getByTestId("html-artifact-quote-c1")).toHaveCount(1);

    const marksLineUp = async (words: string) => {
      await expect
        .poll(async () => {
          const target = await wordsOnScreen(page, words);
          const mark = await screenBox(page, "html-artifact-quote-c1");
          return Math.abs(mark.x - target.x) + Math.abs(mark.y - target.y);
        })
        .toBeLessThan(4);
    };

    // The agent keeps the id, reorders the sentences, adds one in front and
    // curls the punctuation: the highlight follows the words.
    writeProjectFile(
      projectDir,
      artifact,
      proseFixture.replace(
        "Build the file on the server and stream it as rows come back, so large reports never stall.",
        'Large reports must never stall. We considered batching on a schedule. So the server builds the file and will <em data-testid="rewritten">stream it as rows come back</em>\u2014no waiting.',
      ),
    );
    await expect(frame.getByTestId("rewritten")).toBeVisible();
    await marksLineUp("stream it as rows come back");
    await expect(
      page.getByTestId("html-artifact-thread-c1-quote-lost"),
    ).toHaveCount(0);

    // The agent rewrites the words: the pin widens to the paragraph.
    writeProjectFile(
      projectDir,
      artifact,
      proseFixture.replace(
        "Build the file on the server and stream it as rows come back, so large reports never stall.",
        "Build the file on the server and send it in pages.",
      ),
    );
    await expect(
      page.getByTestId("html-artifact-thread-c1-quote-lost"),
    ).toBeVisible();
    await expect(page.getByTestId("html-artifact-quote-c1")).toHaveCount(0);
    await expect(page.getByTestId("html-artifact-pin-c1")).toBeVisible();
    await expect(page.getByTestId("html-artifact-thread-c1")).toContainText(
      "“stream it as rows come back”",
    );
  });

  test("saves words inside a display: contents span in the quote @smoke", async ({
    page,
  }) => {
    const artifact = "plan.html";
    const artifactPath = writeProjectFile(
      projectDir,
      artifact,
      proseFixture.replace(
        /(<p id="option-server"[^>]*>)[^<]*/,
        '$1This is <span style="display: contents">not </span>recommended.',
      ),
    );
    await openArtifact(page, artifactPath);
    await expect(
      artifactFrame(page).getByTestId("option-server"),
    ).toBeVisible();

    await saveSelectedQuote(page, "This", "recommended.", "Why rule it out?");

    await expect(
      page.getByTestId("html-artifact-quote-c1").first(),
    ).toBeVisible();
    const savedQuote = readReview(projectDir, artifact).threads[0].anchor.quote;
    logE2eEvent("html-quote.saved", { exact: savedQuote.exact });
    expect(savedQuote.exact).toBe("This is not recommended.");
  });

  test("replaces a saved highlight when the artifact edits its live text @smoke", async ({
    page,
  }) => {
    const artifactPath = writeProjectFile(
      projectDir,
      "plan.html",
      proseFixture.replace(
        /(<p id="option-server"[^>]*>)[^<]*/,
        "$1This is recommended.",
      ),
    );
    await openArtifact(page, artifactPath);
    const paragraph = artifactFrame(page).getByTestId("option-server");
    await expect(paragraph).toBeVisible();
    await saveSelectedQuote(page, "is recommended", "is recommended", "Why?");

    const highlight = page.getByTestId("html-artifact-quote-c1");
    const note = page.getByTestId("html-artifact-thread-c1-quote-lost");
    await expect(page.getByTestId("html-artifact-thread-c1")).toContainText(
      "“is recommended”",
    );
    await expect(highlight).toBeVisible();
    await expect(note).toHaveCount(0);
    await paragraph.evaluate((element) => {
      const text = element.firstChild as Text;
      text.insertData(text.data.indexOf("recommended"), "not ");
    });

    await expect(paragraph).toHaveText("This is not recommended.");
    await expect(note).toContainText("The words you quoted were rewritten.");
    await expect(note).toBeVisible();
    await expect(highlight).toHaveCount(0);
    await expect(page.getByTestId("html-artifact-pin-c1")).toBeVisible();
    logE2eEvent("html-quote.live-text-edited", {
      highlightCount: await highlight.count(),
      note: await note.textContent(),
    });
  });

  test("replaces a saved highlight when revealing a hidden word changes the quote @smoke", async ({
    page,
  }) => {
    const artifact = "plan.html";
    const artifactPath = writeProjectFile(
      projectDir,
      artifact,
      proseFixture.replace(
        /(<p id="option-server"[^>]*>)[^<]*/,
        '$1It is <span data-testid="negation" hidden>not </span>recommended.',
      ),
    );
    await openArtifact(page, artifactPath);
    const paragraph = artifactFrame(page).getByTestId("option-server");
    await expect(paragraph).toBeVisible();
    await saveSelectedQuote(page, "is", "recommended", "Why?");

    const highlight = page.getByTestId("html-artifact-quote-c1");
    const note = page.getByTestId("html-artifact-thread-c1-quote-lost");
    await expect(highlight.first()).toBeVisible();
    await expect(note).toHaveCount(0);
    const savedQuote = readReview(projectDir, artifact).threads[0].anchor.quote;
    expect(savedQuote.exact).toBe("is recommended");

    const word = paragraph.getByTestId("negation");
    await expect(word).toBeHidden();
    await word.evaluate((element) => element.removeAttribute("hidden"));
    await expect(word).toBeVisible();
    await expect(paragraph).toHaveText("It is not recommended.", {
      useInnerText: true,
    });
    logE2eEvent("html-quote.hidden-word-revealed", {
      savedQuote: savedQuote.exact,
      visibleText: await paragraph.innerText(),
    });

    await expect(note).toContainText("The words you quoted were rewritten.");
    await expect(note).toBeVisible();
    await expect(highlight).toHaveCount(0);
    await expect(page.getByTestId("html-artifact-pin-c1")).toBeVisible();
    await expect(page.getByTestId("html-artifact-thread-c1")).toContainText(
      "“is recommended”",
    );
    logE2eEvent("html-quote.hidden-word-highlight-cleared", {
      highlightCount: await highlight.count(),
      note: await note.textContent(),
    });

    await word.evaluate((element) => element.setAttribute("hidden", ""));
    await expect(highlight.first()).toBeVisible();
    await expect(note).toHaveCount(0);
  });

  test("hides a saved highlight and pin while CSS hides the quoted words @smoke", async ({
    page,
  }) => {
    const artifactPath = writeProjectFile(
      projectDir,
      "plan.html",
      proseFixture.replace(
        /(<p id="option-server"[^>]*>)[^<]*/,
        `$1This <span id="phrase" data-testid="phrase">is recommended</span>.
        <button onclick="const phrase = document.getElementById('phrase'); phrase.style.visibility = phrase.style.visibility === 'hidden' ? 'visible' : 'hidden';">Toggle phrase</button>`,
      ),
    );
    await openArtifact(page, artifactPath);
    const frame = artifactFrame(page);
    const phrase = frame.getByTestId("phrase");
    await expect(phrase).toBeVisible();
    await saveSelectedQuote(page, "is recommended", "is recommended", "Why?");

    const highlight = page.getByTestId("html-artifact-quote-c1");
    const pin = page.getByTestId("html-artifact-pin-c1");
    const thread = page.getByTestId("html-artifact-thread-c1");
    const note = thread.getByTestId("html-artifact-thread-c1-hidden");
    await expect(highlight).toBeVisible();
    await expect(pin).toBeVisible();

    const toggle = frame.getByRole("button", { name: "Toggle phrase" });
    await toggle.click();
    await expect(phrase).toHaveCSS("visibility", "hidden");
    logE2eEvent(
      "html-quote.css-visibility-changed",
      await phrase.evaluate((element) => ({
        visibility: getComputedStyle(element).visibility,
        width: element.getBoundingClientRect().width,
      })),
    );

    await expect(note).toHaveText("The words you quoted are hidden.");
    await expect(highlight).toHaveCount(0);
    await expect(pin).toHaveCount(0);
    await expect(thread).toContainText("Why?");
    const quote = thread.getByTestId("html-artifact-quote-chip");
    await expect(quote).toHaveText("“is recommended”");
    logE2eEvent("html-quote.css-hidden", {
      highlightCount: await highlight.count(),
      pinCount: await pin.count(),
      note: await note.textContent(),
      quote: await quote.textContent(),
    });

    await toggle.click();
    await expect(highlight).toBeVisible();
    await expect(pin).toBeVisible();
    await expect(note).toHaveCount(0);
    logE2eEvent("html-quote.css-visible-again", {
      highlightCount: await highlight.count(),
      pinCount: await pin.count(),
      noteCount: await note.count(),
    });
  });

  test("updates saved quote marks when a CSS checkbox hides and reveals the words @smoke", async ({
    page,
  }) => {
    const artifactPath = writeProjectFile(
      projectDir,
      "plan.html",
      `<!doctype html><html lang="en"><head><meta charset="utf-8">
        <style>
          main { padding: 48px 40px; }
          #hide:checked ~ #phrase { visibility: hidden; }
        </style>
        </head><body><main data-testid="plan">
          <p id="option-server">
            <input id="hide" type="checkbox"><label for="hide">Hide phrase</label>
            <span id="phrase" data-testid="phrase">is recommended</span>.
          </p>
        </main></body></html>`,
    );
    await openArtifact(page, artifactPath);
    const frame = artifactFrame(page);
    const phrase = frame.getByTestId("phrase");
    await expect(phrase).toBeVisible();
    await saveSelectedQuote(page, "is recommended", "is recommended", "Why?");

    const highlight = page.getByTestId("html-artifact-quote-c1");
    const pin = page.getByTestId("html-artifact-pin-c1");
    const thread = page.getByTestId("html-artifact-thread-c1");
    const note = thread.getByTestId("html-artifact-thread-c1-hidden");
    await expect(highlight).toBeVisible();
    await expect(pin).toBeVisible();

    const checkbox = frame.getByRole("checkbox", { name: "Hide phrase" });
    await checkbox.check();
    await expect(phrase).toHaveCSS("visibility", "hidden");
    logE2eEvent("html-quote.css-checkbox-checked", {
      visibility: await phrase.evaluate(
        (element) => getComputedStyle(element).visibility,
      ),
      highlightCount: await highlight.count(),
      pinCount: await pin.count(),
    });
    await expect(note).toHaveText("The words you quoted are hidden.");
    await expect(highlight).toHaveCount(0);
    await expect(pin).toHaveCount(0);
    await expect(thread).toContainText("Why?");
    await expect(thread.getByTestId("html-artifact-quote-chip")).toHaveText(
      "“is recommended”",
    );

    await checkbox.uncheck();
    await expect(phrase).toBeVisible();
    await expect(highlight).toBeVisible();
    await expect(pin).toBeVisible();
    await expect(note).toHaveCount(0);
    logE2eEvent("html-quote.css-checkbox-unchecked", {
      highlightCount: await highlight.count(),
      pinCount: await pin.count(),
      noteCount: await note.count(),
    });

    // Setting checked directly restyles the phrase without an input event.
    await checkbox.evaluate((element: HTMLInputElement) => {
      element.checked = true;
    });
    await expect(phrase).toHaveCSS("visibility", "hidden");
    await expect(note).toBeVisible();
    await expect(highlight).toHaveCount(0);
    await expect(pin).toHaveCount(0);
  });

  test("keeps both numbers of a grouped pin clickable in a 24 px gutter @smoke", async ({
    page,
  }) => {
    const artifactPath = writeProjectFile(
      projectDir,
      "plan.html",
      proseFixture.replace(
        "max-width: 680px; margin: 0 auto; padding: 48px 40px;",
        "padding: 48px 24px;",
      ),
    );
    await openArtifact(page, artifactPath);
    const paragraph = artifactFrame(page).getByTestId("option-server");
    await expect(paragraph).toBeVisible();
    expect(
      await paragraph.evaluate(
        (element) => element.getBoundingClientRect().left,
      ),
    ).toBe(24);

    await saveSelectedQuote(
      page,
      "Build the file",
      "Build the file",
      "Which file?",
    );
    await expect(page.getByTestId("html-artifact-pin-c1")).toBeVisible();
    await saveSelectedQuote(
      page,
      "on the server",
      "on the server",
      "Why there?",
    );

    const group = page.getByTestId("html-artifact-pin-group");
    await expect(group).toBeVisible();
    await expect(group).toHaveAttribute("aria-label", "Comments 1, 2");
    const overlay = await screenBox(page, "html-artifact-overlay");
    for (const number of [1, 2]) {
      const button = group.getByTestId(`html-artifact-pin-c${number}`);
      await expect(button).toHaveText(String(number));
      const box = await screenBox(page, `html-artifact-pin-c${number}`);
      logE2eEvent("html-quote.grouped-pin-position", {
        number,
        leftInOverlay: box.x - overlay.x,
      });
      expect(
        box.x,
        `Comment ${number} is clipped on the left`,
      ).toBeGreaterThanOrEqual(overlay.x);
      await button.click();
      await expect(
        page.getByTestId(`html-artifact-thread-c${number}`),
      ).toHaveAttribute("data-selected", "true");
    }
  });

  test("lines the highlight up with the words at Mobile width", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const artifactPath = writeProjectFile(
      projectDir,
      "plan.html",
      proseFixture,
    );
    await openArtifact(page, artifactPath);
    await expect(
      artifactFrame(page).getByTestId("option-server"),
    ).toBeVisible();
    await page.getByTestId("html-artifact-width-mobile").click();
    await expect
      .poll(() =>
        artifactFrame(page)
          .getByTestId("plan")
          .evaluate(() => window.innerWidth),
      )
      .toBe(390);
    await page.getByTestId("html-artifact-comment-toggle").click();
    await dragAcross(page, "never stall");
    await page.getByTestId("html-artifact-composer-input").fill("Promise?");
    await page.getByTestId("html-artifact-composer-submit").click();

    const words = await wordsOnScreen(page, "never stall");
    const mark = await screenBox(page, "html-artifact-quote-c1");
    expect(Math.abs(mark.x - words.x)).toBeLessThan(3);
    expect(Math.abs(mark.y - words.y)).toBeLessThan(3);
    // Text runs close to the edge on a phone; the pin stays on screen.
    const pin = await screenBox(page, "html-artifact-pin-c1");
    const frameBox = await page
      .getByTestId("html-artifact-frame")
      .boundingBox();
    expect(pin.x).toBeGreaterThanOrEqual(frameBox?.x ?? 0);
    expect(pin.x).toBeLessThan(words.x);
  });

  test("two quotes on one line share one margin control that reaches both", async ({
    page,
  }) => {
    const artifact = "plan.html";
    const artifactPath = writeProjectFile(projectDir, artifact, proseFixture);
    const paragraph =
      "Build the file on the server and stream it as rows come back, so large reports never stall.";
    const thread = (id: string, exact: string, body: string) => {
      const start = paragraph.indexOf(exact);
      return {
        id,
        body,
        by: "user",
        at: "2026-12-05T14:00:00Z",
        status: "open",
        replies: [],
        anchor: {
          id: "option-server",
          selector: "#option-server",
          tag: "p",
          text: paragraph,
          html: `<p id="option-server" data-testid="option-server">${paragraph}</p>`,
          rect: { x: 300, y: 200, width: 600, height: 54 },
          viewport: { width: 1280, height: 720 },
          point: { x: 0.1, y: 0.2 },
          quote: {
            exact,
            prefix: paragraph.slice(Math.max(0, start - 32), start),
            suffix: paragraph.slice(
              start + exact.length,
              start + exact.length + 32,
            ),
            start,
          },
        },
      };
    };
    writeProjectFile(
      projectDir,
      `${artifact}.roughdraft.json`,
      JSON.stringify({
        format: "roughdraft-html-review",
        version: 1,
        artifact,
        lastIds: { thread: 2, reply: 0 },
        threads: [
          thread("c1", "Build the file", "Which file?"),
          thread("c2", "on the server", "Why not the client?"),
        ],
      }),
    );
    await openArtifact(page, artifactPath);
    await expect(page.getByTestId("html-artifact-quote-c1")).toHaveCount(1);
    await expect(page.getByTestId("html-artifact-quote-c2")).toHaveCount(1);

    const group = page.getByTestId("html-artifact-pin-group");
    await expect(group).toHaveCount(1);
    await expect(group).toHaveText("12");
    // The control stays in the margin, left of the words.
    const words = await wordsOnScreen(page, "Build the file");
    const groupBox = await screenBox(page, "html-artifact-pin-group");
    expect(groupBox.x + groupBox.width).toBeLessThanOrEqual(words.x);

    // Moving between the numbers lights up each comment's words in turn.
    await page.getByTestId("html-artifact-pin-c1").hover();
    await expect(page.getByTestId("html-artifact-quote-c1")).toHaveAttribute(
      "data-strong",
      "true",
    );
    await expect(
      page.getByTestId("html-artifact-quote-c2"),
    ).not.toHaveAttribute("data-strong", "true");
    await page.getByTestId("html-artifact-pin-c2").hover();
    await expect(page.getByTestId("html-artifact-quote-c2")).toHaveAttribute(
      "data-strong",
      "true",
    );

    // And each opens its own comment.
    await page.getByTestId("html-artifact-pin-c1").click();
    await expect(page.getByTestId("html-artifact-thread-c1")).toHaveAttribute(
      "data-selected",
      "true",
    );
    await page.getByTestId("html-artifact-pin-c2").click();
    await expect(page.getByTestId("html-artifact-thread-c2")).toHaveAttribute(
      "data-selected",
      "true",
    );
  });
});
