import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { inspect } from "node:util";
import { runTradingBot } from "../src/operators.ts";
import { createReferenceAdapters } from "../src/reference.ts";
import { RpcError, SolanaRpcReader, type ReadMethod } from "../src/rpc.ts";
import { journalFor } from "./connected-harness.ts";
import { referenceHarness } from "./reference-harness.ts";

const secret = "synthetic-rpc-key-0123456789";
const endpoint = `https://devnet.rpc.synthetic.invalid/?api-key=${secret}`;
const answer = (init: RequestInit, change: object = {}) => new Response(
  JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(String(init.body)).id, result: "ok", ...change }),
  { headers: { "content-type": "application/json" } });

test("an RPC endpoint with its key in the query is called as given and exposes only its origin", async () => {
  const urls: string[] = [];
  const rpc = new SolanaRpcReader({ endpoint, transport: async (url, init) => { urls.push(url); return answer(init); } });
  assert.equal(await rpc.call("getGenesisHash", []), "ok");
  assert.deepEqual(urls, [endpoint]);
  assert.equal(rpc.origin, "https://devnet.rpc.synthetic.invalid");
  for (const view of [JSON.stringify(rpc), inspect(rpc, { depth: 9, showHidden: true })]) assert.equal(view.includes(secret), false);
});

test("a key in the RPC query appears in no error", async () => {
  const redirected = (init: RequestInit) => Object.defineProperty(answer(init), "url", { value: `https://other.synthetic.invalid/?api-key=${secret}` });
  const failures: Array<(init: RequestInit) => Response> = [
    () => { throw new Error(`connect failed for ${endpoint}`); },
    () => new Response(`bad key ${secret}`, { status: 401 }),
    () => new Response(`{"error":"${secret}"`, { headers: { "content-type": "application/json" } }),
    init => answer(init, { error: { message: endpoint } }),
    redirected,
  ];
  for (const fail of failures) {
    const rpc = new SolanaRpcReader({ endpoint, transport: async (_, init) => fail(init) });
    await assert.rejects(rpc.call("getGenesisHash", []), error => {
      assert.ok(error instanceof RpcError);
      assert.equal(error.cause, undefined);
      assert.equal((inspect(error, { depth: 9, showHidden: true }) + error.stack).includes(secret), false);
      return true;
    });
  }
  for (const refused of [`http://rpc.synthetic.invalid/?api-key=${secret}`, `https://user:${secret}@rpc.synthetic.invalid/`,
    `https://rpc.synthetic.invalid/#${secret}`, `not a url ${secret}`]) {
    assert.throws(() => new SolanaRpcReader({ endpoint: refused }), error =>
      error instanceof RpcError && error.code === "INVALID_RPC_ENDPOINT" && !inspect(error, { showHidden: true }).includes(secret));
  }
});

test("a key in the RPC query appears in no journal file or operation result", async t => {
  const h = referenceHarness();
  const { directory, journal } = await journalFor(t);
  let broken = false;
  const rpc = new SolanaRpcReader({ endpoint, transport: async (url, init) => {
    if (broken) throw new Error(`connect failed for ${url}`);
    const { method, params } = JSON.parse(String(init.body)) as { method: ReadMethod; params: unknown[] };
    return answer(init, { result: await h.rawRpc(method, params) });
  } });
  const suite = createReferenceAdapters({ profile: h.profile, client: h.client, rpc, wallet: h.wallet, clock: h.getNow });
  const ports = { ...suite.ports, recovery: suite.recovery, build: async (...args: Parameters<typeof suite.ports.build>) => {
    const built = await suite.ports.build(...args);
    broken = true;
    return built;
  } };
  const { actor: _, ...operation } = h.operation;
  const result = await runTradingBot({ client: h.client, journal, operation, ports, clock: h.getNow });
  assert.deepEqual([result.state, result.reason], ["AMBIGUOUS", "RPC_READ_FAILED"]);
  const files = await readdir(directory);
  assert.ok(files.length > 1);
  for (const name of files) assert.equal((await readFile(join(directory, name), "utf8")).includes(secret), false);
  assert.equal(JSON.stringify(result).includes(secret), false);
});
