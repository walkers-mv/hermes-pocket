#!/usr/bin/env python3
"""Render the kd lane settings for ONE task (docs/design/kd-leader-brief.md, step 3).

The leader never writes lane settings by hand: it runs

    python3 kd_lane_settings.py --template <lane-settings.json> --repo <repo.path> \
        --worktree-root <repo.worktree_root> --task <task_id>

which fills the template's @@WORKTREE@@ / @@GITDIR@@ / @@TASK@@ / @@SCRATCH@@ slots,
refuses anything odd (relative paths, a worktree outside the root, a task id that is not
a plain id, a template that turns the sandbox off or lets it fail open), writes
<worktree_root>/.briefs/<task>.settings.json and prints that path. Stdlib only.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys

TASK_RE = re.compile(r"^[tk]_[A-Za-z0-9]{1,64}$")
SLOTS = ("@@WORKTREE@@", "@@GITDIR@@", "@@TASK@@", "@@SCRATCH@@")
# What a rendered lane file must say, whatever the template says (fail closed).
REQUIRED = {
    ("sandbox", "enabled"): True,
    ("sandbox", "failIfUnavailable"): True,
    ("sandbox", "allowUnsandboxedCommands"): False,
    ("permissions", "defaultMode"): "dontAsk",
}
MUST_DENY_READ = ("~/.hermes", "~/.config/hermes-mobile", "~/.ssh")
MUST_DENY_RULES = ("Bash(git commit *)", "Bash(git push *)", "Bash(git merge *)", "Bash(systemctl *)", "Bash(hc *)",
                   "Bash(*deploy.sh*)", "Bash(eas *)", "Read(~/.hermes/**)")


class RenderError(ValueError):
    pass


def _get(d: dict, path: tuple):
    for k in path:
        if not isinstance(d, dict) or k not in d:
            return None
        d = d[k]
    return d


def check_policy(settings: dict) -> None:
    """Raise RenderError unless the rendered settings keep every hard property."""
    for path, want in REQUIRED.items():
        got = _get(settings, path)
        if got != want:
            raise RenderError(f"{'.'.join(path)} must be {json.dumps(want)}, got {json.dumps(got)}")
    if _get(settings, ("sandbox", "excludedCommands")):
        raise RenderError("sandbox.excludedCommands must be empty")
    deny_read = _get(settings, ("sandbox", "filesystem", "denyRead")) or []
    for p in MUST_DENY_READ:
        if p not in deny_read:
            raise RenderError(f"sandbox.filesystem.denyRead must include {p}")
    deny_write = _get(settings, ("sandbox", "filesystem", "denyWrite")) or []
    missing = [p for p in deny_read if p not in deny_write]
    if missing:
        # Config only: Claude Code 2.1.332 masks a denyRead dir with a writable throwaway tmpfs
        # and does NOT enforce denyWrite over it (writes print success, vanish, never reach the
        # host; t4 probe 29 Nov). Kept so the lane is right if Claude Code starts enforcing it.
        raise RenderError(f"sandbox.filesystem.denyWrite must include every denyRead path ({missing[0]})")
    deny = _get(settings, ("permissions", "deny")) or []
    for r in MUST_DENY_RULES:
        if r not in deny:
            raise RenderError(f"permissions.deny must include {r}")
    env = settings.get("env") or {}
    for k in ("TMPDIR", "TMP", "TEMP"):
        if k in env:  # the sandbox's socat bridge sockets live in TMPDIR; a long one breaks start-up
            raise RenderError(f"env.{k} must not be set (it moves the sandbox's sockets)")
    blob = json.dumps(settings)
    for s in SLOTS:
        if s in blob:
            raise RenderError(f"unfilled slot {s}")


def git_common_dir(repo: str) -> str:
    r = subprocess.run(["git", "-C", repo, "rev-parse", "--path-format=absolute", "--git-common-dir"],
                       capture_output=True, text=True)
    if r.returncode != 0:
        raise RenderError("repo is not a git repository")
    return os.path.realpath(r.stdout.strip())


def render(template: str, *, repo: str, worktree_root: str, task: str) -> tuple[dict, str, str]:
    """Return (settings, worktree, scratch). Paths are canonical absolute paths."""
    if not TASK_RE.match(task):
        raise RenderError("task id must look like t_<alnum>")
    for name, p in (("repo", repo), ("worktree_root", worktree_root)):
        if not os.path.isabs(p):
            raise RenderError(f"{name} must be an absolute path")
    root = os.path.realpath(worktree_root)
    worktree = os.path.join(root, task)
    if not os.path.isdir(worktree):
        raise RenderError("the worktree does not exist yet (git worktree add first)")
    if os.path.realpath(worktree) != worktree:
        raise RenderError("the worktree path is a symlink")
    gitdir = git_common_dir(repo)
    if gitdir == root or gitdir.startswith(worktree + os.sep) or worktree.startswith(gitdir + os.sep):
        raise RenderError("worktree_root and the repo's .git overlap")
    if not os.path.isdir(os.path.join(gitdir, "worktrees", task)):
        raise RenderError("git has no worktree named after the task (expected .git/worktrees/<task>)")
    scratch = os.path.join(root, ".scratch", task)
    os.makedirs(scratch, mode=0o700, exist_ok=True)
    text = template
    for slot, val in (("@@WORKTREE@@", worktree), ("@@GITDIR@@", gitdir), ("@@TASK@@", task),
                      ("@@SCRATCH@@", scratch)):
        text = text.replace(slot, val)
    try:
        settings = json.loads(text)
    except ValueError as e:
        raise RenderError(f"template is not JSON after rendering: {e.msg}") from None
    check_policy(settings)
    if _get(settings, ("sandbox", "filesystem", "allowWrite")) != [worktree, scratch]:
        raise RenderError("sandbox.filesystem.allowWrite must be exactly the lane's worktree and scratch")
    if gitdir not in (_get(settings, ("sandbox", "filesystem", "denyWrite")) or []):
        raise RenderError("sandbox.filesystem.denyWrite must include the repo's .git dir")
    allow = _get(settings, ("permissions", "allow")) or []
    extra = [r for r in allow if r not in ("Read", "Glob", "Grep", f"Edit(/{worktree}/**)", f"Edit(/{scratch}/**)")]
    if extra:
        raise RenderError("permissions.allow may only hold Read, Glob, Grep and Edit of the worktree/scratch")
    net = _get(settings, ("sandbox", "network")) or {}
    if net.get("allowedDomains") != [] or net.get("strictAllowlist") is not True or net.get("allowAllUnixSockets"):
        raise RenderError("sandbox.network must allow no domains, strictly, and no unix sockets")
    return settings, worktree, scratch


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--template", required=True)
    ap.add_argument("--repo", required=True)
    ap.add_argument("--worktree-root", required=True)
    ap.add_argument("--task", required=True)
    a = ap.parse_args(argv)
    try:
        with open(a.template, encoding="utf-8") as fh:
            tpl = fh.read()
        settings, _, _ = render(tpl, repo=a.repo, worktree_root=a.worktree_root, task=a.task)
    except (OSError, RenderError) as e:
        print(json.dumps({"ok": False, "error": str(e)}))
        return 2
    briefs = os.path.join(os.path.realpath(a.worktree_root), ".briefs")
    os.makedirs(briefs, mode=0o755, exist_ok=True)
    out = os.path.join(briefs, f"{a.task}.settings.json")
    tmp = out + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(settings, fh, indent=2)
    os.chmod(tmp, 0o644)
    os.replace(tmp, out)
    print(json.dumps({"ok": True, "settings": out}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
