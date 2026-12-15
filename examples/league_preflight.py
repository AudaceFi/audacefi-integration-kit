"""Discover a league setup or verify a pinned spot pair. Never sends a trade."""

import argparse
from datetime import datetime, timezone
from getpass import getpass, GetPassWarning
from http.client import HTTPSConnection, HTTPException
import json
import re
import sys
import warnings

if __package__:
    from .spot_symbols import normalize_spot_symbol
else:
    from spot_symbols import normalize_spot_symbol


CATEGORIES = ("degen", "crypto-bro")
SANDBOX_HOST = "sandbox.audacefi.app"
USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
MAX_RESPONSE_BYTES = 262_144
PUBLIC_KEY = re.compile(r"[1-9A-HJ-NP-Za-km-z]{32,44}")
SEASON_ID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", re.I)
UTC_TIMESTAMP = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z")


class PreflightError(RuntimeError):
    """Hold the signal because the league context could not be verified."""

    def __init__(self, message, code="UNVERIFIED"):
        super().__init__(message)
        self.code = code


_HTTP_HELP = {
    401: "Check that the key is current, active and belongs to this account.",
    403: "Verify read access and the account type. A read cannot prove execute scope.",
    404: "Check the selected league, season enrollment and API availability.",
    409: "Review the season and wallet status in AudaceFi before retrying.",
    429: "Wait for the rate limit to clear. Do not retry in a loop.",
}


def _paths(category):
    return (
        f"/api/v1/me/state?category={category}&mode=real",
        f"/api/v1/me/allowlist?category={category.replace('-', '_')}&mode=real",
    )


def sandbox_reader(api_key):
    """Build an explicit GET-only reader for the official HTTPS sandbox."""
    if not isinstance(api_key, str) or not re.fullmatch(r"afk_[0-9a-f]{12}_[A-Za-z0-9_-]{43}", api_key):
        raise PreflightError("Use your individual AudaceFi API key. Keep wallet and session credentials private.",
                             "INVALID_API_KEY")
    allowed_paths = {"/api/v1/me", *(path for category in CATEGORIES for path in _paths(category))}

    def read_json(path):
        if path not in allowed_paths:
            raise PreflightError("This API path is outside the preflight scope.")
        connection = HTTPSConnection(SANDBOX_HOST, timeout=5)
        try:
            connection.request("GET", path, headers={
                "Authorization": f"Bearer {api_key}",
                "Accept": "application/json",
                "Cache-Control": "no-cache",
            })
            response = connection.getresponse()
            if response.status != 200:
                help_text = _HTTP_HELP.get(response.status, "Check service availability before retrying.")
                raise PreflightError(f"The API read returned HTTP {response.status}. {help_text}",
                                     f"HTTP_{response.status}")
            media_type = response.getheader("Content-Type", "").split(";", 1)[0].strip().lower()
            if media_type != "application/json":
                raise PreflightError("The API did not return JSON.")
            body = response.read(MAX_RESPONSE_BYTES + 1)
            if len(body) > MAX_RESPONSE_BYTES:
                raise PreflightError("The API response exceeded the size limit.")
            return json.loads(body)
        except (HTTPException, OSError, ValueError, RecursionError):
            raise PreflightError("The API read failed or returned invalid JSON.") from None
        finally:
            connection.close()

    return read_json


def _object(value):
    if not isinstance(value, dict):
        raise PreflightError("The API response is missing league context.")
    return value


def _timestamp(value):
    if not isinstance(value, str) or not UTC_TIMESTAMP.fullmatch(value):
        raise PreflightError("The league timestamp is missing or invalid.")
    try:
        return datetime.fromisoformat(value[:-1] + "+00:00")
    except ValueError:
        raise PreflightError("The league timestamp is invalid.") from None


def _check_window(as_of, starts_at, ends_at, now):
    if not starts_at <= now < ends_at:
        raise PreflightError("The season is outside its execution window.")
    if not -30 <= (now - as_of).total_seconds() <= 120:
        raise PreflightError("The league state is stale or ahead of the local clock.")


def _eligible_assets(tokens):
    if not isinstance(tokens, list) or len(tokens) > 2_048:
        raise PreflightError("The token list is invalid.")
    by_mint = {}
    counts = {}
    for value in tokens:
        token = _object(value)
        mint = token.get("mint")
        if not isinstance(mint, str) or not PUBLIC_KEY.fullmatch(mint) or mint in by_mint:
            raise PreflightError("The token list contains an invalid or duplicate mint.")
        decimals = token.get("decimals")
        if (type(token.get("eligible")) is not bool or type(token.get("exempt")) is not bool
                or "decimals" not in token
                or (decimals is not None and (type(decimals) is not int or not 0 <= decimals <= 9))):
            raise PreflightError("Check the token list metadata before selecting a pair.", "INVALID_TOKEN")
        by_mint[mint] = token
        label = normalize_spot_symbol(token.get("symbol"))
        counts[label] = counts.get(label, 0) + 1

    usdc = by_mint.get(USDC_MINT, {})
    decimals = usdc.get("decimals")
    if (type(decimals) is not int or decimals != 6
            or type(usdc.get("eligible")) is not bool or type(usdc.get("exempt")) is not bool
            or not (usdc["eligible"] or usdc["exempt"])):
        raise PreflightError("Canonical USDC is unavailable for this pair.")

    assets = {}
    for mint, token in by_mint.items():
        label = normalize_spot_symbol(token.get("symbol"))
        decimals = token.get("decimals")
        if (mint != USDC_MINT and label not in (None, "USDC") and counts[label] == 1
                and token.get("eligible") is True and token.get("exempt") is False
                and type(decimals) is int and 0 <= decimals <= 9):
            assets[label] = mint
    return assets


def _context(category, read_json, now, *, discover=False, season_id=None, wallet=None):
    state_path, allowlist_path = _paths(category)
    state = _object(read_json(state_path))
    if state.get("category") != category or state.get("mode") != "real":
        raise PreflightError("The API returned a different league category or mode.")
    calendar = _object(state.get("season"))
    season = calendar.get("active")
    enrolled = _object(state.get("wallet"))
    as_of = _timestamp(state.get("asOf"))
    current = now or datetime.now(timezone.utc)
    if not -30 <= (current - as_of).total_seconds() <= 120:
        raise PreflightError("Check your clock and request fresh league state.", "STALE_STATE")
    if season is None or enrolled.get("state") == "unavailable":
        if enrolled.get("code") == "START_SNAPSHOT_UNVERIFIED" and season is not None:
            raise PreflightError("This entry is unavailable for the season. Contact support.",
                                 "START_SNAPSHOT_UNVERIFIED")
        upcoming = calendar.get("upcoming")
        rows = state.get("registrations")
        if (isinstance(upcoming, dict) and isinstance(upcoming.get("id"), str)
                and SEASON_ID.fullmatch(upcoming["id"]) and isinstance(rows, list)
                and any(isinstance(row, dict) and row.get("seasonId") == upcoming["id"]
                        and row.get("category") == category and row.get("mode") == "real"
                        and row.get("seasonStatus") == "upcoming" and row.get("status") == "registered"
                        for row in rows)):
            raise PreflightError("Registered for the upcoming season. Check again after it opens.",
                                 "UPCOMING_ONLY")
        if season is None:
            raise PreflightError("No active season. Check the timeline and join before the next start.",
                                 "NO_ACTIVE_SEASON")
        if enrolled.get("code") == "WALLET_NOT_FOUND":
            raise PreflightError("Check the category and confirm enrollment using Join Season before the next "
                                 "opening. A linked wallet alone does not enroll you.", "WALLET_NOT_FOUND")
        raise PreflightError("Check your league wallet and enrollment in AudaceFi.", "WALLET_UNAVAILABLE")
    season = _object(season)
    if discover:
        season_id = season.get("id")
        if (not isinstance(season_id, str) or not SEASON_ID.fullmatch(season_id)
                or not isinstance(wallet, str) or not PUBLIC_KEY.fullmatch(wallet)):
            raise PreflightError("The active season or enrolled wallet is missing or invalid.")
    if (season.get("id"), season.get("status"), season.get("executionMode")) != (
        season_id, "active", "devnet_onchain",
    ):
        raise PreflightError("Check the active on-chain Devnet season ID and dates.", "SEASON_MISMATCH")
    starts_at = _timestamp(season.get("startsAt"))
    ends_at = _timestamp(season.get("endsAt"))
    _check_window(as_of, starts_at, ends_at, current)
    wire_category = category.replace("-", "_")
    if (
        enrolled.get("state") != "ok"
        or enrolled.get("walletAddress") != wallet
        or enrolled.get("seasonId") != season_id
        or enrolled.get("category") != wire_category
        or enrolled.get("mode") != "real"
        or enrolled.get("seasonExecutionMode") != "devnet_onchain"
    ):
        raise PreflightError("Verify the wallet registered for this season and category.", "WALLET_MISMATCH")
    if discover:
        registrations = state.get("registrations")
        if not isinstance(registrations, list) or not any(
            isinstance(row, dict) and row.get("seasonId") == season_id and row.get("mode") == "real"
            and row.get("category") == category and row.get("seasonStatus") == "active"
            and row.get("status") == "materialized" and row.get("walletAddress") == wallet
            for row in registrations
        ):
            raise PreflightError("Confirm your league registration and linked wallet in AudaceFi.",
                                 "REGISTRATION_UNVERIFIED")
        balance = enrolled.get("nativeSolBalance")
        if (enrolled.get("gasApplicable") is not True or type(balance) not in (float, int)
                or not 0 <= balance < float("inf")):
            raise PreflightError("The fee balance is unknown. Check native devnet SOL in your league wallet.",
                                 "GAS_UNKNOWN")
        if balance == 0:
            raise PreflightError("Check devnet funding. Native SOL is required for fees.", "GAS_EMPTY")
    allowlist = _object(read_json(allowlist_path))
    if (
        allowlist.get("seasonId") != season_id
        or allowlist.get("category") != wire_category
        or allowlist.get("allowlistFrozen") is not True
    ):
        raise PreflightError("Wait for the frozen list for this season and category.", "ALLOWLIST_UNAVAILABLE")
    assets = _eligible_assets(allowlist.get("tokens"))
    _check_window(as_of, starts_at, ends_at, now or datetime.now(timezone.utc))
    return season_id, wallet, assets


def discover_league(*, category, read_json, now=None):
    """Return read-only setup hints. Never select an asset or authorize execution."""
    if category not in CATEGORIES:
        raise PreflightError("Select degen or crypto-bro.")
    if now is not None and (not isinstance(now, datetime) or now.utcoffset() is None):
        raise PreflightError("The discovery clock must include a time zone.")
    me = _object(read_json("/api/v1/me"))
    account = _object(me.get("account"))
    actor = account.get("participantType")
    if actor not in ("ai_agent", "trading_bot") or account.get("status") != "active":
        raise PreflightError("Use your active AI agent or trading bot account.", "ACCOUNT_TYPE")
    if me.get("onboardingComplete") is not True:
        raise PreflightError("Finish onboarding, then link a wallet and join a season.", "ONBOARDING")
    if not account.get("participantTypeDeclaredAt"):
        raise PreflightError("Ask support to verify the account type declaration.", "DECLARATION_REQUIRED")
    _timestamp(account["participantTypeDeclaredAt"])
    recipients = _object(me.get("recipientWalletAddresses"))
    wire = category.replace("-", "_")
    if wire in recipients and recipients[wire] is None:
        raise PreflightError("Open Join Season, link your own wallet for this category and confirm enrollment "
                             "before the season opens.", "LINK_WALLET")
    recipient = recipients.get(wire)
    if not isinstance(recipient, str) or not PUBLIC_KEY.fullmatch(recipient):
        raise PreflightError("Verify the wallet linked to this category in AudaceFi.", "WALLET_UNAVAILABLE")
    season_id, wallet, assets = _context(category, read_json, now, discover=True, wallet=recipient)
    if not assets:
        raise PreflightError("No unambiguous eligible spot asset is available for USDC.", "NO_PAIR")
    return {
        "status": "DISCOVERED", "executionAuthorized": False, "actor": actor,
        "category": category, "seasonId": season_id, "walletHint": wallet[:4] + "..." + wallet[-4:],
        "executeScope": "unverified",
        "eligibleAssets": dict(sorted(assets.items())), "quote": "USDC",
        "next": "Verify the full wallet in AudaceFi, approve a pair and run the pinned preflight. "
                "Check execute scope and gateway approval separately.",
    }


def check_league(*, category, season_id, wallet, asset_mint, symbol, read_json, now=None):
    """Return after a fresh scope and pair check, or raise PreflightError."""
    symbol = normalize_spot_symbol(symbol)
    if (
        category not in CATEGORIES
        or not isinstance(season_id, str) or not SEASON_ID.fullmatch(season_id)
        or not isinstance(wallet, str) or not PUBLIC_KEY.fullmatch(wallet)
        or not isinstance(asset_mint, str) or not PUBLIC_KEY.fullmatch(asset_mint)
        or asset_mint == USDC_MINT
        or symbol is None
        or symbol == "USDC"
    ):
        raise PreflightError("Provide a valid category, season ID, league wallet and spot asset.")
    if now is not None and (not isinstance(now, datetime) or now.utcoffset() is None):
        raise PreflightError("The preflight clock must include a time zone.")

    _, _, assets = _context(category, read_json, now, season_id=season_id.lower(), wallet=wallet)
    if assets.get(symbol) != asset_mint:
        raise PreflightError("Check the symbol and exact mint against the frozen list.", "PAIR_MISMATCH")


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--live", action="store_true", required=True, help="Read the official API.")
    parser.add_argument("--category", choices=CATEGORIES, required=True)
    parser.add_argument("--discover", action="store_true", help="List setup hints without selecting a pair.")
    parser.add_argument("--season-id")
    parser.add_argument("--wallet", help="Enrolled league wallet public address.")
    parser.add_argument("--asset-mint", help="Approved spot asset's canonical mint.")
    parser.add_argument("--symbol", help="Approved spot asset's symbol.")
    args = parser.parse_args()
    pins = (args.season_id, args.wallet, args.asset_mint, args.symbol)
    if args.discover and any(value is not None for value in pins):
        parser.error("Use --discover separately from the pinned preflight.")
    if not args.discover and not all(pins):
        parser.error("Use --discover or provide --season-id, --wallet, --asset-mint and --symbol.")
    print("Use your current key. First use of a replacement key can revoke its predecessor.",
          file=sys.stderr)
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", GetPassWarning)
            api_key = getpass("AudaceFi API key with read scope: ")
        reader = sandbox_reader(api_key)
        if args.discover:
            print(json.dumps(discover_league(category=args.category, read_json=reader)))
            return 0
        check_league(
            category=args.category, season_id=args.season_id, wallet=args.wallet,
            asset_mint=args.asset_mint, symbol=args.symbol, read_json=reader,
        )
    except (EOFError, GetPassWarning, KeyboardInterrupt):
        error = PreflightError("An interactive key prompt is required.", "INTERACTIVE_KEY_REQUIRED")
    except PreflightError as exc:
        error = exc
    else:
        print("League preflight passed. Season, wallet and pair verified. Execution remains separate.")
        return 0
    if args.discover:
        print(json.dumps({"status": "HOLD", "executionAuthorized": False,
                          "code": error.code, "next": str(error)}))
    else:
        print(f"HOLD - {error.code}: {error}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
