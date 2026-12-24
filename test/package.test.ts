import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const json = (name: string) => JSON.parse(readFileSync(new URL("../" + name, import.meta.url), "utf8"));
const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");

test("the supported Node majors agree across the package, its lock and CI", () => {
  const { engines } = json("package.json");
  assert.equal(engines.node, "^22.18.0 || ^24.0.0 || ^26.0.0");
  assert.equal(json("package-lock.json").packages[""].engines.node, engines.node);
  for (const major of [22, 24, 26]) assert.match(workflow, new RegExp(`\\b${major}\\.\\d+\\.\\d+\\b`));
  for (const system of ["ubuntu-latest", "windows-latest", "macos-latest"]) assert.ok(workflow.includes(system), system);
});

test("a Git installation builds the entry it exports and ships the files it needs", () => {
  const { scripts, files, exports, private: unpublished } = json("package.json");
  assert.equal(scripts.prepare, "npm run build");
  for (const name of ["dist", "examples", "docs", "contract"]) assert.ok(files.includes(name), name);
  assert.equal(exports["."].import, "./dist/index.js");
  // Installing from Git must not open the way to a registry publication.
  assert.equal(unpublished, true);
  assert.match(scripts.prepublishOnly, /throw new Error/);
});
