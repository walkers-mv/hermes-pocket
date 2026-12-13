#!/usr/bin/env python3
"""kd-leader's only way to start a lane or merge (docs/design/kd-leader-brief.md). Stdlib only.

    kd_lane.py spawn --lease <lease_id> [--watch PATH ...]
    kd_lane.py commit --lease <lease_id> --message "<one line>"
    kd_lane.py merge --lease <lease_id>
    kd_lane.py inspect --lease <lease_id> [--diff]

The leader names a LEASE, never a repo, a path or a settings file. Everything else comes
from the bridge (`hermes-mobile kd show <lease>`, i.e. the allowlist the bridge resolved) or
is computed here:

spawn: checks the lease and allowlist, refuses if any kd lane is alive, makes or reuses the
  worktree <worktree_root>/<task> on kd/<task>, renders the lane settings
  (<worktree_root>/.briefs/<task>.settings.json, kd_lane_settings.py), takes the gate
  snapshot (<worktree_root>/.briefs/<task>.gate.json, kd_gate_check.py), requires the brief
  the leader wrote (<worktree_root>/.briefs/<task>.md), starts exactly one lane with a fixed
  argv (`claude --setting-sources= --settings <that file> --permission-mode dontAsk`, so no
  user/project/local settings apply), then `kd accept`.
commit: lanes never commit (Claude Code's sandbox keeps a worktree's own .git/worktrees/<task>
  read-only, and a lane needs no write to .git at all). After the lane is killed, the leader
  runs this: in the lease's worktree, on kd/<task> only, it stages everything (`add -A`) and
  commits with the lane's one-line message plus a fixed `Kd-Lane: <lane>` trailer, hooks
  off. Refused: a live lane, a worktree whose git dir isn't the repo's own, anything already
  staged, a path the lane's sandbox may not write (.claude, .mcp.json, .git*, any depth), a
  submodule/gitlink, a symlink leaving the worktree, a bad message, nothing to commit.
merge: only for repo.merge = approve and an approved merge gate whose repo, branch and into
  match the lease; the branch head must equal the gate's head_sha and the repo's checkout
  must be clean and on the base branch. Merges --no-ff with hooks disabled, then
  `kd gate-executed`. The leader then runs `kd complete`. If there is no approved merge gate
  but `kd show` reports an `unfinished_merge` (merged, lease ended before complete), it
  merges nothing: it checks kd/<task> is still at that head and inside the base branch,
  accepts, and prints "already_merged": true so the leader completes with no lane.
inspect: the leader's only view of git (it has no git rule at all: `git diff --output=<f>`,
  `-c core.pager=…`, `--exec-path`, `--no-index <any file>` would make an unsandboxed git write
  or read anything). Fixed read-only commands, hooks/pager/ext-diff/textconv off: the
  commits B..kd/<task> (sha, subject), the worktree's `status --porcelain` paths, the diffstat
  B...kd/<task>, and with --diff the patch (committed, then uncommitted), capped.

Output: one JSON line. Exit 0 ok; 2 refused (`error` is a short code for
`kd release --reason failed --detail <error>`).

Environment (tests inject them): KD_CLI (default "hermes-mobile"), KD_HC (default "hc"),
KD_LEADER (default "kd-leader"), KD_LANE_TEMPLATE (default ../deploy/kd/lane-settings.json
next to this script), KD_CLAUDE (default "claude"), KD_GATE_ARGS (extra snapshot options).
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import pwd
import re
import shlex
import subprocess
import sys
import unicodedata

HERE = os.path.dirname(os.path.abspath(__file__))
CLI = shlex.split(os.environ.get("KD_CLI", "hermes-mobile"))
HC = os.environ.get("KD_HC", "hc")
LEADER = os.environ.get("KD_LEADER", "kd-leader")
CLAUDE = os.environ.get("KD_CLAUDE", "claude")
TEMPLATE = os.environ.get("KD_LANE_TEMPLATE") or os.path.join(HERE, "..", "deploy", "kd", "lane-settings.json")
LEASE_RE = re.compile(r"^l_[0-9a-f]{6,32}$")
TASK_RE = re.compile(r"^[tk]_[A-Za-z0-9]{1,64}$")
SHA_RE = re.compile(r"^[0-9a-f]{40}$")
MSG_MAX = 200
# Paths the lane sandbox denies writing (lane-settings.json denyWrite), at any depth.
DENY_NAMES = (".claude", ".mcp.json")
GIT_SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.pager=cat",
            "-c", "diff.external=", "--no-pager"]
VIEW_FLAGS = ["--no-color", "--no-ext-diff", "--no-textconv"]
MAX_ITEMS = 500
MAX_DIFF = 256 * 1024
GIT_ENV = {"GIT_TERMINAL_PROMPT": "0"}


class Refused(Exception):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def _load(name: str):
    spec = importlib.util.spec_from_file_location(name, os.path.join(HERE, f"{name}.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def denied(path: str) -> bool:
    """The bridge's hard denylist again (kanban_dispatch.denied_roots), from the passwd home."""
    home = pwd.getpwuid(os.getuid()).pw_dir
    p = os.path.realpath(path)
    if p in (home, "/"):
        return True
    for d in (".hermes", ".local/share/uv/tools", "hermes-mobile-live", "hermes-mobile", ".config", ".ssh"):
        root = os.path.join(home, d)
        if p == root or p.startswith(root + os.sep):
            return True
    return False


def kd(*args: str) -> dict:
    r = subprocess.run([*CLI, "kd", *args], capture_output=True, text=True, timeout=60)
    lines = r.stdout.splitlines()
    try:
        return json.loads(lines[0]) if lines else {}
    except ValueError:
        return {}


def git(repo: str, *args: str, check: bool = True) -> str:
    r = subprocess.run(["git", "-C", repo, *args], capture_output=True, text=True, timeout=120,
                       env={**os.environ, **GIT_ENV})
    if check and r.returncode != 0:
        raise Refused("git_failed")
    return r.stdout.strip()


def branch_exists(repo: str, branch: str) -> bool:
    return subprocess.run(["git", "-C", repo, "rev-parse", "--verify", "--quiet", f"refs/heads/{branch}"],
                          capture_output=True).returncode == 0


def live_lanes() -> list:
    r = subprocess.run([HC, "ls", "--label", "kd_role=lane", "--json"], capture_output=True, text=True, timeout=30)
    if r.returncode != 0:
        raise Refused("hc_unavailable")
    try:
        items = json.loads(r.stdout).get("terminals", [])
    except (ValueError, AttributeError):
        raise Refused("hc_unavailable") from None
    return [t for t in items if isinstance(t, dict) and t.get("state") == "live"]


def checked_lease(lease: str) -> tuple[dict, str, dict]:
    """(show, task, repo) after every check both verbs share."""
    if not LEASE_RE.match(lease):
        raise Refused("bad_lease_id")
    show = kd("show", lease)
    if show.get("status") != 200:
        raise Refused("lease_unreadable")
    if not show.get("allowlist_ok") or show.get("allowlist_sha") != (show.get("lease") or {}).get("allowlist_sha"):
        raise Refused("allowlist_changed")
    task = (show.get("lease") or {}).get("task_id") or ""
    if not TASK_RE.match(task):
        raise Refused("bad_task_id")
    repo = show.get("repo")
    if not isinstance(repo, dict) or not all(isinstance(repo.get(k), str) for k in
                                            ("name", "path", "base_branch", "worktree_root")):
        raise Refused("repo_not_allowlisted")
    for k in ("path", "worktree_root"):
        if not os.path.isabs(repo[k]) or denied(repo[k]):
            raise Refused("repo_denied")
    if repo.get("name") != (show.get("lease") or {}).get("repo"):
        raise Refused("repo_mismatch")
    return show, task, repo


def spawn(lease: str, watch: list[str]) -> dict:
    show, task, repo = checked_lease(lease)
    if show["lease"].get("status") not in ("offered", None):
        raise Refused("lease_not_offered")
    if live_lanes():
        raise Refused("lane_alive")
    R, B, W = repo["path"], repo["base_branch"], os.path.realpath(repo["worktree_root"])
    branch, wt = f"kd/{task}", os.path.join(W, task)
    if os.path.isdir(wt):
        pass  # an earlier attempt's worktree
    elif branch_exists(R, branch):
        git(R, "worktree", "add", wt, branch)
    else:
        git(R, "worktree", "add", wt, "-b", branch, B)
    if os.path.realpath(git(wt, "rev-parse", "--show-toplevel")) != wt or \
            git(wt, "rev-parse", "--abbrev-ref", "HEAD") != branch:
        raise Refused("worktree_not_on_branch")
    base_ref = git(R, "rev-parse", B)

    kls = _load("kd_lane_settings")
    try:
        with open(TEMPLATE, encoding="utf-8") as fh:
            settings, _, _ = kls.render(fh.read(), repo=R, worktree_root=W, task=task)
    except (OSError, kls.RenderError):
        raise Refused("lane_settings") from None
    briefs = os.path.join(W, ".briefs")
    os.makedirs(briefs, mode=0o755, exist_ok=True)
    spath = os.path.join(briefs, f"{task}.settings.json")
    with open(spath + ".tmp", "w", encoding="utf-8") as fh:
        json.dump(settings, fh, indent=2)
    os.chmod(spath + ".tmp", 0o644)
    os.replace(spath + ".tmp", spath)

    brief = os.path.join(briefs, f"{task}.md")
    if not os.path.isfile(brief):
        raise Refused("brief_missing")

    snap = os.path.join(briefs, f"{task}.gate.json")
    kgc = _load("kd_gate_check")
    args = ["snapshot", "--repo", R, "--task", task, "--worktree-root", W, "--out", snap]
    for p in watch:
        args += ["--watch", p]
    args += shlex.split(os.environ.get("KD_GATE_ARGS", ""))  # tests: fake systemctl/tailscale, temp paths
    with open(os.devnull, "w") as null:
        old, sys.stdout = sys.stdout, null
        try:
            rc = kgc.main(args)
        finally:
            sys.stdout = old
    if rc != 0:
        raise Refused("gate_snapshot")

    lane = "kd-" + lease[-6:]
    argv = lane_argv(lane, task, wt, spath, brief)
    r = subprocess.run(argv, capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        raise Refused("lane_start_failed")
    acc = kd("accept", lease, "--lane", lane, "--branch", branch, "--worktree", wt, "--base-ref", base_ref)
    if acc.get("status") not in (200, 201):
        subprocess.run([HC, "kill", lane], capture_output=True, timeout=30)
        raise Refused("accept_failed")
    return {"ok": True, "lane": lane, "task": task, "branch": branch, "worktree": wt, "settings": spath,
            "snapshot": snap}


def lane_argv(lane: str, task: str, wt: str, settings: str, brief: str) -> list[str]:
    """The one lane command. `--setting-sources=` (empty: none of user/project/local) means
    only the --settings file and managed policy apply, so a repo's .claude/settings*.json can't
    widen its own lane."""
    return [HC, "run", "--bg", "--name", lane, "--parent", LEADER, "--label", "kd_role=lane",
            "--label", f"kd_task={task}", "--cwd", wt,
            CLAUDE, "--setting-sources=", "--settings", settings, "--strict-mcp-config",
            "--permission-mode", "dontAsk", f"Read {brief} and do it."]


def check_message(msg: str) -> str:
    m = msg.strip()
    if not m or len(m) > MSG_MAX:
        raise Refused("bad_message")
    if any(unicodedata.category(c) in ("Cc", "Cf", "Zl", "Zp") for c in m):
        raise Refused("bad_message")  # newlines, escapes, bidi overrides
    return m


def path_refused(rel: str) -> bool:
    if not rel or rel.startswith("/") or any(unicodedata.category(c) in ("Cc", "Cf") for c in rel):
        return True
    parts = rel.rstrip("/").split("/")
    if any(p in ("", ".", "..") for p in parts):
        return True
    return any(p in DENY_NAMES or p.lower().startswith(".git") for p in parts)


def z_paths(out: bytes, skip: int) -> list[str]:
    """NUL-separated porcelain/name-only output -> paths (status entries lose their 'XY ')."""
    return [e[skip:].decode("utf-8", "surrogateescape").rstrip("/") for e in out.split(b"\0") if e]


def gitb(repo: str, *args: str) -> bytes:
    r = subprocess.run(["git", *GIT_SAFE, "-C", repo, *args], capture_output=True, timeout=120,
                       env={**os.environ, **GIT_ENV})
    if r.returncode != 0:
        raise Refused("git_failed")
    return r.stdout


def commit(lease: str, message: str) -> dict:
    msg = check_message(message)
    show, task, repo = checked_lease(lease)
    if show["lease"].get("status") != "active":
        raise Refused("lease_not_active")
    lane = "kd-" + lease[-6:]
    if show["lease"].get("lane_name") not in (None, lane):
        raise Refused("lane_mismatch")
    if live_lanes():
        raise Refused("lane_alive")  # kill the lane first: nothing may write while we stage
    R, B, W = repo["path"], repo["base_branch"], os.path.realpath(repo["worktree_root"])
    branch, wt = f"kd/{task}", os.path.join(W, task)
    if not os.path.isdir(wt) or os.path.islink(wt):
        raise Refused("worktree_missing")
    common = os.path.realpath(git(R, "rev-parse", "--path-format=absolute", "--git-common-dir"))
    if os.path.realpath(git(wt, "rev-parse", "--show-toplevel")) != wt or \
            os.path.realpath(git(wt, "rev-parse", "--path-format=absolute", "--git-dir")) != \
            os.path.join(common, "worktrees", task) or \
            os.path.realpath(git(wt, "rev-parse", "--path-format=absolute", "--git-common-dir")) != common:
        raise Refused("worktree_not_the_repos")  # e.g. a rewritten <worktree>/.git file
    if git(wt, "symbolic-ref", "-q", "HEAD", check=False) != f"refs/heads/{branch}":
        raise Refused("worktree_not_on_branch")
    if gitb(wt, "diff", "--cached", "--name-only", "-z"):
        raise Refused("index_not_clean")  # the lane can't stage; someone else did
    changed = z_paths(gitb(wt, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames",
                           "--ignore-submodules=none"), 3)
    if not changed:
        raise Refused("nothing_to_commit")
    if any(path_refused(p) for p in changed):
        raise Refused("path_refused")
    gitb(wt, "add", "-A", "--", ".")
    try:
        staged = z_paths(gitb(wt, "diff", "--cached", "--name-only", "-z", "--no-renames"), 0)
        if not staged:
            raise Refused("nothing_to_commit")
        if any(path_refused(p) for p in staged) or set(staged) - set(changed):
            raise Refused("path_refused")  # something appeared between status and add
        raw = gitb(wt, "diff", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev").split(b"\0")
        for meta, path in zip(raw[0::2], raw[1::2]):
            fields = meta.decode().lstrip(":").split()
            new_mode, new_sha = fields[1], fields[3]
            if new_mode == "160000":
                raise Refused("submodule_refused")
            if new_mode == "120000":
                target = gitb(wt, "cat-file", "blob", new_sha).decode("utf-8", "surrogateescape")
                rel = path.decode("utf-8", "surrogateescape")
                dest = os.path.normpath(os.path.join(os.path.dirname(rel), target))
                if os.path.isabs(target) or dest == ".." or dest.startswith("../"):
                    raise Refused("symlink_refused")
        gitb(wt, "commit", "-q", "--no-verify", "-m", msg, "-m", f"Kd-Lane: {lane}")
    except Refused:
        subprocess.run(["git", *GIT_SAFE, "-C", wt, "reset", "-q"], capture_output=True, timeout=60)
        raise
    head = git(wt, "rev-parse", "HEAD")
    return {"ok": True, "task": task, "branch": branch, "head_sha": head, "files": len(staged),
            "commits": int(git(R, "rev-list", "--count", f"{B}..refs/heads/{branch}"))}


def inspect(lease: str, with_diff: bool) -> dict:
    _, task, repo = checked_lease(lease)
    R, B, W = repo["path"], repo["base_branch"], os.path.realpath(repo["worktree_root"])
    branch, wt = f"kd/{task}", os.path.join(W, task)
    out = {"ok": True, "task": task, "branch": branch, "base": B, "exists": branch_exists(R, branch),
           "head_sha": None, "commits": [], "status": None, "diffstat": "", "truncated": False}
    rng, tri = f"refs/heads/{B}..refs/heads/{branch}", f"refs/heads/{B}...refs/heads/{branch}"
    if out["exists"]:
        out["head_sha"] = gitb(R, "rev-parse", f"refs/heads/{branch}").decode().strip()
        log = gitb(R, "log", "--no-color", f"--max-count={MAX_ITEMS}", "--format=%H%x09%s", rng, "--")
        out["commits"] = [dict(zip(("sha", "subject"), x.split("\t", 1)))
                          for x in log.decode("utf-8", "replace").splitlines() if x]
        out["diffstat"] = gitb(R, "diff", *VIEW_FLAGS, "--stat=200", tri, "--").decode("utf-8", "replace")
    if os.path.isdir(wt) and not os.path.islink(wt):
        st = gitb(wt, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames")
        out["status"] = [e.decode("utf-8", "replace") for e in st.split(b"\0") if e][:MAX_ITEMS]
    if with_diff:
        parts = []
        if out["exists"]:
            parts.append(gitb(R, "diff", *VIEW_FLAGS, tri, "--"))
        if out["status"]:
            parts.append(gitb(wt, "diff", *VIEW_FLAGS, "HEAD", "--"))
        blob = b"".join(parts)
        out["truncated"] = len(blob) > MAX_DIFF
        out["diff"] = blob[:MAX_DIFF].decode("utf-8", "replace")
    return out


def accept_if_offered(show: dict, lease: str, R: str, B: str, W: str, task: str) -> None:
    if show["lease"].get("status") == "offered":
        acc = kd("accept", lease, "--lane", "kd-" + lease[-6:], "--branch", f"kd/{task}", "--worktree",
                 os.path.join(W, task), "--base-ref", git(R, "rev-parse", B))
        if acc.get("status") not in (200, 201):
            raise Refused("accept_failed")


def already_merged(show: dict, lease: str, task: str, repo: dict) -> dict:
    """The merge ran (`gate-executed`) but the lease ended before `kd complete`. Only when the
    bridge reports that gate as unfinished, its params match this lease, kd/<task> is still at
    its head_sha and that commit is in the base branch: accept and report, so the leader can
    `kd complete` with no lane and no second merge."""
    R, B, W = repo["path"], repo["base_branch"], os.path.realpath(repo["worktree_root"])
    branch = f"kd/{task}"
    p = (show.get("unfinished_merge") or {}).get("params") or {}
    head_sha = p.get("head_sha") or ""
    if p.get("repo") != repo["name"] or p.get("branch") != branch or p.get("into") != B or not SHA_RE.match(head_sha):
        raise Refused("gate_mismatch")
    if not branch_exists(R, branch) or git(R, "rev-parse", f"refs/heads/{branch}") != head_sha:
        raise Refused("branch_moved")
    if subprocess.run(["git", "-C", R, "merge-base", "--is-ancestor", head_sha, f"refs/heads/{B}"],
                      capture_output=True, timeout=60).returncode != 0:
        raise Refused("not_merged")
    accept_if_offered(show, lease, R, B, W, task)
    return {"ok": True, "already_merged": True, "task": task, "merged": branch, "into": B, "head_sha": head_sha}


def merge(lease: str) -> dict:
    show, task, repo = checked_lease(lease)
    gates = [g for g in show.get("approved_gates") or [] if g.get("kind") == "merge"]
    if not gates and show.get("unfinished_merge"):
        return already_merged(show, lease, task, repo)
    if repo.get("merge") != "approve":
        raise Refused("merge_not_allowed")
    R, B, W = repo["path"], repo["base_branch"], os.path.realpath(repo["worktree_root"])
    branch = f"kd/{task}"
    if not gates:
        raise Refused("no_approved_merge")
    g = gates[-1]
    p = g.get("params") or {}
    if p.get("repo") != repo["name"] or p.get("branch") != branch or p.get("into") != B:
        raise Refused("gate_mismatch")
    head_sha = p.get("head_sha") or ""
    if not SHA_RE.match(head_sha):
        raise Refused("gate_mismatch")
    if not branch_exists(R, branch) or git(R, "rev-parse", f"refs/heads/{branch}") != head_sha:
        raise Refused("branch_moved")
    if git(R, "status", "--porcelain") or git(R, "rev-parse", "--abbrev-ref", "HEAD") != B:
        raise Refused("checkout_not_clean")
    if live_lanes():
        raise Refused("lane_alive")
    accept_if_offered(show, lease, R, B, W, task)
    # hooks off for this one command: nothing a lane could have planted runs here
    r = subprocess.run(["git", "-C", R, "-c", "core.hooksPath=/dev/null", "merge", "--no-ff", "--no-edit",
                        "-m", f"Merge {branch}", f"refs/heads/{branch}"], capture_output=True, text=True,
                       timeout=120, env={**os.environ, **GIT_ENV})
    if r.returncode != 0:
        subprocess.run(["git", "-C", R, "merge", "--abort"], capture_output=True, timeout=60)
        raise Refused("merge_failed")
    done = kd("gate-executed", lease, "--gate", g["id"], "--head-sha", head_sha, "--result", "merged")
    if done.get("status") != 200:
        raise Refused("gate_executed_failed")
    return {"ok": True, "task": task, "merged": branch, "into": B, "head_sha": head_sha,
            "merge_commit": git(R, "rev-parse", "HEAD")}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="kd lane spawn / commit / merge / inspect", allow_abbrev=False)
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("spawn", allow_abbrev=False)
    s.add_argument("--lease", required=True)
    s.add_argument("--watch", action="append", default=[])
    c = sub.add_parser("commit", allow_abbrev=False)
    c.add_argument("--lease", required=True)
    c.add_argument("--message", required=True)
    m = sub.add_parser("merge", allow_abbrev=False)
    m.add_argument("--lease", required=True)
    i = sub.add_parser("inspect", allow_abbrev=False)
    i.add_argument("--lease", required=True)
    i.add_argument("--diff", action="store_true")
    a = ap.parse_args(argv)
    try:
        if a.cmd == "spawn":
            out = spawn(a.lease, a.watch)
        elif a.cmd == "commit":
            out = commit(a.lease, a.message)
        elif a.cmd == "inspect":
            out = inspect(a.lease, a.diff)
        else:
            out = merge(a.lease)
    except Refused as e:
        print(json.dumps({"ok": False, "error": e.code}))
        return 2
    except (OSError, subprocess.TimeoutExpired):
        print(json.dumps({"ok": False, "error": "io_error"}))
        return 2
    print(json.dumps(out))
    return 0


if __name__ == "__main__":
    sys.exit(main())
