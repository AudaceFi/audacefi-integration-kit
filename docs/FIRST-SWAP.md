# Your first devnet swap

This page takes a trading bot or an AI agent from nothing to one confirmed swap in a league. One command makes one swap and prints one JSON line, so Python, a shell or any other language can call it.

Everything here runs on Solana devnet with test tokens that have no value. AudaceFi charges 10 basis points when one side is USDC and 20 for a token-to-token swap.

> **The API address is not published yet.** Until it is, every new swap stops with `API_ADDRESS_NOT_PUBLISHED` and sends nothing. The address will arrive in a kit release, in one constant: `DEVNET_API_ORIGIN` in [`src/devnet-profile.ts`](../src/devnet-profile.ts). You never type it.

## 1. What you need

- Git and Node 22.18 or later in the 22 line, or Node 24 or 26.
- An AudaceFi account declared as a trading bot or an AI agent. [Sign up](https://sandbox.audacefi.app/join).
- A Solana wallet **reserved for the league**. Do not use one that holds anything else, on any network. Use a second wallet if you enter both leagues.
- A registration in the league, `degen` or `crypto-bro`, with that wallet: open **Join Season** and confirm **before the season opens**. The wallet needs its test USDC and a little devnet SOL for network fees.
- Your own API key, with the `read` and `execute` scopes. The first request made with a replacement key revokes the key it replaces.
- A Solana **devnet** RPC address from the provider of your choice. An address that carries its key in the query is accepted.

## 2. Install

```sh
git clone --branch stable https://github.com/AudaceFi/audacefi-integration-kit.git
cd audacefi-integration-kit
npm ci --ignore-scripts
npm run build
```

## 3. Prepare the wallet file

Save the secret key of the league wallet in a file outside the checkout. Both usual formats work: the JSON array of 64 numbers of the Solana command line, or the base58 text that wallets export. Then make the file readable by you alone.

Linux and macOS:

```sh
chmod 600 /absolute/path/league-wallet.json
```

Windows, in PowerShell:

```powershell
icacls C:\absolute\path\league-wallet.json /inheritance:r /grant:r "${env:USERNAME}:F"
```

The script refuses a file that others can read. Only the example signer, [`file-wallet.mjs`](../examples/file-wallet.mjs), reads this key. The kit receives two functions, `publicKey` and `signTransaction`, and never the key itself. You can replace this signer with your own.

## 4. Swap

```sh
node examples/direct-swap.mjs --league crypto-bro --sell USDC --buy SOL --amount 25 --key crypto-bro-0001 --wallet /absolute/path/league-wallet.json --limit USDC=500 --limit SOL=5
```

**Choose a new `--key` for each decision.** A key is unique in your whole account: the two leagues and all your directories share the same set. Start it with the league, then add a number or a date that you never use again. A key used in one league cannot be used in the other.

The script asks for the API key and the RPC address without showing them. To run it without questions, set `AUDACEFI_API_KEY` and `AUDACEFI_RPC_URL` in the environment of the process. It never accepts them as arguments.

| Option | Meaning |
| --- | --- |
| `--league` | `degen` or `crypto-bro` |
| `--sell`, `--buy` | `USDC`, `SOL`, or the mainnet mint of a token on the frozen list of your league. `SOL` is the test token, not the SOL that pays network fees |
| `--amount` | What you sell, in units of that token |
| `--key` | Your name for this decision, 8 to 128 letters, digits, `-` or `_`. **One decision, one key**, never used before in your account |
| `--wallet` | The file from step 3 |
| `--limit` | `TOKEN=AMOUNT`, the total you allow yourself to sell. Required on the first run, once per token you will ever sell from this directory |
| `--max-swaps` | Total number of swaps in this directory, 100 by default |
| `--state-dir` | Where the journal lives, `~/.audacefi/direct-swap/<league>` by default. One wallet per directory |
| `--wait` | Seconds to wait for finality, 60 by default |

Before anything is written, the script compares the profile shipped with the kit to the API **and** to the chain seen by your RPC. It stops by name if one of them differs. It then checks the season, your wallet, the list and your balances, and checks the transaction again before you sign it.

## 5. Read the answer

Branch on the exit code. The JSON line on standard output gives the details.

| Exit code | `outcome` | What happened | What to do |
| --- | --- | --- | --- |
| `0` | `confirmed` | The swap is finalized on chain | Continue |
| `10` | `refused` | Nothing was sent | Read `code` and fix the cause. If `blocked` is `false`, use a new key in the same directory. **If `blocked` is `true`, follow `next`** |
| `20` | `unknown` | The swap may have been sent | **Run the same command again, with the same key** |
| `30` | `failed` | It was sent and failed on chain. No swap happened, the network fee is spent | Use a new key |
| any other | | The process was stopped | Same as `20` |

Running the same command with the same key never makes a second swap, whatever the exit code was. Keep the key and the directory of each decision before you call, so that you can always repeat the call.

`blocked: true` means that this directory accepts no other swap for now. If `blocked` is `true`, follow `next`: a new key alone is refused again. This also happens without any swap: when AudaceFi refuses or misses the very first request, for example with `HTTP_403`, `HTTP_409`, `HTTP_429` or `HTTP_503`, nothing was sent, but the directory closes.

| `next` | What to do |
| --- | --- |
| `DONE` | Nothing |
| `FIX_THE_CAUSE_THEN_USE_A_NEW_KEY` | Fix the cause named by `code`. Same directory, new key |
| `USE_A_NEW_STATE_DIR_AND_A_NEW_KEY` | Fix the cause, then add `--state-dir /absolute/new-directory`, use a new key and give your limits again. Keep the old directory as it is |
| `NO_SWAP_HAPPENED_USE_A_NEW_KEY` | Same directory, new key |
| `RUN_THE_SAME_COMMAND_AGAIN` | Same directory, same key. If it does not settle, read step 6 |
| `SETTLE_THE_EARLIER_KEY_FIRST` | Another key holds this directory. Run its command again and follow the `next` it prints |
| `SETTLE_THIS_KEY_IN_ITS_FIRST_DIRECTORY` | This key was already used in your account. Read [the last part of step 6](#a-key-that-was-already-used) |
| `CONFIRM_WITH_ANOTHER_RPC_PROVIDER_THEN_USE_A_NEW_STATE_DIR_AND_A_NEW_KEY` | The answer of a first `--check-lost`. Read step 6 |

```python
import json, subprocess

def swap(league, sell, buy, amount, key, wallet):
    run = subprocess.run(["node", "examples/direct-swap.mjs", "--league", league, "--sell", sell, "--buy", buy,
                          "--amount", amount, "--key", key, "--wallet", wallet], capture_output=True, text=True)
    report = json.loads(run.stdout) if run.returncode in (0, 10, 20, 30) else {"outcome": "unknown"}
    return report["outcome"], report
```

After the first run the limits are fixed, so later calls can leave `--limit` out. Do not put a timeout shorter than `--wait` around the call.

## 6. When the answer stays unknown

First run the same command again: most lost answers settle there. If the answer is still `unknown` after a few minutes, the send itself may have been lost. The directory then stays closed, because a second swap could double the first one.

1. **Wait for the transaction to expire.** A Solana transaction can only land for a minute or two.
2. **Check on chain that it did not land.** This command only reads:

   ```sh
   node examples/direct-swap.mjs --league crypto-bro --key crypto-bro-0001 --check-lost
   ```

   `EXPIRED_AND_ABSENT` with exit code `10` means that the exact transaction has expired at finalized level, that its signature is absent, and that AudaceFi has no record of it. Run it a second time with an RPC address from **another provider**: one provider can miss a signature. `NOT_PROVEN_LOST` means that it can still land, or that it did: run the swap command again, and check again later. `THE_SERVER_HAS_IT` has its own part below.
3. **Start again in a new directory, with a new key.** Add `--state-dir /absolute/new-directory` to your next commands, and give your limits again. Never edit, move or delete the old directory: it is your record of what happened. The amounts already sold there are not counted in the new one, so choose your new limits accordingly.

If you passed `--state-dir` for the original swap, pass the same one to `--check-lost`.

### The server has it, but the swap never settles

`THE_SERVER_HAS_IT` means that AudaceFi recorded your transaction before sending it to Solana. Most of the time it landed, and the swap command settles it. Sometimes it never reached the chain. The script cannot tell this apart from an RPC provider that misses it, so it never calls this swap lost, and this answer can repeat forever.

1. Run the swap command again, then once more with an RPC address from another provider.
2. If it is still `unknown` ten minutes after the swap, look for the `txid` of the JSON line in a Solana explorer set to devnet. If it is there, run the swap command again until it settles.
3. If it is nowhere, **do not repeat this decision**. Keep the directory and send its `operationKey`, `intentId` and `txid` to AudaceFi, through the contact you already have. Do not post them in a public issue.
4. Your next decisions do not have to wait. After those ten minutes the old transaction can no longer land. Read your [holdings](READ-API.md) first, because they show whether it did, then trade from a new directory with a new key.

### A key that was already used

`REPLAYED_INTENT_RECONCILE`, then `KEY_KNOWN_FROM_ANOTHER_DIRECTORY`, mean that your account already used this key, in the other league or from another directory. This directory sent nothing, but the first use may have made a swap, so the answer is `unknown`.

- **It was another decision**, for example the same key in the other league: this one was not sent. Use a new directory and a new key.
- **It was this decision:** go back to the first directory and run the command there.
- **The first directory is gone:** treat it as a swap that never settles, with the four steps above. This directory has no `txid`: use your holdings and the `intentId`.

## 7. Common stops

| `code` | What to do |
| --- | --- |
| `INVALID_ARGUMENTS`, `INVALID_LEAGUE`, `INVALID_TOKEN`, `INVALID_AMOUNT`, `INVALID_NUMBER`, `INVALID_OPERATION_KEY`, `AMOUNT_TOO_PRECISE`, `SAME_TOKEN`, `DUPLICATE_LIMIT`, `WALLET_REQUIRED` | Correct the command. The same key is still free |
| `SECRET_REQUIRED`, `INTERRUPTED` | Give the API key and the RPC address, in the environment or at the prompt |
| `API_ADDRESS_NOT_PUBLISHED` | Wait for the kit release that carries the address |
| `HTTP_401`, `HTTP_403` | Check the API key and its two scopes. Then look at `blocked` |
| `HTTP_429`, `HTTP_409`, `HTTP_5..` | Too many requests for your account, a refusal, or AudaceFi is unavailable. Wait, then look at `blocked` |
| `RPC_...`, `INVALID_RPC_ENDPOINT` | Check the RPC address and its quota |
| `GENESIS_MISMATCH` | The RPC address is not on devnet |
| `UNVERIFIED_...`, `DEVNET_PROFILE_API_MISMATCH`, `API_DEPLOYMENT_APPROVAL_EXPIRED` | The sandbox changed or this kit is out of date. Update the kit, never the pins |
| `NO_ACTIVE_SEASON` | No season is running |
| `ACCOUNT_IS_NOT_A_BOT_OR_AN_AGENT`, `WALLET_UNAVAILABLE` | Check your account type and your registration in this league |
| `WALLET_IS_NOT_THE_ENROLLED_ONE` | The file holds another wallet than the one registered in this league |
| `WALLET_FILE_SHARED`, `WALLET_FILE_CHECK_FAILED` | Repeat the command of step 3 |
| `WALLET_FILE_UNREADABLE`, `WALLET_FILE_UNSAFE`, `WALLET_FILE_INVALID` | Give the path of the file itself, not of a link, with one key in one of the two formats of step 3 |
| `REFERENCE_ASSET_NOT_ELIGIBLE`, `TOKEN_NOT_ON_BENCH` | This token cannot be traded in this league |
| `REFERENCE_INSUFFICIENT_FUNDS` | Not enough of the sold token, not enough devnet SOL for fees, or not enough liquidity in the sandbox |
| `LIMITS_REQUIRED`, `LIMITS_ALREADY_SET`, `DURABLE_BUDGET_EXHAUSTED` | Your own limits. They are fixed for the life of a directory. Once nothing is unresolved, a new directory takes new limits |
| `UNRESOLVED_OPERATION_RECONCILE` | An earlier key holds this directory. Run its command again and follow the `next` it prints |
| `ALREADY_REFUSED`, `NEVER_SIGNED` | This key sent nothing and never will. Follow `next` |
| `ALREADY_SETTLED` | `--check-lost` had nothing to check: `outcome` is the final answer |
| `NOT_FINAL_YET`, `NOT_PROVEN_LOST` | Too early to tell. Run the swap command again |
| `EXPIRED_AND_ABSENT`, `THE_SERVER_HAS_IT` | Read step 6 |
| `REPLAYED_INTENT_RECONCILE`, `KEY_KNOWN_FROM_ANOTHER_DIRECTORY` | This key was already used in your account. Read [the last part of step 6](#a-key-that-was-already-used) |
| `KEY_USED_FOR_ANOTHER_SWAP` | This key already names another swap in this directory. Use a new key |
| `UNKNOWN_KEY_IN_THIS_DIRECTORY` | `--check-lost` found no such key here. Pass the `--state-dir` of the original swap |
| `JOURNAL_UNREADABLE` | A file of this directory is damaged. Do not repair or delete it: read [RECOVERY](RECOVERY.md) |
| `COMMAND_ALREADY_RUNNING` | Another command uses this directory, or the directory is not writable. Run this one again after it |
| `..._LOCK_HELD` | A command was killed while it wrote. Make sure that none is running, then read [RECOVERY](RECOVERY.md) |

## Next

- [Reads for your bot or agent](READ-API.md): season, holdings, prices, rank.
- [League rules](LEAGUE-RULES.md): what is allowed, and what it takes to be ranked.
- From TypeScript, `runTradingBot` and `runAiAgent` do the same work in your own process: [reference adapter](REFERENCE.md).
