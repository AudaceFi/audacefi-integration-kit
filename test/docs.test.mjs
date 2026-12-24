import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { EXIT, NEXT } from "../examples/direct-swap-command.mjs";
import { parseReadState } from "../src/contract.ts";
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

test("the first page documents every stop the script names and every next step", () => {
  const page = read("docs/FIRST-SWAP.md"), stops = page.slice(page.indexOf("## 7."));
  const source = read("examples/direct-swap-command.mjs") + read("examples/file-wallet.mjs");
  const named = [...source.matchAll(/(?:new (?:Stop|Error)\(|report\.code = |code: )"([A-Z][A-Z0-9_]+)"/g)].map(([, code]) => code);
  for (const code of ["COMMAND_ALREADY_RUNNING", "EXPIRED_AND_ABSENT", "WALLET_FILE_SHARED"]) assert.ok(named.includes(code), "the scan sees " + code);
  // The first two never reach a caller as such, and the signer's own refusal is a defect, not something to act on.
  const internal = ["NO_WALLET", "HELP", "UNEXPECTED_TRANSACTION"];
  for (const code of [...named, "NOT_PROVEN_LOST", "THE_SERVER_HAS_IT", "KEY_KNOWN_FROM_ANOTHER_DIRECTORY", "NOT_FINAL_YET", "ALREADY_REFUSED", "ALREADY_SETTLED",
    "REPLAYED_INTENT_RECONCILE", "UNRESOLVED_OPERATION_RECONCILE", "STATE_DIR_UNUSABLE"]) if (!internal.includes(code)) assert.ok(stops.includes("`" + code + "`"), code);
  for (const step of Object.values(NEXT)) assert.ok(page.includes("| `" + step + "` |"), step);
});

test("the first page never leads to one key in both leagues, and says what blocked means", () => {
  const page = read("docs/FIRST-SWAP.md"), keys = [...page.matchAll(/--league (\S+).*?--key (\S+)/g)];
  assert.equal(keys.length, 2);
  for (const [, league, key] of keys) assert.ok(key.startsWith(league + "-"), key);
  assert.match(page, /unique in your whole account/);
  assert.match(page, /Never run one key from two directories at the same time/);
  assert.match(page, /If `blocked` is `true`, follow `next`/);
});

test("the read examples are valid JSON and the ranking conditions agree in both guides", () => {
  const page = read("docs/READ-API.md"), blocks = [...page.matchAll(/```json\n([\s\S]*?)```/g)];
  assert.equal(blocks.length, 2);
  const [state, prices] = blocks.map(([, block]) => JSON.parse(block));
  // The client reads the example once the fields that the page leaves out are back.
  Object.assign(state, { mode: "real" });
  Object.assign(state.season.active, { executionMode: "devnet_onchain" });
  Object.assign(state.wallet, { seasonId: state.season.active.id, seasonExecutionMode: "devnet_onchain", mode: "real" });
  assert.equal(parseReadState(state).wallet.walletAddress, state.wallet.walletAddress);
  const shape = value => Array.isArray(value) ? value.map(shape)[0] : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shape(v)])) : typeof value;
  assert.deepEqual(shape(state.wallet.holdings), { mint: "string", symbol: "string", decimals: "number", amount: "number", updatedAt: "string" });
  assert.deepEqual(shape(state.wallet.lastLpv), { ts: "string", lpvUsdc: "number" });
  assert.deepEqual(shape(state.placement), { state: "string", asOf: "string", provisional: "boolean",
    entry: { division: "string", windowOpen: "boolean", rank: "number", totalInDivision: "number", seasonPerfPct: "number", mddPct: "number", swapCount: "number" } });
  assert.deepEqual(shape(state.registrations), { season: "number", seasonStatus: "string", status: "string", walletAddress: "string" });
  assert.deepEqual([typeof state.wallet.nativeSolBalance, typeof state.wallet.swapCount], ["number", "number"]);
  assert.deepEqual(Object.values(prices.prices).map(shape), [{ status: "string", priceUsd: "number" }, { status: "string", lastPriceAt: "string" }]);
  // Checked against the service on 2026-12-22. Change this list only with a new check.
  assert.deepEqual([...page.matchAll(/`GET (\/v1\/[^`]+)`/g)].map(([, route]) => route), [
    "/v1/me/state?category=crypto-bro", "/v1/market/prices?mints=<mint>,<mint>", "/v1/seasons/timeline", "/v1/registrations/me", "/v1/me",
    "/v1/me/wallet?category=crypto_bro", "/v1/me/placement", "/v1/me/lpv-series?category=crypto-bro", "/v1/me/allowlist?category=crypto_bro",
    "/v1/market/history?mint=<mint>&resolution=1h", "/v1/market/prices-at?mints=<mint>", "/v1/devnet/bench", "/v1/swap-intents/<id>/submission",
    "/v1/leaderboard?category=crypto-bro&division=C",
  ]);
  for (const bound of ["120 requests per minute for all the keys of one account", "prices, for 100 mints at most", "2,000 bars at most", "200 mints at most", "50 lines per page",
    "no price from the last 15 minutes", "`RATE_LIMITED_ACCOUNT`"]) assert.equal(page.split(bound).length, 2, bound);
  const conditions = "at least one swap during the season, and at least 10% of the starting portfolio value invested in the market at some point";
  for (const text of [page, read("docs/LEAGUE-RULES.md")]) assert.ok(text.includes(conditions));
});
