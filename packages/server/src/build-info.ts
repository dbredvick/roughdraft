import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Written into the installed package by scripts/pack-fork.mjs. */
export interface BuildInfo {
  version: string;
  commit: string;
  committedAt: string;
}

export const FORK_REPOSITORY = "github.com/dbredvick/roughdraft";
export const INSTALL_COMMAND =
  "curl -fsSL https://raw.githubusercontent.com/dbredvick/roughdraft/main/install.sh | bash";

const defaultBuildInfoPath = fileURLToPath(
  new URL("../../../build-info.json", import.meta.url),
);

export function parseBuildInfo(value: unknown): BuildInfo | null {
  if (!value || typeof value !== "object") return null;
  const { version, commit, committedAt } = value as Record<string, unknown>;
  return typeof version === "string" &&
    typeof commit === "string" &&
    typeof committedAt === "string" &&
    !Number.isNaN(Date.parse(committedAt))
    ? { version, commit, committedAt }
    : null;
}

/** Null in a checkout, which was never packed. */
export function readBuildInfo(
  buildInfoPath = defaultBuildInfoPath,
): BuildInfo | null {
  try {
    return parseBuildInfo(JSON.parse(fs.readFileSync(buildInfoPath, "utf8")));
  } catch {
    return null;
  }
}

export function describeVersion(
  build: BuildInfo | null,
  checkout: { version: string; root: string },
): string {
  return build
    ? `${build.version} (HTML review fork, ${FORK_REPOSITORY}, commit ${build.commit.slice(0, 7)}, ${build.committedAt.slice(0, 10)})`
    : `${checkout.version} (HTML review fork, ${FORK_REPOSITORY}, running from ${path.resolve(checkout.root)})`;
}
