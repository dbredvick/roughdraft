import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const LOCK_WAIT_MS = 5_000;
// A writer holds the lock for a few milliseconds. One older than this
// belonged to a process that died mid-write.
const LOCK_STALE_MS = 10_000;
const COMMAND_LOCK_WAIT_MS = 15_000;
const lockSleeper = new Int32Array(new SharedArrayBuffer(4));

export class FileBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FileBusyError";
  }
}

/**
 * Runs `run` while no other Roughdraft process is changing `filePath`. The
 * server, an agent's MCP process and the CLI all write review files.
 */
export function withFileLock<T>(
  filePath: string,
  lockPath: string,
  run: () => T,
): T {
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (true) {
    try {
      fs.closeSync(fs.openSync(lockPath, "wx"));
      break;
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      // The folder takes no new files, but the file itself may be writable.
      if (
        (code === "EACCES" || code === "EPERM" || code === "EROFS") &&
        path.dirname(lockPath) !== privateLockDir()
      ) {
        fs.mkdirSync(privateLockDir(), { recursive: true });
        const name = crypto.createHash("sha256").update(lockPath).digest("hex");
        return withFileLock(filePath, path.join(privateLockDir(), name), run);
      }
      if (code !== "EEXIST") throw error;
      if (isStaleLock(lockPath)) {
        removeLock(lockPath);
        continue;
      }
      if (Date.now() > deadline) {
        throw new FileBusyError(
          `Another process is still writing ${filePath}. Try again in a moment.`,
        );
      }
      Atomics.wait(lockSleeper, 0, 0, 5);
    }
  }
  try {
    return run();
  } finally {
    removeLock(lockPath);
  }
}

/**
 * Runs `run` while no other command holds `lockPath`, for work that takes
 * seconds. Gives up waiting after a while and runs anyway: a second server is
 * better than none.
 */
export async function withCommandLock<T>(
  lockPath: string,
  run: () => Promise<T>,
): Promise<T> {
  const deadline = Date.now() + COMMAND_LOCK_WAIT_MS;
  let held = false;
  while (!held && Date.now() < deadline) {
    try {
      fs.mkdirSync(path.dirname(lockPath), { recursive: true });
      fs.writeFileSync(lockPath, String(process.pid), { flag: "wx" });
      held = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") break;
      if (isAbandoned(lockPath)) removeLock(lockPath);
      else await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  try {
    return await run();
  } finally {
    if (held) removeLock(lockPath);
  }
}

/** Whether the command that took the lock has exited without removing it. */
function isAbandoned(lockPath: string): boolean {
  let pid: number;
  try {
    pid = Number(fs.readFileSync(lockPath, "utf8"));
  } catch {
    return false;
  }
  // Empty for a moment, until the command that made it has written its pid.
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** Not `rmSync` with `force`: that leaves a link whose target is missing. */
function removeLock(lockPath: string): void {
  try {
    fs.unlinkSync(lockPath);
  } catch (error) {
    // Another process removed it first.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** One place for every Roughdraft process, whatever its settings. */
function privateLockDir(): string {
  return path.join(os.homedir(), ".roughdraft", "locks");
}

function isStaleLock(lockPath: string): boolean {
  try {
    const lock = fs.lstatSync(lockPath);
    // Roughdraft never makes one a link, but a cloned project can hold one.
    return lock.isSymbolicLink() || Date.now() - lock.mtimeMs > LOCK_STALE_MS;
  } catch {
    return false;
  }
}
