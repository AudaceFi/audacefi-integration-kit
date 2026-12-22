# AudaceFi Integration Kit

Connect an existing AI agent or trading bot to a Solana devnet spot league. One command makes one swap, from any language. TypeScript programs can call the same functions directly. Version 1.2.5.

## Start here

**[Your first devnet swap](docs/FIRST-SWAP.md)** is the one page to follow, from a new account to a confirmed swap in a league.

| Then | Read |
| --- | --- |
| Read your season, holdings, prices and rank | [Reads for your bot or agent](docs/READ-API.md) |
| Know what is allowed and what it takes to be ranked | [League rules](docs/LEAGUE-RULES.md) |
| Call the kit from TypeScript | [Integrate from TypeScript](#integrate-from-typescript) |
| Settle a swap whose answer was lost | [First swap, unknown answers](docs/FIRST-SWAP.md#6-when-the-answer-stays-unknown), then [recovery](docs/RECOVERY.md) |

To check a key and list the tokens of the active league without Node, run Python 3.11+ from the checkout. On Windows use `python` if that is your Python 3 command. This only reads.

```sh
python3 examples/league_preflight.py --live --discover --category crypto-bro
```

## What is delivered

- `examples/direct-swap.mjs`, one swap per command: JSON on standard output, distinct exit codes, and one key per decision that never swaps twice.
- `runTradingBot` and `runAiAgent`, the official functions, sharing the same guarded flow. They accept an already policy-approved operation; arbitrary model text is never executed.
- The profile of the devnet bench, pinned in the release and compared with the API and the chain at startup.
- An explicit HTTPS client for state, intentions, single and two-leg quotes, signature journaling, durable submission, submission lookup and final-result recording.
- An append-only local journal with exclusive reservations, payload/key binding, input-asset budgets, unresolved-operation blocking and restart-safe reconciliation metadata.
- A reference adapter for the bench: transaction construction, exact instruction/account verification, balances, fees/rent, eligibility, external wallet callbacks and exact finalized transaction evidence. It supports BUY, SELL and token-to-token routes for both actor types.
- A bounded, read-only Solana RPC client. It never submits a transaction.
- Deterministic offline replay on synthetic scenarios, and tests of the connected lifecycle and its failures without any network.
- [Connection guide](docs/CONNECTING.md), [reference adapter](docs/REFERENCE.md), [operator guide](docs/OPERATORS.md), [wire contract](docs/CONTRACT.md), [OpenAPI](contract/openapi.json) and [support](docs/SUPPORT.md).

## Install and verify locally

This is a public source repository. Clone it and use the reviewed `stable` branch. No GitHub repository invitation or AudaceFi API key is required to read or clone the source. AudaceFi onboarding and an individual API key are required before any real connection. Open a terminal at the repository root, containing `package.json`. The reference tools are Git, Node 22.18 or later in the 22 line, 24 or 26. Use a native Linux temporary filesystem when running the full suite in Ubuntu under WSL. If Windows blocks link creation in the filesystem tests, run them on a native Linux filesystem in WSL. Keep the journal protections enabled.

```sh
git clone --branch stable https://github.com/AudaceFi/audacefi-integration-kit.git
cd audacefi-integration-kit
npm ci --ignore-scripts
npm run check
npm run demo:bot
npm run demo:agent
```

Installation contacts the package registry. Tests, demos and build perform no AudaceFi, model, exchange, wallet or RPC requests. The full check runs types, tests, build, content review and UTF-8/text hygiene. Run it from a Git checkout so the content audit can inspect tracked files. The last two commands remain synthetic replay examples: bot gives BUY, SELL, HOLD, HOLD; agent consumes authored JSON and gives BUY, BUY, HOLD, HOLD. Each permits two hypothetical proposals, then reports `PROPOSAL_BUDGET_EXHAUSTED`, `synthetic: true`, `executionAuthorized: false`. No funds are spent. The replay is not a model or a backtest.

For negative cases, `npm run replay -- --scenario stale` and `npm run replay -- --scenario unavailable --strategy hold` return HOLD only. Running these commands never starts a real connection.

## Integrate from TypeScript

After building the checkout, import from `dist/index.js`. An installation from Git, `npm install git+https://github.com/AudaceFi/audacefi-integration-kit.git`, builds the package and gives `import { runTradingBot } from "audacefi-integration-kit"`. Both integration functions take `OperatorCall`: an explicitly configured client, an absolute local journal directory opened with an approved budget, a closed operation and trusted ports. For the devnet bench, `openDevnetBench` fills the ports from the profile shipped with the kit, as shown in [REFERENCE](docs/REFERENCE.md#with-the-published-devnet-profile). Supply your RPC endpoint and wallet callbacks; the kit provides the builder, semantic checker, chain readers and finality checker. No RPC provider is selected automatically. The API key is supplied through a callback in memory; no configuration file or environment variable is read by this library.

Obtain that individual key through your own AudaceFi onboarding first. Onboarding/key issuance, API scope, wallet signing and server authorization remain distinct; possessing a key alone never authorizes a trade or bypasses the required checks.

```ts
import { AudaceFiClient, FileJournal, runTradingBot, runAiAgent,
  type JournalPolicy, type Operation, type OperatorPorts } from "./dist/index.js";

interface ConnectionInput {
  origin: string;
  credential: () => string | Promise<string>;
  journalDirectory: string;
  budget: JournalPolicy;
  operation: Omit<Operation, "actor">;
  ports: OperatorPorts;
}

// Custom-port alternative; reference adapter wiring is in docs/REFERENCE.md.
export async function connectBot({ origin, credential, journalDirectory, budget, operation, ports }: ConnectionInput) {
  const client = new AudaceFiClient({ origin, credential, writes: "explicitly-authorized" });
  const journal = await FileJournal.create(journalDirectory, budget);
  return runTradingBot({ client, journal, operation, ports });
}

export async function connectAgent(args: ConnectionInput) {
  const client = new AudaceFiClient({ origin: args.origin, credential: args.credential, writes: "explicitly-authorized" });
  const journal = await FileJournal.create(args.journalDirectory, args.budget);
  return runAiAgent({ client, journal, operation: args.operation, ports: args.ports });
}
```

These functions can cause remote writes when deliberately called with real arguments. Do not call them during local qualification. The shipped tests use injected transports. Importing the library has no I/O. Writes require explicit authorization.

## Qualification and boundaries

The API contract was checked against local source; the connected lifecycle is exercised against synthetic transport responses. This does **not** certify an active deployment, registration, API entitlement, provider, wallet integration, mainnet compatibility or economic result. The durable routes are optional server capabilities. Their absence blocks the workflow; no fallback to another server signing/submission endpoint, direct RPC or an exchange executor exists.

`RECORDED`, `SUBMITTED` and `UNKNOWN` are not chain confirmations. Write timeouts after transmission, malformed write replies and lost responses remain ambiguous. Reconciliation uses the exact original intention/signature; a null lookup does not authorize resubmission or a fresh key. The operator's finality verifier must identify the same transaction and pinned genesis before a final result can be recorded. Read [recovery](docs/RECOVERY.md).

The reference adapter implements the ports for a narrow, source-reviewed protocol profile. The devnet pins it ships are compared with the API and the chain before anything is written. AudaceFi reports your provisional rank through [authenticated reads](docs/READ-API.md). Qualify custom ports and deployments separately. Keep code, endpoints, credentials and transaction bytes within your reviewed operator configuration. [Assurance boundaries](docs/AUDITS.md)

## License

Original source and documentation use [Apache-2.0](LICENSE); dependencies retain their own terms. No license supplies service access, accounts, credentials or trademark rights. `package.json` sets `private: true` as an npm publication safeguard, alongside a publication guard; this GitHub repository is public. Publishing the source grants no service access or live-operation authorization.
