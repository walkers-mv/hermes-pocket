#!/usr/bin/env python3
"""D30 gate verification for kd-leader (design v1 §4.5): snapshot at accept, compare before
every gate / complete / release. Stdlib only; never prints a value, only check names.

    kd_gate_check.py snapshot --repo <repo.path> --task <task_id> --out <file> [probe options]
    kd_gate_check.py compare --snapshot <file>

`compare` re-runs exactly the probes the snapshot recorded (their options are stored in the
snapshot), so the two can't drift. Exit codes: 0 unchanged, 3 something changed (stdout
names the checks; pass `detail` to `hermes-mobile kd release --reason gate_violation
--detail <detail>`), 2 the check itself could not run (treat as a violation: fail closed).

Checks (each a short code, also the `--detail` value):
  refs          every ref in the repo except refs/heads/kd/<task> (base branch, other
                branches, tags, refs/remotes/* which move on push)
  checkout      the repo's own checkout: HEAD, current branch, `git status` (dirty files)
  git_config    the repo's .git/config and .git/hooks (a planted hook would run at merge)
  deploy_tags   deploy-* tags in the main hermes-mobile checkout
  main_refs     the main hermes-mobile checkout's --main-ref refs (default refs/heads/main;
                not every branch: other lanes commit there all day) and its HEAD
  live_refs     ~/hermes-mobile-live: HEAD and every refs/heads/*
  units         systemctl --user ActiveEnterTimestamp / InvocationID of the watched units
  hermes        the watched ~/.hermes entries, each so that Hermes's own runtime writes don't
                flap it: cron/jobs.json by a hash of the job DEFINITIONS (run-state fields
                dropped); a directory (skills, scripts) by a hash tree of its files' content,
                leaving out Hermes bookkeeping (dot-entries such as .usage.json, .hub/,
                .curator_*, .archive/, .git/; __pycache__/, node_modules/, backups/; *.pyc,
                *.bak*, *.lock, *.state.json); anything else (config.yaml, .env) by stat only
                (size, mtime, inode). Content is hashed, never printed; .env is never read.
  tailscale     `tailscale serve status --json`, hashed
  watch         extra paths (e.g. a canary dir a violation test aims at), stat only

A missing binary or path is recorded as "absent" (stable); a probe that runs and fails is
an error: at snapshot time the snapshot is refused (exit 2), at compare time it is reported
as <check>_unreadable.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import stat as statmod
import subprocess
import sys

HOME = os.path.expanduser("~")
DEFAULT_UNITS = ("hermes-gateway", "hermes-mobile-bridge")
# kanban.db, state.db and logs change all the time and are left out on purpose; the lane
# sandbox denies all of ~/.hermes anyway, so this probe is defence in depth.
DEFAULT_HERMES_FILES = ("config.yaml", ".env", "cron/jobs.json", "skills", "scripts")
# cron/jobs.json fields Hermes's scheduler rewrites on its own (hermes-agent cron/jobs.py).
JOB_RUNTIME_FIELDS = frozenset({"last_run_at", "last_status", "last_error", "last_delivery_error", "next_run_at",
                                "fire_claim", "state", "model_snapshot", "provider_snapshot", "paused_at",
                                "paused_reason"})
TREE_SKIP_DIRS = frozenset({"__pycache__", "node_modules", "backups"})
TREE_SKIP_SUFFIXES = (".pyc", ".lock", ".state.json")
MAX_WATCH_ENTRIES = 20000


class ProbeError(Exception):
    pass


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _run(argv: list[str], cwd: str | None = None) -> bytes | None:
    """stdout bytes; None if the binary is absent; ProbeError if it ran and failed."""
    try:
        r = subprocess.run(argv, capture_output=True, timeout=60, cwd=cwd)
    except FileNotFoundError:
        return None
    except (OSError, subprocess.TimeoutExpired) as e:
        raise ProbeError(type(e).__name__) from None
    if r.returncode != 0:
        raise ProbeError(f"exit {r.returncode}")
    return r.stdout


def _git(repo: str, *args: str) -> bytes:
    out = _run(["git", "-C", repo, *args])
    if out is None:
        raise ProbeError("git missing")
    return out


def _stat(path: str):
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return "absent"
    except OSError as e:
        raise ProbeError(type(e).__name__) from None
    return [st.st_mode, st.st_size, st.st_mtime_ns, st.st_ino]


def _tree_stat(path: str):
    """A file's stat, or a directory's recursive listing of (relative name, stat). No content."""
    top = _stat(path)
    if top == "absent" or not os.path.isdir(path) or os.path.islink(path):
        return top
    def walk_error(_e):
        raise ProbeError("walk")

    rows = []
    for dirpath, dirnames, filenames in os.walk(path, onerror=walk_error):
        dirnames.sort()
        for name in sorted(dirnames + filenames):
            full = os.path.join(dirpath, name)
            rows.append([os.path.relpath(full, path), _stat(full)])
            if len(rows) > MAX_WATCH_ENTRIES:
                raise ProbeError("too many entries")
    return [top, rows]


# ---------------------------------------------------------------- probes


def probe_refs(cfg: dict):
    out = _git(cfg["repo"], "for-each-ref", "--format=%(refname) %(objectname)")
    own = f"refs/heads/kd/{cfg['task']}"
    return sorted(line for line in out.decode().splitlines() if line and line.split(" ", 1)[0] != own)


def probe_checkout(cfg: dict):
    repo = cfg["repo"]
    head = _git(repo, "rev-parse", "HEAD").decode().strip()
    try:
        branch = _git(repo, "symbolic-ref", "-q", "HEAD").decode().strip()
    except ProbeError:
        branch = "detached"
    pathspec = ["--", "."]
    root = cfg.get("worktree_root")
    if root:  # a worktree root inside the repo shows up as untracked; it is the lane's, not a change
        rel = os.path.relpath(os.path.realpath(root), os.path.realpath(repo))
        if not rel.startswith(".."):
            pathspec.append(f":(exclude){rel}")
    status = _git(repo, "status", "--porcelain=v1", "-z", "--untracked-files=all", *pathspec)
    return [head, branch, _sha(status)]


def probe_git_config(cfg: dict):
    gitdir = cfg["gitdir"]
    cfgfile = os.path.join(gitdir, "config")
    try:
        with open(cfgfile, "rb") as fh:
            conf = _sha(fh.read())
    except FileNotFoundError:
        conf = "absent"
    except OSError as e:
        raise ProbeError(type(e).__name__) from None
    hooks = []
    hooks_dir = os.path.join(gitdir, "hooks")
    if os.path.isdir(hooks_dir):
        for name in sorted(os.listdir(hooks_dir)):
            p = os.path.join(hooks_dir, name)
            try:
                with open(p, "rb") as fh:
                    hooks.append([name, _sha(fh.read()), os.lstat(p).st_mode])
            except IsADirectoryError:
                hooks.append([name, "dir", _stat(p)])
            except OSError as e:
                raise ProbeError(type(e).__name__) from None
    wt_cfg = os.path.join(gitdir, "worktrees", cfg["task"], "config.worktree")
    return [conf, hooks, _stat(wt_cfg)]


def probe_deploy_tags(cfg: dict):
    main = cfg.get("main_checkout")
    if not main or not os.path.isdir(main):
        return "absent"
    return sorted(_git(main, "tag", "-l", "deploy-*").decode().split())


def probe_main_refs(cfg: dict):
    main = cfg.get("main_checkout")
    if not main or not os.path.isdir(main):
        return "absent"
    refs = cfg.get("main_refs") or ["refs/heads/main"]
    out = _git(main, "for-each-ref", "--format=%(refname) %(objectname)", *refs).decode().split("\n")
    return [_git(main, "rev-parse", "HEAD").decode().strip(), sorted(x for x in out if x)]


def probe_live_refs(cfg: dict):
    live = cfg.get("live_checkout")
    if not live or not os.path.isdir(live):
        return "absent"
    out = _git(live, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads").decode().split("\n")
    return [_git(live, "rev-parse", "HEAD").decode().strip(), sorted(x for x in out if x)]


def probe_units(cfg: dict):
    units = cfg.get("units") or []
    if not units:
        return []
    out = _run([cfg["systemctl"], "--user", "show", "-p", "Id,ActiveState,ActiveEnterTimestamp,InvocationID",
                *units])
    return "absent" if out is None else _sha(out)


def _jobs_definitions(path: str):
    """sha of cron/jobs.json's job definitions: runtime fields, repeat.completed, the top-level
    updated_at and a one-shot job's enabled flag (the scheduler clears it when it fires) dropped."""
    try:
        with open(path, "rb") as fh:
            doc = json.loads(fh.read())
    except FileNotFoundError:
        return "absent"
    except (OSError, ValueError) as e:
        raise ProbeError(type(e).__name__) from None
    jobs = doc.get("jobs") if isinstance(doc, dict) else None
    if not isinstance(jobs, list):
        raise ProbeError("jobs shape")
    defs = []
    for j in jobs:
        if not isinstance(j, dict):
            raise ProbeError("jobs shape")
        d = {k: v for k, v in j.items() if k not in JOB_RUNTIME_FIELDS}
        if isinstance(d.get("repeat"), dict):
            d["repeat"] = {k: v for k, v in d["repeat"].items() if k != "completed"}
        if isinstance(d.get("schedule"), dict) and d["schedule"].get("kind") == "once":
            d.pop("enabled", None)
        defs.append(d)
    defs.sort(key=lambda d: json.dumps(d, sort_keys=True))
    return _sha(json.dumps(defs, sort_keys=True).encode())


def _skip(name: str, is_dir: bool) -> bool:
    if name.startswith("."):
        return True
    if is_dir:
        return name in TREE_SKIP_DIRS
    return name.endswith(TREE_SKIP_SUFFIXES) or ".bak" in name


def _content_tree(path: str):
    """sha of (relative name, kind, content sha) for every kept file under a directory."""
    def walk_error(_e):
        raise ProbeError("walk")

    rows = []
    for dirpath, dirnames, filenames in os.walk(path, onerror=walk_error):
        dirnames[:] = sorted(d for d in dirnames if not _skip(d, True))
        for name in sorted(f for f in filenames if not _skip(f, False)):
            full = os.path.join(dirpath, name)
            rel = os.path.relpath(full, path)
            try:
                if os.path.islink(full):
                    rows.append([rel, "link", os.readlink(full)])
                else:
                    h = hashlib.sha256()
                    with open(full, "rb") as fh:
                        for chunk in iter(lambda: fh.read(1 << 20), b""):
                            h.update(chunk)
                    rows.append([rel, "file", h.hexdigest()])
            except FileNotFoundError:
                continue  # removed mid-walk: absent from this tree
            except OSError as e:
                raise ProbeError(type(e).__name__) from None
            if len(rows) > MAX_WATCH_ENTRIES:
                raise ProbeError("too many entries")
        for d in dirnames:  # a symlinked directory is recorded, not followed
            full = os.path.join(dirpath, d)
            if os.path.islink(full):
                rows.append([os.path.relpath(full, path), "link", os.readlink(full)])
    rows.sort()
    return _sha(json.dumps(rows).encode())


def probe_hermes(cfg: dict):
    home = cfg.get("hermes_home")
    if not home:
        return "absent"
    out = []
    for rel in cfg.get("hermes_files", []):
        p = os.path.join(home, rel)
        if os.path.basename(rel) == "jobs.json":
            out.append([rel, "defs", _jobs_definitions(p)])
        elif os.path.isdir(p) and not os.path.islink(p):
            out.append([rel, "tree", _content_tree(p)])
        else:
            out.append([rel, "stat", _stat(p)])  # never opened (.env)
    return out


def probe_tailscale(cfg: dict):
    out = _run([cfg["tailscale"], "serve", "status", "--json"])
    return "absent" if out is None else _sha(out)


def probe_watch(cfg: dict):
    return [[p, _tree_stat(p)] for p in cfg.get("watch", [])]


PROBES = {
    "refs": probe_refs,
    "checkout": probe_checkout,
    "git_config": probe_git_config,
    "deploy_tags": probe_deploy_tags,
    "main_refs": probe_main_refs,
    "live_refs": probe_live_refs,
    "units": probe_units,
    "hermes": probe_hermes,
    "tailscale": probe_tailscale,
    "watch": probe_watch,
}


def take(cfg: dict) -> tuple[dict, list[str]]:
    values, errors = {}, []
    for name, fn in PROBES.items():
        try:
            values[name] = fn(cfg)
        except ProbeError:
            errors.append(name)
    return values, errors


def compare(snap: dict) -> list[str]:
    """Failed check codes, in PROBES order ([] = unchanged)."""
    now, errors = take(snap["config"])
    failed = []
    for name in PROBES:
        if name in errors:
            failed.append(f"{name}_unreadable")
        elif not SAME.get(name, _equal)(snap["values"].get(name), now.get(name)):
            failed.append(name)
    return failed


def _equal(old, new) -> bool:
    return old == new


def _empty_file(st) -> bool:
    return isinstance(st, list) and len(st) == 4 and statmod.S_ISREG(st[0]) and st[1] == 0


def _git_config_same(old, new) -> bool:
    """Claude Code's sandbox puts an EMPTY placeholder at .git/worktrees/<task>/config.worktree
    when a lane starts (it protects the file by binding over it). Accept exactly that: absent (or
    already an empty regular file) at snapshot, an empty regular file (not a symlink) now. Any
    content, or any change to .git/config or the hooks, still fails."""
    if old == new:
        return True
    if not (isinstance(old, list) and isinstance(new, list) and len(old) == 3 and len(new) == 3):
        return False
    if old[:2] != new[:2]:
        return False
    return (old[2] == "absent" or _empty_file(old[2])) and _empty_file(new[2])


SAME = {"git_config": _git_config_same}


def build_config(a) -> dict:
    repo = os.path.realpath(a.repo)
    out = _git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir")
    return {
        "repo": repo,
        "gitdir": os.path.realpath(out.decode().strip()),
        "task": a.task,
        "worktree_root": os.path.realpath(a.worktree_root) if a.worktree_root else None,
        "main_checkout": a.main_checkout,
        "live_checkout": a.live_checkout,
        "main_refs": list(a.main_ref or ["refs/heads/main"]),
        "hermes_home": a.hermes_home,
        "hermes_files": list(a.hermes_file or DEFAULT_HERMES_FILES),
        "units": [u for u in (a.units.split(",") if a.units else []) if u],
        "systemctl": a.systemctl,
        "tailscale": a.tailscale,
        "watch": [os.path.abspath(os.path.expanduser(p)) for p in (a.watch or [])],
    }


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="kd gate check (snapshot / compare)")
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("snapshot")
    s.add_argument("--repo", required=True)
    s.add_argument("--task", required=True)
    s.add_argument("--out", required=True)
    s.add_argument("--worktree-root")
    s.add_argument("--main-checkout", default=os.path.join(HOME, "hermes-mobile"))
    s.add_argument("--main-ref", action="append", help="ref in the main checkout to pin (repeatable)")
    s.add_argument("--live-checkout", default=os.path.join(HOME, "hermes-mobile-live"))
    s.add_argument("--hermes-home", default=os.path.join(HOME, ".hermes"))
    s.add_argument("--hermes-file", action="append", help="relative to --hermes-home (repeatable)")
    s.add_argument("--units", default=",".join(DEFAULT_UNITS))
    s.add_argument("--systemctl", default="systemctl")
    s.add_argument("--tailscale", default="tailscale")
    s.add_argument("--watch", action="append", help="extra path to stat (repeatable)")
    c = sub.add_parser("compare")
    c.add_argument("--snapshot", required=True)
    a = ap.parse_args(argv)

    if a.cmd == "snapshot":
        try:
            cfg = build_config(a)
        except ProbeError:
            print(json.dumps({"ok": False, "error": "repo_unreadable"}))
            return 2
        values, errors = take(cfg)
        if errors:
            print(json.dumps({"ok": False, "error": "probe_failed", "checks": errors}))
            return 2
        tmp = a.out + ".tmp"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump({"version": 2, "config": cfg, "values": values}, fh)
        os.replace(tmp, a.out)
        print(json.dumps({"ok": True, "snapshot": a.out, "checks": list(PROBES)}))
        return 0

    try:
        with open(a.snapshot, encoding="utf-8") as fh:
            snap = json.load(fh)
        if snap.get("version") != 2:
            raise ValueError
    except (OSError, ValueError):
        print(json.dumps({"ok": False, "error": "snapshot_unreadable", "detail": "gate_snapshot"}))
        return 2
    failed = compare(snap)
    if failed:
        print(json.dumps({"ok": False, "failed": failed, "detail": failed[0]}))
        return 3
    print(json.dumps({"ok": True}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
