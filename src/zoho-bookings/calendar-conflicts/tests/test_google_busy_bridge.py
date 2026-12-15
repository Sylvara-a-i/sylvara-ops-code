"""Offline provider contract tests. The only Events resources are in-memory fakes."""
from copy import deepcopy
from datetime import datetime, timedelta
from pathlib import Path
import sqlite3
import sys
import unittest
from unittest.mock import Mock, patch
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import google_busy_bridge as bridge
from compare_bookings_slots import compare_availability
from test_compare_bookings_slots import packet, stamp, NOW


class Missing(Exception):
    resp = type("Response", (), {"status": 404})()


class Events:
    def __init__(self, calendar, role):
        self.calendar, self.role = calendar, role
        self.rows, self.writes = {}, []
        self.partial = self.timeout = False

    def __getattr__(self, method):
        def request(**args):
            req = Mock(headers={})

            def execute(*, num_retries):
                assert num_retries == 0 and args["calendarId"] == self.calendar
                key = args.get("eventId")
                if method == "list":
                    assert args["showDeleted"] is False
                    if self.role == "reader":
                        assert args["singleEvents"] and "timeMin" in args and "timeMax" in args
                        fields = args["fields"]
                        for private in ("summary", "location", "attendees", "description"):
                            assert private not in fields
                    if args.get("pageToken") and self.partial:
                        raise TimeoutError()
                    return dict(accessRole=self.role, timeZone="UTC", items=list(self.rows.values()),
                                **({"nextPageToken": "more"} if self.partial else {"nextSyncToken": "done"}))
                if method == "get":
                    if key not in self.rows:
                        raise Missing()
                    return deepcopy(self.rows[key])
                assert self.role == "owner" and args["sendUpdates"] == "none"
                self.writes.append(method)
                if method == "insert":
                    key = args["body"]["id"]
                    assert key not in self.rows
                else:
                    assert req.headers["If-Match"] == self.rows[key]["etag"]
                if method == "delete":
                    del self.rows[key]
                else:
                    body = deepcopy(args["body"])
                    assert body["attendees"] == [] and body["reminders"] == {"useDefault": False}
                    assert body["summary"] == "Busy" and set(body) <= {
                        "id","summary","start","end","attendees","visibility","transparency",
                        "extendedProperties","reminders"}
                    self.rows[key] = dict(body, id=key, etag=str(len(self.writes)), status="confirmed")
                if self.timeout:
                    raise TimeoutError()
                return {}
            req.execute.side_effect = execute
            return req
        return request


class GoogleBridge(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.s = Events("synthetic-family", "reader")
        self.d = Events("synthetic-app-created", "owner")
        self.ids = {("reader", bridge._digest(self.s.calendar)): self.s.calendar}
        self.slot_plan, self.slots = packet("adjusted")
        self.now = datetime.fromisoformat(stamp("09:59", "01"))
        self.plan = dict(schema_version=1, sources=[dict(account_ref=a, calendar_ref=c) for a,c in self.ids],
                         reconciler_ref="test", destination_ref=bridge._digest(self.d.calendar),
                         window=self.slot_plan["window"], freshness_seconds=600)
        self.event = dict(id="sample-instance", recurringEventId="sample-series",
                          originalStartTime={"dateTime": stamp("10:15")}, status="confirmed",
                          start={"dateTime":stamp("10:15")}, end={"dateTime":stamp("10:35")},
                          transparency="transparent")

    def tick(self):
        self.now += timedelta(seconds=1)
        return bridge.tick(self.s, self.d, self.db, self.plan, self.ids, self.d.calendar, clock=lambda:self.now)

    def phase(self, name):
        # Synthetic Adjusted scheduler fits duration and buffers into each free gap.
        # Each simulated view reads the current destination independently.
        for obs in self.slots["observations"]:
            if obs["phase"] != name:
                continue
            end = datetime.fromisoformat(stamp("11:20"))
            cursor = datetime.fromisoformat(stamp("09:40"))
            starts = []
            busy = sorted((datetime.fromisoformat(r["start"]["dateTime"]),
                           datetime.fromisoformat(r["end"]["dateTime"])) for r in self.d.rows.values())
            for left, right in [*busy, (end,end)]:
                t = cursor + timedelta(minutes=5)
                while t + timedelta(minutes=25) <= left:
                    starts.append(bridge._stamp(t))
                    t += timedelta(minutes=15)
                cursor = right
            obs["starts"] = starts

    def test_free_to_busy_block_restore_with_ambiguous_insert(self):
        self.assertEqual(self.tick(), "converged")
        self.phase("baseline")
        self.s.rows["instance"] = self.event
        self.d.timeout = True
        self.assertEqual(self.tick(), "held:provider_or_store_failure")
        self.d.timeout = False
        self.assertEqual(self.tick(), "readback_verified")
        self.assertEqual(self.tick(), "converged")
        self.phase("blocked")
        self.s.rows.clear()
        self.s.partial = True
        self.assertEqual(self.tick(), "held:provider_or_store_failure")
        self.assertEqual(list(self.d.writes), ["insert"])
        self.assertEqual(len(self.d.rows), 1)
        self.s.partial = False
        self.assertEqual(self.tick(), "awaiting_readback")
        self.assertEqual(self.tick(), "readback_verified")
        self.assertEqual(self.tick(), "converged")
        self.phase("restored")
        self.assertEqual(compare_availability(self.slot_plan,self.slots,now=NOW)["status"], "matched")
        self.assertEqual(self.d.writes, ["insert","delete"])

    def test_moved_instance_keeps_id_and_unverified_write_is_never_repeated(self):
        self.s.rows["one"] = self.event
        self.assertEqual(self.tick(), "awaiting_readback")
        self.assertEqual(self.tick(), "readback_verified")
        initial = list(self.d.rows)
        self.event.update(start={"dateTime":stamp("10:30")},end={"dateTime":stamp("10:50")})
        self.assertEqual(self.tick(), "awaiting_readback")
        self.assertEqual(list(self.d.rows), initial)
        self.d.rows.clear()
        for _ in range(2):
            self.assertEqual(self.tick(), "held:pending_write_unresolved")
        self.assertEqual(self.d.writes, ["insert","update"])

    def test_expiry_binding_and_role(self):
        self.s.role = "freeBusyReader"
        self.assertEqual(self.tick(), "held:role_unqualified")
        self.s.role = "reader"
        self.ids[next(iter(self.ids))] = self.d.calendar
        self.assertEqual(self.tick(), "held:source_binding")
        self.ids[next(iter(self.ids))] = self.s.calendar
        self.now = datetime.fromisoformat(self.plan["window"]["end"])
        self.assertEqual(self.tick(), "held:expired_window")
        self.assertFalse(self.d.writes)

    def test_literal_utc_works_without_an_iana_database(self):
        with patch.object(bridge, "ZoneInfo", side_effect=ZoneInfoNotFoundError) as lookup:
            self.assertEqual(self.tick(), "converged")
            lookup.assert_not_called()

    def test_all_day_boundaries_follow_calendar_timezone(self):
        try:
            zone = ZoneInfo("America/Chicago")
        except ZoneInfoNotFoundError:
            self.skipTest("IANA region data unavailable")
        for start,end,hours in [("2030-03-10","2030-03-11",23),("2030-11-03","2030-11-04",25)]:
            event = dict(id="day", status="confirmed", start={"date":start}, end={"date":end})
            row = bridge._source_row(event, zone)
            self.assertEqual(datetime.fromisoformat(row["end"])-datetime.fromisoformat(row["start"]),
                             timedelta(hours=hours))

    def test_committed_bridge_state_feeds_release_check(self):
        self.assertEqual(self.tick(), "converged")
        now = self.now
        scope = dict(self.slot_plan["scope"])
        scope.pop("day")
        notice = dict(kind="rolling_days", minimum_days=1, maximum_days=1)
        release = dict(scope=scope, projection=self.plan, notice=notice)
        offer = dict(day="2030-01-02", first_start=stamp("10:00"), last_start=stamp("10:45"))

        def bookings():
            return dict(scope=dict(scope, day=now.date().isoformat()), notice=notice.copy(), days=[offer],
                        status="ok", complete=True, observed_at=bridge._stamp(now),
                        selected_calendar_refs=[self.plan["destination_ref"]])

        with patch.object(bridge, "datetime", wraps=datetime) as provider_clock, patch(
                "check_release_coverage.datetime", wraps=datetime) as decision_clock:
            def review():
                provider_clock.now.return_value = decision_clock.now.return_value = now
                return bridge.review_coverage(self.s, self.d, self.db, release, bookings,
                                              self.ids, self.d.calendar)
            self.assertEqual(review(), "covered:complete_offer_horizon")
            def intervening_write():
                self.db.execute("UPDATE google_busy SET pending='synthetic-pending'")
                return bookings()

            try:
                self.assertEqual(bridge.review_coverage(self.s, self.d, self.db, release, intervening_write,
                                                        self.ids, self.d.calendar), "held:checkpoint_changed")
            finally:
                self.db.rollback()
            offer["last_start"] = stamp("23:59")
            self.assertEqual(review(), "held:outside_projection_window")
            now += timedelta(seconds=self.plan["freshness_seconds"] + 1)
            self.assertEqual(review(), "held:stale_checkpoint")
        self.assertFalse(self.d.writes)
