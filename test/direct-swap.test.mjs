import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmod, copyFile, link, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { EXIT, main, readHidden } from "../examples/direct-swap-command.mjs";
import { openFileWallet, privateAccessList } from "../examples/file-wallet.mjs";
import * as kit from "../src/index.ts";
import { asset, encode58, syntheticId } from "./connected-harness.ts";
import { benchHarness } from "./bench-harness.ts";

const API_KEY = "synthetic-api-credential", RPC_KEY = "synthetic-query-key-9f2";
const windows = process.platform === "win32";
const guide = await readFile(new URL("../docs/FIRST-SWAP.md", import.meta.url), "utf8");
/** What the command answers when a new key alone is not enough must be explained in the guide. */
const inGuide = (...names) => { for (const name of names) assert.ok(guide.includes("`" + name + "`"), name + " is missing from the guide"); };

/** Keys belong to the account: AudaceFi answers a known one with its first intention and its current status, whatever the directory. */
function accountOf(s) {
  const known = new Map();
  return async (url, init) => {
    const response = await s.h.transport(url, init);
    if (new URL(url).pathname !== "/v1/swap-intents") return response;
    const { idempotencyKey } = JSON.parse(init.body), fresh = await response.json(), replayed = known.has(idempotencyKey);
    if (!replayed) known.set(idempotencyKey, fresh.intentId);
    return new Response(JSON.stringify({ intentId: known.get(idempotencyKey), status: replayed && s.posts("/submit-durable") ? "confirmed" : "built", replayed }),
      { headers: { "content-type": "application/json" } });
  };
}

/** The guide's own command on Windows, mode 600 elsewhere. */
async function restrict(path) {
  if (windows) execFileSync("icacls", [path, "/inheritance:r", "/grant:r", process.env.USERNAME + ":F"], { stdio: "ignore" });
  else await chmod(path, 0o600);
}
function secretOf(h) {
  const { d, x } = h.walletPrivateKey.export({ format: "jwk" });
  return Buffer.concat([Buffer.from(d, "base64url"), Buffer.from(x, "base64url")]);
}
async function setup(t, kind = "buy", actor = "trading_bot", league = "crypto-bro") {
  const h = benchHarness(kind, actor, league), root = await mkdtemp(join(tmpdir(), "audacefi-direct-swap-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const wallet = join(root, "wallet.json"), stateDir = join(root, "state");
  await writeFile(wallet, JSON.stringify([...secretOf(h)]));
  await restrict(wallet);
  // The script reaches the RPC through an address that carries its key in the query.
  const rpcTransport = async (url, init) => {
    assert.equal(url, "https://solana.synthetic.invalid/?api-key=" + RPC_KEY);
    return rpc(url, init);
  };
  const rpc = async (_url, init) => {
    const body = JSON.parse(init.body), result = await h.rawRpc(body.method, body.params);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { headers: { "content-type": "application/json" } });
  };
  const env = { AUDACEFI_API_KEY: API_KEY, AUDACEFI_RPC_URL: "https://solana.synthetic.invalid/?api-key=" + RPC_KEY };
  const deps = { kit, env, stdin: { isTTY: false }, release: h.release, apiTransport: h.transport, rpcTransport,
    clock: h.getNow, sleep: async ms => { h.setNow(h.getNow() + ms); } };
  const swap = ["--league", league, "--sell", h.operation.tokenInMint, "--buy", h.operation.tokenOutMint, "--amount", "1", "--key", "decision-0001",
    "--wallet", wallet, "--state-dir", stateDir, "--limit", h.operation.tokenInMint + "=5"];
  async function run(argv = swap, extra = {}) {
    let out = "", err = "";
    const code = await main(argv, { ...deps, stdout: { write: s => { out += s; } }, stderr: { write: s => { err += s; } }, ...extra });
    assert.equal(out.trim().split("\n").length, 1, "stdout is one JSON line");
    const report = JSON.parse(out);
    assert.equal(EXIT[report.outcome], code);
    for (const secret of [API_KEY, RPC_KEY, "private-material"]) assert.ok(!(out + err).includes(secret), "no secret in the output");
    return { code, report, err };
  }
  const posts = suffix => h.calls.filter(call => call.method === "POST" && call.path.endsWith(suffix)).length;
  const withArg = (name, value) => { const copy = [...swap]; copy[copy.indexOf(name) + 1] = value; return copy; };
  /** The guide's way out of a closed directory: another one, and another key. */
  const elsewhere = key => { const copy = withArg("--key", key); copy[copy.indexOf("--state-dir") + 1] = join(root, "state-2"); return copy; };
  return { h, root, wallet, stateDir, swap, run, posts, withArg, elsewhere, rpc, rpcTransport };
}

for (const actor of ["trading_bot", "ai_agent"]) for (const league of ["degen", "crypto-bro"]) {
  test(`${actor} in ${league}: the whole script reaches finality once, and the same command never swaps twice`, async t => {
    const s = await setup(t, "buy", actor, league);
    const first = await s.run();
    assert.equal(first.code, 0);
    assert.deepEqual([first.report.outcome, first.report.code, first.report.sent, first.report.blocked, first.report.next], ["confirmed", "CONFIRMED", true, false, "DONE"]);
    assert.match(first.report.txid, /^[1-9A-HJ-NP-Za-km-z]{64,88}$/);
    assert.equal(s.posts("/v1/swap-intents"), 1);
    assert.equal(s.posts("/submit-durable"), 1);
    const before = s.h.calls.length;
    // A settled key is answered from the journal: no credential, no wallet, no network.
    const again = await s.run(s.swap, { env: {}, apiTransport: () => assert.fail("no request expected") });
    assert.equal(again.code, 0);
    assert.equal(again.report.txid, first.report.txid);
    assert.equal(s.h.calls.length, before);
    const journal = join(s.stateDir, "journal");
    const kept = await (await kit.FileJournal.create(journal, JSON.parse(await readFile(join(journal, "policy.json"), "utf8")))).readRecovery("decision-0001");
    assert.deepEqual([kept.operation.actor, kept.operation.category], [actor, league]);
    for (const name of await readdir(journal)) {
      const text = await readFile(join(journal, name), "utf8");
      assert.ok(!text.includes(API_KEY) && !text.includes(RPC_KEY), name);
    }
  });
}
for (const kind of ["sell", "route"]) {
  test(`a ${kind} runs through the same command`, async t => {
    const s = await setup(t, kind);
    // The harness trades 1 unit of a 6-decimal token here too.
    const { code, report } = await s.run();
    assert.equal(code, 0, report.code);
  });
}

test("a lost answer is unknown, then the same command finds the swap without a second one", async t => {
  const s = await setup(t);
  s.h.faults.lostSubmit = true; s.h.controls.finalMissing = true;
  const lost = await s.run([...s.swap, "--wait", "0"]);
  assert.equal(lost.code, 20);
  assert.deepEqual([lost.report.sent, lost.report.blocked, lost.report.next], [null, true, "RUN_THE_SAME_COMMAND_AGAIN"]);
  const other = await s.run(s.withArg("--key", "decision-0002"));
  assert.equal(other.code, 10);
  assert.deepEqual([other.report.code, other.report.next], ["UNRESOLVED_OPERATION_RECONCILE", "SETTLE_THE_EARLIER_KEY_FIRST"]);
  s.h.controls.finalMissing = false;
  assert.equal((await s.run()).code, 0);
  assert.equal(s.posts("/v1/swap-intents"), 1);
  assert.equal(s.posts("/submit-durable"), 1);
});

test("a send that never arrived: unknown, proven lost by --check-lost, then a new directory and a new key", async t => {
  const s = await setup(t), check = ["--league", "crypto-bro", "--key", "decision-0001", "--state-dir", s.stateDir, "--check-lost"];
  s.h.faults.dropSubmit = true;
  assert.equal((await s.run()).code, 20);
  assert.equal((await s.run()).code, 20, "running again never resolves it by itself");
  s.h.controls.finalMissing = true;
  assert.equal((await s.run(check)).report.code, "NOT_PROVEN_LOST");
  s.h.setBlockHeight(1001); s.h.controls.blockhashValid = false;
  const before = s.h.calls.filter(call => call.method === "POST").length;
  const lost = await s.run(check);
  assert.equal(lost.code, 10);
  assert.deepEqual([lost.report.code, lost.report.sent, lost.report.next], ["EXPIRED_AND_ABSENT", false, "CONFIRM_WITH_ANOTHER_RPC_PROVIDER_THEN_USE_A_NEW_STATE_DIR_AND_A_NEW_KEY"]);
  assert.equal(s.h.calls.filter(call => call.method === "POST").length, before, "the check writes nothing");
  assert.equal((await s.run(check)).report.next, lost.report.next, "the same provider twice confirms nothing");
  const second = await s.run(check, { env: { AUDACEFI_API_KEY: API_KEY, AUDACEFI_RPC_URL: "https://node.another.invalid/" }, rpcTransport: s.rpc });
  assert.deepEqual([second.code, second.report.code, second.report.next], [10, "EXPIRED_AND_ABSENT", "USE_A_NEW_STATE_DIR_AND_A_NEW_KEY"]);
  assert.ok(!(await readFile(join(s.stateDir, "lost-checks.log"), "utf8")).includes(RPC_KEY));
  assert.equal((await s.run()).code, 20, "the check leaves the old directory as it was");
  s.h.faults.dropSubmit = false; s.h.controls.finalMissing = false; s.h.setBlockHeight(500); s.h.controls.blockhashValid = true;
  s.h.quoteWire.intentId = s.h.quote.intentId = syntheticId(12);
  // Time moved while the command waited: give the next quote a fresh life.
  s.h.quoteWire.expiresAt = new Date(s.h.getNow() + 60_000).toISOString();
  s.h.state.asOf = new Date(s.h.getNow()).toISOString();
  const next = await s.run(s.elsewhere("decision-0002"));
  assert.equal(next.code, 0, next.report.code);
});

test("the server has the swap: --check-lost refuses to call it lost", async t => {
  const s = await setup(t);
  s.h.faults.lostSubmit = true; s.h.controls.finalMissing = true;
  await s.run([...s.swap, "--wait", "0"]);
  s.h.setBlockHeight(1001); s.h.controls.blockhashValid = false;
  const { code, report } = await s.run(["--league", "crypto-bro", "--key", "decision-0001", "--state-dir", s.stateDir, "--check-lost"]);
  assert.deepEqual([code, report.code], [20, "THE_SERVER_HAS_IT"]);
  inGuide(report.code);
  // Waiting changes nothing, and the answer carries the txid to look up. The same command settles once an RPC sees it.
  const waiting = await s.run([...s.swap, "--wait", "0"]);
  assert.deepEqual([waiting.code, waiting.report.code, waiting.report.txid], [20, "NOT_FINAL_YET", report.txid]);
  assert.match(report.txid, /^[1-9A-HJ-NP-Za-km-z]{64,88}$/);
  s.h.controls.finalMissing = false;
  assert.equal((await s.run()).code, 0);
  assert.equal(s.posts("/submit-durable"), 1);
});

for (const status of [403, 409, 429, 503]) {
  test(`HTTP ${status} while the swap is being created: nothing was sent, and only a new directory goes on`, async t => {
    const s = await setup(t), brief = ({ code, report }) => [code, report.code, report.sent, report.blocked, report.next];
    const first = await s.run(s.swap, { apiTransport: async (url, init) => new URL(url).pathname === "/v1/swap-intents" ?
      new Response("{}", { status, headers: { "content-type": "application/json" } }) : s.h.transport(url, init) });
    assert.deepEqual(brief(first), [10, "HTTP_" + status, false, true, "USE_A_NEW_STATE_DIR_AND_KEEP_THE_SAME_KEY"]);
    // The cause is gone, and this directory still refuses: a new key, then the earlier one.
    const newKey = await s.run(s.withArg("--key", "decision-0002")), earlier = await s.run();
    assert.deepEqual(brief(newKey), [10, "UNRESOLVED_OPERATION_RECONCILE", false, true, "SETTLE_THE_EARLIER_KEY_FIRST"]);
    assert.deepEqual(brief(earlier), [10, "ALREADY_REFUSED", false, true, "USE_A_NEW_STATE_DIR_AND_KEEP_THE_SAME_KEY"]);
    assert.equal(s.posts("/submit-durable") + s.posts("/signature"), 0);
    const next = await s.run(s.elsewhere("decision-0001"));
    assert.equal(next.code, 0, next.report.code);
    assert.equal(s.posts("/submit-durable"), 1);
    inGuide(first.report.code, first.report.next, newKey.report.code, newKey.report.next);
  });
}

test("a finalized failure on chain has its own exit code", async t => {
  const s = await setup(t);
  s.h.controls.finalError = { InstructionError: [2, { Custom: 6001 }] };
  const { code, report } = await s.run();
  assert.deepEqual([code, report.outcome, report.code, report.sent, report.blocked], [30, "failed", "FAILED_ON_CHAIN", true, false]);
});

test("a plan refused before signing sends nothing, frees the directory and burns only its key", async t => {
  const s = await setup(t);
  s.h.allowlist.tokens.find(token => token.mint === asset(2)).eligible = false;
  const { code, report } = await s.run();
  assert.deepEqual([code, report.code, report.sent, report.blocked, report.txid], [10, "REFERENCE_ASSET_NOT_ELIGIBLE", false, false, null]);
  assert.equal(s.posts("/submit-durable") + s.posts("/signature"), 0);
  s.h.allowlist.tokens.find(token => token.mint === asset(2)).eligible = true;
  assert.equal((await s.run()).code, 10, "the refused key stays refused");
  assert.equal((await s.run(s.withArg("--key", "decision-0002"))).code, 0);
});

test("every stop before the first write is named and sends nothing", async t => {
  const s = await setup(t), { h } = s;
  const drop = name => { const copy = [...s.swap]; copy.splice(copy.indexOf(name), 2); return copy; };
  const cases = [
    [[...s.swap, "--api-key", API_KEY], "INVALID_ARGUMENTS"], [["--help"], "HELP"],
    [s.withArg("--league", "whale"), "INVALID_LEAGUE"], [s.withArg("--key", "short"), "INVALID_OPERATION_KEY"],
    [s.withArg("--sell", "nonsense"), "INVALID_TOKEN"], [s.withArg("--amount", "1e3"), "INVALID_AMOUNT"],
    [s.withArg("--amount", "0.0000001"), "AMOUNT_TOO_PRECISE"], [s.withArg("--buy", h.operation.tokenInMint), "SAME_TOKEN"],
    [drop("--limit"), "LIMITS_REQUIRED"], [drop("--wallet"), "WALLET_REQUIRED"],
    [s.withArg("--wallet", join(s.root, "missing.json")), "WALLET_FILE_UNREADABLE"], [s.withArg("--buy", asset(99)), "TOKEN_NOT_ON_BENCH"],
    [s.swap, "SECRET_REQUIRED", { env: {} }], [s.swap, "API_ADDRESS_NOT_PUBLISHED", { env: {}, release: { ...h.release, apiOrigin: null } }],
    [s.swap, "ACCOUNT_IS_NOT_A_BOT_OR_AN_AGENT", {}, () => { h.account.participantType = "human"; return () => { h.account.participantType = "trading_bot"; }; }],
    [s.swap, "WALLET_IS_NOT_THE_ENROLLED_ONE", {}, () => { const old = h.state.wallet.walletAddress; h.state.wallet.walletAddress = asset(9); return () => { h.state.wallet.walletAddress = old; }; }],
    [s.swap, "NO_ACTIVE_SEASON", {}, () => { const old = h.state.season.active; h.state.season.active = null; return () => { h.state.season.active = old; }; }],
  ];
  for (const [argv, expected, extra, change] of cases) {
    const undo = change?.();
    const { code, report } = await s.run(argv, extra);
    undo?.();
    assert.deepEqual([code, report.code, report.sent, report.next], [10, expected, false, "FIX_THE_CAUSE_THEN_RUN_THE_SAME_KEY_AGAIN"], expected);
  }
  assert.equal(h.calls.filter(call => call.method === "POST").length, 0);
  assert.equal((await s.run()).code, 0, "none of these stops used the key");
});

test("a key names one decision, and limits are fixed on the first run", async t => {
  const s = await setup(t);
  assert.equal((await s.run()).code, 0);
  // This key did swap: a mistyped amount must never read as "nothing was sent, use a new key".
  const typo = await s.run(s.withArg("--amount", "2"));
  assert.deepEqual([typo.code, typo.report.code, typo.report.sent, typo.report.blocked, typo.report.next], [20, "KEY_USED_FOR_ANOTHER_SWAP", null, false, "RUN_THE_FIRST_COMMAND_OF_THIS_KEY"]);
  assert.equal((await s.run(s.withArg("--league", "degen"))).report.code, "KEY_USED_FOR_ANOTHER_SWAP");
  const raised = s.withArg("--key", "decision-0002");
  raised[raised.indexOf("--limit") + 1] = s.h.operation.tokenInMint + "=500";
  assert.equal((await s.run(raised)).report.code, "LIMITS_ALREADY_SET");
  const tooMuch = s.withArg("--key", "decision-0003");
  tooMuch[tooMuch.indexOf("--amount") + 1] = "4.5";
  const over = (await s.run(tooMuch)).report;
  assert.deepEqual([over.code, over.blocked, over.next], ["DURABLE_BUDGET_EXHAUSTED", false, "USE_A_NEW_STATE_DIR_AND_KEEP_THE_SAME_KEY"]);
  assert.equal(s.posts("/v1/swap-intents"), 1);
});

test("two commands at once on one directory: one swap, and the other says unknown", async t => {
  const s = await setup(t);
  const results = await Promise.all([s.run(), s.run()]);
  assert.deepEqual(results.map(r => r.code).sort((a, b) => a - b), [0, 20]);
  assert.equal(results.find(r => r.code === 20).report.code, "COMMAND_ALREADY_RUNNING");
  assert.equal(s.posts("/v1/swap-intents"), 1);
});

test("a damaged journal is unknown, never refused", async t => {
  const s = await setup(t);
  await s.run();
  const journal = join(s.stateDir, "journal"), name = (await readdir(journal)).find(file => file.endsWith(".events"));
  await writeFile(join(journal, name), "{");
  const { code, report } = await s.run();
  assert.deepEqual([code, report.sent], [20, null]);
});

test("a key the server already knows from another directory is unknown", async t => {
  const s = await setup(t);
  const { code, report } = await s.run(s.swap, { apiTransport: async (url, init) => {
    const response = await s.h.transport(url, init);
    if (new URL(url).pathname !== "/v1/swap-intents") return response;
    return new Response(JSON.stringify({ ...await response.json(), replayed: true }), { headers: { "content-type": "application/json" } });
  } });
  assert.deepEqual([code, report.code], [20, "REPLAYED_INTENT_RECONCILE"]);
  assert.equal(s.posts("/submit-durable"), 0);
  assert.deepEqual([(await s.run()).report.code, (await s.run()).code], ["KEY_KNOWN_FROM_ANOTHER_DIRECTORY", 20]);
});

// The server answers a known key with the current status of its first intention: "built" only if that one never went further.
for (const status of ["built", "signed", "confirmed"]) {
  test(`a key whose first swap is ${status} on the server never reads as refused in a second directory`, async t => {
    const s = await setup(t), elsewhere = [...s.swap];
    elsewhere[elsewhere.indexOf("--state-dir") + 1] = join(s.root, "state-2");
    const known = { apiTransport: async (url, init) => {
      const response = await s.h.transport(url, init);
      if (new URL(url).pathname !== "/v1/swap-intents") return response;
      return new Response(JSON.stringify({ ...await response.json(), status, replayed: true }), { headers: { "content-type": "application/json" } });
    } };
    const next = "SETTLE_THIS_KEY_IN_ITS_FIRST_DIRECTORY";
    const first = await s.run(elsewhere, known);
    assert.deepEqual([first.code, first.report.code, first.report.sent, first.report.blocked, first.report.next], [20, "REPLAYED_INTENT_RECONCILE", null, true, next]);
    assert.ok(first.report.intentId);
    const again = await s.run(elsewhere, known);
    assert.deepEqual([again.code, again.report.code, again.report.next], [20, "KEY_KNOWN_FROM_ANOTHER_DIRECTORY", next]);
    const check = await s.run(["--league", "crypto-bro", "--key", "decision-0001", "--state-dir", join(s.root, "state-2"), "--check-lost"], known);
    assert.deepEqual([check.code, check.report.code, check.report.next], [20, "KEY_KNOWN_FROM_ANOTHER_DIRECTORY", next]);
    assert.equal(s.posts("/quote") + s.posts("/signature") + s.posts("/submit-durable"), 0);
  });
}

/** A bot that reads nothing but `next`, starting in an empty directory. `fault` spoils its first command only. */
async function follow(s, fault, apiTransport) {
  const steps = [];
  let key = 1, directory = 2;
  for (let turn = 0; turn < 6; turn++) {
    const argv = s.withArg("--key", "decision-000" + key), first = turn === 0;
    argv[argv.indexOf("--state-dir") + 1] = join(s.root, "state-" + directory);
    const answer = await s.run(first && fault.argv ? fault.argv(argv) : argv, { apiTransport, ...(first ? fault.deps?.(apiTransport) : {}) });
    steps.push(answer.report.next);
    if (["DONE", "SETTLE_THIS_KEY_IN_ITS_FIRST_DIRECTORY"].includes(answer.report.next)) return { answer, steps };
    if (/NEW_KEY/.test(answer.report.next)) key++;
    if (/NEW_STATE_DIR/.test(answer.report.next)) directory++;
  }
  return assert.fail("no way out: " + steps.join(", "));
}
const reply = (status, body = "{}") => new Response(body, { status, headers: { "content-type": "application/json" } });
const spoil = (path, answer) => ({ deps: api => ({ apiTransport: async (url, init) => new URL(url).pathname === path ? answer() : api(url, init) }) });
const faults = {
  "503 on the creation": spoil("/v1/swap-intents", () => reply(503)),
  "429 on the creation": spoil("/v1/swap-intents", () => reply(429)),
  "a cut on the creation": spoil("/v1/swap-intents", () => { throw new Error("synthetic cut"); }),
  "an unreadable creation": spoil("/v1/swap-intents", () => reply(200, "{")),
  "503 on the account": spoil("/v1/me", () => reply(503)),
  "503 on the bench": spoil("/v1/devnet/bench", () => reply(503)),
  "429 from the RPC": { deps: () => ({ rpcTransport: async () => reply(429) }) },
  "missing limits": { argv: argv => argv.slice(0, argv.indexOf("--limit")) },
  "missing secrets": { deps: () => ({ env: {} }) },
};
for (const [name, fault] of Object.entries(faults)) {
  test(`a lost directory, then ${name}: following next never repeats the swap, and a new key still swaps once`, async t => {
    const used = await setup(t), usedApi = accountOf(used);
    assert.equal((await used.run(used.swap, { apiTransport: usedApi })).code, 0);
    const again = await follow(used, fault, usedApi);
    assert.deepEqual([again.answer.code, again.answer.report.code], [20, "REPLAYED_INTENT_RECONCILE"], again.steps.join(", "));
    assert.equal(used.posts("/submit-durable"), 1);
    const fresh = await setup(t), once = await follow(fresh, fault, accountOf(fresh));
    assert.equal(once.answer.code, 0, once.steps.join(", "));
    assert.equal(fresh.posts("/submit-durable"), 1);
  });
}

test("a creation that AudaceFi recorded but whose answer was lost: the same key says unknown and sends nothing", async t => {
  const s = await setup(t), api = accountOf(s);
  const lost = { deps: () => ({ apiTransport: async (url, init) => { const answer = await api(url, init); if (new URL(url).pathname === "/v1/swap-intents") throw new Error("synthetic cut"); return answer; } }) };
  const { answer, steps } = await follow(s, lost, api);
  assert.deepEqual([steps[0], answer.code, answer.report.code], ["USE_A_NEW_STATE_DIR_AND_KEEP_THE_SAME_KEY", 20, "REPLAYED_INTENT_RECONCILE"]);
  assert.ok(answer.report.intentId, "the guide needs it to read the submission");
  assert.equal(s.posts("/submit-durable"), 0);
});

test("a lost answer, then a mistyped option in the same directory: the key stays, and there is one swap", async t => {
  const s = await setup(t);
  s.h.faults.lostSubmit = true; s.h.controls.finalMissing = true;
  assert.equal((await s.run([...s.swap, "--wait", "0"])).code, 20);
  s.h.controls.finalMissing = false;
  for (const argv of [[...s.swap, "--wait", "soon"], [...s.swap, "--nonsense"], s.withArg("--buy", "nonsense"), s.withArg("--amount", "1e3")]) {
    const { code, report } = await s.run(argv);
    assert.deepEqual([code, report.next], [10, "FIX_THE_CAUSE_THEN_RUN_THE_SAME_KEY_AGAIN"], report.code);
  }
  const typo = await s.run(s.withArg("--amount", "2"));
  assert.deepEqual([typo.code, typo.report.next], [20, "RUN_THE_FIRST_COMMAND_OF_THIS_KEY"]);
  assert.equal((await s.run()).code, 0);
  assert.equal(s.posts("/submit-durable"), 1);
});

test("a state directory that cannot be opened or locked is unknown, not refused", async t => {
  const s = await setup(t);
  s.h.faults.lostSubmit = true; s.h.controls.finalMissing = true;
  await s.run([...s.swap, "--wait", "0"]);
  await rm(join(s.stateDir, "command.lock"));
  await mkdir(join(s.stateDir, "command.lock"));
  const file = s.withArg("--state-dir", s.wallet);
  for (const argv of [s.swap, file]) {
    const { code, report } = await s.run(argv);
    assert.deepEqual([code, report.code, report.sent, report.next], [20, "STATE_DIR_UNUSABLE", null, "FIX_THE_CAUSE_THEN_RUN_THE_SAME_KEY_AGAIN"]);
  }
});

test("a journal that becomes unreadable after the start is unknown, never refused", async t => {
  const s = await setup(t), journal = join(s.stateDir, "journal");
  const { code, report } = await s.run(s.swap, { apiTransport: async (url, init) => {
    if (new URL(url).pathname.endsWith("/submit-durable")) await writeFile(join(journal, (await readdir(journal)).find(name => name.endsWith(".events"))), "{");
    return s.h.transport(url, init);
  } });
  assert.deepEqual([code, report.outcome, report.sent, report.blocked], [20, "unknown", null, true]);
  assert.equal(s.posts("/submit-durable"), 1);
});

test("an unreadable policy is unknown, never a fresh directory", async t => {
  const s = await setup(t);
  await s.run();
  await writeFile(join(s.stateDir, "journal", "policy.json"), "{");
  const { code, report } = await s.run(s.withArg("--key", "decision-0002"));
  assert.deepEqual([code, report.code, report.sent], [20, "JOURNAL_UNREADABLE", null]);
  assert.equal(s.posts("/v1/swap-intents"), 1);
});

test("one key in two directories: the second one never settles, the first one has the answer, and a new directory goes on", async t => {
  const s = await setup(t), apiTransport = accountOf(s);
  const first = await s.run(s.swap, { apiTransport });
  assert.equal(first.code, 0);
  const second = await s.run(s.elsewhere("decision-0001"), { apiTransport }), again = await s.run(s.elsewhere("decision-0001"), { apiTransport });
  assert.deepEqual([second.code, second.report.code, again.code, again.report.code], [20, "REPLAYED_INTENT_RECONCILE", 20, "KEY_KNOWN_FROM_ANOTHER_DIRECTORY"]);
  // The guide sends the reader to this intention when the first directory is lost.
  assert.deepEqual([second.report.intentId, again.report.intentId], [first.report.intentId, first.report.intentId]);
  assert.equal((await s.run(s.swap, { apiTransport })).code, 0, "the first directory still answers for its swap");
  assert.equal(s.posts("/submit-durable"), 1);
  const blocked = await s.run(s.elsewhere("decision-0002"), { apiTransport });
  assert.deepEqual([blocked.code, blocked.report.next], [10, "SETTLE_THE_EARLIER_KEY_FIRST"]);
  inGuide(second.report.code, again.report.code);
  const third = s.withArg("--key", "decision-0002");
  third[third.indexOf("--state-dir") + 1] = join(s.root, "state-3");
  const next = await s.run(third, { apiTransport });
  assert.equal(next.code, 0, next.report.code);
});

test("the example signer reads both key formats and exposes nothing else", async t => {
  const s = await setup(t), secret = secretOf(s.h), path = join(s.root, "base58.txt");
  await writeFile(path, encode58(secret) + "\n");
  await restrict(path);
  for (const file of [s.wallet, path]) {
    const wallet = await openFileWallet(file);
    assert.deepEqual(Object.keys(wallet), ["publicKey", "signTransaction"]);
    assert.equal(wallet.publicKey(), s.h.operation.playerPublicKey);
    await assert.rejects(wallet.signTransaction(Buffer.alloc(300, 2).toString("base64")), /UNEXPECTED_TRANSACTION/);
  }
  const wrong = Buffer.from(secret); wrong[40] ^= 1;
  await writeFile(path, JSON.stringify([...wrong]));
  await assert.rejects(openFileWallet(path), error => error.message === "WALLET_FILE_INVALID" && error.cause === undefined);
});

test("the example signer refuses a key file that others can read", async t => {
  const s = await setup(t);
  if (windows) execFileSync("icacls", [s.wallet, "/grant", "*S-1-1-0:R"], { stdio: "ignore" });
  else await chmod(s.wallet, 0o640);
  const { code, report } = await s.run();
  assert.deepEqual([code, report.code], [10, "WALLET_FILE_SHARED"]);
});

test("the example signer refuses a key file reached through a link", async t => {
  const s = await setup(t), soft = join(s.root, "soft.json"), hard = join(s.root, "hard.json");
  const linked = await symlink(s.wallet, soft).then(() => true, error => { if (windows && error.code === "EPERM") return false; throw error; });
  if (linked) await assert.rejects(openFileWallet(soft), windows ? /WALLET_FILE_UNSAFE/ : /WALLET_FILE_UNREADABLE/);
  await link(s.wallet, hard);
  for (const path of [hard, s.wallet]) await assert.rejects(openFileWallet(path), /WALLET_FILE_UNSAFE/);
});

test("the example signer refuses a private file that belongs to someone else", { skip: windows && "POSIX ownership" }, async t => {
  const s = await setup(t), me = process.geteuid();
  t.mock.method(process, "geteuid", () => me + 1);
  await assert.rejects(openFileWallet(s.wallet), /WALLET_FILE_SHARED/);
});

test("a Windows access list passes only with this account, SYSTEM and Administrators", () => {
  const me = "S-1-5-21-1-2-3-1001", allow = sid => `(A;;FA;;;${sid})`;
  assert.ok(privateAccessList("D:PAI" + allow(me), me));
  // The built-in Administrator, the usual account of a rented Windows server, is written "LA" and never by its identifier.
  assert.ok(privateAccessList("D:PAI" + allow("LA"), "S-1-5-21-1-2-3-500"));
  assert.equal(privateAccessList("D:PAI" + allow("LA") + allow("LG"), "S-1-5-21-1-2-3-500"), false);
  for (const other of [me, "S-1-5-21-1-2-3-1500", "S-1-5-500"]) assert.equal(privateAccessList("D:PAI" + allow(other) + allow("LA"), other), false, other);
  assert.ok(privateAccessList("D:AI" + allow("SY") + allow("BA") + allow(me) + "(D;;FA;;;WD)", me));
  for (const other of ["WD", "BU", "AU", "S-1-5-21-1-2-3-1002"]) assert.equal(privateAccessList("D:PAI" + allow(me) + allow(other), me), false, other);
  for (const sddl of ["", "D:PAI", "D:NO_ACCESS_CONTROL", "D:(XA;;FA;;;WD;(a==1))", "D:PAI(OA;;FA;;;" + me + ")"]) assert.equal(privateAccessList(sddl, me), false, sddl);
});

test("a hidden prompt never shows what is typed", async () => {
  let shown = "", listener, raw = [];
  const stdin = { isTTY: true, setRawMode: on => raw.push(on), on: (_, fn) => { listener = fn; }, off() {}, resume() {}, pause() {} };
  const answer = readHidden("AudaceFi API key", stdin, { write: text => { shown += text; } });
  listener("secret-valuX"); listener("\u007fe\r");
  assert.equal(await answer, "secret-value");
  assert.equal(shown, "AudaceFi API key (hidden): \n");
  assert.deepEqual(raw, [true, false]);
});

test("the launcher itself never exits 0 without a confirmed swap", () => {
  const script = fileURLToPath(new URL("../examples/direct-swap.mjs", import.meta.url));
  const child = spawnSync(process.execPath, [script, "--league", "nowhere"], { encoding: "utf8" });
  assert.equal(child.status, 10);
  assert.equal(JSON.parse(child.stdout).code, "INVALID_LEAGUE");
});

test("the launcher falls back to unknown when the command gives no answer", async t => {
  const root = await mkdtemp(join(tmpdir(), "audacefi-launcher-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, body, expected] of [["answer", "return 0;", 0], ["nothing", "", 20], ["exit", "process.exit();", 20]]) {
    const directory = join(root, name);
    await mkdir(directory);
    await copyFile(new URL("../examples/direct-swap.mjs", import.meta.url), join(directory, "direct-swap.mjs"));
    await writeFile(join(directory, "direct-swap-command.mjs"), `export async function main() { ${body} }`);
    assert.equal(spawnSync(process.execPath, [join(directory, "direct-swap.mjs")]).status, expected, name);
  }
});
