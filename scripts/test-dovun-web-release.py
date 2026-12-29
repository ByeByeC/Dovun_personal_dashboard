"""Offline tests of the Web release executable, using a real build and fake Docker."""

import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import socket
import sqlite3
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest
import zipfile


ENTRY = Path(__file__).resolve().with_name("dovun-web-release.py")
DRIVER = Path(__file__).resolve()
DIST = Path("app/server/dist")
BASE, CANDIDATE = "sha256:" + "a" * 64, "sha256:" + "b" * 64
OLD_CONTAINER, NEW_CONTAINER = "c" * 64, "d" * 64
BASE_TAG, CANDIDATE_TAG = "dovun:base", "dovun:rc"
ADAPTER = "agent/tool-schema-compatibility.js"
STALE = "stale/old.js"
BASE_COMPOSE = "compose-base.json"
OLD_OVERRIDE = "compose-release-before.json"
PUBLIC_ORIGIN = "https://web.test.invalid"
STATIC = Path("app/client-dist")
PUBLIC_FILES = {
    "/index.html": b'<script src="/assets/index-test.js"></script><link href="/assets/index-test.css">',
    "/assets/index-test.js": b"console.log('fixture')",
    "/assets/index-test.css": b"body {}",
    "/offline-worker.js": b"// offline fixture",
}


def fake_environment(root):
    bindir = root / "bin"
    bindir.mkdir()
    for filename, mode in (("docker", "--fake-docker"), ("release-steps", "--fake-step"), ("df", "--deny-df")):
        executable = bindir / filename
        executable.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{DRIVER}" {mode} "$@"\n')
        executable.chmod(0o755)
    (root / "active").write_text("base")
    return dict(os.environ, PATH=f"{bindir}:{os.environ['PATH']}", TEST_ROOT=str(root),
                DOVUN_WEB_BUSINESS_PROBE=str(ENTRY.with_name("dovun-web-widget-smoke.mjs")))


def record(root, event):
    with (root / "events").open("a") as events:
        print(event, file=events)


def fault(tree, mode):
    if mode == "missing-adapter":
        (tree / ADAPTER).unlink()
    elif mode == "stale-agent":
        (tree / "agent.js").write_bytes(b"stale compiled agent")
    elif mode == "extra-stale-path":
        (tree / STALE).parent.mkdir()
        (tree / STALE).write_bytes(b"stale compiled module")
    elif mode == "symlink":
        (tree / "linked.js").symlink_to("agent.js")
    elif mode == "symlink-parent":
        tree.rename(tree.with_name("elsewhere"))
        tree.symlink_to("elsewhere")
    elif mode == "bad-path":
        (tree / "invalid path.js").touch()
    else:
        assert mode == "correct", mode


def fake_docker(root, args):
    active = (root / "active").read_text()
    base_id = (root / "base-id").read_text() if (root / "base-id").exists() else BASE
    match args:
        case ["container", "inspect", "-f", query, name]:
            if ".State.OOMKilled" in query:
                print("healthy false 0")
            elif ".State.Health.Status" in query:
                print(f"{base_id} healthy")
            elif "config_files" in query:
                print(f"{root / BASE_COMPOSE},{root / OLD_OVERRIDE}")
            elif "com.docker.compose.service" in query:
                print("web-test app")
            else:
                assert ".Mounts" in query and name == "web", args
                print(f"{root}/data:/data")
        case ["container", "inspect", name]:
            assert name.startswith("dovun-web-preflight-"), args
            sys.exit(1)
        case ["container", "inspect", "--format", "{{.Id}} {{.Image}} {{.State.Running}}", "web"]:
            print(f"{OLD_CONTAINER} {base_id} true" if active == "base" else f"{NEW_CONTAINER} {CANDIDATE} true")
        case ["image", "inspect", "--format", "{{json .RootFS.Layers}}", image]:
            layers = {BASE: [BASE], CANDIDATE: [BASE, CANDIDATE]}
            print(json.dumps(layers[image]))
        case ["image", "inspect", "--format", '{{index .Config.Labels "org.opencontainers.image.revision"}}', image]:
            assert image == CANDIDATE
            print((root / "label").read_text().split("=", 1)[1])
        case ["image", "inspect", "--format", _, ref]:
            assert ref in (BASE_TAG, CANDIDATE_TAG), args
            print(base_id if ref == BASE_TAG else CANDIDATE)
        case ["build", *options, context]:
            assert "--pull=false" in options and "--network=none" in options
            assert options[options.index("--tag") + 1] == CANDIDATE_TAG
            label = options[options.index("--label") + 1]
            (root / "label").write_text(label)
            record(root, "build")
            tree = root / "candidate"
            shutil.copytree(root / "base", tree, symlinks=True)
            instructions = (Path(context) / "Dockerfile").read_text().splitlines()
            revision = label.split("=", 1)[1]
            assert instructions[:2] == [f"FROM {BASE_TAG}", f"ENV DOVUN_REVISION={revision}"], instructions
            for line in instructions[2:]:
                if line.startswith("RUN "):
                    rm, flags, end, *paths = json.loads(line[4:])
                    assert [rm, flags, end] == ["rm", "-rf", "--"]
                    for path in paths:
                        if path == "/app/client-dist":
                            shutil.rmtree(tree / STATIC, ignore_errors=True)
                            continue
                        relative = Path(path).relative_to("/app/server/dist")
                        assert ".." not in relative.parts
                        victim = tree / DIST / relative
                        if victim.is_dir():
                            shutil.rmtree(victim)
                        else:
                            victim.unlink()
                elif line == "COPY client-dist/ /app/client-dist/":
                    shutil.copytree(Path(context) / "client-dist", tree / STATIC)
                else:
                    assert line == "COPY backend-delta/ /app/server/dist/"
                    shutil.copytree(Path(context) / "backend-delta", tree / DIST, dirs_exist_ok=True)
            fault(tree / DIST, os.environ["TEST_CANDIDATE"])
        case ["run", *options, image, "-e", scanner, "/app/server/dist"]:
            assert {"--rm", "--pull=never", "--network=none", "--read-only"} <= set(options)
            assert options[-2:] == ["--entrypoint", "node"]
            location = {BASE: "base", CANDIDATE: "candidate"}[image]
            record(root, f"scan-{location}")
            subprocess.run(["node", "-e", scanner, root / location / DIST], check=True)
        case ["run", *options, image, "-e", scanner, "/app/client-dist"] if image == CANDIDATE:
            assert {"--rm", "--pull=never", "--network=none", "--read-only"} <= set(options)
            assert options[-2:] == ["--entrypoint", "node"]
            record(root, "scan-static-candidate")
            subprocess.run(["node", "-e", scanner, root / "candidate/app/client-dist"], check=True)
        case ["run", "-d", *options, image]:
            assert image == CANDIDATE and options[options.index("--network") + 1] == "none"
            name = options[options.index("--name") + 1]
            record(root, f"rehearse-{name.rsplit('-', 1)[-1]}")
        case ["rm", "-f", name]:
            assert name.startswith("dovun-web-preflight-")
            record(root, f"remove-{name.rsplit('-', 1)[-1]}")
        case ["tag", image, tag]:
            assert image == base_id and tag.startswith("dovun:rollback-")
            record(root, "retain-rollback")
        case ["compose", "-p", "web-test", "-f", compose, "-f", override, *operation]:
            assert Path(compose) == root / BASE_COMPOSE
            if operation != ["config", "--quiet"]:
                assert operation == ["up", "-d", "--no-deps", "--pull", "never", "app"]
                if Path(override).name == OLD_OVERRIDE:
                    (root / "active").write_text("base")
                    record(root, "compose-rollback")
                else:
                    assert json.loads(Path(override).read_text())["services"]["app"]["image"] == CANDIDATE_TAG
                    shutil.copytree(root / "candidate", root / "running")
                    (root / "active").write_text("running")
                    record(root, "compose-cutover")
        case ["exec", "-w", "/app/server", _, "/app/node_modules/.bin/prisma", "migrate", "status", *options]:
            assert options == ["--schema=prisma/schema.prisma"]
            record(root, "migrations")
        case ["exec", "-i", name, "node", "--input-type=module", "-", version, revision]:
            assert name == "web" or name.startswith("dovun-web-preflight-")
            assert version == (root / "version").read_text()
            assert revision == (root / "label").read_text().split("=", 1)[1]
            assert "cache-control" in sys.stdin.read()
            record(root, "probe")
        case ["exec", "-i", "-w", "/app", name, "node", "--input-type=module"]:
            assert name == "web" or name.startswith("dovun-web-preflight-")
            assert "PACKAGED_WIDGET_TRANSPORT_OK" in sys.stdin.read()
            record(root, "business-probe")
        case ["exec", "web", "cat", path]:
            assert active == "running"
            sys.stdout.buffer.write((root / "running" / STATIC / Path(path).relative_to("/app/client-dist")).read_bytes())
        case ["exec", container, "node", "-e", scanner, "/app/server/dist"]:
            assert active == "running" and container == NEW_CONTAINER
            record(root, "scan-running")
            subprocess.run(["node", "-e", scanner, root / "running" / DIST], check=True)
        case ["exec", container, "node", "-e", scanner, "/app/client-dist"]:
            assert active == "running" and container == NEW_CONTAINER
            record(root, "scan-static-running")
            subprocess.run(["node", "-e", scanner, root / "running/app/client-dist"], check=True)
        case _:
            raise AssertionError(f"Unexpected Docker command: {args}")


def fake_curl(root, args):
    assert args[-1].startswith(PUBLIC_ORIGIN + "/") and "--noproxy" in args
    assert "--compressed" in args
    assert (root / "active").read_text() == "running"
    assert not (root / "releases" / "rc" / "receipt.json").exists()
    path = args[-1].removeprefix(PUBLIC_ORIGIN)
    record(root, f"public:{path}")
    if path == "/api/v1/server/info":
        revision = "0" * 40 if os.environ.get("TEST_PUBLIC") == "revision" else (root / "label").read_text().split("=", 1)[1]
        data = json.dumps({"data": {"mode": "server", "version": (root / "version").read_text(),
                                      "revision": revision}}).encode()
    elif path.endswith(".js") and path.startswith("/assets/") and os.environ.get("TEST_PUBLIC") == "fail":
        data = b"stale public asset"
    else:
        data = (root / "running" / STATIC / (path.removeprefix("/") or "index.html")).read_bytes()
    sys.stdout.buffer.write(data + b"\n200")


def fake_step(root, phase):
    record(root, phase)
    assert os.environ["DOVUN_WEB_BASE_ID"] == BASE
    assert os.environ["DOVUN_WEB_IMAGE"] == CANDIDATE_TAG
    if phase == "overlay":
        assert (Path(os.environ["DOVUN_WEB_CONTEXT"]) / "Dockerfile").is_file()
        return
    assert os.environ["DOVUN_WEB_IMAGE_ID"] == CANDIDATE
    if phase == "cutover":
        shutil.copytree(root / "candidate", root / "running")
        (root / "active").write_text("running")
        fault(root / "running" / DIST, os.environ["TEST_RUNNING"])
    elif phase == "verify-public":
        assert (root / "active").read_text() == "running"
        if os.environ["TEST_PUBLIC"] == "fail":
            sys.exit(42)
        fault(root / "running" / DIST, os.environ["TEST_PUBLIC"])
    elif phase == "rollback":
        (root / "active").write_text("base")
    else:
        assert phase == "preflight", phase


class WebReleaseTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory(prefix="dovun-web-test-")
        cls.addClassCleanup(temp.cleanup)
        cls.build = Path(temp.name).resolve()
        cls.bundle = cls.build / "backend.tar.gz"
        cls.client_dist = cls.build / "client-dist"
        cls.baseline = cls.build / "baseline.json"
        repo = ENTRY.parent.parent
        cls.revision = subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=repo, text=True,
        ).strip()
        # Build an independent fixture to seed the serving image with mostly matching bytes.
        fixture = cls.build / "fixture"
        fixture.mkdir()
        archive = cls.build / "fixture.tar"
        subprocess.run(["git", "archive", "-o", archive, cls.revision], check=True, cwd=repo, timeout=30)
        with tarfile.open(archive) as tar:
            tar.extractall(fixture, filter="data")
        for directory in ("node_modules", "server/node_modules"):
            (fixture / directory).symlink_to(repo / directory, target_is_directory=True)
        subprocess.run(["npm", "run", "build", "-w", "server"], cwd=fixture, check=True, timeout=180)
        base = cls.build / "base" / DIST
        shutil.copytree(fixture / "server/dist", base)
        for mode in ("missing-adapter", "stale-agent", "extra-stale-path"):
            fault(base, mode)
        (base / "old-empty").mkdir()
        # Exercise file-to-directory and directory-to-file changes as part of the original baseline.
        (base / "i18n").rename(base / "old-i18n")
        (base / "i18n").touch()
        (base / "index.js").unlink()
        (base / "index.js").mkdir()
        (base / "index.js" / "removed.js").touch()
        env = fake_environment(cls.build)
        cls.baseline.write_bytes(subprocess.check_output(
            [ENTRY, "baseline", "--container", "web"], env=env, timeout=30,
        ))
        result = subprocess.run(
            [ENTRY, "prepare", "--revision", cls.revision, "--baseline", cls.baseline, "--bundle", cls.bundle,
             "--client-dist", cls.client_dist],
            capture_output=True, text=True, timeout=540,
        )
        if result.returncode:
            raise AssertionError(result.stderr)
        assert "[post_release/i18n] passed" in result.stderr, result.stderr
        cls.prepared = json.loads(result.stdout)
        with tarfile.open(cls.bundle, "r:gz") as tar:
            cls.manifest = json.load(tar.extractfile("manifest.json"))
        cls.expected_patch = {"agent.js", ADAPTER, "index.js"} | {
            str(path.relative_to(fixture / "server/dist"))
            for path in (fixture / "server/dist/i18n").rglob("*") if path.is_file()
        }

    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir=self.build)
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.env = fake_environment(self.root)
        self.bin = self.root / "bin"
        shutil.copytree(self.build / "base", self.root / "base")
        static = self.root / "base/app/client-dist"
        for name, data in PUBLIC_FILES.items():
            target = static / name.removeprefix("/")
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)

    def release(self, candidate="correct", running="correct", public="correct", bundle=None, concrete=False):
        steps = [] if concrete else ["--steps", self.bin / "release-steps"]
        return subprocess.run(
            [ENTRY, "publish", "--revision", self.revision, "--bundle", bundle or self.bundle,
             "--sha256", hashlib.sha256(bundle.read_bytes()).hexdigest() if bundle else self.prepared["sha256"],
             "--base", BASE_TAG, "--image", CANDIDATE_TAG, "--container", "web", "--client-dist", self.client_dist, *steps],
            cwd=self.root, capture_output=True, text=True, timeout=60,
            env=dict(self.env,
                     TEST_CANDIDATE=candidate, TEST_RUNNING=running, TEST_PUBLIC=public),
        )

    def events(self):
        events = self.root / "events"
        return events.read_text().splitlines() if events.exists() else []

    def assert_failure(self, result, message):
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")
        self.assertIn(message, result.stderr)
        self.assertEqual((self.root / "active").read_text(), "base")

    def test_prepare_stops_when_i18n_preflight_fails(self):
        npm = self.bin / "npm"
        npm.write_text('#!/bin/sh\ntest "$*" = "run release:preflight" || exit 99\nexit 23\n')
        npm.chmod(0o755)
        bundle = self.root / "untranslated.tar.gz"
        result = subprocess.run(
            [ENTRY, "prepare", "--revision", self.revision, "--baseline", self.baseline, "--bundle", bundle],
            capture_output=True, text=True, timeout=60,
            env=dict(os.environ, PATH=f"{self.bin}:{os.environ['PATH']}"),
        )
        self.assert_failure(result, "npm run exited with 23")
        self.assertFalse(bundle.exists())

    def test_correct_label_cannot_pass_candidate_byte_mismatch(self):
        for mode, path in (("missing-adapter", ADAPTER), ("stale-agent", "agent.js"),
                           ("extra-stale-path", STALE)):
            with self.subTest(mode=mode):
                result = self.release(candidate=mode)
                self.assert_failure(result, "Candidate backend mismatch")
                self.assertIn(path, result.stderr)
                self.assertEqual(self.events(), ["scan-base", "overlay", "build", "scan-candidate"])
                self.assertEqual((self.root / "label").read_text(),
                                 f"org.opencontainers.image.revision={self.revision}")
                shutil.rmtree(self.root / "candidate")
                (self.root / "events").unlink()

    def test_success_applies_add_change_delete_and_follows_public_probe(self):
        result = self.release()
        self.assertEqual(result.returncode, 0, result.stderr)
        receipt = json.loads(result.stdout)
        self.assertEqual(receipt["status"], "verified")
        self.assertIn(ADAPTER, receipt["backend"]["added"])
        self.assertIn("agent.js", receipt["backend"]["changed"])
        self.assertIn("index.js", receipt["backend"]["changed"])
        self.assertIn("i18n", receipt["backend"]["changed"])
        self.assertIn(STALE, receipt["backend"]["deleted"])
        self.assertIn("old-empty", receipt["backend"]["deleted"])
        self.assertEqual(self.events(), ["scan-base", "overlay", "build", "scan-candidate", "scan-static-candidate", "preflight",
                                         "cutover", "scan-running", "scan-static-running", "verify-public", "scan-running", "scan-static-running"])
        self.assertEqual(receipt["schema"], "dovun.delivery-receipt/v1")
        self.assertEqual(receipt["conclusion"], "pass")
        self.assertEqual(receipt["revision"]["commit"], self.revision)
        self.assertEqual([check["id"] for check in receipt["checks"]],
                         ["candidate-static-manifest", "public-revision-assets", "synthetic-business-probe"])

    def test_running_mismatch_invokes_rollback(self):
        result = self.release(running="stale-agent")
        self.assert_failure(result, "Running backend mismatch")
        self.assertEqual(self.events()[-3:], ["cutover", "scan-running", "rollback"])
        self.assertNotIn("verify-public", self.events())

    def test_public_failure_invokes_rollback(self):
        result = self.release(public="fail")
        self.assert_failure(result, "verify-public exited with 42")
        self.assertEqual(self.events()[-2:], ["verify-public", "rollback"])

    def test_running_mutation_during_public_probe_invokes_rollback(self):
        result = self.release(public="extra-stale-path")
        self.assert_failure(result, "Running backend mismatch")
        self.assertEqual(self.events()[-3:], ["verify-public", "scan-running", "rollback"])

    def test_candidate_rejects_invalid_filesystem_paths(self):
        for mode in ("symlink", "symlink-parent", "bad-path"):
            with self.subTest(mode=mode):
                result = self.release(candidate=mode)
                self.assert_failure(result, "Invalid backend")
                self.assertEqual(self.events()[-1], "scan-candidate")
                self.assertNotIn("cutover", self.events())
                shutil.rmtree(self.root / "candidate")

    def test_target_bundle_rejects_invalid_paths_and_links(self):
        for name, member_type, linkname in (
            ("server/dist/../escape.js", tarfile.REGTYPE, ""),
            ("server/dist/sub//file.js", tarfile.REGTYPE, ""),
            ("/server/dist/agent.js", tarfile.REGTYPE, ""),
            ("server/dist/agent.js", tarfile.SYMTYPE, "other.js"),
            ("server/dist/agent.js", tarfile.LNKTYPE, "server/dist/other.js"),
        ):
            with self.subTest(name=name, member_type=member_type):
                bundle = self.root / "invalid.tar.gz"
                with tarfile.open(bundle, "w:gz") as tar:
                    manifest = json.dumps(self.manifest).encode()
                    member = tarfile.TarInfo("manifest.json")
                    member.size = len(manifest)
                    tar.addfile(member, io.BytesIO(manifest))
                    member = tarfile.TarInfo(name)
                    member.type = member_type
                    member.linkname = linkname
                    tar.addfile(member)
                self.assert_failure(self.release(bundle=bundle), "Invalid")
                self.assertNotIn("build", self.events())

    def test_archive_contains_exact_patch_and_full_manifest(self):
        baseline = json.loads(self.baseline.read_text())
        self.assertEqual(baseline["base_image_id"], BASE)
        self.assertEqual(self.manifest["base_image_id"], BASE)
        self.assertEqual(self.manifest["revision"], self.revision)
        self.assertEqual(self.manifest["files"]["app.js"], baseline["files"]["app.js"])
        self.assertEqual(self.prepared["patch_files"], len(self.expected_patch))
        static = self.manifest["static_files"]
        self.assertEqual(self.prepared["static_files"], static)
        self.assertEqual(set(static), {str(path.relative_to(self.client_dist)) for path in self.client_dist.rglob("*")})
        for name, digest in static.items():
            path = self.client_dist / name
            self.assertEqual(None if path.is_dir() else hashlib.sha256(path.read_bytes()).hexdigest(), digest)
        with tarfile.open(self.bundle, "r:gz") as tar:
            self.assertEqual(tar.getnames(), ["manifest.json"] + [
                f"server/dist/{name}" for name in sorted(self.expected_patch)
            ])
            for name in self.expected_patch:
                digest = hashlib.sha256(tar.extractfile(f"server/dist/{name}").read()).hexdigest()
                self.assertEqual(digest, self.manifest["files"][name])

    def test_stale_baseline_image_id_aborts_before_build(self):
        (self.root / "base-id").write_text("sha256:" + "e" * 64)
        self.assert_failure(self.release(), "Stale baseline: serving image ID changed")
        self.assertEqual(self.events(), [])

    def test_baseline_manifest_mismatch_aborts_even_with_same_id(self):
        (self.root / "base" / DIST / "agent.js").write_bytes(b"different stale agent")
        self.assert_failure(self.release(), "Stale baseline: serving image manifest changed")
        self.assertEqual(self.events(), ["scan-base"])

    def test_patch_rejects_missing_extra_duplicate_and_corrupt_members(self):
        for mode, error in (("missing", "Missing target members"), ("extra", "Unexpected or duplicate"),
                            ("duplicate", "Unexpected or duplicate"), ("corrupt", "SHA256 mismatch")):
            with self.subTest(mode=mode):
                bundle = self.root / f"{mode}.tar.gz"
                with tarfile.open(self.bundle, "r:gz") as original, tarfile.open(bundle, "w:gz") as patch:
                    for member in original:
                        if mode == "missing" and member.name == "server/dist/agent.js":
                            continue
                        data = original.extractfile(member).read()
                        if mode == "corrupt" and member.name == "server/dist/agent.js":
                            data = b"!" + data[1:]
                        patch.addfile(member, io.BytesIO(data))
                        if mode == "duplicate" and member.name == "server/dist/agent.js":
                            patch.addfile(member, io.BytesIO(data))
                    if mode == "extra":
                        extra = tarfile.TarInfo("server/dist/app.js")
                        patch.addfile(extra)
                self.assert_failure(self.release(bundle=bundle), error)
                self.assertNotIn("build", self.events())

    def test_patch_rejects_data_after_tar_end(self):
        bundle = self.root / "trailing.tar.gz"
        bundle.write_bytes(self.bundle.read_bytes() + gzip.compress(b"unexpected trailing content"))
        self.assert_failure(self.release(bundle=bundle), "Unexpected data after target archive members")
        self.assertNotIn("build", self.events())

    def test_patch_rejects_another_archive_format(self):
        bundle = self.root / "patch.zip"
        with zipfile.ZipFile(bundle, "w") as archive:
            archive.writestr("manifest.json", json.dumps(self.manifest))
        self.assert_failure(self.release(bundle=bundle), "not a gzip file")
        self.assertNotIn("build", self.events())

    def test_widget_probe_uses_compiled_schema_and_local_transport_fixture(self):
        fixture = self.root / "widget-data"
        fixture.mkdir()
        probe = ENTRY.with_name("dovun-web-widget-smoke.mjs").read_bytes()
        result = subprocess.run(
            ["node", "--input-type=module"], cwd=self.build / "fixture", input=probe,
            env=dict(os.environ, DOVUN_DATA_DIR=str(fixture), DOVUN_COORDINATOR_DISABLED="1",
                     DATABASE_URL=f"file:{fixture / 'dovun.db'}"),
            capture_output=True, timeout=35,
        )
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        self.assertIn(b"PACKAGED_WIDGET_TRANSPORT_OK", result.stdout)

    def test_probe_revalidates_shell_over_real_conditional_endpoint(self):
        # The checked-in probe must revalidate with a transport that does not
        # inject cache directives: Node's fetch adds `pragma` and `cache-control`
        # no-cache to the conditional request, so the app answers 200 and the 304
        # assertion fails. Run the real probe from the checked-in steps against a
        # real conditional endpoint built from the app's own serving module.
        steps = ENTRY.with_name("dovun-web-release-steps.sh").read_text()
        body_start = steps.index("\n", steps.index("<<'JS'")) + 1
        probe_js = steps[body_start:steps.index("\nJS\n", body_start)]
        static = self.build / "probe-client"
        (static / "assets").mkdir(parents=True)
        (static / "index.html").write_text(
            '<script src="/assets/index-probe.js"></script><link href="/assets/index-probe.css">'
        )
        (static / "assets" / "index-probe.js").write_bytes(b"console.log('probe')")
        (static / "assets" / "index-probe.css").write_bytes(b"body {}")
        (static / "offline-worker.js").write_bytes(b"// offline probe")
        with socket.socket() as finder:
            finder.bind(("127.0.0.1", int(os.environ.get("DOVUN_WEB_TEST_PORT", 0))))
            port = finder.getsockname()[1]
        server_js = """
const express = (await import('express')).default;
const { mountDesktopStatic } = await import(process.env.PROBE_STATIC_MODULE);
const app = express();
app.get('/api/v1/server/info', (req, res) =>
  res.json({data: {mode: 'server', version: process.env.PROBE_VERSION, revision: process.env.PROBE_REVISION}}));
mountDesktopStatic(app, process.env.PROBE_STATIC_DIR);
app.listen(Number(process.env.PROBE_PORT), '127.0.0.1');
"""
        fixture = self.build / "fixture"
        server = subprocess.Popen(
            ["node", "--input-type=module"], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE, text=True, cwd=fixture,
            env=dict(os.environ, PROBE_PORT=str(port),
                     PROBE_STATIC_MODULE=str(fixture / "server" / "dist" / "desktop-static.js"),
                     PROBE_STATIC_DIR=str(static), PROBE_VERSION=self.manifest["version"], PROBE_REVISION=self.revision),
        )
        try:
            server.stdin.write(server_js)
            server.stdin.close()
        except BrokenPipeError:
            pass
        try:
            deadline = time.monotonic() + 15
            listening = False
            while time.monotonic() < deadline:
                if server.poll() is not None:
                    self.fail(f"helper server exited early: {server.stderr.read()}")
                try:
                    with socket.create_connection(("127.0.0.1", port), timeout=0.5):
                        listening = True
                        break
                except OSError:
                    time.sleep(0.2)
            self.assertTrue(listening, "helper server never listened")
            result = subprocess.run(
                ["node", "--input-type=module", "-", self.manifest["version"], self.revision], input=probe_js,
                capture_output=True, text=True, timeout=30,
                env=dict(os.environ, PORT=str(port)), cwd=fixture,
            )
        finally:
            server.terminate()
            server.wait(timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)

    def concrete_setup(self):
        database = self.root / "data"
        database.mkdir()
        with sqlite3.connect(database / "dovun.db") as connection:
            for table in ("tasks", "topics", "Material", "messages", "task_images", "change_records", "agent_runs", "Run"):
                connection.execute(f'CREATE TABLE "{table}" (id INTEGER)')
                connection.execute(f'INSERT INTO "{table}" VALUES (1)')
        (self.root / "backups").mkdir()
        (self.root / BASE_COMPOSE).write_text("{}")
        (self.root / OLD_OVERRIDE).write_text(json.dumps({"services": {"app": {"image": BASE_TAG, "labels": {}}}}))
        (self.root / ".env").write_text("FIXTURE=1\n")
        (self.root / "version").write_text(self.manifest["version"])
        (self.root / "current-release.json").write_text('{"status":"old"}\n')
        for tool, script in (
            ("curl", f'exec "{sys.executable}" "{DRIVER}" --fake-curl "$@"'),
            ("timeout", 'shift; exec "$@"'),
            ("stat", f'exec "{sys.executable}" "{DRIVER}" --fixture-stat "$@"'),
        ):
            executable = self.bin / tool
            executable.write_text(f"#!/bin/sh\n{script}\n")
            executable.chmod(0o755)
        self.env.update(DOVUN_WEB_PUBLIC_ORIGIN=PUBLIC_ORIGIN, DOVUN_WEB_PROJECT="web-test",
                        DOVUN_WEB_SERVICE="app", DOVUN_WEB_RELEASE_KEY="rc",
                        DOVUN_WEB_COMPOSE_FILE=str(self.root / BASE_COMPOSE),
                        DOVUN_WEB_CURRENT_OVERRIDE=str(self.root / OLD_OVERRIDE),
                        DOVUN_WEB_BACKUP_ROOT=str(self.root / "backups"))

    def test_checked_in_adapter_backs_up_and_writes_verified_receipts(self):
        self.concrete_setup()
        result = self.release(concrete=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        verified = json.loads(result.stdout)
        receipt = json.loads((self.root / "current-release.json").read_text())
        self.assertEqual(receipt, json.loads((self.root / "releases/rc/receipt.json").read_text()))
        self.assertEqual(receipt["status"], verified["status"])
        self.assertEqual(receipt["backend_sha256"], self.manifest["files"])
        self.assertEqual(receipt["static_sha256"], self.manifest["static_files"])
        self.assertEqual(verified["artifacts"]["staticManifestSha256"], self.prepared["static_manifest_sha256"])
        self.assertIsInstance(receipt["free_kib"], int)
        self.assertGreaterEqual(receipt["free_kib"], 0)
        self.assertFalse((self.root / "df-invoked").exists())
        backup = Path(receipt["backup"]["path"])
        self.assertTrue(gzip.decompress((backup / "dovun.db.gz").read_bytes()).startswith(b"SQLite format 3"))
        self.assertEqual(stat.S_IMODE((backup / ".env").stat().st_mode), 0o600)
        self.assertTrue(receipt["data_counts"]["unchanged"])
        self.assertEqual(self.events().count("migrations"), 2)
        self.assertIn("public:/offline-worker.js", self.events())
        self.assertEqual(self.events()[-2:], ["scan-running", "scan-static-running"])

    def test_checked_in_adapter_restores_prior_compose_on_public_mismatch(self):
        self.concrete_setup()
        result = self.release(concrete=True, public="fail")
        self.assert_failure(result, "Public resource SHA256 mismatch")
        self.assertEqual((self.root / "current-release.json").read_text(), '{"status":"old"}\n')
        self.assertFalse((self.root / "releases/rc/receipt.json").exists())
        self.assertRegex(self.events()[-2], r"^public:/assets/.*\.js$")
        self.assertEqual(self.events()[-1], "compose-rollback")


class WebDeliveryFixtureTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="dovun-delivery-fixture-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.env = fake_environment(self.root)
        self.revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ENTRY.parent.parent, text=True).strip()
        (self.root / "version").write_text("0.0.0")
        (self.root / "label").write_text(f"org.opencontainers.image.revision={self.revision}")
        (self.root / BASE_COMPOSE).write_text("{}")
        (self.root / OLD_OVERRIDE).write_text("{}")
        (self.root / "backups").mkdir()
        (self.root / "state").mkdir()
        (self.root / "base" / DIST).mkdir(parents=True)
        (self.root / "base" / DIST / "app.js").write_bytes(b"old backend")
        self.static_manifest = self.write_static(self.root / "base")
        (self.root / "active").write_text("base")
        timeout = self.root / "bin/timeout"
        timeout.write_text('#!/bin/sh\nshift; exec "$@"\n')
        timeout.chmod(0o755)
        curl = self.root / "bin/curl"
        curl.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{DRIVER}" --fake-curl "$@"\n')
        curl.chmod(0o755)
        self.env.update(
            TEST_CANDIDATE="correct", TEST_RUNNING="correct", TEST_PUBLIC="correct",
            DOVUN_WEB_PUBLIC_ORIGIN=PUBLIC_ORIGIN, DOVUN_WEB_PROJECT="web-test", DOVUN_WEB_SERVICE="app",
            DOVUN_WEB_RELEASE_KEY="rc", DOVUN_WEB_COMPOSE_FILE=str(self.root / BASE_COMPOSE),
            DOVUN_WEB_CURRENT_OVERRIDE=str(self.root / OLD_OVERRIDE), DOVUN_WEB_BACKUP_ROOT=str(self.root / "backups"),
            DOVUN_WEB_STATE=str(self.root / "state"), DOVUN_WEB_CONTAINER="web", DOVUN_WEB_BASE_ID=BASE,
            DOVUN_WEB_IMAGE=CANDIDATE_TAG, DOVUN_WEB_IMAGE_ID=CANDIDATE,
            DOVUN_WEB_REVISION=self.revision, DOVUN_WEB_VERSION="0.0.0",
        )

    def write_static(self, image):
        entries = {}
        for name, data in PUBLIC_FILES.items():
            target = image / "app/client-dist" / name.removeprefix("/")
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
            entries[name.removeprefix("/")] = hashlib.sha256(data).hexdigest()
        entries["assets"] = None
        return dict(sorted(entries.items()))

    def bundle(self):
        path = self.root / "backend.tar.gz"
        base = {"app.js": hashlib.sha256(b"old backend").hexdigest()}
        target = {"app.js": hashlib.sha256(b"new backend").hexdigest()}
        manifest = json.dumps({
            "revision": self.revision, "tree": "a" * 40, "diff_sha256": hashlib.sha256(b"").hexdigest(),
            "version": "0.0.0", "base_image_id": BASE,
            "base_manifest_sha256": hashlib.sha256(json.dumps(base, sort_keys=True, separators=(",", ":")).encode()).hexdigest(),
            "files": target, "static_files": self.static_manifest,
        }, sort_keys=True).encode()
        with tarfile.open(path, "w:gz", format=tarfile.USTAR_FORMAT) as tar:
            member = tarfile.TarInfo("manifest.json")
            member.size = len(manifest)
            tar.addfile(member, io.BytesIO(manifest))
            member = tarfile.TarInfo("server/dist/app.js")
            data = b"new backend"
            member.size = len(data)
            tar.addfile(member, io.BytesIO(data))
        return path, hashlib.sha256(path.read_bytes()).hexdigest()

    def test_publish_scans_candidate_static_before_cutover_and_returns_common_receipt(self):
        bundle, digest = self.bundle()
        result = subprocess.run(
            [ENTRY, "publish", "--revision", self.revision, "--bundle", bundle, "--sha256", digest,
             "--base", BASE_TAG, "--image", CANDIDATE_TAG, "--container", "web", "--steps", self.root / "bin/release-steps"],
            cwd=self.root, env=self.env, capture_output=True, text=True, timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        events = (self.root / "events").read_text().splitlines()
        self.assertLess(events.index("scan-static-candidate"), events.index("cutover"))
        self.assertIn("scan-static-running", events)
        receipt = json.loads(result.stdout)
        self.assertEqual(receipt["schema"], "dovun.delivery-receipt/v1")
        self.assertEqual(receipt["revision"]["commit"], self.revision)
        self.assertTrue(all(check["status"] == "passed" for check in receipt["checks"]))

    def test_candidate_rejects_inherited_stale_frontend_before_cutover(self):
        bundle, digest = self.bundle()
        (self.root / "base" / STATIC / "assets/index-test.js").write_bytes(b"stale base build")
        result = subprocess.run(
            [ENTRY, "publish", "--revision", self.revision, "--bundle", bundle, "--sha256", digest,
             "--base", BASE_TAG, "--image", CANDIDATE_TAG, "--container", "web", "--steps", self.root / "bin/release-steps"],
            cwd=self.root, env=self.env, capture_output=True, text=True, timeout=30,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Candidate client-dist mismatch", result.stderr)
        self.assertNotIn("cutover", (self.root / "events").read_text().splitlines())
        self.assertEqual(result.stdout, "")

    def test_space_uses_statvfs_kib_and_fails_closed_without_df(self):
        source = ENTRY.with_name("dovun-web-release-steps.sh").read_text()
        # Execute only the capacity functions, without loading release configuration or phases.
        functions = source[source.index("\nfree_kib()"):source.index("\ndc()")]
        script = 'set -euo pipefail\ndie() { echo "$*" >&2; exit 1; }\n' + functions + '\n"$@"\n'
        for args in (("free_kib", self.root), ("space", self.root, "0"),
                     ("space", self.root, "9223372036854775807"), ("space", self.root / "missing", "0")):
            with self.subTest(args=args):
                result = subprocess.run(["bash", "-c", script, "space-fixture", *args], env=self.env,
                                        capture_output=True, text=True, timeout=10)
                if args[0] == "free_kib":
                    self.assertEqual(result.returncode, 0, result.stderr)
                    fs = os.statvfs(self.root)
                    self.assertAlmostEqual(int(result.stdout), fs.f_bavail * fs.f_frsize // 1024, delta=1024)
                elif args[1] != self.root:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("Cannot determine free space", result.stderr)
                elif args[2] != "0":
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("Insufficient space", result.stderr)
                else:
                    self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((self.root / "df-invoked").exists())

    def test_verify_public_accepts_matching_revision_and_full_static_manifest(self):
        self.write_static(self.root / "running")
        (self.root / "active").write_text("running")
        manifest = self.root / "static.json"
        manifest.write_text(json.dumps(self.static_manifest))
        result = subprocess.run(
            [ENTRY.with_name("dovun-web-release-steps.sh"), "verify-public"], cwd=self.root,
            env=dict(self.env, DOVUN_WEB_STATIC_MANIFEST=str(manifest)), capture_output=True, text=True, timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("business-probe", (self.root / "events").read_text().splitlines())

    def test_verify_public_rejects_asset_or_revision_mismatch_without_success_receipt(self):
        self.write_static(self.root / "running")
        (self.root / "active").write_text("running")
        manifest = self.root / "static.json"
        manifest.write_text(json.dumps(self.static_manifest))
        for mode, message in (("fail", "Public resource SHA256 mismatch"), ("revision", "Public server info or revision mismatch")):
            with self.subTest(mode=mode):
                result = subprocess.run(
                    [ENTRY.with_name("dovun-web-release-steps.sh"), "verify-public"], cwd=self.root,
                    env=dict(self.env, TEST_PUBLIC=mode, DOVUN_WEB_STATIC_MANIFEST=str(manifest)),
                    capture_output=True, text=True, timeout=30,
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(message, result.stderr)
                self.assertFalse((self.root / "releases/rc/receipt.json").exists())


if __name__ == "__main__":
    if sys.argv[1:2] == ["--fake-docker"]:
        fake_docker(Path(os.environ["TEST_ROOT"]), sys.argv[2:])
    elif sys.argv[1:2] == ["--fake-step"]:
        fake_step(Path(os.environ["TEST_ROOT"]), sys.argv[2])
    elif sys.argv[1:2] == ["--fake-curl"]:
        fake_curl(Path(os.environ["TEST_ROOT"]), sys.argv[2:])
    elif sys.argv[1:2] == ["--deny-df"]:
        (Path(os.environ["TEST_ROOT"]) / "df-invoked").touch()
        sys.exit(97)
    elif sys.argv[1:2] == ["--fixture-stat"]:
        assert sys.argv[2:5] == ["-c", "%d:%i", "--"]
        info = Path(sys.argv[5]).stat()
        print(f"{info.st_dev}:{info.st_ino}")
    else:
        unittest.main()
