import crypto from "node:crypto";
import fs from "node:fs";

export function fileVersionFromContent(
  stats: fs.Stats,
  content: string | Buffer,
): string {
  const contentHash = crypto.createHash("sha256").update(content).digest("hex");
  return `${stats.mtimeMs}:${stats.size}:${contentHash}`;
}

export function fileVersionFromFile(filePath: string): string {
  const content = fs.readFileSync(filePath);
  const stats = fs.statSync(filePath);
  return fileVersionFromContent(stats, content);
}

/**
 * The file's version, or null if it is gone, even if it went mid-read.
 * Throws if the file is there but cannot be read.
 */
function fileVersionIfPresent(filePath: string): string | null {
  try {
    return fileVersionFromFile(filePath);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    // ENOTDIR: something else has taken the place of the file's folder.
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

/**
 * Calls `onChange` with the file's new version each time it changes, or null
 * when it is deleted. The file need not exist yet. Returns a function that
 * stops watching.
 *
 * Unreadable is not deleted: nothing is reported until a read works again.
 * Then the version always is, even if it is the one from before, since anyone
 * who asked for the file in the meantime got an error.
 */
export function watchFileVersion(
  filePath: string,
  pollMs: number,
  onChange: (version: string | null) => void,
): () => void {
  // Undefined while the file cannot be read.
  let known: string | null | undefined;
  let retry: NodeJS.Timeout | undefined;

  const read = () => {
    const alreadyFailing = retry !== undefined;
    clearTimeout(retry);
    retry = undefined;
    try {
      return fileVersionIfPresent(filePath);
    } catch (error) {
      if (!alreadyFailing) {
        console.error(
          `Could not read ${filePath}. Trying again until it can be read:`,
          error,
        );
      }
      // The poll below may not notice when reads start working, as the file
      // itself can be unchanged.
      retry = setTimeout(check, pollMs);
      return undefined;
    }
  };

  const check = () => {
    const previous = known;
    known = read();
    if (known !== undefined && known !== previous) onChange(known);
  };

  known = read();
  fs.watchFile(filePath, { interval: pollMs }, check);

  return () => {
    clearTimeout(retry);
    fs.unwatchFile(filePath, check);
  };
}
