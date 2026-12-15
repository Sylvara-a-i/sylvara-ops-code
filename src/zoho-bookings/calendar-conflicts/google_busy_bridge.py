"""Inert Google Calendar v3 adapter. Supply qualified Events resources explicitly.

One call may dispatch one version-fenced operation. No credentials, scheduling,
calendar discovery, ACL changes or booking authority are provided here.
"""
from datetime import UTC, date, datetime, time
import json
from zoneinfo import ZoneInfo

from availability_reconciler import (
    MAX_EVENTS, _Hold, _digest, _fresh, _plan, _require, _stamp, reconcile,
)
from check_release_coverage import check_release_coverage

SOURCE_FIELDS = "id,status,start,end,recurringEventId,originalStartTime,transparency,endTimeUnspecified"
TARGET_FIELDS = ("id,etag,status,start,end,summary,transparency,visibility,extendedProperties/private,"
                 "attendees/self,attendeesOmitted,recurrence,reminders")
READ_SCOPE = "https://www.googleapis.com/auth/calendar.events.readonly"
WRITE_SCOPE = "https://www.googleapis.com/auth/calendar.app.created"


def _instant(value, zone):
    if "date" in value:
        _require("dateTime" not in value)
        local = datetime.combine(date.fromisoformat(value["date"]), time.min, zone)
        # A skipped or ambiguous midnight needs a provider-qualified boundary.
        _require(local.utcoffset() == local.replace(fold=1).utcoffset(), "ambiguous_midnight")
    else:
        local = datetime.fromisoformat(value["dateTime"])
        _require(local.utcoffset() is not None, "floating_time")
    return _stamp(local.astimezone(UTC))


def _pages(api, calendar, fields, *, target=False, **params):
    rows, tokens, metadata = [], set(), None
    while True:
        page = api.list(calendarId=calendar, maxResults=2500, fields=(
            f"accessRole,timeZone,nextPageToken,nextSyncToken,items({fields})"), **params).execute(num_retries=0)
        role = page["accessRole"]
        _require(role in (("owner", "writer") if target else
                          ("owner", "writer", "writerWithoutPrivateAccess", "reader")), "role_unqualified")
        current = (role, page["timeZone"])
        _require(metadata is None or metadata == current, "page_metadata_changed")
        metadata = current
        items = page["items"]
        _require(isinstance(items, list) and len(rows) + len(items) <= MAX_EVENTS, "input_limit")
        rows.extend(items)
        token = page.get("nextPageToken")
        if not token:
            _require(bool(page.get("nextSyncToken")), "incomplete_pages")
            # Windows can lack the optional IANA database. Only literal UTC
            # has a built-in fixed offset. Never substitute it for a region.
            return rows, UTC if metadata[1] == "UTC" else ZoneInfo(metadata[1])
        _require(token not in tokens and len(tokens) < MAX_EVENTS, "incomplete_pages")
        tokens.add(token)
        params["pageToken"] = token


def _source_row(row, zone):
    _require(row["status"] == "confirmed" and not row.get("endTimeUnspecified"), "unsupported_source")
    _require(isinstance(row["id"], str) and bool(row["id"]))
    series, original = row.get("recurringEventId"), row.get("originalStartTime")
    _require(bool(series) == bool(original), "incomplete_instance")
    _require(row.get("transparency", "opaque") in ("opaque", "transparent"))
    return dict(event_ref=_digest(series or row["id"]),
                recurrence_id=_instant(original, zone) if original else None, status="confirmed",
                start=_instant(row["start"], zone), end=_instant(row["end"], zone),
                availability="free" if row.get("transparency") == "transparent" else "busy")


def _target_row(row, plan, zone):
    # This destination is dedicated to the bridge. Unexpected rows hold the run.
    marker = row.get("extendedProperties", {}).get("private", {})
    _require(set(marker) == {"owner_ref", "source_key", "event_key"}
             and marker["owner_ref"] == plan["reconciler_ref"], "foreign_destination_event")
    expected = "b" + _digest([marker["owner_ref"], plan["destination_ref"],
                              marker["source_key"], marker["event_key"]])
    _require(row["id"] == expected and bool(row["etag"]), "unverified_owned_id")
    _require(row["status"] == "confirmed" and not row.get("attendees") and not row.get("attendeesOmitted")
             and not row.get("recurrence") and row.get("reminders") == {"useDefault": False}
             and row.get("summary") == "Busy" and row.get("visibility") == "private"
             and row.get("transparency", "opaque") == "opaque", "destination_drift")
    return dict(id=expected, projection=marker, body=dict(
        summary="Busy", visibility="private", transparency="opaque", attendees=[],
        start={"dateTime": _instant(row["start"], zone)}, end={"dateTime": _instant(row["end"], zone)}))


def _absent(error):
    return getattr(getattr(error, "resp", None), "status", None) in (404, 410)


def _exact_read(api, dest, key, plan, zone):
    try:
        raw = api.get(calendarId=dest, eventId=key, fields=TARGET_FIELDS).execute(num_retries=0)
    except Exception as exc:
        if _absent(exc):
            return None, None
        raise
    _require(raw["id"] == key, "readback_id_mismatch")
    if raw["status"] == "cancelled":
        return None, None
    return _target_row(raw, plan, zone), raw["etag"]


def _capture(reader, writer, plan, source_ids, destination_id, clock):
    _, dest_ref, _, window, sources, _ = _plan(plan)
    # Use a digest of the exact provisioned ID as the plan alias. A changed
    # private config cannot silently reuse a previous object's watermark.
    _require(isinstance(destination_id, str) and destination_id.strip() == destination_id
             and destination_id and dest_ref == _digest(destination_id) and destination_id != "primary",
             "destination_binding")
    _require(set(source_ids) == set(sources) and len(set(source_ids.values())) == len(sources)
             and all(isinstance(actual, str) and actual and actual.strip() == actual
                     and alias == _digest(actual) and actual not in ("primary", destination_id)
                     for (_, alias), actual in source_ids.items()), "source_binding")
    _require(clock() < window[1], "expired_window")
    # Google ignores fractions in timeMin/timeMax. Truncating the right edge
    # could omit a blocker while recording full coverage.
    _require(all(t.microsecond == 0 for t in window), "fractional_window_unsupported")
    snapshot = dict(schema_version=1, sources=[])
    for (account, alias), actual in source_ids.items():
        started = _stamp(clock())
        rows, zone = _pages(reader, actual, SOURCE_FIELDS, singleEvents=True, showDeleted=False,
                            timeMin=plan["window"]["start"], timeMax=plan["window"]["end"])
        events = [_source_row(r, zone) for r in rows if r.get("status") != "cancelled"]
        snapshot["sources"].append(dict(account_ref=account, calendar_ref=alias, status="ok",
            complete=True, recurrence_expanded=True, window=dict(plan["window"]), upstream_observed_at=started,
            observed_at=_stamp(clock()), events=events))
    target_started = _stamp(clock())
    rows, zone = _pages(writer, destination_id, TARGET_FIELDS, target=True, showDeleted=False)
    actual = [_target_row(row, plan, zone) for row in rows]
    versions = {row["id"]: row["etag"] for row in rows}
    target = dict(schema_version=1, destination_ref=dest_ref, status="ok", complete=True,
                  observed_at=target_started, events=actual)
    return snapshot, target, versions, zone


def review_coverage(reader, writer, db, release_plan, bookings, source_ids, destination_id):
    """Compare fresh provider reads and an independently supplied Bookings receipt, without dispatch."""
    try:
        plan = release_plan["projection"]
        query = "SELECT state,pending FROM google_busy WHERE binding=?"
        binding = (_digest(plan),)
        stored = db.execute(query, binding).fetchone()
        _require(stored and stored[0] and stored[1] is None, "checkpoint_unqualified")
        snapshot, target, _, _ = _capture(reader, writer, plan, source_ids, destination_id, lambda: datetime.now(UTC))
        # Obtain the Bookings receipt after the destination read, as PR #229 requires.
        result = check_release_coverage(release_plan, dict(bookings=bookings(), snapshot=snapshot,
                                        target=target, checkpoint=json.loads(stored[0])))
        # The host still serializes both operations. Fail closed if the
        # checkpoint changed while the external reads were in progress.
        _require(db.execute(query, binding).fetchone() == stored, "checkpoint_changed")
        return result["status"] + ":" + result["reason"]
    except _Hold as exc:
        return "held:" + str(exc)
    except Exception:
        return "held:provider_or_store_failure"


def _tick(reader, writer, db, plan, source_ids, destination_id, clock):
    _, _, budget, window, _, _ = _plan(plan)
    db.execute("BEGIN IMMEDIATE")
    db.execute("CREATE TABLE IF NOT EXISTS google_busy (binding TEXT PRIMARY KEY, state TEXT, pending TEXT)")
    binding = _digest(plan)
    db.execute("INSERT OR IGNORE INTO google_busy VALUES (?,NULL,NULL)", (binding,))
    stored, pending = db.execute("SELECT state,pending FROM google_busy WHERE binding=?", (binding,)).fetchone()
    _require(db.execute("SELECT COUNT(*) FROM google_busy").fetchone()[0] == 1, "review_rollover")
    state = json.loads(stored) if stored else None
    snapshot, target, versions, zone = _capture(reader, writer, plan, source_ids, destination_id, clock)
    actual = target["events"]
    result = reconcile(plan, snapshot, target, state, now=_stamp(clock()))
    _require(result["status"] == "ready", result["reason"])
    if pending:
        # An uncertain write survives process death. Never redispatch blindly.
        key, desired = json.loads(pending)
        observed, _ = _exact_read(writer, destination_id, key, plan, zone)
        _require(observed == desired, "pending_write_unresolved")
        _require(observed == next((r for r in actual if r["id"] == key), None), "readback_disagrees")
        db.execute("UPDATE google_busy SET pending=NULL")
        db.commit()
        return "readback_verified"
    if not result["operations"]:
        db.execute("UPDATE google_busy SET state=?", (json.dumps(result["next_state"]),))
        db.commit()
        return "converged"
    op = result["operations"][0]
    desired = op.get("event")
    key = desired["id"] if desired else op["id"]
    prior, version = _exact_read(writer, destination_id, key, plan, zone)
    _require(version == versions.get(key) and prior == next((r for r in actual if r["id"] == key), None),
             "destination_changed")
    args = dict(calendarId=destination_id, sendUpdates="none")
    if desired:
        body = dict(desired["body"], extendedProperties={"private": desired["projection"]},
                    reminders={"useDefault": False})
        if prior is None:
            req = writer.insert(**args, body=dict(body, id=key), fields="id")
        else:
            req = writer.update(**args, eventId=key, body=body, fields="id")
    else:
        _require(prior is not None, "delete_unverified")
        req = writer.delete(**args, eventId=key)
    if version:
        req.headers["If-Match"] = version
    current = clock()
    _require(current < window[1], "expired_window")
    for src in snapshot["sources"]:
        _fresh(src["upstream_observed_at"], current, budget)
    _fresh(target["observed_at"], current, budget)
    db.execute("UPDATE google_busy SET pending=?", (json.dumps([key, desired]),))
    db.commit()
    req.execute(num_retries=0)
    # Journal remains until independent GET plus full list agree on a later tick.
    return "awaiting_readback"


def tick(reader, writer, db, plan, source_ids, destination_id, *, clock=lambda: datetime.now(UTC)):
    """Run one bounded step on a private dedicated SQLite connection and Events resources.

    The caller serializes workers across the entire call including dispatch.
    Only a separately approved host supplies authenticated client resources.
    """
    try:
        return _tick(reader, writer, db, plan, source_ids, destination_id, clock)
    except _Hold as exc:
        db.rollback()
        return "held:" + str(exc)
    except Exception:
        db.rollback()
        return "held:provider_or_store_failure"
