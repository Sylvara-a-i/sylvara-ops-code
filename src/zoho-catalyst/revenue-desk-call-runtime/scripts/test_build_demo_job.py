"""Offline boundary checks for the private Catalyst Development packages."""

import base64
import hashlib
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
import zipfile
from datetime import datetime, timedelta, timezone
from itertools import combinations
from pathlib import Path
from time import time_ns
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("builder", Path(__file__).with_name("build-demo-job.py"))
builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(builder)

JOB = {"projectId": "11", "poolId": "22", "expiresAt": "2000-01-01T00:00:00.000Z"}
OPERATOR = {
    "job": JOB, "origin": "https://synthetic-demo.development.catalystserverless.com",
    "operatorDigest": "a" * 64, "requestId": "33",
    "requestOwner": "00000000-0000-4000-8000-000000000001",
}
PINS = {"operatorDigest": "a" * 64, "revision": "b" * 64, "stopRevision": "c" * 64}
AUTHORITY_TARGETS = ("demo_direct_carrier", "demo_direct_control", "demo_direct_link")


def current_job(minutes=30):
    until = datetime.now(timezone.utc) + timedelta(minutes=minutes)
    return dict(JOB, expiresAt=until.strftime("%Y-%m-%dT%H:%M:%SZ"))


class DevelopmentBuildTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Generate a synthetic public key. Its private counterpart never leaves Node.
        node, env = builder.build_node()
        script = """
            const {publicKey} = require('node:crypto').generateKeyPairSync('rsa', {modulusLength: 3072});
            process.stdout.write(publicKey.export({format: 'der', type: 'spki'}).toString('base64'));
        """
        cls.public = subprocess.run([node, "--no-global-search-paths", "--permission", "-e", script],
                                    env=env, capture_output=True, check=True, timeout=30).stdout.decode("ascii")

    def enrollment(self):
        now = time_ns() // 1_000_000
        return {"projectId": "11", "origin": OPERATOR["origin"], "enrollmentId": "1" * 64,
                "ruleDigest": "2" * 64, "opensAt": now, "expiresAt": now + 300_000, "wrappingKey": self.public}

    def test_enrollment_requires_only_exact_short_lived_development_fields(self):
        binding = self.enrollment()
        start = binding["opensAt"]
        with patch.object(builder, "time_ns", return_value=start * 1_000_000):
            builder.validate_binding(binding, enrollment=True)
            builder.validate_binding(dict(binding, opensAt=start + 7_199_999, expiresAt=start + 7_200_000),
                                     enrollment=True)
            for change in [
                {"projectId": 11}, {"projectId": "011"}, {"projectId": "0"}, {"projectId": "9" * 31},
                {"origin": "https://synthetic.catalystserverless.com"}, {"origin": binding["origin"] + "/"},
                {"enrollmentId": "A" * 64}, {"ruleDigest": "a" * 63}, {"ruleDigest": binding["enrollmentId"]},
                {"opensAt": str(start)}, {"opensAt": True}, {"opensAt": float(start)},
                {"expiresAt": False}, {"expiresAt": float(start + 1)}, {"expiresAt": str(start + 1)},
                {"opensAt": start - 1, "expiresAt": start}, {"opensAt": binding["expiresAt"]},
                {"opensAt": binding["expiresAt"] + 1}, {"expiresAt": start + 300_001},
                {"opensAt": start + 7_200_000, "expiresAt": start + 7_200_001}, {"poolId": "22"},
            ]:
                with self.subTest(change=change), self.assertRaises(SystemExit):
                    builder.validate_binding({**binding, **change}, enrollment=True)
        for key in binding:
            with self.subTest(missing=key), self.assertRaises(SystemExit):
                builder.validate_binding({k: v for k, v in binding.items() if k != key}, enrollment=True)
        for mode in ({}, {"operator": True}, {"progress": True}):
            with self.assertRaises(SystemExit):
                builder.validate_binding(binding, **mode)

    def test_enrollment_rejects_private_malformed_or_noncanonical_keys(self):
        # Synthetic PKCS#8 Ed25519 private key constructed in memory only.
        private = bytes.fromhex("302e020100300506032b657004220420") + os.urandom(32)
        public = base64.b64decode(self.public)
        noncanonical = self.public[:-2] + "F="
        self.assertEqual(base64.b64decode(noncanonical), public)
        for key in [
            None, self.public + "\n", self.public.rstrip("="), noncanonical,
            base64.b64encode(private).decode("ascii"), base64.b64encode(public + b"\0").decode("ascii"),
            base64.b64encode(public[:-1] + b"\x03").decode("ascii"), "A" * 563 + "=",
        ]:
            with self.assertRaises(SystemExit):
                builder.validate_binding(dict(self.enrollment(), wrappingKey=key), enrollment=True)

    def mail_connection(self):
        now = time_ns() // 1_000_000
        return {"projectId": "11", "poolId": "22", "functionId": "33", "jobName": "synthetic_mail_01",
                "connectionLinkName": "synthetic_check",
                "opensAt": now, "expiresAt": now + 300_000}

    def test_connection_requires_exact_private_short_lived_binding(self):
        binding = self.mail_connection()
        start = binding["opensAt"]
        builder.validate_binding(binding, mail_connection=True)
        for field in binding:
            with self.subTest(missing=field), self.assertRaises(SystemExit):
                builder.validate_binding({k: v for k, v in binding.items() if k != field}, mail_connection=True)
        for change in [{"projectId": 11}, {"poolId": "01"}, {"origin": OPERATOR["origin"]},
                       {"functionId": 33}, {"functionId": "0"}, {"functionId": "3" * 31},
                       {"jobName": 42}, {"jobName": "000"}, {"jobName": "x\n"}, {"jobName": "a" * 21},
                       {"connectionLinkName": "other/link"}, {"connectionLinkName": "x\n"},
                       {"connectionLinkName": "x" * 101}, {"opensAt": True}, {"expiresAt": str(start)},
                       {"expiresAt": start}, {"opensAt": start - 1, "expiresAt": start},
                       {"expiresAt": start + 7_200_001}, {"opensAt": start + 1000, "expiresAt": start + 9_000_000}]:
            with self.subTest(change=change), self.assertRaises(SystemExit):
                builder.validate_binding(dict(binding, **change), mail_connection=True)
        with self.assertRaises(SystemExit):
            builder.validate_binding(binding, enrollment=True, mail_connection=True)

    def test_connection_expiry_during_packaging_leaves_no_archive(self):
        self.assert_expiry("--mail-connection", self.mail_connection(), "Mail connection check must expire")

    def reader_binding(self):
        start = time_ns() // 1_000_000
        return {"projectId": "11", "poolId": "22", "functionId": "44", "jobName": "synthetic_reader",
                "opensAt": start, "expiresAt": start + 300_000, "job": JOB, "requestId": OPERATOR["requestId"],
                "requestOwner": OPERATOR["requestOwner"]}

    def test_reader_pins_a_closed_request_and_a_new_window(self):
        binding = self.reader_binding()
        builder.validate_binding(binding, reader=True)
        for key in binding:
            with self.subTest(missing=key), self.assertRaises(SystemExit):
                builder.validate_binding({k: v for k, v in binding.items() if k != key}, reader=True)
        for change in [{"functionId": "00"}, {"requestId": 33}, {"requestOwner": "unknown"},
                       {"jobName": ""}, {"job": current_job()}, {"job": dict(JOB, poolId="23")},
                       {"job": dict(JOB, projectId="12")}, {"job": dict(JOB, extra=True)},
                       {"deliveryDigest": "b" * 64}, {"connectionLinkName": "unused"}, {"opensAt": True}]:
            with self.subTest(change=change), self.assertRaises(SystemExit):
                builder.validate_binding({**binding, **change}, reader=True)
        self.assert_expiry("--reader", binding, "Reader check must expire")

    def test_enrollment_expiry_during_packaging_leaves_no_archive(self):
        self.assert_expiry("--enrollment", self.enrollment(), "Enrollment must expire")

    def assert_expiry(self, switch, binding, message):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            source, output = root / "binding.json", root / "test.zip"
            source.write_bytes(builder.encode(binding))
            args = ["builder", switch, "--binding", str(source), "--output", str(output)]
            times = [binding[k] * 1_000_000 for k in ("opensAt", "expiresAt")]
            with patch.object(builder, "PRIVATE", root), patch.object(sys, "argv", args), \
                    patch.object(builder, "time_ns", side_effect=times), patch.object(builder, "package") as pack:
                with self.assertRaisesRegex(SystemExit, message):
                    builder.main()
                pack.assert_called_once()
                self.assertFalse(output.exists())

    def test_original_timestamp_confers_no_job_authority(self):
        builder.validate_binding(OPERATOR, operator=True)
        with self.assertRaises(SystemExit):
            builder.validate_binding(JOB)
        with self.assertRaises(SystemExit):
            builder.validate_binding(OPERATOR)
        with self.assertRaises(SystemExit):
            builder.validate_binding(JOB, operator=True)

    def test_operator_requires_exact_development_binding(self):
        builder.validate_binding(dict(OPERATOR, deliveryDigest="b" * 64), operator=True)
        for change in [
            {"deliveryDigest": "z" * 64}, {"deliveryDigest": None}, {"deliveryDigest": "a" * 65},
            {"extra": True}, {"job": dict(JOB, extra=True)}, {"requestId": 33},
            {"requestId": "033"}, {"requestOwner": "not-a-row-owner"}, {"operatorDigest": "A" * 64},
            {"origin": "https://synthetic.catalystserverless.com"},
            {"origin": OPERATOR["origin"] + "/path"}, {"origin": OPERATOR["origin"] + ".invalid"},
            {"origin": OPERATOR["origin"].replace("https:", "http:")},
        ]:
            with self.subTest(change=change), self.assertRaises(SystemExit):
                builder.validate_binding({**OPERATOR, **change}, operator=True)
        with self.assertRaises(SystemExit):
            json.loads('{"job":{}, "job":{}}', object_pairs_hook=builder.unique)

    def test_progress_requires_distinct_pins_and_short_lived_job_authority(self):
        binding = {**current_job(), **PINS}
        builder.validate_binding(binding, progress=True)
        for change in [
            JOB, current_job(121), {"projectId": "011"}, {"poolId": 22}, {"poolId": "0"},
            {"operatorDigest": "A" * 64}, {"revision": "f" * 63}, {"stopRevision": None},
            {"operatorDigest": PINS["revision"]}, {"operatorDigest": PINS["stopRevision"]},
            {"stopRevision": PINS["revision"]}, {"deliveryDigest": "d" * 64},
        ]:
            with self.subTest(change=change), self.assertRaises(SystemExit):
                builder.validate_binding({**binding, **change}, progress=True)
        for key in binding:
            with self.subTest(missing=key), self.assertRaises(SystemExit):
                builder.validate_binding({k: v for k, v in binding.items() if k != key}, progress=True)
        with self.assertRaises(SystemExit):
            builder.validate_binding(binding)
        with self.assertRaises(SystemExit):
            builder.validate_binding(OPERATOR, progress=True)

    def test_targets_are_mutually_exclusive(self):
        for pair in combinations(("--operator", "--progress", "--enrollment", "--mail-connection", "--reader",
                                  "--linked-operator"), 2):
            args = ["builder", *pair, "--binding", "unused", "--output", "unused.zip"]
            with patch.object(sys, "argv", args), patch.object(sys, "stderr"), self.assertRaises(SystemExit) as raised:
                builder.main()
            self.assertEqual(raised.exception.code, 2)

    def test_stale_or_unreviewed_dependency_fails_closed(self):
        for sources in [builder.OPERATOR_SOURCES | {builder.ENTRY},
                        builder.OPERATOR_SOURCES - {builder.STYLESHEET},
                        builder.OPERATOR_SOURCES - {builder.TRANSPORT}]:
            with patch.object(builder, "OPERATOR_SOURCES", sources), self.assertRaises(SystemExit):
                builder.source_files(operator=True)
        for sources in [builder.PROGRESS_SOURCES | {builder.OPERATOR_ENTRY},
                        builder.PROGRESS_SOURCES | {builder.ENTRY},
                        builder.PROGRESS_SOURCES - {"sales-demo/catalyst-effect-insert.js"}]:
            with patch.object(builder, "PROGRESS_SOURCES", sources), self.assertRaises(SystemExit):
                builder.source_files(progress=True)
        for sources in [builder.ENROLLMENT_SOURCES | {"sales-demo/zoho-mail.js"},
                        builder.ENROLLMENT_SOURCES - {"sales-demo/alias-event.js"}]:
            with patch.object(builder, "ENROLLMENT_SOURCES", sources), self.assertRaises(SystemExit):
                builder.source_files(enrollment=True)
        for sources in [builder.MAIL_CONNECTION_SOURCES | {builder.ENROLLMENT_ENTRY},
                        builder.MAIL_CONNECTION_SOURCES - {builder.TRANSPORT}]:
            with patch.object(builder, "MAIL_CONNECTION_SOURCES", sources), self.assertRaises(SystemExit):
                builder.source_files(mail_connection=True)
        for mode in ("operator", "progress", "enrollment", "mail_connection", "reader", "linked_operator"):
            with patch.object(builder, "TRANSPORT_SDK", set()), self.assertRaises(SystemExit):
                builder.source_files(**{mode: True})

    def smoke_library(self, files, script):
        node, env = builder.build_node()
        with tempfile.TemporaryDirectory() as folder:
            for name, content in files.items():
                path = Path(folder) / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(content)
            subprocess.run([node, "--no-global-search-paths", "--permission", "--allow-fs-read=.", "-e", script],
                           cwd=folder, env=env, check=True, timeout=15)

    def test_worker_packages_have_one_role_and_check_the_host_before_use(self):
        entries = {entry for entry, _ in builder.WORKERS.values()}
        methods = {**dict.fromkeys(AUTHORITY_TARGETS, "resolveAuthority() {}"),
                   "demo_assign_visit": "resolveAssignment() {}", "demo_mail_arrival": "resolveArrival() {}",
                   "demo_direct_settle": "resolveSettlement() {}",
                   "demo_direct_probe": "resolveProbe() {}",
                   "demo_direct_arrival": "resolveDirectArrival() {}",
                   "demo_direct_select": "resolveLeadAction() { return require('zcatalyst-sdk-node'); }",
                   "demo_mail_challenge": "currentChallenge() {}, readCandidate() {}"}
        for worker, (entry, _) in builder.WORKERS.items():
            with self.subTest(worker=worker), tempfile.TemporaryDirectory() as folder:
                root = Path(folder)
                source, output = root / "binding.json", root / "worker.zip"
                host = root / worker / "private-worker.js"
                host.parent.mkdir()
                raw = ("module.exports = Object.freeze({" + methods.get(worker, "resolveVoice() {}") + "});").encode()
                host.write_bytes(raw)
                binding = {"target": worker, "origin": OPERATOR["origin"], "projectId": "11",
                           "sourceRevision": "a" * 40, "hostSha256": hashlib.sha256(raw).hexdigest()}
                source.write_bytes(builder.encode(binding))
                args = ["builder", "--worker", worker, "--binding", str(source), "--output", str(output)]

                def manifest(files, stage, *modes):
                    self.assertTrue(files.keys().isdisjoint({builder.PRIVATE_HOST, builder.PRIVATE_SETTINGS}))
                    builder.add_manifest(files, *modes)

                with patch.object(builder, "PRIVATE", root), patch.object(sys, "argv", args), \
                        patch.object(builder, "package", manifest), patch.object(builder, "verify_worker_source") as pin:
                    builder.main()
                    pin.assert_called_once()
                    self.assertEqual(pin.call_args.args[1], binding["sourceRevision"])
                with zipfile.ZipFile(output) as archive:
                    files = {name: archive.read(name) for name in archive.namelist()}
                self.assertEqual(entries & files.keys(), {entry})
                self.assertTrue(files.keys().isdisjoint({builder.PRIVATE_DISPLAY, builder.ENROLLMENT_ENTRY,
                                                        builder.MAIL_CONNECTION_ENTRY, builder.READER_ENTRY,
                                                        builder.LINKED_ENTRY, builder.OPERATOR_ENTRY}))
                jobs = ("demo_assign_visit", "demo_call_watch", "demo_terminal_check", "demo_direct_settle",
                        "demo_direct_probe")
                kind = "job" if worker in jobs else "advancedio"
                name = "demo_mail" if worker in builder.MAIL_ENTRIES else worker
                if worker == "demo_direct_probe":
                    name = "demo_direct_settle"
                self.assertEqual(builder.VISIT_PLAN in files, worker == "demo_assign_visit")
                self.assertIn(builder.INVOCATION_CLIENTS, files)
                if worker == "demo_mail_challenge":
                    self.assertTrue(files.keys().isdisjoint({builder.VOICE_MAIL, builder.ENROLLMENT_ENTRY,
                                                            builder.RECEIPT_SCHEMA, "sales-demo/ledger.js"}))
                visits = ("demo_assign_visit", "demo_direct_settle", "demo_direct_probe")
                self.assertEqual(builder.VISIT_ATTEMPT in files, worker in visits or worker in builder.VOICE_ENTRIES)
                if worker == "demo_assign_visit":
                    self.assertTrue(files.keys().isdisjoint({builder.VOICE_COMMANDS, builder.VOICE_HOST,
                        builder.VOICE_MAIL, builder.ALIAS_HOST, builder.TERMINAL_JOB, builder.MONITOR_JOB}))
                    self.assertIn(builder.ASSIGNMENT_HOST, files)
                self.assertEqual(json.loads(files["catalyst-config.json"])["deployment"],
                                 {"name": name, "stack": "node24", "type": kind})
                self.assertEqual(files[builder.PRIVATE_HOST], raw)
                self.assertEqual(json.loads(files[builder.PRIVATE_SETTINGS]), binding)
                self.assertIn(entry.encode(), files["index.js"])
                self.smoke_library(files, """
                    const assert = require('node:assert/strict');
                    const ready = require('./sales-demo/catalyst-insert');
                    ready.developmentSdkReady = () => true;
                    delete process.env.DEBUG;
                    process.env.ZC_LOG_LVL = 'NONE';
                    const { loadPrivateSource } = require('./sales-demo/development-private-source');
                    const binding = require('./sales-demo/private-deployment.json');
                    assert.equal(typeof require('./index'), 'function');
                    assert.throws(() => loadPrivateSource('demo_operator'));
                    assert.equal(loadPrivateSource(binding.target).binding, binding);
                    assert.ok(Object.isFrozen(binding));
                    const workerModule = require.cache[require.resolve('./sales-demo/private-worker.js')];
                    const host = workerModule.exports;
                    const roles = ['demo_direct_carrier', 'demo_direct_control', 'demo_direct_link'];
                    if (roles.includes(binding.target)) {
                        assert.deepEqual(Reflect.ownKeys(host), ['resolveAuthority']);
                        for (const role of roles) if (role !== binding.target) assert.throws(() => loadPrivateSource(role));
                        workerModule.exports = Object.freeze({ ...host, resolveVoice() {} });
                        assert.throws(() => loadPrivateSource(binding.target));
                    }
                    if (binding.target === 'demo_direct_settle') {
                        assert.deepEqual(Reflect.ownKeys(host), ['resolveSettlement']);
                        assert.throws(() => loadPrivateSource('demo_direct_probe'));
                        assert.throws(() => loadPrivateSource('demo_terminal_check'));
                        workerModule.exports = Object.freeze({ ...host, resolveVoice() {} });
                        assert.throws(() => loadPrivateSource(binding.target));
                    }
                    if (binding.target === 'demo_direct_probe') {
                        assert.deepEqual(Reflect.ownKeys(host), ['resolveProbe']);
                        assert.throws(() => loadPrivateSource('demo_direct_settle'));
                        workerModule.exports = Object.freeze({ ...host, resolveSettlement() {} });
                        assert.throws(() => loadPrivateSource(binding.target));
                    }
                    if (binding.target === 'demo_direct_arrival') {
                        assert.deepEqual(Reflect.ownKeys(host), ['resolveDirectArrival']);
                        assert.throws(() => loadPrivateSource('demo_mail_arrival'));
                        workerModule.exports = Object.freeze({ ...host, resolveArrival() {} });
                        assert.throws(() => loadPrivateSource(binding.target));
                    }
                    if (binding.target === 'demo_direct_select') {
                        assert.deepEqual(Reflect.ownKeys(host), ['resolveLeadAction']);
                        assert.throws(() => loadPrivateSource('demo_direct_link'));
                        workerModule.exports = Object.freeze({ ...host, resolveSelection() {} });
                        assert.throws(() => loadPrivateSource(binding.target));
                    }
                    const name = Object.keys(host).find(key => key !== 'readCandidate');
                    workerModule.exports = Object.freeze({ ...host, [name]: async () => {} });
                    assert.throws(() => loadPrivateSource(binding.target));
                    workerModule.exports = host;
                    process.env.DEBUG = '1';
                    assert.throws(() => loadPrivateSource(binding.target));
                """)

    def test_direct_authority_pins_one_advanced_io_role_without_other_workers(self):
        entry = "sales-demo/development-direct-authority-entry.js"
        for target in AUTHORITY_TARGETS:
            with self.subTest(worker=target):
                files = builder.source_files(worker=target)
                self.assertEqual({name for name in files if name.endswith("-entry.js")}, {entry})
                self.assertEqual({name for name in files if name.startswith("sales-demo/development-job/")},
                                 {builder.JOB_IDENTITY})
                self.assertTrue({"direct-voice/development-authority.js", "direct-voice/authority-endpoints.js",
                                 "direct-voice/node-handler.js", "direct-voice/assignment.js", "direct-voice/index.js",
                                  "direct-voice/settlement-reader.js", "direct-voice/twilio-transport.js",
                                  builder.PRIVATE_LOADER, builder.TRANSPORT} <= files.keys())
                self.assertTrue(files.keys().isdisjoint({
                    builder.TABLET, builder.STYLESHEET, builder.VOICE_MAIL, builder.LINKED_READER, builder.ALIAS_HOST,
                    "sales-demo/zoho-mail.js", "catalyst-mail.js", "sales-demo/alias-challenge.js",
                    "sales-demo/alias-arrival.js", "sales-demo/direct-operator.js", "sales-demo/analytics-projection.js",
                    "direct-voice/openai-session.js", "direct-voice/openai-transport.js", "direct-voice/live-host.js",
                    "direct-voice/live-server.js", "direct-voice/terminal-job.js",
                }))
                builder.add_manifest(files, worker=target)
                self.assertEqual(json.loads(files["catalyst-config.json"])["deployment"],
                                 {"name": target, "stack": "node24", "type": "advancedio"})
                self.assertEqual(files["index.js"],
                                 f"'use strict';\nmodule.exports = require('./{entry}')('{target}');\n".encode())

    def test_private_text_does_not_ship_to_the_operator_settlement_or_mail(self):
        authority = {"direct-voice/conversation-archive.js", "direct-voice/conversation-text.js"}
        reviewers = {"scripts/review-direct-conversation.js", "scripts/qualified-conversation-review.js",
                     "scripts/qualified-conversation-retention.js"}
        live = (builder.RUNTIME / "direct-voice/live-sources.txt").read_text(encoding="ascii").splitlines()
        self.assertTrue(reviewers.isdisjoint(live))
        for role in (*AUTHORITY_TARGETS, "demo_direct_operator", "demo_direct_probe",
                     "demo_direct_settle", "demo_direct_arrival"):
            with self.subTest(worker=role):
                files = (builder.source_files(direct_operator=True) if role == "demo_direct_operator"
                         else builder.source_files(worker=role))
                self.assertEqual(authority.intersection(files), authority if role in AUTHORITY_TARGETS else set())
                self.assertNotIn("direct-voice/conversation-capture.js", files)
                self.assertTrue(reviewers.isdisjoint(files))

    def test_direct_authority_refuses_dependency_drift_and_checks_the_sdk(self):
        target = "demo_direct_carrier"
        index = "direct-voice/index.js"
        source = builder.linked_source
        for extra in ("./openai-session", "./terminal-job", "../sales-demo/zoho-mail"):
            def changed(name):
                return source(name) + (f"\nrequire('{extra}');\n".encode() if name == index else b"")

            with patch.object(builder, "linked_source", changed), self.assertRaises(SystemExit):
                builder.source_files(worker=target)
        files = builder.source_files(worker=target)
        different_head = subprocess.CompletedProcess([], 0, stdout=b"b" * 40)
        with patch.object(subprocess, "run", return_value=different_head), self.assertRaisesRegex(SystemExit, "Checkout"):
            builder.verify_worker_source(files, "a" * 40)
        self.assert_worker_sdk(files, target, job=False, connections=False)

    def assert_worker_sdk(self, files, target, *, job, connections):
        # Inspect the actual restricted SDK smoke command without installing or invoking any SDK.
        with tempfile.TemporaryDirectory() as folder, patch.object(builder, "build_node", return_value=("node", {})), \
                patch.object(builder.shutil, "which", return_value="npm"), \
                patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 0, stdout=b"")) as run:
            builder.package(dict(files), Path(folder), worker=target)
            self.assertIn("--offline", run.call_args_list[0].args[0])
            command = run.call_args.args[0]
            self.assertIn("--permission", command)
            for required in (*builder.TRANSPORT_SDK, "executeZCQLQuery"):
                self.assertIn(required, command[-1])
            self.assertEqual("getConnectionCredentials" in command[-1], connections)
            self.assertEqual("getJob" in command[-1], job)

    def test_direct_settlement_keeps_only_the_reviewed_job_and_sender(self):
        target = "demo_direct_settle"
        entry = "sales-demo/development-job/direct-settle-entry.js"
        files = builder.source_files(worker=target)
        self.assertEqual({name for name in files if name.startswith("sales-demo/development-job/")},
                         {entry, "sales-demo/development-job/direct-settle-worker.js",
                          builder.TERMINAL_IDENTITY, builder.JOB_IDENTITY})
        self.assertEqual({name for name in files if name.startswith("direct-voice/")}, {
            f"direct-voice/{module}.js" for module in (
                "business-policy", "carrier", "handset", "http-body", "intake", "journal", "openai-protocol",
                "terminal-job", "twilio", "twilio-transport", "visit", "visit-context",
            )
        })
        self.assertTrue({"sales-demo/direct-readers.js", "sales-demo/direct-delivery.js", "sales-demo/zoho-mail.js",
                         "sales-demo/direct-mail-roles.js", builder.PRIVATE_LOADER, builder.RECEIPT_SCHEMA} <= files.keys())
        self.assertTrue(files.keys().isdisjoint({
            builder.DIRECT_ENTRY, builder.DIRECT_DISPLAY, builder.DIRECT_CONTROL, builder.STYLESHEET, builder.TABLET,
            builder.ASSIGNMENT_HOST, builder.VOICE_HOST, builder.ALIAS_HOST, builder.ENROLLMENT_ENTRY,
            "sales-demo/alias-challenge-send.js", "sales-demo/alias-arrival.js", "sales-demo/alias-challenge.js",
        }))
        legacy = builder.source_files(worker="demo_terminal_check")
        self.assertEqual(files[builder.VOICE_MAIL], legacy[builder.VOICE_MAIL])
        self.assertNotIn(b"createDevelopmentChallengeSender", files[builder.VOICE_MAIL])
        self.assertIn(builder.TERMINAL_JOB, legacy)
        self.assertNotIn(entry, legacy)
        self.assertFalse(any(name.startswith("direct-voice/") for name in legacy))
        for sources in (files.keys() - {builder.VOICE_MAIL}, files.keys() - {"direct-voice/terminal-job.js"},
                        files.keys() - {"direct-voice/handset.js"}, files.keys() | {"sales-demo/alias-arrival.js"}):
            with self.assertRaises(SystemExit):
                builder.collect_sources(entry, None, sources, True)
        self.smoke_library(files, """
            const assert = require('node:assert/strict');
            const mail = require('./sales-demo/development-mail-transport');
            assert.deepEqual(Reflect.ownKeys(mail), ['createDevelopmentMailSender']);
            assert.equal(typeof require('./sales-demo/development-job/direct-settle-entry'), 'function');
        """)

    def test_direct_probe_uses_the_settlement_job_without_mail_or_a_connection(self):
        entry = "sales-demo/development-job/direct-probe-entry.js"
        shared = "sales-demo/development-job/direct-settle-worker.js"
        target = "demo_direct_probe"
        files = builder.source_files(worker=target)
        alias = builder.source_files(worker="demo_direct_settle")
        self.assertEqual(files.keys() - alias.keys(), {entry})
        self.assertEqual(alias.keys() - files.keys(), {
            builder.DIRECT_SETTLE_ENTRY, builder.VOICE_MAIL, "sales-demo/original-notification.js",
            "sales-demo/zoho-mail.js", "catalyst-mail.js", f"{builder.GATEWAY}/lib/catalyst-mail-wire.js",
            f"{builder.GATEWAY}/lib/zoho-inbox.js",
        })
        self.assertEqual(files[shared], alias[shared])
        self.assertIn(b"require('./direct-settle-worker')('demo_direct_probe')", files[entry])
        self.assertIn(b"require('./direct-settle-worker')('demo_direct_settle')", alias[builder.DIRECT_SETTLE_ENTRY])
        self.assertTrue(files.keys().isdisjoint({builder.DIRECT_ARRIVAL_ENTRY, "sales-demo/alias-arrival.js",
                                                 "sales-demo/alias-challenge.js", "sales-demo/alias-challenge-send.js"}))
        for sources in (files.keys() - {shared}, files.keys() | {builder.VOICE_MAIL}):
            with self.assertRaises(SystemExit):
                builder.collect_sources(entry, None, sources, True)
        self.assert_worker_sdk(files, target, job=True, connections=False)
        self.assert_worker_sdk(alias, "demo_direct_settle", job=True, connections=True)
        builder.add_manifest(files, worker=target)
        self.assertEqual(json.loads(files["catalyst-config.json"])["deployment"],
                         {"name": "demo_direct_settle", "stack": "node24", "type": "job"})
        self.assertEqual(json.loads(files["package.json"])["name"], "demo_direct_settle")
        self.assertEqual(files["index.js"], f"'use strict';\nmodule.exports = require('./{entry}');\n".encode())
        self.smoke_library(files, """
            const assert = require('node:assert/strict');
            assert.equal(typeof require('./index'), 'function');
            assert.throws(() => require.resolve('./sales-demo/development-mail-transport'), {code: 'MODULE_NOT_FOUND'});
        """)

    def test_direct_arrival_shares_only_the_mail_mount_and_verification_libraries(self):
        target = "demo_direct_arrival"
        entry = "sales-demo/development-direct-arrival-entry.js"
        files = builder.source_files(worker=target)
        for sources in (files.keys() - {"sales-demo/alias-challenge.js"}, files.keys() | {builder.VOICE_MAIL}):
            with self.assertRaises(SystemExit):
                builder.collect_sources(entry, None, sources, True)
        builder.add_manifest(files, worker=target)
        self.assertEqual(json.loads(files["catalyst-config.json"])["deployment"],
                         {"name": "demo_mail", "stack": "node24", "type": "advancedio"})
        self.assertIn(entry.encode(), files["index.js"])
        self.assertTrue({"sales-demo/alias-arrival.js", "sales-demo/alias-challenge.js", "sales-demo/alias-event.js",
                         "sales-demo/direct-mail-roles.js", "sales-demo/direct-readers.js",
                         "direct-voice/visit-context.js", builder.PRIVATE_LOADER} <= files.keys())
        self.assertTrue(files.keys().isdisjoint({
            builder.ALIAS_HOST, builder.ENROLLMENT_ENTRY, builder.VOICE_MAIL, builder.DIRECT_ENTRY, builder.TABLET,
            builder.DIRECT_SETTLE_ENTRY, builder.VISIT_ATTEMPT, "catalyst-mail.js", "sales-demo/zoho-mail.js",
            "sales-demo/alias-challenge-send.js", "direct-voice/terminal-job.js", "direct-voice/twilio-transport.js",
            "direct-voice/live-host.js", "direct-voice/openai-session.js", "direct-voice/openai-transport.js",
        }))
        for other in ("demo_mail_challenge", "demo_mail_arrival", "demo_direct_settle"):
            self.assertNotIn(builder.WORKERS[other][0], files)
            self.assertNotIn(entry, builder.source_files(worker=other))
        self.smoke_library(files, """
            const assert = require('node:assert/strict');
            assert.equal(typeof require('./index'), 'function');
            assert.equal(typeof require('./sales-demo/alias-challenge').createAliasVerifier, 'function');
        """)

    def test_direct_selection_is_a_separate_http_worker_with_no_operator_or_delivery_roles(self):
        target = "demo_direct_select"
        entry = "sales-demo/development-direct-selection-entry.js"
        files = builder.source_files(worker=target)
        self.assertEqual({path for path in files if path.startswith("sales-demo/")}, {
            entry, builder.PRIVATE_LOADER, builder.INVOCATION_CLIENTS, builder.JOB_IDENTITY, builder.RECEIPT_SCHEMA,
            "sales-demo/catalyst-insert.js", "sales-demo/evidence.js", "sales-demo/ledger.js",
            "sales-demo/lead-business.js", "sales-demo/lead-claims.js", "sales-demo/lead-saved-visit.js",
            "sales-demo/lead-selection.js", "sales-demo/tablet-binding.js", "sales-demo/visit-journal.js",
            "sales-demo/visit-scenarios.js",
        })
        self.assertFalse(any(name.startswith("direct-voice/") or "mail" in name for name in files))
        for operator in ("direct_operator", "linked_operator"):
            for saved in (False, True):
                self.assertNotIn(entry, builder.source_files(**{operator: True}, saved_lead=saved))
            with self.assertRaises(SystemExit):
                builder.source_files(worker=target, **{operator: True})
        with self.assertRaises(SystemExit):
            builder.source_files(worker=target, saved_lead=True)
        different_head = subprocess.CompletedProcess([], 0, stdout=b"b" * 40)
        with patch.object(subprocess, "run", return_value=different_head), self.assertRaisesRegex(SystemExit, "Checkout"):
            builder.verify_worker_source(files, "a" * 40)
        self.assert_worker_sdk(files, target, job=False, connections=False)
        builder.add_manifest(files, worker=target)
        self.assertEqual(json.loads(files["catalyst-config.json"])["deployment"],
                         {"name": target, "stack": "node24", "type": "advancedio"})
        self.assertEqual(files["index.js"], f"'use strict';\nmodule.exports = require('./{entry}');\n".encode())

    def test_direct_workers_reject_legacy_bindings_and_hosts_before_packaging(self):
        cases = {**dict.fromkeys(AUTHORITY_TARGETS, "resolveVoice"),
                 "demo_direct_settle": "resolveVoice", "demo_direct_arrival": "resolveArrival",
                 "demo_direct_probe": "resolveSettlement", "demo_direct_select": "resolveSelection"}
        for target, method in cases.items():
            with self.subTest(worker=target):
                self.assert_wrong_worker(target, method)
        self.assert_wrong_worker("demo_direct_settle", "resolveProbe")

    def assert_wrong_worker(self, target, method):
        raw = ("module.exports = Object.freeze({ " + method + "() {} });").encode()
        binding = {"target": target, "origin": OPERATOR["origin"], "projectId": "11",
                   "sourceRevision": "a" * 40, "hostSha256": hashlib.sha256(raw).hexdigest()}
        for other in builder.WORKERS.keys() - {target}:
            with self.assertRaises(SystemExit):
                builder.validate_binding(dict(binding, target=other), worker=target)
            with self.assertRaises(SystemExit):
                builder.validate_binding(binding, worker=other)
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            source, output = root / "binding.json", root / "worker.zip"
            source.write_bytes(builder.encode(binding))
            host = root / target / "private-worker.js"
            host.parent.mkdir()
            host.write_bytes(raw)
            args = ["builder", "--worker", target, "--binding", str(source), "--output", str(output)]
            with patch.object(builder, "PRIVATE", root), patch.object(sys, "argv", args), \
                    patch.object(builder, "package") as package, patch.object(builder, "verify_worker_source"):
                with self.assertRaisesRegex(SystemExit, "Unexpected private worker dependency or export"):
                    builder.main()
                package.assert_not_called()
                self.assertFalse(output.exists())

    def test_worker_refuses_cross_role_and_private_source_drift_before_package(self):
        target = "demo_mail_challenge"
        binding = {"target": target, "origin": OPERATOR["origin"], "projectId": "11",
                   "sourceRevision": "a" * 40, "hostSha256": "b" * 64}
        for change in ({"target": "demo_mail_arrival"}, {"path": "unreviewed"}, {"sourceRevision": "main"},
                       {"projectId": 11}, {"origin": "https://example.invalid"}, {"hostSha256": "x" * 64}):
            with self.assertRaises(SystemExit):
                builder.validate_binding(dict(binding, **change), worker=target)
        with self.assertRaises(SystemExit):
            builder.source_files(enrollment=True, worker=target)
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            source, output = root / "binding.json", root / "worker.zip"
            source.write_bytes(builder.encode(binding))
            host = root / target / "private-worker.js"
            host.parent.mkdir()
            host.write_bytes(b"throw Error('never execute a private host at build time');")
            args = ["builder", "--worker", target, "--binding", str(source), "--output", str(output)]
            with patch.object(builder, "PRIVATE", root), patch.object(sys, "argv", args), \
                    patch.object(builder, "package") as package, patch.object(builder, "verify_worker_source"):
                with self.assertRaisesRegex(SystemExit, "host differs"):
                    builder.main()
                package.assert_not_called()
                self.assertFalse(output.exists())

    def test_worker_git_pin_includes_the_builder_and_sdk_lock(self):
        revision = "a" * 40
        inputs = {"entry.js": b"hello\n"}
        head = subprocess.CompletedProcess([], 0, stdout=revision.encode())
        blobs = b""
        for payload in (b"hello\r\n", Path(builder.__file__).read_bytes(), builder.LOCK.read_bytes()):
            blobs += f"{revision} blob {len(payload)}\n".encode() + payload + b"\n"
        batch = subprocess.CompletedProcess([], 0, stdout=blobs)
        with patch.object(subprocess, "run", side_effect=[head, batch]) as run:
            builder.verify_worker_source(inputs, revision)
            request = run.call_args.kwargs["input"]
            self.assertIn(b":./scripts/build-demo-job.py\n", request)
            self.assertIn(b"/package-lock.json\n", request)
        with patch.object(subprocess, "run", return_value=head), self.assertRaisesRegex(SystemExit, "Checkout"):
            builder.verify_worker_source(inputs, "b" * 40)
        with patch.object(subprocess, "run", side_effect=[head, batch]), self.assertRaisesRegex(SystemExit, "differ"):
            builder.verify_worker_source({"entry.js": b"changed"}, revision)
        missing = subprocess.CompletedProcess([], 0, stdout=b"entry.js missing\n")
        with patch.object(subprocess, "run", side_effect=[head, missing]), self.assertRaisesRegex(SystemExit, "missing"):
            builder.verify_worker_source(inputs, revision)

    def test_alias_host_is_a_deterministic_private_library_only(self):
        files = builder.alias_host_files()
        self.assertEqual(files, builder.alias_host_files())
        self.assertEqual(files.keys(), builder.ALIAS_HOST_SOURCES)
        self.assertIn("sales-demo/alias-webhook.js", files)
        self.assertIn(builder.RECEIPT_SCHEMA, files)
        self.assertFalse(any(".." in Path(name).parts or Path(name).is_absolute()
                             or name.endswith("-binding.json") or name.startswith("sales-demo/lead-")
                             for name in files))
        for name in ("index.js", "catalyst-config.json", "package.json", builder.ENROLLMENT_ENTRY,
                     builder.LINKED_READER, builder.READER_ENTRY, builder.MAIL_CONNECTION_ENTRY,
                     builder.OPERATOR_ENTRY, "sales-demo/alias-review.js", "sales-demo/alias-challenge-send.js",
                     "sales-demo/development-mail-transport.js"):
            self.assertNotIn(name, files)
        self.smoke_library(files, """
            const assert = require('node:assert/strict');
            const library = require('./sales-demo/development-alias-host');
            assert.deepEqual(Reflect.ownKeys(library), ['createDevelopmentAliasHost']);
            const open = library.createDevelopmentAliasHost;
            assert.equal(open(), undefined);
            assert.equal(open({settings: {enabled: false}}), undefined);
            const host = {settings: {enabled: true}, qualification: {}, writer: {}, auditor: {}};
            const held = /Demo evidence unavailable/;
            assert.throws(() => open(host), held);
            assert.throws(() => open({...host, signingKey: null}), held);
            assert.throws(() => open(host, {ready() {}, initialize() {}, insert() {}, submit() {}}), held);
        """)

    def test_alias_host_refuses_dependency_drift(self):
        for sources in (builder.ALIAS_HOST_SOURCES - {builder.RECEIPT_SCHEMA},
                        builder.ALIAS_HOST_SOURCES - {"sales-demo/alias-webhook.js"},
                        builder.ALIAS_HOST_SOURCES | {builder.ENROLLMENT_ENTRY},
                        builder.ALIAS_HOST_SOURCES | {builder.LINKED_READER}):
            with patch.object(builder, "ALIAS_HOST_SOURCES", sources), self.assertRaises(SystemExit):
                builder.alias_host_files()
        with patch.object(builder, "TRANSPORT_SDK", set()), self.assertRaises(SystemExit):
            builder.alias_host_files()

    def test_assignment_host_loads_alone_without_a_listener_or_sender(self):
        files = builder.assignment_host_files()
        self.assertEqual(files, builder.assignment_host_files())
        self.assertEqual(files.keys(), builder.ASSIGNMENT_HOST_SOURCES)
        self.assertIn("sales-demo/development-assignment-inventory.js", files)
        self.assertIn(builder.TELNYX_HEADER, files)
        self.assertIn(builder.RECEIPT_SCHEMA, files)
        self.assertFalse(any(".." in Path(name).parts or Path(name).is_absolute()
                             or name.endswith("-binding.json") or name.startswith((
                                 "sales-demo/lead-", "sales-demo/alias-", "sales-demo/development-job/"))
                             for name in files))
        for name in ("index.js", "package.json", "catalyst-config.json", builder.OPERATOR_ENTRY,
                     builder.LINKED_READER, builder.ALIAS_HOST, builder.VOICE_HOST, builder.VOICE_COMMANDS,
                     builder.VOICE_MAIL, "catalyst-mail.js", "sales-demo/zoho-mail.js", "sales-demo/telnyx-runtime.js",
                     f"{builder.GATEWAY}/lib/zoho-inbox.js"):
            self.assertNotIn(name, files)
        for library in (builder.linked_reader_files(), builder.alias_host_files(), builder.voice_host_files()):
            self.assertNotIn(builder.ASSIGNMENT_HOST, library)
            self.assertNotIn("sales-demo/development-assignment-inventory.js", library)
            self.assertIn(builder.TELNYX_INVENTORY, library)
            self.assertIn(builder.TELNYX_HEADER, library)
            self.assertIn(f"{builder.GATEWAY}/lib/zoho-inbox.js", library)
            self.assertNotIn(f"{builder.GATEWAY}/lib/telnyx-office-mail.js", library)
        self.smoke_library(files, """
            const assert = require('node:assert/strict');
            const library = require('./sales-demo/development-assignment');
            assert.deepEqual(Reflect.ownKeys(library), ['createDevelopmentAssignment']);
            const open = library.createDevelopmentAssignment;
            assert.equal(open(), undefined);
            assert.equal(open({enabled: false}), undefined);
            const incomplete = {enabled: true, selector: {}, telnyx: {tablet: {}}};
            assert.throws(() => open(incomplete), /Demo evidence unavailable/);
            const {createAssignmentEffects} = require('./sales-demo/catalyst-effects');
            assert.equal(typeof createAssignmentEffects, 'function');
            for (const name of require('node:fs').readdirSync('.', {recursive: true})) {
                if (name.endsWith('.js')) require('./' + name);
            }
        """)

    def test_assignment_host_refuses_dependency_drift(self):
        for sources in (builder.ASSIGNMENT_HOST_SOURCES - {builder.RECEIPT_SCHEMA},
                        builder.ASSIGNMENT_HOST_SOURCES - {builder.TELNYX_HEADER},
                        builder.ASSIGNMENT_HOST_SOURCES - {"sales-demo/development-assignment-inventory.js"},
                        builder.ASSIGNMENT_HOST_SOURCES - {"sales-demo/telnyx-progress.js"},
                        builder.ASSIGNMENT_HOST_SOURCES - {builder.TRANSPORT},
                        builder.ASSIGNMENT_HOST_SOURCES | {builder.VOICE_COMMANDS}):
            with patch.object(builder, "ASSIGNMENT_HOST_SOURCES", sources), self.assertRaises(SystemExit):
                builder.assignment_host_files()
        with patch.object(builder, "TRANSPORT_SDK", set()), self.assertRaises(SystemExit):
            builder.assignment_host_files()

    def test_voice_library_loads_alone_with_only_the_visit_sender(self):
        files = builder.voice_host_files()
        self.assertEqual(files, builder.voice_host_files())
        self.assertEqual(files.keys(), builder.VOICE_HOST_SOURCES)
        self.assertIn(builder.RECEIPT_SCHEMA, files)
        self.assertIn("sales-demo/notifications.js", files)
        self.assertIn("sales-demo/telnyx-callbacks.js", files)
        self.assertIn(builder.VOICE_COMMANDS, files)
        self.assertIn(builder.TERMINAL_HANDOFF, files)
        self.assertFalse(any(".." in Path(name).parts or Path(name).is_absolute()
                             or name.endswith("-binding.json") or name.startswith((
                                 "sales-demo/lead-", "sales-demo/alias-", "sales-demo/development-job/"))
                             for name in files))
        for name in ("index.js", "package.json", "catalyst-config.json", builder.ALIAS_HOST,
                     builder.OPERATOR_ENTRY, builder.LINKED_READER, "sales-demo/development-receipt-reader.js"):
            self.assertNotIn(name, files)
        for library in (builder.alias_host_files(), builder.linked_reader_files()):
            self.assertNotIn(builder.VOICE_HOST, library)
            self.assertNotIn(builder.VOICE_PERMIT, library)
            self.assertNotIn(builder.VOICE_COMMANDS, library)
            self.assertNotIn(builder.VOICE_MAIL, library)
        original = builder.linked_source(builder.VOICE_MAIL)
        prefix = original.split(b"\nfunction createDevelopmentChallengeSender(", 1)[0]
        self.assertIn(b"require('./alias-challenge-send')", original)
        self.assertEqual(files[builder.VOICE_MAIL], prefix + b"\nmodule.exports = { createDevelopmentMailSender };\n")
        self.smoke_library(files, """
            const assert = require('node:assert/strict');
            const library = require('./sales-demo/development-voice-host');
            const mail = require('./sales-demo/development-mail-transport');
            assert.deepEqual(Reflect.ownKeys(library), ['createDevelopmentVoiceHost']);
            assert.equal(library.createDevelopmentVoiceHost(), undefined);
            assert.deepEqual(Reflect.ownKeys(mail), ['createDevelopmentMailSender']);
            assert.equal(typeof mail.createDevelopmentMailSender, 'function');
        """)

    def test_voice_library_refuses_export_and_dependency_drift(self):
        original = builder.linked_source(builder.VOICE_MAIL)
        for modified in (original + b"\n", original.replace(b"./alias-challenge-send", b"./other"),
                         b"module.exports = {};\n" + original):
            with self.assertRaisesRegex(SystemExit, "Unexpected Mail challenge export"):
                builder.voice_mail_source(modified)
        for sources in (builder.VOICE_HOST_SOURCES - {builder.RECEIPT_SCHEMA},
                        builder.VOICE_HOST_SOURCES - {builder.TERMINAL_HANDOFF},
                        builder.VOICE_HOST_SOURCES - {builder.VOICE_PERMIT},
                        builder.VOICE_HOST_SOURCES - {builder.VOICE_COMMANDS},
                        builder.VOICE_HOST_SOURCES - {builder.VOICE_MAIL},
                        builder.VOICE_HOST_SOURCES | {"sales-demo/alias-challenge-send.js"}):
            with patch.object(builder, "VOICE_HOST_SOURCES", sources), self.assertRaises(SystemExit):
                builder.voice_host_files()
        with patch.object(builder, "TRANSPORT_SDK", set()), self.assertRaises(SystemExit):
            builder.voice_host_files()

    def test_terminal_job_loads_only_as_a_separate_unbound_library(self):
        files = builder.terminal_job_files()
        self.assertEqual(files, builder.terminal_job_files())
        self.assertEqual(files.keys(), builder.TERMINAL_JOB_SOURCES)
        private = {builder.TERMINAL_JOB, builder.TERMINAL_IDENTITY, builder.JOB_IDENTITY}
        voice = builder.voice_host_files()
        self.assertEqual(files.keys() - voice.keys(), private)
        self.assertEqual({name: content for name, content in files.items() if name not in private}, voice)
        self.assertEqual({name for name in files if name.startswith("sales-demo/development-job/")}, private)
        for library in (builder.alias_host_files(), builder.assignment_host_files(), builder.linked_reader_files()):
            self.assertTrue(library.keys().isdisjoint(private | {builder.TERMINAL_HANDOFF}))
        self.smoke_library(files, """
            const assert = require('node:assert/strict');
            const library = require('./sales-demo/development-job/terminal');
            assert.deepEqual(Reflect.ownKeys(library), ['createTerminalJob']);
            assert.equal(library.createTerminalJob(), undefined);
            const mail = require('./sales-demo/development-mail-transport');
            assert.deepEqual(Reflect.ownKeys(mail), ['createDevelopmentMailSender']);
        """)

    def test_monitor_job_has_its_own_entry_and_no_settlement_handler(self):
        files = builder.monitor_job_files()
        self.assertEqual(files, builder.monitor_job_files())
        self.assertEqual(files.keys(), builder.MONITOR_JOB_SOURCES)
        private = {builder.MONITOR_JOB, builder.TERMINAL_IDENTITY, builder.JOB_IDENTITY}
        self.assertEqual(files.keys() - builder.voice_host_files().keys(), private)
        self.assertNotIn(builder.TERMINAL_JOB, files)
        self.assertNotIn(builder.MONITOR_JOB, builder.terminal_job_files())
        self.smoke_library(files, """
            const assert = require('node:assert/strict');
            const monitor = require('./sales-demo/development-job/monitor');
            assert.deepEqual(Reflect.ownKeys(monitor), ['createMonitorJob']);
            assert.equal(monitor.createMonitorJob(), undefined);
            assert.equal(monitor.createMonitorJob({enabled: true, terminal: {}}), undefined);
        """)
        for sources in (builder.MONITOR_JOB_SOURCES - {builder.TERMINAL_IDENTITY},
                        builder.MONITOR_JOB_SOURCES | {builder.TERMINAL_JOB}):
            with patch.object(builder, "MONITOR_JOB_SOURCES", sources), self.assertRaises(SystemExit):
                builder.monitor_job_files()

    def test_terminal_job_refuses_missing_verifiers_or_an_extra_job(self):
        for missing in (builder.TERMINAL_IDENTITY, builder.JOB_IDENTITY, builder.TERMINAL_HANDOFF,
                        builder.VOICE_HOST, builder.TRANSPORT, builder.RECEIPT_SCHEMA):
            sources = builder.TERMINAL_JOB_SOURCES - {missing}
            with patch.object(builder, "TERMINAL_JOB_SOURCES", sources), self.assertRaises(SystemExit):
                builder.terminal_job_files()
        for extra in (builder.READER_ENTRY, builder.MAIL_CONNECTION_ENTRY, builder.OPERATOR_ENTRY):
            sources = builder.TERMINAL_JOB_SOURCES | {extra}
            with patch.object(builder, "TERMINAL_JOB_SOURCES", sources), self.assertRaises(SystemExit):
                builder.terminal_job_files()

    def test_linked_reader_loads_from_only_its_reviewed_files(self):
        files = builder.linked_reader_files()
        self.assertIn(builder.RECEIPT_SCHEMA, files)
        self.assertIn("sales-demo/telnyx-route.js", files)
        self.assertIn("sales-demo/lead-saved-visit.js", files)
        self.assertIn(builder.FORM1_NAVIGATION, files)
        self.assertNotIn(builder.PACKAGED_VALIDATOR, builder.source_files(operator=True))
        self.assertNotIn(b"../../revenue-leak-test", files[builder.FORM1_NAVIGATION])
        self.assertEqual(files[builder.PACKAGED_VALIDATOR],
                         (builder.RUNTIME.parent / (builder.FORM1_VALIDATOR + ".js")).read_bytes().replace(b"\r\n", b"\n"))
        self.assertFalse(any(".." in Path(name).parts or Path(name).is_absolute() for name in files))
        self.assertNotIn("sales-demo/lead-visit.js", files)
        self.assertNotIn(builder.OPERATOR_ENTRY, files)
        self.assertNotIn(builder.RECEIPT_SCHEMA, builder.source_files(operator=True))
        self.assertNotIn(builder.LINKED_READER, builder.source_files(operator=True))
        self.assertNotIn(builder.TELNYX_INVENTORY, builder.source_files(operator=True))
        self.assertNotIn(builder.TELNYX_HEADER, builder.source_files(operator=True))
        self.assertFalse(any(name.endswith("-binding.json") for name in files))
        # A require-only smoke test misses the lazy SQLite dependency.
        script = """
            const {createDevelopmentLinkedOperator, createDevelopmentSavedLeadOperator} =
                require('./sales-demo/development-linked-operator');
            const {withReceiptView} = require('./sales-demo/ledger');
            if (typeof createDevelopmentLinkedOperator !== 'function') process.exit(1);
            if (createDevelopmentSavedLeadOperator() !== undefined) process.exit(1);
            withReceiptView(Date.now, () => false, ledger => {
                if (ledger.ownerVisit('unassigned') !== undefined) process.exit(1);
            }).catch(() => process.exit(1));
        """
        self.smoke_library(files, script)

    def test_linked_and_direct_builds_require_one_reviewed_revision(self):
        for target, revisions in (("--operator", ["a" * 40]), ("--linked-operator", []), ("--direct-operator", []),
                                  ("--direct-operator", ["main"]), ("--direct-operator", ["a" * 40, "b" * 40]),
                                  ("--linked-operator", ["main"]), ("--linked-operator", ["a" * 39]),
                                  ("--linked-operator", ["a" * 40, "b" * 40])):
            args = ["builder", target, "--binding", "unused.json", "--output", "unused.zip"]
            for revision in revisions:
                args.extend(["--revision", revision])
            with self.subTest(args=args), patch.object(sys, "argv", args), self.assertRaisesRegex(SystemExit, "--revision"):
                builder.main()

    def test_linked_pin_checks_shared_sources_and_relocates_only_the_reviewed_import(self):
        revision = "a" * 40
        head = subprocess.CompletedProcess([], 0, stdout=revision.encode())
        original = f"require('../../{builder.FORM1_VALIDATOR}')".encode()
        navigation = builder.FORM1_NAVIGATION
        validator = builder.PACKAGED_VALIDATOR
        route = "sales-demo/telnyx-route.js"
        for saved in (False, True):
            files = builder.source_files(linked_operator=True, saved_lead=saved)
            originals = {name: (builder.RUNTIME / name).read_bytes() for name in files if name != validator}
            originals[validator] = (builder.RUNTIME.parent / (builder.FORM1_VALIDATOR + ".js")).read_bytes()
            self.assertIn(original, originals[navigation])
            self.assertNotIn(original, files[navigation])
            self.assertIn(b"require('./lead-form1-gateway')", files[navigation])

            def verify(packaged):
                payloads = [originals[name] for name in packaged] + [Path(builder.__file__).read_bytes(),
                                                                   builder.LOCK.read_bytes()]
                blobs = b"".join(f"{revision} blob {len(payload)}\n".encode() + payload + b"\n" for payload in payloads)
                batch = subprocess.CompletedProcess([], 0, stdout=blobs)
                with patch.object(subprocess, "run", side_effect=[head, batch]) as run:
                    builder.verify_worker_source(packaged, revision)
                requests = run.call_args.kwargs["input"].decode().splitlines()
                self.assertIn(f"{revision}:./../{builder.FORM1_VALIDATOR}.js", requests)
                self.assertNotIn(f"{revision}:./{validator}", requests)
                self.assertEqual(len(requests), len(files) + 2)

            verify(files)
            for name in [navigation, validator, route] + ([builder.LEAD_SELECTION] if saved else []):
                with self.subTest(saved=saved, name=name), self.assertRaisesRegex(SystemExit, "differ"):
                    verify({**files, name: files[name] + b"\n// changed\n"})
            originals[navigation] = originals[navigation].replace(original, b"require('./other')")
            with self.assertRaisesRegex(SystemExit, "Stale Form 1"):
                verify(files)

    def direct_operator(self):
        operator = {"target": builder.DIRECT_OPERATOR, "origin": OPERATOR["origin"], "projectId": JOB["projectId"],
                    "operatorDigest": OPERATOR["operatorDigest"], "operatorSubjectDigest": "b" * 64}
        display = b"module.exports = Object.freeze({ resolveDisplay() { throw Error('unavailable'); } });"
        control = b"module.exports = Object.freeze({ resolveControl() { throw Error('unavailable'); } });"
        binding = {"operator": operator, "displaySha256": hashlib.sha256(display).hexdigest(),
                   "controlSha256": hashlib.sha256(control).hexdigest()}
        return binding, display, control

    def test_direct_operator_is_a_separate_inert_build_without_a_voice_or_mail_transport(self):
        binding, display, control = self.direct_operator()
        operator = binding["operator"]
        for changed in (OPERATOR, dict(operator, target=builder.OPERATOR), dict(operator, origin="https://example.invalid"),
                        dict(operator, operatorSubjectDigest=operator["operatorDigest"]), dict(operator, job=JOB)):
            with self.assertRaises(SystemExit):
                builder.validate_binding(dict(binding, operator=changed), direct_operator=True)
        for bad in (dict(binding, savedLead={}), dict(binding, controlSha256=binding["displaySha256"])):
            with self.assertRaises(SystemExit):
                builder.validate_binding(bad, direct_operator=True)
        for mode in ({"operator": True}, {"linked_operator": True}, {"worker": "demo_voice"}):
            with self.assertRaises(SystemExit):
                builder.source_files(**mode, direct_operator=True)
        self.check_direct_archive(binding, display, control)

    def test_direct_saved_lead_requires_separate_pins_without_form1_or_an_event_key(self):
        binding, display, control = self.direct_operator()
        lead = (b"const sdk = require('zcatalyst-sdk-node');\n"
                b"module.exports = Object.freeze({ resolveSelection() { throw Error('unavailable'); } });")
        saved = {"hostSha256": hashlib.sha256(lead).hexdigest(), "receiptKeySha256": "1" * 64,
                 "selectionKeySha256": "2" * 64}
        binding["savedLead"] = saved
        builder.validate_binding(binding, direct_operator=True)
        origin = "https://" + "s" * 63 + ".development.catalystserverless.com"
        largest = dict(binding, operator=dict(binding["operator"], projectId="9" * 30, origin=origin))
        builder.validate_binding(largest, direct_operator=True)
        self.assertLessEqual(len(builder.encode(largest)), 1024)
        for value in (None, {}, dict(saved, eventKeySha256="3" * 64), dict(saved, form1HostSha256="3" * 64),
                      dict(saved, correction=True), dict(saved, selectionKeySha256=None), dict(saved, hostSha256="A" * 64)):
            with self.subTest(value=value), self.assertRaises(SystemExit):
                builder.validate_binding(dict(binding, savedLead=value), direct_operator=True)
        pins = (binding["operator"]["operatorDigest"], binding["operator"]["operatorSubjectDigest"],
                binding["controlSha256"], binding["displaySha256"])
        for key in saved:
            missing = {k: v for k, v in saved.items() if k != key}
            with self.subTest(missing=key), self.assertRaises(SystemExit):
                builder.validate_binding(dict(binding, savedLead=missing), direct_operator=True)
            for pin in (*missing.values(), *pins):
                with self.subTest(collision=key), self.assertRaises(SystemExit):
                    builder.validate_binding(dict(binding, savedLead={**saved, key: pin}), direct_operator=True)
        with self.assertRaises(SystemExit):
            builder.validate_binding({"operator": OPERATOR, "hostSha256": "3" * 64, "savedLead": saved},
                                     linked_operator=True)
        self.check_direct_archive(binding, display, control, lead)

    def test_direct_saved_lead_refuses_duplicate_lazy_imports_or_new_roles(self):
        source = builder.linked_source
        for name, dependency in (
            (builder.DIRECT_ENTRY, "./private-lead-host.js"),
            (builder.DIRECT_ENTRY, "./lead-selection"),
            (builder.LINKED_READER, "./lead-saved-visit"),
            (builder.SAVED_VISIT, "./lead-form1-navigation"),
            (builder.LEAD_SELECTION, "./lead-correction"),
        ):
            def changed(path):
                return source(path) + (f"\nrequire('{dependency}');\n".encode() if path == name else b"")

            with self.subTest(dependency=dependency), patch.object(builder, "linked_source", changed), \
                    self.assertRaises(SystemExit):
                builder.source_files(direct_operator=True, saved_lead=True)

    def check_direct_archive(self, binding, display, control, lead=None):
        selection = {"sales-demo/lead-selection.js", "sales-demo/lead-saved-visit.js",
                     "sales-demo/lead-business.js", "sales-demo/lead-claims.js"}
        public = builder.DIRECT_SOURCES | (selection if lead else set())
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            private = root / "direct-operator"
            private.mkdir()
            source, output = root / "binding.json", root / "test.zip"
            source.write_bytes(builder.encode(binding))
            args = ["builder", "--direct-operator", "--revision", "c" * 40, "--binding", str(source),
                    "--output", str(output)]

            def manifest(files, stage, *modes):
                self.assertEqual(files.keys(), public)
                builder.add_manifest(files, *modes)

            with patch.object(builder, "PRIVATE", root), patch.object(sys, "argv", args), \
                    patch.object(builder, "package", manifest), patch.object(builder, "verify_worker_source") as pin:
                (private / "private-visit-display.js").write_bytes(display)
                with self.assertRaisesRegex(SystemExit, "Missing reviewed"):
                    builder.main()
                (private / "private-visit-control.js").write_bytes(display)
                with self.assertRaisesRegex(SystemExit, "differs from"):
                    builder.main()
                self.assertFalse(output.exists())
                (private / "private-visit-control.js").write_bytes(control)
                if lead:
                    other = root / "linked-operator"
                    other.mkdir()
                    (other / "private-lead-host.js").write_bytes(lead)
                    with self.assertRaisesRegex(SystemExit, "Missing reviewed private saved Lead"):
                        builder.main()
                    host = private / "private-lead-host.js"
                    host.write_bytes(lead + b" ")
                    with self.assertRaisesRegex(SystemExit, "Private saved Lead host differs"):
                        builder.main()
                    extra = lead + b"require('./writer');"
                    host.write_bytes(extra)
                    changed = dict(binding["savedLead"], hostSha256=hashlib.sha256(extra).hexdigest())
                    source.write_bytes(builder.encode(dict(binding, savedLead=changed)))
                    with self.assertRaisesRegex(SystemExit, "Unexpected private saved Lead dependency"):
                        builder.main()
                    self.assertFalse(output.exists())
                    source.write_bytes(builder.encode(binding))
                    host.write_bytes(lead)
                pin.reset_mock()
                pin.side_effect = lambda files, revision: self.assertEqual(files.keys(), public)
                builder.main()
                pin.assert_called_once()
                self.assertEqual(pin.call_args.args[1], "c" * 40)
            with zipfile.ZipFile(output) as archive:
                files = {name: archive.read(name) for name in archive.namelist()}
            self.assertEqual(json.loads(files["catalyst-config.json"])["deployment"],
                             {"name": "demo_direct_operator", "type": "advancedio", "stack": "node24"})
            self.assertEqual(files.keys(), public | ({builder.PRIVATE_LEAD} if lead else set()) | {
                builder.DIRECT_DISPLAY, builder.DIRECT_CONTROL, "index.js", "package.json", "package-lock.json",
                "catalyst-config.json", "sales-demo/direct-operator-binding.json"})
            self.assertEqual(files[builder.DIRECT_DISPLAY], display)
            self.assertEqual(files[builder.DIRECT_CONTROL], control)
            self.assertEqual(json.loads(files["sales-demo/direct-operator-binding.json"]), binding)
            self.assertEqual(files.get(builder.PRIVATE_LEAD), lead)
            self.assertEqual({name for name in files if name.startswith("sales-demo/lead-")}, selection if lead else set())
            self.assertTrue(files.keys().isdisjoint({
                builder.OPERATOR_ENTRY, builder.LINKED_ENTRY, builder.VOICE_COMMANDS, builder.TERMINAL_JOB,
                builder.FORM1_NAVIGATION, builder.PACKAGED_VALIDATOR, builder.PRIVATE_FORM1, builder.PRIVATE_DISPLAY,
                "sales-demo/development-receipt-reader.js", "sales-demo/alias-arrival.js",
                "sales-demo/development-delivery-proof.js", "sales-demo/lead-correction.js", "sales-demo/zoho-mail.js",
                "sales-demo/development-mail-transport.js", "direct-voice/index.js", "direct-voice/openai-transport.js",
                "direct-voice/twilio-transport.js", "direct-voice/live-server.js", "direct-voice/terminal-job.js"}))
            self.smoke_library(files, """
                const assert = require('node:assert/strict');
                delete process.env.SYLVARA_DIRECT_OPERATOR;
                const handler = require('./index');
                const res = { setHeader() {}, end(value) { this.body = value; } };
                const config = require('./sales-demo/direct-operator-binding.json');
                if (config.savedLead) {
                    const name = './sales-demo/lead-selection';
                    assert.ok(!require.cache[require.resolve(name)]);
                    assert.equal(typeof require(name).resolveSavedLead, 'function');
                    assert.equal(typeof require(name).createDirectLeadSelection, 'function');
                    assert.ok(!require.cache[require.resolve('./sales-demo/private-lead-host.js')]);
                }
                handler({ method: 'GET', url: '/prepare' }, res).then(() => {
                    assert.equal(res.statusCode, 503);
                    assert.equal(res.body, 'Operator unavailable.');
                    for (const role of ['control', 'display']) {
                        assert.ok(!require.cache[require.resolve('./sales-demo/private-visit-' + role + '.js')]);
                    }
                });
            """)

    def test_linked_operator_requires_a_separate_pinned_host_and_keeps_the_practice_build(self):
        raw = b"module.exports = Object.freeze({ resolveReader() { throw Error('unavailable'); } });"
        binding = {"operator": OPERATOR, "hostSha256": hashlib.sha256(raw).hexdigest()}
        for invalid in (OPERATOR, dict(binding, hostSha256="z" * 64), dict(binding, hostPath="other.js"),
                        dict(binding, operator=dict(OPERATOR, origin="https://example.invalid"))):
            with self.assertRaises(SystemExit):
                builder.validate_binding(invalid, linked_operator=True)
        with self.assertRaises(SystemExit):
            builder.validate_binding(binding, operator=True)
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            source, output = root / "binding.json", root / "test.zip"
            host = root / "linked-operator" / "private-display-host.js"
            source.write_bytes(builder.encode(binding))
            args = ["builder", "--linked-operator", "--revision", "a" * 40, "--binding", str(source), "--output", str(output)]

            def manifest(files, stage, *modes):
                self.assertNotIn(builder.PRIVATE_DISPLAY, files)
                builder.add_manifest(files, *modes)

            with patch.object(builder, "PRIVATE", root), patch.object(sys, "argv", args), \
                    patch.object(builder, "package", manifest), patch.object(builder, "verify_worker_source") as pin:
                with self.assertRaisesRegex(SystemExit, "Missing reviewed"):
                    builder.main()
                host.parent.mkdir()
                host.write_bytes(raw + b" ")
                with self.assertRaisesRegex(SystemExit, "differs from"):
                    builder.main()
                self.assertFalse(output.exists())
                for content in (b"require('./other')", b"require(name)", b"import('node:process')"):
                    host.write_bytes(raw + content)
                    with self.assertRaisesRegex(SystemExit, "Unexpected private display"):
                        builder.private_display_host(hashlib.sha256(raw + content).hexdigest())
                host.write_bytes(raw)
                pin.reset_mock()
                builder.main()
                pin.assert_called_once()
                self.assertEqual(pin.call_args.args[1], "a" * 40)
                self.assertNotIn(builder.LEAD_SELECTION, pin.call_args.args[0])
            with zipfile.ZipFile(output) as archive:
                files = {name: archive.read(name) for name in archive.namelist()}
            self.assertEqual(files.keys(), builder.LINKED_SOURCES | {
                builder.PRIVATE_DISPLAY, builder.LINKED_ENTRY, "index.js", "package-lock.json",
                "package.json", "catalyst-config.json", "sales-demo/linked-operator-binding.json"})
            self.assertEqual(files[builder.PRIVATE_DISPLAY], raw)
            self.assertEqual(json.loads(files["sales-demo/linked-operator-binding.json"]), binding)
            self.assertEqual(json.loads(files["catalyst-config.json"])["deployment"],
                             {"name": "demo_operator", "type": "advancedio", "stack": "node24"})
            self.assertIn(builder.LINKED_ENTRY.encode(), files["index.js"])
            self.assertTrue(files.keys().isdisjoint({builder.OPERATOR_ENTRY, builder.VOICE_MAIL, builder.ALIAS_HOST,
                                                     builder.READER_ENTRY, builder.VOICE_COMMANDS, builder.TERMINAL_JOB}))
            for mode in ({"operator": True}, {"reader": True}, {"mail_connection": True}):
                self.assertTrue(builder.source_files(**mode).keys().isdisjoint(
                    {builder.PRIVATE_DISPLAY, builder.LINKED_ENTRY}))
            self.smoke_library(files, """
                const assert = require('node:assert/strict');
                const entry = require('./index');
                assert.equal(typeof entry, 'function');
                const res = { setHeader() {}, end(body) { this.body = body; } };
                entry({ method: 'GET', url: '/request' }, res).then(() => {
                    assert.equal(res.statusCode, 503);
                    assert.equal(res.body, 'Operator unavailable.');
                    assert.ok(!require.cache[require.resolve('./sales-demo/private-display-host.js')]);
                });
            """)

    def test_saved_lead_is_a_separate_opt_in_for_the_linked_operator(self):
        display = b"module.exports = Object.freeze({ resolveReader() { throw Error(); } });"
        lead = b"module.exports = Object.freeze({ resolveSelection() { throw Error(); } });"
        saved = {"hostSha256": hashlib.sha256(lead).hexdigest(), "receiptKeySha256": "1" * 64,
                 "eventKeySha256": "2" * 64}
        binding = {"operator": OPERATOR, "hostSha256": hashlib.sha256(display).hexdigest(), "savedLead": saved}
        for value in [None, {}, dict(saved, issue=True), dict(saved, receiptKeySha256=None),
                      dict(saved, hostSha256=binding["hostSha256"]), dict(saved, eventKeySha256="1" * 64),
                      dict(saved, hostSha256="A" * 64)]:
            with self.subTest(value=value), self.assertRaises(SystemExit):
                builder.validate_binding(dict(binding, savedLead=value), linked_operator=True)
        for mode in ({"reader": True}, {"operator": True}, {"worker": "demo_assign_visit"}):
            with self.assertRaises(SystemExit):
                builder.source_files(**mode, saved_lead=True)
        self.assertNotIn(builder.LEAD_SELECTION, builder.source_files(linked_operator=True))
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            source, output = root / "binding.json", root / "test.zip"
            source.write_bytes(builder.encode(binding))
            hosts = root / "linked-operator"
            hosts.mkdir()
            (hosts / "private-display-host.js").write_bytes(display)
            private = hosts / "private-lead-host.js"
            args = ["builder", "--linked-operator", "--revision", "b" * 40, "--binding", str(source), "--output", str(output)]

            def manifest(files, stage, *modes):
                self.assertTrue(files.keys().isdisjoint({builder.PRIVATE_LEAD, builder.PRIVATE_DISPLAY}))
                builder.add_manifest(files, *modes)

            with patch.object(builder, "PRIVATE", root), patch.object(sys, "argv", args), \
                    patch.object(builder, "package", manifest), patch.object(builder, "verify_worker_source") as pin:
                with self.assertRaisesRegex(SystemExit, "Missing reviewed private saved Lead"):
                    builder.main()
                private.write_bytes(lead + b" ")
                with self.assertRaisesRegex(SystemExit, "differs from"):
                    builder.main()
                extra = lead + b"require('./writer');"
                private.write_bytes(extra)
                source.write_bytes(builder.encode(dict(binding, savedLead=dict(
                    saved, hostSha256=hashlib.sha256(extra).hexdigest()))))
                with self.assertRaisesRegex(SystemExit, "Unexpected private saved Lead dependency"):
                    builder.main()
                self.assertFalse(output.exists())
                private.write_bytes(lead)
                source.write_bytes(builder.encode(binding))
                pin.reset_mock()
                builder.main()
                pin.assert_called_once()
                self.assertEqual(pin.call_args.args[1], "b" * 40)
                self.assertIn(builder.LEAD_SELECTION, pin.call_args.args[0])
            with zipfile.ZipFile(output) as archive:
                files = {name: archive.read(name) for name in archive.namelist()}
            self.assertEqual(files.keys(), builder.LINKED_SOURCES | {
                builder.LEAD_SELECTION, builder.PRIVATE_LEAD, builder.PRIVATE_DISPLAY, builder.LINKED_ENTRY,
                "index.js", "package-lock.json", "package.json", "catalyst-config.json",
                "sales-demo/linked-operator-binding.json"})
            self.assertEqual(files[builder.PRIVATE_LEAD], lead)
            self.assertEqual(files[builder.PRIVATE_DISPLAY], display)
            self.assertEqual(json.loads(files["sales-demo/linked-operator-binding.json"]), binding)
            self.smoke_library(files, """
                const assert = require('node:assert/strict');
                assert.equal(typeof require('./index'), 'function');
                assert.equal(typeof require('./sales-demo/lead-selection').createSavedLeadSelection, 'function');
                assert.ok(!require.cache[require.resolve('./sales-demo/private-lead-host.js')]);
                assert.ok(!require.cache[require.resolve('./sales-demo/private-display-host.js')]);
            """)

    def test_assisted_linked_entry_pins_an_independent_bridge_without_packaging_the_issuer(self):
        display = b"module.exports = Object.freeze({ resolveReader() { throw Error(); } });"
        lead = b"module.exports = Object.freeze({ resolveSelection() { throw Error(); } });"
        bridge = (b"module.exports = Object.freeze({ enabled: false, accessPage: '', "
                  b"readApproval() { throw Error(); }, issueOrResume() { throw Error(); }, "
                  b"verifyIssued() { throw Error(); } });")
        saved = {"hostSha256": hashlib.sha256(lead).hexdigest(), "receiptKeySha256": "1" * 64,
                 "eventKeySha256": "2" * 64, "form1HostSha256": hashlib.sha256(bridge).hexdigest()}
        binding = {"operator": OPERATOR, "hostSha256": hashlib.sha256(display).hexdigest(), "savedLead": saved}
        for digest in [None, "", "1" * 64, saved["hostSha256"], binding["hostSha256"]]:
            with self.subTest(digest=digest), self.assertRaises(SystemExit):
                builder.validate_binding(dict(binding, savedLead=dict(saved, form1HostSha256=digest)), linked_operator=True)
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            source, output = root / "binding.json", root / "assisted.zip"
            source.write_bytes(builder.encode(binding))
            hosts = root / "linked-operator"
            hosts.mkdir()
            (hosts / "private-display-host.js").write_bytes(display)
            (hosts / "private-lead-host.js").write_bytes(lead)
            private = hosts / "private-form1-host.js"
            args = ["builder", "--linked-operator", "--revision", "b" * 40, "--binding", str(source), "--output", str(output)]

            def manifest(files, stage, *modes):
                self.assertNotIn(builder.PRIVATE_FORM1, files)
                builder.add_manifest(files, *modes)

            with patch.object(builder, "PRIVATE", root), patch.object(sys, "argv", args), \
                    patch.object(builder, "package", manifest), patch.object(builder, "verify_worker_source") as pin:
                with self.assertRaisesRegex(SystemExit, "Missing reviewed private Form 1 bridge"):
                    builder.main()
                private.write_bytes(bridge + b" ")
                with self.assertRaisesRegex(SystemExit, "differs from"):
                    builder.main()
                for extra in [b"require('./issuer');", b"require('zcatalyst-sdk-node');"]:
                    private.write_bytes(bridge + extra)
                    source.write_bytes(builder.encode(dict(binding, savedLead=dict(
                        saved, form1HostSha256=hashlib.sha256(bridge + extra).hexdigest()))))
                    with self.assertRaisesRegex(SystemExit, "Unexpected private Form 1 bridge dependency"):
                        builder.main()
                self.assertFalse(output.exists())
                private.write_bytes(bridge)
                source.write_bytes(builder.encode(binding))
                pin.reset_mock()
                builder.main()
                pin.assert_called_once()
                self.assertEqual(pin.call_args.args[1], "b" * 40)
            with zipfile.ZipFile(output) as archive:
                files = {name: archive.read(name) for name in archive.namelist()}
            self.assertEqual(files.keys(), builder.LINKED_SOURCES | {
                builder.LEAD_SELECTION, builder.PRIVATE_LEAD, builder.PRIVATE_FORM1, builder.PRIVATE_DISPLAY,
                builder.LINKED_ENTRY, "index.js", "package-lock.json", "package.json", "catalyst-config.json",
                "sales-demo/linked-operator-binding.json"})
            self.assertEqual(files[builder.PRIVATE_FORM1], bridge)
            self.smoke_library(files, """
                const assert = require('node:assert/strict');
                assert.equal(typeof require('./index'), 'function');
                assert.ok(!require.cache[require.resolve('./sales-demo/private-form1-host.js')]);
            """)

    def test_reader_rejects_missing_schema_or_unrelated_entry(self):
        with patch.object(builder, "FORM1_VALIDATOR", "unapproved"):
            with self.assertRaisesRegex(SystemExit, "Stale Form 1 gateway dependency"):
                builder.linked_reader_files()
        for sources in [builder.LINKED_SOURCES - {builder.RECEIPT_SCHEMA},
                        builder.LINKED_SOURCES - {builder.PACKAGED_VALIDATOR},
                        builder.LINKED_SOURCES | {builder.OPERATOR_ENTRY}]:
            with patch.object(builder, "LINKED_SOURCES", sources), self.assertRaises(SystemExit):
                builder.linked_reader_files()

    def test_disjoint_archives_without_installing_sdk_or_running_handlers(self):
        current = current_job()
        enrollment_sources = {
            "sales-demo/development-invocation.js",
            "sales-demo/alias-enrollment.js", "sales-demo/alias-event.js", "sales-demo/catalyst-insert.js",
            "functions/revenue_desk_call_gateway/lib/http.js", "functions/revenue_desk_call_gateway/lib/errors.js",
            "functions/revenue_desk_call_gateway/lib/catalyst-store.js",
        }
        cases = [
            ("--mail-connection", self.mail_connection(), "demo_mail_connection", "job",
             "sales-demo/development-job/mail-connection-binding.json", "sales-demo/development-job/mail-connection.js",
             {"sales-demo/development-job/mail-connection.js", "sales-demo/development-job/job-identity.js",
              "sales-demo/catalyst-insert.js"}),
            ("--enrollment", self.enrollment(), "demo_mail", "advancedio", "sales-demo/enrollment-binding.json",
             "sales-demo/alias-enrollment.js", enrollment_sources),
            ("--operator", OPERATOR, "demo_operator", "advancedio", "sales-demo/operator-binding.json",
             "sales-demo/development-operator-entry.js", builder.OPERATOR_SOURCES),
            ("--progress", {**current, **PINS}, "demo_progress_check", "job",
             "sales-demo/development-job/progress-binding.json", "sales-demo/development-job/progress.js",
             builder.PROGRESS_SOURCES),
            ("--reader", self.reader_binding(), "demo_progress_check", "job",
             "sales-demo/development-job/reader-binding.json", "sales-demo/development-job/reader.js",
             builder.LINKED_SOURCES | {builder.READER_ENTRY, builder.JOB_IDENTITY}),
            (None, current, "demo_request_proof", "job", "sales-demo/development-job/binding.json",
             "sales-demo/development-job", builder.SOURCES),
        ]
        for switch, binding, name, kind, target, entry, sources in cases:
            with self.subTest(name=name, switch=switch), tempfile.TemporaryDirectory() as folder:
                root = Path(folder)
                source, output = root / "binding.json", root / "test.zip"
                source.write_bytes(builder.encode(binding))
                args = ["builder", "--binding", str(source), "--output", str(output)]
                if switch:
                    args.append(switch)
                # Exercise the real CLI, lock digest, source traversal and archive,
                # skipping only the separate cached SDK installation and Node smoke test.
                def manifest(files, stage, *modes):
                    builder.add_manifest(files, *modes)

                with patch.object(builder, "PRIVATE", root), patch.object(sys, "argv", args), \
                        patch.object(builder, "package", manifest):
                    builder.main()
                    with self.assertRaises(SystemExit):
                        builder.main()
                with zipfile.ZipFile(output) as archive:
                    names = set(archive.namelist())
                    operator, progress = switch == "--operator", switch == "--progress"
                    enrollment = switch == "--enrollment"
                    connection = switch == "--mail-connection"
                    reader = switch == "--reader"
                    self.assertEqual(names, sources | {
                        "index.js", "package.json", "package-lock.json", "catalyst-config.json", target,
                    })
                    self.assertNotIn(builder.ASSIGNMENT_HOST, names)
                    self.assertEqual(archive.read("index.js"),
                                     f"'use strict';\nmodule.exports = require('./{entry}');\n".encode())
                    self.assertEqual({k for k in names if k.endswith("binding.json")}, {target})
                    self.assertEqual(json.loads(archive.read(target)), binding)
                    self.assertEqual(json.loads(archive.read("catalyst-config.json")), {
                        "deployment": {"name": name, "type": kind, "stack": "node24"},
                        "execution": {"main": "index.js"},
                    })
                    self.assertEqual(json.loads(archive.read("package.json"))["name"], name)
                    self.assertEqual(builder.ENTRY in names, switch is None)
                    self.assertEqual("sales-demo/alias-enrollment.js" in names, enrollment)
                    self.assertEqual("sales-demo/alias-event.js" in names, enrollment or reader)
                    self.assertEqual(builder.MAIL_CONNECTION_ENTRY in names, connection)
                    self.assertEqual(builder.JOB_IDENTITY in names, connection or reader)
                    self.assertEqual(builder.PROGRESS_ENTRY in names, progress)
                    self.assertEqual(builder.OPERATOR_ENTRY in names, operator)
                    self.assertNotIn(builder.ALIAS_HOST, names)
                    self.assertNotIn(builder.VOICE_HOST, names)
                    self.assertNotIn(builder.VOICE_MAIL, names)
                    self.assertTrue(names.isdisjoint({builder.TERMINAL_JOB, builder.TERMINAL_IDENTITY,
                                                      builder.TERMINAL_HANDOFF}))
                    self.assertEqual("sales-demo/catalyst-effect-records.js" in names, not (enrollment or connection))
                    for isolated in ("development-mail", "development-mail-transport", "alias-review", "alias-webhook",
                                     "alias-challenge-send", "lead-visit"):
                        self.assertNotIn(f"sales-demo/{isolated}.js", names)
                    # The reader loads the shared replay library without any other handler or binding.
                    for key in (builder.READER_ENTRY, builder.LINKED_READER, builder.RECEIPT_SCHEMA,
                                "sales-demo/lead-saved-visit.js", "sales-demo/lead-claims.js", "sales-demo/lead-business.js",
                                "sales-demo/catalyst-effects.js", "sales-demo/zoho-mail.js",
                                "sales-demo/alias-arrival.js", "sales-demo/alias-challenge.js",
                                "sales-demo/telnyx-route.js", "sales-demo/telnyx-runtime.js", "sales-demo/telnyx-wire.js"):
                        self.assertEqual(key in names, reader)
                    for key in ("sales-demo/catalyst-effect-insert.js", "sales-demo/telnyx-progress.js"):
                        self.assertEqual(key in names, progress or reader)
                    self.assertEqual(builder.TRANSPORT in names, switch is not None)
                    for key in ("sales-demo/visit-journal.js", "sales-demo/tablet-binding.js"):
                        self.assertEqual(key in names, operator or progress or reader)
                    for key in ("sales-demo/development-mail-proof.js", "sales-demo/telnyx-intake.js",
                                "launch-phone-admission.js"):
                        self.assertEqual(key in names, operator or reader or switch is None)
                    for key in (builder.TABLET, builder.STYLESHEET,
                                "sales-demo/development-operator.js", "sales-demo/development-delivery-proof.js"):
                        self.assertEqual(key in names, operator or reader)


if __name__ == "__main__":
    unittest.main()
