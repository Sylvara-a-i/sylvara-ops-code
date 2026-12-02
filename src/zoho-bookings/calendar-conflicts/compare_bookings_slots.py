"""Compare six complete Bookings slot lists for one staff member, service and local day."""

from datetime import date, timedelta, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from calendar_conflicts import (
    MAX_SLOTS, _Hold, _bounded, _exact, _fresh, _integer, _list, _ref, _require,
    _result, _time, _window, comparison_cli,
)


PHASES = ("baseline", "blocked", "restored")
VIEWS = ("staff", "public")
IDENTITY = {"environment", "organization_ref", "workspace_ref", "service_ref", "staff_ref"}
MINUTES = {"duration_minutes", "interval_minutes", "pre_buffer_minutes", "post_buffer_minutes"}


def _scope(value):
    _exact(value, IDENTITY | MINUTES | {"day", "timezone", "mode"})
    for key in IDENTITY:
        _ref(value[key])
    for key in MINUTES:
        _integer(value[key], 0 if "buffer" in key else 1, 1440)
    _require(value["mode"] in ("fixed", "adjusted"), "unknown_mode")
    _ref(value["day"])
    day = date.fromisoformat(value["day"])
    _require(day.isoformat() == value["day"], "invalid_day")
    zone = value["timezone"]
    _require(type(zone) is str and zone.isascii() and len(zone) <= 128 and (zone == "UTC" or "/" in zone)
             and not zone.startswith(("posix/", "right/")), "invalid_timezone")
    # UTC is usable even on Windows systems with no installed IANA database.
    tz = timezone.utc if zone == "UTC" else ZoneInfo(zone)
    return day, tz


def _starts(raw, window):
    values = [_time(item) for item in _list(raw, MAX_SLOTS)]
    _require(len(values) == len(set(values)), "duplicate_slot")
    _require(all(window[0] <= t < window[1] for t in values), "outside_day")
    return set(values)


def _adjusted_sets(oracle, window, fixture, scope, clock, budget, blocked_at):
    """Enumerate starts only for independently verified gap-anchored scheduling."""
    _exact(oracle, {"basis", "prepared_at", "complete", "free_windows"})
    _require(oracle["basis"] == "verified_gap_start" and oracle["complete"] is True
             and _fresh(oracle["prepared_at"], clock, budget) < blocked_at,
             "unqualified_oracle")
    duration = timedelta(minutes=scope["duration_minutes"])
    before = timedelta(minutes=scope["pre_buffer_minutes"])
    after = timedelta(minutes=scope["post_buffer_minutes"])
    step = timedelta(minutes=scope["interval_minutes"])

    def starts(left, right):
        # A new gap consumes its own pre-buffer before the first appointment.
        result = set()
        start = left + before
        while start + duration + after <= right:
            result.add(start)
            start += step
        return result

    baseline, blocked = set(), set()
    previous_end = None
    for raw in _list(oracle["free_windows"], MAX_SLOTS, 1):
        left, right = _window(raw)
        _require(window[0] <= left < right <= window[1]
                 and (previous_end is None or previous_end < left), "ambiguous_free_windows")
        previous_end = right
        offered = starts(left, right)
        baseline.update(offered)
        if right <= fixture[0] or left >= fixture[1]:
            blocked.update(offered)
        else:
            blocked.update(starts(left, min(right, fixture[0])))
            blocked.update(starts(max(left, fixture[1]), right))
    return baseline, blocked


def compare_availability(plan, evidence, *, now):
    """Return matched only for ordered, fresh observations and exact full-set equality.

    Input is normalized JSON. Coverage, source view and oracle provenance are
    caller attestations. A match grants no native access or booking authority.
    """
    try:
        _bounded(plan)
        _bounded(evidence)
        _exact(plan, {"scope", "window", "fixture", "freshness_seconds", "adjusted_expectation"})
        _exact(evidence, {"blocked_at", "restored_at", "observations"})
        scope = plan["scope"]
        day, tz = _scope(scope)
        window = _window(plan["window"])
        for instant, target_day in zip(window, (day, day + timedelta(days=1))):
            local = instant.astimezone(tz)
            _require(local.date() == target_day and local.time().isoformat() == "00:00:00"
                     and local.replace(fold=0).utcoffset() == local.replace(fold=1).utcoffset(),
                     "ambiguous_or_incomplete_day")

        clock = _time(now)
        budget = _integer(plan["freshness_seconds"], 1, 86400)
        fixture_start, fixture_end = _window(plan["fixture"])
        duration = timedelta(minutes=scope["duration_minutes"])
        before = timedelta(minutes=scope["pre_buffer_minutes"])
        after = timedelta(minutes=scope["post_buffer_minutes"])
        _require(window[0] <= fixture_start < fixture_end <= window[1]
                 and fixture_end - fixture_start == duration, "invalid_fixture")
        blocked_at = _fresh(evidence["blocked_at"], clock, budget)
        restored_at = _fresh(evidence["restored_at"], clock, budget)
        _require(blocked_at < restored_at <= clock < fixture_start, "invalid_phase_order")

        slots = {}
        for obs in _list(evidence["observations"], 6, 6):
            _exact(obs, {"scope", "window", "phase", "view", "observed_at", "status",
                         "complete", "starts"})
            phase, view = obs["phase"], obs["view"]
            _require(phase in PHASES and view in VIEWS, "unknown_observation")
            _require((phase, view) not in slots, "duplicate_observation")
            # Validate each copy before equality (JSON true compares equal to 1 in Python).
            _scope(obs["scope"])
            _require(obs["scope"] == scope and _window(obs["window"]) == window, "scope_mismatch")
            _require(obs["status"] == "ok" and obs["complete"] is True, "incomplete_read")
            ts = _fresh(obs["observed_at"], clock, budget)
            _require((phase == "baseline" and ts < blocked_at)
                     or (phase == "blocked" and blocked_at < ts < restored_at)
                     or (phase == "restored" and restored_at < ts), "invalid_phase_order")
            slots[phase, view] = _starts(obs["starts"], window)

        for phase in PHASES:
            _require(slots[phase, "staff"] == slots[phase, "public"], "views_disagree")
        baseline = slots["baseline", "staff"]
        _require(fixture_start in baseline, "fixture_not_offered")

        def overlaps(start):
            return start - before < fixture_end and fixture_start < start + duration + after

        oracle = plan["adjusted_expectation"]
        if scope["mode"] == "fixed":
            _require(oracle is None, "unexpected_oracle")
            expected = {start for start in baseline if not overlaps(start)}
        else:
            # Adjusted mode may introduce starts outside the original grid.
            # Both native views can agree on the same wrong answer.
            original, expected = _adjusted_sets(oracle, window, (fixture_start, fixture_end),
                                               scope, clock, budget, blocked_at)
            _require(original == baseline, "baseline_grid_mismatch")

        _require(slots["blocked", "staff"] == expected, "blocked_grid_mismatch")
        _require(slots["restored", "staff"] == baseline, "restoration_mismatch")
        return _result("matched", "complete_slot_sets", baseline_count=len(baseline),
                       blocked_count=len(expected), restored_count=len(baseline))
    except _Hold as error:
        return _result("held", str(error))
    except (ValueError, OverflowError, OSError, ZoneInfoNotFoundError):
        return _result("held", "invalid_day_or_timezone")


if __name__ == "__main__":
    raise SystemExit(comparison_cli("compare-bookings-slots", __doc__, compare_availability, "matched"))
