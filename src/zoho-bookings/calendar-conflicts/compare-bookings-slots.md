# Compare Bookings slot sets

`compare_bookings_slots.py` compares the complete staff and public sets of
offered starts for one service, one staff member and one local day. It operates
on two local JSON files. Run from this directory with Python 3.12.

```powershell
python compare_bookings_slots.py plan.json evidence.json --now 2030-01-01T10:08:00Z
python -m unittest discover -s tests -p test_compare_bookings_slots.py -v
```

The example clock is for the [synthetic packets](tests/test_compare_bookings_slots.py).
Use the actual verification time for fresh captures. Exit 0 means both views
matched the expected full set at all three phases. Exit 2 returns a fixed HOLD
reason. Output contains only status, counts and authority flags.

## Normalized inputs

The test helper `packet("fixed")` or `packet("adjusted")` returns an executable
example of the two JSON documents in order. Use private opaque aliases for real
identities. Keep real snapshots outside the repository.

| Plan field | Required value |
| --- | --- |
| `scope` | Exact `environment`, `organization_ref`, `workspace_ref`, `service_ref`, `staff_ref`, local `day` (YYYY-MM-DD), explicit `timezone` (UTC or an installed IANA region name), `mode` (fixed or adjusted), and integer `duration_minutes`, `interval_minutes`, `pre_buffer_minutes`, `post_buffer_minutes`. |
| `window` | Object with UTC `start` and exclusive `end` at consecutive local midnights. Derive both independently. A DST transition can produce a 23- or 25-hour day. Unknown zones and ambiguous midnight boundaries yield HOLD. |
| `fixture` | UTC `start` and `end` of the expected Busy projection, one service duration beginning at a baseline offer. The comparator uses this interval as data. |
| `freshness_seconds` | Maximum permitted age of every capture and transition, relative to the single supplied UTC clock. |
| `adjusted_expectation` | For Fixed, JSON null. For Adjusted, a pre-block object with `basis: "verified_gap_start"`, `complete: true`, UTC `prepared_at`, and sorted maximal `free_windows` (each with UTC `start` and `end`). |

Evidence carries UTC `blocked_at`, `restored_at`, and exactly six
`observations`. Each repeats the exact `scope` and `window` and supplies
`phase` (baseline, blocked, restored), `view` (staff, public), UTC
`observed_at`, `status: "ok"`, `complete: true`, and a list of unique UTC
`starts`. Use ISO timestamps ending in Z. The transition times represent
confirmed changes in the destination state. Each pair of reads must fall
strictly inside its phase, and the chosen appointment must still be in the future.

**Fixed.** Remove every baseline start whose service interval, expanded by both
buffers, overlaps the Busy projection. Intervals that only touch stay available.
Both blocked lists must equal the result. Each restored list must equal baseline.

**Adjusted.** Establish all free windows independently before blocking. Use this
model only when verified settings anchor offers at each gap opening plus the
pre-buffer, advance by the specified interval, and require duration and
post-buffer to fit. First reconstruct the complete baseline. Split each affected
window at the projection and enumerate again. New start times can appear. An
unknown anchor, a window clipped from the previous day, an unverified rounding
rule, or missing free-window evidence requires HOLD. Do not derive windows from
the blocked screenshots or choose settings to make the result match.

## Capturing the native views later

1. Identify the exact staff assignment, service, workspace, timezone, booking
   limits, scheduling interval, mode and buffers in the existing signed-in UI.
   Choose a full day clear of a moving lead-time cutoff. Require stable settings
   and unrelated calendar state throughout. Keep only aliases and availability
   metadata in the private comparison inputs.
2. In the signed-in **staff** scheduling view, use a control that displays
   offered starts for this exact service and staff member without creating a
   draft, hold or appointment. Read the entire day and exhaust pagination or
   scrolling. An empty staff calendar grid alone cannot establish offered slots.
3. Separately load the **public** service page as a visitor. Select or establish
   the same single staff member, local day and timezone. Enumerate every displayed
   start without selecting a time or entering customer information. An any-staff
   or pooled page with ambiguous assignment yields HOLD.
4. Record each view's own clock, scope and starts. Resolve each visible local
   time to a unique UTC instant. A repeated fall-back hour without a visible
   offset, a partial load, or an uncertain account requires HOLD. Mark a read
   complete only after checking full-day coverage. If the native reads are ever
   separately authorized for all three phases, refresh both surfaces after each
   independently confirmed transition.

These UI reads require no new OAuth grant. If a read-only UI cannot supply
either view, record the gap and stop. Do not request CREATE or ALL for an
availability query. No credentials, event text, booking submissions, calendar
writes or notices are part of the comparator.

### Apply the procedure to each approved source

Run one comparison per source. Keep the private allowlist of original calendar
objects and its mapping to opaque aliases outside Git. For each row, use the
same full allowlist in the reconciler and isolate the effect of the one source
under examination. Keep separate plan and evidence files per row.

1. **Qualify the reader and target.** Match the original provider account and
   calendar under the actual collector identity. Use one existing Free interval
   per approved iCloud calendar and one existing *private Free* interval on the
   approved shared Google calendar. Record only identity match, visibility and
   availability flag privately. Owner access, a subscription name or a free/busy
   response alone cannot prove event visibility. Confirm the saved conflict
   selection includes the projection destination for the service's assigned
   staff. Resolve discrepancies between the saved picker and its summary first.
2. **Baseline.** Verify an isolated target, stable eligibility and complete
   source and destination reads. Require zero planned operations and no previous
   projection for this case. Capture both full-day sets as described above.
   Choose a common offered start. Record its service-length interval and, for
   Adjusted mode, the independent free windows before any transition.
3. **Blocked.** Use evidence from an independently authorized transition only.
   Confirm the collector read the exact source interval and that its single
   owned private Busy projection covers that interval on the selected
   destination. Record the confirmed transition time, then refresh the staff
   and public views separately and capture every offered start.
4. **Restored.** Confirm absence of that source case and its exact projection,
   preservation of unrelated records and a zero-operation reconciliation replay.
   Record the confirmed restoration time and recapture both full-day sets.
5. **Evaluate.** From this directory, run the following in PowerShell with
   private plan and evidence paths for the current source. Record the source
   alias, comparator status and reason, counts, and separate reader, projection
   and replay verdicts. Require all checks before passing that source. Start
   the next comparison with a fresh baseline.

   ```powershell
   $observedNow = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.ffffffZ')
   python compare_bookings_slots.py $planPath $evidencePath --now $observedNow
   ```

During read-only verification, a missing transition or missing contemporaneous
capture leaves that row on HOLD. Do not create an event or booking, move an
existing interval, change sharing, or dispatch a planned operation to fill the
gap. The same rule applies if a second source changes the offered grid during
the comparison.

The result covers only the supplied slot sets. Native proof still requires
separate evidence of the integration principal's source visibility, admission
to an isolated test, exact projection ownership, restoration and zero-operation
replay. The [existing reconciler procedure](availability-reconciler.md) defines
those checks. [Zoho scheduling intervals](https://help.zoho.com/portal/en/kb/bookings-2-0/event-types/event-type-settings/articles/scheduling-interval)
