import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { AudaceFiClient, type FetchPort } from "../src/client.ts";
import { createRankedSignalGateway, SOLANA_DEVNET_GENESIS, type RankedSignalOperator, type RankedSignalSetup } from "../src/ranked-signal.ts";
import { associatedAddress } from "../src/solana.ts";
import { asset, journalFor, syntheticId } from "./connected-harness.ts";
import { referenceHarness } from "./reference-harness.ts";

export const buy = { amountInRaw: "1000000", amountOutRaw: "499000", feeRaw: "2000" };
export const sell = { amountInRaw: "499000", amountOutRaw: "996004", feeRaw: "1996" };
// Independent vectors at a price of 2 USDC. The exit fee is deducted from gross proceeds.
export const buy10 = { amountInRaw: "1000000", amountOutRaw: "499500", feeRaw: "1000" };
export const sell10 = { amountInRaw: "499500", amountOutRaw: "998001", feeRaw: "999" };
export const postLifecycle = ["swap-intents", "quote", "signature", "submit-durable", "result"];

export async function rankedFixture(owner: TestContext | string, recoveryExit?: RankedSignalSetup["pair"]["recoveryExit"], category?: RankedSignalSetup["category"],
  feeBps: 10 | 20 = 20, actor: RankedSignalSetup["actor"] = "trading_bot") {
  const h = referenceHarness("buy", actor, "root", category);
  h.profile.singleSwapFeeBps = feeBps;
  const entryFill = feeBps === 10 ? buy10 : buy;
  const exitFill = feeBps === 10 ? sell10 : sell;
  const now = Date.now();
  h.setNow(now);
  Object.assign(h.state.season.active, {
    startsAt: new Date(now - 60_000).toISOString(), endsAt: new Date(now + 600_000).toISOString(),
  });
  h.state.asOf = new Date(now).toISOString();
  h.quoteWire.expiresAt = new Date(now + 60_000).toISOString();
  const profile = {
    ...h.profile,
    apiOrigin: "https://audacefi-ranked-validation.invalid",
    expectedGenesis: SOLANA_DEVNET_GENESIS,
    singleSwapFeeBps: feeBps,
    apiApproval: { ...h.profile.apiApproval, validFromMs: now - 60_000, expiresAtMs: now + 600_000 },
  };
  h.controls.rpcGenesis = profile.expectedGenesis;
  h.allowlist.tokens[0].symbol = "USDC";
  h.allowlist.tokens[1].symbol = "TEST";
  const playerPublicKey = h.operation.playerPublicKey;
  h.putToken(playerPublicKey, asset(3), 5_000_000n);
  h.putToken(playerPublicKey, asset(4), 0n);

  const fills = new Map<string, typeof buy>();
  const results = new Map<string, "confirmed" | "failed">();
  const created = new Map<string, string>();
  const writes: { path: string; body: Record<string, unknown> }[] = [];
  const controls = {
    wrongFee: false, proofPending: false, loseResultResponse: false, preflights: 0,
    stateFailure: false, resultStatusOverride: undefined as "confirmed" | "failed" | null | undefined,
    omitResultStatus: false, loseBeforeResult: false, loseCreate: undefined as "before" | "after" | undefined,
    loseSignature: undefined as "before" | "after" | undefined, omitIntentBinding: false, loseDurable: false,
  };
  const transport: FetchPort = async (url, init) => {
    const target = new URL(url);
    const method = init.method!;
    assert.equal(target.origin, profile.apiOrigin);
    const body = method === "POST" ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
    if (body) writes.push({ path: target.pathname, body });
    if (target.pathname === "/v1/me/state" && controls.stateFailure) return new Response(null, { status: 503 });
    if (target.pathname === "/v1/me/allowlist") {
      assert.equal(target.searchParams.get("category"), (category ?? "crypto-bro").replace("-", "_"));
      h.calls.push({ path: target.pathname, method, body: null });
      return Response.json(h.allowlist);
    }
    if (target.pathname.endsWith("/quote")) {
      const body = JSON.parse(String(init.body));
      assert.equal(body.amountInRaw, h.quoteWire.amountInRaw);
      h.calls.push({ path: target.pathname, method, body });
      return Response.json(h.quoteWire);
    }
    if (target.pathname === "/v1/swap-intents") {
      if (controls.loseCreate === "before") throw new Error("SYNTHETIC_CREATE_LOST");
      const { inputBinding, ...original } = body!;
      const key = String(original.idempotencyKey);
      const serialized = JSON.stringify(original);
      const replayed = created.has(key);
      if (replayed && created.get(key) !== serialized) return new Response(null, { status: 409 });
      created.set(key, serialized);
      const response = await h.transport(url, init);
      if (controls.loseCreate === "after") throw new Error("SYNTHETIC_CREATE_RESPONSE_LOST");
      return Response.json({ ...await response.json(), replayed, ...(!controls.omitIntentBinding && inputBinding ? { inputBinding } : {}) });
    }
    if (target.pathname.endsWith("/signature") && controls.loseSignature === "before") throw new Error("SYNTHETIC_SIGNATURE_LOST");
    if (target.pathname.endsWith("/submit-durable") && controls.loseDurable) throw new Error("SYNTHETIC_DURABLE_LOST");
    if (target.pathname.endsWith("/result") && controls.loseBeforeResult) throw new Error("SYNTHETIC_RESULT_LOST");
    const response = await h.transport(url, init);
    if (target.pathname.endsWith("/signature") && controls.loseSignature === "after") throw new Error("SYNTHETIC_SIGNATURE_RESPONSE_LOST");
    if (target.pathname.endsWith("/submission") && response.ok) {
      if (controls.omitResultStatus) return response;
      const intentId = target.pathname.split("/").at(-2)!;
      const resultStatus = controls.resultStatusOverride === undefined ? results.get(intentId) ?? null : controls.resultStatusOverride;
      return Response.json({ ...await response.json(), resultStatus });
    }
    if (target.pathname.endsWith("/result")) {
      const intentId = target.pathname.split("/").at(-2)!;
      const status = body?.status;
      assert.ok(status === "confirmed" || status === "failed");
      assert.ok(!results.has(intentId));
      results.set(intentId, status);
      if (status === "confirmed") {
        const isBuy = h.quoteWire.direction === "buy";
        fills.set(intentId, isBuy ? entryFill : exitFill);
        h.putToken(playerPublicKey, asset(3), isBuy ? 4_000_000n : 4_000_000n + BigInt(exitFill.amountOutRaw));
        h.putToken(playerPublicKey, asset(4), isBuy ? BigInt(entryFill.amountOutRaw) : 0n);
      }
      if (controls.loseResultResponse) throw new Error("SYNTHETIC_RESULT_RESPONSE_LOST");
    }
    return response;
  };
  const exitAttempts = 2 + (recoveryExit?.attempts ?? 0);
  const journalPolicy = { maxOperations: 1 + exitAttempts, inputBudgets: { [asset(1)]: "1000000", [asset(2)]: String(499500 * exitAttempts) } };
  const directory = typeof owner === "string" ? owner : (await journalFor(owner, journalPolicy)).directory;
  const setup: RankedSignalSetup = {
    client: new AudaceFiClient({
      origin: profile.apiOrigin, credential: () => "synthetic-api-credential", writes: "explicitly-authorized", transport,
    }),
    rpc: h.rpc,
    wallet: h.wallet,
    profile,
    journalDirectory: directory,
    journalPolicy,
    actor,
    ...(category ? { category } : {}),
    accountId: syntheticId(20),
    seasonId: h.operation.seasonId,
    playerPublicKey,
    source: "synthetic-python",
    pair: { symbol: "TEST", assetMint: asset(2), maxEntryBps: 2000, maxPositionRaw: "499500", exitAttempts: 2, minimumFlatOutRaw: "990000",
      ...(recoveryExit ? { recoveryExit } : {}) },
    assertValidationTarget: async () => { controls.preflights++; },
    readEvidence: async (request) => {
      assert.equal(request.category, category ?? "crypto-bro");
      if (controls.proofPending) return null;
      const fill = fills.get(request.intentId);
      assert.ok(fill);
      const signature = h.calls.find(c => c.path === `/v1/swap-intents/${request.intentId}/signature`);
      assert.equal(signature?.body.signature, request.txid);
      return {
        trade: { ...request, ...fill, feeRaw: controls.wrongFee ? (feeBps === 10 ? "2000" : "1000") : fill.feeRaw },
        leaderboard: {
          seasonId: request.seasonId, accountId: request.accountId, category: request.category,
          division: "B", rank: 3, asOf: new Date(now).toISOString(),
          includedIntentId: request.intentId, includedTxid: request.txid,
        },
      };
    },
  };
  const open = () => createRankedSignalGateway(setup);
  const signal = (side: "long" | "flat", sequence: number, id = `ranked-${side}-${sequence}`, symbol = "TEST") => JSON.stringify({
    id, sequence, symbol, side, targetBps: side === "long" ? 2000 : 0, expiresAtMs: now + 30_000,
  });
  const prepareSell = (intentNumber = 7) => {
    h.quote.intentId = syntheticId(intentNumber);
    Object.assign(h.quoteWire, { intentId: h.quote.intentId, quoteId: syntheticId(intentNumber + 1), direction: "sell", amountInRaw: exitFill.amountInRaw });
  };
  const posts = () => h.calls.filter(c => c.method === "POST").map(c => c.path.split("/").at(-1));
  const holdings = () => [asset(3), asset(4)].map(mint => {
    const token = h.accounts.get(associatedAddress(playerPublicKey, mint));
    return Buffer.from(token.data[0], "base64").readBigUInt64LE(64);
  });
  return { h, setup, open, controls, signal, prepareSell, posts, holdings, transport, writes };
}

/** Run the built CLI against the same in-memory transports as the gateway tests. */
export async function offlineRankedOperator(
  directory: string, category: NonNullable<RankedSignalSetup["category"]>, actor: RankedSignalSetup["actor"], feeBps: 10 | 20,
): Promise<RankedSignalOperator> {
  const { h, setup, prepareSell, holdings, posts, writes } =
    await rankedFixture(join(directory, "journal"), undefined, category, feeBps, actor);
  const [entry, exit] = feeBps === 10 ? [buy10, sell10] as const : [buy, sell] as const;
  const intents: string[] = [];
  return {
    ...setup,
    readEvidence: async request => {
      assert.equal(request.actor, actor);
      assert.equal(request.category, category);
      const evidence = await setup.readEvidence(request);
      assert.ok(evidence);
      const { amountInRaw, amountOutRaw, feeRaw } = evidence.trade;
      assert.deepEqual({ amountInRaw, amountOutRaw, feeRaw }, intents.length === 0 ? entry : exit);
      intents.push(request.intentId);
      if (intents.length === 1) {
        assert.deepEqual(holdings(), [4_000_000n, BigInt(entry.amountOutRaw)]);
        prepareSell();
      }
      return evidence;
    },
    close: async () => {
      assert.equal(intents.length, 2);
      assert.notEqual(intents[0], intents[1]);
      assert.deepEqual(posts(), [...postLifecycle, ...postLifecycle]);
      assert.deepEqual(writes.map(({ path }) => path), intents.flatMap(id => [
        "/v1/swap-intents", ...postLifecycle.slice(1).map(step => `/v1/swap-intents/${id}/${step}`),
      ]));
      assert.equal(h.counts().walletCalls, 2);
      assert.deepEqual(holdings(), [4_000_000n + BigInt(exit.amountOutRaw), 0n]);
      // The parent also checks that the CLI actually ran this hook.
      await writeFile(join(directory, "verified"), "", { flag: "wx" });
    },
  };
}
