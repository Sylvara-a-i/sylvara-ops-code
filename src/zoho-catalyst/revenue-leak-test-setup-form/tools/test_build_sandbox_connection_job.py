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

    def reader_pins(self):
        def grant(link, *modules):
            return {
                "connectionLinkName": link, "connectionHash": digest(f"id-{link}"),
                "versionHash": digest(f"revision-{link}"), "principalHash": digest("owner"),
                "scopes": ["ZohoCRM.org.READ", *[f"ZohoCRM.modules.{name}.READ" for name in modules]],
            }

        return {
            **{key: value for key, value in self.pins.items() if key not in ("connectionLinkName", "role")},
            "reviewedAt": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "form1_reader": grant("lead_read", "leads"),
            "form2_reader": grant("setup_read", "contacts", "accounts", "deals"),
        }

    def test_separate_reader_archive_matches_independent_review(self):
        pins = self.reader_pins()
        self.binding.write_bytes((json.dumps(pins, separators=(",", ":")) + "\r\n").encode())
        reviewed = hashlib.sha256(self.binding.read_bytes()).hexdigest()
        report = io.StringIO()
        with redirect_stdout(report):
            builder.build(self.binding, self.output, reader_review_sha256=reviewed)
        for grant in ["lead_read", "setup_read", reviewed]:
            self.assertNotIn(grant, report.getvalue())
        with zipfile.ZipFile(self.output) as archive:
            files = {name for name in archive.namelist() if not name.startswith("node_modules/")}
            self.assertEqual(files, set(builder.SOURCES) | {"index.js", "package.json", "package-lock.json",
                             "catalyst-config.json", "tools/sandbox-binding.json", "tools/sandbox-reader-job.js"})
            self.assertIn(b'require("./tools/sandbox-reader-job");', archive.read("index.js"))
            packaged = archive.read("tools/sandbox-binding.json")
            self.assertEqual(hashlib.sha256(packaged).hexdigest(), reviewed)
            self.assertEqual(json.loads(packaged), pins)
            self.assertEqual(json.loads(archive.read("catalyst-config.json"))["deployment"],
                             {"name": "forms_reader_check", "type": "job", "stack": "node24"})

    def identity_pins(self):
        pins = self.reader_pins()
        for role in ("form1_reader", "form2_reader"):
            del pins[role]["connectionHash"], pins[role]["versionHash"]
            pins[role]["consentEvidenceHash"] = digest(f"reviewed-consent-{role}")
        return pins

    def test_identity_archive_preserves_exact_observations_and_fixes_the_entry_point(self):
        raw = (json.dumps(self.identity_pins(), separators=(",", ":")) + "\r\n").encode()
        self.binding.write_bytes(raw)
        reviewed = hashlib.sha256(raw).hexdigest()
        with redirect_stdout(io.StringIO()):
            builder.build(self.binding, self.output, identity_review_sha256=reviewed)
        with zipfile.ZipFile(self.output) as archive:
            self.assertIn(b'require("./tools/sandbox-reader-job").identityOnly;', archive.read("index.js"))
            self.assertEqual(archive.read("tools/sandbox-binding.json"), raw)
            self.assertEqual(json.loads(archive.read("catalyst-config.json"))["deployment"],
                             {"name": "forms_reader_check", "type": "job", "stack": "node24"})

    def test_identity_review_cannot_replace_a_revision_review_or_mix_with_it(self):
        raw = builder.encode(self.identity_pins())
        self.binding.write_bytes(raw)
        reviewed = hashlib.sha256(raw).hexdigest()
        with self.assertRaises(SystemExit):
            builder.build(self.binding, self.output, identity_review_sha256=reviewed, reader_review_sha256=reviewed)
        with self.assertRaises(SystemExit):
            builder.build(self.binding, self.output, reader_review_sha256=reviewed)
        self.binding.write_bytes(raw + b"\n")
        with self.assertRaises(SystemExit):
            builder.build(self.binding, self.output, identity_review_sha256=reviewed)
        raw = builder.encode(self.reader_pins())
        self.binding.write_bytes(raw)
        with self.assertRaises(SystemExit):
            builder.build(self.binding, self.output, identity_review_sha256=hashlib.sha256(raw).hexdigest())
        self.assertFalse(self.output.exists())

    def test_duplicate_grant_field_cannot_hide_behind_the_review_digest(self):
        encoded = builder.encode(self.reader_pins())
        duplicate = encoded.replace(b'"versionHash":', b'"versionHash":"other","versionHash":', 1)
        self.binding.write_bytes(duplicate)
        with self.assertRaises(SystemExit):
            builder.build(self.binding, self.output, reader_review_sha256=hashlib.sha256(duplicate).hexdigest())
        self.assertFalse(self.output.exists())

    def lead_pins(self):
        pins = self.reader_pins()
        del pins["form2_reader"]
        pins["syntheticLead"] = {
            "id": "4000000001", "modifiedTime": "2026-01-01T00:00:00+00:00",
            "projectionHash": digest("approved projection"), "fixtureEvidenceHash": digest("synthetic approval"),
        }
        return pins

    def test_lead_job_includes_the_real_reader_and_exact_binding_without_controllers(self):
        raw = (json.dumps(self.lead_pins(), separators=(",", ":")) + "\r\n").encode()
        self.binding.write_bytes(raw)
        reviewed = hashlib.sha256(raw).hexdigest()
        report = io.StringIO()
        with redirect_stdout(report):
            builder.build(self.binding, self.output, lead_review_sha256=reviewed)
        self.assertNotIn("4000000001", report.getvalue())
        self.assertNotIn("lead_read", report.getvalue())
        with zipfile.ZipFile(self.output) as archive:
            self.assertEqual(archive.read("revenue-leak-test-setup-form/tools/sandbox-binding.json"), raw)
            self.assertIn(b'require("./revenue-leak-test-request-form/tools/sandbox-lead-job");', archive.read("index.js"))
            self.assertEqual(json.loads(archive.read("catalyst-config.json"))["deployment"],
                             {"name": "form1_lead_check", "type": "job", "stack": "node24"})
            component = [name for name in archive.namelist() if name.startswith("revenue-leak-test-")]
            self.assertIn("revenue-leak-test-request-form/functions/revenue_leak_test_request_form/lib/crm-client.js",
                          component)
            self.assertFalse(any(name.endswith(("handler.js", "session-store.js", "catalyst-adapter.js",
                                                "sandbox-reader-job.js", "index.js")) for name in component))

    def test_lead_build_requires_its_own_review_and_rejects_a_changed_target(self):
        raw = builder.encode(self.lead_pins())
        self.binding.write_bytes(raw)
        reviewed = hashlib.sha256(raw).hexdigest()
        with self.assertRaises(SystemExit):
            builder.build(self.binding, self.output, lead_review_sha256=reviewed, reader_review_sha256=reviewed)
        with self.assertRaises(SystemExit):
            builder.build(self.binding, self.output, identity_review_sha256=reviewed)
        self.binding.write_bytes(raw.replace(b"4000000001", b"4000000002"))
        with self.assertRaises(SystemExit):
            builder.build(self.binding, self.output, lead_review_sha256=reviewed)
        raw = builder.encode(self.identity_pins())
        self.binding.write_bytes(raw)
        with self.assertRaises(SystemExit):
            builder.build(self.binding, self.output, lead_review_sha256=hashlib.sha256(raw).hexdigest())
        self.assertFalse(self.output.exists())

    def test_review_rejects_rebinding_and_does_not_expand_allowed_scopes(self):
        for key, value in [("connectionLinkName", "replacement"), ("versionHash", digest("revision-b")),
                           ("principalHash", digest("other"))]:
            pins = self.reader_pins()
            reviewed = hashlib.sha256(builder.encode(pins)).hexdigest()
            pins["form2_reader"][key] = value
            self.binding.write_bytes(builder.encode(pins))
            with self.assertRaises(SystemExit):
                builder.build(self.binding, self.output, reader_review_sha256=reviewed)
        pins = self.reader_pins()
        pins["form1_reader"]["scopes"].append("ZohoCRM.modules.leads.UPDATE")
        self.binding.write_bytes(builder.encode(pins))
        reviewed = hashlib.sha256(self.binding.read_bytes()).hexdigest()
        with self.assertRaises(SystemExit):
            builder.build(self.binding, self.output, reader_review_sha256=reviewed)
        with self.assertRaises(SystemExit):
            builder.build(self.binding, self.output)
        self.assertFalse(self.output.exists())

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
