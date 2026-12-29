import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveUpdateStatus } from "./update-status";

const INSTALLED = {
  version: "0.1.10-html.gaaaaaaa",
  commit: "aaaaaaa1",
  committedAt: "2026-12-28T12:00:00.000Z",
};
const NEWER = {
  version: "0.1.10-html.gbbbbbbb",
  commit: "bbbbbbb1",
  committedAt: "2026-12-29T12:00:00.000Z",
};

describe("resolveUpdateStatus", () => {
  let tempDir: string;
  let buildInfoPath: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "roughdraft-build-"));
    buildInfoPath = path.join(tempDir, "build-info.json");
    fs.writeFileSync(buildInfoPath, JSON.stringify(INSTALLED));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("offers a newer release of the fork, and the command that installs it", async () => {
    const fetchImpl = vi.fn(async () => Response.json(NEWER));

    const status = await resolveUpdateStatus({ buildInfoPath, fetchImpl });

    expect(status).toMatchObject({
      currentVersion: INSTALLED.version,
      latestVersion: NEWER.version,
      updateAvailable: true,
    });
    // Following npm's `roughdraft` would replace the fork with upstream.
    expect(status.updateCommand).toContain("dbredvick/roughdraft");
    expect(status.updateCommand).not.toContain("npm");
    expect(String(fetchImpl.mock.calls[0])).toContain("dbredvick/roughdraft");
  });

  it("doesn't call an older release an update to a newer local build", async () => {
    fs.writeFileSync(buildInfoPath, JSON.stringify(NEWER));

    const status = await resolveUpdateStatus({
      buildInfoPath,
      fetchImpl: async () => Response.json(INSTALLED),
    });

    expect(status.updateAvailable).toBe(false);
  });

  it("stays quiet offline", async () => {
    const status = await resolveUpdateStatus({
      buildInfoPath,
      fetchImpl: async () => {
        throw new Error("offline");
      },
    });

    expect(status).toMatchObject({
      latestVersion: null,
      updateAvailable: false,
    });
  });

  it("doesn't look for updates from a checkout", async () => {
    const fetchImpl = vi.fn(async () => Response.json(NEWER));

    const status = await resolveUpdateStatus({
      buildInfoPath: path.join(tempDir, "missing.json"),
      fetchImpl,
    });

    expect(status.updateAvailable).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
