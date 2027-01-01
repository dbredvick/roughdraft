import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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
  recordHtmlReviewRound,
  setHtmlReviewThreadStatus,
  updateHtmlReview,
} from "./html-review";

const buttonAnchor = {
  id: "export",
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
      lastIds: { thread: 1, reply: 1 },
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

  it("retires the ids of a deleted thread, even the newest one", () => {
    let review = emptyHtmlReview(artifactPath);
    for (const body of ["one", "two"]) {
      review = addHtmlReviewThread(review, { body, anchor: null }).review;
    }
    review = addHtmlReviewReply(review, { parentId: "c2", body: "re" }).review;
    // c2 and its reply r1 were handed to the agent, then the reviewer deleted it.
    review = deleteHtmlReviewThread(review, "c2").review;
    review = addHtmlReviewThread(review, {
      body: "three",
      anchor: null,
    }).review;
    review = addHtmlReviewReply(review, { parentId: "c3", body: "re" }).review;

    expect(review.threads.map((thread) => thread.id)).toEqual(["c1", "c3"]);
    expect(review.threads[1]?.replies.map((reply) => reply.id)).toEqual(["r2"]);
    expect(() =>
      addHtmlReviewReply(review, { parentId: "c2", body: "late reply" }),
    ).toThrow(/No comment with id "c2"/);
  });

  it("issues ids above ones an agent wrote into the file by hand", () => {
    fs.writeFileSync(
      htmlReviewPathFor(artifactPath),
      JSON.stringify({
        format: "roughdraft-html-review",
        version: 1,
        artifact: "report.html",
        threads: [
          {
            id: "c7",
            body: "hand written",
            anchor: null,
            replies: [{ id: "r4", body: "by hand" }],
          },
        ],
      }),
    );
    const thread = updateHtmlReview(artifactPath, (review) =>
      addHtmlReviewThread(review, { body: "next", anchor: null }),
    );
    const reply = updateHtmlReview(artifactPath, (review) =>
      addHtmlReviewReply(review, { parentId: "c7", body: "next" }),
    );
    expect([thread.id, reply.id]).toEqual(["c8", "r5"]);
  });

  it("issues unused ids when the file's own numbers are too big to count with", () => {
    const huge = String(2 ** 53);
    fs.writeFileSync(
      htmlReviewPathFor(artifactPath),
      JSON.stringify({
        format: "roughdraft-html-review",
        version: 1,
        lastIds: { thread: 1e300, reply: Number.MAX_SAFE_INTEGER },
        threads: [
          {
            id: `c${huge}`,
            body: "hand written",
            anchor: null,
            replies: [{ id: `r${huge}`, body: "by hand" }],
          },
        ],
      }),
    );
    const ids = [`c${huge}`, `r${huge}`];
    for (let i = 0; i < 3; i += 1) {
      const thread = updateHtmlReview(artifactPath, (review) =>
        addHtmlReviewThread(review, { body: "next", anchor: null }),
      );
      const reply = updateHtmlReview(artifactPath, (review) =>
        addHtmlReviewReply(review, { parentId: thread.id, body: "next" }),
      );
      ids.push(thread.id, reply.id);
    }
    expect(new Set(ids).size).toBe(8);
  });

  it("says which id is used twice instead of guessing which comment is meant", () => {
    const thread = { id: "c1", body: "hand written", anchor: null };
    fs.writeFileSync(
      htmlReviewPathFor(artifactPath),
      JSON.stringify({
        format: "roughdraft-html-review",
        version: 1,
        threads: [thread, { ...thread, body: "another" }],
      }),
    );
    expect(() => readHtmlReview(artifactPath)).toThrow(/"c1" is used twice/);
  });

  it("keeps every change when separate processes write at the same time", async () => {
    // The Roughdraft server and an agent's MCP process are separate writers.
    const writers = 4;
    const commentsEach = 15;
    const modulePath = fileURLToPath(
      new URL("./html-review.ts", import.meta.url),
    );
    const script = `
      const { addHtmlReviewThread, updateHtmlReview } = await import(${JSON.stringify(pathToFileURL(modulePath).href)});
      for (let i = 0; i < ${commentsEach}; i += 1) {
        updateHtmlReview(process.argv[1], (review) =>
          addHtmlReviewThread(review, { body: "from " + process.pid, anchor: null }));
      }`;
    const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
    await Promise.all(
      Array.from(
        { length: writers },
        () =>
          new Promise<void>((resolve, reject) => {
            const child = spawn(
              process.execPath,
              [
                "--import",
                "tsx",
                "--input-type=module",
                "-e",
                script,
                artifactPath,
              ],
              { cwd: repoRoot, stdio: ["ignore", "ignore", "pipe"] },
            );
            let stderr = "";
            child.stderr.on("data", (chunk) => {
              stderr += chunk;
            });
            child.on("exit", (code) =>
              code === 0 ? resolve() : reject(new Error(stderr)),
            );
          }),
      ),
    );

    const ids = readHtmlReview(artifactPath).threads.map((thread) => thread.id);
    expect(ids).toHaveLength(writers * commentsEach);
    expect(new Set(ids).size).toBe(writers * commentsEach);
    expect(fs.existsSync(`${htmlReviewPathFor(artifactPath)}.lock`)).toBe(
      false,
    );
  }, 30_000);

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
      "    id: export",
      "    selector: #export",
      "    seen at: 1280px wide",
      "    user: Make this the primary action",
    ]);
  });

  it("tells the agent when a comment had no id to hold on to", () => {
    const { id: _id, ...withoutId } = buttonAnchor;
    const review = addHtmlReviewThread(emptyHtmlReview(artifactPath), {
      body: "Reword this",
      anchor: { ...withoutId, selector: "body > p:nth-of-type(2)", tag: "p" },
    }).review;
    expect(formatHtmlFeedbackForTerminal(htmlReviewFeedback(review))).toContain(
      "    no id here or around it: give it (or its section) an id next time",
    );
  });

  it("keeps the words a comment quotes through disk, and leads the handoff with them", () => {
    const paragraph =
      "Build the file on the server and stream it as rows come back, so large reports never stall.";
    const quote = {
      exact: "stream it as rows come back",
      prefix: "Build the file on the server and ",
      suffix: ", so large reports never stall.",
      start: 33,
    };
    updateHtmlReview(artifactPath, (review) => ({
      review: addHtmlReviewThread(review, {
        body: "What if the stream is cut off halfway?",
        anchor: {
          ...buttonAnchor,
          id: "option-server",
          selector: "#option-server",
          tag: "p",
          text: paragraph,
          html: `<p id="option-server">${paragraph}</p>`,
          quote,
        },
      }).review,
      result: null,
    }));

    const feedback = htmlReviewFeedback(readHtmlReview(artifactPath));
    expect(feedback[0]?.element?.quote).toEqual(quote);
    expect(formatHtmlFeedbackForTerminal(feedback)).toEqual([
      'c1  "stream it as rows come back"',
      `    in: <p> "${paragraph.slice(0, 79)}…"`,
      "    id: option-server",
      "    selector: #option-server",
      "    seen at: 1280px wide",
      "    user: What if the stream is cut off halfway?",
    ]);
  });

  it("clamps a long quote without an ellipsis, and drops a malformed one", () => {
    const long = "word ".repeat(400).trim();
    let review = addHtmlReviewThread(emptyHtmlReview(artifactPath), {
      body: "Too long",
      anchor: {
        ...buttonAnchor,
        quote: { exact: long, prefix: "", suffix: "", start: 0 },
      },
    }).review;
    const saved = review.threads[0]?.anchor?.quote;
    expect(saved?.truncated).toBe(true);
    expect(saved?.exact.length).toBeLessThanOrEqual(1000);
    expect(long.startsWith(saved?.exact ?? "x")).toBe(true);
    expect(saved?.exact.endsWith("…")).toBe(false);

    for (const bad of [{ exact: "   " }, "stream", { prefix: "a" }]) {
      review = addHtmlReviewThread(review, {
        body: "Still a comment",
        anchor: { ...buttonAnchor, quote: bad },
      }).review;
      const thread = review.threads[review.threads.length - 1];
      expect(thread?.body).toBe("Still a comment");
      expect(thread?.anchor).not.toHaveProperty("quote");
    }
  });

  it("records the end of each round with the page's parts and every thread's state", () => {
    updateHtmlReview(artifactPath, (review) => {
      let next = addHtmlReviewThread(review, {
        body: "Cut this",
        anchor: buttonAnchor,
      }).review;
      next = addHtmlReviewReply(next, { parentId: "c1", body: "Why?" }).review;
      return recordHtmlReviewRound(next, {
        at: "2026-12-05T12:00:00.000Z",
        parts: [
          { id: "goals", tag: "SECTION", label: "Goals", hash: "12:1:2" },
          // Untrusted input from the frame: malformed entries are dropped.
          { id: "", tag: "p", label: "", hash: "1" },
          { id: "goals", tag: "p", label: "Again", hash: "3" },
          { id: "x", tag: "<script>", label: "", hash: "1" },
          "nonsense",
        ],
      });
    });

    expect(readHtmlReview(artifactPath).lastReview).toEqual({
      round: 1,
      at: "2026-12-05T12:00:00.000Z",
      parts: [{ id: "goals", tag: "section", label: "Goals", hash: "12:1:2" }],
      threads: [{ id: "c1", status: "open", replies: 1 }],
    });

    // A round finished while the page wasn't showing has no parts to compare.
    updateHtmlReview(artifactPath, (review) =>
      recordHtmlReviewRound(review, { parts: undefined }),
    );
    expect(readHtmlReview(artifactPath).lastReview).toMatchObject({
      round: 2,
      parts: null,
    });
  });
});
