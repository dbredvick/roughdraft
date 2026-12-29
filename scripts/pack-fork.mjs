#!/usr/bin/env node

// Packs the built workspace into the tarball that install.sh installs.
//
// Everything the server needs travels inside it, so installing doesn't depend
// on the npm registry. The package has its own scoped name: the fork is never
// published, and `npm update -g` must not swap it for upstream's `roughdraft`.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

const repoRoot = path.resolve(import.meta.dirname, "..");
const outDir = path.resolve(process.argv[2] ?? path.join(repoRoot, "release"));

const run = (command, args, cwd = repoRoot) =>
  execFileSync(command, args, { cwd, encoding: "utf8" }).trim();
const readJson = (...parts) =>
  JSON.parse(fs.readFileSync(path.join(repoRoot, ...parts), "utf8"));

const root = readJson("package.json");
const rfm = readJson("packages", "rfm", "package.json");
const commit = run("git", ["rev-parse", "HEAD"]);
const dirty = run("git", ["status", "--porcelain"]) ? ".dirty" : "";
const buildInfo = {
  version: `${root.version}-html.g${commit.slice(0, 7)}${dirty}`,
  commit,
  committedAt: new Date(
    run("git", ["show", "-s", "--format=%cI", "HEAD"]),
  ).toISOString(),
};

const stage = fs.mkdtempSync(path.join(os.tmpdir(), "roughdraft-pack-"));
try {
  for (const file of [...root.files, "README.md"]) {
    const source = path.join(repoRoot, file);
    if (!fs.existsSync(source)) {
      throw new Error(`${file} is missing. Run \`pnpm build\` first.`);
    }
    fs.cpSync(source, path.join(stage, file), { recursive: true });
  }

  const { "@roughdraft/rfm": _workspace, ...dependencies } = root.dependencies;
  const manifest = {
    name: "@dbredvick/roughdraft",
    version: buildInfo.version,
    private: true,
    description: "Roughdraft with HTML plan review",
    license: root.license,
    author: root.author,
    repository: "github:dbredvick/roughdraft",
    bin: root.bin,
    engines: { node: ">=20" },
    dependencies: { ...dependencies, ...rfm.dependencies },
  };
  const writeManifest = () =>
    fs.writeFileSync(
      path.join(stage, "package.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );

  writeManifest();
  run(
    "npm",
    ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
    stage,
  );
  fs.rmSync(path.join(stage, "package-lock.json"), { force: true });

  // The workspace package has no registry entry, so it goes in by hand.
  const rfmDir = path.join(stage, "node_modules", "@roughdraft", "rfm");
  fs.mkdirSync(rfmDir, { recursive: true });
  fs.cpSync(
    path.join(repoRoot, "packages", "rfm", "dist"),
    path.join(rfmDir, "dist"),
    { recursive: true },
  );
  fs.copyFileSync(
    path.join(repoRoot, "packages", "rfm", "package.json"),
    path.join(rfmDir, "package.json"),
  );
  manifest.dependencies["@roughdraft/rfm"] = rfm.version;
  manifest.bundleDependencies = Object.keys(manifest.dependencies);
  writeManifest();

  const info = `${JSON.stringify(buildInfo, null, 2)}\n`;
  fs.writeFileSync(path.join(stage, "build-info.json"), info);

  fs.mkdirSync(outDir, { recursive: true });
  const packed = run("npm", ["pack", "--ignore-scripts", "--silent"], stage)
    .split("\n")
    .at(-1);
  fs.copyFileSync(
    path.join(stage, packed),
    path.join(outDir, "roughdraft.tgz"),
  );
  fs.writeFileSync(path.join(outDir, "build-info.json"), info);
  console.log(`Packed ${buildInfo.version} into ${outDir}`);
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
