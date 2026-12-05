import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  addHtmlReviewReply,
  addHtmlReviewThread,
  deleteHtmlReviewThread,
  emptyHtmlReview,
  formatHtmlFeedbackForTerminal,
  HtmlReviewFileError,
  htmlReviewFeedback,
  htmlReviewPathFor,
  htmlReviewSummary,
  readHtmlReview,
  setHtmlReviewThreadStatus,
  updateHtmlReview,
} from "./html-review";

const buttonAnchor = {
  selector: "#export",
  tag: "BUTTON",
  text: "Export CSV",
  html: '<button id="export">Export CSV</button>',
  rect: { x: 40, y: 320, width: 120, height: 36 },
  viewport: { width: 1280, height: 800 },
  point: { x: 0.25, y: 0.5 },
};

describe("html review sidecar", () => {
  let dir: string;
  let artifactPath: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "roughdraft-html-review-"));
    artifactPath = path.join(dir, "report.html");
    fs.writeFileSync(artifactPath, "<!doctype html><button id=export>");
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("lives next to the artifact and starts empty without touching disk", () => {
    expect(htmlReviewPathFor(artifactPath)).toBe(
      path.join(dir, "report.html.roughdraft.json"),
    );
    expect(readHtmlReview(artifactPath)).toEqual(emptyHtmlReview(artifactPath));
    expect(fs.existsSync(htmlReviewPathFor(artifactPath))).toBe(false);
  });

  it("round-trips a pinned thread with replies and resolution through disk", () => {
    updateHtmlReview(artifactPath, (review) =>
      addHtmlReviewThread(review, {
        body: "  Make this the primary action  ",
        anchor: buttonAnchor,
        at: "2026-12-05T12:00:00.000Z",
      }),
    );
    updateHtmlReview(artifactPath, (review) =>
      addHtmlReviewReply(review, {
        parentId: "c1",
        body: "Done, it is blue now.",
        by: "AI",
        at: "2026-12-05T12:05:00.000Z",
      }),
    );
    updateHtmlReview(artifactPath, (review) =>
      setHtmlReviewThreadStatus(review, {
        targetId: "r1",
        resolved: true,
        by: "AI",
        summary: "Restyled",
        at: "2026-12-05T12:06:00.000Z",
      }),
    );

    const onDisk = JSON.parse(
      fs.readFileSync(htmlReviewPathFor(artifactPath), "utf8"),
    );
    expect(onDisk).toEqual({
      format: "roughdraft-html-review",
      version: 1,
      artifact: "report.html",
      threads: [
        {
          id: "c1",
          body: "Make this the primary action",
          by: "user",
          at: "2026-12-05T12:00:00.000Z",
          status: "resolved",
          resolvedAt: "2026-12-05T12:06:00.000Z",
          resolvedBy: "AI",
          resolution: "Restyled",
          anchor: { ...buttonAnchor, tag: "button" },
          replies: [
            {
              id: "r1",
              body: "Done, it is blue now.",
              by: "AI",
              at: "2026-12-05T12:05:00.000Z",
            },
          ],
        },
      ],
    });
    expect(readHtmlReview(artifactPath)).toEqual(onDisk);
  });

  it("reopening a thread clears its resolution", () => {
    let review = addHtmlReviewThread(emptyHtmlReview(artifactPath), {
      body: "x",
      anchor: null,
    }).review;
    review = setHtmlReviewThreadStatus(review, {
      targetId: "c1",
      resolved: true,
      summary: "fixed",
    }).review;
    review = setHtmlReviewThreadStatus(review, {
      targetId: "c1",
      resolved: false,
    }).review;

    expect(review.threads[0]).not.toHaveProperty("resolvedAt");
    expect(review.threads[0]).not.toHaveProperty("resolution");
    expect(review.threads[0]?.status).toBe("open");
  });

  it("never reuses an id after a thread is deleted", () => {
    let review = emptyHtmlReview(artifactPath);
    for (const body of ["one", "two"]) {
      review = addHtmlReviewThread(review, { body, anchor: null }).review;
    }
    review = deleteHtmlReviewThread(review, "c1").review;
    review = addHtmlReviewThread(review, {
      body: "three",
      anchor: null,
    }).review;

    expect(review.threads.map((thread) => thread.id)).toEqual(["c2", "c3"]);
  });

  it("refuses to overwrite a sidecar it cannot read", () => {
    fs.writeFileSync(htmlReviewPathFor(artifactPath), "{ not json");

    expect(() =>
      updateHtmlReview(artifactPath, (review) =>
        addHtmlReviewThread(review, { body: "hi", anchor: null }),
      ),
    ).toThrow(HtmlReviewFileError);
    expect(fs.readFileSync(htmlReviewPathFor(artifactPath), "utf8")).toBe(
      "{ not json",
    );
  });

  it("rejects anchors that are not shaped like an element", () => {
    const review = emptyHtmlReview(artifactPath);
    expect(() =>
      addHtmlReviewThread(review, {
        body: "hi",
        anchor: { ...buttonAnchor, tag: "<img onerror=x>" },
      }),
    ).toThrow(/tag/);
    expect(() =>
      addHtmlReviewThread(review, {
        body: "hi",
        anchor: { ...buttonAnchor, selector: "" },
      }),
    ).toThrow(/selector/);
    expect(() =>
      addHtmlReviewThread(review, { body: "   ", anchor: null }),
    ).toThrow(/body/);
  });

  it("gives the agent open threads with the element they are pinned to", () => {
    let review = addHtmlReviewThread(emptyHtmlReview(artifactPath), {
      body: "Make this the primary action",
      anchor: buttonAnchor,
      at: "2026-12-05T12:00:00.000Z",
    }).review;
    review = addHtmlReviewThread(review, {
      body: "Overall looks good",
      anchor: null,
      at: "2026-12-05T12:01:00.000Z",
    }).review;
    review = setHtmlReviewThreadStatus(review, {
      targetId: "c2",
      resolved: true,
    }).review;

    expect(htmlReviewSummary(review)).toEqual({
      comments: 2,
      replies: 0,
      suggestions: 0,
      unresolved: 1,
    });
    const feedback = htmlReviewFeedback(review);
    expect(feedback).toEqual([
      {
        id: "c1",
        kind: "comment",
        status: "open",
        body: "Make this the primary action",
        by: "user",
        at: "2026-12-05T12:00:00.000Z",
        element: { ...buttonAnchor, tag: "button" },
        replies: [],
      },
    ]);
    expect(formatHtmlFeedbackForTerminal(feedback)).toEqual([
      'c1  <button> "Export CSV"',
      "    selector: #export",
      "    user: Make this the primary action",
    ]);
  });
});
