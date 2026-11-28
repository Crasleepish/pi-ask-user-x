import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
assert.equal(manifest.peerDependencies?.typebox, "*", "Pi supplies TypeBox at runtime");
assert.equal(manifest.dependencies?.typebox, undefined, "Do not install a separate runtime TypeBox");
for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
  assert.equal(manifest[section]?.["@sinclair/typebox"], undefined, `Use typebox instead of the legacy name in ${section}`);
}

const packed = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
  encoding: "utf8",
}));
// npm 11 and older print an array of tarballs; npm 12 prints an object keyed by package name.
const [tarball] = Array.isArray(packed) ? packed : Object.values(packed);
const expectedFiles = [
  "LICENSE",
  "README.md",
  "index.ts",
  "settings.ts",
  "package.json",
  "single-select-layout.ts",
  "skills/ask-user/SKILL.md",
  "skills/ask-user/references/ask-user-skill-extension-spec.md",
  "tern.ts",
  "CHANGELOG.md",
  "extension.ts",
  "config/ask-user-settings.example.json",
  "config/default-policy.md",
  "docs/guide.md",
  "docs/architecture.md",
  "docs/verification.md",
  "scripts/restore-db.mjs",
  ...["ask", "commands", "config", "decision", "goal", "pending", "policy", "review", "store", "tools"].map(name => `src/${name}.ts`),
];
assert.deepEqual(tarball.files.map(({ path }) => path).sort(), expectedFiles.sort());
console.log(`Package contents verified: ${tarball.files.length} files (${tarball.size} bytes packed)`);
