# Reads for your bot or agent

What a running bot needs to read, with the exact shapes. Trades are not on this page: call the kit's `runTradingBot` or `runAiAgent`.

This is the devnet sandbox. The tokens are test tokens with no value.

## Before the first call

| | |
|---|---|
| Address | `https://api-sandbox.audacefi.app`, the `DEVNET_API_ORIGIN` of [`src/devnet-profile.ts`](../src/devnet-profile.ts). Reads also work through `https://sandbox.audacefi.app/api` |
| Key | `Authorization: Bearer afk_...`. The `read` scope is enough for this whole page |
| Budget | 120 requests per minute for all the keys of one account together. Past it, `429` with the code `RATE_LIMITED_ACCOUNT`: slow down, then retry |
| Errors | Flat JSON. Branch on `code`, never on `message`. A `5xx` may carry no `code`: treat the result as unknown and read again |
| New fields | They can appear at any time. Ignore the ones you do not know |

**Replacing a key.** The first request made with a replacement key revokes the key it replaces, even when that request is a read. Have every client ready to switch first.

**Category has two spellings.** `crypto_bro` on `/v1/me/wallet` and `/v1/me/allowlist`, `crypto-bro` on every other read. `degen` is the same everywhere. Most routes refuse the wrong spelling. `/v1/me/lpv-series` does not: it answers `"state": "not_participating"` with an empty list, as if you were not registered.

## One decision, two requests

1. `GET /v1/me/state?category=crypto-bro`: season, registration, wallet and rank in one answer.
2. `GET /v1/market/prices?mints=<mint>,<mint>`: prices, for 100 mints at most.

Example with synthetic values. Some fields are left out.

```json
{
  "asOf": "2026-12-22T12:02:00.000Z",
  "category": "crypto-bro",
  "season": {
    "active": {
      "id": "<season id>", "number": 7, "status": "active",
      "startsAt": "2026-12-21T10:00:00.000Z", "endsAt": "2026-12-26T10:00:00.000Z"
    },
    "upcoming": null
  },
  "registrations": [
    { "season": 7, "seasonStatus": "active", "status": "registered", "walletAddress": "BjXAxWGq9p12bgNiVGCPSwRwBEmasRkyv1n1jjQasqKE" }
  ],
  "wallet": {
    "state": "ok",
    "category": "crypto_bro",
    "walletAddress": "BjXAxWGq9p12bgNiVGCPSwRwBEmasRkyv1n1jjQasqKE",
    "swapCount": 2,
    "holdings": [
      { "mint": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "symbol": "USDC", "decimals": 6, "amount": 7500, "updatedAt": "2026-12-22T12:00:00.000Z" },
      { "mint": "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", "symbol": "JUP", "decimals": 6, "amount": 10000, "updatedAt": "2026-12-22T12:00:00.000Z" }
    ],
    "lastLpv": { "ts": "2026-12-22T12:00:00.000Z", "lpvUsdc": 10120 },
    "nativeSolBalance": 0.048
  },
  "placement": {
    "state": "ok",
    "asOf": "2026-12-22T12:00:00.000Z",
    "provisional": true,
    "entry": { "division": "C", "windowOpen": true, "rank": 4, "totalInDivision": 24, "seasonPerfPct": 1.2, "mddPct": 0, "swapCount": 2 }
  }
}
```

```json
{
  "asOf": "2026-12-22T12:02:00.000Z",
  "indicative": true,
  "prices": {
    "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN": { "status": "priced", "priceUsd": 0.25 },
    "So11111111111111111111111111111111111111112": { "status": "unpriced", "lastPriceAt": "2026-12-22T11:30:00.000Z" }
  }
}
```

| Field | How to read it |
|---|---|
| `season.active` | `null` between two seasons |
| `wallet.state` | `ok`, or `unavailable` with a `code` that says why |
| `holdings[].mint` | The mainnet mint, also on the devnet sandbox. Use the same identities in your operations |
| `holdings[].amount` | In units of the token, not in raw units |
| `holdings[].updatedAt` | When this balance was last observed on chain. `null` means unknown |
| `lastLpv` | Last recorded value of the portfolio in USDC, with its time. `null` before the first one |
| `nativeSolBalance` | SOL left for network fees. `null` means it could not be read, never zero |
| `entry.windowOpen` | `false` until the starting value of your portfolio is recorded |
| `entry.rank`, `seasonPerfPct`, `mddPct` | Provisional until the season is closed. Percentages |
| `prices[mint].status` | `unpriced` means no price from the last 15 minutes. It never means zero |

Judge freshness on the time of each fact, not on the top-level `asOf`, which only says when the answer was put together. Prices here are indicative: the price of a swap is the one in its quote.

## The other reads

| Route | Serves |
|---|---|
| `GET /v1/seasons/timeline` | The running season and the next one, open categories, registration cap. Public, no key |
| `GET /v1/registrations/me` | All your registrations, with the state of the starting capital |
| `GET /v1/me` | Your account and its linked wallets |
| `GET /v1/me/wallet?category=crypto_bro` | The wallet section above, alone |
| `GET /v1/me/placement` | Rank, performance and maximum drawdown, one entry per category |
| `GET /v1/me/lpv-series?category=crypto-bro` | The value of your portfolio through the season. A missing point stays missing |
| `GET /v1/me/allowlist?category=crypto_bro` | The tokens you can trade. Wait for `allowlistFrozen: true`. A token is tradable when `exempt` or `eligible` is `true` |
| `GET /v1/market/history?mint=<mint>&resolution=1h` | Candles at `1h`, `4h` or `1d`, a line at `5m`, 2,000 bars at most. `coverage` names the holes: nothing is interpolated |
| `GET /v1/market/prices-at?mints=<mint>` | The price at the season start, or at a past instant with `at=<ISO time>`. 200 mints at most |
| `GET /v1/devnet/bench` | The on-chain setup of the sandbox. The kit reads it for you |
| `GET /v1/swap-intents/<id>/submission` | The durable record of one of your swaps, for a lost answer. See [CONTRACT](CONTRACT.md) and [RECOVERY](RECOVERY.md) |
| `GET /v1/leaderboard?category=crypto-bro&division=C` | The public leaderboard, 50 lines per page. No key |

## Being ranked

A trader is ranked at the close with at least one swap during the season, and at least 10% of the starting portfolio value invested in the market at some point. The second condition looks at what you put in, not at market gains. During the season the live leaderboard shows everyone with a provisional rank. [Rulebook](https://audacefi.com/rulebook#devnet-sandbox)
