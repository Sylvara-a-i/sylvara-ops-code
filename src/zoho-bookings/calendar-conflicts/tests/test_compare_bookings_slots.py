"""Synthetic, provider-free regression cases for both Bookings views."""

import copy
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from compare_bookings_slots import compare_availability


def stamp(hhmm, day="02"):
    return f"2030-01-{day}T{hhmm}:00Z"


NOW = stamp("10:08", "01")


def packet(mode="fixed"):
    scope = dict(environment="synthetic", organization_ref="org", workspace_ref="workspace",
                 service_ref="service", staff_ref="staff", day="2030-01-02", timezone="UTC",
                 mode=mode, duration_minutes=20, interval_minutes=15,
                 pre_buffer_minutes=5, post_buffer_minutes=5)
    window = dict(start=stamp("00:00"), end=stamp("00:00", "03"))
    baseline = ["09:45", "10:00", "10:15", "10:30", "10:45"]
    blocked = ["09:45", "10:45"]
    oracle = None
    if mode == "adjusted":
        oracle = dict(basis="verified_gap_start", prepared_at=stamp("09:59", "01"),
                      complete=True, free_windows=[
                          dict(start=stamp("09:40"), end=stamp("11:20"))])
        blocked = ["09:45", "10:40", "10:55"]
    plan = dict(scope=scope, window=window, fixture=dict(start=stamp("10:15"), end=stamp("10:35")),
                freshness_seconds=600, adjusted_expectation=oracle)
    observations = []
    for phase, times, slots in (("baseline", ["10:00", "10:01"], baseline),
                                ("blocked", ["10:03", "10:04"], blocked),
                                ("restored", ["10:06", "10:07"], baseline)):
        for view, time in zip(("staff", "public"), times):
            observations.append(dict(scope=scope.copy(), window=window.copy(), phase=phase,
                                     view=view, observed_at=stamp(time, "01"), status="ok",
                                     complete=True, starts=[stamp(s) for s in slots]))
    return plan, dict(blocked_at=stamp("10:02", "01"), restored_at=stamp("10:05", "01"),
                      observations=observations)


class CompareBookingsSlots(unittest.TestCase):
    def result(self, plan, evidence):
        return compare_availability(plan, evidence, now=NOW)

    def test_fixed_and_adjusted_complete_sets(self):
        for mode, count in (("fixed", 2), ("adjusted", 3)):
            plan, evidence = packet(mode)
            evidence["observations"].reverse()
            for row in evidence["observations"]:
                row["starts"].reverse()
            result = self.result(plan, evidence)
            self.assertEqual(result["status"], "matched", result)
            self.assertEqual((result["baseline_count"], result["blocked_count"],
                              result["restored_count"]), (5, count, 5))
            self.assertFalse(any(result[k] for k in ("booking_authorized", "live_coverage_qualified",
                                                     "provider_changes_made", "provider_access_verified")))

    def test_fixed_half_open_and_buffers(self):
        plan, evidence = packet()
        for part in [plan, *evidence["observations"]]:
            part["scope"]["interval_minutes"] = 5
        # Both padded appointments touch the fixture exactly at their outer boundary.
        for row in evidence["observations"]:
            row["starts"].extend([stamp("09:50"), stamp("10:40")])
        self.assertEqual(self.result(plan, evidence)["status"], "matched")
        for row in evidence["observations"]:
            if row["phase"] == "blocked":
                row["starts"].append(stamp("10:00"))
        self.assertEqual(self.result(plan, evidence)["reason"], "blocked_grid_mismatch")

    def test_complete_empty_blocked_day(self):
        plan, evidence = packet()
        for row in evidence["observations"]:
            row["starts"] = [] if row["phase"] == "blocked" else [plan["fixture"]["start"]]
        self.assertEqual(self.result(plan, evidence)["status"], "matched")
        evidence["observations"][2]["complete"] = False
        self.assertEqual(self.result(plan, evidence)["reason"], "incomplete_read")

    def test_equal_counts_or_agreement_do_not_substitute_for_exact_sets(self):
        for phase, code in (("blocked", "blocked_grid_mismatch"), ("restored", "restoration_mismatch")):
            plan, evidence = packet("adjusted")
            for row in evidence["observations"]:
                if row["phase"] == phase:
                    row["starts"][0] = stamp("14:00")
            self.assertEqual(self.result(plan, evidence)["reason"], code)

    def test_adjusted_cannot_silently_use_fixed_subtraction(self):
        plan, evidence = packet("adjusted")
        for row in evidence["observations"]:
            if row["phase"] == "blocked":
                row["starts"] = [stamp("09:45"), stamp("10:45")]
        self.assertEqual(self.result(plan, evidence)["reason"], "blocked_grid_mismatch")

    def test_adjusted_requires_independent_complete_baseline_and_rule(self):
        plan, evidence = packet("adjusted")
        for change in (dict(basis="unknown"), dict(complete=False),
                       dict(prepared_at=evidence["blocked_at"]), dict(free_windows=[]),
                       dict(free_windows=[dict(start=stamp("10:00"), end=stamp("11:20"))]),
                       dict(free_windows=[dict(start=stamp("09:40"), end=stamp("10:00")),
                                          dict(start=stamp("10:00"), end=stamp("11:20"))])):
            with self.subTest(change=change):
                trial = copy.deepcopy(plan)
                trial["adjusted_expectation"].update(change)
                self.assertEqual(self.result(trial, evidence)["status"], "held")
        plan["adjusted_expectation"] = None
        self.assertEqual(self.result(plan, evidence)["status"], "held")

    def test_scope_day_and_capture_quality(self):
        for change in (dict(staff_ref="other"), dict(service_ref="pool"), dict(workspace_ref="elsewhere"),
                       dict(timezone="Any/Unknown"), dict(day="2030-01-03"), dict(mode="adjusted"),
                       dict(pre_buffer_minutes=True), dict(interval_minutes=30)):
            plan, evidence = packet()
            evidence["observations"][0]["scope"].update(change)
            self.assertEqual(self.result(plan, evidence)["status"], "held", change)
        for change in (dict(complete=False), dict(status="partial"), dict(phase="restored"),
                       dict(view="public"), dict(observed_at=stamp("09:45", "01")),
                       dict(observed_at=stamp("10:03", "01")), dict(starts=[stamp("10:00")] * 2),
                       dict(starts=["2030-01-02T10:00:00"]), dict(starts=[stamp("10:00")]),
                       dict(window=dict(start=stamp("09:00"), end=stamp("17:00")))):
            plan, evidence = packet()
            evidence["observations"][0].update(change)
            self.assertEqual(self.result(plan, evidence)["status"], "held", change)

    def test_missing_observation_future_transition_and_unoffered_fixture(self):
        plan, evidence = packet()
        self.assertEqual(self.result(plan, dict(evidence, observations=evidence["observations"][:-1]))
                         ["status"], "held")
        self.assertEqual(self.result(plan, dict(evidence, restored_at=stamp("10:10", "01")))
                         ["status"], "held")
        plan["fixture"] = dict(start=stamp("12:00"), end=stamp("12:20"))
        self.assertEqual(self.result(plan, evidence)["reason"], "fixture_not_offered")

    def test_dst_day_requires_real_midnight_boundaries(self):
        try:
            ZoneInfo("America/Chicago")
        except ZoneInfoNotFoundError:
            self.skipTest("IANA timezone database unavailable")
        plan, evidence = packet()
        window = dict(start="2030-03-10T06:00:00Z", end="2030-03-11T05:00:00Z")
        for part in [plan, *evidence["observations"]]:
            part["scope"].update(day="2030-03-10", timezone="America/Chicago")
            part["window"] = window.copy()
        for row in evidence["observations"]:
            row["starts"] = [s.replace("01-02", "03-10") for s in row["starts"]]
        plan["fixture"] = {k: s.replace("01-02", "03-10") for k, s in plan["fixture"].items()}
        self.assertEqual(self.result(plan, evidence)["status"], "matched")
        plan["window"]["end"] = "2030-03-11T06:00:00Z"
        self.assertEqual(self.result(plan, evidence)["reason"], "ambiguous_or_incomplete_day")

    def test_cli_codes_and_private_input_redaction(self):
        with tempfile.TemporaryDirectory() as folder:
            files = [Path(folder, name) for name in ("plan.json", "evidence.json")]
            for file, data in zip(files, packet()):
                file.write_text(json.dumps(data), encoding="utf-8")
            command = [sys.executable, str(ROOT / "compare_bookings_slots.py"), *files, "--now", NOW]
            def invoke():
                return subprocess.run(command, capture_output=True, text=True, check=False)
            self.assertEqual(invoke().returncode, 0)
            files[1].write_text('{"private-marker":0,"private-marker":1}', encoding="utf-8")
            failed = invoke()
            self.assertEqual(failed.returncode, 2)
            self.assertEqual(json.loads(failed.stdout)["reason"], "duplicate_json_key")
            self.assertNotIn("private-marker", failed.stdout + failed.stderr)
            self.assertNotIn(folder, failed.stdout + failed.stderr)
