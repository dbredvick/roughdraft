import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractRoughdraftReviewIndex } from "@roughdraft/rfm";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./index";
import {
  formatMarkdownFeedbackForTerminal,
  openMarkdownFeedback,
  replyInMarkdownFile,
} from "./markdown-review";

const at = "2026-12-28T10:00:00.000Z";
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
// Tests run before the build, so read the rfm package from its source.
const sourceTsconfig = fileURLToPath(
  new URL("../tsconfig.source.json", import.meta.url),
);

/** Runs a script in its own process, as another agent's command would be. */
function runScript(script: string, filePath: string) {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", script, filePath],
    {
      cwd: repoRoot,
      env: { ...process.env, TSX_TSCONFIG_PATH: sourceTsconfig },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const finished = new Promise<void>((resolve, reject) => {
    child.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(stderr)),
    );
  });
  const started = Promise.race([
    new Promise<void>((resolve) => {
      child.stdout.once("data", () => resolve());
    }),
    finished,
  ]);
  return { started, finished };
}

describe("Markdown review file", () => {
  const moduleUrl = new URL("./markdown-review.ts", import.meta.url).href;
  let projectDir: string;
  let filePath: string;

  beforeEach(() => {
    projectDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "roughdraft-markdown-review-")),
    );
    filePath = path.join(projectDir, "plan.md");
    fs.writeFileSync(
      filePath,
      `# Plan\n\nShip on {==Friday==}{>>Why?<<}{#c1}.\n\n---\ncomments:\n  c1: { by: user, at: "${at}" }\n  c2: { body: Too long., by: user, at: "${at}" }\n`,
    );
  });

  afterEach(() => {
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  it("keeps every reply when separate processes answer at the same time", async () => {
    const repliesEach = 15;
    const parents = ["c1", "c2", "c1", "c2"];
    const reported: string[] = [];
    await Promise.all(
      parents.map(
        (parentId) =>
          runScript(
            `const { replyInMarkdownFile } = await import(${JSON.stringify(moduleUrl)});
            for (let i = 0; i < ${repliesEach}; i += 1) {
              replyInMarkdownFile(process.argv[1], { parentId: "${parentId}", message: "Done " + i, author: "AI" });
            }`,
            filePath,
          ).finished,
      ),
    );
    reported.push(
      replyInMarkdownFile(filePath, {
        parentId: "c1",
        message: "Last",
        author: "AI",
      }).id,
    );

    const replies = extractRoughdraftReviewIndex(
      fs.readFileSync(filePath, "utf8"),
    ).items.filter((item) => item.kind === "reply");
    const total = parents.length * repliesEach + 1;
    expect(replies).toHaveLength(total);
    expect(new Set(replies.map((item) => item.id)).size).toBe(total);
    expect(reported).toEqual([`c${total + 2}`]);
    expect(fs.readdirSync(projectDir)).toEqual(["plan.md"]);
  }, 30_000);

  it.each([
    "/api/markdown-file",
    "/api/review-events",
  ])("makes %s wait for a reply that is being written", async (route) => {
    const { app } = createApp();
    const query = { projectPath: projectDir, path: "plan.md" };
    const opened = await request(app).get("/api/markdown-file").query(query);
    const reply = runScript(
      `const { updateMarkdownFile } = await import(${JSON.stringify(moduleUrl)});
      updateMarkdownFile(process.argv[1], (markdown) => {
        process.stdout.write("reading");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
        return { markdown: markdown.replace("Too long.", "Too long. Answered."), result: null };
      });`,
      filePath,
    );
    await reply.started;

    if (route === "/api/markdown-file") {
      // The page was opened before the reply, so its save must not win.
      const saved = await request(app).put(route).query(query).send({
        content: "# Overwritten\n",
        expectedVersion: opened.body.version,
      });
      expect(saved.status).toBe(409);
      expect(saved.body.current.content).toContain("Answered.");
    } else {
      const sent = await request(app)
        .post(route)
        .send({ ...query, overallComment: "Ship it." });
      expect(sent.status).toBe(201);
    }
    await reply.finished;

    const markdown = fs.readFileSync(filePath, "utf8");
    expect(markdown).toContain("Answered.");
    expect(markdown.includes("Ship it.")).toBe(route !== "/api/markdown-file");
  }, 15_000);

  it("isn't held up by a link left where the lock goes", () => {
    const target = path.join(projectDir, "missing");
    fs.symlinkSync(target, `${filePath}.roughdraft.lock`);

    const started = Date.now();
    replyInMarkdownFile(filePath, {
      parentId: "c2",
      message: "Cut it.",
      author: "AI",
    });

    expect(Date.now() - started).toBeLessThan(1_000);
    expect(fs.readdirSync(projectDir)).toEqual(["plan.md"]);
  });

  it("takes turns writing when the folder doesn't allow a lock file", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "roughdraft-home-"));
    vi.stubEnv("HOME", homeDir);
    fs.chmodSync(projectDir, 0o555);
    try {
      const slowEdit = runScript(
        `const { updateMarkdownFile } = await import(${JSON.stringify(moduleUrl)});
        updateMarkdownFile(process.argv[1], (markdown) => {
          process.stdout.write("reading");
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
          return { markdown: markdown.replace("Too long.", "Too long. Answered."), result: null };
        });`,
        filePath,
      );
      await slowEdit.started;
      expect(
        replyInMarkdownFile(filePath, {
          parentId: "c2",
          message: "Cut it.",
          author: "AI",
        }).id,
      ).toBe("c3");
      await slowEdit.finished;

      const markdown = fs.readFileSync(filePath, "utf8");
      expect(markdown).toContain("Answered.");
      expect(markdown).toContain("Cut it.");
    } finally {
      fs.chmodSync(projectDir, 0o755);
      vi.unstubAllEnvs();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  }, 15_000);

  it("won't write to a file that isn't UTF-8", async () => {
    const latin1 = Buffer.from("# Caf\xe9\n", "latin1");
    fs.writeFileSync(filePath, latin1);
    const { app } = createApp();
    const query = { projectPath: projectDir, path: "plan.md" };
    const opened = await request(app).get("/api/markdown-file").query(query);

    const saved = await request(app)
      .put("/api/markdown-file")
      .query(query)
      .send({
        content: `${opened.body.content}More.\n`,
        expectedVersion: opened.body.version,
      });
    const sent = await request(app)
      .post("/api/review-events")
      .send({ ...query, overallComment: "Ship it." });

    for (const response of [saved, sent]) {
      expect(response.status).toBe(422);
      expect(response.body.error).toContain("isn't UTF-8");
    }
    expect(fs.readFileSync(filePath)).toEqual(latin1);
  });

  it("shows control characters from a document instead of sending them to the terminal", () => {
    const esc = "\u001b";
    const lines = formatMarkdownFeedbackForTerminal(
      openMarkdownFeedback(
        extractRoughdraftReviewIndex(
          `Ship {==it${esc}[2K==}{>>First${esc}[1A&NewLine;second\tline\u009b2J<<}{#c1}.\n\n---\ncomments:\n  c1: { by: "ev\\eil", at: "${at}" }\n`,
        ),
      ),
    );

    expect(lines).toEqual([
      'c1  "it\\x1b[2K" (line 1)',
      "    ev\\x1bil: First\\x1b[1A\n    second\tline\\x9b2J",
    ]);
  });
});
