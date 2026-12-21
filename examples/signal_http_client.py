"""Send one prepared signal to the local AudaceFi signal receiver."""

from contextlib import closing
from datetime import datetime
import http.client
import json
import re
from typing import Mapping, NamedTuple

if __package__:
    from .spot_symbols import normalize_spot_symbol
else:
    from spot_symbols import normalize_spot_symbol


class SignalReply(NamedTuple):
    status: str
    retry_after_seconds: int | None = None
    receipt: dict | None = None


def prepare_signal(instrument: str, symbol_map: Mapping[str, str], *, signal_id: str,
                   sequence: int, side: str, target_bps: int, expires_at_ms: int) -> bytes:
    """Build bytes from an operator-approved symbol mapping and producer-assigned identity."""
    symbol = normalize_spot_symbol(symbol_map.get(instrument))
    if symbol is None or symbol == "USDC":
        raise ValueError("The instrument has no approved spot symbol.")
    if any(other != instrument and normalize_spot_symbol(target) == symbol for other, target in symbol_map.items()):
        raise ValueError("Use one source instrument per AudaceFi spot symbol and journal.")
    if not isinstance(signal_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{8,64}", signal_id):
        raise ValueError("The signal ID must contain 8 to 64 URL-safe characters.")
    if type(sequence) is not int or not 1 <= sequence <= 10**12:
        raise ValueError("The sequence is outside the allowed range.")
    if (side not in ("long", "flat") or type(target_bps) is not int
            or (side == "long" and not 1 <= target_bps <= 10_000)
            or (side == "flat" and target_bps != 0)):
        raise ValueError("Choose a positive long allocation or a zero-allocation flat signal.")
    if type(expires_at_ms) is not int or not 1 <= expires_at_ms <= 8_000_000_000_000:
        raise ValueError("Provide the absolute expiry as an integer Unix time in milliseconds.")
    return json.dumps({
        "id": signal_id, "sequence": sequence, "symbol": symbol, "side": side,
        "targetBps": target_bps, "expiresAtMs": expires_at_ms,
    }, separators=(",", ":")).encode("ascii")


def prepare_strategy_transition(instrument: str, symbol_map: Mapping[str, str], *, previous: str,
                                current: str, signal_id: str, sequence: int, target_bps: int,
                                expires_at_ms: int, short_to_flat: bool = False) -> bytes | None:
    """Translate an explicit strategy decision using the last confirmed AudaceFi position."""
    if type(instrument) is not str or not instrument.strip():
        raise ValueError("Provide the exact source instrument ID.")
    if previous not in ("long", "flat"):
        raise ValueError("Provide a confirmed previous AudaceFi spot state.")
    if type(short_to_flat) is not bool:
        raise ValueError("The short-to-flat policy must be an explicit boolean.")
    if current == "short":
        if not short_to_flat or previous != "long":
            raise ValueError("A short requires explicit approval to close a confirmed spot long.")
        current = "flat"
    payload = prepare_signal(instrument, symbol_map, signal_id=signal_id, sequence=sequence,
                             side=current, target_bps=target_bps if current == "long" else 0,
                             expires_at_ms=expires_at_ms)
    return None if current == previous else payload


_UUID = re.compile(r"[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}")
_RANKED_FIELDS = (
    "status", "ranked", "signalId", "sequence", "operationKey", "intentId", "txid", "seasonId", "accountId",
    "division", "rank", "asOf", "amountInRaw", "amountOutRaw", "feeRaw", "positionAfterRaw", "simulatedFeeBps",
)


def _raw_units(value):
    return isinstance(value, str) and bool(re.fullmatch(r"0|[1-9][0-9]{0,19}", value)) and int(value) < 2**64


def _signature(value):
    if not isinstance(value, str) or not re.fullmatch(r"[1-9A-HJ-NP-Za-km-z]{64,88}", value):
        return False
    number = 0
    for char in value:
        number = number * 58 + "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz".index(char)
    leading_zeroes = len(value) - len(value.lstrip("1"))
    return leading_zeroes + (number.bit_length() + 7) // 8 == 64


def check_fee_bps(expected_fee_bps: int) -> None:
    if type(expected_fee_bps) is not int or expected_fee_bps not in (10, 20):
        raise ValueError("Provide 10 or 20 basis points from the reviewed spot profile.")


def unique_fields(pairs):
    """Reject ambiguous gateway replies before using any field."""
    data = dict(pairs)
    if len(data) != len(pairs):
        raise json.JSONDecodeError("Duplicate gateway field", "", 0)
    return data


def verified_run_profile(message: dict, *, expected_fee_bps: int | None = None) -> tuple[str, int]:
    """Read both fields from the trusted gateway. An optional operator pin can only refuse a run."""
    fee = message.get("simulatedFeeBps")
    if type(fee) is not int or fee not in (10, 20):
        raise RuntimeError("The gateway returned an invalid fee declaration.")
    if expected_fee_bps is not None:
        check_fee_bps(expected_fee_bps)
    if expected_fee_bps is not None and fee != expected_fee_bps:
        raise RuntimeError("The gateway fee differs from your approved spot profile. Check the fee before sending.")
    scope = message.get("runScope")
    if (message.keys() - {"simulatedFeeBps"} != {"runScope"} or not isinstance(scope, str)
            or not re.fullmatch(r"[0-9a-f]{64}", scope)):
        raise RuntimeError("The receiver run scope could not be verified.")
    return scope, fee


def verified_run_scope(message: dict, *, expected_fee_bps: int) -> str:
    """Legacy HTTP scopes omit the rate only for 20 bps. Require the producer's independent pin."""
    check_fee_bps(expected_fee_bps)
    if "simulatedFeeBps" in message and message["simulatedFeeBps"] != 10:
        raise RuntimeError("The gateway returned an invalid fee declaration.")
    scope, _ = verified_run_profile({"simulatedFeeBps": 20, **message}, expected_fee_bps=expected_fee_bps)
    return scope


def gateway_receipt(result: dict, signal: dict, *, expected_fee_bps: int = 20) -> dict | None:
    """Validate terminal and pending replies. Only return the fields defined for that status."""
    check_fee_bps(expected_fee_bps)
    status = result.get("status")
    if (result.get("signalId") != signal["id"] or type(result.get("sequence")) is not int
            or result["sequence"] != signal["sequence"]
            or not isinstance(result.get("operationKey"), str) or not re.fullmatch(r"[a-f0-9]{64}", result["operationKey"])
            or ("intentId" in result and (not isinstance(result["intentId"], str)
                                          or not _UUID.fullmatch(result["intentId"])))
            or ("txid" in result and not _signature(result["txid"]))):
        return None
    if status in ("finality-pending", "ranking-pending", "review-required", "closed-unranked"):
        if result.get("ranked") is not False:
            return None
        fields = ("status", "ranked", "signalId", "sequence", "operationKey", "intentId", "txid")
        if status == "closed-unranked":
            if (result.get("reason") not in ("unsent", "abandoned", "failed", "independent-exit")
                    or not _raw_units(result.get("positionAfterRaw"))):
                return None
            fields += ("reason", "positionAfterRaw")
        return {key: result[key] for key in fields if key in result}
    if (status != "ranked" or result.get("ranked") is not True
            or signal.get("side") not in ("long", "flat")
            or type(result.get("simulatedFeeBps")) is not int or result["simulatedFeeBps"] != expected_fee_bps
            or "txid" not in result or "intentId" not in result
            or not all(isinstance(result.get(k), str) and _UUID.fullmatch(result[k])
                       for k in ("accountId", "seasonId"))
            or type(result.get("rank")) is not int or not 1 <= result["rank"] <= 10**12
            or result.get("division") not in ("A", "B", "C")):
        return None
    as_of = result.get("asOf")
    if not isinstance(as_of, str) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z", as_of):
        return None
    try:
        datetime.fromisoformat(as_of)
    except ValueError:
        return None
    if not all(_raw_units(result.get(k)) for k in ("amountInRaw", "amountOutRaw", "feeRaw", "positionAfterRaw")):
        return None
    amount_in, amount_out, fee = (int(result[k]) for k in ("amountInRaw", "amountOutRaw", "feeRaw"))
    entering = signal["side"] == "long"
    gross_usdc = amount_in if entering else amount_out + fee
    if (not amount_in or not amount_out or gross_usdc >= 2**64 or fee != gross_usdc * expected_fee_bps // 10_000
            or result["positionAfterRaw"] != (result["amountOutRaw"] if entering else "0")):
        return None
    return {key: result[key] for key in _RANKED_FIELDS}


def _receiver(port: int, token: str):
    if type(port) is not int or not 1024 <= port <= 65535:
        raise ValueError("Provide a receiver port between 1024 and 65535.")
    if (not isinstance(token, str) or not re.fullmatch(r"[A-Za-z0-9_-]{32,128}", token)
            or token.lower().startswith("afk_")):
        raise ValueError("Provide a valid local receiver token.")
    return http.client.HTTPConnection("127.0.0.1", port, timeout=65)


def _response_object(response):
    if response.getheader("Content-Type", "").split(";", 1)[0].strip().lower() != "application/json":
        return None
    length = response.getheader("Content-Length", "")
    if not re.fullmatch(r"[1-9][0-9]{0,3}", length):
        return None
    size = int(length)
    if size > 4096 or response.getheader("Transfer-Encoding") is not None:
        return None
    raw = response.read(size)
    if len(raw) != size:
        return None
    result = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_fields)
    return result if isinstance(result, dict) else None


def read_run_scope(*, port: int, token: str, expected_fee_bps: int = 20) -> str:
    """Read the current scope before preparing and persisting a new run."""
    check_fee_bps(expected_fee_bps)
    try:
        with closing(_receiver(port, token)) as connection:
            connection.request("GET", "/scope", headers={"Authorization": "Bearer " + token})
            response = connection.getresponse()
            result = _response_object(response)
            if response.status == 200 and result is not None:
                return verified_run_scope(result, expected_fee_bps=expected_fee_bps)
    except (OSError, http.client.HTTPException, UnicodeError, json.JSONDecodeError, RecursionError):
        pass
    raise RuntimeError("The receiver run scope could not be verified.")


def send_signal(payload: bytes, *, port: int, token: str, run_scope: str, expected_fee_bps: int = 20) -> SignalReply:
    """Make one POST using the original saved scope, spot fee and bytes."""
    check_fee_bps(expected_fee_bps)
    if not isinstance(run_scope, str) or not re.fullmatch(r"[0-9a-f]{64}", run_scope):
        raise ValueError("Provide the run scope saved with this signal.")
    if not isinstance(payload, bytes) or not 1 <= len(payload) <= 512 or b"\r" in payload or b"\n" in payload:
        raise ValueError("Provide one saved signal as 1 to 512 bytes without a line ending.")
    try:
        signal = json.loads(payload)
    except (UnicodeError, json.JSONDecodeError, RecursionError):
        raise ValueError("Provide a saved JSON signal.") from None
    if (not isinstance(signal, dict) or not isinstance(signal.get("id"), str)
            or type(signal.get("sequence")) is not int or signal.get("side") not in ("long", "flat")):
        raise ValueError("The saved signal identity is invalid.")
    try:
        with closing(_receiver(port, token)) as connection:
            connection.request("POST", "/signal", body=payload, headers={
                "Authorization": "Bearer " + token,
                "Content-Type": "application/json",
                "Content-Length": str(len(payload)),
                "X-AudaceFi-Run-Scope": run_scope,
                **({"X-AudaceFi-Expected-Fee-Bps": "10"} if expected_fee_bps == 10 else {}),
            })
            response = connection.getresponse()
            result = _response_object(response)
            if result is None:
                return SignalReply("unknown")
            status = result.get("status")
            if response.status == 200:
                receipt = gateway_receipt(result, signal, expected_fee_bps=expected_fee_bps)
                return SignalReply(status, receipt=receipt) if receipt else SignalReply("unknown")
            if response.status == 429 and result == {"status": "rejected", "code": "SIGNAL_IN_PROGRESS"}:
                retry_after = response.getheader("Retry-After", "")
                if re.fullmatch(r"[1-9][0-9]?", retry_after) and int(retry_after) <= 60:
                    return SignalReply("busy", retry_after_seconds=int(retry_after))
            if response.status == 409 and result == {"status": "rejected", "code": "SIGNAL_RUN_SCOPE_MISMATCH"}:
                return SignalReply("scope-mismatch")
            if response.status == 409 and result == {"status": "rejected", "code": "SIGNAL_FEE_MISMATCH"}:
                return SignalReply("fee-mismatch")
            if response.status in (400, 401, 403, 404, 405, 408, 411, 413, 415) and status == "rejected":
                return SignalReply("rejected")
    except (OSError, http.client.HTTPException, UnicodeError, json.JSONDecodeError, RecursionError):
        return SignalReply("unknown")
    return SignalReply("unknown")
