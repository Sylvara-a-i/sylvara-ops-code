"""Verify the finished QA ZIP and run the existing handler checks on its entry point."""
import argparse
import hashlib
import io
import json
from pathlib import Path
import subprocess
import zipfile


def verify(path):
    data = path.read_bytes()
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        if sorted(archive.namelist()) != ["catalyst-config.json", "index.js", "package.json"]:
            raise ValueError("Expected exactly the three QA runtime members at the ZIP root")
        config = json.loads(archive.read("catalyst-config.json"))
        package = json.loads(archive.read("package.json"))
        deployment = config["deployment"]
        if not (deployment["name"] == package["name"] == "billing_portal_node24_qa"):
            raise ValueError("Both manifests must name the approved QA function")
        if deployment["stack"] != "node24" or package["engines"]["node"] != "24.x":
            raise ValueError("Both manifests must specify Node 24")
        if deployment["type"] != "advancedio":
            raise ValueError("Expected a Catalyst Advanced I/O function")
        # Check the delivered archive independently of the builder's input.
        if deployment.get("env_variables") != {}:
            raise ValueError("QA deployment must declare an empty environment")
        if not (config["execution"]["main"] == package["main"] == "index.js"):
            raise ValueError("Both manifests must select index.js")
        entry = archive.read(package["main"])

    result = subprocess.run(
        ["node", str(Path(__file__).with_name("verify.cjs"))],
        input=entry, stdout=subprocess.PIPE, check=True,
    )
    return {"zipSha256": hashlib.sha256(data).hexdigest(), "functionName": package["name"],
            "stack": deployment["stack"], "type": deployment["type"], "main": package["main"],
            "handler": json.loads(result.stdout)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("zip", type=Path)
    print(json.dumps(verify(parser.parse_args().zip), indent=2))
