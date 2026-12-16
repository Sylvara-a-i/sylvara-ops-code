"""Offline boundary checks for the private Catalyst Development packages."""

import importlib.util
import json
import sys
import tempfile
import unittest
import zipfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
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


def current_job(minutes=30):
    until = datetime.now(timezone.utc) + timedelta(minutes=minutes)
    return dict(JOB, expiresAt=until.strftime("%Y-%m-%dT%H:%M:%SZ"))


class DevelopmentBuildTests(unittest.TestCase):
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

    def test_progress_and_operator_are_mutually_exclusive(self):
        args = ["builder", "--operator", "--progress", "--binding", "unused", "--output", "unused.zip"]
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
        for mode in ("operator", "progress"):
            with patch.object(builder, "TRANSPORT_SDK", set()), self.assertRaises(SystemExit):
                builder.source_files(**{mode: True})

    def test_disjoint_archives_without_installing_sdk_or_running_handlers(self):
        current = current_job()
        cases = [
            ("--operator", OPERATOR, "demo_operator", "advancedio", "sales-demo/operator-binding.json",
             "sales-demo/development-operator-entry.js", builder.OPERATOR_SOURCES),
            ("--progress", {**current, **PINS}, "demo_progress_check", "job",
             "sales-demo/development-job/progress-binding.json", "sales-demo/development-job/progress.js",
             builder.PROGRESS_SOURCES),
            (None, current, "demo_request_proof", "job", "sales-demo/development-job/binding.json",
             "sales-demo/development-job", builder.SOURCES),
        ]
        for switch, binding, name, kind, target, entry, sources in cases:
            with self.subTest(name=name), tempfile.TemporaryDirectory() as folder:
                root = Path(folder)
                source, output = root / "binding.json", root / "test.zip"
                source.write_bytes(builder.encode(binding))
                args = ["builder", "--binding", str(source), "--output", str(output)]
                if switch:
                    args.append(switch)
                # Exercise the real CLI, lock digest, source traversal and archive,
                # skipping only the separate cached SDK installation and Node smoke test.
                def manifest(files, stage, operator, progress):
                    builder.add_manifest(files, operator, progress)

                with patch.object(builder, "PRIVATE", root), patch.object(sys, "argv", args), \
                        patch.object(builder, "package", manifest):
                    builder.main()
                    with self.assertRaises(SystemExit):
                        builder.main()
                with zipfile.ZipFile(output) as archive:
                    names = set(archive.namelist())
                    operator, progress = switch == "--operator", switch == "--progress"
                    self.assertEqual(names, sources | {
                        "index.js", "package.json", "package-lock.json", "catalyst-config.json", target,
                    })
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
                    self.assertIn("sales-demo/catalyst-effect-records.js", names)
                    self.assertNotIn("sales-demo/catalyst-effects.js", names)
                    self.assertNotIn("sales-demo/development-mail.js", names)
                    self.assertNotIn("sales-demo/zoho-mail.js", names)
                    self.assertNotIn("sales-demo/telnyx-runtime.js", names)
                    self.assertNotIn("sales-demo/telnyx-wire.js", names)
                    for key in (builder.PROGRESS_ENTRY, "sales-demo/catalyst-effect-insert.js",
                                "sales-demo/telnyx-progress.js"):
                        self.assertEqual(key in names, progress)
                    for key in (builder.TRANSPORT, "sales-demo/visit-journal.js", "sales-demo/tablet-binding.js"):
                        self.assertEqual(key in names, operator or progress)
                    for key in ("sales-demo/development-mail-proof.js", "sales-demo/telnyx-intake.js",
                                "launch-phone-admission.js"):
                        self.assertEqual(key in names, not progress)
                    for key in (builder.OPERATOR_ENTRY, builder.TABLET, builder.STYLESHEET,
                                "sales-demo/development-operator.js", "sales-demo/development-delivery-proof.js"):
                        self.assertEqual(key in names, operator)


if __name__ == "__main__":
    unittest.main()
