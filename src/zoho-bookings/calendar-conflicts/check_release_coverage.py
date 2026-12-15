"""Check a complete Bookings offer horizon against a committed Busy projection."""

from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfoNotFoundError

from availability_reconciler import _stamp, reconcile
from calendar_conflicts import (
    MAX_CALENDARS, _Hold, _bounded, _exact, _fresh, _integer, _ref,
    _require, _result, _time, _unique_refs, _window, comparison_cli,
)
from compare_bookings_slots import IDENTITY, MINUTES, _scope


def _eligible_dates(notice, today):
    """Resolve inclusive service-local dates again at decision time."""
    _require(type(notice) is dict, "unknown_horizon")
    if notice.get("kind") == "rolling_days":
        _exact(notice, {"kind", "minimum_days", "maximum_days"})
        limit = (date.max - today).days
        minimum = _integer(notice["minimum_days"], 0, limit)
        maximum = _integer(notice["maximum_days"], 0, limit)
        _require(maximum > 0, "unknown_horizon")
        _require(minimum <= maximum, "invalid_notice")
        return today + timedelta(days=minimum), today + timedelta(days=maximum)
    _require(notice.get("kind") == "fixed_dates", "unknown_horizon")
    _exact(notice, {"kind", "first_day", "last_day"})
    first, last = (date.fromisoformat(_ref(notice[key])) for key in ("first_day", "last_day"))
    _require(first.isoformat() == notice["first_day"] and last.isoformat() == notice["last_day"]
             and max(today, first) <= last, "invalid_fixed_dates")
    return max(today, first), last


def _check_offers(plan, bookings, clock, target_read, coverage):
    _exact(bookings, {"status", "complete", "observed_at", "scope", "notice",
                      "selected_calendar_refs", "days"})
    _require(bookings["status"] == "ok" and bookings["complete"] is True, "incomplete_bookings")
    projection = plan["projection"]
    observed = _fresh(bookings["observed_at"], clock, projection["freshness_seconds"])
    _require(observed >= target_read, "observation_order")
    selected = _unique_refs(bookings["selected_calendar_refs"], MAX_CALENDARS, 1)
    _require(projection["destination_ref"] in selected, "calendar_not_selected")

    scope = bookings["scope"]
    today, tz = _scope(scope)
    _require(observed.astimezone(tz).date() == today == clock.astimezone(tz).date(),
             "offer_day_changed")
    _exact(plan["scope"], IDENTITY | MINUTES | {"timezone", "mode"})
    expected = plan["scope"] | {"day": today.isoformat()}
    _scope(expected)  # Validate both sides before equality (JSON true compares equal to 1).
    _require(scope == expected, "scope_mismatch")
    first, last = _eligible_dates(bookings["notice"], today)
    _eligible_dates(plan["notice"], today)
    _require(bookings["notice"] == plan["notice"], "notice_mismatch")

    # One contiguous projection window and constant service settings make the
    # earliest and latest possible starts sufficient, even for Adjusted slots.
    before = timedelta(minutes=scope["pre_buffer_minutes"])
    through = timedelta(minutes=scope["duration_minutes"] + scope["post_buffer_minutes"])
    days = bookings["days"]
    _require(type(days) is list and len(days) == (last - first).days + 1, "incomplete_offer_horizon")
    open_days = 0
    for index, row in enumerate(days):
        closed = type(row) is dict and row.get("closed_by_schedule") is True
        _exact(row, {"day", "closed_by_schedule"} if closed else {"day", "first_start", "last_start"})
        day = first + timedelta(days=index)
        _require(row["day"] == day.isoformat(), "incomplete_offer_horizon")
        if closed:
            continue
        left, right = _time(row["first_start"]), _time(row["last_start"])
        _require(left.astimezone(tz).date() == day == right.astimezone(tz).date()
                 and clock <= left <= right, "invalid_offer_bounds")
        _require(coverage[0] <= left - before and right + through <= coverage[1],
                 "outside_projection_window")
        open_days += 1
    _require(open_days, "no_offer_evidence")
    return open_days


def check_release_coverage(plan, evidence, *, now=None):
    """Read-only coverage decision. Explicit clocks are for offline replay only."""
    try:
        _bounded(plan)
        _bounded(evidence)
        _exact(plan, {"scope", "notice", "projection"})
        _exact(evidence, {"bookings", "snapshot", "target", "checkpoint"})
        # Sample UTC after loading both documents. Reusing a capture timestamp
        # as the decision clock could hide an expired checkpoint or a new day.
        clock = datetime.now(UTC) if now is None else _time(now)
        state = evidence["checkpoint"]
        _require(state is not None, "missing_checkpoint")
        projection = plan["projection"]
        target = evidence["target"]
        # Reuse the reconciler's exact source, binding, recurrence, coverage,
        # freshness and ownership checks. A proposal is never proof of apply.
        result = reconcile(projection, evidence["snapshot"], target, state, now=_stamp(clock))
        _require(result["status"] == "ready", result["reason"])
        _require(not result["operations"], "projection_changes_pending")

        # Fresh reads must not make an expired committed watermark look current.
        budget = timedelta(seconds=projection["freshness_seconds"])
        _require(clock - _time(state["reconciled_at"]) <= budget, "stale_checkpoint")
        current = {row["source_key"]: row["digest"] for row in result["next_state"]["sources"]}
        for row in state["sources"]:
            # reconcile already proved upstream <= collector <= checkpoint <= clock.
            _require(clock - _time(row["upstream_observed_at"]) <= budget, "stale_checkpoint_source")
            _require(row["digest"] == current[row["source_key"]], "checkpoint_content_changed")

        count = _check_offers(plan, evidence["bookings"], clock, _time(target["observed_at"]),
                              _window(state["window"]))
        return _result("covered", "complete_offer_horizon", open_day_count=count)
    except _Hold as error:
        return _result("held", str(error))
    except (ValueError, OverflowError, OSError, ZoneInfoNotFoundError):
        return _result("held", "invalid_day_or_timezone")


def main():
    return comparison_cli("check-release-coverage", __doc__, check_release_coverage, "covered",
                          allow_replay=False)


if __name__ == "__main__":
    raise SystemExit(main())
