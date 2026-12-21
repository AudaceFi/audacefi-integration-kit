"""Exercise the Python runner and built gateway offline after npm run build."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
HARNESS = (ROOT / "test" / "ranked-harness.ts").as_uri()
GUARD = (ROOT / "scripts" / "offline-guard.mjs").as_uri()


def run_isolated(category, actor, fee_bps):
    """Return both receipts from a disposable operator with no fee override on the command line."""
    with tempfile.TemporaryDirectory() as temporary:
        directory = Path(temporary).resolve()
        operator = directory / "operator.mjs"
        arguments = ", ".join(json.dumps(item) for item in (str(directory), category, actor, fee_bps))
        operator.write_text(
            f"import {{ offlineRankedOperator }} from {json.dumps(HARNESS)};\n"
            f"export default await offlineRankedOperator({arguments});\n",
            encoding="utf-8",
        )
        run = directory / "run"
        result = subprocess.run(
            [sys.executable, "-B", "-E", str(ROOT / "examples" / "ranked-signal.py"),
             "--operator", str(operator), "--run-dir", str(run), "--symbol", "TEST",
             "--target-bps", "2000", "--timeout", "30"],
            cwd=ROOT, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=90,
            env={**os.environ, "NODE_OPTIONS": f"--import={GUARD}"},
        )
        if result.returncode or not (directory / "verified").is_file():
            raise AssertionError(f"Offline gateway did not verify both legs (exit {result.returncode}). {result.stderr}")
        receipts = [json.loads(line) for line in result.stdout.splitlines()]
        for side, receipt in zip(("long", "flat"), receipts, strict=True):
            signal = json.loads((run / f"{side}.json").read_bytes())
            if receipt["signalId"] != signal["id"] or receipt["sequence"] != signal["sequence"]:
                raise AssertionError(f"The {side} receipt does not identify its saved signal.")
        return receipts


class OfflineRankedRunnerTest(unittest.TestCase):
    def check_round_trip(self, category, actor, fee_bps):
        long, flat = run_isolated(category, actor, fee_bps)
        amounts = {
            10: [("1000000", "499500", "1000", "499500"), ("499500", "998001", "999", "0")],
            20: [("1000000", "499000", "2000", "499000"), ("499000", "996004", "1996", "0")],
        }
        for i, receipt in enumerate((long, flat)):
            self.assertEqual(receipt["side"], ("long", "flat")[i])
            self.assertEqual(receipt["sequence"], i + 1)
            self.assertIs(receipt["ranked"], True)
            self.assertEqual(receipt["status"], "ranked")
            self.assertEqual((receipt["division"], receipt["rank"]), ("B", 3))
            self.assertEqual(receipt["simulatedFeeBps"], fee_bps)
            self.assertEqual((receipt["amountInRaw"], receipt["amountOutRaw"], receipt["feeRaw"],
                              receipt["positionAfterRaw"]), amounts[fee_bps][i])
        for key in ("signalId", "operationKey", "intentId", "txid"):
            self.assertNotEqual(long[key], flat[key])
        for key in ("accountId", "seasonId"):
            self.assertEqual(long[key], flat[key])

    def test_ten_bps_from_the_profile_on_both_leagues_and_actor_types(self):
        for category in ("degen", "crypto-bro"):
            for actor in ("trading_bot", "ai_agent"):
                with self.subTest(category=category, actor=actor):
                    self.check_round_trip(category, actor, 10)

    def test_original_twenty_bps_profile(self):
        self.check_round_trip("crypto-bro", "trading_bot", 20)


if __name__ == "__main__":
    unittest.main()
