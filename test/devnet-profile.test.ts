import assert from "node:assert/strict";
import { test } from "node:test";
import { AudaceFiClient, ClientError } from "../src/client.ts";
import { SOLANA_DEVNET_GENESIS } from "../src/contract.ts";
import { DEVNET_API_ORIGIN, DEVNET_RELEASE, openDevnetBench } from "../src/devnet-profile.ts";
import { runTradingBot } from "../src/operators.ts";
import { decode58, isCurvePoint } from "../src/solana.ts";
import { asset, clock, journalFor } from "./connected-harness.ts";
import { benchHarness } from "./bench-harness.ts";

const DAY = 86_400_000;

test("the published devnet pins are complete, well formed and dated", () => {
  assert.equal(DEVNET_RELEASE.apiOrigin, DEVNET_API_ORIGIN);
  // A bare HTTPS origin of AudaceFi's own domain: the client refuses to write through anything else.
  assert.match(DEVNET_API_ORIGIN ?? "", /^https:\/\/[a-z-]+\.audacefi\.app$/);
  assert.equal(new AudaceFiClient({ origin: DEVNET_API_ORIGIN!, credential: () => "unused", writes: "explicitly-authorized" }).origin, DEVNET_API_ORIGIN);
  assert.equal(DEVNET_RELEASE.expectedGenesis, SOLANA_DEVNET_GENESIS);
  for (const key of ["programId", "programData", "admin", "poster", "usdcMainnet", "usdcDevnet"] as const) decode58(DEVNET_RELEASE[key], 32);
  assert.ok(isCurvePoint(decode58(DEVNET_RELEASE.poster, 32)));
  assert.match(DEVNET_RELEASE.programDataSha256, /^[0-9a-f]{64}$/);
  assert.equal(DEVNET_RELEASE.singleSwapFeeBps, 10);
  const { validFromMs, expiresAtMs } = DEVNET_RELEASE.apiApproval;
  assert.equal(expiresAtMs - validFromMs, 90 * DAY);
  assert.ok(Object.isFrozen(DEVNET_RELEASE) && Object.isFrozen(DEVNET_RELEASE.apiApproval));
});

test("an unpublished API address stops by name before any read", async () => {
  const h = benchHarness();
  await assert.rejects(openDevnetBench({ ...h.input, release: { ...h.release, apiOrigin: null } }), /^Error: API_ADDRESS_NOT_PUBLISHED$/);
  assert.equal(h.counts().api + h.benchReads() + h.counts().rpc, 0);
});

test("the operator supplies no profile value: only the traded tokens are loaded and a swap reaches finality", async t => {
  const h = benchHarness();
  // The bench serves more tokens than a profile accepts.
  assert.ok(h.bench.mints.length > 64);
  const { profile, adapters } = await openDevnetBench(h.input);
  assert.deepEqual(profile.mappings.map(m => m.mainnet), [asset(1), asset(2)]);
  assert.equal(h.calls.filter(call => call.method === "POST").length, 0);
  const { journal } = await journalFor(t), { actor: _, ...operation } = h.operation;
  const result = await runTradingBot({ client: h.client, journal, operation, ports: adapters.ports, clock: h.getNow });
  assert.equal(result.state, "SUBMITTED");
  assert.ok((await journal.readRecovery(operation.operationKey)).signed, "the signed transaction is kept by default");
});

for (const [field, value] of [
  ["programId", asset(60)], ["configPda", asset(60)], ["vaultAuthority", asset(60)], ["feeAuthority", asset(60)],
  ["poster", asset(60)], ["freshnessSeconds", 901], ["usdcMintMainnet", asset(60)], ["usdcMintDevnet", asset(60)],
] as const) {
  test(`an API that serves another ${field} is refused before any chain read or write`, async () => {
    const h = benchHarness();
    Object.assign(h.bench, { [field]: value });
    await assert.rejects(openDevnetBench(h.input), /DEVNET_PROFILE_API_MISMATCH/);
    assert.equal(h.counts().rpc, 0);
    assert.equal(h.calls.filter(call => call.method === "POST").length, 0);
  });
}

for (const [name, change, code] of [
  ["genesis", (h: ReturnType<typeof benchHarness>) => { h.controls.rpcGenesis = asset(61); }, /GENESIS_MISMATCH/],
  ["program data", h => { h.release.programDataSha256 = "0".repeat(64); }, /UNVERIFIED_PROGRAM_DEPLOYMENT/],
  ["admin", h => { h.release.admin = asset(61); }, /UNVERIFIED_BENCH_CONFIG/],
  ["token decimals", h => { h.bench.mints.find(m => m.mintMainnet === asset(2))!.decimals = 7; }, /UNVERIFIED_MINT_DECIMALS/],
] as [string, (h: ReturnType<typeof benchHarness>) => void, RegExp][]) {
  test(`a chain that differs from the published ${name} is refused before any write`, async () => {
    const h = benchHarness();
    change(h);
    await assert.rejects(openDevnetBench(h.input), code);
    assert.equal(h.calls.filter(call => call.method === "POST").length, 0);
  });
}

test("a release past its window, an unknown token and an ambiguous mapping stop by name", async () => {
  const expired = benchHarness();
  expired.release.apiApproval = { ...expired.release.apiApproval, expiresAtMs: clock - 1, validFromMs: clock - DAY };
  await assert.rejects(openDevnetBench(expired.input), /API_DEPLOYMENT_APPROVAL_EXPIRED/);
  const unknown = benchHarness();
  await assert.rejects(openDevnetBench({ ...unknown.input, tokens: [asset(99)] }), /TOKEN_NOT_ON_BENCH/);
  const twice = benchHarness();
  twice.bench.mints.push({ mintMainnet: asset(2), mintDevnet: asset(62), decimals: 6 });
  await assert.rejects(openDevnetBench(twice.input), /TOKEN_NOT_ON_BENCH/);
});

test("a client of another origin cannot use the published profile", async () => {
  const h = benchHarness();
  await assert.rejects(openDevnetBench({ ...h.input, release: { ...h.release, apiOrigin: "https://other.synthetic.invalid" } }), /API_ORIGIN_MISMATCH/);
  assert.equal(h.benchReads(), 0);
});

test("the account and bench reads accept new fields and refuse a malformed answer", async () => {
  const h = benchHarness();
  assert.deepEqual(await h.client.readAccount(), { id: h.account.id, participantType: "trading_bot" });
  Object.assign(h.bench, { laterField: 1 });
  assert.equal("laterField" in await h.client.readBench(), false);
  Object.assign(h.bench, { mints: [{ mintMainnet: "not-a-key" }] });
  await assert.rejects(h.client.readBench(), (error: unknown) =>
    error instanceof ClientError && error.code === "INVALID_BENCH_RESPONSE" && !error.ambiguous);
});
