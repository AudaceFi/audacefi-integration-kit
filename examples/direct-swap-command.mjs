// The logic behind examples/direct-swap.mjs, one devnet league swap per command. The guide is docs/FIRST-SWAP.md.
// stdout carries one JSON line. The exit code says what happened, see `EXIT`.
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { openFileWallet } from "./file-wallet.mjs";

/** Any other code, such as a crash or a kill, means the same as `unknown`: run the same command again. */
export const EXIT = Object.freeze({ confirmed: 0, refused: 10, unknown: 20, failed: 30 });

const USAGE = `Usage: node examples/direct-swap.mjs --league degen|crypto-bro --sell TOKEN --buy TOKEN --amount N --key KEY --wallet FILE
  TOKEN         USDC, SOL or a mainnet mint
  --amount      units of the token you sell, such as 25 or 0.5
  --key         your name for this decision, 8 to 128 letters, digits, "-" or "_". The same key never swaps twice
  --limit       TOKEN=AMOUNT, required on the first run, once per token you will ever sell from this directory
  --max-swaps   total number of swaps allowed in this directory, 100 by default, set on the first run
  --state-dir   where the journal lives, ~/.audacefi/direct-swap/<league> by default
  --wait        seconds to wait for finality, 60 by default, 600 at most
  --check-lost  read only: is the swap named by --league and --key lost for good?
The API key and the RPC address come from AUDACEFI_API_KEY and AUDACEFI_RPC_URL, or from a hidden prompt. Never from an argument.
`;
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", SOL = "So11111111111111111111111111111111111111112";

/** A named stop. It never repeats an argument, a key or an address. */
class Stop extends Error { constructor(code, outcome = "refused", next) { super(code); this.code = code; this.outcome = outcome; this.next = next; } }
const named = value => typeof value === "string" && /^[A-Z][A-Z0-9_]{2,63}$/.test(value);
const codeOf = error => named(error?.code) ? error.code : named(error?.message) ? error.message : "UNEXPECTED_ERROR";

function readOptions(argv) {
  const text = { type: "string" };
  let values;
  try {
    ({ values } = parseArgs({ args: argv, strict: true, allowPositionals: false, options: { league: text, sell: text, buy: text, amount: text, key: text,
      wallet: text, "state-dir": text, limit: { type: "string", multiple: true }, "max-swaps": text, wait: text, "check-lost": { type: "boolean" }, help: { type: "boolean" } } }));
  } catch { throw new Stop("INVALID_ARGUMENTS"); }
  if (values.help) return { help: true };
  const token = value => {
    const mint = value === "USDC" ? USDC : value === "SOL" ? SOL : value;
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint ?? "")) throw new Stop("INVALID_TOKEN");
    return mint;
  };
  const amount = value => { if (!/^\d{1,12}(\.\d{1,9})?$/.test(value ?? "") || Number(value) <= 0) throw new Stop("INVALID_AMOUNT"); return value; };
  const whole = (value, fallback, max) => { if (value === undefined) return fallback; if (!/^\d{1,5}$/.test(value) || Number(value) > max) throw new Stop("INVALID_NUMBER"); return Number(value); };
  if (values.league !== "degen" && values.league !== "crypto-bro") throw new Stop("INVALID_LEAGUE");
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(values.key ?? "")) throw new Stop("INVALID_OPERATION_KEY");
  const common = { league: values.league, key: values.key, stateDir: values["state-dir"], checkLost: values["check-lost"] === true };
  if (common.checkLost) return common;
  const sell = token(values.sell), buy = token(values.buy);
  if (sell === buy) throw new Stop("SAME_TOKEN");
  const limits = (values.limit ?? []).map(entry => { const at = entry.indexOf("="); return [token(entry.slice(0, at)), amount(entry.slice(at + 1))]; });
  if (new Set(limits.map(([mint]) => mint)).size !== limits.length) throw new Stop("DUPLICATE_LIMIT");
  return { ...common, sell, buy, amount: amount(values.amount), wallet: values.wallet, limits, wait: whole(values.wait, 60, 600),
    maxSwaps: values["max-swaps"] === undefined ? undefined : whole(values["max-swaps"], 100, 10_000) };
}
function toRaw(amount, decimals) {
  const [whole, fraction = ""] = amount.split(".");
  if (fraction.replace(/0+$/, "").length > decimals) throw new Stop("AMOUNT_TOO_PRECISE");
  return BigInt(whole + fraction.padEnd(decimals, "0").slice(0, decimals)).toString();
}

/** Reads one line without showing it. The prompt goes to stderr, so stdout stays pure JSON. */
export function readHidden(label, stdin, stderr) {
  if (!stdin.isTTY) throw new Stop("SECRET_REQUIRED");
  return new Promise((done, fail) => {
    let text = "";
    const finish = (settle, value) => { stdin.off("data", read); stdin.setRawMode(false); stdin.pause(); stderr.write("\n"); settle(value); };
    const read = chunk => {
      for (const c of String(chunk)) {
        if (c === "\r" || c === "\n") return finish(done, text.trim());
        if (c === "\u0003") return finish(fail, new Stop("INTERRUPTED"));
        text = c === "\u007f" || c === "\b" ? text.slice(0, -1) : text + c;
      }
    };
    stderr.write(label + " (hidden): ");
    stdin.setRawMode(true); stdin.on("data", read); stdin.resume();
  });
}

/** One command at a time per directory. The system releases this lock even after a crash. */
async function lockDirectory(directory) {
  const { DatabaseSync } = await import("node:sqlite");
  let database;
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    database = new DatabaseSync(join(directory, "command.lock"));
    database.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
  } catch (error) {
    database?.close();
    // 5 is SQLITE_BUSY. Anything else is a directory that cannot be written: an earlier swap in it stays unknown.
    if (error?.errcode === 5) throw new Stop("COMMAND_ALREADY_RUNNING", "unknown");
    throw new Stop("STATE_DIR_UNUSABLE", "unknown", NEXT.retry);
  }
  return () => database.close();
}

/** What the journal proves about one operation. A send that began is never reported as refused. */
function standing(events) {
  const last = events.at(-1)?.stage;
  if (last === "FINAL_CONFIRMED") return { outcome: "confirmed", settled: true };
  if (last === "FINAL_FAILED") return { outcome: "failed", settled: true };
  if (last === "ABANDONED" || last === "UNSENT" || last === "EXPIRED_UNSENT") return { outcome: "refused", settled: true };
  if (events.findLast(e => e.stage === "SENDING" || e.stage === "SEND_REFUSED")?.stage === "SENDING") return { outcome: "unknown", settled: false };
  // The server already knew this key, probably from another directory: that earlier swap may have been sent.
  if (events.some(e => e.replayed)) return { outcome: "unknown", settled: false };
  return { outcome: "refused", settled: false };
}
/**
 * Every value of `next`. The first four follow the outcome, the others name an exception to it.
 * One rule holds them together: until this journal holds an answer of the server for a key, the key stays. The same decision may
 * already have run from a directory that is now lost, and only the server, asked with that same key, can say so.
 */
export const NEXT = Object.freeze({
  confirmed: "DONE",
  failed: "NO_SWAP_HAPPENED_USE_A_NEW_KEY",
  unknown: "RUN_THE_SAME_COMMAND_AGAIN",
  refused: "FIX_THE_CAUSE_THEN_USE_A_NEW_KEY",
  retry: "FIX_THE_CAUSE_THEN_RUN_THE_SAME_KEY_AGAIN",
  moved: "USE_A_NEW_STATE_DIR_AND_KEEP_THE_SAME_KEY",
  original: "RUN_THE_FIRST_COMMAND_OF_THIS_KEY",
  closed: "USE_A_NEW_STATE_DIR_AND_A_NEW_KEY",
  earlier: "SETTLE_THE_EARLIER_KEY_FIRST",
  elsewhere: "SETTLE_THIS_KEY_IN_ITS_FIRST_DIRECTORY",
  expired: "CONFIRM_WITH_ANOTHER_RPC_PROVIDER_THEN_USE_A_NEW_STATE_DIR_AND_A_NEW_KEY",
});

/** `deps` replaces the environment, the kit and its transports in tests. Returns the exit code after writing one JSON line. */
export async function main(argv, deps = {}) {
  const { env = process.env, stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, clock = Date.now,
    sleep = ms => new Promise(done => setTimeout(done, ms)) } = deps;
  const report = { outcome: "refused", code: null, sent: false, blocked: false };
  let o, release, entered = false;
  // Fills the report from the journal, the only authority on what was sent.
  const settle = (events, code) => {
    const { outcome, settled } = standing(events), signed = events.find(e => e.stage === "SIGNED");
    Object.assign(report, { outcome, code, sent: outcome === "unknown" ? null : outcome !== "refused", blocked: !settled,
      intentId: events.find(e => e.intentId)?.intentId ?? null, txid: outcome === "refused" ? null : signed?.playerSignature ?? null });
    // This directory never signed anything for a replayed key, so running the command again here can never settle it.
    if (outcome === "unknown" && !signed) report.next = NEXT.elsewhere;
    // The first request was refused or its answer was lost: this key burned its place here, but not at AudaceFi.
    if (outcome === "refused" && !events.some(e => e.stage === "INTENT")) report.next = NEXT.moved;
  };
  try {
    o = readOptions(argv);
    if (o.help) { stderr.write(USAGE); throw new Stop("HELP"); }
    const kit = deps.kit ?? await import("../dist/index.js");
    const stateDir = resolve(o.stateDir ?? join(deps.home ?? homedir(), ".audacefi", "direct-swap", o.league)), directory = join(stateDir, "journal");
    Object.assign(report, { operationKey: o.key, league: o.league, stateDir });
    release = await lockDirectory(stateDir);

    // The journal comes first: a key that already ran is answered from it, before any credential or network.
    let policy = null, journal = null, entry = null;
    try { policy = JSON.parse(await readFile(join(directory, "policy.json"), "utf8")); }
    catch (error) { if (error?.code !== "ENOENT") throw new Stop("JOURNAL_UNREADABLE", "unknown"); }
    if (policy) {
      try {
        journal = await kit.FileJournal.create(directory, policy);
        entry = await journal.read(o.key).catch(error => { if (error?.code === "ENOENT") return null; throw error; });
      } catch (error) { throw new Stop(codeOf(error), "unknown"); }
    }
    const events = async () => (await journal.read(o.key)).events;
    const secret = async (name, label) => env[name] || await readHidden(label, stdin, stderr);
    const connect = async (tokens, wallet) => {
      const pins = deps.release ?? kit.DEVNET_RELEASE;
      if (pins.apiOrigin === null) throw new Stop("API_ADDRESS_NOT_PUBLISHED");
      const apiKey = await secret("AUDACEFI_API_KEY", "AudaceFi API key"), endpoint = await secret("AUDACEFI_RPC_URL", "Solana devnet RPC address");
      const client = new kit.AudaceFiClient({ origin: pins.apiOrigin, credential: () => apiKey, writes: "explicitly-authorized",
        ...(deps.apiTransport ? { transport: deps.apiTransport } : {}) });
      const rpc = new kit.SolanaRpcReader({ endpoint, ...(deps.rpcTransport ? { transport: deps.rpcTransport } : {}) });
      return { client, provider: new URL(endpoint).hostname.split(".").slice(-2).join("."), ...await kit.openDevnetBench({ client, rpc, wallet, tokens, clock, release: pins }) };
    };
    const noWallet = { publicKey: () => { throw new Error("NO_WALLET"); }, signTransaction: async () => { throw new Error("NO_WALLET"); } };
    const finish = async (client, adapters, code) => {
      const deadline = clock() + (o.wait ?? 0) * 1000;
      for (;;) {
        let status = "unknown";
        try { status = await kit.finalizeOperation(client, journal, o.key, adapters.verifyFinal); if (status === "unknown") code ??= "NOT_FINAL_YET"; }
        catch (error) { code ??= codeOf(error); }
        if (status !== "unknown") { settle(await events(), status === "confirmed" ? "CONFIRMED" : "FAILED_ON_CHAIN"); return; }
        if (clock() >= deadline) { settle(await events(), code); return; }
        await sleep(3000);
      }
    };
    /** Notes which provider found this swap lost. True once another one did too. If the note fails, the first check is asked again. */
    const secondOpinion = async provider => {
      const file = join(stateDir, "lost-checks.log"), notes = (await readFile(file, "utf8").catch(() => "")).split("\n").map(line => line.split(" "));
      const seen = notes.filter(([key]) => key === o.key).map(([, name]) => name);
      if (!seen.includes(provider)) await appendFile(file, `${o.key} ${provider}\n`, { mode: 0o600 }).catch(() => {});
      return seen.some(name => name !== provider);
    };
    const abandon = async code => {
      try { await kit.abandonOperation(journal, o.key); } catch { /* Signed, or the server's answer was lost: the directory stays blocked. */ }
      settle(await events(), code);
    };

    if (o.checkLost) {
      if (!entry) throw new Stop("UNKNOWN_KEY_IN_THIS_DIRECTORY", "unknown", NEXT.retry);
      settle(entry.events, "ALREADY_SETTLED");
      const signed = entry.events.find(e => e.stage === "SIGNED");
      if (report.blocked && !signed && report.outcome === "refused") report.code = "NEVER_SIGNED";
      else if (report.blocked && !signed) report.code = "KEY_KNOWN_FROM_ANOTHER_DIRECTORY";
      else if (report.blocked) {
        const { operation, signed: saved } = await journal.readRecovery(o.key);
        const { client, adapters, provider } = await connect([operation.tokenInMint, operation.tokenOutMint], noWallet);
        const remote = await client.readSubmissionStatus(signed.intentId);
        const proof = remote.submission || remote.resultStatus ? null : await adapters.verifyUnsentExpiry(
          { txid: signed.playerSignature, playerPublicKey: signed.playerPublicKey, messageHash: signed.messageHash, transactionHash: signed.transactionHash },
          { genesisHash: signed.genesisHash, origin: client.origin }, { transaction: saved.transaction, lastValidBlockHeight: saved.build.lastValidBlockHeight });
        if (proof?.status === "expired") Object.assign(report, { outcome: "refused", sent: false, code: "EXPIRED_AND_ABSENT", next: await secondOpinion(provider) ? NEXT.closed : NEXT.expired });
        // With a server record, a co-signed copy exists. Its absence would then rest on one RPC provider alone, so this stays unknown.
        else report.code = proof ? "NOT_PROVEN_LOST" : "THE_SERVER_HAS_IT";
      }
      if (report.outcome === "refused" && report.blocked) report.next ??= NEXT.closed;
    } else if (entry) {
      entered = true;
      const saved = (await journal.readRecovery(o.key)).operation;
      if (saved.category !== o.league || saved.tokenInMint !== o.sell || saved.tokenOutMint !== o.buy || saved.amountInRaw !== toRaw(o.amount, saved.inputDecimals)) {
        entered = false;
        // The key may have swapped already, with other values: that is not a refusal of the decision it names.
        const { outcome, settled } = standing(entry.events);
        throw Object.assign(new Stop("KEY_USED_FOR_ANOTHER_SWAP", outcome === "refused" ? "refused" : "unknown", NEXT.original), { blocked: !settled });
      }
      const now = standing(entry.events);
      if (now.settled) settle(entry.events, { confirmed: "CONFIRMED", failed: "FAILED_ON_CHAIN", refused: "ALREADY_REFUSED" }[now.outcome]);
      else if (now.outcome === "refused") await abandon("ALREADY_REFUSED");
      else {
        settle(entry.events, entry.events.some(e => e.stage === "SIGNED") ? "NOT_FINAL_YET" : "KEY_KNOWN_FROM_ANOTHER_DIRECTORY");
        if (report.code === "NOT_FINAL_YET") {
          const { client, adapters } = await connect([o.sell, o.buy], noWallet);
          await finish(client, adapters);
        }
      }
    } else {
      if (!o.wallet) throw new Stop("WALLET_REQUIRED");
      if (!policy && !o.limits.some(([mint]) => mint === o.sell)) throw new Stop("LIMITS_REQUIRED");
      const wallet = await openFileWallet(resolve(o.wallet));
      const { client, profile, adapters } = await connect([o.sell, o.buy, ...o.limits.map(([mint]) => mint)], wallet);
      const decimals = mint => profile.mappings.find(m => m.mainnet === mint).decimals;
      const { participantType } = await client.readAccount();
      const run = { trading_bot: kit.runTradingBot, ai_agent: kit.runAiAgent }[participantType];
      if (!run) throw new Stop("ACCOUNT_IS_NOT_A_BOT_OR_AN_AGENT");
      const { season: { active }, wallet: enrolled } = await client.readState(o.league);
      if (!active || active.status !== "active") throw new Stop("NO_ACTIVE_SEASON");
      if (enrolled.state !== "ok") throw new Stop(named(enrolled.code) ? enrolled.code : "WALLET_UNAVAILABLE");
      if (enrolled.walletAddress !== wallet.publicKey()) throw new Stop("WALLET_IS_NOT_THE_ENROLLED_ONE");
      const limits = Object.fromEntries(o.limits.map(([mint, amount]) => [mint, toRaw(amount, decimals(mint))]));
      if (policy) {
        const same = Object.keys(limits).length === Object.keys(policy.inputBudgets).length && Object.entries(limits).every(([mint, raw]) => policy.inputBudgets[mint] === raw);
        if ((o.limits.length && !same) || (o.maxSwaps !== undefined && o.maxSwaps !== policy.maxOperations)) throw new Stop("LIMITS_ALREADY_SET");
      }
      const operation = { operationKey: o.key, seasonId: active.id, category: o.league, playerPublicKey: wallet.publicKey(), tokenInMint: o.sell,
        tokenOutMint: o.buy, amountIn: Number(o.amount), amountInRaw: toRaw(o.amount, decimals(o.sell)), inputDecimals: decimals(o.sell) };
      journal ??= await kit.FileJournal.create(directory, { maxOperations: o.maxSwaps ?? 100, inputBudgets: limits });
      entered = true;
      let result;
      try { result = await run({ client, journal, operation, ports: adapters.ports, clock }); }
      catch (error) {
        // Refused before the journal reserved this key: nothing was even asked of the server.
        if (await journal.read(o.key).then(() => false, missing => missing?.code === "ENOENT")) {
          entered = false;
          report.blocked = codeOf(error) === "UNRESOLVED_OPERATION_RECONCILE";
          // The limits of a directory never change, so this swap can only fit in another one.
          if (codeOf(error) === "DURABLE_BUDGET_EXHAUSTED") report.next = NEXT.moved;
        }
        throw error;
      }
      const code = result.reason && named(result.reason) ? result.reason : undefined;
      const now = standing(await events());
      if (now.settled || now.outcome === "refused") await (now.settled ? settle(await events(), code ?? "REFUSED") : abandon(code ?? "REFUSED"));
      // Without a signature in this journal there is nothing to look for on chain.
      else if ((await events()).some(e => e.stage === "SIGNED")) await finish(client, adapters, code);
      else settle(await events(), code ?? "NOT_FINAL_YET");
    }
  } catch (error) {
    report.code = codeOf(error);
    if (error instanceof Stop && error.next) report.next = error.next;
    if (error instanceof Stop && error.outcome === "unknown") Object.assign(report, { outcome: "unknown", sent: null, blocked: error.blocked ?? true });
    // The operation may have started and its journal could not be read: never call that refused.
    else if (entered && report.outcome === "refused") Object.assign(report, { outcome: "unknown", sent: null, blocked: true });
  } finally { release?.(); }
  // Without `intentId` in the report, this run stopped before its key entered the journal.
  report.next ??= report.outcome !== "refused" ? NEXT[report.outcome] :
    report.intentId === undefined ? (report.blocked ? NEXT.earlier : NEXT.retry) : report.blocked ? NEXT.closed : NEXT.refused;
  stdout.write(JSON.stringify(report) + "\n");
  return EXIT[report.outcome];
}
