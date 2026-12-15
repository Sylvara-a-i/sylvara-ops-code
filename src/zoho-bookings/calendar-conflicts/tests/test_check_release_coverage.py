"""Release checks using the existing synthetic reconciler inputs and readback."""

from copy import deepcopy
from datetime import UTC, datetime
from io import StringIO
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from test_availability_reconciler import apply_plan, at, fixture, shifted

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from availability_reconciler import reconcile
from check_release_coverage import check_release_coverage, main


NOW = at(23, 23, 59)


def offers(day):
    return {"day": at(day, 0)[:10], "first_start": at(day, 0, 5), "last_start": at(day, 23, 35)}


def packet():
    projection, snapshot, target = fixture()
    projection["window"]["start"] = at(24, 0)
    snapshot["sources"][0]["events"][0].update(start=at(24, 10), end=at(24, 11))
    for source in snapshot["sources"]:
        source["upstream_observed_at"] = source["observed_at"] = NOW
    target["observed_at"] = NOW
    applied = reconcile(projection, snapshot, target, now=NOW)
    scope = dict(environment="synthetic", organization_ref="org", workspace_ref="workspace",
                 service_ref="service", staff_ref="staff", timezone="UTC", mode="adjusted",
                 interval_minutes=15, duration_minutes=15, pre_buffer_minutes=5, post_buffer_minutes=10)
    notice = dict(kind="rolling_days", minimum_days=1, maximum_days=2)
    plan = dict(scope=scope, notice=notice, projection=projection)
    bookings = dict(status="ok", complete=True, observed_at=NOW, scope=dict(scope, day=NOW[:10]),
                    notice=notice.copy(), selected_calendar_refs=[projection["destination_ref"]],
                    days=[offers(24), offers(25)])
    return plan, dict(bookings=bookings, snapshot=snapshot, target=apply_plan(target, applied),
                      checkpoint=applied["next_state"])


class ReleaseCoverageTests(unittest.TestCase):
    def setUp(self):
        self.plan, self.evidence = packet()
        self.bookings = self.evidence["bookings"]

    def check(self, reason, now=NOW):
        result = check_release_coverage(self.plan, self.evidence, now=now)
        self.assertEqual(result["reason"], reason, result)
        self.assertEqual(result["status"], "covered" if reason == "complete_offer_horizon" else "held")
        for key in ("provider_access_verified", "live_coverage_qualified",
                    "provider_changes_made", "booking_authorized"):
            self.assertIs(result[key], False)
        self.assertNotIn("operations", result)
        self.assertNotIn("next_state", result)

    def test_exact_fit_includes_duration_and_both_buffers(self):
        self.check("complete_offer_horizon")
        for index, key, seconds in ((0, "first_start", -1), (1, "last_start", 1)):
            with self.subTest(edge=key):
                day = self.bookings["days"][index]
                original = day[key]
                day[key] = shifted(original, seconds)
                self.check("outside_projection_window")
                day[key] = original

    def test_release_command_cannot_replay_an_expired_pass(self):
        with TemporaryDirectory() as folder, patch("check_release_coverage.datetime") as clock:
            args = ["check-release-coverage"]
            for name, data in (("plan", self.plan), ("evidence", self.evidence)):
                path = Path(folder) / (name + ".json")
                path.write_text(json.dumps(data), encoding="utf-8")
                args.append(str(path))

            def run(*extra):
                with patch.object(sys, "argv", [*args, *extra]), patch.object(sys, "stdout", StringIO()) as out:
                    return main(), json.loads(out.getvalue())["reason"]

            clock.now.return_value = datetime.fromisoformat(NOW)
            self.assertEqual(run(), (0, "complete_offer_horizon"))
            clock.now.assert_called_once_with(UTC)
            clock.now.return_value = datetime.fromisoformat(shifted(NOW, 301))
            self.assertEqual(run(), (2, "stale_or_future_read"))
            self.assertEqual(run("--now", NOW), (2, "invalid_arguments"))

    def test_midnight_moves_maximum_notice_while_checkpoint_is_still_fresh(self):
        midnight = at(24, 0)
        self.check("offer_day_changed", midnight)
        self.bookings["observed_at"] = midnight
        self.bookings["scope"]["day"] = midnight[:10]
        self.check("incomplete_offer_horizon", midnight)
        self.bookings["days"] = [offers(25), offers(26)]
        self.check("outside_projection_window", midnight)
        self.bookings["days"][1].update(first_start=None, last_start=None)
        self.check("invalid_time", midnight)
        self.bookings["days"][1] = dict(day=at(26, 0)[:10], closed_by_schedule=True)
        self.check("complete_offer_horizon", midnight)
        self.bookings["notice"]["maximum_days"] = 0
        self.check("unknown_horizon", midnight)

        fixed = dict(kind="fixed_dates", first_day=at(24, 0)[:10], last_day=at(25, 0)[:10])
        self.bookings.update(notice=fixed, days=[offers(24), offers(25)])
        self.check("notice_mismatch", midnight)
        self.plan["notice"] = fixed.copy()
        self.check("complete_offer_horizon", midnight)

    def test_missing_source_stale_checkpoint_or_pending_repair_holds(self):
        sources = self.evidence["snapshot"]["sources"]
        removed = sources.pop()
        self.check("missing_source")
        sources.append(removed)
        state = self.evidence["checkpoint"]
        self.evidence["checkpoint"] = None
        self.check("missing_checkpoint")
        self.evidence["checkpoint"] = deepcopy(state)
        for row in self.evidence["checkpoint"]["sources"]:
            row["upstream_observed_at"] = row["observed_at"] = shifted(NOW, -301)
        self.evidence["checkpoint"]["reconciled_at"] = shifted(NOW, -301)
        self.check("stale_checkpoint")
        self.evidence["checkpoint"]["reconciled_at"] = NOW
        self.check("stale_checkpoint_source")
        self.evidence["checkpoint"] = state
        self.bookings["selected_calendar_refs"] = ["other"]
        self.check("calendar_not_selected")
        self.bookings["selected_calendar_refs"] = [self.plan["projection"]["destination_ref"]]
        self.evidence["target"]["events"].pop()
        self.check("projection_changes_pending")

    def test_failed_refresh_cannot_release_existing_blockers(self):
        self.check("complete_offer_horizon")
        events = self.evidence["target"]["events"]
        self.assertIn(at(24, 10), [row["body"]["start"]["dateTime"] for row in events])
        saved = deepcopy(self.evidence)
        source = self.evidence["snapshot"]["sources"][0]
        source.update(events=[], status="failed", complete=False)
        self.check("incomplete_source")
        for key in ("target", "checkpoint"):
            self.assertEqual(self.evidence[key], saved[key])
