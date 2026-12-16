"""Build one unregistered, read-only Development Job in the ignored private directory."""

import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import zipfile

ROOT = Path(__file__).absolute().parents[1]
PRIVATE = ROOT.parents[2] / ".codex-tmp"
SOURCE = "functions/revenue_leak_test_setup_form"
TARGET = "forms_sandbox_check"
READER_TARGET = "forms_reader_check"
LEAD_TARGET = "form1_lead_check"
REQUEST = ROOT.parent / "revenue-leak-test-request-form"
LEAD_SOURCES = (
    "tools/sandbox-lead-job.js",
    *(f"functions/revenue_leak_test_request_form/lib/{name}.js" for name in (
        "crm-client", "config", "connection-boundary", "destinations", "form-contract", "http",
        "operation-timeout", "phone-contract", "recovery-phone-policy", "recovery-phone-policy-revisions",
        "security", "us-phone-policy",
    )),
)
LOCK_HASH = "3a66e72f73f1355b50914b6c491c4bf53bc07e20c893b2c3d600cf1e9f246bea"
SOURCES = (
    "tools/sandbox-connection-job.js", "tools/verify-sandbox-connection.js",
    *(f"{SOURCE}/lib/{name}.js" for name in ("destinations", "http", "connection-boundary", "operation-timeout")),
)


def check(condition):
    if not condition:
        raise SystemExit("Check private paths, approved SDK lock and binding.")


def safe(path):
    path = path.absolute()
    check(".." not in path.parts and not any(
        p.is_symlink() or getattr(p, "is_junction", lambda: False)() for p in (path, *path.parents)
    ))
    return path


def unique(pairs):
    check(len(dict(pairs)) == len(pairs))
    return dict(pairs)


def encode(value):
    return (json.dumps(value, sort_keys=True, indent=2) + "\n").encode()


def source_files(*, readers=False, identities=False, lead=False):
    check(sum((readers, identities, lead)) <= 1)
    lock_bytes = safe(ROOT / SOURCE / "package-lock.json").read_bytes().replace(b"\r\n", b"\n")
    check(hashlib.sha256(lock_bytes).hexdigest() == LOCK_HASH)
    lock = json.loads(lock_bytes)
    manifest = lock["packages"][""]
    target = LEAD_TARGET if lead else READER_TARGET if readers or identities else TARGET
    lock["name"] = manifest["name"] = target
    files = {name: safe(ROOT / name).read_bytes().replace(b"\r\n", b"\n") for name in SOURCES}
    entry = "tools/sandbox-connection-job"
    if readers or identities:
        entry = "tools/sandbox-reader-job"
        files[f"{entry}.js"] = safe(ROOT / f"{entry}.js").read_bytes().replace(b"\r\n", b"\n")
    if lead:
        # Preserve the sibling components' relative imports without copying
        # their controllers, manifests, session stores or deployed settings.
        entry = f"{REQUEST.name}/tools/sandbox-lead-job"
        files = {f"{ROOT.name}/{name}": content for name, content in files.items()}
        files.update({f"{REQUEST.name}/{name}": safe(REQUEST / name).read_bytes().replace(b"\r\n", b"\n")
                      for name in LEAD_SOURCES})
    export = ".identityOnly" if identities else ""
    files["index.js"] = f'"use strict";\nmodule.exports = require("./{entry}"){export};\n'.encode()
    files["package.json"] = encode(dict(manifest, private=True, type="commonjs", main="index.js"))
    files["package-lock.json"] = encode(lock)
    files["catalyst-config.json"] = encode({
        "deployment": {"name": target, "stack": "node24", "type": "job"},
        "execution": {"main": "index.js"},
    })
    return files, lock


def build(binding, output, *, reader_review_sha256=None, identity_review_sha256=None, lead_review_sha256=None):
    binding, output = safe(binding), safe(output)
    reviews = [value for value in (reader_review_sha256, identity_review_sha256, lead_review_sha256) if value is not None]
    check(len(reviews) <= 1)
    review = reviews[0] if reviews else None
    lead = lead_review_sha256 is not None
    check(binding.parent == PRIVATE and binding.is_file() and binding.stat().st_size <= (4096 if review is not None else 1024)
          and binding.suffix == ".json" and binding.stat().st_nlink == 1
          and output.parent == PRIVATE and re.fullmatch(r"[\w.-]+\.zip", output.name) and not output.exists())
    # Bind the selected roles and evidence to the independently retained review, not
    # a digest supplied by the file being checked. Parse those exact bytes.
    raw = binding.read_bytes()
    if review is not None:
        check(hashlib.sha256(raw).hexdigest() == review)
    data = json.loads(raw.decode("utf-8-sig"), object_pairs_hook=unique)
    files, lock = source_files(readers=reader_review_sha256 is not None,
                               identities=identity_review_sha256 is not None, lead=lead)
    node, npm = shutil.which("node"), shutil.which("npm")
    check(node and npm)
    if os.name == "nt":
        npm = Path(npm).parent / "node_modules/npm/bin/npm-cli.js"
    env = {key: val for key, val in os.environ.items() if key.upper() not in {"NODE_OPTIONS", "NODE_PATH"}}

    with tempfile.TemporaryDirectory() as folder:
        stage = safe(Path(folder))
        for name, content in files.items():
            path = stage / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(content)

        def run(*args, stdin=None):
            result = subprocess.run([node, *args], cwd=stage, env=env, input=stdin, capture_output=True, timeout=90)
            check(result.returncode == 0)
            return result.stdout.strip().decode()

        version = re.fullmatch(r"v24\.(\d+)\.(\d+)", run("--version"))
        check(version and tuple(map(int, version.groups())) >= (22, 1))
        # Validate via the actual runtime check. No private binding is copied
        # into npm staging, arguments, source control or build diagnostics.
        flags = ("--no-global-search-paths", "--permission", "--allow-fs-read=*", "-e")
        verify = "require('./index').validatePins(JSON.parse(require('node:fs').readFileSync(0,'utf8')),Date.now())"
        run(*flags, verify, stdin=encode(data))
        run(str(Path(npm).resolve()), "ci", "--offline", "--ignore-scripts", "--omit=dev",
            "--no-audit", "--no-fund", "--bin-links=false")
        for path in (stage / "node_modules").rglob("*"):
            rel = safe(path).relative_to(stage)
            if path.is_dir() or rel.as_posix() == "node_modules/.package-lock.json":
                continue
            check(path.is_file() and "/".join(rel.parts[:2]) in lock["packages"])
            if any(part.startswith(".") or part.lower() in {"test", "tests", "fixtures", "examples", "mocks"}
                   for part in rel.parts) or re.search(r"\.(test|spec)\.", path.name):
                continue
            if (path.suffix in {".js", ".mjs", ".cjs"} or path.name == "package.json"
                    or path.name.upper().startswith("LICENSE")):
                files[rel.as_posix()] = path.read_bytes()
        # Preserve exact reviewed bytes, including ordering and line endings.
        binding_path = (f"{ROOT.name}/" if lead else "") + "tools/sandbox-binding.json"
        files[binding_path] = raw if review is not None else encode(data)
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as archive:
            for name in sorted(files):
                info = zipfile.ZipInfo(name)
                info.create_system = 3
                info.external_attr = 0o100644 << 16
                archive.writestr(info, files[name], compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
        # Smoke-test only the packaged files, with network access denied.
        with tempfile.TemporaryDirectory() as extracted:
            stage = safe(Path(extracted))
            with zipfile.ZipFile(buffer) as package:
                package.extractall(stage)
            run(*flags, f"const job=require('./index');job.validatePins(require('./{binding_path}'),Date.now());"
                "if(typeof job!=='function'||typeof require('zcatalyst-sdk-node').initialize!=='function')process.exit(1)")
    with safe(output).open("xb") as target:
        target.write(buffer.getvalue())
    print(f"Built {len(files)} files. SHA256 {hashlib.sha256(buffer.getvalue()).hexdigest()}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binding", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    review = parser.add_mutually_exclusive_group()
    review.add_argument("--reader-review-sha256", help="Build the paired check with physical Connection and revision pins")
    review.add_argument("--identity-review-sha256", help="Build the identity-only check with consent evidence pins")
    review.add_argument("--lead-review-sha256", help="Build only the approved synthetic Lead inspection")
    args = parser.parse_args()
    try:
        build(args.binding, args.output, reader_review_sha256=args.reader_review_sha256,
              identity_review_sha256=args.identity_review_sha256, lead_review_sha256=args.lead_review_sha256)
    except (OSError, ValueError, subprocess.SubprocessError):
        raise SystemExit("Private build held. Check the inputs, runtime and pinned offline npm cache.") from None
