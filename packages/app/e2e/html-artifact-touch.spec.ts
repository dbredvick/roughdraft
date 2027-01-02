import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import {
  createMarkdownProject,
  readProjectFile,
  removeMarkdownProject,
  writeProjectFile,
} from "./helpers";

const proseFixture = fs.readFileSync(
  path.join(import.meta.dirname, "fixtures", "prose-plan.html"),
  "utf8",
);

let projectDir: string;
test.beforeEach(() => {
  projectDir = createMarkdownProject("html-touch");
});
test.afterEach(() => {
  removeMarkdownProject(projectDir);
});

test("pins, edits and sends a paragraph comment by touch", async ({
  page,
  request,
}) => {
  const file = writeProjectFile(projectDir, "plan.html", proseFixture);
  await page.goto(`/?${new URLSearchParams({ path: file })}`);
  const frame = page.frameLocator('[data-testid="html-artifact-frame"]');
  const paragraph = frame.getByTestId("option-server");
  await expect(paragraph).toBeInViewport();

  const toggle = page.getByTestId("html-artifact-comment-toggle");
  await expect(toggle).toHaveText("Pin a comment", { useInnerText: true });
  await toggle.tap();
  const hint = page.getByTestId("html-artifact-pin-hint");
  await expect(hint).toBeInViewport();
  await paragraph.tap();
  const input = page.getByTestId("html-artifact-composer-input");
  await expect(input).toBeInViewport();
  await expect(hint).toBeHidden();
  await expect(
    page.getByTestId("html-artifact-draft-highlight"),
  ).toBeInViewport();
  await input.tap();
  // Playwright has no phone keyboard. Exercise the reduced space it leaves.
  const size = page.viewportSize();
  if (!size) throw new Error("Expected a phone viewport");
  await page.setViewportSize({ width: size.width, height: 420 });
  await page.keyboard.insertText("What if the export stalls?");
  // A synthesized click following the tap must not pick the paragraph again.
  await expect(page.getByTestId("html-artifact-composer")).not.toHaveAttribute(
    "data-nudged",
    "true",
  );
  const submit = page.getByTestId("html-artifact-composer-submit");
  await expect(submit).toBeInViewport({ ratio: 1 });
  await submit.tap();
  await expect(input).toBeHidden();
  await page.setViewportSize(size);

  await page.getByTestId("html-artifact-pin-c1").tap();
  await expect(page.getByTestId("html-artifact-thread-c1")).toContainText(
    "What if the export stalls?",
  );
  const saved = JSON.parse(
    readProjectFile(projectDir, "plan.html.roughdraft.json"),
  );
  expect(saved.threads[0].anchor.id).toBe("option-server");
  await expect(frame.getByTestId("clicks")).toHaveText("0");

  await page.getByTestId("html-artifact-thread-c1-edit").tap();
  await expect(input).toHaveValue("What if the export stalls?");
  await input.tap();
  await input.fill("What if the export stalls? Can we retry?");
  await submit.tap();
  await expect(input).toBeHidden();
  const watch = request.post("/api/review-events/watch", {
    data: {
      projectPath: projectDir,
      path: "plan.html",
      timeoutSeconds: 15,
      batchWindowSeconds: 0,
    },
  });
  await expect
    .poll(async () => {
      const response = await request.get("/api/review-events/status", {
        params: { projectPath: projectDir, path: "plan.html" },
      });
      return (await response.json()).watching;
    })
    .toBe(true);
  const send = page.getByTestId("review-handoff-button");
  await expect(send).toHaveText("Send review");
  await send.tap();
  await expect(page.getByTestId("html-artifact-waiting")).toBeVisible();
  expect((await (await watch).json()).events[0].feedback).toMatchObject([
    {
      id: "c1",
      body: "What if the export stalls? Can we retry?",
      element: { id: "option-server" },
    },
  ]);
});

test("reading taps belong to the artifact, including scripted paragraphs", async ({
  page,
}) => {
  const file = writeProjectFile(
    projectDir,
    "plan.html",
    `<!doctype html>
      <p id="details" data-testid="details">Show details</p>
      <p><button data-testid="refresh" onclick="this.textContent='Updated'">Refresh</button></p>
      <script>
        const details = document.getElementById("details");
        details.addEventListener("click", () => { details.textContent = "Daily CSV"; });
      </script>`,
  );
  await page.goto(`/?${new URLSearchParams({ path: file })}`);
  const frame = page.frameLocator('[data-testid="html-artifact-frame"]');
  const composer = page.getByTestId("html-artifact-composer");
  await frame.getByTestId("refresh").tap();
  await expect(frame.getByTestId("refresh")).toHaveText("Updated");
  await expect(composer).toBeHidden();
  await frame.getByTestId("details").tap();
  await expect(frame.getByTestId("details")).toHaveText("Daily CSV");
  await expect(composer).toBeHidden();
});

test("pin mode picks the whole item, row or figure around a paragraph", async ({
  page,
}) => {
  const file = writeProjectFile(
    projectDir,
    "plan.html",
    `<!doctype html>
      <p data-testid="paragraph">Download the report</p>
      <ul><li><p>Check <strong data-testid="item">totals</strong></p></li></ul>
      <table><tr id="daily" data-testid="row"><td><p data-testid="cell">CSV</p></td><td>Daily</td></tr></table>
      <figure><figcaption><p data-testid="caption">File sizes</p></figcaption></figure>`,
  );
  await page.goto(`/?${new URLSearchParams({ path: file })}`);
  const frame = page.frameLocator('[data-testid="html-artifact-frame"]');
  const composer = page.getByTestId("html-artifact-composer");
  await page.getByTestId("html-artifact-comment-toggle").tap();
  for (const [target, tag] of [
    ["paragraph", "p"],
    ["item", "li"],
    ["caption", "figure"],
  ] as const) {
    await frame.getByTestId(target).tap();
    await expect(composer).toContainText(`<${tag}>`);
    await page.getByTestId("html-artifact-composer-cancel").tap();
  }
  await frame.getByTestId("cell").tap();
  await expect(composer).toContainText("<tr>");
  const row = await frame.getByTestId("row").boundingBox();
  const outline = page.getByTestId("html-artifact-draft-highlight");
  await expect(outline).toBeVisible();
  expect(await outline.boundingBox()).toEqual(row);
  await page
    .getByTestId("html-artifact-composer-input")
    .fill("Can we run hourly?");
  await page.getByTestId("html-artifact-composer-submit").tap();
  const pin = page.getByTestId("html-artifact-pin-c1");
  await pin.tap();
  const saved = JSON.parse(
    readProjectFile(projectDir, "plan.html.roughdraft.json"),
  );
  expect(saved.threads[0].anchor).toMatchObject({ tag: "tr", id: "daily" });
  await page.getByTestId("html-artifact-thread-c1-delete").tap();
  await expect(pin).toBeHidden();
  expect(
    JSON.parse(readProjectFile(projectDir, "plan.html.roughdraft.json"))
      .threads,
  ).toEqual([]);
});

test("a touch selection in pin mode quotes only the selected words", async ({
  page,
}) => {
  const file = writeProjectFile(projectDir, "plan.html", proseFixture);
  await page.goto(`/?${new URLSearchParams({ path: file })}`);
  const frame = page.frameLocator('[data-testid="html-artifact-frame"]');
  const paragraph = frame.getByTestId("option-server");
  await expect(paragraph).toBeInViewport();
  await page.getByTestId("html-artifact-comment-toggle").tap();

  // Desktop WebKit and Chromium lack phone selection handles. Leave a
  // real range in the frame during the touch, then use the touch action.
  await paragraph.evaluate((el) => {
    el.addEventListener(
      "touchstart",
      () => {
        const text = el.firstChild as Text;
        const words = "large reports";
        const start = text.data.indexOf(words);
        document
          .getSelection()
          ?.setBaseAndExtent(text, start, text, start + words.length);
      },
      { once: true },
    );
  });
  await paragraph.tap();
  await page.getByTestId("html-artifact-selection-comment").tap();
  await expect(page.getByTestId("html-artifact-quote-chip")).toHaveText(
    "“large reports”",
  );
  await page.getByTestId("html-artifact-composer-input").fill("How large?");
  await page.getByTestId("html-artifact-composer-submit").tap();
  await expect(page.getByTestId("html-artifact-pin-c1")).toBeVisible();
  const saved = JSON.parse(
    readProjectFile(projectDir, "plan.html.roughdraft.json"),
  );
  expect(saved.threads[0].anchor.quote.exact).toBe("large reports");
});
