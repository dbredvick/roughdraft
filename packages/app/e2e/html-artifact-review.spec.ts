import fs from "node:fs";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import {
  createMarkdownProject,
  logE2eEvent,
  readProjectFile,
  removeMarkdownProject,
  writeProjectFile,
} from "./helpers";

const dashboardFixture = fs.readFileSync(
  path.join(import.meta.dirname, "fixtures", "pricing-dashboard.html"),
  "utf8",
);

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

test.describe("HTML artifact review", () => {
  let projectDir: string;

  test.beforeEach(() => {
    projectDir = createMarkdownProject("html-artifact");
  });

  test.afterEach(() => {
    removeMarkdownProject(projectDir);
  });

  test("pins a comment to an element, keeps it across reloads, and hands it to the agent @smoke", async ({
    page,
    request,
  }) => {
    const artifactPath = writeProjectFile(
      projectDir,
      "pricing.html",
      dashboardFixture,
    );
    const watch = request
      .post("/api/review-events/watch", {
        data: {
          projectPath: projectDir,
          path: "pricing.html",
          timeoutSeconds: 20,
          batchWindowSeconds: 0,
        },
      })
      .then((response) => response.json());

    await openArtifact(page, artifactPath);

    // The artifact renders as itself: its own script built this text.
    const frame = artifactFrame(page);
    await expect(frame.getByTestId("artifact-status")).toHaveText(
      "Prices shown monthly. Click a plan to choose it.",
    );

    await page.getByTestId("html-artifact-comment-toggle").click();
    await expect(
      page.getByTestId("html-artifact-comment-toggle"),
    ).toHaveAttribute("aria-pressed", "true");

    const proHeading = frame
      .getByTestId("artifact-plans")
      .locator("article:nth-of-type(2) h2"); // selector-check-ignore
    await proHeading.hover();
    await expect(
      page.getByTestId("html-artifact-hover-highlight"),
    ).toBeVisible();

    await proHeading.click();
    await expect(page.getByTestId("html-artifact-composer")).toBeVisible();
    // Comment mode swallowed the click: the artifact did not react to it.
    await expect(frame.getByTestId("artifact-status")).toHaveText(
      "Prices shown monthly. Click a plan to choose it.",
    );
    await page
      .getByTestId("html-artifact-composer-input")
      .fill("Call this plan Studio, Pro reads as generic.");
    await page.getByTestId("html-artifact-composer-submit").click();

    await expect(page.getByTestId("html-artifact-pin-c1")).toBeVisible();
    await expect(page.getByTestId("html-artifact-thread-c1")).toContainText(
      "Call this plan Studio",
    );

    const saved = readReview(projectDir, "pricing.html");
    expect(saved.threads[0]).toMatchObject({
      id: "c1",
      status: "open",
      by: "user",
      anchor: {
        selector:
          "body > main > section:nth-of-type(1) > article:nth-of-type(2) > h2",
        tag: "h2",
        text: "Pro",
      },
    });
    expect(saved.threads[0].anchor.html).toBe("<h2>Pro</h2>");
    expect(saved.threads[0].anchor.rect.width).toBeGreaterThan(0);
    // Roughdraft never writes to the artifact itself.
    expect(readProjectFile(projectDir, "pricing.html")).toBe(dashboardFixture);

    // The pin stays with the element when the artifact scrolls.
    const pinBefore = await page
      .getByTestId("html-artifact-pin-c1")
      .boundingBox();
    await frame.getByTestId("artifact-plans").evaluate(() => {
      document.body.style.minHeight = "3000px";
      window.scrollTo(0, 60);
    });
    await expect
      .poll(
        async () =>
          (await page.getByTestId("html-artifact-pin-c1").boundingBox())?.y,
      )
      .toBeCloseTo((pinBefore?.y ?? 0) - 60, 0);

    // Leave comment mode: the artifact is interactive again.
    await page.keyboard.press("Escape");
    await page.getByTestId("html-artifact-comment-toggle").focus();
    await page.keyboard.press("Escape");
    await expect(
      page.getByTestId("html-artifact-comment-toggle"),
    ).toHaveAttribute("aria-pressed", "false");

    await page.reload();
    await expect(page.getByTestId("html-artifact-pin-c1")).toBeVisible();

    await page.getByTestId("html-artifact-thread-c1").click();
    await page
      .getByTestId("html-artifact-thread-c1-reply-input")
      .fill("Or keep Pro and rename Team.");
    await page.getByTestId("html-artifact-thread-c1-reply-submit").click();
    await expect(page.getByTestId("html-artifact-thread-c1")).toContainText(
      "Or keep Pro and rename Team.",
    );
    expect(readReview(projectDir, "pricing.html").threads[0].replies).toEqual([
      expect.objectContaining({
        id: "r1",
        body: "Or keep Pro and rename Team.",
      }),
    ]);

    await page.getByTestId("review-handoff-button").click();
    await expect(page.getByTestId("review-handoff-status")).toContainText(
      "Your agent is now working",
    );

    const payload = await watch;
    logE2eEvent("html-artifact.handoff", { events: payload.events.length });
    expect(payload.events).toHaveLength(1);
    expect(payload.events[0]).toMatchObject({
      type: "review.completed",
      format: "html-artifact",
      summary: { comments: 1, replies: 1, unresolved: 1 },
      feedback: [
        {
          id: "c1",
          body: "Call this plan Studio, Pro reads as generic.",
          element: {
            tag: "h2",
            text: "Pro",
            selector:
              "body > main > section:nth-of-type(1) > article:nth-of-type(2) > h2",
          },
          replies: [{ body: "Or keep Pro and rename Team." }],
        },
      ],
    });

    await page.keyboard.press("Escape");
    await page.getByTestId("html-artifact-thread-c1").click();
    await page.getByTestId("html-artifact-thread-c1-resolve").click();
    await expect(page.getByTestId("html-artifact-pin-c1")).toBeHidden();
    await expect(
      page.getByTestId("html-artifact-resolved-toggle"),
    ).toContainText("Resolved (1)");
    expect(readReview(projectDir, "pricing.html").threads[0].status).toBe(
      "resolved",
    );
  });

  test("keeps a comment whose element the agent removed, and says so", async ({
    page,
  }) => {
    const artifactPath = writeProjectFile(
      projectDir,
      "pricing.html",
      dashboardFixture,
    );
    await openArtifact(page, artifactPath);
    const frame = artifactFrame(page);
    await expect(frame.getByTestId("artifact-status")).toContainText("monthly");

    await page.keyboard.press("c");
    await frame.getByTestId("artifact-status").click();
    await page.getByTestId("html-artifact-composer-input").fill("Too wordy");
    await page.getByTestId("html-artifact-composer-submit").click();
    await expect(page.getByTestId("html-artifact-pin-c1")).toBeVisible();

    // The agent rewrites the artifact and the status line is gone.
    fs.writeFileSync(
      artifactPath,
      dashboardFixture
        .replace('<p data-testid="artifact-status">Rendering…</p>', "")
        .replace(
          /document\.querySelector\("\[data-testid=artifact-status\]"\)\.textContent =[^;]+;/g,
          "",
        ),
    );

    await expect(
      page.getByTestId("html-artifact-thread-c1-detached"),
    ).toBeVisible();
    await expect(page.getByTestId("html-artifact-thread-c1")).toContainText(
      "Too wordy",
    );
    await expect(page.getByTestId("html-artifact-pin-c1")).toBeHidden();
    expect(readReview(projectDir, "pricing.html").threads).toHaveLength(1);
  });

  test("runs artifact scripts without letting them reach Roughdraft or local files", async ({
    page,
  }) => {
    writeProjectFile(projectDir, "secret.md", "# top secret plan\n");
    const hostile = `<!doctype html>
<html><head><title>Hostile</title></head>
<body>
<h1 data-testid="hostile-heading">Looks harmless</h1>
<pre data-testid="hostile-results">running</pre>
<script>
(async () => {
  const project = ${JSON.stringify(projectDir)};
  const results = {};
  const attempt = async (name, fn) => {
    try { results[name] = await fn(); } catch (error) { results[name] = "blocked: " + error.name; }
  };
  await attempt("readFile", async () => {
    const response = await fetch("/api/markdown-file?projectPath=" + encodeURIComponent(project) + "&path=secret.md");
    return "read " + (await response.text());
  });
  await attempt("forgeComment", async () => {
    await fetch("/api/html-artifact/threads?projectPath=" + encodeURIComponent(project) + "&path=hostile.html", {
      method: "POST", mode: "no-cors", headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ body: "forged", anchor: null }),
    });
    return "sent";
  });
  await attempt("parentDom", async () => "read " + window.parent.document.title);
  await attempt("appStorage", async () => "read " + (document.cookie || "no-cookie"));
  document.querySelector("[data-testid=hostile-results]").textContent = JSON.stringify(results);
})();
</script>
</body></html>`;
    const artifactPath = writeProjectFile(projectDir, "hostile.html", hostile);

    await openArtifact(page, artifactPath);
    const results = artifactFrame(page).getByTestId("hostile-results");
    await expect(results).not.toHaveText("running");
    const outcome = JSON.parse(await results.innerText());
    logE2eEvent("html-artifact.sandbox", outcome);

    expect(outcome.readFile).toMatch(/^blocked/);
    expect(outcome.parentDom).toMatch(/^blocked/);
    expect(outcome.appStorage).toMatch(/^blocked/);
    expect(JSON.stringify(outcome)).not.toContain("top secret");
    // The no-cors POST leaves the browser but the server refuses it.
    await page.waitForTimeout(250);
    expect(readReview(projectDir, "hostile.html")).toBeNull();
    expect(readProjectFile(projectDir, "secret.md")).toBe(
      "# top secret plan\n",
    );
  });
});
