from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
import json
import sys
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch
from uuid import UUID

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "examples"))
from league_preflight import PreflightError, USDC_MINT, check_league, discover_league, main, sandbox_reader


SEASON = str(UUID(int=1, version=4))
OTHER_SEASON = str(UUID(int=2, version=4))
WALLET = "3" * 44
ASSET = "4" * 44
NOW = datetime(2026, 1, 1, 12, tzinfo=timezone.utc)


class LeaguePreflightTest(unittest.TestCase):
    def setUp(self):
        self.configure("degen")

    def configure(self, category):
        self.category = category
        self.wire_category = category.replace("-", "_")
        self.state = {
            "asOf": "2026-01-01T11:59:50.000Z",
            "mode": "real",
            "category": category,
            "season": {"active": {
                "id": SEASON,
                "status": "active",
                "executionMode": "devnet_onchain",
                "startsAt": "2026-01-01T10:00:00.000Z",
                "endsAt": "2026-01-01T14:00:00.000Z",
            }},
            "wallet": {
                "state": "ok",
                "mode": "real",
                "seasonExecutionMode": "devnet_onchain",
                "category": self.wire_category,
                "seasonId": SEASON,
                "walletAddress": WALLET,
            },
        }
        self.allowlist = {
            "seasonId": SEASON,
            "category": self.wire_category,
            "allowlistFrozen": True,
            "tokens": [
                {"mint": ASSET, "symbol": "Pilot", "decimals": 5, "eligible": True, "exempt": False},
                {"mint": USDC_MINT, "symbol": "USDC", "decimals": 6, "eligible": False, "exempt": True},
            ],
        }
        self.reads = []
        self.me = {
            "account": {"participantType": "ai_agent", "status": "active",
                        "participantTypeDeclaredAt": "2025-11-01T10:00:00.000Z", "pseudo": "private-value"},
            "onboardingComplete": True,
            "recipientWalletAddresses": {self.wire_category: WALLET},
        }
        self.state["registrations"] = [{
            "seasonId": SEASON, "seasonStatus": "active", "mode": "real",
            "category": category, "walletAddress": WALLET, "status": "materialized",
        }]
        self.state["wallet"].update(gasApplicable=True, nativeSolBalance=0.01)
        self.state_path = f"/api/v1/me/state?category={category}&mode=real"
        self.allowlist_path = f"/api/v1/me/allowlist?category={self.wire_category}&mode=real"

    def read_json(self, path):
        self.reads.append(path)
        return {"/api/v1/me": self.me, self.state_path: self.state, self.allowlist_path: self.allowlist}[path]

    def discover(self):
        return discover_league(category=self.category, read_json=self.read_json, now=NOW)

    def test_discovery_masks_identity_and_never_approves_execution(self):
        for category, actor in (("crypto-bro", "ai_agent"), ("degen", "trading_bot")):
            with self.subTest(category=category):
                self.configure(category)
                self.me["account"]["participantType"] = actor
                report = self.discover()
                self.assertEqual(self.reads, ["/api/v1/me", self.state_path, self.allowlist_path])
                self.assertEqual(report["status"], "DISCOVERED")
                self.assertEqual(report["actor"], actor)
                self.assertEqual(report["seasonId"], SEASON)
                self.assertEqual(report["eligibleAssets"], {"PILOT": ASSET})
                self.assertIs(report["executionAuthorized"], False)
                self.assertEqual(report["executeScope"], "unverified")
                self.assertNotIn(WALLET, json.dumps(report))
                self.assertNotIn("private-value", json.dumps(report))

    def test_no_season_or_token_read_before_account_and_wallet_checks(self):
        for change, code in (
            ({"onboardingComplete": False}, "ONBOARDING"),
            ({"account": {"status": "active", "participantType": "human"}}, "ACCOUNT_TYPE"),
            ({"account": {"status": "active", "participantType": "ai_agent"}}, "DECLARATION_REQUIRED"),
            ({"recipientWalletAddresses": {"degen": None}}, "LINK_WALLET"),
            ({"recipientWalletAddresses": {"crypto_bro": WALLET}}, "WALLET_UNAVAILABLE"),
        ):
            with self.subTest(code=code):
                self.configure("degen")
                self.me.update(change)
                with self.assertRaises(PreflightError) as caught:
                    self.discover()
                self.assertEqual(caught.exception.code, code)
                self.assertEqual(self.reads, ["/api/v1/me"])

    def test_fails_closed_before_allowlist_for_wrong_registration_wallet_gas_or_clock(self):
        for code, field, value in (
            ("WALLET_MISMATCH", "walletAddress", "5" * 44),
            ("GAS_UNKNOWN", "nativeSolBalance", None),
            ("GAS_EMPTY", "nativeSolBalance", 0),
            ("GAS_UNKNOWN", "nativeSolBalance", True),
            ("GAS_UNKNOWN", "nativeSolBalance", float("nan")),
            ("GAS_UNKNOWN", "gasApplicable", False),
            ("GAS_UNKNOWN", "gasApplicable", "true"),
            ("REGISTRATION_UNVERIFIED", "registrations", []),
            ("STALE_STATE", "asOf", "2026-01-01T11:00:00.000Z"),
        ):
            with self.subTest(code=code, field=field):
                self.configure("degen")
                target = self.state if field in self.state else self.state["wallet"]
                target[field] = value
                with self.assertRaises(PreflightError) as caught:
                    self.discover()
                self.assertEqual(caught.exception.code, code)
                self.assertNotIn(self.allowlist_path, self.reads)

    def test_missing_gas_flag_is_unknown_even_with_positive_balance(self):
        del self.state["wallet"]["gasApplicable"]
        with self.assertRaises(PreflightError) as caught:
            self.discover()
        self.assertEqual(caught.exception.code, "GAS_UNKNOWN")
        self.assertNotIn(self.allowlist_path, self.reads)

    def test_upcoming_registration_is_not_current_and_server_messages_are_private(self):
        self.state["wallet"] = {"state": "unavailable", "code": "WALLET_NOT_FOUND", "message": "untrusted"}
        self.state["season"]["upcoming"] = {"id": OTHER_SEASON}
        row = self.state["registrations"][0]
        row.update(seasonId=OTHER_SEASON, seasonStatus="upcoming", status="registered")
        for expected, category in (("UPCOMING_ONLY", "degen"), ("WALLET_NOT_FOUND", "crypto-bro")):
            row["category"] = category
            with self.assertRaises(PreflightError) as caught:
                self.discover()
            self.assertEqual(caught.exception.code, expected)
            self.assertNotIn("untrusted", str(caught.exception))
        self.state["wallet"]["code"] = "START_SNAPSHOT_UNVERIFIED"
        with self.assertRaises(PreflightError) as caught:
            self.discover()
        self.assertEqual(caught.exception.code, "START_SNAPSHOT_UNVERIFIED")
        self.assertNotIn(self.allowlist_path, self.reads)

    def test_discovery_and_pinned_check_reject_ambiguous_names_and_duplicate_mints(self):
        for change in ({"symbol": "pilot", "mint": "6" * 44}, {"symbol": "OTHER", "mint": ASSET}):
            self.configure("degen")
            self.allowlist["tokens"].append({**self.allowlist["tokens"][0], **change})
            for check in (self.discover, self.check):
                with self.assertRaises(PreflightError):
                    check()

    def test_discovery_cli_does_not_log_key_or_error_body(self):
        out, err = StringIO(), StringIO()
        self.me["recipientWalletAddresses"]["degen"] = None
        with patch.object(sys, "argv", ["preflight", "--live", "--discover", "--category", "degen"]), \
                patch("league_preflight.getpass", return_value="hidden-value"), \
                patch("league_preflight.sandbox_reader", return_value=self.read_json), \
                redirect_stdout(out), redirect_stderr(err):
            self.assertEqual(main(), 1)
        report = json.loads(out.getvalue())
        self.assertEqual((report["status"], report["code"]), ("HOLD", "LINK_WALLET"))
        self.assertIs(report["executionAuthorized"], False)
        self.assertNotIn("hidden-value", out.getvalue() + err.getvalue())
        self.assertIn("replacement", err.getvalue())

    def test_validate_the_entire_list_including_unrelated_token_metadata(self):
        other = {"mint": "6" * 44, "symbol": None, "decimals": None, "eligible": False, "exempt": True}
        self.allowlist["tokens"].append(other)
        self.assertEqual(self.discover()["eligibleAssets"], {"PILOT": ASSET})
        for change in ({"decimals": 10}, {"eligible": None}, {"exempt": "true"}, {"decimals": False}):
            self.allowlist["tokens"][-1] = {**other, **change}
            for check in (self.discover, self.check):
                with self.assertRaises(PreflightError) as caught:
                    check()
                self.assertEqual(caught.exception.code, "INVALID_TOKEN")

    def test_discovery_requires_explicit_live_and_cannot_ignore_pins(self):
        for args in (["--discover"], ["--live", "--discover", "--wallet", WALLET], ["--live"]):
            with patch.object(sys, "argv", ["preflight", "--category", "degen", *args]), \
                    patch("league_preflight.getpass") as prompt, redirect_stderr(StringIO()):
                with self.assertRaises(SystemExit):
                    main()
                prompt.assert_not_called()

    def check(self, symbol="PILOT"):
        return check_league(
            category=self.category,
            season_id=SEASON,
            wallet=WALLET,
            asset_mint=ASSET,
            symbol=symbol,
            read_json=self.read_json,
            now=NOW,
        )

    def assert_state_rejected(self):
        with self.assertRaises(PreflightError):
            self.check()
        self.assertEqual(self.reads, [self.state_path])

    def test_reads_matching_state_and_allowlist_for_both_categories(self):
        for category in ("degen", "crypto-bro"):
            with self.subTest(category=category):
                self.configure(category)
                self.assertIsNone(self.check())
                self.assertEqual(self.reads, [self.state_path, self.allowlist_path])

    def test_refuses_to_continue_without_an_active_season(self):
        self.state["season"]["active"] = None
        self.assert_state_rejected()

    def test_refuses_to_continue_at_the_season_close(self):
        self.state["season"]["active"]["endsAt"] = "2026-01-01T12:00:00.000Z"
        self.assert_state_rejected()

    def test_refuses_stale_state(self):
        self.state["asOf"] = "2026-01-01T11:57:59.000Z"
        self.assert_state_rejected()

    def test_refuses_a_different_wallet(self):
        self.state["wallet"]["walletAddress"] = "5" * 44
        self.assert_state_rejected()

    def test_refuses_an_unfrozen_or_wrong_season_allowlist(self):
        for changes in ({"allowlistFrozen": False}, {"seasonId": OTHER_SEASON}, {"category": "crypto_bro"}):
            with self.subTest(changes=changes):
                self.configure("degen")
                self.allowlist.update(changes)
                with self.assertRaises(PreflightError):
                    self.check()

    def test_refuses_a_denied_asset_or_ambiguous_symbol(self):
        self.allowlist["tokens"][0]["eligible"] = False
        with self.assertRaises(PreflightError):
            self.check()

        self.configure("degen")
        self.allowlist["tokens"].append({"mint": "6" * 44, "symbol": "PILOT", "decimals": 5,
                                         "eligible": True, "exempt": False})
        with self.assertRaises(PreflightError):
            self.check()

    def test_preflight_matches_extended_labels_by_alias_and_mint(self):
        for symbol in ("$WIF", "LMAO!", "Old Slerf"):
            with self.subTest(symbol=symbol):
                self.configure("degen")
                self.allowlist["tokens"][0]["symbol"] = symbol
                self.assertIsNone(self.check(symbol=symbol.upper()))
                self.allowlist["tokens"].append({
                    "mint": "6" * 44, "symbol": symbol.lower(), "decimals": 5,
                    "eligible": True, "exempt": False,
                })
                with self.assertRaises(PreflightError):
                    self.check(symbol=symbol)


class SandboxReaderTest(unittest.TestCase):
    def setUp(self):
        self.key = "_".join(("afk", "d" * 12, "e" * 41 + "-_"))
        self.connection_type = self.enterContext(patch("league_preflight.HTTPSConnection"))
        self.connection = self.connection_type.return_value

    def test_refuses_unrelated_credentials_before_any_request(self):
        for value in ("x" * 64, "header.payload.signature", self.key[:-1], "unrelated_token"):
            with self.assertRaises(PreflightError) as caught:
                sandbox_reader(value)
            self.assertEqual(caught.exception.code, "INVALID_API_KEY")
            self.assertNotIn(value, str(caught.exception))
        self.connection_type.assert_not_called()

    def test_does_not_follow_redirects_or_read_their_payloads(self):
        response = self.connection.getresponse.return_value
        response.status = 302
        read_json = sandbox_reader(self.key)
        with self.assertRaises(PreflightError):
            read_json("/api/v1/me/state?category=degen&mode=real")

        self.connection_type.assert_called_once()
        self.assertEqual(self.connection_type.call_args.args[0], "sandbox.audacefi.app")
        self.connection.request.assert_called_once()
        self.assertEqual(self.connection.request.call_args.args[0], "GET")
        response.read.assert_not_called()
        self.connection.close.assert_called_once()

    def test_rejects_an_absolute_url_before_connecting(self):
        read_json = sandbox_reader(self.key)
        with self.assertRaises(PreflightError):
            read_json("https://other.test/api/v1/me/allowlist?category=degen&mode=real")
        self.connection_type.assert_not_called()

    def test_account_read_has_actionable_errors_and_never_reads_error_bodies(self):
        response = self.connection.getresponse.return_value
        for status in (401, 403, 404, 409, 429, 500):
            response.status = status
            with self.assertRaises(PreflightError) as caught:
                sandbox_reader(self.key)("/api/v1/me")
            self.assertEqual(caught.exception.code, f"HTTP_{status}")
            self.assertNotIn(self.key, str(caught.exception))
            self.assertEqual(self.connection.request.call_args.args, ("GET", "/api/v1/me"))
            response.read.assert_not_called()


if __name__ == "__main__":
    unittest.main()
