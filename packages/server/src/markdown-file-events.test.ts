import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./index.js";
import { createEventStreamReader } from "./live-events.js";

const MISSING = { path: "plan.md", exists: false, version: null };

describe("changes to an open Markdown file", () => {
  let projectDir: string;
  let planPath: string;
  let server: http.Server;
  let origin: string;
  let stream: http.ClientRequest;
  let changes: unknown[];
  let crash: Error | undefined;

  beforeEach(async () => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "roughdraft-events-"));
    planPath = path.join(projectDir, "plan.md");
    fs.writeFileSync(planPath, "# Plan\n");

    // An error nobody catches ends the real server, so keep it for the test.
    crash = undefined;
    process.setUncaughtExceptionCaptureCallback((error) => {
      crash ??= error;
    });

    server = http.createServer(createApp({ projectDir }).app);
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    changes = [];
    const read = createEventStreamReader(({ data }) =>
      changes.push(JSON.parse(data)),
    );
    await new Promise<void>((resolve, reject) => {
      stream = http.get(documentUrl("plan.md", "/events"), { agent: false });
      stream.on("error", reject);
      stream.on("response", (response) => {
        response.setEncoding("utf8").on("data", read);
        response.on("error", () => {}); // The test hung up.
        resolve();
      });
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    stream.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.unwatchFile(planPath);
    process.setUncaughtExceptionCaptureCallback(null);
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  function documentUrl(file: string, route = "") {
    return `${origin}/api/markdown-file${route}?${new URLSearchParams({ projectPath: projectDir, path: file })}`;
  }

  async function versionFromApi() {
    const response = await fetch(documentUrl("plan.md"));
    return (await response.json()).version;
  }

  /**
   * Edits the file and runs `interfere` in place of the read the watcher
   * answers with. The watcher takes its first look at the file in its own
   * time and misses edits made before that, so keep editing until it reads.
   */
  async function interfereWithWatcherRead(
    interfere: (read: () => string | Buffer) => string | Buffer,
  ) {
    let interfered = false;
    const readFileSync = fs.readFileSync;
    vi.spyOn(fs, "readFileSync").mockImplementation(((
      file: fs.PathOrFileDescriptor,
      options?: BufferEncoding,
    ) => {
      const read = () => readFileSync(file, options);
      if (interfered || file !== planPath) return read();
      interfered = true;
      return interfere(read);
    }) as typeof fs.readFileSync);

    await vi.waitFor(
      () => {
        if (interfered) return;
        fs.appendFileSync(planPath, "Edited.\n");
        throw new Error("The watcher never read the edited file");
      },
      { interval: 50, timeout: 4000 },
    );
  }

  async function firstChanges(count: number) {
    await vi.waitFor(
      () => {
        if (crash || changes.length >= count) return;
        throw new Error(
          `Expected ${count} change events, got ${JSON.stringify(changes)}`,
        );
      },
      { timeout: 4000 },
    );
    if (crash) {
      throw new Error(
        `An uncaught error in the file watcher would stop the server: ${crash.message}`,
        { cause: crash },
      );
    }
    return changes;
  }

  /** Listeners run in order, so the server has heard about it by then too. */
  function watcherSeesFileGone() {
    return new Promise<void>((resolve) => {
      fs.watchFile(planPath, { interval: 500 }, (current) => {
        if (current.nlink === 0) resolve();
      });
    });
  }

  const deleteAfter = (read: () => string | Buffer) => {
    const content = read();
    fs.unlinkSync(planPath);
    return content;
  };
  const deleteBefore = (read: () => string | Buffer) => {
    fs.unlinkSync(planPath);
    return read();
  };

  it.each([
    ["just after its content is read", deleteAfter],
    ["just before its content is read", deleteBefore],
  ])("reports a file deleted %s as missing once, then as recreated", async (_when, deleteDuringRead) => {
    const seenGone = watcherSeesFileGone();
    await interfereWithWatcherRead(deleteDuringRead);
    expect(await firstChanges(1)).toEqual([MISSING]);

    await seenGone;
    fs.writeFileSync(planPath, "# Plan, again\n");

    expect(await firstChanges(2)).toEqual([
      MISSING,
      { path: "plan.md", exists: true, version: await versionFromApi() },
    ]);
  });

  it("reports the same file coming back after it was moved away during a read", async () => {
    const elsewhere = path.join(projectDir, "elsewhere.md");
    await interfereWithWatcherRead((read) => {
      const content = read();
      fs.renameSync(planPath, elsewhere);
      return content;
    });
    expect(await firstChanges(1)).toEqual([MISSING]);

    // Back before the next poll, with the size and mtime the watcher last saw.
    fs.renameSync(elsewhere, planPath);

    expect(await firstChanges(2)).toEqual([
      MISSING,
      { path: "plan.md", exists: true, version: await versionFromApi() },
    ]);
  });

  it("keeps serving other documents after a file disappears during a read", async () => {
    const otherPath = path.join(projectDir, "other.md");
    fs.writeFileSync(otherPath, "# Other\n");
    await interfereWithWatcherRead(deleteAfter);
    await firstChanges(1);

    const status = await fetch(`${origin}/api/status`);
    expect(status.status).toBe(200);

    const saved = await fetch(documentUrl("other.md"), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "# Other, saved\n" }),
    });
    expect(saved.status).toBe(200);
    expect(fs.readFileSync(otherPath, "utf8")).toBe("# Other, saved\n");
  });

  it("does not report a file it is not allowed to read as missing", async () => {
    await interfereWithWatcherRead(() => {
      throw Object.assign(new Error("EACCES: permission denied"), {
        code: "EACCES",
      });
    });

    fs.appendFileSync(planPath, "Readable again.\n");
    await vi.waitUntil(() => changes.length > 0, { timeout: 4000 });

    expect(changes).toEqual([
      { path: "plan.md", exists: true, version: await versionFromApi() },
    ]);
  });
});
