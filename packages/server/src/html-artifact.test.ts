import { once } from "node:events";
import fs from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ARTIFACT_SANDBOX, injectBridge } from "./html-artifact";
import {
  htmlReviewPathFor,
  markHtmlReviewReceived,
  readHtmlReview,
  setHtmlReviewThreadStatus,
  updateHtmlReview,
} from "./html-review";
import { createApp } from "./index";

const ARTIFACT = [
  "<!doctype html>",
  '<html lang="en">',
  "<head><title>Q4 Dashboard</title><style>body{background:#111}</style></head>",
  '<body><button id="export">Export CSV</button><img src="assets/chart.png"></body>',
  "</html>",
].join("\n");

const anchor = {
  selector: "#export",
  tag: "button",
  text: "Export CSV",
  html: '<button id="export">Export CSV</button>',
  rect: { x: 8, y: 8, width: 90, height: 20 },
  viewport: { width: 1280, height: 800 },
  point: { x: 0.5, y: 0.5 },
};

describe("injectBridge", () => {
  it("runs first inside <head> without displacing the doctype", () => {
    const html = injectBridge(ARTIFACT, "/*bridge*/");
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain(
      "<head><script data-roughdraft-bridge>/*bridge*/</script><title>",
    );
  });

  it("keeps markup-like characters in source ids inside the bridge script", () => {
    const frame = injectBridge('<p id="&lt;/script&gt;">Approval</p>');
    expect(frame.match(/<\/script>/gi)).toHaveLength(1);
    expect(frame).toContain('<p id="&lt;/script&gt;">Approval</p>');
  });

  it("handles fragments with no head or html element", () => {
    expect(injectBridge("<!DOCTYPE html><p>hi</p>", "B")).toBe(
      "<!DOCTYPE html><script data-roughdraft-bridge>B</script><p>hi</p>",
    );
    expect(injectBridge("<p>hi</p>", "B")).toBe(
      "<script data-roughdraft-bridge>B</script><p>hi</p>",
    );
  });

  it("goes into the real head, not text that looks like one", () => {
    const script = "<script data-roughdraft-bridge>B</script>";
    expect(
      injectBridge(
        '<!doctype html><!-- fills <head> --><html lang="en"><head data-x="a>b"><title>T</title>',
        "B",
      ),
    ).toBe(
      `<!doctype html><!-- fills <head> --><html lang="en"><head data-x="a>b">${script}<title>T</title>`,
    );
    expect(injectBridge("<!doctype html><!-- <head> --><p>hi</p>", "B")).toBe(
      `<!doctype html>${script}<!-- <head> --><p>hi</p>`,
    );
  });
});

describe("HTML artifact routes", () => {
  let projectDir: string;
  let homeDir: string;
  let artifactPath: string;

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "roughdraft-html-"));
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "roughdraft-home-"));
    artifactPath = path.join(projectDir, "dashboard.html");
    fs.writeFileSync(artifactPath, ARTIFACT);
    fs.mkdirSync(path.join(projectDir, "assets"));
    fs.writeFileSync(path.join(projectDir, "assets", "chart.png"), "png");
    fs.writeFileSync(path.join(projectDir, ".env"), "SECRET=1");
    fs.writeFileSync(path.join(projectDir, "notes.md"), "# Notes\n");
  });

  afterEach(() => {
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  function app() {
    return createApp({ homeDir, staticDirPath: homeDir }).app;
  }

  async function loadArtifact() {
    const response = await request(app())
      .get("/api/html-artifact")
      .query({ projectPath: projectDir, path: "dashboard.html" });
    expect(response.status).toBe(200);
    return response.body;
  }

  it("describes the artifact with its title, frame URL and empty review", async () => {
    const payload = await loadArtifact();
    expect(payload).toMatchObject({
      path: "dashboard.html",
      title: "Q4 Dashboard",
      reviewPath: htmlReviewPathFor(artifactPath),
      review: { format: "roughdraft-html-review", threads: [] },
    });
    expect(payload.frameUrl).toMatch(
      /^\/api\/html-artifact\/frame\/[A-Za-z0-9_-]+\/dashboard\.html$/,
    );
  });

  it("serves the artifact sandboxed, with the bridge, and its relative assets", async () => {
    const { frameUrl } = await loadArtifact();
    const page = await request(app()).get(frameUrl);
    expect(page.status).toBe(200);
    expect(page.headers["content-security-policy"]).toBe(
      `sandbox ${ARTIFACT_SANDBOX}`,
    );
    expect(page.headers["content-security-policy"]).not.toContain(
      "allow-same-origin",
    );
    expect(page.text).toContain("<script data-roughdraft-bridge>");
    expect(page.text).toContain('<button id="export">Export CSV</button>');

    const asset = await request(app()).get(
      frameUrl.replace("dashboard.html", "assets/chart.png"),
    );
    expect(asset.status).toBe(200);
    expect(asset.headers["content-security-policy"]).toBe(
      `sandbox ${ARTIFACT_SANDBOX}`,
    );
  });

  it.runIf(path.sep === "/")(
    "shows the file whose name has a backslash, not one in a folder",
    async () => {
      fs.writeFileSync(path.join(projectDir, "a\\b.html"), "<p>Backslash</p>");
      fs.mkdirSync(path.join(projectDir, "a"));
      fs.writeFileSync(path.join(projectDir, "a", "b.html"), "<p>Folder</p>");

      const { body } = await request(app())
        .get("/api/html-artifact")
        .query({ projectPath: projectDir, path: "a\\b.html" });

      expect((await request(app()).get(body.frameUrl)).text).toContain(
        "Backslash",
      );
    },
  );

  it("serves assets from a folder whose name starts with two dots", async () => {
    fs.mkdirSync(path.join(projectDir, "..assets"));
    fs.writeFileSync(path.join(projectDir, "..assets", "chart.png"), "png");
    const { frameUrl } = await loadArtifact();

    const framed = await request(app()).get(
      frameUrl.replace("dashboard.html", "..assets/chart.png"),
    );
    const file = await request(app())
      .get("/api/files")
      .query({ projectPath: projectDir, path: "..assets/chart.png" });

    expect([framed.status, file.status]).toEqual([200, 200]);
  });

  it("never serves dotfiles or anything outside the artifact's directory", async () => {
    const { frameUrl } = await loadArtifact();
    const base = frameUrl.replace("/dashboard.html", "");
    for (const target of [`${base}/.env`, `${base}/../../etc/hosts`]) {
      const response = await request(app()).get(target);
      expect(response.status).toBe(404);
    }
    const outside = Buffer.from("/etc", "utf8").toString("base64url");
    const escaped = await request(app()).get(
      `/api/html-artifact/frame/${outside}/..%2Fprivate%2Fetc%2Fhosts`,
    );
    expect(escaped.status).toBe(404);
  });

  it("creates, replies to, edits, resolves and deletes threads in the sidecar", async () => {
    const query = { projectPath: projectDir, path: "dashboard.html" };
    const created = await request(app())
      .post("/api/html-artifact/threads")
      .query(query)
      .send({ body: "Make this primary", anchor });
    expect(created.status).toBe(201);
    expect(created.body.thread).toMatchObject({ id: "c1", by: "user", anchor });

    const replied = await request(app())
      .post("/api/html-artifact/threads/c1/replies")
      .query(query)
      .send({ body: "On it" });
    expect(replied.status).toBe(201);

    const edit = (body: string) =>
      request(app())
        .patch("/api/html-artifact/threads/c1")
        .query(query)
        .send({ body, previousBody: "Make this primary" });
    await edit("Make this the primary action").expect(200);
    await edit("Stale edit from another tab").expect(422);

    const resolved = await request(app())
      .post("/api/html-artifact/threads/c1/status")
      .query(query)
      .send({ resolved: true });
    expect(resolved.body.thread.status).toBe("resolved");

    const onDisk = JSON.parse(
      fs.readFileSync(htmlReviewPathFor(artifactPath), "utf8"),
    );
    expect(onDisk.threads[0]).toMatchObject({
      id: "c1",
      body: "Make this the primary action",
      anchor,
      status: "resolved",
      replies: [{ id: "r1", body: "On it" }],
    });
    // The artifact itself is never written.
    expect(fs.readFileSync(artifactPath, "utf8")).toBe(ARTIFACT);

    const deleted = await request(app())
      .delete("/api/html-artifact/threads/c1")
      .query(query);
    expect(deleted.body.review.threads).toEqual([]);
  });

  it.each([
    ["post", "/api/html-artifact/threads", { body: "Late comment", anchor }],
    ["post", "/api/html-artifact/threads/c1/replies", { body: "Late reply" }],
    ["post", "/api/html-artifact/threads/c1/status", { resolved: true }],
    [
      "patch",
      "/api/html-artifact/threads/c1",
      { body: "Late edit", previousBody: "Make this primary" },
    ],
    ["delete", "/api/html-artifact/threads/c1", {}],
  ] as const)("rejects a stale reviewer mutation after submission (%s %s)", async (method, route, body) => {
    const server = app();
    const query = { projectPath: projectDir, path: "dashboard.html" };
    await request(server)
      .post("/api/html-artifact/threads")
      .query(query)
      .send({ body: "Make this primary", anchor })
      .expect(201);
    await request(server).post("/api/review-events").send(query).expect(201);
    const submitted = readHtmlReview(artifactPath);

    const response = await request(server)
      [method](route)
      .query(query)
      .send(body);

    expect(response.status).toBe(409);
    expect(readHtmlReview(artifactPath)).toEqual(submitted);
  });

  it("reports a broken sidecar instead of overwriting it", async () => {
    fs.writeFileSync(htmlReviewPathFor(artifactPath), "nope");
    const response = await request(app())
      .post("/api/html-artifact/threads")
      .query({ projectPath: projectDir, path: "dashboard.html" })
      .send({ body: "hi", anchor });
    expect(response.status).toBe(422);
    expect(fs.readFileSync(htmlReviewPathFor(artifactPath), "utf8")).toBe(
      "nope",
    );
  });

  it("refuses every API request from an opaque-origin (sandboxed) document", async () => {
    const attempts = [
      request(app())
        .get("/api/markdown-file")
        .query({ projectPath: projectDir, path: "notes.md" }),
      request(app())
        .put("/api/markdown-file")
        .query({ projectPath: projectDir, path: "notes.md" })
        .send({ content: "pwned" }),
      request(app())
        .post("/api/html-artifact/threads")
        .query({ projectPath: projectDir, path: "dashboard.html" })
        .send({ body: "forged", anchor }),
      request(app())
        .get("/api/files")
        .query({ projectPath: projectDir, path: "notes.md" }),
      request(app()).post("/api/review-events").send({
        projectPath: projectDir,
        path: "dashboard.html",
      }),
    ];

    for (const attempt of attempts) {
      const response = await attempt.set("Origin", "null");
      expect(response.status).toBe(403);
    }
    expect(fs.readFileSync(path.join(projectDir, "notes.md"), "utf8")).toBe(
      "# Notes\n",
    );
    expect(fs.existsSync(htmlReviewPathFor(artifactPath))).toBe(false);
  });

  it("hands open threads and the overall comment to a watching agent", async () => {
    const server = app();
    const query = { projectPath: projectDir, path: "dashboard.html" };
    await request(server)
      .post("/api/html-artifact/threads")
      .query(query)
      .send({ body: "Make this primary", anchor });

    const watching = request(server)
      .post("/api/review-events/watch")
      .send({ ...query, timeoutSeconds: 5, batchWindowSeconds: 0 })
      .then((response) => response);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const status = await request(server)
      .get("/api/review-events/status")
      .query(query);
    expect(status.body.watching).toBe(true);

    const done = await request(server)
      .post("/api/review-events")
      .send({ ...query, overallComment: "Ship it after this" });
    expect(done.status).toBe(201);
    expect(done.body.delivered).toBe(true);

    const { body } = await watching;
    expect(body.events).toHaveLength(1);
    expect(body.events[0]).toMatchObject({
      type: "review.completed",
      format: "html-artifact",
      documentPath: artifactPath,
      reviewPath: htmlReviewPathFor(artifactPath),
      overallComment: "Ship it after this",
      summary: { comments: 2, replies: 0, suggestions: 0, unresolved: 2 },
      feedback: [
        { id: "c1", body: "Make this primary", element: anchor },
        { id: "c2", body: "Ship it after this", element: null },
      ],
    });
  });

  it("saves what the page looked like each time the reviewer finishes a round", async () => {
    const server = app();
    const query = { projectPath: projectDir, path: "dashboard.html" };
    const parts = [{ id: "goals", tag: "section", label: "Goals", hash: "1" }];
    await request(server)
      .post("/api/html-artifact/threads")
      .query(query)
      .send({ body: "Make this primary", anchor });

    await request(server)
      .post("/api/review-events")
      .send({ ...query, parts })
      .expect(201);
    expect(readHtmlReview(artifactPath).lastReview).toMatchObject({
      round: 1,
      parts,
      threads: [{ id: "c1", status: "open", replies: 0 }],
    });

    await request(server)
      .post("/api/open-request")
      .send({
        path: artifactPath,
        url: `/?path=${encodeURIComponent(artifactPath)}`,
      })
      .expect(200);

    // A submission without a page snapshot still ends the round.
    await request(server).post("/api/review-events").send(query).expect(201);
    expect(readHtmlReview(artifactPath).lastReview).toMatchObject({
      round: 2,
      parts: null,
    });
  });

  describe("when the agent's command stops waiting", () => {
    let server: Server;
    let baseUrl: string;

    beforeEach(async () => {
      const { app } = createApp({
        homeDir,
        staticDirPath: projectDir,
        watchKeepAliveMs: 20,
      });
      server = app.listen(0, "127.0.0.1");
      await once(server, "listening");
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(() => {
      server.closeAllConnections();
      server.close();
    });

    const target = () => ({ projectPath: projectDir, path: "dashboard.html" });

    async function watch(signal?: AbortSignal, batchWindowSeconds = 0) {
      return fetch(`${baseUrl}/api/review-events/watch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...target(), batchWindowSeconds }),
        signal,
      });
    }

    async function watcherCount(): Promise<number> {
      const response = await request(server)
        .get("/api/review-events/status")
        .query(target());
      return response.body.watcherCount;
    }

    async function leaveComment(body = "Make this primary") {
      await request(server)
        .post("/api/html-artifact/threads")
        .query(target())
        .send({ body, anchor })
        .expect(201);
    }

    it("sends something before the review ends, so a long wait isn't dropped", async () => {
      // fetch() only settles once the server has answered with headers.
      const response = await watch();
      expect(await watcherCount()).toBe(1);

      await request(server).post("/api/review-events").send(target());
      expect(await response.json()).toMatchObject({
        timedOut: false,
        events: [{ relativePath: "dashboard.html" }],
      });
    });

    it("stops counting a killed command as an agent that is listening", async () => {
      const killed = new AbortController();
      await watch(killed.signal);
      expect(await watcherCount()).toBe(1);

      killed.abort();
      await vi.waitFor(async () => expect(await watcherCount()).toBe(0));

      const response = await request(server)
        .post("/api/review-events")
        .send(target());
      expect(response.body.delivered).toBe(false);
      expect(readHtmlReview(artifactPath).submission?.status).toBe("saved");
    });

    it("hands a review finished with nobody waiting to the next agent that waits", async () => {
      await leaveComment();
      await request(server).post("/api/review-events").send(target());

      const opened = await request(server)
        .post("/api/open-request")
        .send({ path: artifactPath, url: "/", waiting: true });
      expect(opened.body).toEqual({ delivered: false, reviewWaiting: true });

      const payload = await (await watch()).json();
      expect(payload.events).toHaveLength(1);
      expect(payload.events[0].feedback).toMatchObject([
        { id: "c1", body: "Make this primary" },
      ]);
      expect(readHtmlReview(artifactPath).submission?.status).toBe("sent");
    });

    it("keeps the review for the next agent when the command dies while receiving it", async () => {
      await leaveComment();
      const killed = new AbortController();
      await watch(killed.signal, 0.3);
      const sending = request(server).post("/api/review-events").send(target());
      const sent = sending.then((response) => response.body.delivered);
      await vi.waitFor(async () => expect(await watcherCount()).toBe(0));
      killed.abort();

      expect(await sent).toBe(false);
      expect(readHtmlReview(artifactPath).submission?.status).toBe("saved");

      const payload = await (await watch()).json();
      expect(payload.events[0].feedback).toMatchObject([
        { id: "c1", body: "Make this primary" },
      ]);
      expect(readHtmlReview(artifactPath).submission?.status).toBe("sent");
    });

    it("gives the same review again to an agent that lost it, even halfway through its edits", async () => {
      await leaveComment();
      const first = await watch();
      const sent = await request(server)
        .post("/api/review-events")
        .send(target());
      expect(sent.body.delivered).toBe(true);
      await first.json();
      updateHtmlReview(artifactPath, (review) =>
        setHtmlReviewThreadStatus(review, { targetId: "c1", resolved: true }),
      );

      const payload = await (await watch()).json();
      expect(payload.events[0].feedback).toMatchObject([
        { id: "c1", body: "Make this primary" },
      ]);
    });

    it("doesn't take a late answer about one round for the next", async () => {
      await leaveComment();
      await request(server).post("/api/review-events").send(target());
      await request(server)
        .post("/api/open-request")
        .send({ path: artifactPath, url: "/" });
      await request(server).post("/api/review-events").send(target());

      markHtmlReviewReceived(artifactPath, 1);
      expect(readHtmlReview(artifactPath).submission?.status).toBe("saved");
      markHtmlReviewReceived(artifactPath, 2);
      expect(readHtmlReview(artifactPath).submission?.status).toBe("sent");
    });

    it("opens the next round when the agent already acted on that review", async () => {
      await leaveComment();
      await request(server).post("/api/review-events").send(target());
      fs.writeFileSync(artifactPath, ARTIFACT.replace("Export CSV", "Export"));

      const opened = await request(server)
        .post("/api/open-request")
        .send({ path: artifactPath, url: "/", waiting: true });

      expect(opened.body).toEqual({ delivered: false });
      expect(readHtmlReview(artifactPath).submission).toBeUndefined();
    });
  });
});
