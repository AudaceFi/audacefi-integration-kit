import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import ts from "typescript";
import { FileJournal } from "../src/journal.ts";
import { abandonOperation } from "../src/operation.ts";
import type { UnsentExpiryCandidate } from "../src/operation.ts";
import { hashBytes } from "../src/solana.ts";
import { journalFor, syntheticId } from "./connected-harness.ts";
import { referenceHarness } from "./reference-harness.ts";

const guide = await readFile(new URL("../docs/REFERENCE.md", import.meta.url), "utf8");

/** Run the wiring printed in REFERENCE.md itself, so the page cannot drift from what works. */
async function documentedWiring(): Promise<(input: object) => any> {
  const block = /```ts\n([\s\S]*?)```/.exec(guide)?.[1];
  assert.ok(block);
  const source = block.replace('"../dist/index.js"', JSON.stringify(new URL("../src/index.ts", import.meta.url).href));
  const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext } });
  return (await import("data:text/javascript;base64," + Buffer.from(outputText).toString("base64"))).wireOperator;
}
async function contents(directory: string) {
  return Object.fromEntries(await Promise.all((await readdir(directory)).sort()
    .map(async name => [name, await readFile(join(directory, name), "utf8")])));
}

test("a lost durable submission: the documented wiring keeps the signed transaction and the next swap runs on a new journal", async t => {
  const h = referenceHarness();
  const policy = { maxOperations: 5, inputBudgets: { [h.operation.tokenInMint]: "5000000" } };
  const { directory } = await journalFor(t, policy), { actor: _, ...operation } = h.operation;
  const wire = await documentedWiring();
  // The page's function selects its own transports. Route the global fetch of this test to the synthetic services.
  const original = globalThis.fetch, now = Date.now;
  t.after(() => { globalThis.fetch = original; Date.now = now; });
  Date.now = h.getNow;
  globalThis.fetch = ((url: string, init: RequestInit) =>
    url.startsWith("https://solana.") ? h.rpcTransport(url, init) : h.apiTransport(url, init)) as typeof fetch;
  const start = () => wire({ profile: h.profile, apiCredential: () => "synthetic-api-credential", rpcEndpoint: "https://solana.synthetic.invalid/",
    rpcCredential: () => "synthetic-rpc-credential", wallet: h.wallet });

  h.faults.dropSubmit = true;
  const lost = await start().bot(await FileJournal.create(directory, policy), operation);
  assert.equal(lost.state, "AMBIGUOUS");
  h.faults.dropSubmit = false;

  // Restart: nothing below uses an object from the first run.
  const journal = await FileJournal.create(directory, policy);
  const { events } = await journal.read(operation.operationKey);
  const signed = events.find(event => event.stage === "SIGNED")!;
  const saved = (await journal.readRecovery(operation.operationKey)).signed as
    { transaction: string; build: { lastValidBlockHeight: number } } | undefined;
  assert.ok(saved, "the journal must keep the signed transaction");
  assert.equal(hashBytes(Buffer.from(saved.transaction, "base64")), signed.transactionHash);

  // The original directory stays closed to any other swap.
  const next = { ...operation, operationKey: "synthetic-operation-two" };
  await assert.rejects(abandonOperation(journal, operation.operationKey), /SIGNED_OPERATION_RECONCILE/);
  await assert.rejects(start().bot(journal, next), /UNRESOLVED_OPERATION_RECONCILE/);

  // Documented procedure: finalized expiry and an absent signature first, then a new directory and a new key.
  const candidate: UnsentExpiryCandidate = { txid: signed.playerSignature!, playerPublicKey: signed.playerPublicKey!,
    messageHash: signed.messageHash!, transactionHash: signed.transactionHash! };
  const target = { genesisHash: signed.genesisHash!, origin: h.profile.apiOrigin };
  const input = { transaction: saved.transaction, lastValidBlockHeight: saved.build.lastValidBlockHeight };
  h.controls.finalMissing = true;
  assert.equal((await h.suite.verifyUnsentExpiry(candidate, target, input)).status, "unknown");
  h.setBlockHeight(1001); h.controls.blockhashValid = false;
  assert.equal((await h.suite.verifyUnsentExpiry(candidate, target, input)).status, "expired");
  h.setBlockHeight(500); h.controls.blockhashValid = true; h.controls.finalMissing = false;

  const before = await contents(directory);
  const { directory: fresh } = await journalFor(t, policy);
  const operator = start(), freshJournal = await FileJournal.create(fresh, policy);
  h.quoteWire.intentId = h.quote.intentId = syntheticId(12);
  assert.equal((await operator.bot(freshJournal, next)).state, "SUBMITTED");
  assert.equal(await operator.finalize(freshJournal, next.operationKey), "confirmed");
  assert.deepEqual(await contents(directory), before, "the old journal is evidence and stays untouched");
});
