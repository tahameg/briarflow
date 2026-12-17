#!/usr/bin/env node
// Builds and packs every installable Briarflow package into ./packed (one .tgz each), so another
// project can install Briarflow without a registry:
//
//   npm run pack
//   cd ../my-app && npm install ../briarflow/packed/briarflow-core-0.0.0.tgz ../briarflow/packed/briarflow-0.0.0.tgz …
//
// Install all the tarballs you use in one `npm install`, so the internal `@briarflow/*`
// dependencies resolve to each other instead of the npm registry.
//
//   node scripts/pack.mjs [outDir]

import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const outDir = resolve(root, process.argv[2] ?? "packed");

// editor-react has no build yet (it ships .tsx and CSS); the studio is an app, not a library.
const SKIP = new Set(["@briarflow/editor-react"]);

const packages = readdirSync(join(root, "packages"))
  .map((dir) => ({ dir, manifest: JSON.parse(readFileSync(join(root, "packages", dir, "package.json"), "utf8")) }))
  .filter(({ manifest }) => !manifest.private && !SKIP.has(manifest.name) && manifest.scripts?.build);

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

for (const { dir, manifest } of packages) {
  // npm pack runs the package's prepack script, which builds dist/.
  const out = execFileSync("npm", ["pack", "--silent", "--pack-destination", outDir], { cwd: join(root, "packages", dir), encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  const file = out.trim().split("\n").at(-1);
  console.log(`✓ ${manifest.name.padEnd(28)} ${file}`);
}
console.log(`\n${packages.length} packages in ${outDir}`);
