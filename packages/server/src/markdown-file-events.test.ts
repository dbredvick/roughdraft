import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./index.js";
import { createEventStreamReader } from "./live-events.js";

const PLAN = "notes/plan.md";
const MISSING = { path: PLAN, exists: false, version: null };

// Taking away permissions stops neither root nor Windows from reading.
const permissionsApply =
  process.platform !== "win32" && process.getuid?.() !== 0;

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
    planPath = path.join(projectDir, PLAN);
    fs.mkdirSync(path.dirname(planPath));
    fs.writeFileSync(planPath, "# Plan\n");

    // An error nobody catches ends the real server, so keep it for the test.
    crash = undefined;
    process.setUncaughtExceptionCaptureCallback((error) => {
      crash ??= error;
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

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
      stream = http.get(documentUrl(PLAN, "/events"), { agent: false });
      stream.on("error", reject);
      stream.on("response", (response) => {
        response.setEncoding("utf8").on("data", read);
        response.on("error", () => {}); // The test hung up.
        resolve();
      });
    });
    // The version the file starts with. The tests are about what follows.
    await vi.waitFor(() => expect(changes).toHaveLength(1));
    changes.length = 0;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    stream.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.unwatchFile(planPath);
    process.setUncaughtExceptionCaptureCallback(null);
    fs.chmodSync(path.dirname(planPath), 0o755); // Or it cannot be emptied.
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  function documentUrl(file: string, route = "") {
    return `${origin}/api/markdown-file${route}?${new URLSearchParams({ projectPath: projectDir, path: file })}`;
  }

  /** The change event for the file as the API returns it now. */
  async function currentChange() {
    const response = await fetch(documentUrl(PLAN));
    const { version } = await response.json();
    return { path: PLAN, exists: true, version };
  }

  /**
   * Edits the file and runs `interfere` in place of the read the watcher
   * answers with, and of the reads after it until it has run `times` times.
   * The watcher takes its first look at the file in its own time and misses
   * edits made before that, so keep editing until it reads.
   */
  async function interfereWithWatcherRead(
    interfere: (read: () => string | Buffer) => string | Buffer,
    times = 1,
  ) {
    let interfered = 0;
    const readFileSync = fs.readFileSync;
    vi.spyOn(fs, "readFileSync").mockImplementation(((
      file: fs.PathOrFileDescriptor,
      options?: BufferEncoding,
    ) => {
      const read = () => readFileSync(file, options);
      if (interfered >= times || file !== planPath) return read();
      interfered += 1;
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
    expectNoCrash();
    return changes;
  }

  function expectNoCrash() {
    if (!crash) return;
    throw new Error(
      `An uncaught error in the file watcher would stop the server: ${crash.message}`,
      { cause: crash },
    );
  }

  async function expectOtherDocumentsServed() {
    expectNoCrash();
    const status = await fetch(`${origin}/api/status`);
    expect(status.status).toBe(200);

    const otherPath = path.join(projectDir, "other.md");
    fs.writeFileSync(otherPath, "# Other\n");
    const saved = await fetch(documentUrl("other.md"), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "# Other, saved\n" }),
    });
    expect(saved.status).toBe(200);
    expect(fs.readFileSync(otherPath, "utf8")).toBe("# Other, saved\n");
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

  it("starts with the version on disk, so a page that lost touch can catch up", async () => {
    const response = await fetch(documentUrl(PLAN, "/events"));
    const received: unknown[] = [];
    const read = createEventStreamReader(({ event, data }) =>
      received.push(event, JSON.parse(data)),
    );
    const reader = response.body?.pipeThrough(new TextDecoderStream());
    for await (const chunk of reader ?? []) {
      read(chunk);
      if (received.length > 0) break;
    }
    expect(received).toEqual(["change", await currentChange()]);
  });

  it.each([
    ["just after its content is read", deleteAfter],
    ["just before its content is read", deleteBefore],
  ])("reports a file deleted %s as missing once, then as recreated", async (_when, deleteDuringRead) => {
    const seenGone = watcherSeesFileGone();
    await interfereWithWatcherRead(deleteDuringRead);
    expect(await firstChanges(1)).toEqual([MISSING]);

    await seenGone;
    fs.writeFileSync(planPath, "# Plan, again\n");

    expect(await firstChanges(2)).toEqual([MISSING, await currentChange()]);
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

    expect(await firstChanges(2)).toEqual([MISSING, await currentChange()]);
  });

  it("reports an edit that keeps the size and modified time of the file", async () => {
    // Once it has read the file, the watcher notices the next edit.
    await interfereWithWatcherRead((read) => read());
    const [before] = await firstChanges(1);

    const { atime, mtime } = fs.statSync(planPath);
    const replacement = path.join(projectDir, "replacement.md");
    const content = fs.readFileSync(planPath, "utf8");
    fs.writeFileSync(replacement, content.replace("Plan", "Nalp"));
    fs.utimesSync(replacement, atime, mtime);
    fs.renameSync(replacement, planPath);

    expect(await firstChanges(2)).toEqual([before, await currentChange()]);
  });

  it("keeps serving other documents after a file disappears during a read", async () => {
    await interfereWithWatcherRead(deleteAfter);
    await firstChanges(1);

    await expectOtherDocumentsServed();
  });

  it.runIf(permissionsApply)(
    "keeps running while a file is not readable, then reports the edit it could not read",
    async () => {
      await interfereWithWatcherRead((read) => {
        fs.chmodSync(planPath, 0o000);
        return read(); // Really fails.
      });
      await expectOtherDocumentsServed();
      expect(changes).toEqual([]);

      fs.chmodSync(planPath, 0o644);
      const readable = await currentChange();
      expect(await firstChanges(1)).toEqual([readable]);

      // The next event is for the next edit, so the last one was sent once.
      fs.appendFileSync(planPath, "Edited again.\n");
      expect(await firstChanges(2)).toEqual([readable, await currentChange()]);
    },
  );

  it("reports an edit once reads stop failing, though the file has not changed since", async () => {
    await interfereWithWatcherRead(() => {
      throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
    }, 2);

    expect(await firstChanges(1)).toEqual([await currentChange()]);
    expect(console.error).toHaveBeenCalledTimes(1);
  });

  it.runIf(permissionsApply)(
    "does not report a file as missing when its folder is not readable",
    async () => {
      // Once it has read the file, the watcher notices the folder closing.
      await interfereWithWatcherRead((read) => read());
      await firstChanges(1);

      const seenGone = watcherSeesFileGone();
      fs.chmodSync(path.dirname(planPath), 0o000);
      await seenGone;
      fs.chmodSync(path.dirname(planPath), 0o755);
      fs.appendFileSync(planPath, "Edited again.\n");

      expect(await firstChanges(2)).not.toContainEqual(MISSING);
      expect(changes.at(-1)).toEqual(await currentChange());
    },
  );
});
