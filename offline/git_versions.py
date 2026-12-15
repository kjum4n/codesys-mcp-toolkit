"""Append-only CODESYS snapshots. Git never runs in a project working tree."""

import difflib
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import threading
import time
import xml.etree.ElementTree as ET

from defusedxml.ElementTree import fromstring

MIB = 1 << 20
LIMITS = {"project.project": 256 * MIB, "application.xml": 32 * MIB}
MAIN = "refs/heads/main"
LOCK = threading.RLock()


def git(repo, *args, data=None, allow=()):
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith("GIT_")}
    env.update(GIT_TERMINAL_PROMPT="0", GCM_INTERACTIVE="never",
               GIT_AUTHOR_NAME="CODESYS Offline", GIT_COMMITTER_NAME="CODESYS Offline",
               GIT_AUTHOR_EMAIL="offline@localhost", GIT_COMMITTER_EMAIL="offline@localhost")
    cmd = ["git", "-c", "core.hooksPath=" + str(repo / "no-hooks"),
           "-c", "protocol.allow=never", "-c", "protocol.https.allow=always",
           "-c", "http.followRedirects=false", "--git-dir=" + str(repo), *args]
    try:
        result = subprocess.run(cmd, input=data or b"", capture_output=True,
                                cwd=repo, env=env, timeout=120)
    except subprocess.TimeoutExpired:
        raise ValueError("Git timeout. Check history before retrying.") from None
    if result.returncode in allow:
        return None
    if result.returncode:
        if args[0] in ("credential", "push", "fetch"):
            raise ValueError(f"Git {args[0]} failed. Check access, branch and connectivity.")
        raise ValueError(result.stderr.decode("utf8", "replace")[:500])
    return result.stdout


def repository(name, create=False):
    if not re.fullmatch(r"[\w-]{1,64}", name) or name.startswith("-"):
        raise ValueError("Use 1–64 letters, digits, underscores or hyphens")
    root = Path(os.environ.get("CODESYS_GIT_HOME") or
                Path(os.environ.get("LOCALAPPDATA") or Path.home()) / "CodexMCP" / "versions")
    if not root.is_absolute():
        raise ValueError("CODESYS_GIT_HOME must be absolute")
    # Prefix avoids reserved Windows device names.
    path = root / ("plc-" + name + ".git")
    if path.resolve().parent != root.resolve() or path.is_symlink():
        raise ValueError("Invalid repository path")
    marker = path / "codesys-snapshots-v1"
    if create and not path.exists():
        path.mkdir(parents=True)
        git(path, "init", "--bare", "--initial-branch=main", "--template=", ".")
        marker.touch()
    if not marker.is_file():
        raise ValueError("Not a managed CODESYS repository")
    return path


def head(repo):
    raw = git(repo, "rev-parse", "--verify", "--quiet", MAIN, allow=(1,))
    return raw.decode().strip() if raw else None


def resolve(repo, rev):
    tip = head(repo)
    if not tip:
        raise ValueError("Empty history")
    if rev == "HEAD":
        return tip
    if not re.fullmatch("[0-9a-f]{7,64}", rev):
        raise ValueError("Use HEAD or a commit hash from history")
    oid = git(repo, "rev-parse", "--verify", rev + "^{commit}").decode().strip()
    if git(repo, "merge-base", "--is-ancestor", oid, tip, allow=(1,)) is None:
        raise ValueError("Commit outside this history")
    return oid


def files(repo, rev):
    result = {}
    for entry in git(repo, "ls-tree", "-z", rev).split(b"\0"):
        if not entry:
            continue
        meta, name = entry.decode().split("\t", 1)
        mode, kind, oid = meta.split()
        if mode != "100644" or kind != "blob" or name not in LIMITS:
            raise ValueError("Unexpected snapshot contents")
        if int(git(repo, "cat-file", "-s", oid)) > LIMITS[name]:
            raise ValueError("File too large")
        result[name] = oid
    if not result:
        raise ValueError("Empty snapshot")
    return result


def blob(repo, oid):
    return git(repo, "cat-file", "blob", oid)


def stamp(path):
    st = path.stat()
    return st.st_ino, st.st_size, st.st_mtime_ns


def source_paths(project, xml):
    paths = {}
    for key, value in zip(LIMITS, (project, xml)):
        if value:
            p = Path(value)
            if not p.is_absolute() or p.suffix.lower() != Path(key).suffix or not p.is_file():
                raise ValueError("Expected absolute local path to " + Path(key).suffix)
            paths[key] = p
    if not paths:
        raise ValueError("Provide project and/or xml")
    return paths


def snapshot(name, message, project, xml, index_xml):
    if not message.strip() or len(message) > 500 or any(c in message for c in "\r\n\0"):
        raise ValueError("Supply a single-line commit description (1–500 characters)")
    paths = source_paths(project, xml)
    versions = {k: stamp(p) for k, p in paths.items()}
    payload = {}
    for k, p in paths.items():
        with p.open("rb") as stream:
            raw = stream.read(LIMITS[k] + 1)
        if not raw or len(raw) > LIMITS[k]:
            raise ValueError("Empty or oversized " + k)
        if k == "application.xml":
            index_xml(raw)
        payload[k] = raw
    if versions != {k: stamp(p) for k, p in paths.items()}:
        raise ValueError("File changed while reading. Retry after saving.")
    with LOCK:
        repo = repository(name, True)
        old = head(repo)
        entries = []
        for k, raw in payload.items():
            oid = git(repo, "hash-object", "-w", "--stdin", data=raw).strip()
            entries.append(b"100644 blob " + oid + b"\t" + k.encode() + b"\n")
        tree = git(repo, "mktree", data=b"".join(entries)).decode().strip()
        changed = not old or tree != git(repo, "rev-parse", old + "^{tree}").decode().strip()
        commit = old
        if changed:
            parents = ["-p", old] if old else []
            commit = git(repo, "commit-tree", tree, *parents, "-F", "-",
                         data=(message.strip() + "\n").encode()).decode().strip()
            git(repo, "update-ref", MAIN, commit, old or "0" * len(commit))
        return dict(commit=commit, created=changed, repository=str(repo),
                    sha256={k: hashlib.sha256(v).hexdigest() for k, v in payload.items()})


def pou_text(data, name):
    root = fromstring(data, forbid_dtd=True)
    matches = [n for n in root.findall(".//{*}pou") if n.get("name") == name]
    if len(matches) > 1:
        raise ValueError("Ambiguous POU name")
    if not matches:
        return []
    node = matches[0]
    ET.indent(node)
    return ET.tostring(node, encoding="unicode").splitlines()


def restore(repo, rev, folder):
    target = Path(folder)
    if not target.is_absolute() or not target.parent.is_dir():
        raise ValueError("Supply a new absolute directory under an existing folder")
    if target.resolve().is_relative_to(repo.parent.resolve()):
        raise ValueError("Restore outside the version store")
    selected = files(repo, rev)
    target.mkdir(exist_ok=False)
    hashes = {}
    for name, oid in selected.items():
        data = blob(repo, oid)
        path = target / name
        with path.open("xb") as f:
            f.write(data)
        if git(repo, "hash-object", "--stdin", data=path.read_bytes()).decode().strip() != oid:
            raise ValueError("Restore verification failed")
        hashes[name] = hashlib.sha256(data).hexdigest()
    return dict(commit=rev, folder=str(target), sha256=hashes)


def private_url(repo, target):
    if not re.fullmatch(r"[A-Za-z0-9-]+/[A-Za-z0-9_.-]+", target) or target.split("/")[1] in (".", ".."):
        raise ValueError("Expected GitHub owner/repository")
    url = f"https://github.com/{target}.git"
    if git(repo, "ls-remote", "--get-url", url).decode().strip() != url:
        raise ValueError("Git URL rewrites are not allowed")
    # Use the existing Git credential helper. Never log its response.
    auth = git(repo, "credential", "fill", data=f"url={url}\n\n".encode())
    token = dict(line.split(b"=", 1) for line in auth.splitlines() if b"=" in line).get(b"password")
    if not token:
        raise ValueError("GitHub login required")
    conn = http.client.HTTPSConnection("api.github.com", timeout=15)
    try:
        conn.request("GET", "/repos/" + target, headers={
            "User-Agent": "codesys-offline", "Authorization": b"Bearer " + token})
        resp = conn.getresponse()
        if resp.status != 200:
            raise ValueError("GitHub repository unavailable or access denied")
        meta = json.load(resp)
    finally:
        conn.close()
    if meta.get("visibility") != "private" or meta.get("full_name", "").lower() != target.lower():
        raise ValueError("Only verified private GitHub repositories are allowed")
    return url


def allow_remote(name, target):
    allowed = json.loads(os.environ.get("CODESYS_GIT_REMOTES") or "{}")
    if not target or allowed.get(name) != target:
        raise ValueError("Remote disabled. Configure CODESYS_GIT_REMOTES for this history.")


def sync(name, target, direction, confirm):
    allow_remote(name, target)
    if direction not in ("push", "pull") or confirm != f"{direction} {name} {target}":
        raise ValueError("Confirm the exact direction, history name and repository")
    with LOCK:
        repo = repository(name, direction == "pull")
        url = private_url(repo, target)
        ref = "refs/heads/codesys/" + name
        old = head(repo)
        if direction == "push":
            if not old:
                raise ValueError("Empty history")
            git(repo, "push", "--no-follow-tags", url, old + ":" + ref)
            tip = old
        else:
            git(repo, "fetch", "--no-tags", "--no-recurse-submodules", url, ref)
            tip = git(repo, "rev-parse", "--verify", "FETCH_HEAD^{commit}").decode().strip()
            if old and git(repo, "merge-base", "--is-ancestor", old, tip, allow=(1,)) is None:
                raise ValueError("Not a fast-forward. Local history unchanged.")
            files(repo, tip)
            git(repo, "update-ref", MAIN, tip, old or "0" * len(tip))
        return dict(direction=direction, target=target, branch=ref, commit=tip)


def start_watcher(index_xml):
    """Optional saved-file backup. No GitHub operations or IDE interaction."""
    config = os.environ.get("CODESYS_GIT_WATCH")
    if not config:
        return
    watch = json.loads(config)
    if not isinstance(watch, dict):
        raise ValueError("CODESYS_GIT_WATCH must map history names to file paths")

    def poll():
        seen, saved = {}, {}
        while True:
            for name, path in watch.items():
                try:
                    state = stamp(Path(path))
                    if seen.get(name) == state and saved.get(name) != state:
                        xml = Path(path).suffix.lower() == ".xml"
                        snapshot(name, "Automatic backup", None if xml else path,
                                 path if xml else None, index_xml)
                        saved[name] = state
                    seen[name] = state
                except Exception as exc:
                    print(f"Backup failed for {name}: {exc}", file=sys.stderr)
            time.sleep(10)

    threading.Thread(target=poll, daemon=True).start()


def register(app, index_xml, compare):
    @app.tool()
    def codesys_git_save(name: str, message: str, project: str = "", xml: str = "") -> dict:
        """Commit only the specified .project and/or PLCopen XML. Absolute paths. No push."""
        return snapshot(name, message, project, xml, index_xml)

    @app.tool()
    def codesys_git_history(name: str, offset: int = 0) -> dict:
        """List up to 100 commits, newest first. Use their hashes for diff and restore."""
        if offset < 0:
            raise ValueError("Negative offset")
        repo = repository(name)
        tip = head(repo)
        if not tip:
            return dict(commits=[])
        log = git(repo, "log", "--first-parent", "--format=%H%x00%cI%x00%s",
                  "--max-count=100", f"--skip={offset}", tip)
        entries = [dict(zip(("commit", "date", "message"), row.split("\0", 2)))
                   for row in log.decode("utf8", "replace").split("\n") if row]
        return dict(repository=str(repo), head=tip, commits=entries)

    @app.tool()
    def codesys_git_diff(name: str, before: str, after: str = "HEAD",
                         pou: str = "", offset: int = 0) -> dict:
        """Compare snapshots. Optional POU name returns unified XML/ST lines (100 per page)."""
        if offset < 0:
            raise ValueError("Negative offset")
        repo = repository(name)
        a, b = resolve(repo, before), resolve(repo, after)
        x, y = files(repo, a), files(repo, b)
        result = dict(before=a, after=b, files_changed=sorted(
            k for k in x.keys() | y.keys() if x.get(k) != y.get(k)))
        key = "application.xml"
        if key not in x or key not in y:
            return dict(result, status="XML_REQUIRED_FOR_BLOCK_DIFF")
        left, right = blob(repo, x[key]), blob(repo, y[key])
        if not pou:
            return dict(result, structural=compare(index_xml(left), index_xml(right), offset))
        first, last = pou_text(left, pou), pou_text(right, pou)
        if not first and not last:
            raise ValueError("POU not found")
        diff = list(difflib.unified_diff(first, last, a, b, lineterm=""))
        return dict(result, pou=pou, total_lines=len(diff), lines=diff[offset:offset+100])

    @app.tool()
    def codesys_git_restore(name: str, revision: str, folder: str) -> dict:
        """Verify and restore to a NEW folder only. Never overwrite or activate a project."""
        repo = repository(name)
        return restore(repo, resolve(repo, revision), folder)

    @app.tool()
    def codesys_git_sync(name: str, target: str, direction: str, confirm: str) -> dict:
        """Explicitly authorized private GitHub push (full history) or fast-forward pull.
        Requires configured owner/repo and confirm='<push|pull> <name> <owner/repo>'.
        Never sync without user authorization. Pull only updates the local Git history.
        """
        return sync(name, target, direction, confirm)
