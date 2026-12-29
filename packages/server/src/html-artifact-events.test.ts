import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./index.js";
import { createEventStreamReader } from "./live-events.js";

const PLAN = "plan.html";

// Taking away permissions stops neither root nor Windows from reading.
const permissionsApply =
  process.platform !== "win32" && process.getuid?.() !== 0;

// markdown-file-events.test.ts covers more ways for a watched read to go wrong.
describe("changes to an open HTML plan", { timeout: 15_000 }, () => {
  let projectDir: string;
  let planPath: string;
  let reviewPath: string;
  let server: http.Server;
  let stream: http.ClientRequest | undefined;
  let changes: unknown[];
  /** What the watcher last noticed about each file, once it has noticed it. */
  let noticed: Map<string, fs.Stats>;

  beforeEach(async () => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "roughdraft-events-"));
    planPath = path.join(projectDir, PLAN);
    reviewPath = `${planPath}.roughdraft.json`;
    fs.writeFileSync(planPath, "<p>Plan</p>\n");
    changes = [];
    noticed = new Map();
    stream = undefined;
    vi.spyOn(console, "error").mockImplementation(() => {});

    server = http.createServer(createApp({ projectDir }).app);
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    stream?.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.unwatchFile(planPath);
    fs.unwatchFile(reviewPath);
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  function planUrl(route = "") {
    const { port } = server.address() as AddressInfo;
    return `http://127.0.0.1:${port}/api/html-artifact${route}?${new URLSearchParams({ projectPath: projectDir, path: PLAN })}`;
  }

  async function openEventStream() {
    // Runs right after the server starts watching. Listeners on one path share
    // a poller, so what these notice, the server has been told about as well.
    server.once("request", () => {
      for (const file of [planPath, reviewPath]) {
        fs.watchFile(file, { interval: 300 }, (current) => {
          noticed.set(file, current);
        });
      }
    });
    const read = createEventStreamReader(({ event, data }) => {
      if (event === "change") changes.push(JSON.parse(data));
    });
    await new Promise<void>((resolve, reject) => {
      stream = http.get(planUrl("/events"), { agent: false });
      stream.on("error", reject);
      stream.on("response", (response) => {
        response.setEncoding("utf8").on("data", read);
        response.on("error", () => {}); // The test hung up.
        resolve();
      });
    });
  }

  /** The change event for a file as it is on disk now. */
  function currentChange(kind: "artifact" | "review") {
    const file = kind === "artifact" ? planPath : reviewPath;
    const { mtimeMs, size } = fs.statSync(file);
    const hash = crypto
      .createHash("sha256")
      .update(fs.readFileSync(file))
      .digest("hex");
    return { kind, exists: true, version: `${mtimeMs}:${size}:${hash}` };
  }

  function until(met: () => unknown, otherwise: string, attempt = () => {}) {
    return vi.waitFor(
      () => {
        if (met()) return;
        attempt();
        throw new Error(`${otherwise}. Events: ${JSON.stringify(changes)}`);
      },
      { interval: 50, timeout: 4000 },
    );
  }

  async function firstChanges(count: number) {
    await until(
      () => changes.length >= count,
      `Expected ${count} change events`,
    );
    return changes;
  }

  /** The watcher misses edits made before its first look, so repeat them. */
  function editUntil(met: () => unknown) {
    return until(met, "The watcher never noticed the edited plan", () =>
      fs.appendFileSync(planPath, "<p>Edited.</p>\n"),
    );
  }

  function watcherNoticesMode(mode: number) {
    return until(
      () => ((noticed.get(planPath)?.mode ?? -1) & 0o777) === mode,
      `The watcher never noticed mode ${mode.toString(8)}`,
    );
  }

  async function expectOneChangeOnceReadable() {
    const before = [...changes];
    fs.chmodSync(planPath, 0o644);
    const readable = currentChange("artifact");
    expect(await firstChanges(before.length + 1)).toEqual([
      ...before,
      readable,
    ]);

    // The next event is for the next edit, so the last one was sent once.
    await watcherNoticesMode(0o644);
    fs.appendFileSync(planPath, "<p>Edited again.</p>\n");
    expect(await firstChanges(before.length + 2)).toEqual([
      ...before,
      readable,
      currentChange("artifact"),
    ]);
  }

  it.runIf(permissionsApply)(
    "says nothing while an edited plan is not readable, then reports the edit once",
    async () => {
      await openEventStream();
      let failedReads = 0;
      const readFileSync = fs.readFileSync;
      vi.spyOn(fs, "readFileSync").mockImplementation(((
        file: fs.PathOrFileDescriptor,
        options?: BufferEncoding,
      ) => {
        if (file !== planPath) return readFileSync(file, options);
        if (failedReads === 0) fs.chmodSync(planPath, 0o000);
        try {
          return readFileSync(file, options); // Really fails.
        } catch (error) {
          failedReads += 1;
          throw error;
        }
      }) as typeof fs.readFileSync);
      await editUntil(() => failedReads > 0);

      await until(
        () => changes.length > 0 || failedReads >= 3,
        "The server never tried to read the plan again",
      );
      expect(changes).toEqual([]);
      await watcherNoticesMode(0o000);

      await expectOneChangeOnceReadable();
    },
  );

  it.runIf(permissionsApply)(
    "reports a plan that was not readable for a while, though nobody edited it",
    async () => {
      await openEventStream();
      // Only a change shows that the watcher has taken its first look.
      await editUntil(() => noticed.has(planPath));
      await firstChanges(1);

      fs.chmodSync(planPath, 0o000);
      await watcherNoticesMode(0o000);
      // A page loading the plan now shows an error until it hears otherwise.
      expect((await fetch(planUrl())).status).toBe(500);

      await expectOneChangeOnceReadable();
    },
  );

  it.runIf(permissionsApply)(
    "reports a plan that was not readable when it was opened",
    async () => {
      fs.chmodSync(planPath, 0o000);
      expect((await fetch(planUrl())).status).toBe(500);
      await openEventStream();

      fs.chmodSync(planPath, 0o644);

      expect(await firstChanges(1)).toEqual([currentChange("artifact")]);
    },
  );

  it("treats a plan without comments as normal, then reports its review file coming and going", async () => {
    await openEventStream();
    await until(
      () => noticed.get(reviewPath)?.nlink === 0,
      "The watcher never looked for the review file",
    );

    // Renamed into place, so the watcher cannot catch it half written.
    const draftPath = path.join(projectDir, "review.tmp");
    fs.writeFileSync(draftPath, "{}\n");
    fs.renameSync(draftPath, reviewPath);
    const created = currentChange("review");
    expect(await firstChanges(1)).toEqual([created]);

    fs.rmSync(reviewPath);
    expect(await firstChanges(2)).toEqual([
      created,
      { kind: "review", exists: false, version: "missing" },
    ]);
    expect(console.error).not.toHaveBeenCalled();
  });
});
