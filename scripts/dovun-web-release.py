#!/usr/bin/env python3
"""Build and gate the backend overlay for Dovun's incremental Web release."""

import argparse
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile


DIST = "server/dist"
IMAGE_DIST = f"/app/{DIST}"
CLIENT_DIST = "client/dist"
STATIC_DIST = "/app/client-dist"
EMPTY_DIFF_SHA256 = hashlib.sha256(b"").hexdigest()
IMAGE_ID = r"sha256:[0-9a-f]{64}"
REVISION = r"[0-9a-f]{40}"
SHA256 = r"[0-9a-f]{64}"
SEGMENT = r"[A-Za-z0-9_][A-Za-z0-9_.-]*"

# The same scanner runs in an offline image container and in the serving container.
SCAN = """
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const root = process.argv[1];
for (let dir = root; dir !== '/'; dir = path.dirname(dir)) {
  if (!fs.lstatSync(dir).isDirectory()) throw Error('Invalid backend directory: ' + dir);
}
const entries = Object.create(null);
function visit(dir, prefix) {
  for (const name of fs.readdirSync(dir)) {
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name)) throw Error('Invalid backend path: ' + name);
    const file = path.join(dir, name);
    const relative = prefix + name;
    const info = fs.lstatSync(file);
    if (info.isDirectory()) {
      entries[relative] = null;
      visit(file, relative + '/');
    } else if (info.isFile() && info.nlink === 1) {
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        entries[relative] = createHash('sha256').update(fs.readFileSync(fd)).digest('hex');
      } finally {
        fs.closeSync(fd);
      }
    } else {
      throw Error('Invalid backend file: ' + relative);
    }
  }
}
visit(root, '');
process.stdout.write(JSON.stringify(entries));
"""


def require(condition, message):
    if not condition:
        raise ValueError(message)


def command(*args, timeout=30, capture=False, cwd=None, env=None):
    try:
        return subprocess.run(
            args, check=True, timeout=timeout, cwd=cwd, env=env,
            stdout=subprocess.PIPE if capture else sys.stderr,
        ).stdout
    except subprocess.CalledProcessError as error:
        raise ValueError(f"{args[0]} {args[1]} exited with {error.returncode}") from error
    except subprocess.TimeoutExpired as error:
        raise ValueError(f"{args[0]} {args[1]} timed out after {timeout}s") from error


def checked_path(name):
    require(all(re.fullmatch(SEGMENT, part) for part in name.split("/")),
            f"Invalid backend path: {name!r}")
    return name


def validate_entries(entries):
    require(isinstance(entries, dict) and any(v is not None for v in entries.values()),
            "Backend manifest has no files")
    for name, digest in entries.items():
        checked_path(name)
        parent, _, _ = name.rpartition("/")
        require(not parent or (parent in entries and entries[parent] is None),
                f"Invalid backend parent: {name}")
        require(digest is None or isinstance(digest, str) and re.fullmatch(SHA256, digest),
                f"Invalid backend digest: {name}")
    return entries


def read_json(data):
    def unique(pairs):
        result = {}
        for name, value in pairs:
            require(name not in result, f"Duplicate JSON entry: {name!r}")
            result[name] = value
        return result
    return json.loads(data, object_pairs_hook=unique)


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def scan(*node_command, root=IMAGE_DIST):
    return validate_entries(read_json(command(*node_command, "-e", SCAN, root, capture=True)))


def manifest_sha256(entries):
    return hashlib.sha256(json.dumps(entries, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def patch_files(delta, target):
    return {name for name in delta["added"] + delta["changed"] if target[name] is not None}


def export_baseline(args):
    identity = container_identity(args.container)
    entries = scan_image(identity[1])
    require(container_identity(args.container) == identity, "Serving container changed during baseline scan")
    print(json.dumps({"base_image_id": identity[1], "files": entries}, sort_keys=True))


def prepare(args, work):
    require(stat.S_ISREG(args.baseline.lstat().st_mode), "Baseline must be a regular file")
    baseline = read_json(args.baseline.read_bytes())
    require(isinstance(baseline, dict) and set(baseline) == {"base_image_id", "files"}
            and isinstance(baseline["base_image_id"], str)
            and re.fullmatch(IMAGE_ID, baseline["base_image_id"]), "Invalid baseline")
    base = validate_entries(baseline["files"])
    repo = Path(__file__).resolve().parent.parent
    require(re.fullmatch(REVISION, args.revision), "Use the full target Git commit")
    revision = command("git", "rev-parse", "--verify", f"{args.revision}^{{commit}}",
                       cwd=repo, capture=True).decode().strip()
    require(revision == args.revision, "Target must be a commit")
    tree = command("git", "rev-parse", f"{revision}^{{tree}}", cwd=repo, capture=True).decode().strip()
    require(re.fullmatch(REVISION, tree), "Invalid target tree")
    source = work / "source"
    source.mkdir()
    archive = work / "source.tar"
    command("git", "archive", "-o", archive, revision, cwd=repo)
    with tarfile.open(archive) as tar:
        tar.extractall(source, filter="data")
    for parent in (source / "server", source / "client"):
        require(stat.S_ISDIR(parent.lstat().st_mode), f"Invalid build directory: {parent.name}")
    dist = source / DIST
    require(not os.path.lexists(dist), "Target archive already contains server/dist")
    client_dist = source / CLIENT_DIST
    require(not os.path.lexists(client_dist), "Target archive already contains client/dist")
    for directory in ("node_modules", "server/node_modules", "client/node_modules"):
        installed = repo / directory
        if installed.is_dir():
            (source / directory).symlink_to(installed, target_is_directory=True)
    command("npm", "run", "release:preflight", cwd=source, timeout=120)
    command("npm", "run", "build", "-w", "server", cwd=source, timeout=180)
    command("npm", "run", "build", "-w", "client", cwd=source, timeout=180)
    entries = scan("node", root=dist)
    static = validate_static(scan("node", root=client_dist))
    patch = patch_files(difference(base, entries), entries)
    version = read_json((source / "package.json").read_bytes())["version"]
    manifest = json.dumps({"revision": revision, "tree": tree, "diff_sha256": EMPTY_DIFF_SHA256,
                           "version": version, "base_image_id": baseline["base_image_id"],
                           "base_manifest_sha256": manifest_sha256(base), "files": entries, "static_files": static},
                          sort_keys=True).encode()
    bundle = work / "backend.tar.gz"
    with tarfile.open(bundle, "w:gz", format=tarfile.USTAR_FORMAT) as tar:
        member = tarfile.TarInfo("manifest.json")
        member.size = len(manifest)
        tar.addfile(member, io.BytesIO(manifest))
        for name in sorted(patch):
            tar.add(dist / name, arcname=f"{DIST}/{name}", recursive=False)
    digest = sha256(bundle)
    if args.client_dist is not None:
        shutil.copytree(client_dist, args.client_dist)
    with args.bundle.open("xb") as destination, bundle.open("rb") as artifact:
        shutil.copyfileobj(artifact, destination)
    print(json.dumps({"revision": revision, "tree": tree, "sha256": digest,
                      "static_manifest_sha256": manifest_sha256(static), "static_files": static,
                      "base_image_id": baseline["base_image_id"], "patch_files": len(patch),
                      "files": sum(value is not None for value in entries.values())}))


def read_target(args, work, base_id):
    # Snapshot the checked bundle so validation and extraction use identical bytes.
    bundle = work / "target.tar.gz"
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(args.bundle, flags), "rb") as source, bundle.open("xb") as output:
        require(stat.S_ISREG(os.fstat(source.fileno()).st_mode), "Target bundle must be a regular file")
        shutil.copyfileobj(source, output)
    require(sha256(bundle) == args.sha256, "Target bundle SHA256 mismatch")
    target = work / "target"
    target.mkdir()
    with tarfile.open(bundle, "r:gz") as tar:
        member = tar.next()
        require(member is not None and member.type == tarfile.REGTYPE and member.name == "manifest.json",
                "Target bundle must begin with a regular manifest.json")
        manifest = read_json(tar.extractfile(member).read())
        require(isinstance(manifest, dict)
                and set(manifest) == {"revision", "tree", "diff_sha256", "version", "base_image_id", "base_manifest_sha256", "files", "static_files"}
                and manifest["revision"] == args.revision
                and re.fullmatch(REVISION, manifest["tree"])
                and manifest["diff_sha256"] == EMPTY_DIFF_SHA256, "Invalid target manifest or revision")
        require(manifest["base_image_id"] == base_id, "Stale baseline: serving image ID changed")
        version = manifest["version"]
        require(isinstance(version, str) and re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+[A-Za-z0-9.+-]*", version),
                "Invalid target version")
        entries = validate_entries(manifest["files"])
        static = validate_static(manifest["static_files"])
        base = scan_image(base_id)
        require(manifest["base_manifest_sha256"] == manifest_sha256(base),
                "Stale baseline: serving image manifest changed")
        delta = difference(base, entries)
        missing = patch_files(delta, entries)
        while (member := tar.next()) is not None:
            require(member.type == tarfile.REGTYPE and member.name.startswith(f"{DIST}/"),
                    f"Invalid target member: {member.name!r}")
            name = checked_path(member.name[len(DIST) + 1:])
            require(name in missing, f"Unexpected or duplicate target member: {name}")
            file = target / name
            file.parent.mkdir(parents=True, exist_ok=True)
            with file.open("xb") as destination, tar.extractfile(member) as source:
                shutil.copyfileobj(source, destination)
            require(sha256(file) == entries[name], f"Target file SHA256 mismatch: {name}")
            missing.remove(name)
        require(not missing, f"Missing target members: {', '.join(sorted(missing))}")
        tar.fileobj.seek(tar.offset)
        for chunk in iter(lambda: tar.fileobj.read(1024 * 1024), b""):
            require(not chunk.strip(b"\0"), "Unexpected data after target archive members")
    return base, entries, target, delta, version, manifest["tree"], static


def validate_static(entries):
    entries = validate_entries(entries)
    require(all(entries.get(name) is not None for name in ("index.html", "offline-worker.js")),
            "Target client-dist manifest is missing its shell or offline worker")
    return entries


def difference(base, target):
    return {
        "added": sorted(target.keys() - base.keys()),
        "changed": sorted(name for name in base.keys() & target.keys() if base[name] != target[name]),
        "deleted": sorted(base.keys() - target.keys()),
    }


def build_context(context, base_ref, base, target, files, delta, revision):
    context.mkdir()
    # The base image already defines DOVUN_REVISION. It takes precedence over
    # an ARG of the same name on subsequent incremental builds.
    require(re.fullmatch(REVISION, revision), "Invalid runtime revision")
    instructions = [f"FROM {base_ref}", f"ENV DOVUN_REVISION={revision}"]
    # Remove old entries first, including file/directory type changes.
    remove = set(delta["deleted"]) | {
        name for name in delta["changed"] if (base[name] is None) != (target[name] is None)
    }
    roots = [name for name in sorted(remove) if all(
        str(parent) not in remove for parent in Path(name).parents
    )]
    if roots:
        instructions.append("RUN " + json.dumps(["rm", "-rf", "--", *(
            f"{IMAGE_DIST}/{name}" for name in roots
        )]))
    for name in sorted(delta["added"] + delta["changed"]):
        destination = context / "backend-delta" / name
        if target[name] is None:
            destination.mkdir(parents=True, exist_ok=True)
        else:
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(files / name, destination)
            destination.chmod(0o644)
    if (context / "backend-delta").exists():
        for directory, _, _ in os.walk(context / "backend-delta"):
            Path(directory).chmod(0o755)
        instructions.append(f"COPY backend-delta/ {IMAGE_DIST}/")
    (context / "Dockerfile").write_text("\n".join(instructions) + "\n")


def image_id(ref):
    value = command("docker", "image", "inspect", "--format", "{{.Id}}", ref,
                    capture=True).decode().strip()
    require(re.fullmatch(IMAGE_ID, value), "Invalid Docker image ID")
    return value


def image_layers(image):
    layers = read_json(command("docker", "image", "inspect", "--format", "{{json .RootFS.Layers}}",
                               image, capture=True))
    require(isinstance(layers, list) and layers
            and all(isinstance(layer, str) and re.fullmatch(IMAGE_ID, layer) for layer in layers),
            "Invalid Docker image layers")
    return layers


def container_identity(name):
    require(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", name), "Invalid container name")
    value = command("docker", "container", "inspect", "--format", "{{.Id}} {{.Image}} {{.State.Running}}", name,
                    capture=True).decode().strip().split()
    require(len(value) == 3 and value[2] == "true" and re.fullmatch(SHA256, value[0])
            and re.fullmatch(IMAGE_ID, value[1]), "Invalid or stopped serving container")
    return value[0], value[1]


def scan_image(image, root=IMAGE_DIST):
    return scan("docker", "run", "--rm", "--pull=never", "--network=none", "--cpus=0.5",
                "--memory=512m", "--read-only", "--tmpfs", "/data", "--no-healthcheck",
                "--entrypoint", "node", image, root=root)


def verify(label, actual, target, artifact="backend"):
    delta = difference(actual, target)
    mismatch = {"missing": delta["added"], "changed": delta["changed"], "extra": delta["deleted"]}
    require(not any(mismatch.values()), f"{label} {artifact} mismatch: {json.dumps(mismatch)}")


def publish(args, work):
    for ref in (args.base, args.image):
        require(re.fullmatch(r"[a-z0-9][a-z0-9./_-]*:[A-Za-z0-9_][A-Za-z0-9_.-]*", ref),
                f"Invalid local Docker image tag: {ref!r}")
    require(args.base != args.image, "Use a new image tag for the candidate")
    require(re.fullmatch(REVISION, args.revision) and re.fullmatch(SHA256, args.sha256),
            "Invalid target revision or bundle SHA256")
    original = container_identity(args.container)
    base_id = image_id(args.base)
    require(original[1] == base_id, "Base tag does not identify the serving image")
    base, target, files, delta, version, tree, static_target = read_target(args, work, base_id)
    probe = os.environ.get("DOVUN_WEB_BUSINESS_PROBE")
    require(probe and Path(probe).is_file(), "A synthetic business probe is required")
    base_layers = image_layers(base_id)
    context = work / "context"
    build_context(context, args.base, base, target, files, delta, args.revision)
    if args.client_dist is not None:
        verify("Supplied", scan("node", root=args.client_dist.absolute()), static_target, "client-dist")
        shutil.copytree(args.client_dist, context / "client-dist", symlinks=True)
        with (context / "Dockerfile").open("a") as dockerfile:
            dockerfile.write(f'RUN ["rm", "-rf", "--", "{STATIC_DIST}"]\nCOPY client-dist/ {STATIC_DIST}/\n')
    steps = (args.steps or Path(__file__).with_name("dovun-web-release-steps.sh")).resolve(strict=True)
    env = dict(os.environ, DOVUN_WEB_CONTEXT=str(context), DOVUN_WEB_STATE=str(work),
               DOVUN_WEB_BASE_ID=base_id,
               DOVUN_WEB_IMAGE=args.image, DOVUN_WEB_CONTAINER=args.container,
               DOVUN_WEB_REVISION=args.revision, DOVUN_WEB_VERSION=version)

    def step(phase):
        command(steps, phase, timeout=600, env=env)

    dockerfile = context / "Dockerfile"
    backend_instructions = dockerfile.read_bytes()
    step("overlay")
    require(stat.S_ISREG(dockerfile.lstat().st_mode) and dockerfile.read_bytes().startswith(backend_instructions),
            "Overlay step must preserve the generated backend Dockerfile instructions")
    require(container_identity(args.container) == original and image_id(args.base) == base_id,
            "Serving container or base tag changed during preparation")
    command("docker", "build", "--pull=false", "--network=none", "--memory=512m",
            "--label", f"org.opencontainers.image.revision={args.revision}", "--tag", args.image,
            context, timeout=180, env=dict(os.environ, DOCKER_BUILDKIT="0"))
    candidate = image_id(args.image)
    revision = command("docker", "image", "inspect", "--format",
                       '{{index .Config.Labels "org.opencontainers.image.revision"}}',
                       candidate, capture=True).decode().strip()
    require(revision == args.revision, "Candidate image revision label mismatch")
    require(image_layers(candidate)[:len(base_layers)] == base_layers,
            "Candidate image was not built on the serving image layers")
    verify("Candidate", scan_image(candidate), target)
    verify("Candidate", scan_image(candidate, root=STATIC_DIST), static_target, "client-dist")
    static_manifest = work / "static-manifest.json"
    static_manifest.write_text(json.dumps(static_target, sort_keys=True))
    env["DOVUN_WEB_STATIC_MANIFEST"] = str(static_manifest)
    env["DOVUN_WEB_IMAGE_ID"] = candidate
    step("preflight")
    require(container_identity(args.container) == original and image_id(args.base) == base_id
            and image_id(args.image) == candidate, "Serving container or release image changed before cutover")

    def verify_running():
        container, running_image = container_identity(args.container)
        require(running_image == candidate, "Serving container has the wrong image ID")
        verify("Running", scan("docker", "exec", container, "node"), target)
        verify("Running", scan("docker", "exec", container, "node", root=STATIC_DIST), static_target, "client-dist")
        require(container_identity(args.container) == (container, candidate),
                "Serving container changed during verification")

    try:
        step("cutover")
        verify_running()
        step("verify-public")
        verify_running()
    except (Exception, KeyboardInterrupt):
        print("Web release failed after cutover began. Restoring the previous release.", file=sys.stderr)
        try:
            step("rollback")
            require(container_identity(args.container)[1] == base_id,
                    "Rollback did not restore the previous image ID")
        except Exception as error:
            print(f"Automatic rollback failed: {error}", file=sys.stderr)
        raise
    receipt = {
        "schema": "dovun.delivery-receipt/v1", "kind": "web-release",
        "status": "verified", "conclusion": "pass",
        "revision": {"commit": args.revision, "tree": tree, "diffSha256": EMPTY_DIFF_SHA256},
        "commit": args.revision, "version": version,
        "checks": [
            {"id": "candidate-static-manifest", "status": "passed",
             "evidence": {"files": sum(value is not None for value in static_target.values()),
                          "manifestSha256": manifest_sha256(static_target), "bundleSha256": args.sha256}},
            {"id": "public-revision-assets", "status": "passed",
             "evidence": {"revision": args.revision, "resources": sum(value is not None for value in static_target.values())}},
            {"id": "synthetic-business-probe", "status": "passed",
             "evidence": {"preflight": "scratch", "public": "verified"}},
        ],
        "artifacts": {"bundleSha256": args.sha256, "imageId": candidate,
                      "staticManifestSha256": manifest_sha256(static_target)},
        "static_sha256": static_target,
        "image": args.image, "image_id": candidate,
        "base_image_id": base_id, "backend": delta, "bundle_sha256": args.sha256,
    }
    if args.steps is None:
        (work / "verification.json").write_text(json.dumps(dict(receipt, backend_sha256=target)))
        step("record")
    print(json.dumps(receipt))


def publish_locked(args, work):
    # Existing production steps run from one release root, including on retries.
    flags = os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(".dovun-web-release.lock", flags, 0o600), "wb") as lock:
        require(stat.S_ISREG(os.fstat(lock.fileno()).st_mode), "Invalid Web release lock")
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        publish(args, work)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    baseline = sub.add_parser("baseline", help="inspect the immutable image that serves the Web instance")
    baseline.add_argument("--container", required=True)
    build = sub.add_parser("prepare", help="compile the target and package only added or changed files")
    build.add_argument("--baseline", type=Path, required=True)
    release = sub.add_parser("publish", help="build, verify, and switch an incremental Web image")
    for mode in (build, release):
        mode.add_argument("--revision", required=True)
        mode.add_argument("--bundle", type=Path, required=True)
    build.add_argument("--client-dist", type=Path, help="output the complete client build to a new directory")
    release.add_argument("--client-dist", type=Path, help="install a complete target client build in the candidate image")
    for name in ("sha256", "base", "image", "container"):
        release.add_argument(f"--{name}", required=True)
    release.add_argument("--steps", type=Path, help="override the checked-in release phases")
    args = parser.parse_args()
    # A normal termination during cutover follows the same rollback as a failed check.
    def terminate(_signum, _frame):
        raise KeyboardInterrupt
    signal.signal(signal.SIGTERM, terminate)
    try:
        if args.action == "baseline":
            export_baseline(args)
            return 0
        with tempfile.TemporaryDirectory(prefix="dovun-web-") as work:
            (prepare if args.action == "prepare" else publish_locked)(args, Path(work).resolve())
    except (OSError, ValueError, tarfile.TarError, KeyboardInterrupt) as error:
        print(f"Web release gate failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
