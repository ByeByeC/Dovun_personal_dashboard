#!/usr/bin/env bash
# The deployment phases of dovun-web-release.py, using the existing Compose root.
set -Eeuo pipefail
umask 077

phase=${1:?missing phase}
root=$(pwd -P)
state=${DOVUN_WEB_STATE:?run through dovun-web-release.py}
container=${DOVUN_WEB_CONTAINER:?}
previous=$(realpath "${DOVUN_WEB_CURRENT_OVERRIDE:?}")
compose=$(realpath "${DOVUN_WEB_COMPOSE_FILE:?}")
backups=$(realpath "${DOVUN_WEB_BACKUP_ROOT:?}")
project=${DOVUN_WEB_PROJECT:?}
service=${DOVUN_WEB_SERVICE:-app}
origin=${DOVUN_WEB_PUBLIC_ORIGIN:?}
key=${DOVUN_WEB_RELEASE_KEY:-${DOVUN_WEB_IMAGE##*:}}
db="$root/data/dovun.db"
next="$root/compose-release-$key.json"

die() { echo "$*" >&2; exit 1; }
[[ -f "$compose" && -f "$previous" && -d "$backups" ]] || die 'Missing Compose files or backup root'
[[ "$key" =~ ^[[:alnum:]][[:alnum:]_.-]*$ && "$service" =~ ^[[:alnum:]][[:alnum:]_.-]*$ &&
   "$project" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || die 'Invalid release key or Compose service/project'
[[ "$origin" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] || die 'Expected an HTTPS public origin'
[[ -z "${DOVUN_WEB_CI_RUN:-}" || "$DOVUN_WEB_CI_RUN" =~ ^[0-9]+$ ]] || die 'Invalid CI run'

inspect() { timeout 15 docker container inspect -f "$1" "$2"; }
free_kib() {
  python3 - "$1" <<'PY'
import os, sys

space = os.statvfs(sys.argv[1])
print(space.f_bavail * space.f_frsize // 1024)
PY
}
space() {
  local available
  available=$(free_kib "$1") || die "Cannot determine free space on $1"
  [[ "$available" =~ ^[0-9]+$ && "$available" -ge "$2" ]] || die "Insufficient space on $1"
}
dc() {
  local override=$1
  shift
  timeout 90 docker compose -p "$project" -f "$compose" -f "$override" "$@"
}
healthy() {
  local i
  for ((i=0; i<45; i++)); do
    [[ $(inspect '{{.State.Health.Status}} {{.State.OOMKilled}} {{.RestartCount}}' "$1" 2>/dev/null) == 'healthy false 0' ]] && return
    sleep 2
  done
  die "Container failed health checks: $1"
}
check_mount() {
  [[ $(inspect '{{range .Mounts}}{{.Source}}:{{.Destination}}{{end}}' "$container") == "$root/data:/data" ]] ||
    die 'Unexpected serving data mount'
}
migrations() {
  timeout 35 docker exec -w /app/server "$1" /app/node_modules/.bin/prisma migrate status --schema=prisma/schema.prisma
}

probe() {
  timeout 25 docker exec -i "$1" node --input-type=module - "$DOVUN_WEB_VERSION" "$DOVUN_WEB_REVISION" <<'JS'
import assert from 'node:assert/strict';
import http from 'node:http';
const base = 'http://127.0.0.1:' + (process.env.PORT || 3016);
const read = (path, headers) => fetch(base + path, {headers});
// Node's fetch attaches `pragma` and `cache-control` no-cache directives to this
// conditional request, which makes the serving stack answer 200 instead of 304.
// Send the revalidation over raw HTTP so only the intended header is present.
const revalidate = (path, etag) => new Promise((resolve, reject) => {
  const request = http.request(base + path, {headers: {'If-None-Match': etag}}, (res) => {
    res.resume();
    res.on('end', () => resolve(res.statusCode));
  });
  request.on('error', reject);
  request.end();
});
const shell = await read('/');
assert.equal(shell.status, 200);
assert.equal(shell.headers.get('cache-control'), 'no-cache');
assert(!shell.headers.has('last-modified'));
assert(shell.headers.has('etag'));
assert.equal(await revalidate('/', shell.headers.get('etag')), 304);
const assetPattern = /(?:src|href)="(\/assets\/index-[A-Za-z0-9_-]+\.(?:css|js))"/g;
for (const [,asset] of (await shell.text()).matchAll(assetPattern)) assert.equal((await read(asset)).status, 200);
assert.equal((await read('/offline-worker.js')).status, 200);
const info = await read('/api/v1/server/info');
assert.equal(info.status, 200);
const {data} = await info.json();
assert.equal(data.mode, 'server');
assert.equal(data.version, process.argv[2]);
assert.equal(data.revision, process.argv[3]);
JS
}

business_probe() {
  [[ -f "${DOVUN_WEB_BUSINESS_PROBE:-}" ]] || die 'A synthetic business probe is required'
  timeout 45 docker exec -i -w /app "$1" node --input-type=module < "$DOVUN_WEB_BUSINESS_PROBE"
}

rehearse() (
  local data_dir=$1 kind=$2
  local name="dovun-web-preflight-$key-$kind"
  if timeout 15 docker container inspect "$name" >/dev/null 2>&1; then
    die "Preflight container already exists: $name"
  fi
  trap 'timeout 25 docker rm -f "$name" >/dev/null 2>&1 || true' EXIT
  DOVUN_OWNER_KEY=synthetic-dovun-preflight-fixture timeout 25 docker run -d --pull=never \
    --name "$name" --network none --cpus 0.5 --memory 768m \
    -e DOVUN_OWNER_KEY -e DOVUN_SERVER_MODE=1 -e DOVUN_CONTAINER=1 \
    -e DOVUN_PUBLIC_URL=http://127.0.0.1:3016 -e DOVUN_COORDINATOR_DISABLED=1 \
    -e DOVUN_DATA_DIR=/data -e DATABASE_URL=file:/data/dovun.db \
    -e KNOWLEDGE_STORAGE_ROOT=/data/knowledge-blobs -e AGENT_WORKSPACE_ROOT=/data \
    --mount "type=bind,src=$data_dir,dst=/data" "$DOVUN_WEB_IMAGE_ID" >/dev/null
  healthy "$name"
  probe "$name"
  if [[ "$kind" == scratch ]]; then business_probe "$name"; else migrations "$name"; fi
  timeout 25 docker rm -f "$name" >/dev/null
  trap - EXIT
)

counts() {
  timeout 40 python3 - "$db" "$1" <<'PY'
import json, sqlite3, sys
from contextlib import closing
from pathlib import Path

tables = ("tasks", "topics", "Material", "messages", "task_images", "change_records", "agent_runs", "Run")
with closing(sqlite3.connect(Path(sys.argv[1]).as_uri() + "?mode=ro", uri=True, timeout=20)) as db:
    db.execute("BEGIN")
    counts = {table: db.execute(f'SELECT count(*) FROM "{table}"').fetchone()[0] for table in tables}
Path(sys.argv[2]).write_text(json.dumps(counts, sort_keys=True))
PY
}

case "$phase" in
  overlay)
    [[ ! -e "$next" && ! -L "$next" && ! -e "$root/releases/$key" && ! -L "$root/releases/$key" ]] ||
      die 'Release key already used'
    [[ $(inspect '{{.Image}} {{.State.Health.Status}}' "$container") == "$DOVUN_WEB_BASE_ID healthy" ]] ||
      die 'Unexpected serving image or health'
    [[ $(inspect '{{index .Config.Labels "com.docker.compose.project.config_files"}}' "$container") == "$compose,$previous" ]] ||
      die 'Unexpected serving Compose files'
    [[ $(inspect '{{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}}' "$container") == "$project $service" ]] ||
      die 'Unexpected serving Compose project/service'
    check_mount
    dc "$previous" config --quiet
    space "$root" 605000
    space "$state" 600000
    sha256sum -- .env > "$state/env-before"
    stat -c '%d:%i' -- "$db" > "$state/db-before"
    if [[ -n "${DOVUN_WEB_EXTRA_OVERLAY:-}" ]]; then "$DOVUN_WEB_EXTRA_OVERLAY"; fi
    ;;
  preflight)
    mkdir "$state/scratch" "$state/rehearsal"
    rehearse "$state/scratch" scratch
    space "$root" 605000
    space "$state" 600000
    space "$backups" 605000
    stamp=$(date -u +%Y%m%d-%H%M%S)
    backup="$backups/$stamp-$key"
    rollback_image="${DOVUN_WEB_IMAGE%:*}:rollback-$stamp-$key"
    mkdir -m 700 -- "$backup"
    snapshot="$state/rehearsal/dovun.db"
    timeout 90 python3 - "$db" "$snapshot" <<'PY'
import sqlite3, sys
from contextlib import closing
from pathlib import Path

with closing(sqlite3.connect(Path(sys.argv[1]).as_uri() + "?mode=ro", uri=True, timeout=20)) as src:
    with closing(sqlite3.connect(sys.argv[2])) as dest:
        src.backup(dest)
        if dest.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
            raise SystemExit("Database snapshot failed quick_check")
PY
    timeout 120 gzip -1 -c -- "$snapshot" > "$backup/dovun.db.gz"
    timeout 60 gzip -t -- "$backup/dovun.db.gz"
    (cd "$backup"; sha256sum dovun.db.gz > SHA256SUMS)
    install -m 600 -- .env "$backup/.env"
    install -m 600 -- "$compose" "$backup/compose-base.json"
    install -m 600 -- "$previous" "$backup/compose-previous.json"
    counts "$state/counts-before.json"
    rehearse "$state/rehearsal" rehearsal
    rm -- "$snapshot"
    timeout 25 docker tag "$DOVUN_WEB_BASE_ID" "$rollback_image"
    printf '%s\n' "$backup" > "$state/backup"
    printf '%s\n' "$rollback_image" > "$state/rollback-image"
    python3 - "$previous" "$next" "$service" "$DOVUN_WEB_IMAGE" "$DOVUN_WEB_REVISION" <<'PY'
import json, sys
from pathlib import Path

source, dest, service, image, revision = sys.argv[1:]
config = json.loads(Path(source).read_text())
app = config["services"][service]
if set(app) != {"image", "labels"} or not isinstance(app["labels"], dict):
    raise SystemExit("Expected an image/labels-only Compose override")
app["image"] = image
labels = app["labels"]
key = "org.opencontainers.image.revision"
old = labels.get(key)
if old:
    for name, value in labels.items():
        if value in (old, old[:7]):
            labels[name] = revision
labels[key] = revision
with Path(dest).open("x") as output:
    json.dump(config, output)
    output.write("\n")
PY
    dc "$next" config --quiet
    space "$root" 400000
    ;;
  cutover)
    dc "$next" up -d --no-deps --pull never "$service"
    healthy "$container"
    check_mount
    probe "$container"
    migrations "$container"
    cmp "$state/env-before" <(sha256sum -- .env)
    cmp "$state/db-before" <(stat -c '%d:%i' -- "$db")
    counts "$state/counts-after.json"
    space "$root" 350000
    ;;
  verify-public)
    business_probe "$container"
    timeout 120 python3 - "$origin" "$container" "$DOVUN_WEB_VERSION" "$DOVUN_WEB_REVISION" "$DOVUN_WEB_STATIC_MANIFEST" <<'PY'
import hashlib, json, re, subprocess, sys

origin, container, version, revision, manifest_path = sys.argv[1:]
with open(manifest_path) as source:
    static_manifest = json.load(source)

def public(path):
    # Compare decoded bytes with the build, while using the same transfer
    # compression as a browser on a bandwidth-limited public connection.
    response = subprocess.check_output(
        ["curl", "--fail", "--silent", "--show-error", "--compressed", "--noproxy", "*", "--proto", "=https",
         "--max-time", "15", "--write-out", "\n%{http_code}", origin + path], timeout=20,
    )
    body, _, status = response.rpartition(b"\n")
    verify(status == b"200", f"Unexpected public HTTP status: {path}")
    return body

def deployed(path):
    return subprocess.check_output(["docker", "exec", container, "cat", "/app/client-dist" + path], timeout=15)

def verify(condition, message):
    if not condition:
        raise SystemExit(message)

info = json.loads(public("/api/v1/server/info"))["data"]
verify(info["mode"] == "server" and info["version"] == version and info["revision"] == revision,
       "Public server info or revision mismatch")
shell = public("/")
verify(shell == deployed("/index.html"), "Public index does not match the running container")
assets = set(re.findall(rb'(?:src|href)="(/assets/index-[A-Za-z0-9_-]+\.(?:css|js))"', shell))
verify({asset.rsplit(b".", 1)[-1] for asset in assets} == {b"js", b"css"}, "Public index assets are incomplete")
required = {"index.html", "offline-worker.js", *(asset.decode().lstrip("/") for asset in assets)}
verify(all(static_manifest.get(name) for name in required), "Static manifest misses required public resources")
for name, expected in sorted(static_manifest.items()):
    if expected is None:
        continue
    path = "/" + name
    verify(hashlib.sha256(public(path)).hexdigest() == expected,
           f"Public resource SHA256 mismatch: {path}")
    verify(hashlib.sha256(deployed(path)).hexdigest() == expected,
           f"Running resource SHA256 mismatch: {path}")
PY
    ;;
  rollback)
    dc "$previous" up -d --no-deps --pull never "$service"
    healthy "$container"
    check_mount
    ;;
  record)
    available=$(free_kib "$root") || die "Cannot determine free space on $root"
    python3 - "$state" "$root" "$key" "$next" "$available" "${DOVUN_WEB_CI_RUN:-}" "$DOVUN_WEB_REVISION" <<'PY'
import json, os, re, sys, tempfile
from datetime import datetime, timezone
from pathlib import Path

work, root = map(Path, sys.argv[1:3])
key, override, free, ci_run, revision = sys.argv[3:]
receipt = json.loads((work / "verification.json").read_text())
checks = {check.get("id"): check for check in receipt.get("checks", []) if isinstance(check, dict)}
required = ("candidate-static-manifest", "public-revision-assets", "synthetic-business-probe")
valid = (
    receipt.get("schema") == "dovun.delivery-receipt/v1" and receipt.get("kind") == "web-release"
    and receipt.get("status") == "verified" and receipt.get("conclusion") == "pass"
    and receipt.get("revision", {}).get("commit") == revision
    and re.fullmatch(r"[0-9a-f]{40}", receipt.get("revision", {}).get("tree", ""))
    and re.fullmatch(r"[0-9a-f]{64}", receipt.get("revision", {}).get("diffSha256", ""))
    and all(checks.get(name, {}).get("status") == "passed" and isinstance(checks[name].get("evidence"), dict) for name in required)
)
if not valid:
    raise SystemExit("Web release delivery receipt is missing, incomplete, or for another revision")
before = json.loads((work / "counts-before.json").read_text())
after = json.loads((work / "counts-after.json").read_text())
receipt.update(
    rollback_image=(work / "rollback-image").read_text().strip(), compose_override=Path(override).name,
    backup={"path": (work / "backup").read_text().strip(), "quick_check": "ok", "new_snapshot": True},
    data_counts={"before": before, "after": after, "unchanged": before == after},
    health="healthy", restarts=0, preflight="offline scratch and database copy",
    overlay_sha256=receipt["bundle_sha256"], free_kib=int(free),
    verified_at=datetime.now(timezone.utc).isoformat(),
)
if ci_run:
    receipt["ci_run"] = int(ci_run)
data = json.dumps(receipt, indent=2) + "\n"
release = root / "releases" / key
release.mkdir(parents=True)
for path in (release / "receipt.json", root / "current-release.json"):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as out:
        temporary = out.name
        out.write(data)
    try:
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)
PY
    ;;
  *) die "Unknown Web release phase: $phase" ;;
esac
