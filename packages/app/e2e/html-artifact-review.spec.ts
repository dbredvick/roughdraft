import fs from "node:fs";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import {
  addHtmlReviewReply,
  setHtmlReviewThreadStatus,
  updateHtmlReview,
} from "../../server/src/html-review";
import {
  createMarkdownProject,
  logE2eEvent,
  muteLiveEvents,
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

async function reopenArtifact(page: Page, absolutePath: string) {
  const response = await page.request.post("/api/open-request", {
    data: { path: absolutePath, url: page.url() },
  });
  expect(response.ok()).toBe(true);
  await expect(response.json()).resolves.toEqual({ delivered: true });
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

  test("keeps loading plans when several are already open @smoke", async ({
    page,
    context,
  }) => {
    // Browsers allow six connections per site over HTTP/1.1, so a tab that
    // holds even one open leaves too few for the plans opened after it.
    for (let plan = 1; plan <= 7; plan += 1) {
      const tab = plan === 1 ? page : await context.newPage();
      const file = writeProjectFile(
        projectDir,
        `plan-${plan}.html`,
        `<!doctype html><h1 id="title">Plan ${plan}</h1>`,
      );
      await openArtifact(tab, file);
      await expect(
        artifactFrame(tab).getByRole("heading", { name: `Plan ${plan}` }),
      ).toBeVisible();
    }

    // The first tab still hears about changes, too.
    writeProjectFile(
      projectDir,
      "plan-1.html",
      '<!doctype html><h1 id="title">Plan 1, revised</h1>',
    );
    await expect(
      artifactFrame(page).getByRole("heading", { name: "Plan 1, revised" }),
    ).toBeVisible();
  });

  test("catches up by itself when a plan can be read again", async ({
    page,
  }) => {
    test.skip(
      process.platform === "win32" || process.getuid?.() === 0,
      "Taking away permissions stops neither root nor Windows from reading.",
    );
    const plan = (line: string) => `<!doctype html><h1>Plan</h1><p>${line}</p>`;
    const file = writeProjectFile(projectDir, "plan.html", plan("First line"));
    await openArtifact(page, file);
    await expect(artifactFrame(page).getByText("First line")).toBeVisible();

    writeProjectFile(projectDir, "plan.html", plan("New line"));
    fs.chmodSync(file, 0o000);
    // Another tab's comment makes this one load the plan, which fails.
    updateHtmlReview(file, (review) => ({ review, result: undefined }));
    await expect(page.getByTestId("html-artifact-error").first()).toBeVisible();
    await expect(artifactFrame(page).getByText("First line")).toBeVisible();

    fs.chmodSync(file, 0o644);
    await expect(artifactFrame(page).getByText("New line")).toBeVisible();
    await expect(page.getByTestId("html-artifact-error")).toHaveCount(0);
  });

  test("restores a legacy photo pin without following a truncated match to a new position", async ({
    page,
  }) => {
    const photo = (color: string, label: string) => {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 60"><rect width="120" height="60" fill="${color}"/><!--${"padding".repeat(160)}--></svg>`;
      return `<img width="120" height="60" src="data:image/svg+xml,${encodeURIComponent(svg)}" alt="${label}">`;
    };
    const original = photo("gold", "Warm white roofline");
    const other = photo("blue", "Cool white roofline");
    const renderArtifact = (first: string, second: string) =>
      `<!doctype html><main>${first}${second}</main>`;
    const artifact = "photos.html";
    const artifactPath = writeProjectFile(
      projectDir,
      artifact,
      renderArtifact(original, other),
    );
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
            body: "Crop this roofline photo",
            by: "user",
            at: "2026-12-05T14:00:00Z",
            status: "open",
            replies: [],
            anchor: {
              selector: "body > main > img:nth-of-type(1)",
              tag: "img",
              text: "",
              html: original.slice(0, 1_000),
              rect: { x: 8, y: 8, width: 120, height: 60 },
              viewport: { width: 1280, height: 720 },
              point: { x: 0.5, y: 0.5 },
            },
          },
        ],
      }),
    );

    await openArtifact(page, artifactPath);
    const frame = artifactFrame(page);
    const warmPhoto = frame.getByRole("img", { name: "Warm white roofline" });
    await expect(warmPhoto).toBeVisible();
    const pin = page.getByTestId("html-artifact-pin-c1");
    await expect(pin).toBeVisible();
    await pin.click();
    await expect(page.getByTestId("html-artifact-thread-c1")).toContainText(
      "Crop this roofline photo",
    );

    writeProjectFile(projectDir, artifact, renderArtifact(other, original));
    await expect(warmPhoto).toBeVisible();
    await expect(
      page.getByTestId("html-artifact-thread-c1-detached"),
    ).toBeVisible();
    await expect(pin).toHaveCount(0);
  });

  test("detaches removed SVG marks and keeps repeated labels in the original card", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1680, height: 900 });
    const blue = `<path d="M 0 0 H 60 V 60 H 0 Z ${"M 0 0 ".repeat(190)}" fill="blue"/>`;
    const green = '<path d="M 70 0 H 130 V 60 H 70 Z" fill="green"/>';
    const north =
      "<article><h2>North</h2><footer><button>Export</button></footer></article>";
    const south =
      "<article><h2>South</h2><footer><button>Export</button></footer></article>";
    const renderArtifact = (marks: string, cards: string) =>
      `<svg width="130" height="60" role="img" aria-label="Chart">${marks}</svg>${cards}`;
    const artifact = "chart.html";
    const artifactPath = writeProjectFile(
      projectDir,
      artifact,
      renderArtifact(blue + green, north + south),
    );
    await openArtifact(page, artifactPath);

    const frame = artifactFrame(page);
    await page.getByTestId("html-artifact-comment-toggle").click();
    const addComment = async (body: string) => {
      await page.getByTestId("html-artifact-composer-input").fill(body);
      await page.getByTestId("html-artifact-composer-submit").click();
    };
    await frame.getByRole("img", { name: "Chart" }).click({
      position: { x: 30, y: 30 },
    });
    await addComment("Label the blue mark");
    const southExport = frame
      .getByRole("article")
      .filter({ hasText: "South" })
      .getByRole("button", { name: "Export" });
    await southExport.click();
    await addComment("Clarify the South export");
    await expect(page.getByTestId("html-artifact-pin-c1")).toBeVisible();
    const southPin = page.getByTestId("html-artifact-pin-c2");
    await expect(southPin).toBeVisible();
    await page.reload();
    await expect(southPin).toBeVisible();

    writeProjectFile(
      projectDir,
      artifact,
      renderArtifact(green, south + north),
    );
    await expect(
      page.getByTestId("html-artifact-thread-c1-detached"),
    ).toBeVisible();
    await expect(page.getByTestId("html-artifact-pin-c1")).toHaveCount(0);
    await expect(southPin).toBeVisible();
    await expect
      .poll(async () => {
        const [pin, button] = await Promise.all([
          southPin.boundingBox(),
          southExport.boundingBox(),
        ]);
        return !!(
          pin &&
          button &&
          pin.y + pin.height >= button.y &&
          pin.y + pin.height <= button.y + button.height
        );
      })
      .toBe(true);

    writeProjectFile(projectDir, artifact, renderArtifact(green, north));
    await expect(
      page.getByTestId("html-artifact-thread-c2-detached"),
    ).toBeVisible();
  });

  test("keeps distinguishing button markup through a sidecar reload", async ({
    page,
  }) => {
    const north =
      '<section aria-label="North"><footer><button class="north">Details</button></footer></section>';
    const south =
      '<section aria-label="South"><footer><button class="south">Details</button></footer></section>';
    const artifact = "regions.html";
    const artifactPath = writeProjectFile(
      projectDir,
      artifact,
      `<main id="regions">${north}${south}</main>`,
    );
    await openArtifact(page, artifactPath);

    const frame = artifactFrame(page);
    await page.getByTestId("html-artifact-comment-toggle").click();
    await frame
      .getByRole("region", { name: "North" })
      .getByRole("button", { name: "Details" })
      .click();
    await page
      .getByTestId("html-artifact-composer-input")
      .fill("Add the North service details");
    await page.getByTestId("html-artifact-composer-submit").click();

    const pin = page.getByTestId("html-artifact-pin-c1");
    await expect(pin).toBeVisible();
    await page.reload();
    await expect(pin).toBeVisible();

    writeProjectFile(
      projectDir,
      artifact,
      `<main id="regions">${south}</main>`,
    );
    await expect(frame.getByRole("region", { name: "North" })).toHaveCount(0);
    await expect(frame.getByRole("button", { name: "Details" })).toBeVisible();
    await expect(
      page.getByTestId("html-artifact-thread-c1-detached"),
    ).toBeVisible();
    await expect(pin).toHaveCount(0);
  });

  test("restores a pin on identical cards and detaches it when its card is removed", async ({
    page,
  }) => {
    const card =
      '<article><h2>Service</h2><footer><button type="button">Details</button></footer></article>';
    const artifact = "identical-cards.html";
    const artifactPath = writeProjectFile(projectDir, artifact, card.repeat(3));
    await openArtifact(page, artifactPath);

    const details = artifactFrame(page).getByRole("button", {
      name: "Details",
    });
    const original = details.nth(1);
    await page.getByTestId("html-artifact-comment-toggle").click();
    await original.click();
    await page
      .getByTestId("html-artifact-composer-input")
      .fill("Review the middle Details button");
    await page.getByTestId("html-artifact-composer-submit").click();

    const pin = page.getByTestId("html-artifact-pin-c1");
    await expect(pin).toBeVisible();
    await page.reload();
    await expect(pin).toBeVisible();
    const [pinBounds, buttonBounds] = await Promise.all([
      pin.boundingBox(),
      original.boundingBox(),
    ]);
    if (!pinBounds || !buttonBounds) throw new Error("Missing pin or button");
    expect(pinBounds.y + pinBounds.height).toBeGreaterThan(buttonBounds.y);
    expect(pinBounds.y + pinBounds.height).toBeLessThan(
      buttonBounds.y + buttonBounds.height,
    );

    writeProjectFile(projectDir, artifact, card.repeat(2));
    await expect(details).toHaveCount(2);
    await expect(
      page.getByTestId("html-artifact-thread-c1-detached"),
    ).toBeVisible();
    await expect(pin).toHaveCount(0);
  });

  test("hides a pin while its native disclosure is closed", async ({
    page,
  }) => {
    const artifactPath = writeProjectFile(
      projectDir,
      "disclosure.html",
      '<details><summary>More details</summary><p id="note">Stable note</p><p>Plain note</p></details><p>Below the disclosure</p>',
    );
    await openArtifact(page, artifactPath);

    const frame = artifactFrame(page);
    const summary = frame.getByText("More details");
    const commentMode = page.getByTestId("html-artifact-comment-toggle");
    await summary.click();
    await commentMode.click();
    for (const note of ["Stable note", "Plain note"]) {
      await frame.getByText(note).click();
      await page
        .getByTestId("html-artifact-composer-input")
        .fill(`Clarify ${note}`);
      await page.getByTestId("html-artifact-composer-submit").click();
    }
    const pins = page.getByTestId(/^html-artifact-pin-c[12]$/);
    await expect(pins).toHaveCount(2);
    await commentMode.click();
    await summary.click();
    await expect(pins).toHaveCount(0);
    await expect(page.getByTestId("html-artifact-thread-c1")).toContainText(
      "Clarify Stable note",
    );
    await expect(page.getByTestId("html-artifact-thread-c2")).toContainText(
      "Clarify Plain note",
    );
    await expect(
      page.getByTestId(/^html-artifact-thread-c[12]-detached$/),
    ).toHaveCount(0);
    await expect(
      page.getByTestId(/^html-artifact-thread-c[12]-hidden$/),
    ).toHaveCount(2);

    await summary.click();
    await expect(pins).toHaveCount(2);
  });

  test("keeps a pin on a disclosure button whose label and expanded state change", async ({
    page,
  }) => {
    const artifactPath = writeProjectFile(
      projectDir,
      "toggle.html",
      `<main>
        <button type="button" aria-expanded="false">Show details</button>
        <p id="panel" hidden>Details about this report.</p>
        <button id="replace" type="button">Replace control</button>
      </main>
      <script>
        const [button] = document.getElementsByTagName("button");
        const panel = document.getElementById("panel");
        button.addEventListener("click", () => {
          panel.hidden = !panel.hidden;
          button.textContent = panel.hidden ? "Show details" : "Hide details";
          button.setAttribute("aria-expanded", String(!panel.hidden));
        });
        document.getElementById("replace").addEventListener("click", () => {
          button.replaceWith(button.cloneNode(true));
        });
      </script>`,
    );
    await openArtifact(page, artifactPath);
    const frame = artifactFrame(page);
    const commentMode = page.getByTestId("html-artifact-comment-toggle");
    const showDetails = frame.getByRole("button", { name: "Show details" });
    await commentMode.click();
    await expect(showDetails).toHaveCSS("cursor", "crosshair");
    await showDetails.click();
    await page
      .getByTestId("html-artifact-composer-input")
      .fill("Check this toggle");
    await page.getByTestId("html-artifact-composer-submit").click();

    const pin = page.getByTestId("html-artifact-pin-c1");
    const thread = page.getByTestId("html-artifact-thread-c1");
    await expect(pin).toBeVisible();
    await commentMode.click();
    await expect(showDetails).not.toHaveCSS("cursor", "crosshair");
    await showDetails.press("Enter");
    await expect(frame.getByText("Details about this report.")).toBeVisible();

    await thread
      .getByRole("textbox", { name: "Reply" })
      .fill("The toggle works");
    await thread.getByRole("button", { name: "Reply" }).click();
    await expect(thread).toContainText("The toggle works");
    await thread.getByRole("button", { name: "Resolve" }).click();
    await expect(pin).toHaveCount(0);
    await page.getByTestId("html-artifact-resolved-toggle").click();
    await thread.getByRole("button", { name: "Reopen" }).click();
    await expect(pin).toBeVisible();
    await expect(
      page.getByTestId("html-artifact-thread-c1-detached"),
    ).toHaveCount(0);

    // Restore the captured label and attributes, then remove the original
    // node. Its identically marked-up replacement should have no pin.
    await frame.getByRole("button", { name: "Hide details" }).press("Enter");
    await expect(showDetails).toBeVisible();
    await frame.getByRole("button", { name: "Replace control" }).click();
    await expect(showDetails).toBeVisible();
    await expect(
      page.getByTestId("html-artifact-thread-c1-detached"),
    ).toBeVisible();
    await expect(pin).toHaveCount(0);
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

    // The pin stays with the element when the artifact scrolls. A narrow
    // window shows the desktop layout scaled down, so 60 artifact pixels can
    // be fewer on screen.
    const frameScale = await page
      .getByTestId("html-artifact-frame")
      .evaluate((element) => {
        const frameElement = element as HTMLIFrameElement;
        return (
          frameElement.getBoundingClientRect().width / frameElement.offsetWidth
        );
      });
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
      .toBeCloseTo((pinBefore?.y ?? 0) - 60 * frameScale, 0);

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
    // The thread shows the reply before the sidecar write lands.
    await expect
      .poll(() => readReview(projectDir, "pricing.html").threads[0].replies)
      .toEqual([
        expect.objectContaining({
          id: "r1",
          body: "Or keep Pro and rename Team.",
        }),
      ]);

    await page.getByTestId("review-handoff-button").click();
    await expect(page.getByTestId("html-artifact-waiting")).toContainText(
      "Waiting for an update",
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

    await reopenArtifact(page, artifactPath);
    await expect(page.getByTestId("html-artifact-round")).toHaveText("Round 2");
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

  test("toggles comment mode with C while focus is inside the artifact, but not while typing there", async ({
    page,
  }) => {
    // Wide enough that Desktop is shown unscaled, so clicks land on target.
    await page.setViewportSize({ width: 1720, height: 900 });
    const artifactPath = writeProjectFile(
      projectDir,
      "shortcuts.html",
      `<!doctype html><main>
        <p><button type="button">Plain button</button></p>
        <p><label>Search <input aria-label="Search"></label></p>
        <p><button type="button" data-testid="own-c">Owns C</button></p>
        <p><search-box></search-box></p>
        <script>
          document.querySelector("[data-testid=own-c]").addEventListener("keydown", (event) => {
            if (event.key === "c") event.preventDefault();
          });
          customElements.define("search-box", class extends HTMLElement {
            connectedCallback() {
              this.attachShadow({ mode: "open" }).innerHTML =
                '<input aria-label="Component filter">';
            }
          });
        </script>
      </main>`,
    );
    await openArtifact(page, artifactPath);
    const frame = artifactFrame(page);
    const toggle = page.getByTestId("html-artifact-comment-toggle");
    await expect(toggle).toHaveAttribute("aria-pressed", "false");

    // Clicking into the artifact moves keyboard focus into its frame.
    const plainButton = frame.getByRole("button", { name: "Plain button" });
    await plainButton.click();
    await page.keyboard.press("c");
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("c");
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    // Caps Lock: an uppercase C without Shift is still a bare C.
    await page.keyboard.press("C");
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("c");
    await expect(toggle).toHaveAttribute("aria-pressed", "false");

    // Frame messages arrive in order, so if an earlier key had leaked through
    // as a toggle, this probe would land on the opposite state.
    const expectModeUntouched = async () => {
      await plainButton.focus();
      await page.keyboard.press("c");
      await expect(toggle).toHaveAttribute("aria-pressed", "true");
      await page.keyboard.press("c");
      await expect(toggle).toHaveAttribute("aria-pressed", "false");
    };

    // Typing in the artifact's own fields stays with the artifact.
    const search = frame.getByRole("textbox", { name: "Search" });
    await search.click();
    await page.keyboard.type("cat");
    await expect(search).toHaveValue("cat");
    await expectModeUntouched();
    // Including fields inside a component's shadow root.
    const componentSearch = frame.getByRole("textbox", {
      name: "Component filter",
    });
    await componentSearch.click();
    await page.keyboard.type("cat");
    await expect(componentSearch).toHaveValue("cat");
    await expectModeUntouched();

    // So does a C the artifact handles itself, and a C with a modifier.
    await frame.getByTestId("own-c").focus();
    await page.keyboard.press("c");
    await expectModeUntouched();
    await page.keyboard.press("ControlOrMeta+c");
    await expectModeUntouched();
    await page.keyboard.press("Alt+c");
    await expectModeUntouched();
    await page.keyboard.press("Shift+c");
    await expectModeUntouched();
  });

  test("works in a phone-width window: full-width artifact, comments in a sheet", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 740 });
    const artifactPath = writeProjectFile(
      projectDir,
      "pricing.html",
      dashboardFixture,
    );
    await openArtifact(page, artifactPath);
    const frame = artifactFrame(page);
    await expect(frame.getByTestId("artifact-status")).toContainText("monthly");

    const stage = await page.getByTestId("html-artifact-stage").boundingBox();
    expect(stage?.width).toBeGreaterThan(320);
    await expect(page.getByTestId("html-artifact-rail")).toBeHidden();

    await page.getByTestId("html-artifact-comment-toggle").click();
    await frame.getByTestId("artifact-status").click();
    const composer = page.getByTestId("html-artifact-composer");
    await expect(composer).toBeVisible();
    const box = await composer.boundingBox();
    expect(box?.x).toBeGreaterThanOrEqual(0);
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(375);
    await page
      .getByTestId("html-artifact-composer-input")
      .fill("Shorter, please");
    await page.getByTestId("html-artifact-composer-submit").click();
    await expect(page.getByTestId("html-artifact-pin-c1")).toBeVisible();

    await page.getByTestId("html-artifact-pin-c1").click();
    await expect(page.getByTestId("html-artifact-rail-sheet")).toBeVisible();
    await page
      .getByTestId("html-artifact-thread-c1-reply-input")
      .fill("Like 'Monthly prices'");
    await page.getByTestId("html-artifact-thread-c1-reply-submit").click();
    await expect(page.getByTestId("html-artifact-thread-c1")).toContainText(
      "Like 'Monthly prices'",
    );
    await expect
      .poll(
        () => readReview(projectDir, "pricing.html").threads[0].replies.length,
      )
      .toBe(1);
  });

  test("comments on the phone layout and re-anchors pins at each frame width @smoke", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1720, height: 900 });
    const artifactPath = writeProjectFile(
      projectDir,
      "launch.html",
      `<!doctype html><title>Launch</title>
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>
  body { margin: 0; font: 16px system-ui; }
  header { display: flex; justify-content: space-between; padding: 16px; }
  main { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; padding: 16px; }
  .menu { display: none; }
  @media (max-width: 639px) {
    main { grid-template-columns: 1fr; }
    .menu { display: block; }
    nav { display: none; }
  }
</style>
<header><strong>Launch</strong><nav>Docs Pricing Blog</nav>
<button class="menu" data-testid="launch-menu">Menu</button></header>
<main><section><h1 data-testid="launch-heading">Ship it</h1></section>
<section><p data-testid="launch-copy">Everything you need.</p></section></main>`,
    );
    await openArtifact(page, artifactPath);
    const frame = artifactFrame(page);
    const frameBox = page.getByTestId("html-artifact-frame");
    await expect(frame.getByTestId("launch-heading")).toBeVisible();
    await expect(frame.getByTestId("launch-menu")).toBeHidden();
    expect((await frameBox.boundingBox())?.width).toBeCloseTo(1280, 0);

    // Pin the second column at desktop width.
    await page.getByTestId("html-artifact-comment-toggle").click();
    await frame.getByTestId("launch-copy").click();
    await page.getByTestId("html-artifact-composer-input").fill("Sell harder");
    await page.getByTestId("html-artifact-composer-submit").click();
    await expect(page.getByTestId("html-artifact-pin-c1")).toBeVisible();

    // Switch to the phone layout: the menu button exists only there.
    await page.getByTestId("html-artifact-width-mobile").click();
    await expect
      .poll(async () => (await frameBox.boundingBox())?.width)
      .toBeCloseTo(390, 0);
    const menu = frame.getByTestId("launch-menu");
    await expect(menu).toBeVisible();

    // The desktop pin followed its element into the single-column layout.
    const copyBox = await frame.getByTestId("launch-copy").boundingBox();
    await expect
      .poll(async () => {
        const pin = await page
          .getByTestId("html-artifact-pin-c1")
          .boundingBox();
        return pin && copyBox
          ? Math.abs(pin.x - (copyBox.x + copyBox.width / 2)) < 2 &&
              pin.y + pin.height > copyBox.y - 2 &&
              pin.y + pin.height < copyBox.y + copyBox.height + 2
          : false;
      })
      .toBe(true);
    await expect(
      page.getByTestId("html-artifact-thread-c1-made-at"),
    ).toHaveText(/Made at 12\d\dpx wide/);

    await menu.click();
    await page
      .getByTestId("html-artifact-composer-input")
      .fill("Menu crowds the logo on phones");

    // Peeking at desktop mid-comment hides the element, not the draft.
    await page.getByTestId("html-artifact-width-desktop").click();
    await expect(menu).toBeHidden();
    await expect(
      page.getByTestId("html-artifact-composer-hidden"),
    ).toBeVisible();
    await expect(page.getByTestId("html-artifact-composer-input")).toHaveValue(
      "Menu crowds the logo on phones",
    );
    await page.getByTestId("html-artifact-width-mobile").click();
    await expect(
      page.getByTestId("html-artifact-composer-hidden"),
    ).toBeHidden();
    await page.getByTestId("html-artifact-composer-submit").click();
    await expect(page.getByTestId("html-artifact-pin-c2")).toBeVisible();
    await expect(
      page.getByTestId("html-artifact-thread-c2-made-at"),
    ).toBeHidden();

    const saved = readReview(projectDir, "launch.html");
    expect(saved.threads[1]).toMatchObject({
      id: "c2",
      anchor: { tag: "button", text: "Menu", viewport: { width: 390 } },
    });

    // Back on desktop the phone-only comment has no pin and says why.
    await page.getByTestId("html-artifact-width-desktop").click();
    await expect(menu).toBeHidden();
    await expect(page.getByTestId("html-artifact-pin-c2")).toBeHidden();
    await expect(page.getByTestId("html-artifact-pin-c1")).toBeVisible();
    await expect(
      page.getByTestId("html-artifact-thread-c2-made-at"),
    ).toHaveText("Made at 390px wide");
    await expect(
      page.getByTestId("html-artifact-thread-c2-hidden"),
    ).toBeVisible();
    await expect(
      page.getByTestId("html-artifact-thread-c2-detached"),
    ).toBeHidden();

    // One click on the note brings the phone layout and the pin back.
    await page.getByTestId("html-artifact-thread-c2-made-at").click();
    await expect(page.getByTestId("html-artifact-pin-c2")).toBeVisible();
    await expect(
      page.getByTestId("html-artifact-width-mobile"),
    ).toHaveAttribute("aria-pressed", "true");
  });

  test("shows the true desktop layout on a laptop-width window, scaled to fit, with pins on their elements", async ({
    page,
  }) => {
    // A 1280px window leaves the stage ~900px after the comment rail. Desktop
    // must still lay the artifact out at 1280px, not fall into its tablet
    // breakpoint.
    await page.setViewportSize({ width: 1280, height: 800 });
    const artifactPath = writeProjectFile(
      projectDir,
      "layout.html",
      `<!doctype html><title>Layout</title>
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>
  body { margin: 0; font: 16px system-ui; }
  main { display: grid; grid-template-columns: repeat(3, 1fr); gap: 24px; padding: 24px; }
  @media (max-width: 1023px) { main { grid-template-columns: 1fr; } }
</style>
<main><section data-testid="layout-one">One</section>
<section data-testid="layout-two">Two</section>
<section data-testid="layout-three">Three</section></main>`,
    );
    await openArtifact(page, artifactPath);
    const frame = artifactFrame(page);
    await expect(frame.getByTestId("layout-three")).toBeVisible();

    // Playwright's boundingBox() ignores the iframe's CSS transform, so work
    // out where an artifact element is drawn on screen from the frame's own
    // rect and the scale.
    const screenBox = async (testId: string) => {
      const outer = await page
        .getByTestId("html-artifact-frame")
        .evaluate((element) => {
          const rect = element.getBoundingClientRect();
          return { x: rect.x, y: rect.y, width: rect.width };
        });
      const inner = await frame.getByTestId(testId).evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return {
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
          viewport: window.innerWidth,
        };
      });
      const scale = outer.width / inner.viewport;
      return {
        x: outer.x + inner.x * scale,
        y: outer.y + inner.y * scale,
        width: inner.width * scale,
        height: inner.height * scale,
        scale,
      };
    };
    const innerWidth = () =>
      frame.getByTestId("layout-one").evaluate(() => window.innerWidth);
    expect(await innerWidth()).toBe(1280);
    const stage = await page.getByTestId("html-artifact-stage").boundingBox();
    expect(stage?.width).toBeLessThan(1280);
    await expect(page.getByTestId("html-artifact-frame-scale")).toBeVisible();

    // Three columns side by side: the desktop layout, not the stacked one.
    const one = await frame.getByTestId("layout-one").boundingBox();
    const three = await frame.getByTestId("layout-three").boundingBox();
    expect(one && three && Math.abs(one.y - three.y) < 1).toBe(true);

    // Hover and pick land on the element under the pointer, and the pin
    // sits on it in screen space.
    await page.getByTestId("html-artifact-comment-toggle").click();
    const target = frame.getByTestId("layout-three");
    const highlight = page.getByTestId("html-artifact-hover-highlight");
    // Comment mode reaches the frame asynchronously; move until it reports.
    await expect(async () => {
      await target.hover({ position: { x: 4, y: 4 } });
      await target.hover();
      await expect(highlight).toBeVisible({ timeout: 500 });
    }).toPass();
    const targetBox = await screenBox("layout-three");
    expect(targetBox.scale).toBeLessThan(0.9);
    const hover = await highlight.boundingBox();
    expect(hover).toBeTruthy();
    if (!hover) return;
    expect(Math.abs(hover.x - targetBox.x)).toBeLessThan(2);
    expect(Math.abs(hover.width - targetBox.width)).toBeLessThan(2);
    await target.click();
    await expect(frame.getByTestId("layout-three")).toBeVisible();
    const composer = await page
      .getByTestId("html-artifact-composer")
      .boundingBox();
    const stageBox = await page
      .getByTestId("html-artifact-stage")
      .boundingBox();
    expect(composer && stageBox).toBeTruthy();
    if (!composer || !stageBox) return;
    expect(composer.x + composer.width).toBeLessThanOrEqual(
      stageBox.x + stageBox.width + 1,
    );
    await page.getByTestId("html-artifact-composer-input").fill("Tighten");
    await page.getByTestId("html-artifact-composer-submit").click();
    const pin = await page.getByTestId("html-artifact-pin-c1").boundingBox();
    expect(pin).toBeTruthy();
    if (!pin) return;
    expect(pin.x).toBeGreaterThan(targetBox.x - 2);
    expect(pin.x).toBeLessThan(targetBox.x + targetBox.width + 2);
    expect(pin.y + pin.height).toBeGreaterThan(targetBox.y - 2);
    expect(pin.y + pin.height).toBeLessThan(targetBox.y + targetBox.height + 2);
    // The handoff tells the agent the comment was made on the desktop layout.
    await expect
      .poll(
        () =>
          readReview(projectDir, "layout.html")?.threads[0]?.anchor.viewport
            .width,
      )
      .toBe(1280);

    // Mobile fits as is, so it renders at actual size.
    await page.getByTestId("html-artifact-width-mobile").click();
    await expect.poll(innerWidth).toBe(390);
    await expect(page.getByTestId("html-artifact-frame-scale")).toBeHidden();
  });

  test("keeps review on the opened artifact when the page links or navigates elsewhere", async ({
    page,
  }) => {
    writeProjectFile(
      projectDir,
      "appendix.html",
      '<!doctype html><title>Appendix</title><h1 data-testid="appendix-heading">Appendix</h1>',
    );
    const artifactPath = writeProjectFile(
      projectDir,
      "report.html",
      `<!doctype html><title>Report</title>
<h1 data-testid="report-heading">Report</h1>
<a data-testid="report-link" href="appendix.html">Appendix</a>
<button data-testid="report-jump" onclick="location.href='appendix.html'">Jump</button>`,
    );
    await openArtifact(page, artifactPath);
    const frame = artifactFrame(page);
    await expect(frame.getByTestId("report-heading")).toBeVisible();

    // A link to another document opens beside Roughdraft, not inside it.
    const popup = page.waitForEvent("popup");
    await frame.getByTestId("report-link").click();
    await expect((await popup).getByTestId("appendix-heading")).toBeVisible();
    await expect(frame.getByTestId("report-heading")).toBeVisible();
    await expect(page.getByTestId("html-artifact-away")).toBeHidden();

    // A script navigation can't be redirected; review pauses instead.
    await frame.getByTestId("report-jump").click();
    await expect(page.getByTestId("html-artifact-away")).toBeVisible();
    await expect(
      page.getByTestId("html-artifact-comment-toggle"),
    ).toBeDisabled();

    await page.getByTestId("html-artifact-away-return").click();
    await expect(frame.getByTestId("report-heading")).toBeVisible();
    await expect(page.getByTestId("html-artifact-away")).toBeHidden();
    await page.getByTestId("html-artifact-comment-toggle").click();
    await frame.getByTestId("report-heading").click();
    await page.getByTestId("html-artifact-composer-input").fill("Bigger title");
    await page.getByTestId("html-artifact-composer-submit").click();
    await expect(page.getByTestId("html-artifact-thread-c1")).toContainText(
      "Bigger title",
    );
    expect(readReview(projectDir, "report.html").threads[0].anchor.text).toBe(
      "Report",
    );
    expect(readReview(projectDir, "appendix.html")).toBeNull();
  });

  // Exercise the handoff that writes the baseline, including the browser's
  // real whitespace and media-query behavior.
  async function finishRound(page: Page, artifact: string, round: number) {
    const handoff = page.request.post("/api/review-events/watch", {
      data: {
        projectPath: projectDir,
        path: artifact,
        timeoutSeconds: 20,
        batchWindowSeconds: 0,
      },
    });
    const button = page.getByTestId("review-handoff-button");
    // An immediate reopen can arrive while the prior round still shows Sent.
    await expect(button).toHaveText(/^(Approve|Send review)$/);
    await button.click();
    expect((await (await handoff).json()).events).toHaveLength(1);
    const saved = readReview(projectDir, artifact).lastReview;
    expect(saved.round).toBe(round);
    return saved.parts as {
      id: string;
      hash: string;
    }[];
  }

  test("holds the submitted draft until the agent explicitly reopens it @smoke", async ({
    page,
  }) => {
    const artifact = "handoff.html";
    const draft = (text: string) =>
      `<!doctype html><h1>Room plan</h1><p id="recommendation">${text}</p>`;
    const artifactPath = writeProjectFile(
      projectDir,
      artifact,
      draft("Submitted recommendation"),
    );
    await openArtifact(page, artifactPath);
    const frame = artifactFrame(page);
    const submitted = frame.getByText("Submitted recommendation");
    await page.getByTestId("html-artifact-comment-toggle").click();
    await submitted.click();
    await page
      .getByTestId("html-artifact-composer-input")
      .fill("Why this option?");
    await page.getByTestId("html-artifact-composer-submit").click();
    const thread = page.getByTestId("html-artifact-thread-c1");
    await expect(thread).toContainText("Why this option?");
    await finishRound(page, artifact, 1);

    const waiting = page.getByTestId("html-artifact-waiting");
    await expect(waiting).toContainText("Waiting for an update");
    await expect(page.getByTestId("html-artifact-round")).toHaveCount(0);

    writeProjectFile(projectDir, artifact, draft("Partial rewrite"));
    // Reloading the review goes through the same load path as a returning
    // reviewer and guarantees the file change is already visible to the server.
    await page.reload();
    await expect(waiting).toContainText("Waiting for an update");
    await expect(submitted).toBeVisible();
    await expect(frame.getByText("Partial rewrite")).toHaveCount(0);
    await expect(thread).toContainText("Why this option?");
    await expect(thread).not.toContainText("No reply");

    writeProjectFile(projectDir, artifact, draft("Revised recommendation"));
    await reopenArtifact(page, artifactPath);
    await expect(frame.getByText("Revised recommendation")).toBeVisible();
    await expect(waiting).toHaveCount(0);
    await expect(page.getByTestId("html-artifact-round")).toHaveText("Round 2");
    await expect(thread).toContainText("No reply");
  });

  test("refreshes a stale tab when its reply arrives after another tab submits @smoke", async ({
    page,
    context,
  }) => {
    const artifact = "shared-review.html";
    const artifactPath = writeProjectFile(
      projectDir,
      artifact,
      '<!doctype html><p id="recommendation">Submitted recommendation</p>',
    );
    const query = new URLSearchParams({
      projectPath: projectDir,
      path: artifact,
    });
    expect(
      (
        await page.request.post(`/api/html-artifact/threads?${query}`, {
          data: { body: "Why this option?", anchor: null },
        })
      ).status(),
    ).toBe(201);

    const stale = await context.newPage();
    await muteLiveEvents(stale);
    await openArtifact(stale, artifactPath);
    const thread = stale.getByTestId("html-artifact-thread-c1");
    await thread.click();
    await stale
      .getByTestId("html-artifact-thread-c1-reply-input")
      .fill("A reply from the stale tab");

    await openArtifact(page, artifactPath);
    await finishRound(page, artifact, 1);
    await expect(page.getByTestId("html-artifact-waiting")).toBeVisible();
    const waiting = stale.getByTestId("html-artifact-waiting");
    await expect(waiting).toHaveCount(0);

    const reply = stale.waitForResponse((response) =>
      response.url().includes("/api/html-artifact/threads/c1/replies?"),
    );
    await stale.getByTestId("html-artifact-thread-c1-reply-submit").click();
    const status = (await reply).status();
    logE2eEvent("html-artifact.stale-reply", { status });
    expect(status).toBe(409);
    await expect(waiting).toContainText("Waiting for an update");
    await expect(thread).not.toContainText("A reply from the stale tab");
    expect(readReview(projectDir, artifact).threads[0].replies).toEqual([]);
  });

  /** Posts to Roughdraft from the artifact's own window, as its scripts can. */
  async function postAsArtifact(page: Page, message: Record<string, unknown>) {
    const frame = page
      .frames()
      .find((item) => item.url().includes("/api/html-artifact/frame/"));
    if (!frame) throw new Error("The artifact's frame isn't loaded");
    await frame.evaluate((data) => {
      window.parent.postMessage(
        { source: "roughdraft-artifact", path: location.pathname, ...data },
        "*",
      );
    }, message);
  }

  test("keeps a half-written comment when the artifact asks to close it", async ({
    page,
  }) => {
    const artifact = "draft.html";
    await openArtifact(
      page,
      writeProjectFile(
        projectDir,
        artifact,
        '<!doctype html><h1 id="title">Plan</h1><p id="cap">Five cards</p>',
      ),
    );
    const frame = artifactFrame(page);
    const composer = page.getByTestId("html-artifact-composer");
    const input = page.getByTestId("html-artifact-composer-input");
    await page.getByTestId("html-artifact-comment-toggle").click();

    // Nothing typed: Escape closes it from inside the artifact too.
    await frame.getByText("Five cards").click();
    await expect(input).toBeVisible();
    await postAsArtifact(page, { type: "escape" });
    await expect(composer).toHaveCount(0);

    await frame.getByText("Five cards").click();
    await input.fill("Why five?");
    await postAsArtifact(page, { type: "escape" });
    await expect(composer).toHaveAttribute("data-nudged", "true");
    await expect(input).toHaveValue("Why five?");

    await postAsArtifact(page, { type: "leaving" });
    await expect(
      page.getByTestId("html-artifact-composer-hidden"),
    ).toBeVisible();
    await expect(input).toHaveValue("Why five?");
    await postAsArtifact(page, { type: "ready" });
    await expect(page.getByTestId("html-artifact-composer-hidden")).toHaveCount(
      0,
    );

    await page.getByTestId("html-artifact-composer-submit").click();
    await expect(page.getByTestId("html-artifact-thread-c1")).toContainText(
      "Why five?",
    );
    expect(readReview(projectDir, artifact).threads[0].anchor.id).toBe("cap");
  });

  test("doesn't send the review while a comment or reply is half written", async ({
    page,
  }) => {
    const artifact = "half-written.html";
    await openArtifact(
      page,
      writeProjectFile(
        projectDir,
        artifact,
        '<!doctype html><p id="cap">Five cards</p><p id="days">Two days</p>',
      ),
    );
    await page.getByTestId("html-artifact-comment-toggle").click();
    await artifactFrame(page).getByText("Five cards").click();
    const input = page.getByTestId("html-artifact-composer-input");
    await input.fill("Why five?");
    await page.getByTestId("html-artifact-composer-submit").click();
    const thread = page.getByTestId("html-artifact-thread-c1");
    await expect(thread).toBeVisible();

    const send = page.getByTestId("review-handoff-button");
    const status = page.getByTestId("review-handoff-status");
    await artifactFrame(page).getByText("Two days").click();
    await input.fill("Or three?");
    await send.click();
    await expect(status).toContainText("You’re still writing");
    await expect(input).toHaveValue("Or three?");
    await page.keyboard.press("Escape");
    await page.getByTestId("html-artifact-composer-cancel").click();

    await thread.click();
    const reply = page.getByTestId("html-artifact-thread-c1-reply-input");
    await reply.fill("Four is plenty.");
    await send.click();
    await expect(status).toContainText("You’re still writing");
    await expect(reply).toHaveValue("Four is plenty.");
    await page.keyboard.press("Escape");
    await page.getByTestId("html-artifact-thread-c1-reply-submit").click();
    await expect(thread).toContainText("Four is plenty.");

    await send.click();
    await expect(page.getByTestId("html-artifact-waiting")).toBeVisible();
    expect(readReview(projectDir, artifact).threads).toHaveLength(1);
  });

  test("keeps a half-written reply when the comments close or move @smoke", async ({
    page,
  }) => {
    const artifact = "keep-reply.html";
    await page.setViewportSize({ width: 390, height: 844 });
    const artifactPath = writeProjectFile(
      projectDir,
      artifact,
      '<!doctype html><p id="cap">Five cards</p>',
    );
    await openArtifact(page, artifactPath);
    await page.getByTestId("html-artifact-comment-toggle").click();
    await artifactFrame(page).getByText("Five cards").click();
    await page.getByTestId("html-artifact-composer-input").fill("Why five?");
    await page.getByTestId("html-artifact-composer-submit").click();

    const sheet = page.getByTestId("html-artifact-rail-sheet");
    const reply = page.getByTestId("html-artifact-thread-c1-reply-input");
    await page.getByTestId("html-artifact-pin-c1").click();
    await reply.fill("Four is plenty.");
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);

    // Closing the sheet doesn't let the review go without the reply.
    await page.getByTestId("review-handoff-button").click();
    await expect(page.getByTestId("review-handoff-status")).toContainText(
      "You’re still writing a reply",
    );
    await page.getByTestId("review-handoff-back").click();
    await expect(sheet).toBeVisible();
    await expect(reply).toBeFocused();
    await expect(reply).toHaveValue("Four is plenty.");

    await page.setViewportSize({ width: 1280, height: 844 });
    await expect(sheet).toHaveCount(0);
    await expect(reply).toHaveValue("Four is plenty.");
    await page.getByTestId("review-handoff-button").click();
    await page.getByTestId("review-handoff-back").click();
    await expect(reply).toBeFocused();
    await page.keyboard.type(" Or three.");
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(reply).toHaveValue("Four is plenty. Or three.");
    await page.getByTestId("html-artifact-thread-c1-reply-submit").click();
    await expect(page.getByTestId("html-artifact-thread-c1")).toContainText(
      "Four is plenty. Or three.",
    );
    await expect(reply).toHaveValue("");

    // The agent can settle the thread while an answer is being written.
    await reply.fill("Never mind.");
    updateHtmlReview(artifactPath, (review) =>
      setHtmlReviewThreadStatus(review, {
        targetId: "c1",
        resolved: true,
        by: "Agent",
      }),
    );
    await expect(
      page.getByTestId("html-artifact-thread-c1-reopen"),
    ).toBeVisible();
    await expect(reply).toHaveValue("Never mind.");
    await reply.fill("");
    await expect(reply).toBeFocused();
    await reply.fill("Why not?");
    await page.getByTestId("html-artifact-thread-c1-reply-discard").click();
    await expect(reply).toHaveCount(0);
    await page.getByTestId("html-artifact-resolved-toggle").click();
    await page.getByTestId("html-artifact-thread-c1").click();
    await page.getByTestId("html-artifact-thread-c1-reopen").click();
    await expect(reply).toHaveValue("");
    await page.keyboard.press("Escape");
    await page.getByTestId("review-handoff-button").click();
    await expect(page.getByTestId("html-artifact-waiting")).toBeVisible();
    expect(readReview(projectDir, artifact).threads[0].replies).toHaveLength(1);
  });

  for (const width of [1280, 390]) {
    test(`takes the reviewer back to a half-written comment at ${width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await openArtifact(
        page,
        writeProjectFile(
          projectDir,
          `back-${width}.html`,
          '<!doctype html><p id="cap">Five cards</p><div style="height:3000px"></div><p id="end">The end</p>',
        ),
      );
      const frame = artifactFrame(page);
      const input = page.getByTestId("html-artifact-composer-input");
      await page.getByTestId("html-artifact-comment-toggle").click();
      await frame.getByText("The end").click();
      await input.fill("Is it?");
      await page.getByTestId("html-artifact-composer-submit").click();
      await expect(page.getByTestId("html-artifact-pin-c1")).toBeVisible();
      await frame.getByText("Five cards").click();
      await input.fill("Why five?");

      // Looking at another thread leaves the comment where it was.
      if (width === 390) {
        await page.getByTestId("html-artifact-rail-open").click();
      }
      await page.getByTestId("html-artifact-thread-c1").click();
      await expect(frame.getByText("The end")).toBeInViewport();
      if (width === 390) await page.keyboard.press("Escape");

      await page.getByTestId("review-handoff-button").click();
      await page.getByTestId("review-handoff-back").click();
      await expect(input).toBeFocused();
      await expect(input).toHaveValue("Why five?");
      await expect(frame.getByText("Five cards")).toBeInViewport();

      const warning = page.waitForEvent("dialog");
      await page.close({ runBeforeUnload: true });
      expect((await warning).type()).toBe("beforeunload");
      await (await warning).dismiss();
      await expect(input).toHaveValue("Why five?");
    });
  }

  test("sends only a draft the reviewer has been shown @smoke", async ({
    page,
  }) => {
    const artifact = "unseen.html";
    const draft = (text: string) => `<!doctype html><p id="cap">${text}</p>`;
    const artifactPath = writeProjectFile(
      projectDir,
      artifact,
      draft("Five cards"),
    );
    await openArtifact(page, artifactPath);
    const frame = artifactFrame(page);
    await page.getByTestId("html-artifact-comment-toggle").click();
    await frame.getByText("Five cards").click();
    await page.getByTestId("html-artifact-composer-input").fill("Why five?");
    await page.getByTestId("html-artifact-composer-submit").click();
    const send = page.getByTestId("review-handoff-button");
    await expect(send).toBeEnabled();

    // The agent rewrites the draft, and the new one is slow to load.
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requested = page.waitForRequest("**/api/html-artifact/frame/**");
    await page.route("**/api/html-artifact/frame/**", async (route) => {
      await released;
      await route.continue();
    });
    writeProjectFile(projectDir, artifact, draft("Forty cards"));
    await requested;
    await expect(send).toBeDisabled();
    await expect(page.getByTestId("html-artifact-loading")).toBeVisible();

    release();
    await expect(frame.getByText("Forty cards")).toBeVisible();
    await expect(page.getByTestId("html-artifact-loading")).toHaveCount(0);
    await expect(send).toBeEnabled();
    await send.click();
    await expect(page.getByTestId("html-artifact-waiting")).toBeVisible();
    expect(readReview(projectDir, artifact).submission.html).toContain(
      "Forty cards",
    );
  });

  test("says when a changed part is hidden instead of closing the list", async ({
    page,
  }) => {
    const artifact = "responsive-change.html";
    const plan = (text: string) =>
      `<!doctype html><style>@media (min-width: 600px) { #phone { display: none } }</style>
<section id="both"><h2>Both</h2><p>${text}</p></section>
<section id="phone"><h2>Phone only</h2><p>${text}</p></section>`;
    const artifactPath = writeProjectFile(projectDir, artifact, plan("Before"));
    await openArtifact(page, artifactPath);
    await finishRound(page, artifact, 1);
    writeProjectFile(projectDir, artifact, plan("After"));
    await reopenArtifact(page, artifactPath);

    await page.getByTestId("html-artifact-round-changes-open").click();
    const phone = page.getByTestId("html-artifact-round-part-phone");
    await expect(phone).toContainText("Hidden on the page right now");
    await expect(phone.getByRole("button")).toHaveCount(0);
    await page
      .getByTestId("html-artifact-round-part-both")
      .getByRole("button")
      .click();
    await expect(
      page.getByTestId("html-artifact-thread-highlight"),
    ).toBeVisible();

    await page.getByTestId("html-artifact-width-mobile").click();
    await page.getByTestId("html-artifact-round-changes-open").click();
    await phone.getByRole("button").click();
    await expect(artifactFrame(page).getByText("Phone only")).toBeInViewport();
  });

  test("keeps a comment on a paragraph whose link the reviewer opened", async ({
    page,
  }) => {
    writeProjectFile(projectDir, "docs.html", "<!doctype html><p>Docs</p>");
    const artifact = "linked.html";
    const plan = (title: string) =>
      `<!doctype html><h1 id="title">${title}</h1><p>See <a href="docs.html">the docs</a> first</p>`;
    const artifactPath = writeProjectFile(projectDir, artifact, plan("Plan"));
    await openArtifact(page, artifactPath);
    const frame = artifactFrame(page);
    const popup = page.waitForEvent("popup");
    await frame.getByRole("link").click();
    await (await popup).close();

    await page.getByTestId("html-artifact-comment-toggle").click();
    await frame.getByText("first").click({ position: { x: 4, y: 8 } });
    await page.getByTestId("html-artifact-composer-input").fill("Which docs?");
    await page.getByTestId("html-artifact-composer-submit").click();
    await expect(page.getByTestId("html-artifact-pin-c1")).toBeVisible();
    expect(readReview(projectDir, artifact).threads[0].anchor).toMatchObject({
      tag: "p",
      html: '<p>See <a href="docs.html">the docs</a> first</p>',
    });

    writeProjectFile(projectDir, artifact, plan("Revised plan"));
    await expect(frame.getByText("Revised plan")).toBeVisible();
    await expect(page.getByTestId("html-artifact-pin-c1")).toBeVisible();
  });

  test("the same plan keeps its snapshot across frame widths and interactions @smoke", async ({
    page,
  }) => {
    const artifact = "responsive.html";
    const artifactPath = writeProjectFile(
      projectDir,
      artifact,
      `<!doctype html><style>
        p { white-space: pre-wrap }
        @media (max-width: 600px) { p { white-space: normal } }
      </style>
      <section id="summary"><h1>Fallback command</h1><p>Run the following command:
    npm test</p></section>
      <section id="demo"><button onclick="this.textContent='Running'">Run</button></section>`,
    );
    await openArtifact(page, artifactPath);
    const frame = artifactFrame(page);
    const command = frame.getByText("Run the following command:");
    await expect(command).toHaveCSS("white-space", "pre-wrap");
    await frame.getByRole("button", { name: "Run", exact: true }).click();
    await expect(frame.getByRole("button", { name: "Running" })).toBeVisible();
    const desktop = await finishRound(page, artifact, 1);
    expect(desktop.map(({ id }) => id)).toEqual(["summary", "demo"]);

    for (const [index, width] of ["tablet", "mobile"].entries()) {
      await reopenArtifact(page, artifactPath);
      await page.getByTestId(`html-artifact-width-${width}`).click();
      await expect(
        frame.getByRole("button", { name: "Run", exact: true }),
      ).toBeVisible();
      await expect(command).toHaveCSS(
        "white-space",
        width === "mobile" ? "normal" : "pre-wrap",
      );
      const parts = await finishRound(page, artifact, index + 2);
      expect
        .soft(
          parts.map(({ hash }) => hash),
          width,
        )
        .toEqual(desktop.map(({ hash }) => hash));
    }
  });

  test("reports a head-only stylesheet edit without marking unchanged parts", async ({
    page,
  }) => {
    const artifact = "command.html";
    const before = fs.readFileSync(
      path.join(import.meta.dirname, "fixtures", "head-stylesheet-edit.html"),
      "utf8",
    );
    const after = before.replace(
      ".command { white-space: pre-wrap",
      ".command { white-space: normal",
    );
    const artifactPath = writeProjectFile(projectDir, artifact, before);
    await openArtifact(page, artifactPath);
    const command = artifactFrame(page).getByText(/if retry:/);
    await expect(command).toHaveJSProperty(
      "innerText",
      "if retry:\n    reload()\n    save_snapshot()",
    );
    await page.getByTestId("html-artifact-comment-toggle").click();
    await command.click();
    await page
      .getByTestId("html-artifact-composer-input")
      .fill("Put the command on one line.");
    await page.getByTestId("html-artifact-composer-submit").click();
    await expect(page.getByTestId("html-artifact-thread-c1")).toBeVisible();
    await finishRound(page, artifact, 1);
    updateHtmlReview(artifactPath, (review) =>
      setHtmlReviewThreadStatus(review, {
        targetId: "c1",
        resolved: true,
        by: "Agent",
      }),
    );

    await reopenArtifact(page, artifactPath);
    await expect(page.getByTestId("html-artifact-round")).toHaveText("Round 2");
    const summary = page.getByTestId("html-artifact-round-summary");
    const outsideChange = "Styles, scripts or anything without an id changed.";
    await expect(summary).toContainText("No changes to the page.");
    await expect(summary).not.toContainText(outsideChange);
    const rows = page.getByTestId("html-artifact-round-parts");
    await expect(rows).toHaveCount(0);

    writeProjectFile(projectDir, artifact, after);
    await reopenArtifact(page, artifactPath);
    await expect(command).toHaveJSProperty(
      "innerText",
      "if retry: reload() save_snapshot()",
    );
    await expect(summary).toContainText(outsideChange);
    await expect(summary).not.toContainText("No changes to the page.");
    await expect(rows).toHaveCount(0);
  });

  // Whitespace edits the reader can see, which the source alone might seem
  // to rule out. Each must reach the round summary as a change.
  const visibleWhitespaceEdits = [
    {
      name: "a deleted space beside a hidden block",
      artifact: "hidden-gap.html",
      plan: (gap: boolean) =>
        `<!doctype html><main><section id="summary"><h1>Plan detail</h1><div data-testid="artifact-instruction"><strong>Save</strong>${gap ? " " : ""}<div hidden></div><em>now</em></div></section></main>`,
      // The hidden div makes no box, so the browser joins the two words.
      rendered: ["Save now", "Savenow"],
    },
    {
      name: "un-indented code under white-space: var()",
      artifact: "custom-property.html",
      plan: (indent: boolean) =>
        `<!doctype html><style>:root { --mode: pre-wrap } .command { white-space: var(--mode) }</style><main><section id="summary"><h1>Plan detail</h1><p class="command" data-testid="artifact-instruction">if retry:\n    reload()\n${indent ? "    " : ""}save_snapshot()</p></section></main>`,
      rendered: [
        "if retry:\n    reload()\n    save_snapshot()",
        "if retry:\n    reload()\nsave_snapshot()",
      ],
    },
  ];
  for (const edit of visibleWhitespaceEdits) {
    test(`reports ${edit.name} as a change`, async ({ page }) => {
      const artifactPath = writeProjectFile(
        projectDir,
        edit.artifact,
        edit.plan(true),
      );
      await openArtifact(page, artifactPath);
      const shown = artifactFrame(page).getByTestId("artifact-instruction");
      await expect(shown).toHaveJSProperty("innerText", edit.rendered[0]);
      await finishRound(page, edit.artifact, 1);

      writeProjectFile(projectDir, edit.artifact, edit.plan(false));
      await reopenArtifact(page, artifactPath);
      await expect(shown).toHaveJSProperty("innerText", edit.rendered[1]);
      await page.getByTestId("html-artifact-round-changes-open").click();
      await expect(
        page
          .getByTestId("html-artifact-round-parts")
          .getByTestId("html-artifact-round-part-summary"),
      ).toHaveAttribute("data-change", "changed");
    });
  }

  test("follows the agent's ids through a rewrite and shows what changed since the last round @smoke", async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width: 1720, height: 1000 });
    const appendix = [
      "Client recovery",
      "Connection timeouts",
      "Offline handling",
      "Load test",
      "Metrics",
      "Logging",
      "Deployment order",
      "Feature flag",
      "Support notes",
      "Alerting",
      "Incident response",
      "Rollback",
    ]
      .map(
        (title, index) =>
          `<section id="appendix-${index + 1}"><h2>${title}</h2><p>Verify this before enabling streams.</p></section>`,
      )
      .join("");
    const plan = (risk: string, options: string, steps = "") =>
      `<!doctype html><title>Plan</title><main id="plan"><h1>Plan</h1>
       <section id="risks"><h2>Risks</h2><p>${risk}</p></section>
       <section id="options"><h2>Options</h2><ul>${options}</ul></section>${steps}</main>`;
    const artifact = "plan.html";
    const artifactPath = writeProjectFile(
      projectDir,
      artifact,
      plan(
        "Streams can drop.",
        '<li id="opt-a">Polling</li><li id="opt-b">Server-sent events</li>',
      ),
    );
    await openArtifact(page, artifactPath);
    const frame = artifactFrame(page);

    // Round 1: raise a risk and ask about both options.
    await page.getByTestId("html-artifact-comment-toggle").click();
    for (const [target, body] of [
      ["#risks p", "What happens when the stream drops?"],
      ["#opt-a", "Can we drop this option?"],
      ["#opt-b", "Can this stay the default?"],
    ] as const) {
      await frame.locator(target).click(); // selector-check-ignore
      await page.getByTestId("html-artifact-composer-input").fill(body);
      await page.getByTestId("html-artifact-composer-submit").click();
      await expect(page.getByTestId("html-artifact-composer")).toHaveCount(0);
    }
    expect(
      readReview(projectDir, artifact).threads.map(
        (thread: { anchor: { id?: string } }) => thread.anchor.id,
      ),
    ).toEqual(["risks", "opt-a", "opt-b"]);

    const watch = request.post("/api/review-events/watch", {
      data: {
        projectPath: projectDir,
        path: artifact,
        timeoutSeconds: 20,
        batchWindowSeconds: 0,
      },
    });
    await expect(page.getByTestId("review-handoff-button")).toHaveText(
      "Send review",
    );
    await page.getByTestId("review-handoff-button").click();
    expect((await (await watch).json()).events[0].feedback).toHaveLength(3);
    const ended = readReview(projectDir, artifact).lastReview;
    expect(ended.round).toBe(1);
    expect(ended.parts.map((part: { id: string }) => part.id)).toEqual([
      "plan",
      "risks",
      "options",
      "opt-a",
      "opt-b",
    ]);

    expect(ended.parts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "risks", label: "Risks" }),
        expect.objectContaining({ id: "opt-a", label: "Polling" }),
      ]),
    );

    // The revision changes the risk, drops one option and leaves its thread unanswered.
    updateHtmlReview(artifactPath, (review) =>
      addHtmlReviewReply(review, {
        parentId: "c1",
        body: "Added a reconnect step.",
        by: "Claude",
      }),
    );
    updateHtmlReview(artifactPath, (review) =>
      setHtmlReviewThreadStatus(review, {
        targetId: "c3",
        resolved: true,
        by: "Claude",
      }),
    );
    writeProjectFile(
      projectDir,
      artifact,
      plan(
        "Streams drop on flaky networks; the client reconnects with backoff.",
        '<li id="opt-b">Server-sent events, chosen</li><li id="opt-c">WebSockets</li>',
        appendix,
      ),
    );

    await reopenArtifact(page, artifactPath);
    await expect(page.getByTestId("html-artifact-round")).toHaveText("Round 2");
    const summary = page.getByTestId("html-artifact-round-summary");
    await expect(summary).toContainText("1 resolved");
    await expect(summary).toContainText("1 replied to");
    await expect(summary).toContainText("1 without a reply");
    await expect(
      page.getByTestId("html-artifact-thread-c2-detached"),
    ).toBeVisible();
    const revision = page.getByTestId("html-artifact-thread-c1-revision");
    await expect(revision).toContainText("Streams can drop.");
    await expect(revision).toContainText("reconnects with backoff.");
    await page.getByTestId("html-artifact-thread-c1-jump").click();
    await expect(
      page.getByTestId("html-artifact-thread-highlight"),
    ).toBeVisible();
    await expect(page.getByTestId("html-artifact-change-opt-c")).toBeVisible();

    // Hiding the margin bars leaves the rows working: a row still scrolls to
    // its part and highlights it.
    await page.getByTestId("html-artifact-round-marks-toggle").click();
    await expect(page.getByTestId("html-artifact-change-opt-c")).toHaveCount(0);
    await page.getByTestId("html-artifact-round-changes-open").click();
    const parts = page.getByTestId("html-artifact-round-parts");
    await expect(
      parts.getByTestId("html-artifact-round-part-risks"),
    ).toHaveAttribute("data-change", "changed");
    await expect(
      parts.getByTestId("html-artifact-round-part-opt-b"),
    ).toHaveAttribute("data-change", "changed");
    await expect(
      parts.getByTestId("html-artifact-round-part-opt-c"),
    ).toHaveAttribute("data-change", "added");
    await expect(
      parts.getByTestId("html-artifact-round-part-opt-a"),
    ).toHaveAttribute("data-change", "removed");
    // The section's own text changed; adding an option did not change it.
    await expect(
      parts.getByTestId("html-artifact-round-part-options"),
    ).toHaveCount(0);
    await parts.getByRole("button", { name: /Rollback/ }).click();
    await expect(
      page.getByTestId("html-artifact-thread-highlight"),
    ).toBeVisible();
    // The selected part is deep in the plan and needs a real iframe scroll.
    await expect(
      frame.getByRole("heading", { name: "Rollback" }),
    ).toBeInViewport();

    // The rewritten paragraph can't be recognized, so the pin widens to the
    // section that still has the id; it doesn't detach or wander.
    await expect(page.getByTestId("html-artifact-thread-c1-round")).toHaveText(
      "Replied",
    );
    await expect(
      page.getByTestId("html-artifact-thread-c1-widened"),
    ).toBeVisible();
    await expect(page.getByTestId("html-artifact-pin-c2")).toHaveCount(0);
    await expect(page.getByTestId("html-artifact-thread-c2-round")).toHaveText(
      "No reply",
    );
    await expect(page.getByTestId("html-artifact-thread-c3-round")).toHaveText(
      "Resolved",
    );

    await page.setViewportSize({ width: 390, height: 844 });
    const round = page.getByTestId("html-artifact-rail-open");
    await expect(round).toBeInViewport();
    await expect(round).toContainText("Round 2");
    await round.click();
    await expect(summary).toBeInViewport();
    await expect(revision).toContainText("reconnects with backoff.");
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
