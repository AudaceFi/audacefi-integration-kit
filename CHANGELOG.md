# Changelog

## Unreleased

- Add [your first devnet swap](docs/FIRST-SWAP.md) and `examples/direct-swap.mjs`: one command per swap, JSON on standard output, distinct exit codes for confirmed, refused, unknown and failed on chain. The same command with the same key never makes a second swap. A key that AudaceFi already knows reads as unknown. Until AudaceFi has answered for a key, `next` keeps that key, so that following it never repeats a decision whose directory or answer was lost. An example signer reads a private local key file; the kit still never receives the key.
- `runTradingBot` and `runAiAgent` are the official way to trade. The ranked signal gateway (`signal:live`, `signal:http` and the signed approvals) is experimental and frozen.
- Ship the pins of the devnet bench with the kit. `openDevnetBench` compares them with the API and the chain before any write, and loads only the tokens you trade. The API address is `https://api-sandbox.audacefi.app`.
- Keep the signed transaction in the documented wiring, and document how to continue after a lost send.
- Accept RPC addresses that carry a provider key in the query. The key stays out of errors, journals and `origin`.
- Add [reads for your bot or agent](docs/READ-API.md) and the ranking conditions to the league rules. Add `readAccount` and `readBench` to the client.
- `AudaceFiClient.createIntent` returns a replayed intention with its current status, even when it is no longer `built`. It used to throw `INVALID_WRITE_RESPONSE`. `Intent.status` is now a `string`. If you call it directly, check `replayed` before you quote or sign. `runOperation`, `runTradingBot` and `runAiAgent` already stop there. A new intention that is not `built`, and an exact ranked replay, still throw.
- Support Node 22.18+, 24 and 26. Installing from Git now builds an importable package. Continuous integration covers the three versions, plus Windows and macOS.
- Guide bot and agent setup: league discovery in the Python preflight, clearer enrollment and funding steps, and validation of gateway receipts in Python.
- Let the ranked gateway use the verified spot fee, 10 or 20 basis points, instead of a fixed 20, and bind it to run scopes and receipts.

## 1.2.5

- Update the league guide for Season 4. The league wallet is valued as it is at the opening and closing snapshots. The USDC-only requirement, snapshot dust limits, and 0.1 native SOL ceiling have been removed. Open positions are allowed at both snapshots, and converting to USDC before a snapshot remains compliant.
- Document the rule of play. Every swap goes through AudaceFi, and outbound token transfers from the league wallet are prohibited. AudaceFi automatically disqualifies external swaps and outbound transfers above a small dust tolerance; smaller transfers are recorded.
- Document the price fallback for tokens held at a snapshot and how wallets with unavailable prices are handled.

## 1.2.4

- Document the HTTP 409 `CLOSE_UNSENT_PREDATES_DURABLE_RECORD` refusal for intents whose player signature the official API recorded before `2026-09-25T00:00Z`. Treat the outcome as unknown, reconcile it from the chain using the operation's own evidence, and escalate.
- Clarify that, for signatures recorded at or after the cutoff, `terminalUnsent` attests that no server-co-signed copy was recorded, broadcast or returned. Blockhash expiry still requires independent verification at finalized commitment.
- Remove the stale version reference from the support guide.

## 1.2.3

- Recover an expired, unacknowledged send in the original journal when the server returns matching `terminalUnsent` evidence and the original signed transaction is proven expired at finalized commitment. Recovery keeps the reservation counted and neither signs nor resends.
- Document owner-only closure through `POST /v1/swap-intents/{id}/close-unsent` using `execute` scope and the exact stored player signature. See the [recovery guide](docs/RECOVERY.md#obtain-a-terminal-no-send-attestation) for the `CLOSE_UNSENT_*` refusal codes.
- Keep the intent in `signed` before closing it. Posting `failed` through `/result` first makes it ineligible for attestation.
- The kit reads v1.2.2 journals. Do not run v1.2.2 against a journal that has recorded an attested `EXPIRED_UNSENT` event.

## 1.2.2

- Clarify Season 3 compatibility for the direct TypeScript client and the official signal gateway. Document session enrollment, initial funding, wallet errors, frozen allowlists, snapshot cutoffs, dust limits and separate wallets and journals for Crypto Bro and Degen.
- Support exact API amounts for signal entries and exits on assets with up to nine decimals, including small values that use exponent notation on the wire.
- Accept more Degen spot symbol aliases in TypeScript and Python while requiring unique allowlist matches and the approved asset mint.

## 1.2.1

- Add an English Degen and Crypto Bro league guide covering the competition objective, eligible spot assets, wallet enrollment, and opening and closing snapshots. Link to the official AudaceFi Rulebook.
- Add a read-only Python preflight that checks the active season, enrolled wallet, and configured USDC pair against the frozen allowlist. Hold the signal when the league context or pair cannot be verified.
- Link the guide and Python example directly from the README.

## 1.2.0

- Add Degen to the ranked spot signal adapter, with an operator template for one eligible spot pair and a Python validation guide.
- Bind the selected category to eligibility, swap intents, signed approvals, journal scope, and ranked receipts. Preserve Crypto Bro as the default and retain compatibility with existing Crypto Bro approvals and journals.
- Cover Degen long-to-flat execution and rejection of cross-category approvals, journals, and evidence in offline tests.

## 1.1.0

Season 1 spot signal adapter for external bots and agents.

- Add a Python and JSON Lines entry point for a dedicated ranked Crypto Bro validation deployment. The gateway requires a reviewed 20 bps spot program, a frozen allowlist, exact finalized fills and transaction-level leaderboard evidence.
- Persist signal IDs and sequence numbers across restarts. Reconcile a pending signal against its original submission and stop on an uncertain final-result write.
- Add an authenticated loopback HTTP receiver, a standard-library Python client and an account-scoped reader for exact ranked evidence on a qualified deployment.
- Add Python examples for translating explicitly mapped Alpaca, MetaTrader 5 and cTrader strategy positions into validation signals.
- Add an explicit official target option for the ranked CLI and loopback HTTP receiver. It checks the AudaceFi deployment profile, issuer trust information and signed approval, including current approval status before writes. Live activation awaits the separately qualified release package and issuance channel.
- Add the supervised `--recover-exit` command for a verified open position, subject to the configured recovery floor, remaining exit capacity and current approvals.
- Check that an account-scoped ranked receipt refers to the same finalized intent and transaction. AudaceFi reports the provisional rank and valuation time.
- Translate exact source instrument IDs from strategies such as futures, options and prediction markets into operator-approved spot signals using the Python client.
- Bind saved Python runs to the gateway and journal so a target change cannot replay old signal bytes into a different scope.

- Add `parseSpotSignal`, `prepareSpotSignalFromJournal`, the offline `signal:preview` CLI and a Python example for an unranked synthetic `long` then `flat` round trip.
- `prepareSpotSignalFromJournal` keeps copies of the signal and policy and invalidates earlier unreserved plans before its first journal snapshot, once the signal passes the relevance checks. A failed snapshot leaves older plans invalid. The helper checks for an unresolved operation or a run in progress before reading holdings and compares snapshots on both sides of that read. Plans expire across a module restart.
- An entry is refused unless the journal, at that moment, has an operation slot and asset budget for each of the policy's `exitAttempts` (2 to 10), each up to its `maxPositionRaw`.
- An exit larger than the remaining asset budget is refused, or, with the policy's `allowPartialExit`, sells what the budget allows and reports the rest as `residueRaw`.
- Refuse entries in assets with more than six decimal places, and position limits or asset budgets whose exits the API's JSON number could not carry exactly. These entry settings never block an exit.
- A signal plan's operation carries `limits`, applied by `runTradingBot` and `runAiAgent`:
  - an entry's `notAfterMs` is checked under the append lock immediately before the `SIGNED` write;
  - `outputDecimals` checks the received token's decimals against the verified mapping;
  - `journalVersion` refuses a plan on another journal, once anything was reserved since its snapshot, or once a newer signal passed the helper's relevance checks.
- `runOperation` tracks in-flight runs on `FileJournal`. Existing JavaScript journal adapters still support calls without a deadline or journal-version limit. Those limits require a `FileJournal` from the current kit.
- Order legacy transaction account keys like web3.js 1.98.4 `Transaction.compileMessage`, which the server rebuilds for byte comparison.

## 1.0.0

Initial AudaceFi Integration Kit source distribution for AI agents and trading bots.

- Provide an explicitly callable HTTPS client, shared guarded operator flows, durable local budgets and conservative reconciliation.
- Include a narrow devnet reference adapter with transaction construction and semantic checks, pinned deployment approval, fee/rent checks, external wallet delegation and exact finalized evidence.
- Refuse unsafe server replays and preserve uncertain or legacy journal states without allowing a replacement operation.
- Keep credentials in memory and RPC endpoint paths private. Require explicit write authorization; installation, import and local examples do not start a real connection.
- Require AudaceFi onboarding and an individual account API key for both operator types. The kit does not issue credentials or provision accounts.
- Supply synthetic tests, offline replay examples and English integration, recovery, security and support documentation.
- Qualify Node 24.22.1/npm 11.19.1 locally on Windows and Ubuntu under WSL with a native Linux temporary filesystem, including the real POSIX journal permission test.

Public source visibility, package publication and real integration qualification remain separate decisions. No active deployment, provider, wallet, mainnet or strategy result is certified by local checks.
