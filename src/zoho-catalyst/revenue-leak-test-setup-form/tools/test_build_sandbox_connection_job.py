"""Synthetic-only checks of the private Job archive and its input boundary."""

import hashlib
import importlib.util
import io
import json
from contextlib import redirect_stdout
from datetime import datetime, timedelta, timezone
from pathlib import Path
import tempfile
import unittest
import zipfile

spec = importlib.util.spec_from_file_location("builder", Path(__file__).with_name("build-sandbox-connection-job.py"))
builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(builder)


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


class SandboxJobPackage(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.addCleanup(setattr, builder, "PRIVATE", builder.PRIVATE)
        builder.PRIVATE = Path(temp.name)
        self.binding = builder.PRIVATE / "test.json"
        self.output = builder.PRIVATE / "job.zip"
        self.pins = {
            "role": "sandbox_identity", "deploymentEnvironment": "development",
            "expectedCatalystProjectIdSha256": digest("12345"), "expectedPoolIdSha256": digest("67890"),
            "crmOrganizationHash": digest("11111"), "connectionLinkName": "synthetic_grant",
            "runId": "a" * 32, "expiresAt": (datetime.now(timezone.utc) + timedelta(minutes=8))
            .isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        }
        self.binding.write_bytes(builder.encode(self.pins))

    def test_restricted_job_contains_only_reviewed_sources_and_pinned_sdk(self):
        report = io.StringIO()
        with redirect_stdout(report):
            builder.build(self.binding, self.output)
        self.assertNotIn("synthetic_grant", report.getvalue())
        self.assertIn(hashlib.sha256(self.output.read_bytes()).hexdigest(), report.getvalue())
        with zipfile.ZipFile(self.output) as archive:
            files = {name for name in archive.namelist() if not name.startswith("node_modules/")}
            self.assertEqual(files, set(builder.SOURCES) | {"index.js", "package.json", "package-lock.json",
                                                           "catalyst-config.json", "tools/sandbox-binding.json"})
            self.assertFalse(any(name.endswith(("handler.js", "crm-client.js")) for name in files))
            descriptor = json.loads(archive.read("catalyst-config.json"))
            self.assertEqual(descriptor["deployment"], {"name": "forms_sandbox_check", "type": "job", "stack": "node24"})
            self.assertEqual(json.loads(archive.read("tools/sandbox-binding.json")), self.pins)
            sdk = json.loads(archive.read("node_modules/zcatalyst-sdk-node/package.json"))
            self.assertEqual(sdk["version"], "3.4.0")

    def test_no_overwrite_or_escape(self):
        self.output.write_bytes(b"keep")
        for output in [self.output, self.output.parent.parent / self.output.name, self.output.with_suffix(".js")]:
            with self.assertRaises(SystemExit):
                builder.build(self.binding, output)
        self.assertEqual(self.output.read_bytes(), b"keep")

    def test_no_duplicate_unknown_or_stale_pins(self):
        for body in [b'{"role":"form1_reader","role":"form1_writer"}',
                     builder.encode({**self.pins, "extra": "unreviewed"}),
                     builder.encode({**self.pins, "expiresAt": "2001-01-01T00:00:00.000Z"})]:
            self.binding.write_bytes(body)
            with self.assertRaises(SystemExit):
                builder.build(self.binding, self.output)
            self.assertFalse(self.output.exists())


if __name__ == "__main__":
    unittest.main()
