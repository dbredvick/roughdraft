import fs from "node:fs";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import {
  createMarkdownProject,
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

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

async function openArtifact(page: Page, absolutePath: string) {
  await page.goto(`/?${new URLSearchParams({ path: absolutePath })}`);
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
    .locator("body")
    .evaluate((body, target) => {
      const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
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
async function dragAcross(page: Page, words: string) {
  const box = await wordsOnScreen(page, words);
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + 1, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, y, { steps: 4 });
  await page.mouse.move(box.x + box.width - 1, y, { steps: 4 });
  await page.mouse.up();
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
    await expect(frame.locator("#option-server")).toBeVisible();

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
        .locator("body")
        .evaluate(() => String(document.getSelection())),
    ).toBe("");
    // Comment mode still swallowed every press.
    await expect(frame.locator("#clicks")).toHaveText("0");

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
    const paragraph = await frame.locator("#option-server").boundingBox();
    const pin = await screenBox(page, "html-artifact-pin-c1");
    expect(pin.x + pin.width).toBeLessThanOrEqual((paragraph?.x ?? 0) + 1);
    expect(pin.y).toBeLessThan(words.y + words.height);
    expect(pin.y + pin.height).toBeGreaterThan(words.y);

    await expect(page.getByTestId("html-artifact-thread-c1")).toContainText(
      "“stream it as rows come back”",
    );

    // A plain click still pins the element.
    await frame.locator("#option-client").click();
    await expect(composer).toBeVisible();
    await expect(composer).toContainText("<p>");
    await page.getByTestId("html-artifact-composer-cancel").click();

    // A native <select> never opened and the page saw no clicks.
    await expect(frame.locator("#clicks")).toHaveText("0");

    await page.getByTestId("review-handoff-button").click();
    const payload = await watch;
    expect(payload.events[0].feedback[0].element.quote.exact).toBe(
      "stream it as rows come back",
    );
  });
});
