"""Offline boundary checks for the two private Catalyst Development packages."""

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

    def test_stale_or_unreviewed_dependency_fails_closed(self):
        for sources in [builder.OPERATOR_SOURCES | {builder.ENTRY},
                        builder.OPERATOR_SOURCES - {builder.STYLESHEET},
                        builder.OPERATOR_SOURCES - {builder.TRANSPORT}]:
            with patch.object(builder, "OPERATOR_SOURCES", sources), self.assertRaises(SystemExit):
                builder.source_files(operator=True)
        with patch.object(builder, "TRANSPORT_SDK", set()), self.assertRaises(SystemExit):
            builder.source_files(operator=True)

    def test_disjoint_archives_without_installing_sdk_or_running_handlers(self):
        until = datetime.now(timezone.utc) + timedelta(minutes=30)
        current = dict(JOB, expiresAt=until.strftime("%Y-%m-%dT%H:%M:%SZ"))
        cases = [(True, OPERATOR, "demo_operator", "advancedio", "sales-demo/operator-binding.json"),
                 (False, current, "demo_request_proof", "job", "sales-demo/development-job/binding.json")]
        for operator, binding, name, kind, target in cases:
            with self.subTest(name=name), tempfile.TemporaryDirectory() as folder:
                root = Path(folder)
                source, output = root / "binding.json", root / "test.zip"
                source.write_bytes(builder.encode(binding))
                args = ["builder", "--binding", str(source), "--output", str(output)]
                if operator:
                    args.append("--operator")
                # Exercise the real CLI, lock digest, source traversal and archive,
                # skipping only the separate cached SDK installation and Node smoke test.
                def manifest(files, stage, mode):
                    builder.add_manifest(files, mode)

                with patch.object(builder, "PRIVATE", root), patch.object(sys, "argv", args), \
                        patch.object(builder, "package", manifest):
                    builder.main()
                    with self.assertRaises(SystemExit):
                        builder.main()
                with zipfile.ZipFile(output) as archive:
                    names = set(archive.namelist())
                    self.assertEqual({k for k in names if k.endswith("binding.json")}, {target})
                    self.assertEqual(json.loads(archive.read(target)), binding)
                    self.assertEqual(json.loads(archive.read("catalyst-config.json")), {
                        "deployment": {"name": name, "type": kind, "stack": "node24"},
                        "execution": {"main": "index.js"},
                    })
                    self.assertEqual(json.loads(archive.read("package.json"))["name"], name)
                    self.assertEqual(builder.ENTRY in names, not operator)
                    self.assertIn("sales-demo/catalyst-effect-records.js", names)
                    self.assertNotIn("sales-demo/catalyst-effects.js", names)
                    self.assertNotIn("sales-demo/catalyst-effect-insert.js", names)
                    self.assertEqual(builder.TRANSPORT in names, operator)
                    self.assertNotIn("sales-demo/development-mail.js", names)
                    self.assertNotIn("sales-demo/zoho-mail.js", names)
                    self.assertEqual("sales-demo/development-delivery-proof.js" in names, operator)
                    for key in (builder.OPERATOR_ENTRY, builder.TABLET, builder.STYLESHEET):
                        self.assertEqual(key in names, operator)
                    self.assertEqual(b"operator-entry" in archive.read("index.js"), operator)


if __name__ == "__main__":
    unittest.main()
