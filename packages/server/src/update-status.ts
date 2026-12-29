import {
  INSTALL_COMMAND,
  parseBuildInfo,
  readBuildInfo,
} from "./build-info.js";

// The fork updates from its own releases. npm's `roughdraft` is upstream's
// package, so following it would replace the fork.
const LATEST_BUILD_URL =
  "https://github.com/dbredvick/roughdraft/releases/latest/download/build-info.json";

export interface UpdateStatus {
  currentVersion: string | null;
  latestVersion: string | null;
  updateAvailable: boolean;
  updateCommand: string;
}

interface ResolveUpdateStatusOptions {
  fetchImpl?: typeof fetch;
  buildInfoPath?: string;
}

async function fetchLatestBuild(fetchImpl: typeof fetch) {
  try {
    const response = await fetchImpl(LATEST_BUILD_URL, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(1500),
    });
    return response.ok ? parseBuildInfo(await response.json()) : null;
  } catch {
    return null;
  }
}

export async function resolveUpdateStatus(
  options: ResolveUpdateStatusOptions = {},
): Promise<UpdateStatus> {
  // A checkout has no build info; git is how that one gets updated.
  const current = readBuildInfo(options.buildInfoPath);
  const latest = current
    ? await fetchLatestBuild(options.fetchImpl ?? fetch)
    : null;

  return {
    currentVersion: current?.version ?? null,
    latestVersion: latest?.version ?? null,
    updateAvailable:
      !!current &&
      !!latest &&
      latest.commit !== current.commit &&
      Date.parse(latest.committedAt) > Date.parse(current.committedAt),
    updateCommand: INSTALL_COMMAND,
  };
}
