import fs from "node:fs";
import path from "node:path";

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
  const relative = path.relative(rootDir, absolutePath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
  if (path.basename(absolutePath).startsWith(".")) return null;
  if (!fs.existsSync(absolutePath) || !fs.statSync(absolutePath).isFile()) {
    return null;
  }
  return absolutePath;
}
