"""Build one isolated Development Job or handler with a pinned SDK."""

import argparse
import hashlib
import io
import json
import os
import posixpath
import re
import shutil
import subprocess
import tempfile
import zipfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from time import time_ns

RUNTIME = Path(__file__).absolute().parents[1]
PRIVATE = RUNTIME.parents[2] / ".codex-tmp"
LOCK = RUNTIME / "paid-agent-acceptance/launch-qa-job/package-lock.json"
LOCK_SHA256 = "817cfbc29ab65f6b1d9d92199b9cfe6db816a729f1688c212d7063357d506d8a"
JOB = "demo_request_proof"
ENTRY = "sales-demo/development-job/index.js"
OPERATOR = "demo_operator"
OPERATOR_ENTRY = "sales-demo/development-operator-entry.js"
PROGRESS = "demo_progress_check"
PROGRESS_ENTRY = "sales-demo/development-job/progress.js"
READER_ENTRY = "sales-demo/development-job/reader.js"
ENROLLMENT = "demo_mail"
ENROLLMENT_ENTRY = "sales-demo/alias-enrollment.js"
MAIL_CONNECTION = "demo_mail_connection"
MAIL_CONNECTION_ENTRY = "sales-demo/development-job/mail-connection.js"
DEVELOPMENT_ORIGIN = re.compile(r"https://[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
                                r"\.development\.catalystserverless\.com")
TRANSPORT = "sales-demo/catalyst-insert.js"
JOB_IDENTITY = "sales-demo/development-job/job-identity.js"
MAIL_CONNECTION_SOURCES = {MAIL_CONNECTION_ENTRY, JOB_IDENTITY, TRANSPORT}
TRANSPORT_SDK = {
    "zcatalyst-sdk-node/package.json", "zcatalyst-sdk-node/lib/catalyst-app",
    "zcatalyst-sdk-node/lib/utils/api-request", "zcatalyst-sdk-node/lib/utils/credential",
    "zcatalyst-sdk-node/lib/utils/constants", "zcatalyst-sdk-node/lib/utils/logger",
}
TABLET = "sales-demo/development-tablet.js"
STYLESHEET = "sales-demo/development-tablet.css"
GATEWAY = "functions/revenue_desk_call_gateway"
COMMON = {
    "sales-demo/ledger.js", "sales-demo/catalyst-effect-records.js", "launch-catch-handoff.js",
    f"{GATEWAY}/contracts/revenue-desk-call-contract.json",
    f"{GATEWAY}/contracts/capability-profiles.json",
    *(f"{GATEWAY}/lib/{name}.js" for name in (
        "security", "errors", "validation", "contracts", "report-baseline",
        "service-area-configuration", "offline-postal-index", "catalyst-store",
    )),
}
SOURCES = COMMON | {
    ENTRY, "sales-demo/telnyx-intake.js", "sales-demo/development-mail-proof.js",
    "sales-demo/evidence.js", "launch-phone-admission.js", f"{GATEWAY}/lib/analysis.js",
}
VISIT_SOURCES = {
    "sales-demo/visit-journal.js", "sales-demo/tablet-binding.js", "sales-demo/visit-scenarios.js", TRANSPORT,
}
OPERATOR_SOURCES = (SOURCES - {ENTRY}) | VISIT_SOURCES | {
    OPERATOR_ENTRY, "sales-demo/development-operator.js", TABLET, STYLESHEET,
    "sales-demo/coverage-walkthrough.js",
    "sales-demo/development-delivery-proof.js",
}
# The linked reader is a library, never a replacement entry for --operator.
# It replays the original evidence locally, including the SQLite schema.
LINKED_READER = "sales-demo/development-linked-operator.js"
LINKED_ENTRY = "sales-demo/development-linked-operator-entry.js"
PRIVATE_DISPLAY = "sales-demo/private-display-host.js"
PRIVATE_LEAD = "sales-demo/private-lead-host.js"
PRIVATE_FORM1 = "sales-demo/private-form1-host.js"
LEAD_SELECTION = "sales-demo/lead-selection.js"
ALIAS_HOST = "sales-demo/development-alias-host.js"
ASSIGNMENT_HOST = "sales-demo/development-assignment.js"
VOICE_HOST = "sales-demo/development-voice-host.js"
VOICE_MAIL = "sales-demo/development-mail-transport.js"
CHALLENGE_TAIL_SHA256 = "9402302c05485aad3ccf3d2cbb187f2b22d6ce494b2c8eee554eff84d015cff4"
RECEIPT_SCHEMA = "sales-demo/schema.sql"
FORM1_NAVIGATION = "sales-demo/lead-form1-navigation.js"
FORM1_VALIDATOR = "revenue-leak-test-request-form/functions/revenue_leak_test_request_form/lib/destinations"
PACKAGED_VALIDATOR = "sales-demo/lead-form1-gateway.js"
# The binder reuses the visit journal and route checks. Review this list
# separately so expanding a call worker cannot add a sender to the binder.
TELNYX_HEADER = "sales-demo/development-telnyx-header.js"
TELNYX_INVENTORY = "sales-demo/development-telnyx-inventory.js"
ASSIGNMENT_HOST_SOURCES = (OPERATOR_SOURCES - {OPERATOR_ENTRY}) | {
    TELNYX_HEADER, TELNYX_INVENTORY, "sales-demo/development-assignment-inventory.js",
    ASSIGNMENT_HOST, RECEIPT_SCHEMA, f"{GATEWAY}/lib/http.js",
    *(f"sales-demo/{name}.js" for name in (
        "catalyst-effect-insert", "catalyst-effects", "notifications", "receipt-budget",
        "telnyx-callbacks", "telnyx-progress", "telnyx-route", "telnyx-tablet",
        "telnyx-template", "telnyx-watchdog", "telnyx-wire",
    )),
}
CALL_SOURCES = (OPERATOR_SOURCES - {OPERATOR_ENTRY}) | {
    RECEIPT_SCHEMA,
    "catalyst-mail.js", f"{GATEWAY}/lib/catalyst-mail-wire.js", f"{GATEWAY}/lib/http.js",
    f"{GATEWAY}/lib/zoho-inbox.js",
    *(f"sales-demo/{name}.js" for name in (
        "catalyst-effect-insert", "catalyst-effects",
        "notifications", "original-notification", "receipt-budget",
        "telnyx-call-index", "telnyx-callbacks", "telnyx-conversation", "telnyx-mail-progress",
        "telnyx-progress", "telnyx-route", "telnyx-runtime", "telnyx-tablet", "telnyx-template", "telnyx-usage",
        "telnyx-watchdog", "telnyx-wire", "zoho-mail",
    )),
}
VOICE_COMMANDS = "sales-demo/development-voice-commands.js"
VOICE_PERMIT = "sales-demo/development-voice-permit.js"
TERMINAL_HANDOFF = "sales-demo/development-terminal-handoff.js"
VOICE_HOST_SOURCES = CALL_SOURCES | {
    VOICE_HOST, VOICE_MAIL, VOICE_COMMANDS, VOICE_PERMIT, TELNYX_HEADER, TELNYX_INVENTORY,
    TERMINAL_HANDOFF,
}
# Settlement and monitoring have separate private entries. Neither belongs
# in the callback, the display or the historical diagnostic entries.
TERMINAL_JOB = "sales-demo/development-job/terminal.js"
MONITOR_JOB = "sales-demo/development-job/monitor.js"
TERMINAL_IDENTITY = "sales-demo/development-job/terminal-identity.js"
TERMINAL_JOB_SOURCES = VOICE_HOST_SOURCES | {TERMINAL_JOB, TERMINAL_IDENTITY, JOB_IDENTITY}
MONITOR_JOB_SOURCES = VOICE_HOST_SOURCES | {MONITOR_JOB, TERMINAL_IDENTITY, JOB_IDENTITY}
REPLAY_SOURCES = CALL_SOURCES | {
    "sales-demo/alias-arrival.js", "sales-demo/alias-challenge.js", "sales-demo/alias-event.js",
    "sales-demo/development-receipt-reader.js", TELNYX_HEADER, TELNYX_INVENTORY,
}
SAVED_VISIT = "sales-demo/lead-saved-visit.js"
SAVED_LEAD_SOURCES = {SAVED_VISIT, "sales-demo/lead-business.js", "sales-demo/lead-claims.js"}
LINKED_SOURCES = REPLAY_SOURCES | SAVED_LEAD_SOURCES | {
    LINKED_READER, FORM1_NAVIGATION, PACKAGED_VALIDATOR,
}
DIRECT_OPERATOR = "demo_direct_operator"
DIRECT_ENTRY = "sales-demo/development-direct-operator-entry.js"
DIRECT_DISPLAY = "sales-demo/private-visit-display.js"
DIRECT_CONTROL = "sales-demo/private-visit-control.js"
DIRECT_SETTLE = "demo_direct_settle"
DIRECT_SETTLE_ENTRY = "sales-demo/development-job/direct-settle-entry.js"
DIRECT_PROBE = "demo_direct_probe"
DIRECT_PROBE_ENTRY = "sales-demo/development-job/direct-probe-entry.js"
DIRECT_ARRIVAL = "demo_direct_arrival"
DIRECT_ARRIVAL_ENTRY = "sales-demo/development-direct-arrival-entry.js"
DIRECT_SELECT = "demo_direct_select"
DIRECT_SELECT_ENTRY = "sales-demo/development-direct-selection-entry.js"
AUTHORITY_TARGETS = ("demo_direct_carrier", "demo_direct_control", "demo_direct_link")
AUTHORITY_ENTRY = "sales-demo/development-direct-authority-entry.js"
DIRECT_COMMON = COMMON | VISIT_SOURCES | {
    RECEIPT_SCHEMA, JOB_IDENTITY,
    "launch-phone-admission.js", f"{GATEWAY}/lib/analysis.js",
    *(f"sales-demo/{name}.js" for name in (
        "catalyst-effect-insert", "catalyst-effects", "direct-delivery",
        "direct-mail-roles", "direct-readers", "evidence", "notifications",
        "receipt-budget", "telnyx-intake", "telnyx-progress", "telnyx-watchdog", "telnyx-wire",
    )),
    *(f"direct-voice/{name}.js" for name in (
        "business-policy", "carrier", "handset", "intake", "journal",
        "openai-protocol", "twilio", "visit-context", "visit",
    )),
}
DIRECT_SOURCES = DIRECT_COMMON | {
    DIRECT_ENTRY, LINKED_READER, TABLET, STYLESHEET, "sales-demo/development-operator.js",
    "sales-demo/coverage-walkthrough.js",
    "sales-demo/direct-failure-review.js", "sales-demo/direct-operator.js",
    "direct-voice/host-link.js", "direct-voice/http-body.js", "direct-voice/operator-link.js",
}
AUTHORITY_SOURCES = DIRECT_COMMON | {
    *(f"direct-voice/{name}.js" for name in (
        "assignment", "authority-endpoints", "call-authority", "conversation-archive", "conversation-text",
        "demo-line", "development-authority",
        "host-link", "http-body", "index", "node-handler", "operator-link", "service", "session-watch",
        "settlement-reader", "supervision", "twilio-transport", "visit-owner", "webhooks",
    )),
}
# Only these lazy references may be absent. The pinned private modules
# arrive after the public smoke test. Other roles never ship in this build.
MAIL_CALLBACK_IMPORTS = ("./alias-arrival", "./alias-challenge")
MAIL_TRANSPORT_IMPORTS = ("./development-mail-transport", "./zoho-mail")
DIRECT_SEPARATE = {
    DIRECT_SELECT_ENTRY: {SAVED_VISIT: ("./lead-form1-navigation",)},
    DIRECT_ENTRY: {
        DIRECT_ENTRY: ("./private-visit-display.js", "./private-visit-control.js", "./private-lead-host.js"),
        LINKED_READER: ("./development-receipt-reader",),
        SAVED_VISIT: ("./lead-form1-navigation",),
        "sales-demo/development-operator.js": ("./development-delivery-proof",),
        "sales-demo/direct-operator.js": ("../direct-voice", "./lead-correction"),
        "sales-demo/direct-mail-roles.js": MAIL_CALLBACK_IMPORTS + MAIL_TRANSPORT_IMPORTS,
    },
    DIRECT_SETTLE_ENTRY: {"sales-demo/direct-mail-roles.js": MAIL_CALLBACK_IMPORTS},
    DIRECT_PROBE_ENTRY: {"sales-demo/direct-mail-roles.js": MAIL_CALLBACK_IMPORTS + MAIL_TRANSPORT_IMPORTS},
    DIRECT_ARRIVAL_ENTRY: {"sales-demo/direct-mail-roles.js": MAIL_TRANSPORT_IMPORTS},
    AUTHORITY_ENTRY: {
        "sales-demo/direct-mail-roles.js": MAIL_CALLBACK_IMPORTS + MAIL_TRANSPORT_IMPORTS,
        "direct-voice/index.js": (
            "./openai-session", "./openai-transport", "./terminal-job", "../sales-demo/analytics-projection"),
    },
}
# No registration, Lead reader or deployable entry belongs in this library.
ALIAS_HOST_SOURCES = REPLAY_SOURCES | {ALIAS_HOST, "sales-demo/alias-webhook.js"}
PROGRESS_SOURCES = COMMON | VISIT_SOURCES | {
    PROGRESS_ENTRY, "sales-demo/telnyx-progress.js", "sales-demo/catalyst-effect-insert.js",
}
INVOCATION_CLIENTS = "sales-demo/development-invocation.js"
ENROLLMENT_SOURCES = {
    ENROLLMENT_ENTRY, "sales-demo/alias-event.js", TRANSPORT, INVOCATION_CLIENTS,
    *(f"{GATEWAY}/lib/{name}.js" for name in ("http", "errors", "catalyst-store")),
}

# Keep the alternative Mail receivers on the enrolled mount, in separate archives.
# The signed observer, settlement function and HTTP callback must each have
# exactly one entry. This is an assembly map, never a route registration.
PRIVATE_LOADER = "sales-demo/development-private-source.js"
PRIVATE_SETTINGS = "sales-demo/private-deployment.json"
PRIVATE_HOST = "sales-demo/private-worker.js"
VOICE_SETTINGS = "sales-demo/development-voice-settings.js"
VISIT_PLAN = "sales-demo/development-visit-plan.js"
VISIT_ATTEMPT = "sales-demo/development-visit-attempt.js"
# Both alternatives use the same Job identity. Only the delivery archive
# carries the sender and managed connection transport.
DIRECT_PROBE_SOURCES = DIRECT_COMMON | {
    TERMINAL_IDENTITY, VISIT_ATTEMPT, "sales-demo/development-job/direct-settle-worker.js",
    "direct-voice/http-body.js", "direct-voice/terminal-job.js", "direct-voice/twilio-transport.js",
}
DIRECT_SETTLE_SOURCES = DIRECT_PROBE_SOURCES | {
    VOICE_MAIL, "sales-demo/zoho-mail.js", "sales-demo/original-notification.js",
    "catalyst-mail.js", f"{GATEWAY}/lib/catalyst-mail-wire.js", f"{GATEWAY}/lib/zoho-inbox.js",
}
DIRECT_ARRIVAL_SOURCES = DIRECT_COMMON | {
    "sales-demo/alias-arrival.js", "sales-demo/alias-challenge.js", "sales-demo/alias-event.js", f"{GATEWAY}/lib/http.js",
}
# The CRM action can reserve a selection. It has no call effects, tablet
# renderer, correction or assisted enrollment role.
DIRECT_SELECT_SOURCES = (COMMON - {"sales-demo/catalyst-effect-records.js"}) | VISIT_SOURCES | SAVED_LEAD_SOURCES | {
    LEAD_SELECTION, JOB_IDENTITY, RECEIPT_SCHEMA, "sales-demo/evidence.js", "launch-phone-admission.js",
    f"{GATEWAY}/lib/analysis.js",
}
VOICE_ENTRIES = {
    "demo_voice": ("sales-demo/development-voice-entry.js", VOICE_HOST_SOURCES),
    "demo_call_watch": ("sales-demo/development-job/monitor-entry.js", MONITOR_JOB_SOURCES),
    "demo_terminal_check": ("sales-demo/development-job/terminal-entry.js", TERMINAL_JOB_SOURCES),
}
MAIL_ENTRIES = {
    DIRECT_ARRIVAL: (DIRECT_ARRIVAL_ENTRY, DIRECT_ARRIVAL_SOURCES),
    "demo_mail_arrival": ("sales-demo/development-mail-arrival-entry.js", ALIAS_HOST_SOURCES),
    "demo_mail_challenge": ("sales-demo/development-mail-challenge-entry.js",
                            (ENROLLMENT_SOURCES - {ENROLLMENT_ENTRY}) |
                            {"sales-demo/alias-arrival.js", "sales-demo/alias-challenge.js"}),
}
WORKERS = {
    **VOICE_ENTRIES, **MAIL_ENTRIES,
    **dict.fromkeys(AUTHORITY_TARGETS, (AUTHORITY_ENTRY, AUTHORITY_SOURCES)),
    DIRECT_SETTLE: (DIRECT_SETTLE_ENTRY, DIRECT_SETTLE_SOURCES),
    DIRECT_PROBE: (DIRECT_PROBE_ENTRY, DIRECT_PROBE_SOURCES),
    DIRECT_SELECT: (DIRECT_SELECT_ENTRY, DIRECT_SELECT_SOURCES),
    "demo_assign_visit": ("sales-demo/development-job/assignment-entry.js",
                          ASSIGNMENT_HOST_SOURCES | {JOB_IDENTITY, TERMINAL_IDENTITY, VISIT_PLAN, VISIT_ATTEMPT}),
}


def check(condition, message):
    if not condition:
        raise SystemExit(message)


def safe(path):
    path = path.absolute()
    check(".." not in path.parts and not any(
        p.is_symlink() or getattr(p, "is_junction", lambda: False)()
        for p in (path, *path.parents)
    ), "Symlinks, junctions and traversal are forbidden.")
    return path


def encode(data):
    return (json.dumps(data, sort_keys=True, indent=2) + "\n").encode()


def unique(pairs):
    check(len(dict(pairs)) == len(pairs), "Duplicate binding key.")
    return dict(pairs)


def package_target(operator, progress, enrollment=False, mail_connection=False, reader=False, linked_operator=False,
                   worker=None, direct_operator=False):
    """Keep each entry, private import and reviewed dependency set together."""
    check(sum((operator, progress, enrollment, mail_connection, reader, linked_operator,
               worker is not None, direct_operator)) <= 1,
          "Choose one Development target.")
    if direct_operator:
        return DIRECT_OPERATOR, DIRECT_ENTRY, "./direct-operator-binding.json", DIRECT_SOURCES
    if worker is not None:
        check(worker in WORKERS, "Unknown Development worker.")
        entry, library = WORKERS[worker]
        sources = library | {entry, PRIVATE_LOADER, INVOCATION_CLIENTS}
        if worker in VOICE_ENTRIES:
            sources.update({VOICE_SETTINGS, VISIT_ATTEMPT})
        name = ENROLLMENT if worker in MAIL_ENTRIES else worker
        return (DIRECT_SETTLE if worker == DIRECT_PROBE else name), entry, None, sources
    if linked_operator:
        return OPERATOR, LINKED_ENTRY, "./linked-operator-binding.json", LINKED_SOURCES | {LINKED_ENTRY}
    if reader:
        return PROGRESS, READER_ENTRY, "./reader-binding.json", LINKED_SOURCES | {READER_ENTRY, JOB_IDENTITY}
    if mail_connection:
        return MAIL_CONNECTION, MAIL_CONNECTION_ENTRY, "./mail-connection-binding.json", MAIL_CONNECTION_SOURCES
    if enrollment:
        return ENROLLMENT, ENROLLMENT_ENTRY, "./enrollment-binding.json", ENROLLMENT_SOURCES
    if progress:
        return PROGRESS, PROGRESS_ENTRY, "./progress-binding.json", PROGRESS_SOURCES
    if operator:
        return OPERATOR, OPERATOR_ENTRY, "./operator-binding.json", OPERATOR_SOURCES
    return JOB, ENTRY, "./binding.json", SOURCES


def build_node():
    env = {k: v for k, v in os.environ.items() if k.upper() not in ("NODE_OPTIONS", "NODE_PATH")}
    node = shutil.which("node")
    check(node, "Node is required.")
    raw = subprocess.run([node, "--version"], env=env, capture_output=True, check=True, timeout=10).stdout
    version = re.fullmatch(rb"v24\.(\d+)\.(\d+)", raw.strip())
    check(version and tuple(map(int, version.groups())) >= (22, 1), "Use Node 24.22.1 or later 24.x.")
    return node, env


def validate_enrollment(data):
    fields = {"projectId", "origin", "enrollmentId", "ruleDigest", "opensAt", "expiresAt", "wrappingKey"}
    times = {"opensAt", "expiresAt"}
    check(isinstance(data, dict) and set(data) == fields
          and all(isinstance(data[key], str) for key in fields - times)
          and all(type(data[key]) is int for key in times)
          and re.fullmatch(r"[1-9][0-9]{0,29}", data["projectId"])
          and DEVELOPMENT_ORIGIN.fullmatch(data["origin"])
          and all(re.fullmatch(r"[0-9a-f]{64}", data[key]) for key in ("enrollmentId", "ruleDigest"))
          and data["enrollmentId"] != data["ruleDigest"]
          and 0 < data["opensAt"] < data["expiresAt"] <= data["opensAt"] + 300_000
          and re.fullmatch(r"[A-Za-z0-9+/]{563}=", data["wrappingKey"]), "Invalid enrollment binding.")
    # RSA-3072/e=65537 SPKI is 422 bytes. Require exact round trips because
    # permissive decoders can accept noncanonical text or trailing DER bytes.
    script = """
        const text = require('node:fs').readFileSync(0, 'ascii');
        const der = Buffer.from(text, 'base64');
        const options = {format: 'der', type: 'spki'};
        const key = require('node:crypto').createPublicKey({...options, key: der});
        if (der.toString('base64') !== text || key.type !== 'public' || key.asymmetricKeyType !== 'rsa'
            || key.asymmetricKeyDetails.modulusLength !== 3072 || key.asymmetricKeyDetails.publicExponent !== 65537n
            || !key.export(options).equals(der)) process.exit(1);
    """
    node, env = build_node()
    result = subprocess.run([node, "--no-global-search-paths", "--permission", "-e", script],
                            input=data["wrappingKey"].encode("ascii"), env=env, capture_output=True, timeout=10)
    check(result.returncode == 0, "Invalid enrollment public key.")
    check(0 < data["expiresAt"] - time_ns() // 1_000_000 <= 7_200_000,
          "Enrollment must expire within the next two hours.")


def validate_binding(data, operator=False, progress=False, enrollment=False, mail_connection=False, reader=False,
                     linked_operator=False, worker=None, direct_operator=False):
    package_target(operator, progress, enrollment, mail_connection, reader, linked_operator, worker, direct_operator)
    if direct_operator:
        check(isinstance(data, dict) and set(data) - {"savedLead"} == {"operator", "displaySha256", "controlSha256"},
              "Expected a direct operator and two reviewed private hosts.")
        target = data["operator"]
        check(isinstance(target, dict) and set(target) == {
            "target", "projectId", "origin", "operatorDigest", "operatorSubjectDigest"}
            and all(isinstance(v, str) for v in target.values()) and target["target"] == DIRECT_OPERATOR
            and DEVELOPMENT_ORIGIN.fullmatch(target["origin"]) and re.fullmatch(r"[1-9][0-9]{0,29}", target["projectId"]),
            "Invalid direct operator binding.")
        pins = [data["displaySha256"], data["controlSha256"], target["operatorDigest"], target["operatorSubjectDigest"]]
        if "savedLead" in data:
            saved = data["savedLead"]
            check(isinstance(saved, dict) and set(saved) == {"hostSha256", "receiptKeySha256", "selectionKeySha256"},
                  "Invalid direct saved Lead binding.")
            pins.extend(saved.values())
        check(all(isinstance(pin, str) and re.fullmatch(r"[a-f0-9]{64}", pin) for pin in pins)
              and len(set(pins)) == len(pins), "Require distinct direct operator and host pins.")
        return
    if worker is not None:
        check(isinstance(data, dict) and set(data) == {"projectId", "target", "origin", "sourceRevision", "hostSha256"}
              and all(isinstance(v, str) for v in data.values()) and data["target"] == worker
              and re.fullmatch(r"[1-9][0-9]{0,29}", data["projectId"]) and DEVELOPMENT_ORIGIN.fullmatch(data["origin"])
              and re.fullmatch(r"[a-f0-9]{40}", data["sourceRevision"])
              and re.fullmatch(r"[a-f0-9]{64}", data["hostSha256"]), "Invalid private worker binding.")
        return
    if linked_operator:
        check(isinstance(data, dict) and set(data) - {"savedLead"} == {"operator", "hostSha256"}
              and isinstance(data["hostSha256"], str) and re.fullmatch(r"[0-9a-f]{64}", data["hostSha256"]),
              "Expected a private operator and a reviewed host digest.")
        if "savedLead" in data:
            saved = data["savedLead"]
            check(isinstance(saved, dict) and set(saved) - {"form1HostSha256"} == {
                  "hostSha256", "receiptKeySha256", "eventKeySha256"}
                  and all(isinstance(pin, str) and re.fullmatch(r"[0-9a-f]{64}", pin) for pin in saved.values())
                  and len({data["hostSha256"], *saved.values()}) == len(saved) + 1, "Invalid saved Lead binding.")
        return validate_binding(data["operator"], operator=True)
    if mail_connection or reader:
        common = {"projectId", "poolId", "functionId", "jobName", "opensAt", "expiresAt"}
        extra = {"job", "requestId", "requestOwner"} if reader else {"connectionLinkName"}
        check(isinstance(data, dict)
              and set(data) == common | extra
              and all(isinstance(data[k], str) and re.fullmatch(r"[1-9][0-9]{0,29}", data[k])
                      for k in ("projectId", "poolId", "functionId"))
              and isinstance(data["jobName"], str) and re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,19}", data["jobName"])
              and all(type(data[k]) is int for k in ("opensAt", "expiresAt"))
              and 0 < data["opensAt"] < data["expiresAt"] <= data["opensAt"] + 7_200_000,
              "Invalid Development check binding.")
        check(0 < data["expiresAt"] - time_ns() // 1_000_000 <= 7_200_000,
              ("Reader" if reader else "Mail connection") + " check must expire within the next two hours.")
        if mail_connection:
            check(isinstance(data["connectionLinkName"], str)
                  and re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,99}", data["connectionLinkName"]),
                  "Invalid Mail connection binding.")
            return
        check_start = data["opensAt"]
        check(isinstance(data["job"], dict)
              and all(data["job"].get(k) == data[k] for k in ("projectId", "poolId")),
              "Unrelated historical request.")
    if enrollment:
        return validate_enrollment(data)
    if operator:
        check(isinstance(data, dict)
              and set(data) - {"deliveryDigest"} == {"job", "origin", "operatorDigest", "requestId", "requestOwner"}
              and all(isinstance(data[k], str) for k in data if k != "job")
              and ("deliveryDigest" not in data or re.fullmatch(r"[0-9a-f]{64}", data["deliveryDigest"]))
              and DEVELOPMENT_ORIGIN.fullmatch(data["origin"])
              and re.fullmatch(r"[0-9a-f]{64}", data["operatorDigest"]), "Invalid operator binding.")
    if operator or reader:
        check(isinstance(data["requestId"], str) and re.fullmatch(r"[1-9][0-9]{0,29}", data["requestId"])
              and isinstance(data["requestOwner"], str)
              and re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}",
                               data["requestOwner"]), "Invalid request binding.")
        data = data["job"]
    pins = {"operatorDigest", "revision", "stopRevision"} if progress else set()
    check(isinstance(data, dict) and set(data) == {"projectId", "poolId", "expiresAt"} | pins
          and all(isinstance(v, str) for v in data.values())
          and all(re.fullmatch(r"[1-9][0-9]{0,29}", data[k]) for k in ("projectId", "poolId"))
          and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{3})?Z",
                           data["expiresAt"]), "Invalid binding.")
    if progress:
        check(all(re.fullmatch(r"[0-9a-f]{64}", data[key]) for key in pins)
              and len({data[key] for key in pins}) == len(pins), "Invalid progress binding.")
    until = datetime.fromisoformat(data["expiresAt"][:-1] + "+00:00")
    # The operator and reader authenticate an existing row. The original timestamp is a
    # namespace component and confers no authority to run the Job again.
    if reader:
        check(until < datetime.fromtimestamp(check_start / 1000, timezone.utc), "Expected a closed request Job.")
    elif not operator:
        check(timedelta(0) < until - datetime.now(timezone.utc) <= timedelta(hours=2),
              "Binding must expire within the next two hours.")


def source_files(operator=False, progress=False, enrollment=False, mail_connection=False, reader=False,
                 linked_operator=False, worker=None, direct_operator=False, *, saved_lead=False):
    """Fail on dependency drift instead of automatically expanding the deployment."""
    _, entry, binding, sources = package_target(operator, progress, enrollment, mail_connection, reader,
                                                linked_operator, worker, direct_operator)
    if saved_lead:
        check(linked_operator or direct_operator, "Saved Lead selection requires a linked or direct operator.")
        sources = sources | SAVED_LEAD_SOURCES | {LEAD_SELECTION}
    return collect_sources(entry, binding, sources,
                           operator or progress or enrollment or mail_connection or reader or linked_operator
                           or bool(worker) or direct_operator)


def private_display_host(digest):
    """Only the separately reviewed source may complete the linked assembly. Never execute it here."""
    return private_source(PRIVATE / "linked-operator" / "private-display-host.js", digest, ("resolveReader",))


def private_source(path, digest, methods, sdk=False):
    path = safe(path)
    label = {("resolveReader",): "display", ("resolveSelection",): "saved Lead",
             ("readApproval", "issueOrResume", "verifyIssued"): "Form 1 bridge"}.get(methods, "worker")
    check(path.is_file() and 0 < path.stat().st_size <= 65536, f"Missing reviewed private {label} host.")
    raw = path.read_bytes()
    check(hashlib.sha256(raw).hexdigest() == digest, f"Private {label} host differs from the reviewed source.")
    source = raw.decode("utf-8")
    imports = re.findall(r"""\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)""", source)
    allowed = {"node:crypto", "node:https", "node:util"}
    if sdk:
        allowed.add("zcatalyst-sdk-node")
    check(len(imports) == len(re.findall(r"\brequire\s*\(", source))
          and set(imports) <= allowed and not re.search(r"\bimport\s*\(", source)
          and all(name in source for name in methods),
          f"Unexpected private {label} dependency or export.")
    node, env = build_node()
    subprocess.run([node, "--check", "-"], input=raw, env=env, capture_output=True, timeout=10, check=True)
    return raw


def linked_reader_files():
    """Check the private reader without granting it a handler, credentials or a deployment target."""
    return collect_sources(LINKED_READER, None, LINKED_SOURCES, True)


def alias_host_files():
    """Only the private signed-arrival library. There is no binding or deployment target."""
    return collect_sources(ALIAS_HOST, None, ALIAS_HOST_SOURCES, True)


def assignment_host_files():
    """Collect the private visit binder with no deployment entry or supplied authority."""
    return collect_sources(ASSIGNMENT_HOST, None, ASSIGNMENT_HOST_SOURCES, True)


def voice_host_files():
    """Private call worker with its own notification sender, never a deployment target."""
    return collect_sources(VOICE_HOST, None, VOICE_HOST_SOURCES, True)


def terminal_job_files():
    """Collect the separate settlement library without a trigger, manifest or private binding."""
    return collect_sources(TERMINAL_JOB, None, TERMINAL_JOB_SOURCES, True)


def monitor_job_files():
    """Collect the private observer without an installation, schedule or grant."""
    return collect_sources(MONITOR_JOB, None, MONITOR_JOB_SOURCES, True)


def voice_mail_source(data):
    # The transport ends with a separate challenge sender and its lazy imports.
    # Remove only that reviewed suffix. Check all remaining imports as usual.
    sender, marker, tail = data.partition(b"\nfunction createDevelopmentChallengeSender(")
    check(marker and hashlib.sha256(marker + tail).hexdigest() == CHALLENGE_TAIL_SHA256
          and b"module.exports" not in sender and b"createDevelopmentChallengeSender" not in sender,
          "Unexpected Mail challenge export. Review required.")
    return sender + b"\nmodule.exports = { createDevelopmentMailSender };\n"


def verify_worker_source(files, revision):
    """Match every public input to one commit, independently of unrelated worktree edits."""
    check(re.fullmatch(r"[a-f0-9]{40}", revision), "Invalid source revision.")
    inputs = {**files, "scripts/build-demo-job.py": safe(Path(__file__)).read_bytes(),
              LOCK.relative_to(RUNTIME).as_posix(): safe(LOCK).read_bytes()}
    git = ["git", "--no-replace-objects", "-C", str(RUNTIME)]
    head = subprocess.run([*git, "rev-parse", "HEAD"], check=True, capture_output=True, timeout=10)
    check(head.stdout.strip() == revision.encode(), "Checkout differs from the reviewed revision.")
    # The linked package renames one shared validator. Read the original
    # blob from the same commit, never a look-alike in the demo directory.
    requests = []
    for name in inputs:
        original = f"../{FORM1_VALIDATOR}.js" if name == PACKAGED_VALIDATOR else name
        requests.append(f"{revision}:./{original}\n")
    batch = subprocess.run([*git, "cat-file", "--batch"], input="".join(requests).encode(), check=True,
                           capture_output=True, timeout=20)
    stream = io.BytesIO(batch.stdout)
    for name, packaged in inputs.items():
        header = stream.readline().split()
        check(len(header) == 3 and header[1] == b"blob" and header[2].isdigit(),
              "Untracked or missing worker input.")
        content = normalized_source(name, stream.read(int(header[2])))
        if name == VOICE_MAIL:
            content = voice_mail_source(content)
        check(stream.read(1) == b"\n" and content == packaged.replace(b"\r\n", b"\n"),
              "Worker files differ from the reviewed revision.")
    check(not stream.read(), "Unexpected worker input.")


def normalized_source(name, data):
    """Apply the same reviewed import relocation to checkout and revision bytes."""
    data = data.replace(b"\r\n", b"\n")
    if name == FORM1_NAVIGATION:
        dependency = f"require('../../{FORM1_VALIDATOR}')".encode()
        check(data.count(dependency) == 1, "Stale Form 1 gateway dependency.")
        data = data.replace(dependency, b"require('./lead-form1-gateway')")
    return data


def linked_source(name):
    # Share Form 1's exact gateway validator without packaging the issuer,
    # accepting arbitrary sibling imports or putting ../ in an archive path.
    source = RUNTIME.parent / (FORM1_VALIDATOR + ".js") if name == PACKAGED_VALIDATOR else RUNTIME / name
    return normalized_source(name, safe(source).read_bytes())


def collect_sources(entry, binding, sources, allow_transport):
    files, pending = {}, [entry]
    separate_roles = DIRECT_SEPARATE.get(entry, {})
    while pending:
        name = pending.pop()
        if name in files:
            continue
        check(name in sources, "Unreviewed Development dependency.")
        files[name] = linked_source(name)
        if name == VOICE_MAIL and (VOICE_HOST in sources or entry == DIRECT_SETTLE_ENTRY):
            files[name] = voice_mail_source(files[name])
        if name.endswith(".js"):
            js = files[name].decode()
            imports = re.findall(r"""\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)""", js)
            check(len(imports) == len(re.findall(r"\brequire\s*\(", js)), "Dynamic import refused.")
            if name == entry and binding is not None:
                check(imports.count(binding) == 1, "Missing or duplicate private binding.")
            for separate in separate_roles.get(name, ()):
                check(imports.count(separate) == 1, "Unexpected direct role dependency.")
                imports.remove(separate)
            if name == entry == LINKED_ENTRY:
                for private in ("./private-display-host.js", "./private-lead-host.js", "./private-form1-host.js"):
                    check(imports.count(private) == 1, "Missing or duplicate private operator host.")
                    imports.remove(private)
            if name == entry and entry in (LINKED_ENTRY, DIRECT_ENTRY):
                # Private modules are bound separately after the public
                # assembly. Only the saved-Lead variant ships the resolver.
                check(imports.count("./lead-selection") == 1, "Missing or duplicate saved Lead selector.")
                if LEAD_SELECTION not in sources:
                    imports.remove("./lead-selection")
            if entry == DIRECT_ENTRY and name == LINKED_READER:
                check(imports.count("./lead-saved-visit") == 1, "Missing or duplicate saved visit dependency.")
                if LEAD_SELECTION not in sources:
                    imports.remove("./lead-saved-visit")
            if name == PRIVATE_LOADER:
                for private in ("./private-worker.js", "./private-deployment.json"):
                    check(imports.count(private) == 1, "Missing or duplicate private dependency.")
                    imports.remove(private)
            if name == TRANSPORT:
                check(allow_transport
                      and {dep for dep in imports if dep.startswith("zcatalyst-sdk-node/")} == TRANSPORT_SDK,
                      "Unreviewed SDK transport dependency.")
            if name == "sales-demo/ledger.js" and (entry in (
                    LINKED_READER, LINKED_ENTRY, DIRECT_ENTRY, READER_ENTRY, ALIAS_HOST, ASSIGNMENT_HOST,
                    VOICE_HOST, TERMINAL_JOB, MONITOR_JOB) or PRIVATE_LOADER in sources):
                check("join(__dirname, 'schema.sql')" in js, "Stale receipt schema dependency.")
                pending.append(RECEIPT_SCHEMA)
            if name == TABLET:
                check("join(__dirname, 'development-tablet.css')" in js, "Stale stylesheet dependency.")
                pending.append(STYLESHEET)
            for dep in imports:
                if dep.startswith("node:") or dep == "zcatalyst-sdk-node":
                    continue
                if name == TRANSPORT and dep in TRANSPORT_SDK:
                    continue
                if name == entry and dep == binding:
                    continue
                check(dep.startswith(("./", "../")), "Unknown external dependency.")
                target = posixpath.normpath(posixpath.join(posixpath.dirname(name), dep))
                pending.append(target if target.endswith((".js", ".json")) else target + ".js")
    check(files.keys() == sources, "Stale source allowlist.")
    return files


def add_manifest(files, operator=False, progress=False, enrollment=False, mail_connection=False, reader=False,
                 linked_operator=False, worker=None, direct_operator=False):
    name, entry, _, _ = package_target(operator, progress, enrollment, mail_connection, reader, linked_operator,
                                       worker, direct_operator)
    http = (operator or enrollment or linked_operator or direct_operator or worker in MAIL_ENTRIES
            or worker in AUTHORITY_TARGETS or worker in ("demo_voice", DIRECT_SELECT))
    kind = "advancedio" if http else "job"
    entry = entry.removesuffix("/index.js")
    raw = safe(LOCK).read_bytes().replace(b"\r\n", b"\n")
    check(hashlib.sha256(raw).hexdigest() == LOCK_SHA256, "SDK lock changed. Review required.")
    lock = json.loads(raw)
    root = lock["packages"][""]
    lock["name"] = root["name"] = name  # Only the function name differs from the audited lock.
    files["package-lock.json"] = encode(lock)
    files["package.json"] = encode(dict(root, private=True, type="commonjs", main="index.js"))
    files["catalyst-config.json"] = encode({
        "deployment": {"name": name, "stack": "node24", "type": kind},
        "execution": {"main": "index.js"},
    })
    # The shared authority factory receives one reviewed role at build time.
    # No request or private binding can choose a different listener.
    pin = f"('{worker}')" if worker in AUTHORITY_TARGETS else ""
    files["index.js"] = f"'use strict';\nmodule.exports = require('./{entry}'){pin};\n".encode()
    return lock


def package(files, stage, operator=False, progress=False, enrollment=False, mail_connection=False, reader=False,
            linked_operator=False, worker=None, direct_operator=False):
    lock = add_manifest(files, operator, progress, enrollment, mail_connection, reader, linked_operator,
                        worker, direct_operator)
    for name, content in files.items():
        path = stage / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)

    node, env = build_node()

    def run(*args):
        return subprocess.run(args, cwd=stage, env=env, capture_output=True,
                              check=True, timeout=90).stdout.strip().decode()

    npm = shutil.which("npm.cmd" if os.name == "nt" else "npm")
    check(npm, "npm is required.")
    if os.name == "nt":
        npm = Path(npm).parent / "node_modules/npm/bin/npm-cli.js"
    run(node, str(Path(npm).resolve()), "ci", "--ignore-scripts", "--omit=dev", "--no-audit",
        "--no-fund", "--offline", "--bin-links=false")
    for path in (stage / "node_modules").rglob("*"):
        safe(path)
        rel = path.relative_to(stage)
        if path.is_dir() or rel.as_posix() == "node_modules/.package-lock.json":
            continue
        check("/".join(rel.parts[:2]) in lock["packages"] and path.is_file(),
              "Unexpected installed package.")
        if any(part.startswith(".") or part.lower() in {
            "test", "tests", "__tests__", "fixtures", "examples", "mocks",
        } for part in rel.parts) or re.search(r"\.(test|spec)\.", path.name):
            continue
        if (path.suffix in {".js", ".mjs", ".cjs"} or path.name == "package.json"
                or path.name.upper().startswith("LICENSE")):
            files[rel.as_posix()] = path.read_bytes()
        else:
            path.unlink()  # Smoke-test the filtered temporary package, without binding.
    smoke = ("if (typeof require('./index') !== 'function' || "
             "typeof require('zcatalyst-sdk-node').initialize !== 'function') process.exit(1);")
    if operator or progress or enrollment or mail_connection or reader or linked_operator or worker or direct_operator:
        smoke += f"for (const path of {json.dumps(sorted(TRANSPORT_SDK))}) require(path);"
    if mail_connection or reader or worker in (
            "demo_assign_visit", "demo_call_watch", "demo_terminal_check", DIRECT_SETTLE, DIRECT_PROBE):
        # Both services are loaded lazily. Use the SDK's current job() method.
        smoke += ("if (typeof require('zcatalyst-sdk-node/lib/job-scheduling/index').JobScheduling"
                  ".prototype.job !== 'function' || typeof require('zcatalyst-sdk-node/lib/job-scheduling/job')"
                  ".default.prototype.getJob !== 'function') process.exit(1);")
    if (mail_connection or linked_operator or worker in VOICE_ENTRIES
            or worker in ("demo_assign_visit", "demo_mail_arrival", DIRECT_SETTLE)):
        smoke += ("if (typeof require('zcatalyst-sdk-node/lib/connections/connections').Connections"
                  ".prototype.getConnectionCredentials !== 'function') process.exit(1);")
    if reader or linked_operator or worker or direct_operator:
        smoke += ("if (typeof require('zcatalyst-sdk-node/lib/zcql/zcql').ZCQL"
                  ".prototype.executeZCQLQuery !== 'function') process.exit(1);")
    run(node, "--no-global-search-paths", "--permission", "--allow-fs-read=*", "-e", smoke)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    target = parser.add_mutually_exclusive_group()
    target.add_argument("--operator", action="store_true", help="Build demo_operator instead of the request Job.")
    target.add_argument("--linked-operator", action="store_true", help="Build demo_operator with a pinned private reader.")
    target.add_argument("--direct-operator", action="store_true",
                        help="Build the direct operator with optional saved Lead selection.")
    target.add_argument("--worker", choices=sorted(WORKERS), help="Assemble one reviewed private Development function.")
    target.add_argument("--progress", action="store_true", help="Build the private demo_progress_check Job.")
    target.add_argument("--reader", action="store_true", help="Build a read-only check on demo_progress_check.")
    target.add_argument("--enrollment", action="store_true", help="Build the private demo_mail enrollment function.")
    target.add_argument("--mail-connection", action="store_true", help="Build only the private no-send Mail Job.")
    parser.add_argument("--revision", action="append", help="Reviewed commit for the linked or direct operator.")
    parser.add_argument("--binding", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    if args.linked_operator or args.direct_operator:
        check(args.revision and len(args.revision) == 1 and re.fullmatch(r"[a-f0-9]{40}", args.revision[0]),
              "Supply one reviewed --revision for the selected operator.")
    else:
        check(args.revision is None, "--revision applies only to the linked or direct operator.")
    output = safe(args.output)
    check(output.is_relative_to(PRIVATE) and output.resolve().is_relative_to(PRIVATE.resolve())
          and output.parent.is_dir() and re.fullmatch(r"[\w.-]+\.zip", output.name)
          and not output.exists(), "Choose an unused .zip path in .codex-tmp.")
    binding = safe(args.binding)
    check(binding.is_file() and binding.stat().st_size <= 1024, "Invalid binding file.")
    data = json.loads(binding.read_text(encoding="utf-8-sig"), object_pairs_hook=unique)
    modes = (args.operator, args.progress, args.enrollment, args.mail_connection, args.reader, args.linked_operator)
    if args.worker:
        modes += (args.worker,)
    if args.direct_operator:
        modes += (None, True)
        check(binding.is_relative_to(PRIVATE), "Keep the direct operator binding outside the source tree.")
    validate_binding(data, *modes)
    saved_lead = (args.linked_operator or args.direct_operator) and "savedLead" in data
    assisted = args.linked_operator and saved_lead and "form1HostSha256" in data["savedLead"]
    files = source_files(*modes, saved_lead=saved_lead)
    if args.linked_operator or args.direct_operator:
        verify_worker_source(files, args.revision[0])
    if args.direct_operator:
        root = PRIVATE / "direct-operator"
        display = private_source(root / "private-visit-display.js", data["displaySha256"], ("resolveDisplay",))
        control = private_source(root / "private-visit-control.js", data["controlSha256"], ("resolveControl",))
    host = private_display_host(data["hostSha256"]) if args.linked_operator else None
    if saved_lead:
        check(binding.is_relative_to(PRIVATE), "Keep the saved Lead binding outside the source tree.")
        operator_root = PRIVATE / ("direct-operator" if args.direct_operator else "linked-operator")
        lead_host = private_source(operator_root / "private-lead-host.js",
                                   data["savedLead"]["hostSha256"], ("resolveSelection",), sdk=True)
    if assisted:
        form1_host = private_source(PRIVATE / "linked-operator" / "private-form1-host.js",
                                    data["savedLead"]["form1HostSha256"], ("readApproval", "issueOrResume", "verifyIssued"))
    if args.worker:
        check(binding.is_relative_to(PRIVATE), "Keep the worker binding outside the source tree.")
        verify_worker_source(files, data["sourceRevision"])
        methods = {**dict.fromkeys(AUTHORITY_TARGETS, ("resolveAuthority",)),
                   "demo_assign_visit": ("resolveAssignment",),
                   DIRECT_SETTLE: ("resolveSettlement",),
                   DIRECT_PROBE: ("resolveProbe",),
                   DIRECT_ARRIVAL: ("resolveDirectArrival",),
                   DIRECT_SELECT: ("resolveLeadAction",),
                   "demo_mail_challenge": ("currentChallenge", "readCandidate"),
                   "demo_mail_arrival": ("resolveArrival",)}.get(args.worker, ("resolveVoice",))
        host = private_source(PRIVATE / args.worker / "private-worker.js", data["hostSha256"], methods,
                              sdk=args.worker != "demo_mail_challenge")
    with tempfile.TemporaryDirectory() as folder:
        package(files, safe(Path(folder)), *modes)
    if args.worker:
        files[PRIVATE_HOST] = host
        binding_path = PRIVATE_SETTINGS
    else:
        if args.direct_operator:
            files[DIRECT_DISPLAY] = display
            files[DIRECT_CONTROL] = control
        if host is not None:
            files[PRIVATE_DISPLAY] = host
        if saved_lead:
            files[PRIVATE_LEAD] = lead_host
        if assisted:
            files[PRIVATE_FORM1] = form1_host
        _, entry, private_import, _ = package_target(*modes)
        binding_path = posixpath.normpath(posixpath.join(posixpath.dirname(entry), private_import))
    files[binding_path] = encode(data)
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for name in sorted(files):
            info = zipfile.ZipInfo(name)
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            archive.writestr(info, files[name], compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
    validate_binding(data, *modes)
    with safe(output).open("xb") as out:
        out.write(buffer.getvalue())
    print(f"Built {len(files)} files. SHA256 {hashlib.sha256(buffer.getvalue()).hexdigest()}")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.SubprocessError):
        raise SystemExit("Private build failed. Verify UTC binding, file access, Node and offline npm cache.") from None
