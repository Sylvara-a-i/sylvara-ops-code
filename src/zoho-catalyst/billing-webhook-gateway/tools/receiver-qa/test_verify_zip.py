"""The final QA archive must preserve the builder's environment isolation."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
import zipfile

from verify_zip import verify


class ReceiverArchiveTests(unittest.TestCase):
    def test_rejects_missing_or_populated_environment_before_running_node(self):
        name = "billing_portal_node24_qa"
        package = {"name": name, "main": "index.js", "engines": {"node": "24.x"}}
        with TemporaryDirectory() as folder, patch("verify_zip.subprocess.run") as run:
            path = Path(folder) / "receiver.zip"
            for extra in ({}, {"env_variables": {"QA_MODE": "unexpected"}}, {"env_variables": None}):
                with self.subTest(extra=extra):
                    config = {"deployment": {"name": name, "type": "advancedio", "stack": "node24", **extra},
                              "execution": {"main": "index.js"}}
                    with zipfile.ZipFile(path, "w") as archive:
                        archive.writestr("package.json", json.dumps(package))
                        archive.writestr("catalyst-config.json", json.dumps(config))
                        archive.writestr("index.js", "")
                    with self.assertRaisesRegex(ValueError, "empty environment"):
                        verify(path)
            run.assert_not_called()
