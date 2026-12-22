import { AudaceFiClient, type FetchPort } from "../src/client.ts";
import type { DevnetRelease } from "../src/devnet-profile.ts";
import { benchAddresses } from "../src/bench.ts";
import { asset, clock, syntheticId } from "./connected-harness.ts";
import { referenceHarness, type ReferenceKind } from "./reference-harness.ts";

/** The reference harness plus the two reads that let a published profile replace typed values. */
export function benchHarness(kind: ReferenceKind = "buy", actor: "ai_agent" | "trading_bot" = "trading_bot",
  category: "crypto-bro" | "degen" = "crypto-bro") {
  const h = referenceHarness(kind, actor, "root", category), { profile } = h, pdas = benchAddresses(profile);
  const release: DevnetRelease = {
    apiOrigin: profile.apiOrigin, expectedGenesis: profile.expectedGenesis, programId: profile.programId,
    programData: profile.programData, programDataSha256: profile.programDataSha256, admin: profile.admin, poster: profile.poster,
    freshnessSeconds: profile.freshnessSeconds, usdcMainnet: asset(1), usdcDevnet: asset(3), singleSwapFeeBps: 10,
    apiApproval: { protocol: "audacefi.bench.submission.v1", validFromMs: clock - 60_000, expiresAtMs: clock + 600_000 },
  };
  const bench = {
    cluster: "https://not-used.synthetic.invalid", programId: profile.programId, configPda: pdas.config.address,
    vaultAuthority: pdas.vault.address, feeAuthority: pdas.fee.address, poster: profile.poster,
    freshnessSeconds: profile.freshnessSeconds, usdcMintMainnet: asset(1), usdcMintDevnet: asset(3),
    mints: [
      ...profile.mappings.map(m => ({ mintMainnet: m.mainnet, mintDevnet: m.devnet, decimals: m.decimals })),
      ...Array.from({ length: 70 }, (_, i) => ({ mintMainnet: asset(100 + i), mintDevnet: asset(180 + i), decimals: 6 })),
    ],
  };
  const account = { id: syntheticId(20), participantType: actor as string, status: "active" };
  let benchReads = 0;
  const transport: FetchPort = async (url, init) => {
    const { pathname } = new URL(url);
    const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
    if (pathname === "/v1/me") return json({ account });
    if (pathname === "/v1/devnet/bench") { benchReads++; return json(bench); }
    return h.apiTransport(url, init);
  };
  const client = new AudaceFiClient({ origin: profile.apiOrigin, credential: () => "synthetic-api-credential", transport, writes: "explicitly-authorized" });
  const input = { client, rpc: h.rpc, wallet: h.wallet, tokens: [h.operation.tokenInMint, h.operation.tokenOutMint], clock: h.getNow, release };
  return { ...h, client, transport, release, bench, account, input, benchReads: () => benchReads };
}
