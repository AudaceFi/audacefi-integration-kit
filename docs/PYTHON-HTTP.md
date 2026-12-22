# Send signals from a Python bot

> **Experimental and frozen.** The official way to trade is [one command](FIRST-SWAP.md), or `runTradingBot` and `runAiAgent` from TypeScript. The ranked signal gateway stays in this repository without new work, and no approval is issued for it.

[`signal_http_client.py`](../examples/signal_http_client.py) is an importable Python 3.11+ example that uses the standard library. Run the bot and the [local HTTP receiver](OPERATOR-SIGNALS.md#start-the-gateway) on the same trusted host. The same client can send to the [isolated validation receiver](ADAPTER.md#local-http-receiver). Only the receiver needs the AudaceFi account and wallet setup. The bot needs the separate local receiver token and its own saved signal state. Supply the token from your bot's approved secret provider and keep it out of arguments, signal payloads and logs.

## Prepare and send one signal

Copy `signal_http_client.py` and [`spot_symbols.py`](../examples/spot_symbols.py) from the same kit version beside your bot. From a checkout, you can instead import `examples.signal_http_client`. Use a matching receiver version. Read `singleSwapFeeBps` from the independently reviewed deployment profile. Pass that integer to both Python calls as `expected_fee_bps`. The two supported rates are 10 and 20. Omitting the argument preserves the original 20 bps behavior. Never infer the expected fee from a receipt or a signal's allocation.

Read the authenticated receiver scope once when starting a new run. Save the scope and fee with every signal and reuse all three during recovery. The gateway checks the scope and fee before accepting a signal and independently checks the configured pair and season allowlist.

```python
from signal_http_client import prepare_strategy_transition, read_run_scope, send_signal


def start_run(reviewed_profile, receiver_token):
    fee_bps = reviewed_profile["singleSwapFeeBps"]
    scope = read_run_scope(port=8787, token=receiver_token, expected_fee_bps=fee_bps)
    return scope, fee_bps


def forward_new_signal(event, approved_symbols, previous, receiver_token, run_scope, fee_bps, store):
    body = prepare_strategy_transition(
        event.instrument, approved_symbols, previous=previous, current=event.decision,
        signal_id=event.durable_id, sequence=event.sequence,
        target_bps=event.target_bps,
        expires_at_ms=event.expires_at_ms,
    )
    if body is None:
        return None
    store.save_before_send(event.durable_id, body, run_scope, fee_bps)
    return send_signal(body, port=8787, token=receiver_token, run_scope=run_scope, expected_fee_bps=fee_bps)
```

In this example `event` and `store` are your bot's objects. Assign each event a stable ID and a strictly increasing sequence per receiver journal. Set a new signal's expiry no more than 60 seconds after creation. A `long` uses a positive target in basis points. A `flat` has zero allocation and targets the recorded spot position. Submit a flat only after the gateway verifies the long. Map one exact source instrument per spot symbol and journal.

For a 10 bps profile, `GET /scope` includes `"simulatedFeeBps": 10` and the client sends the header `X-AudaceFi-Expected-Fee-Bps: 10` on each signal. For 20 bps both fields are absent. A disagreement at discovery stops the client before it returns a scope. The [supervised Python runner](ADAPTER.md#send-signals) reads the fee automatically from the verified gateway profile and binds it to its local run directory. The optional `--expected-fee-bps` flag adds a check before either signal can be sent.

For position-driven strategies, see the [Alpaca, MetaTrader 5 and cTrader examples](BROKER-POSITIONS.md).

## Handle one reply before advancing

`send_signal` makes one request to `127.0.0.1` and does not follow redirects. Each reply has a `status`. Successful gateway replies include the signal ID and sequence. Save a `ranked` receipt with its original signal. Both Python clients match the signal ID and sequence, validate the format of the operation, intent, transaction, account and season identifiers, and check the division, rank, timestamp, raw amounts and approved fee. They calculate `floor(gross USDC × expected fee bps / 10,000)` in raw units. Gross USDC equals the input on entry and the output plus the fee on exit. A long's position must equal the positive output amount. A flat requires exactly `"0"`. The TypeScript gateway binds those identifiers to the approved account and season and verifies finality and ranking evidence. If a ranked receipt is incomplete or inconsistent, the client reports `unknown` and the runner stops before advancing.

| Status | Producer action |
| --- | --- |
| `finality-pending` or `ranking-pending` | Back off and use the same saved bytes to reconcile the existing signal. Stop if the operation key or a previously returned trade identifier changes. |
| `busy` | Wait at least `retry_after_seconds` and keep the same saved signal. |
| `scope-mismatch` | Pause and restore the original receiver scope and journal. Keep the saved signal and scope together. |
| `fee-mismatch` | The receiver refused this request before admitting the signal. Check the original profile, receiver version and saved fee. Preserve any earlier pending operation. |
| `closed-unranked` | The gateway closed its local recovery row. Inspect the reason, recorded position and remaining budget in the original journal before resuming. Follow the [recovery guide](RECOVERY.md). This receipt makes no claim about inclusion in the leaderboard. |
| `review-required`, `rejected` or `unknown` | Pause. Preserve the bytes and check the receiver and operator journal before retrying or advancing to another signal. A timed-out request may still be working. |

## Run the offline client tests

```sh
python3 -B -m unittest discover -s test -p test_signal_http_client.py
```

The tests replace the HTTP transport with a fixture.
