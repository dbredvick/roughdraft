import fs from "node:fs";
import path from "node:path";

/** Whether a path is the folder itself or in it. `..assets` is a fine name. */
export function isInsideDirectory(dir: string, targetPath: string): boolean {
  const relative = path.relative(dir, targetPath);
  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

/**
 * Resolves a file inside `rootDir` that is safe to serve to the browser, or
 * returns null. Projects and their assets often live in dot-directories
 * (`~/.claude/plans`, `.context/`, `.roughdraft-assets/`), so dot segments in
 * the path are fine, but a dotfile itself (`.env`, `.npmrc`) is never served.
 * Pair the result with `res.sendFile(path, { dotfiles: "allow" })`, since
 * Express refuses any dot segment by default.
 */
export function servableProjectFile(
  rootDir: string,
  relativePath: string,
): string | null {
  const absolutePath = path.resolve(rootDir, relativePath);
  if (!isInsideDirectory(rootDir, absolutePath)) return null;
  if (path.basename(absolutePath).startsWith(".")) return null;
  if (!fs.existsSync(absolutePath) || !fs.statSync(absolutePath).isFile()) {
    return null;
  }
  return absolutePath;
}
