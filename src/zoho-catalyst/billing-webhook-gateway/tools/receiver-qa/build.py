"""Build a QA-only Catalyst ZIP from the operator's hash-verified private candidate."""
import argparse
import hashlib
import io
import json
from pathlib import Path
import re
import zipfile


def build(candidate, receipt, output):
    original = candidate.read_bytes()
    digest = hashlib.sha256(original).hexdigest()
    if digest != json.loads(receipt.read_text(encoding="utf-8-sig"))["qaArchiveSha256"].lower():
        raise ValueError("Private QA candidate does not match the retained receipt")

    with zipfile.ZipFile(io.BytesIO(original)) as archive:
        config = json.loads(archive.read("catalyst-config.json"))
        source = archive.read("index.js").decode("utf-8").replace("\r\n", "\n")
    deployment = config["deployment"]
    if (deployment["stack"], deployment["type"], deployment["name"],
            deployment["env_variables"], config["execution"]) != (
            "node24", "advancedio", "billing_portal_node24_qa", {}, {"main": "index.js"}):
        raise ValueError("Unexpected QA deployment contract")

    # Copy only reviewed pure or inbound helpers. Cache, OAuth, forwarding, and the
    # original entry point never enter this package, even as unreachable code.
    names = ("readRawBodyLimited", "decodeUtf8Strict", "buildStringToSign",
             "safeTimingEqual", "hmac", "looksLikeHexSha256", "looksLikeBase64",
             "normalizeReceivedSignature", "normalizeBase64NoPad", "verifyHmacAnySecret")
    helpers = ["'use strict';", "const crypto = require('node:crypto');",
               "const { TextDecoder: UtilTextDecoder } = require('node:util');"]
    for name in names:
        matches = re.findall(rf"^function {name}\([^\n]*\) \{{.*?^\}}$", source, re.M | re.S)
        if len(matches) != 1:
            raise ValueError(f"Expected one reviewed helper: {name}")
        helpers.append(matches[0])
    handler = Path(__file__).with_name("handler.cjs").read_text(encoding="utf-8")
    members = {
        "index.js": "\n\n".join([*helpers, handler]),
        "catalyst-config.json": json.dumps(config),
        "package.json": json.dumps({"name": "billing-receiver-qa", "version": "1.0.0",
                                    "private": True, "main": "index.js", "engines": {"node": "24.x"}}),
    }
    data = io.BytesIO()
    with zipfile.ZipFile(data, "w") as archive:
        for name, content in members.items():
            archive.writestr(zipfile.ZipInfo(name), content.encode("utf-8"))
    with output.open("xb") as target:
        target.write(data.getvalue())
    print(json.dumps({"candidateSha256": digest, "qaReceiverSha256":
                      hashlib.sha256(data.getvalue()).hexdigest(), "members": list(members)}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for field in ("candidate", "receipt", "output"):
        parser.add_argument(field, type=Path)
    args = parser.parse_args()
    build(args.candidate, args.receipt, args.output)
