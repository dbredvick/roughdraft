import fs from "node:fs";

const LOCK_WAIT_MS = 5_000;
// A writer holds the lock for a few milliseconds. One older than this
// belonged to a process that died mid-write.
const LOCK_STALE_MS = 10_000;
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
      if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
        return run();
      }
      if (code !== "EEXIST") throw error;
      if (isStaleLock(lockPath)) {
        fs.rmSync(lockPath, { force: true });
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
    fs.rmSync(lockPath, { force: true });
  }
}

function isStaleLock(lockPath: string): boolean {
  try {
    return Date.now() - fs.statSync(lockPath).mtimeMs > LOCK_STALE_MS;
  } catch {
    return false;
  }
}
