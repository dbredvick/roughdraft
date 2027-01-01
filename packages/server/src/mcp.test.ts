import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { callTool } from "./mcp";

describe("mcp", () => {
  let tempDir: string;
  let stateFile: string;
  let projectDir: string;
  let documentPath: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "roughdraft-mcp-"));
    projectDir = path.join(tempDir, "project");
    stateFile = path.join(tempDir, "state", "server.json");
    documentPath = path.join(projectDir, "draft.md");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(documentPath, "# Draft\n");
    fs.writeFileSync(
      stateFile,
      JSON.stringify({ url: "http://localhost:7373", port: 7373 }),
    );
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("omits timeoutSeconds from review watch calls unless the tool caller provides one", async () => {
    const requestBodies: Array<Record<string, unknown>> = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      requestBodies.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(JSON.stringify({ events: [], timedOut: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    await callTool(
      "roughdraft_watch_review_events",
      { documentPath, projectPath: projectDir },
      { ROUGHDRAFT_STATE_FILE: stateFile },
      fetchImpl,
    );
    await callTool(
      "roughdraft_watch_review_events",
      { documentPath, projectPath: projectDir, timeoutSeconds: 5 },
      { ROUGHDRAFT_STATE_FILE: stateFile },
      fetchImpl,
    );

    expect(requestBodies[0]).toMatchObject({
      projectPath: projectDir,
      path: "draft.md",
      batchWindowSeconds: 0.25,
      fromNow: true,
    });
    expect(requestBodies[0]).not.toHaveProperty("timeoutSeconds");
    expect(requestBodies[1]).toMatchObject({
      timeoutSeconds: 5,
    });
  });

  it("returns overall comments from review watch events unchanged", async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          events: [
            {
              documentPath,
              type: "review.completed",
              overallComment: "Please prioritize the CLI contract.",
            },
          ],
          timedOut: false,
          nextSequence: 2,
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );

    const result = await callTool(
      "roughdraft_watch_review_events",
      { documentPath, projectPath: projectDir },
      { ROUGHDRAFT_STATE_FILE: stateFile },
      fetchImpl,
    );

    expect(result).toMatchObject({
      events: [
        {
          overallComment: "Please prioritize the CLI contract.",
        },
      ],
    });
  });

  it("keeps a reply whole when it contains a CriticMarkup close delimiter", async () => {
    fs.writeFileSync(
      documentPath,
      '# Draft\n\n{>>Needs proof<<}{id="c1" by="user" at="2026-04-28T12:00:00.000Z"}\n',
    );
    const message = "This closes early <<} and used to break parsing.";
    const env = { ROUGHDRAFT_STATE_FILE: stateFile };

    await callTool(
      "roughdraft_reply_to_comment",
      { documentPath, parentId: "c1", message },
      env,
    );

    await expect(
      callTool("roughdraft_get_pending_feedback", { documentPath }, env),
    ).resolves.toMatchObject({
      items: [{ id: "c1" }, { id: "c2", parentId: "c1", text: message }],
    });
  });

  it("reads, replies to and resolves comments pinned to an HTML artifact", async () => {
    const artifactPath = path.join(projectDir, "report.html");
    const artifact = '<!doctype html><button id="export">Export CSV</button>';
    fs.writeFileSync(artifactPath, artifact);
    fs.writeFileSync(
      `${artifactPath}.roughdraft.json`,
      JSON.stringify({
        format: "roughdraft-html-review",
        version: 1,
        artifact: "report.html",
        threads: [
          {
            id: "c1",
            body: "Make this the primary action",
            by: "user",
            at: "2026-12-05T12:00:00.000Z",
            status: "open",
            anchor: {
              selector: "#export",
              tag: "button",
              text: "Export CSV",
              html: '<button id="export">Export CSV</button>',
              rect: { x: 8, y: 8, width: 90, height: 20 },
              viewport: { width: 1280, height: 800 },
              point: { x: 0.5, y: 0.5 },
            },
            replies: [],
          },
        ],
      }),
    );
    const env = { ROUGHDRAFT_STATE_FILE: stateFile };

    const pending = (await callTool(
      "roughdraft_get_pending_feedback",
      { documentPath: artifactPath },
      env,
      fetch,
    )) as { items: Array<Record<string, unknown>> };
    expect(pending.items).toEqual([
      expect.objectContaining({
        id: "c1",
        body: "Make this the primary action",
        element: expect.objectContaining({
          selector: "#export",
          tag: "button",
        }),
      }),
    ]);

    await callTool(
      "roughdraft_reply_to_comment",
      { documentPath: artifactPath, parentId: "c1", message: "Now primary." },
      env,
      fetch,
    );
    await callTool(
      "roughdraft_mark_resolved",
      { documentPath: artifactPath, targetId: "c1", summary: "Restyled" },
      env,
      fetch,
    );

    const index = (await callTool(
      "roughdraft_get_review_index",
      { documentPath: artifactPath },
      env,
      fetch,
    )) as { items: Array<Record<string, unknown>>; summary: unknown };
    expect(index.items[0]).toMatchObject({
      id: "c1",
      status: "resolved",
      replies: [{ id: "r1", body: "Now primary.", by: "AI" }],
    });
    expect(index.summary).toEqual({
      comments: 1,
      replies: 1,
      suggestions: 0,
      unresolved: 0,
    });
    // Replies and resolutions go to the sidecar; the artifact is untouched.
    expect(fs.readFileSync(artifactPath, "utf8")).toBe(artifact);
  });
});
