import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { EXIT } from "../examples/direct-swap-command.mjs";
import { DEVNET_API_ORIGIN } from "../src/devnet-profile.ts";

const root = new URL("../", import.meta.url), read = name => readFileSync(new URL(name, root), "utf8");
const pages = ["README.md", "AGENTS.md", "CHANGELOG.md", "SECURITY.md", "CONTRIBUTING.md", ...readdirSync(new URL("docs/", root)).map(name => "docs/" + name)];
const anchor = title => title.toLowerCase().replace(/[`*]/g, "").replace(/[^\p{L}\p{N}\s_-]/gu, "").trim().replace(/\s/g, "-");

test("every relative link and anchor in the documentation resolves", () => {
  for (const page of pages) for (const [, link] of read(page).matchAll(/\]\((?!https?:|mailto:)([^)\s]+)\)/g)) {
    const [file, hash] = link.split("#"), target = file ? new URL(file, new URL(page, root)) : new URL(page, root);
    assert.ok(existsSync(target), page + " -> " + link);
    if (hash) assert.ok([...readFileSync(target, "utf8").matchAll(/^#+ (.+)$/gm)].some(([, title]) => anchor(title) === hash), page + " -> " + link);
  }
});

test("the README leads to one page, and the frozen gateway is marked on each of its own pages", () => {
  const readme = read("README.md");
  assert.ok(readme.indexOf("docs/FIRST-SWAP.md") > 0);
  assert.doesNotMatch(readme, /signal:live|signal:http|OPERATOR-SIGNALS|ADAPTER\.md|PYTHON-HTTP|BROKER-POSITIONS|SIGNAL-PILOT|gateway/i);
  for (const name of ["OPERATOR-SIGNALS", "ADAPTER", "PYTHON-HTTP", "BROKER-POSITIONS", "SIGNAL-PILOT"]) {
    assert.match(read(`docs/${name}.md`).split("\n").slice(0, 4).join("\n"), /^> \*\*Experimental and frozen\.\*\*/m, name);
  }
});

test("the first page documents every exit code and every option of the script", () => {
  const page = read("docs/FIRST-SWAP.md"), usage = read("examples/direct-swap-command.mjs");
  for (const [outcome, code] of Object.entries(EXIT)) assert.ok(page.includes(`| \`${code}\` | \`${outcome}\` |`), outcome);
  for (const [option] of usage.slice(usage.indexOf("USAGE"), usage.indexOf("`;")).matchAll(/--[a-z-]+/g)) assert.ok(page.includes(option), option);
  // The pages name the API address exactly as the release pins it, or not at all.
  const named = new Set(pages.flatMap(name => [...read(name).matchAll(/https:\/\/api[\w.-]*\.audacefi\.app[^\s`)|,]*/g)].map(([url]) => url)));
  assert.deepEqual([...named], DEVNET_API_ORIGIN === null ? [] : [DEVNET_API_ORIGIN]);
});

test("the read examples are valid JSON and the ranking conditions agree in both guides", () => {
  const page = read("docs/READ-API.md"), blocks = [...page.matchAll(/```json\n([\s\S]*?)```/g)];
  assert.equal(blocks.length, 2);
  for (const [, block] of blocks) JSON.parse(block);
  const conditions = "at least one swap during the season, and at least 10% of the starting portfolio value invested in the market at some point";
  for (const text of [page, read("docs/LEAGUE-RULES.md")]) assert.ok(text.includes(conditions));
});
