import type { AudaceFiClient } from "./client.ts";
import { SOLANA_DEVNET_GENESIS } from "./contract.ts";
import { benchAddresses, type BenchProfile } from "./bench.ts";
import { createReferenceAdapters, type WalletPort } from "./reference.ts";
import type { OperatorPorts } from "./operation.ts";
import type { RpcPort } from "./rpc.ts";

/** The only place in the code that names the API address. It has answered since 2026-12-23. Null would mean "not published". */
export const DEVNET_API_ORIGIN: string | null = "https://api-sandbox.audacefi.app";

/** Public facts about one devnet deployment, pinned by a kit release and never read from an API answer. */
export interface DevnetRelease extends Omit<BenchProfile, "apiOrigin" | "apiBasePath" | "mappings" | "singleSwapFeeBps"> {
  apiOrigin: string | null;
  usdcDevnet: string;
  singleSwapFeeBps: 10 | 20;
}

/** Read from finalized devnet accounts on 2026-12-22. A program upgrade or the end of the window needs a new kit release. */
export const DEVNET_RELEASE: Readonly<DevnetRelease> = Object.freeze({
  apiOrigin: DEVNET_API_ORIGIN,
  expectedGenesis: SOLANA_DEVNET_GENESIS,
  programId: "5VHyUtobwi2gcBbYQCfwQnguhpnVYPyWQdKuuKmDQKzp",
  programData: "CjiQe8dV8xUgxRm6MPCuvmQdYQTtugvRTDR4LhVRpdCj",
  programDataSha256: "321fc0efa1b7329b84da3613c82fef0d0d68e621c177084f5bbb23be79aa25a5",
  admin: "DiMwgbncNbPKAznQrQ24Dk6TB97NWatetRG3Ptfx7Psk",
  poster: "DiMwgbncNbPKAznQrQ24Dk6TB97NWatetRG3Ptfx7Psk",
  freshnessSeconds: 900,
  usdcMainnet: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  usdcDevnet: "8A9jMdDSEmwJAt9txnm1zCJM5qiprKVDRDHAmCWcSB4y",
  singleSwapFeeBps: 10,
  apiApproval: Object.freeze({
    protocol: "audacefi.bench.submission.v1" as const,
    validFromMs: Date.UTC(2026, 11, 22),
    expiresAtMs: Date.UTC(2027, 2, 22),
  }),
});

export interface DevnetBenchOptions {
  client: AudaceFiClient;
  rpc: RpcPort;
  wallet: WalletPort;
  /** Mainnet mints this run may trade. Only these and USDC are loaded: a profile holds at most 64 tokens. */
  tokens: readonly string[];
  clock?: () => number;
  /** The pins of this kit release by default. Never build this from an API answer. */
  release?: Readonly<DevnetRelease>;
}

/** Compare the published pins with the API and with the chain, then return ready adapters. Reads only: nothing is written or signed. */
export async function openDevnetBench(options: DevnetBenchOptions) {
  const { client, rpc, wallet, clock } = options, release = options.release ?? DEVNET_RELEASE;
  const { apiOrigin, usdcDevnet, ...pins } = release;
  if (apiOrigin === null) throw new Error("API_ADDRESS_NOT_PUBLISHED");
  if (client.origin !== apiOrigin || client.apiBasePath !== "") throw new Error("API_ORIGIN_MISMATCH");
  const usdc = { mainnet: pins.usdcMainnet, devnet: usdcDevnet, decimals: 6 };
  const profile: BenchProfile = { ...pins, apiOrigin, mappings: [usdc] };
  const expected = benchAddresses(profile), served = await client.readBench();
  if (served.programId !== pins.programId || served.configPda !== expected.config.address || served.vaultAuthority !== expected.vault.address ||
      served.feeAuthority !== expected.fee.address || served.poster !== pins.poster || served.freshnessSeconds !== pins.freshnessSeconds ||
      served.usdcMintMainnet !== pins.usdcMainnet || served.usdcMintDevnet !== usdcDevnet) throw new Error("DEVNET_PROFILE_API_MISMATCH");
  for (const token of new Set(options.tokens)) {
    if (token === pins.usdcMainnet) continue;
    const [found, other] = served.mints.filter(entry => entry.mintMainnet === token);
    if (!found || other) throw new Error("TOKEN_NOT_ON_BENCH");
    profile.mappings.push({ mainnet: token, devnet: found.mintDevnet, decimals: found.decimals });
  }
  const reference = createReferenceAdapters({ profile, client, rpc, wallet, ...(clock ? { clock } : {}) });
  // Genesis, program bytes, admin, poster, freshness and token decimals, on the operator's own RPC.
  await reference.ports.verifyTarget();
  // `recovery` keeps the signed transaction in the journal, which a lost send needs.
  const ports: OperatorPorts = { ...reference.ports, recovery: reference.recovery };
  return { profile, adapters: { ...reference, ports } };
}
