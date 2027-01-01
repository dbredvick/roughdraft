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

/** The folder Node loads `name` from for code in `dir`, looking up to `top`. */
function installedPackage(name, dir, top) {
  for (let at = dir; ; at = path.dirname(at)) {
    const found = path.join(at, "node_modules", name);
    if (fs.existsSync(path.join(found, "package.json"))) {
      return fs.realpathSync(found);
    }
    if (at === top) return null;
  }
}

const packageAt = (dir) =>
  JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));

/**
 * Copies the packages `pnpm install` put in the repository from the lockfile,
 * which are the ones the checks ran against. Asking npm for them again could
 * bring newer ones. Each goes at the top of `stage`, unless another version is
 * there already; then it goes inside the package that needs it.
 */
function bundlePackages(wanted, stage) {
  for (const { name, from, to, optional } of wanted) {
    const source = installedPackage(name, from, repoRoot);
    if (!source) {
      if (optional) continue;
      throw new Error(`${name} isn't installed. Run \`pnpm install\` first.`);
    }
    const { version, dependencies, optionalDependencies } = packageAt(source);
    const existing = installedPackage(name, to, stage);
    if (existing && packageAt(existing).version === version) continue;
    if (existing && to === stage) {
      throw new Error(`Two versions of ${name} are wanted at the top.`);
    }

    const copy = path.join(existing ? to : stage, "node_modules", name);
    fs.cpSync(source, copy, {
      recursive: true,
      filter: (file) => path.basename(file) !== "node_modules",
    });
    // Added to the end, so what the server itself needs is at the top first.
    for (const needed of Object.keys({
      ...dependencies,
      ...optionalDependencies,
    })) {
      wanted.push({
        name: needed,
        from: source,
        to: copy,
        optional: needed in (optionalDependencies ?? {}),
      });
    }
  }
}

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

const stage = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), "roughdraft-pack-")),
);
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
  const wantedBy = (names, from) =>
    Object.keys(names).map((name) => ({ name, from, to: stage }));
  bundlePackages(
    [
      ...wantedBy(dependencies, repoRoot),
      ...wantedBy(rfm.dependencies, path.join(repoRoot, "packages", "rfm")),
    ],
    stage,
  );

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
  fs.writeFileSync(
    path.join(stage, "package.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );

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
