"""Build the private Catalyst Development request proof from a cached, pinned SDK."""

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

RUNTIME = Path(__file__).absolute().parents[1]
PRIVATE = RUNTIME.parents[2] / ".codex-tmp"
LOCK = RUNTIME / "paid-agent-acceptance/launch-qa-job/package-lock.json"
LOCK_SHA256 = "817cfbc29ab65f6b1d9d92199b9cfe6db816a729f1688c212d7063357d506d8a"
JOB = "demo_request_proof"
ENTRY = "sales-demo/development-job/index.js"
GATEWAY = "functions/revenue_desk_call_gateway"
SOURCES = {
    ENTRY, "sales-demo/telnyx-intake.js", "sales-demo/ledger.js",
    "sales-demo/evidence.js", "sales-demo/catalyst-effects.js",
    "launch-catch-handoff.js", "launch-phone-admission.js",
    f"{GATEWAY}/contracts/revenue-desk-call-contract.json",
    f"{GATEWAY}/contracts/capability-profiles.json",
    *(f"{GATEWAY}/lib/{name}.js" for name in (
        "security", "errors", "validation", "contracts", "report-baseline",
        "service-area-configuration", "offline-postal-index", "analysis", "catalyst-store",
    )),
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


def validate_binding(data):
    check(isinstance(data, dict) and set(data) == {"projectId", "poolId", "expiresAt"}
          and all(isinstance(v, str) for v in data.values())
          and all(re.fullmatch(r"[1-9][0-9]{0,29}", data[k]) for k in ("projectId", "poolId"))
          and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{3})?Z",
                           data["expiresAt"]), "Invalid binding.")
    until = datetime.fromisoformat(data["expiresAt"][:-1] + "+00:00")
    check(timedelta(0) < until - datetime.now(timezone.utc) <= timedelta(hours=2),
          "Binding must expire within the next two hours.")


def source_files():
    """Fail on dependency drift instead of automatically expanding the deployment."""
    files, pending = {}, [ENTRY]
    while pending:
        name = pending.pop()
        if name in files:
            continue
        check(name in SOURCES, "Unreviewed job dependency.")
        files[name] = safe(RUNTIME / name).read_bytes().replace(b"\r\n", b"\n")
        if name.endswith(".js"):
            js = files[name].decode()
            imports = re.findall(r"""\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)""", js)
            check(len(imports) == len(re.findall(r"\brequire\s*\(", js)), "Dynamic import refused.")
            for dep in imports:
                if dep.startswith("node:") or dep == "zcatalyst-sdk-node":
                    continue
                if name == ENTRY and dep == "./binding.json":
                    continue
                check(dep.startswith(("./", "../")), "Unknown external dependency.")
                target = posixpath.normpath(posixpath.join(posixpath.dirname(name), dep))
                pending.append(target if target.endswith((".js", ".json")) else target + ".js")
    check(files.keys() == SOURCES, "Stale source allowlist.")
    return files


def package(files, stage):
    raw = safe(LOCK).read_bytes().replace(b"\r\n", b"\n")
    check(hashlib.sha256(raw).hexdigest() == LOCK_SHA256, "SDK lock changed. Review required.")
    lock = json.loads(raw)
    root = lock["packages"][""]
    lock["name"] = root["name"] = JOB  # Only the job name differs from the audited lock.
    files["package-lock.json"] = encode(lock)
    files["package.json"] = encode(dict(root, private=True, type="commonjs", main="index.js"))
    files["catalyst-config.json"] = encode({
        "deployment": {"name": JOB, "stack": "node24", "type": "job"},
        "execution": {"main": "index.js"},
    })
    files["index.js"] = b"'use strict';\nmodule.exports = require('./sales-demo/development-job');\n"
    for name, content in files.items():
        path = stage / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)

    env = {k: v for k, v in os.environ.items() if k.upper() not in ("NODE_OPTIONS", "NODE_PATH")}

    def run(*args):
        return subprocess.run(args, cwd=stage, env=env, capture_output=True,
                              check=True, timeout=90).stdout.strip().decode()

    node = shutil.which("node")
    npm = shutil.which("npm.cmd" if os.name == "nt" else "npm")
    check(node and npm, "Node and npm are required.")
    version = re.fullmatch(r"v24\.(\d+)\.(\d+)", run(node, "--version"))
    check(version and tuple(map(int, version.groups())) >= (22, 1), "Use Node 24.22.1 or later 24.x.")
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
    run(node, "--no-global-search-paths", "--permission", "--allow-fs-read=*", "-e",
        "if (typeof require('./index') !== 'function' || "
        "typeof require('zcatalyst-sdk-node').initialize !== 'function') process.exit(1)")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binding", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    output = safe(args.output)
    check(output.is_relative_to(PRIVATE) and output.resolve().is_relative_to(PRIVATE.resolve())
          and output.parent.is_dir() and re.fullmatch(r"[\w.-]+\.zip", output.name)
          and not output.exists(), "Choose an unused .zip path in .codex-tmp.")
    binding = safe(args.binding)
    check(binding.is_file() and binding.stat().st_size <= 1024, "Invalid binding file.")
    data = json.loads(binding.read_text(encoding="utf-8-sig"), object_pairs_hook=unique)
    validate_binding(data)
    files = source_files()
    with tempfile.TemporaryDirectory() as folder:
        package(files, safe(Path(folder)))
    files["sales-demo/development-job/binding.json"] = encode(data)
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for name in sorted(files):
            info = zipfile.ZipInfo(name)
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            archive.writestr(info, files[name], compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
    validate_binding(data)
    with safe(output).open("xb") as out:
        out.write(buffer.getvalue())
    print(f"Built {len(files)} files. SHA256 {hashlib.sha256(buffer.getvalue()).hexdigest()}")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.SubprocessError):
        raise SystemExit("Private build failed. Verify UTC binding, file access, Node and offline npm cache.") from None
