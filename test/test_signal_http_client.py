import http.client
import json
import sys
import unittest
import uuid
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "examples"))
from signal_http_client import SignalReply, prepare_signal, prepare_strategy_transition, read_run_scope, send_signal


TOKEN = "a" * 32
SCOPE = "1" * 64
FIELDS = {
    "signal_id": "event-0001", "sequence": 1, "side": "long",
    "target_bps": 2, "expires_at_ms": 1_800_000_000_000,
}
RANKED_RECEIPT = {
    "status": "ranked", "ranked": True, "simulatedFeeBps": 20, "positionAfterRaw": "100",
    "signalId": "event-0001", "sequence": 1,
    "operationKey": "a" * 64, "intentId": "-".join(("00000001", "0000", "4000", "8000", "000000000000")),
    "txid": "3" * 88, "seasonId": str(uuid.UUID(int=4)), "accountId": str(uuid.UUID(int=3)),
    "division": "A", "rank": 1, "asOf": "2026-01-01T10:00:00.000Z",
    "amountInRaw": "1000", "amountOutRaw": "100", "feeRaw": "2",
}


def prepare(instrument="spot-strategy", **overrides):
    return prepare_signal(instrument, {"spot-strategy": "PILOT"}, **{**FIELDS, **overrides})


def stub_response(http_status, body, **overrides):
    raw = body if isinstance(body, bytes) else json.dumps(body).encode("utf-8")
    headers = {"Content-Type": "application/json", "Content-Length": str(len(raw)), **overrides}
    response = Mock(status=http_status)
    response.getheader.side_effect = headers.get
    response.read.side_effect = lambda size: raw[:size]
    return response


class StrategyTransitionTest(unittest.TestCase):
    def transition(self, instrument, symbol_map, **overrides):
        fields = {name: value for name, value in FIELDS.items() if name != "side"}
        return prepare_strategy_transition(instrument, symbol_map,
                                           **{**fields, "previous": "flat", "current": "long", **overrides})

    def test_explicit_futures_options_and_prediction_ids_use_existing_wire_bytes(self):
        for instrument in (
            "cme:NQ:202612",
            "cboe:SPY:20270115:00500000:P",
            "prediction:market-17:outcome-no",
        ):
            with self.subTest(instrument=instrument):
                policy = {instrument: "PILOT"}
                self.assertEqual(self.transition(instrument, policy), prepare())
                self.assertEqual(self.transition(instrument, policy, previous="long", current="flat",
                                                 signal_id="event-0002", sequence=2),
                                 prepare(side="flat", target_bps=0, signal_id="event-0002", sequence=2))

    def test_unsupported_decisions_and_unmapped_instruments_are_refused(self):
        instrument = "prediction:market-17:outcome-no"
        policy = {instrument: "PILOT"}
        for supplied, state in (("prediction:market-17:outcome-yes", "flat"),
                                (instrument.upper(), "long"), ("", "long"),
                                (instrument, "hedged"), (instrument, "unknown")):
            with self.subTest(instrument=supplied, state=state), self.assertRaises(ValueError):
                self.transition(supplied, policy, current=state)
        with self.assertRaises(ValueError):
            self.transition(instrument, policy, previous="pending", current="flat")

    def test_repeated_confirmed_states_emit_no_signal(self):
        instrument = "cme:NQ:202612"
        for state in ("flat", "long"):
            with self.subTest(state=state):
                self.assertIsNone(self.transition(instrument, {instrument: "PILOT"}, previous=state, current=state))

    def test_two_sources_cannot_share_a_spot_position(self):
        with self.assertRaises(ValueError):
            self.transition("cme:ES:202612", {"cme:ES:202612": "PILOT", "cme:NQ:202612": "PILOT"},
                            previous="long", current="flat")

    def test_short_to_flat_requires_explicit_opt_in_and_a_confirmed_long(self):
        instrument = "cme:NQ:202612"
        policy = {instrument: "PILOT"}
        for previous, opt_in in (("long", False), ("flat", True), ("long", "true")):
            with self.subTest(previous=previous, opt_in=opt_in), self.assertRaises(ValueError):
                self.transition(instrument, policy, previous=previous, current="short", short_to_flat=opt_in)
        self.assertEqual(self.transition(instrument, policy, previous="long", current="short", short_to_flat=True),
                         prepare(side="flat", target_bps=0))


class SignalHttpClientTest(unittest.TestCase):
    def setUp(self):
        self.connection_type = self.enterContext(patch("signal_http_client.http.client.HTTPConnection"))
        self.connection = self.connection_type.return_value
        self.payload = prepare()

    def send(self, response, **options):
        self.connection.getresponse.return_value = response
        return send_signal(self.payload, port=8787, token=TOKEN, run_scope=SCOPE, **options)

    def test_long_and_flat_use_explicit_mapping_and_stable_identity(self):
        self.assertEqual(prepare(), self.payload)
        self.assertEqual(json.loads(self.payload), {
            "id": "event-0001", "sequence": 1, "symbol": "PILOT", "side": "long",
            "targetBps": 2, "expiresAtMs": 1_800_000_000_000,
        })
        flat = json.loads(prepare(side="flat", target_bps=0, signal_id="event-0002", sequence=2))
        self.assertEqual((flat["side"], flat["targetBps"], flat["sequence"]), ("flat", 0, 2))

    def test_unmapped_instruments_shorts_and_invalid_sequences_never_send(self):
        for parameters in ({"instrument": "NQ"}, {"side": "short"}, {"sequence": True}, {"side": "flat"}):
            with self.subTest(parameters=parameters), self.assertRaises(ValueError):
                prepare(**parameters)
        self.connection_type.assert_not_called()

    def test_producer_normalizes_degen_labels_and_refuses_ambiguous_mappings(self):
        for symbol in ("$WIF", "LMAO!", "Old Slerf"):
            with self.subTest(symbol=symbol):
                payload = prepare_signal("market", {"market": symbol}, **FIELDS)
                self.assertEqual(json.loads(payload)["symbol"], symbol.upper())
                with self.assertRaises(ValueError):
                    prepare_signal("market", {"market": symbol, "other": symbol.lower()}, **FIELDS)
        for symbol in (" OLD SLERF", "OLD  SLERF", "OLD\tSLERF", "OLD\n", "X" * 17):
            with self.subTest(symbol=symbol), self.assertRaises(ValueError):
                prepare_signal("market", {"market": symbol}, **FIELDS)
        self.connection_type.assert_not_called()

    def test_sends_exact_body_once_to_fixed_loopback_endpoint(self):
        receipt = RANKED_RECEIPT
        self.assertEqual(self.send(stub_response(200, receipt)), SignalReply("ranked", receipt=receipt))
        self.connection_type.assert_called_once_with("127.0.0.1", 8787, timeout=65)
        self.connection.request.assert_called_once_with("POST", "/signal", body=self.payload, headers={
            "Authorization": "Bearer " + TOKEN,
            "Content-Type": "application/json",
            "Content-Length": str(len(self.payload)),
            "X-AudaceFi-Run-Scope": SCOPE,
        })
        self.connection.close.assert_called_once_with()

    def test_reports_pending_and_busy_without_retrying(self):
        pending = {"status": "ranking-pending", "ranked": False, "operationKey": "a" * 64,
                   "signalId": "event-0001", "sequence": 1}
        self.assertEqual(self.send(stub_response(200, {**pending, "detail": "private"})),
                         SignalReply("ranking-pending", receipt=pending))
        self.assertEqual(self.send(stub_response(429, {"status": "rejected", "code": "SIGNAL_IN_PROGRESS"},
                                                  **{"Retry-After": "1"})), SignalReply("busy", 1))
        self.assertEqual(self.connection.request.call_count, 2)

    def test_preserves_the_operation_key_on_a_matching_review_receipt(self):
        receipt = {"status": "review-required", "ranked": False, "signalId": "event-0001",
                   "sequence": 1, "operationKey": "7" * 64}
        self.assertEqual(self.send(stub_response(200, receipt)), SignalReply("review-required", receipt=receipt))
        self.assertEqual(self.connection.request.call_count, 1)

    def test_unranked_requires_operation_identity_and_sanitizes_closure(self):
        partial = {"ranked": False, "signalId": "event-0001", "sequence": 1}
        for status in ("review-required", "ranking-pending", "finality-pending", "closed-unranked"):
            self.assertEqual(self.send(stub_response(200, {**partial, "status": status})), SignalReply("unknown"))
        valid = {**partial, "operationKey": "f" * 64, "status": "closed-unranked", "reason": "unsent",
                 "positionAfterRaw": "0"}
        self.assertEqual(self.send(stub_response(200, {**valid, "detail": "private"})),
                         SignalReply("closed-unranked", receipt=valid))
        for change in ({"reason": "other"}, {"positionAfterRaw": str(2**64)}, {"intentId": 2}, {"txid": ""}):
            self.assertEqual(self.send(stub_response(200, {**valid, **change})), SignalReply("unknown"))

    def test_scope_discovery_and_mismatch_never_resubmit(self):
        self.connection.getresponse.return_value = stub_response(200, {"runScope": SCOPE})
        self.assertEqual(read_run_scope(port=8787, token=TOKEN), SCOPE)
        self.connection.request.assert_called_once_with("GET", "/scope", headers={"Authorization": "Bearer " + TOKEN})
        self.assertEqual(self.send(stub_response(409, {"status": "rejected", "code": "SIGNAL_RUN_SCOPE_MISMATCH"})),
                         SignalReply("scope-mismatch"))
        self.assertEqual(self.connection.request.call_count, 2)

    def test_timeout_has_unknown_outcome_and_does_not_retry(self):
        self.connection.getresponse.side_effect = http.client.RemoteDisconnected("synthetic private detail")
        self.assertEqual(send_signal(self.payload, port=8787, token=TOKEN, run_scope=SCOPE), SignalReply("unknown"))
        self.connection.request.assert_called_once()

    def test_duplicate_fee_fields_cannot_confirm_a_trade(self):
        raw = b'{"simulatedFeeBps":10,' + json.dumps(RANKED_RECEIPT).encode()[1:]
        self.assertEqual(self.send(stub_response(200, raw)), SignalReply("unknown"))

    def test_scope_and_post_use_an_independently_configured_fee(self):
        scope = {"runScope": SCOPE, "simulatedFeeBps": 10}
        self.connection.getresponse.return_value = stub_response(200, scope)
        self.assertEqual(read_run_scope(port=8787, token=TOKEN, expected_fee_bps=10), SCOPE)
        for reply, pin in ((scope, 20), ({"runScope": SCOPE}, 10), ({**scope, "simulatedFeeBps": 10.0}, 10),
                           ({**scope, "simulatedFeeBps": "10"}, 10), ({**scope, "extra": 1}, 10)):
            self.connection.getresponse.return_value = stub_response(200, reply)
            with self.subTest(reply=reply, pin=pin), self.assertRaises(RuntimeError):
                read_run_scope(port=8787, token=TOKEN, expected_fee_bps=pin)
        self.connection.request.reset_mock()
        refusal = {"status": "rejected", "code": "SIGNAL_FEE_MISMATCH"}
        self.assertEqual(self.send(stub_response(409, refusal), expected_fee_bps=10), SignalReply("fee-mismatch"))
        self.connection.request.assert_called_once()
        request = self.connection.request.call_args
        self.assertEqual(request.kwargs["headers"]["X-AudaceFi-Expected-Fee-Bps"], "10")
        self.assertEqual(request.kwargs["body"], self.payload)

    def test_invalid_fee_pins_never_reach_the_receiver(self):
        for pin in (None, 0, 50, True, 10.0, "20"):
            with self.subTest(pin=pin):
                with self.assertRaises(ValueError):
                    read_run_scope(port=8787, token=TOKEN, expected_fee_bps=pin)
                with self.assertRaises(ValueError):
                    self.send(stub_response(200, RANKED_RECEIPT), expected_fee_bps=pin)
        self.connection_type.assert_not_called()

    def test_ten_bps_receipts_check_both_legs_and_integer_rounding(self):
        entry = {**RANKED_RECEIPT, "simulatedFeeBps": 10, "feeRaw": "1"}
        for side, receipt in (
            ("long", entry),
            ("long", {**entry, "amountInRaw": "999", "feeRaw": "0"}),
            ("flat", {**entry, "amountInRaw": "100", "amountOutRaw": "999", "positionAfterRaw": "0"}),
        ):
            with self.subTest(side=side, fee=receipt["feeRaw"]):
                self.payload = prepare(side=side, target_bps=2 if side == "long" else 0)
                self.assertEqual(self.send(stub_response(200, receipt), expected_fee_bps=10),
                                 SignalReply("ranked", receipt=receipt))
                self.assertEqual(self.send(stub_response(200, receipt)), SignalReply("unknown"))
                for change in ({"simulatedFeeBps": 10.0}, {"feeRaw": "2"}, {"simulatedFeeBps": 20}):
                    self.assertEqual(self.send(stub_response(200, {**receipt, **change}), expected_fee_bps=10),
                                     SignalReply("unknown"))
        self.payload = prepare()
        self.assertEqual(self.send(stub_response(200, RANKED_RECEIPT), expected_fee_bps=10), SignalReply("unknown"))

    def test_ranked_requires_expected_fee_position_and_trade_identifiers(self):
        for receipt in (
            {"status": "ranked", "ranked": True},
            {**RANKED_RECEIPT, "simulatedFeeBps": 10},
            {**RANKED_RECEIPT, "positionAfterRaw": "00"},
            {**RANKED_RECEIPT, "positionAfterRaw": "0"},
            {**RANKED_RECEIPT, "signalId": "event-0002"},
            {**RANKED_RECEIPT, "sequence": 2},
            {**RANKED_RECEIPT, "positionAfterRaw": "18446744073709551616"},
            {**RANKED_RECEIPT, "txid": ""},
            {**RANKED_RECEIPT, "rank": 0},
            {**RANKED_RECEIPT, "feeRaw": "1"},
            {**RANKED_RECEIPT, "amountOutRaw": "99"},
            {**RANKED_RECEIPT, "accountId": None},
            {**RANKED_RECEIPT, "seasonId": None},
        ):
            with self.subTest(receipt=receipt):
                self.assertEqual(self.send(stub_response(200, receipt)), SignalReply("unknown"))

    def test_flat_checks_the_gross_usdc_fee_and_discards_unknown_fields(self):
        self.payload = prepare(side="flat", target_bps=0)
        flat = {**RANKED_RECEIPT, "amountInRaw": "100", "amountOutRaw": "998", "positionAfterRaw": "0"}
        self.assertEqual(self.send(stub_response(200, {**flat, "detail": "private"})),
                         SignalReply("ranked", receipt=flat))
        for change in ({"positionAfterRaw": "1"}, {"feeRaw": "3"}, {"amountOutRaw": str(2**64 - 1)}):
            with self.subTest(change=change):
                self.assertEqual(self.send(stub_response(200, {**flat, **change})), SignalReply("unknown"))

    def test_untrusted_responses_never_return_details_or_trigger_a_redirect(self):
        response_cases = (
            stub_response(504, {"status": "unknown", "detail": "synthetic private detail"}),
            stub_response(307, {"status": "ranked", "ranked": True}, Location="https://elsewhere.invalid"),
            stub_response(200, {"status": "ranked", "ranked": True}, **{"Content-Length": "2048"}),
            stub_response(200, {"status": "ranked", "ranked": True}, **{"Content-Length": "4097"}),
            stub_response(200, {"status": "ranked", "ranked": False}),
            stub_response(200, b"not json"),
        )
        for response in response_cases:
            with self.subTest(response=response.status):
                self.assertEqual(self.send(response), SignalReply("unknown"))
        self.assertEqual(self.connection.request.call_count, len(response_cases))

    def test_invalid_credentials_or_payload_never_open_a_connection(self):
        for arguments in ({"token": "a\n"}, {"port": 0}, {"payload": self.payload + b"\n"}):
            with self.subTest(arguments=arguments), self.assertRaises(ValueError):
                send_signal(**{**{"payload": self.payload, "port": 8787, "token": TOKEN, "run_scope": SCOPE}, **arguments})
        self.connection_type.assert_not_called()


if __name__ == "__main__":
    unittest.main()
